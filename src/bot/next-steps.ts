// The next steps of long requests. A result that says "I go on with step 2" is a promise, and the step waits
// in the queue as a row with the wake "continue". Whoever ends a waiting step early (a stop, the pause, the
// monthly cap) does it here: the promise leaves the message, and the player gets a Continue button instead.
// The buttons under an older result follow the database too: a promise that ran, or a result that a player took
// further, has no button left.
import { REFUSED_SUMMARY } from '../agent/loop';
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

/** The line about the next step in a result. It keeps its first words, so that a change of plan finds it. */
const PROMISE = /^-# More to do: .*$/m;
export const promiseLine = (next: Pick<ContinuationChain, 'step' | 'maxSteps'>): string =>
  `-# More to do: I go on with step ${next.step} of ${next.maxSteps} next. Press **Stop** to end this request.`;

/** The step that the result of this row promised, while it waits in the queue. */
function promisedStep({ db, guildCfg }: Db, row: InstructionRow): ContinuationChain | null {
  const request = requestOf(row);
  // The step that an older result of the same request promised ran already.
  if (request === null || db.lastResultOf(request)?.id !== row.id) return null;
  const steps = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting' && r.wake === 'continue');
  return steps.map(r => parseContinuation(r.text)).find(step => step?.rootId === request) ?? null;
}

/** The line about the next step as it fits now, for a result that promised one. */
export function promiseNow(ctx: Db, row: InstructionRow): string {
  const step = promisedStep(ctx, row);
  if (step) return promiseLine(step);
  return ctx.db.requestOutcome(row.id) === 'stopped' ? '-# The next step was cancelled.' : '-# More to do: this request goes on below.';
}

/** The button for the request of a result as it fits now: a next step, a newer request, a stop or the time can have changed it. */
export function buttonNow(ctx: Db, row: InstructionRow): ReturnType<typeof resultRow> {
  if (promisedStep(ctx, row)) return resultRow(row.id, 'continuing', false);
  // The same request gets the same refusal, so it has no button from the start.
  const target = row.summary === REFUSED_SUMMARY ? null : ctx.db.resumeTarget(ctx.guildCfg.name, row.id);
  return target ? resultRow(row.id, target.outcome as Ended, false) : [];
}

/** Brings an older result up to date: it keeps only the button and the promise that fit now. A failure is only logged. */
export async function refreshResult(ctx: Ctx, id: number | null | undefined): Promise<void> {
  const { db } = ctx;
  try {
    const row = id ? db.getInstruction(id) : null;
    const receipt = row && db.receiptOf(row.id);
    if (!row || !receipt) return;
    const outcome = db.requestOutcome(row.id);
    // A cancelled step makes its request "stopped", and the text can still promise the step.
    if (outcome === 'continuing' || outcome === 'stopped') await changePromise(ctx, row.id, promiseNow(ctx, row), buttonNow(ctx, row), RECEIPT_LABELS[outcome]);
    else await ctx.channel?.messages?.edit(receipt, { components: buttonNow(ctx, row) });
  } catch (err) {
    ctx.log(`the result of instruction ${id} was not changed: ${errText(err)}`);
  }
}

/** The message `shown` has the result of this row now. Only the newest result offers ideas. */
export function linkResult(ctx: Ctx, id: number, shown: string): void {
  const { db, guildCfg } = ctx;
  db.linkReceipt(id, shown);
  // A timer or a trigger has no result that a player can take further.
  if (db.receiptOf(id)) void refreshResult(ctx, db.resultBefore(guildCfg.name, id));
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
  if (last) await changePromise(ctx, last.id, `-# ${ctx.cleanUntrusted(why)}`, resultRow(last.id, 'stopped', false), RECEIPT_LABELS.stopped);
}

/** Changes the line about the next step in the result of row `id`, its buttons and its label. */
async function changePromise(ctx: Ctx, id: number, line: string, components: ReturnType<typeof resultRow>, label?: string): Promise<void> {
  const receipt = ctx.db.receiptOf(id);
  // The cache can still hold the text from before the result, and that text must not come back.
  const message = receipt && await ctx.channel?.messages?.fetch({ message: receipt, force: true });
  if (!message) return;
  let content = message.content.replace(PROMISE, () => line);
  if (label) content = content.replace(/^\*\*[^*\n]+\*\*/, `**${label}**`);
  await message.edit({ content, components, allowedMentions: { parse: [] } });
}
