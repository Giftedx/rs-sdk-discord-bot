// The next steps of long requests. A result that says "I go on with step 2" is a promise, and the step waits
// in the queue as a row with the wake "continue". Whoever ends a waiting step early (a stop, the pause, the
// monthly cap) does it here: the promise leaves the message, and the player gets a Continue button instead.
// The buttons under an older result follow the database too: a promise that ran, or a result that a player took
// further, has no button left.
import { REFUSED_SUMMARY } from '../agent/loop';
import type { InstructionRow } from '../orchestrator/db';
import { parseContinuation, type ContinuationChain } from '../shared/continuation';
import { errText } from '../shared/runtime';
import { capDiscordText, DISCORD_MAX, neutralizeLinks } from '../shared/sanitize';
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
const PROMISE = '-# More to do: ';
export const promiseLine = (next: Pick<ContinuationChain, 'step' | 'maxSteps'>): string =>
  `${PROMISE}I go on with step ${next.step} of ${next.maxSteps} next. Press **Stop** to end this request.`;

/** The text of a result. A long report loses its end, and never the lines under it: they explain the button. */
export function resultText(ctx: Pick<Ctx, 'cleanUntrusted'>, report: string, under: string): string {
  const end = under && `\n${ctx.cleanUntrusted(under)}`;
  // The cut can open a link. Closing it takes a character or two.
  return neutralizeLinks(capDiscordText(ctx.cleanUntrusted(report), DISCORD_MAX - 2 - end.length)) + end;
}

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
  return ctx.db.requestOutcome(row.id) === 'stopped' ? '-# The next step was cancelled.' : `${PROMISE}this request goes on below.`;
}

/** How a request ended, in the words of this version: after an update that was undone, the database can have another one. */
export function endOf({ db }: Pick<GuildContext, 'db'>, row: InstructionRow): Ended {
  // Only player requests keep it.
  const saved = db.requestOutcome(row.id);
  if (saved !== null && Object.hasOwn(RECEIPT_LABELS, saved)) return saved as Ended;
  return row.status === 'stopped' ? 'stopped' : 'unverified';
}

/** The button for the request of a result as it fits now: a next step, a newer request, a stop or the time can have changed it. */
export function buttonNow(ctx: Db, row: InstructionRow): ReturnType<typeof resultRow> {
  if (promisedStep(ctx, row)) return resultRow(row.id, 'continuing', false);
  // The same request gets the same refusal, so it has no button from the start.
  const further = row.summary !== REFUSED_SUMMARY && ctx.db.resumeTarget(ctx.guildCfg.name, row.id);
  return further ? resultRow(row.id, endOf(ctx, row), false) : [];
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
    if (outcome === 'continuing' || outcome === 'stopped') await changePromise(ctx, row.id);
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
  if (last) await changePromise(ctx, last.id, `-# ${why}`);
}

/** Brings the label, the line about the next step and the button of a result in line with the queue. `why` is the line for a step that somebody ended. */
async function changePromise(ctx: Ctx, id: number, why?: string): Promise<void> {
  const { db } = ctx;
  const receipt = db.receiptOf(id);
  // The cache can still hold the text from before the result, and that text must not come back.
  const message = receipt && await ctx.channel?.messages?.fetch({ message: receipt, force: true });
  // Read after the wait: of two changes at once, the older one can get its message last.
  const row = db.getInstruction(id);
  if (!message || !row) return;
  const label = RECEIPT_LABELS[db.requestOutcome(id) === 'stopped' ? 'stopped' : 'continuing'];
  const lines = message.content.replace(/^\*\*[^*\n]+\*\*/, `**${label}**`).split('\n');
  // The promise is under the report, and the report can have such a line too.
  const at = lines.findLastIndex(l => l.startsWith(PROMISE));
  const content = at < 0 ? lines.join('\n')
    : resultText(ctx, lines.slice(0, at).join('\n'), [why ?? promiseNow(ctx, row), ...lines.slice(at + 1)].join('\n'));
  await message.edit({ content, components: buttonNow(ctx, row), allowedMentions: { parse: [] } });
}
