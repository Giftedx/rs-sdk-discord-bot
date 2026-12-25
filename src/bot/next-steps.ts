// The next steps of long requests. A result that says "I go on with step 2" is a promise, and the step waits
// in the queue as a row with the wake "continue". Whoever ends a waiting step early (a stop, the pause, the
// monthly cap) does it here: the promise leaves the message, and the player gets a Continue button instead.
import type { InstructionRow } from '../orchestrator/db';
import { parseContinuation, type ContinuationChain } from '../shared/continuation';
import { errText } from '../shared/runtime';
import type { GuildContext } from './guild-context';
import { resultRow } from './next-moves';
import { RECEIPT_LABELS, type Ended } from './receipt';

/** The player request that a row belongs to: its own id, or the root id of a next step. Null for other wakes. */
export function requestOf(row: InstructionRow | null): number | null {
  if (row?.wake === 'instruction') return row.id;
  if (row?.wake === 'continue') return parseContinuation(row.text)?.rootId ?? null;
  return null;
}

/** A request whose waiting next step was cancelled. */
export interface LostStep {
  request: number;
  user: string;
  userId: string | null;
  /** The words of the player. */
  text: string;
}

type Ctx = Pick<GuildContext, 'db' | 'guildCfg' | 'channel' | 'log' | 'cleanUntrusted'>;
type Db = Pick<GuildContext, 'db' | 'guildCfg'>;

/** The promise under a result whose next step waits in the queue. withdrawPromise() finds it by its first words. */
export const promiseLine = (next: Pick<ContinuationChain, 'step' | 'maxSteps'>): string =>
  `-# More to do: I go on with step ${next.step} of ${next.maxSteps}. Say stop to end it.`;

/** The next step of the request of this row, when it waits in the queue. */
export function waitingStep({ db, guildCfg }: Db, row: InstructionRow): ContinuationChain | null {
  const request = requestOf(row);
  const steps = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting' && r.wake === 'continue');
  return steps.map(r => parseContinuation(r.text)).find(step => step?.rootId === request) ?? null;
}

/** The button for the request of a result, as it fits now: a newer result, a stop or the time can have changed it. */
export function buttonNow({ db, guildCfg }: Db, id: number): ReturnType<typeof resultRow> {
  const target = db.resumeTarget(guildCfg.name, id);
  return target ? resultRow(id, target.outcome as Ended, false) : [];
}

/**
 * Cancels the waiting next step of one request, or of every request. `summary` goes into the queue row.
 * `why` takes the place of the promise in the last result of the request, so players read it.
 */
export function endNextSteps(ctx: Ctx, opts: { summary: string; why: string; request?: number }): LostStep[] {
  const { db, guildCfg } = ctx;
  const lost: LostStep[] = [];
  for (const row of db.listQueue(guildCfg.name)) {
    if (row.status !== 'waiting' || row.wake !== 'continue') continue;
    const step = parseContinuation(row.text);
    if (opts.request !== undefined && step?.rootId !== opts.request) continue;
    if (!db.cancelWaiting(row.id, opts.summary) || !step) continue;
    lost.push({ request: step.rootId, user: row.user, userId: row.userId, text: step.request });
    void withdrawPromise(ctx, step.rootId, opts.why).catch(err => ctx.log(`the result of request ${step.rootId} was not changed: ${errText(err)}`));
  }
  if (lost.length) ctx.log(`${opts.summary} Waiting next step of ${lost.map(l => `request ${l.request}`).join(', ')} cancelled`);
  return lost;
}

async function withdrawPromise(ctx: Ctx, request: number, why: string): Promise<void> {
  const last = ctx.db.lastResultOf(request);
  if (!last?.receiptId) return;
  const message = await ctx.channel?.messages?.fetch(last.receiptId);
  if (!message) return;
  const content = message.content
    .replace(/^\*\*[^*\n]+\*\*/, `**${RECEIPT_LABELS.stopped}**`)
    .replace(/^-# More to do: .*$/m, () => `-# ${ctx.cleanUntrusted(why)}`);
  await message.edit({ content, components: resultRow(last.id, 'stopped', false), allowedMentions: { parse: [] } });
}
