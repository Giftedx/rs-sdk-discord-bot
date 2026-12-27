// The next steps of long requests. A result that says "I go on with step 2" is a promise, and the step waits
// in the queue as a row with the wake "continue". A stop or the pause ends a waiting step here: the promise leaves
// the message, and the player gets a Continue button instead.
// The buttons under an older result follow the database too: a promise that ran, or a result that a player took
// further, has no button left.
import { REFUSED_SUMMARY } from '../agent/loop';
import { cardIsGone } from '../discord/status-card';
import type { InstructionRow } from '../orchestrator/db';
import { parseContinuation, type ContinuationChain } from '../shared/continuation';
import { readGoalSpec } from '../shared/goal';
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

type Ctx = Pick<GuildContext, 'db' | 'guildCfg' | 'channel' | 'log' | 'cleanUntrusted' | 'settle' | 'retryLater'>;
type Db = Pick<GuildContext, 'db' | 'guildCfg'>;

/** The line about the next step in a result. It keeps its first words, so that a change of plan finds it. */
const PROMISE = '-# More to do: ';
export const promiseLine = (next: Pick<ContinuationChain, 'step'>, autopilot = false): string =>
  `${PROMISE}${autopilot ? 'the autopilot repeats the work, and I check the result when it ends.' : `I go on with step ${next.step + 1} next.`} Press **Stop** to end this request.`;

/**
 * The request whose work the autopilot does now, or null. Its next step waits until the autopilot ends: a step before
 * that costs money and finds the goal half done.
 */
export function heldRequest({ db, guildCfg }: Db): number | null {
  const spec = readGoalSpec(db.getGoalSpec(guildCfg.name));
  return spec?.autopilot ? spec.request ?? null : null;
}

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
  if (request === null || db.lastResultOf(request) !== row.id) return null;
  const steps = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting' && r.wake === 'continue');
  return steps.map(r => parseContinuation(r.text)).find(step => step?.rootId === request) ?? null;
}

/** The line about the next step as it fits now, for a result that promised one. */
export function promiseNow(ctx: Db, row: InstructionRow): string {
  const step = promisedStep(ctx, row);
  if (step) return promiseLine(step, heldRequest(ctx) === step.rootId);
  return ctx.db.requestOutcome(row.id) === 'stopped' ? '-# The next step did not start.' : `${PROMISE}this request goes on below.`;
}

/** How a request ended, in the words of this version: after an update that was undone, the database can have another one. */
export function endOf({ db }: Pick<GuildContext, 'db'>, row: InstructionRow): Ended {
  // Only player requests keep it.
  const saved = db.requestOutcome(row.id);
  if (saved !== null && Object.hasOwn(RECEIPT_LABELS, saved)) return saved as Ended;
  return row.status === 'stopped' ? 'stopped' : 'unverified';
}

/** The first word of a result. A request that the game did not let start ends like a failed one. */
export function labelOf(ctx: Pick<GuildContext, 'db'>, row: InstructionRow): string {
  return row.status === 'stopped' && row.startedAt === null ? 'Not started' : RECEIPT_LABELS[endOf(ctx, row)];
}

/** The button for the request of a result as it fits now: a next step, a newer request, a stop or the time can have changed it. */
export function buttonNow(ctx: Db, row: InstructionRow): ReturnType<typeof resultRow> {
  if (promisedStep(ctx, row)) return resultRow(row.id, 'continuing', false);
  // The same request gets the same refusal, so it has no button from the start.
  const further = row.summary !== REFUSED_SUMMARY && ctx.db.resumeTarget(ctx.guildCfg.name, row.id);
  return further ? resultRow(row.id, endOf(ctx, row), false) : [];
}

const LATE = 'late_results';
/** So many results can wait for a change while Discord is away. */
const LATE_MAX = 20;

/** Tries the results again that Discord did not change. */
export function refreshLate(ctx: Ctx): void {
  const { db, guildCfg } = ctx;
  const ids = db.getSeen<number[]>(guildCfg.name, LATE)?.value ?? [];
  if (!ids.length) return;
  db.setSeen(guildCfg.name, LATE, []);
  for (const id of ids) void refreshResult(ctx, id);
}

/** Discord did not change this result. The executor tries it again a minute later, and so does the next start. */
function changeLater(ctx: Ctx, id: number): void {
  const { db, guildCfg } = ctx;
  const ids = db.getSeen<number[]>(guildCfg.name, LATE)?.value ?? [];
  db.setSeen(guildCfg.name, LATE, [...ids.filter(i => i !== id), id].slice(-LATE_MAX));
  ctx.retryLater?.();
}

/**
 * Brings the message of a result up to date: it keeps only the button and the promise that fit now. `why` is the
 * line for a next step that somebody ended. A failure is logged, and the change comes with a later try.
 */
export async function refreshResult(ctx: Ctx, id: number | null | undefined, why?: string): Promise<void> {
  const { db } = ctx;
  try {
    const row = id ? db.getInstruction(id) : null;
    const receipt = row && db.receiptOf(row.id);
    const messages = ctx.channel?.messages;
    if (!receipt || !messages) return;
    const ended = endOf(ctx, row);
    // Only a result that promised a step changes its words. A cancelled step makes it "stopped".
    if (ended !== 'continuing' && ended !== 'stopped') {
      await messages.edit(receipt, { components: buttonNow(ctx, row) });
      return;
    }
    // The cache can still hold the text from before the result, and that text must not come back.
    const message = await messages.fetch({ message: receipt, force: true });
    // The queue is read after the wait: of two changes at once, the older one can get its message last.
    const lines = message.content.replace(/^\*\*[^*\n]+\*\*/, `**${labelOf(ctx, row)}**`).split('\n');
    // The promise is under the report, and the report can have such a line too.
    const at = lines.findLastIndex(l => l.startsWith(PROMISE));
    const content = at < 0 ? lines.join('\n')
      : resultText(ctx, lines.slice(0, at).join('\n'), [why ? `-# ${why}` : promiseNow(ctx, row), ...lines.slice(at + 1)].join('\n'));
    await message.edit({ content, components: buttonNow(ctx, row), allowedMentions: { parse: [] } });
  } catch (err) {
    ctx.log(`the result of instruction ${id} was not changed: ${errText(err)}`);
    if (id && !cardIsGone(err)) changeLater(ctx, id);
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
 * Takes a row out of the queue. The result that it was to take further gets its button back. The message of a row
 * that a restart cut says that the work goes on, so that one changes too.
 */
export function cancelWaiting(ctx: Ctx, id: number, summary?: string): boolean {
  const before = ctx.db.resumedFrom(id)?.id;
  if (!ctx.db.cancelWaiting(id, summary)) return false;
  void refreshResult(ctx, before);
  ctx.settle?.();
  return true;
}

/**
 * Cancels the waiting next step of one request, or of every request. `summary` goes into the queue row.
 * `except`: a request that goes on. `why` takes the place of the promise in the last result of the request, so players read it.
 */
export function endNextSteps(ctx: Ctx, opts: { summary: string; why: string; request?: number; except?: number | null }): LostStep[] {
  const { db, guildCfg } = ctx;
  const lost: LostStep[] = [];
  for (const row of db.listQueue(guildCfg.name)) {
    if (row.status !== 'waiting' || row.wake !== 'continue') continue;
    const step = parseContinuation(row.text);
    if (opts.request !== undefined && step?.rootId !== opts.request) continue;
    if (step && step.rootId === opts.except) continue;
    if (!db.cancelWaiting(row.id, opts.summary) || !step) continue;
    lost.push({ request: step.rootId, user: row.user, userId: row.userId, text: step.request });
    void refreshResult(ctx, db.lastResultOf(step.rootId), opts.why);
  }
  if (lost.length) {
    ctx.settle?.();
    ctx.log(`${opts.summary} Waiting next step of ${lost.map(l => `request ${l.request}`).join(', ')} cancelled`);
  }
  return lost;
}
