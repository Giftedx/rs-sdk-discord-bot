// The next steps of long requests. A result that says "I go on with step 2" is a promise, and the step waits
// in the queue as a row with the wake "continue". Whoever ends a waiting step early (a stop, the pause, the
// monthly cap) does it here: the promise leaves the message, and the player gets a Continue button instead.
import type { InstructionRow } from '../orchestrator/db';
import { parseContinuation } from '../shared/continuation';
import { errText } from '../shared/runtime';
import type { GuildContext } from './guild-context';
import { resultRow } from './next-moves';
import { RECEIPT_LABELS } from './receipt';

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
