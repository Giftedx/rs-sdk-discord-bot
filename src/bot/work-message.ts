// The message of a request in the channel. "Working on" is a promise, and the process that made it can end first.
// So the database keeps the ID of that message (seen, key "working") until the message shows how the work ended.
// Whoever finds the ID after that (a stop, the next start, a run that lost its end) brings the message in line
// with its row here.
import type { AttachmentBuilder, MessageCreateOptions, TextChannel } from 'discord.js';
import { cardIsGone } from '../discord/status-card';
import type { InstructionRow } from '../orchestrator/db';
import { SNOWFLAKE } from '../shared/config';
import { CLARIFICATION, parseContinuation } from '../shared/continuation';
import { errText } from '../shared/runtime';
import { capCodePoints, capDiscordText, DISCORD_MAX } from '../shared/sanitize';
import type { GuildContext } from './guild-context';
import type { resultRow } from './next-moves';
import { buttonNow, endOf, labelOf, linkResult, promiseNow, requestOf, resultText } from './next-steps';
import { wakeLabel } from './receipt';
import { playerName } from './story';

type Ctx = Pick<GuildContext, 'db' | 'budget' | 'guildCfg' | 'channel' | 'stopping' | 'log' | 'clean' | 'cleanUntrusted'>;

const HEADER_TEXT_MAX = 250;

/**
 * The text of a row for players. A next step shows its request and its step. A row that the bot queued for
 * itself has a line for players first. What the AI reads after that is an order, and here it would look like
 * one to the players.
 */
export function rowDisplayText(row: { wake?: string; text: string }): string {
  const c = row.wake === 'continue' ? parseContinuation(row.text) : null;
  // The request itself was step 1.
  if (c) return `${asSaid(c.request)} (step ${c.step + 1})`;
  return row.wake === undefined || row.wake === 'instruction' ? asSaid(row.text) : row.text.split('\n', 1)[0]!;
}

/** The request and each answer of the player to a question of the bot. */
function asSaid(request: string): string {
  const [first, ...answers] = request.split(CLARIFICATION);
  return first + answers.map(a => ` (answer: ${a})`).join('');
}

/** The first line of a message about a row: what happens, for whom, and the request. */
export function requestHead(ctx: Pick<Ctx, 'clean'>, label: string, row: Pick<InstructionRow, 'wake' | 'user' | 'text'>): string {
  const what = ctx.clean(rowDisplayText(row)).replace(/\s+/g, ' ').trim();
  return `**${label}** (${wakeLabel(row.wake, row.user)}): ${capCodePoints(what, HEADER_TEXT_MAX)}`;
}

export interface ResultMessage {
  content: string;
  components: ReturnType<typeof resultRow>;
  files: AttachmentBuilder[];
  allowedMentions: { parse: [] };
}

/** A message that the bot can edit: one that it sent, or one that it knows only by its ID. */
export interface EditableMessage {
  id: string;
  edit(payload: ResultMessage & { attachments: [] }): Promise<unknown>;
}

/**
 * Shows a result: in `call`, a new message that calls the player, else in the message of its request, else in a
 * new message. Pictures that Discord refuses stay out. Returns the ID of the message that shows the result.
 */
export async function deliverResult(msg: EditableMessage | null, ch: TextChannel, done: ResultMessage, log: (line: string) => void, call: MessageCreateOptions | null = null): Promise<string | undefined> {
  let refused = false;
  const attempt = async <P extends { files?: readonly unknown[] }>(what: string, p: P, way: (p: P) => Promise<string>): Promise<string | undefined> => {
    try {
      return await way(p);
    } catch (err) {
      log(`${what} failed: ${errText(err)}`);
      if (p.files?.length && !cardIsGone(err)) return attempt(what, { ...p, files: [] }, way);
      const status = (err as { status?: number } | null)?.status ?? 0;
      refused = status >= 400 && status < 500;
      return undefined;
    }
  };
  const send = (p: MessageCreateOptions) => ch.send(p).then(m => m.id);
  const called = call && await attempt('send', call, send);
  if (called) return called;
  // Without the right to read older messages, Discord takes no reply at all. The result must not wait for that.
  const next = refused ? done : call ?? done;
  if (!msg) return next === call ? undefined : attempt('send', done, send);
  return await attempt('edit', done, p => msg.edit({ ...p, attachments: [] }).then(() => msg.id)) ?? attempt('send', next, send);
}

/** A player who asked this long ago can be in another channel, or in another app. */
export const CALL_AFTER_MS = 2 * 60_000;

/**
 * This message as one that calls the player of a request: an edit notifies nobody, and after a while "Working on"
 * is far up in the channel. Null when they asked less than CALL_AFTER_MS ago. Only the ID that Discord gave with
 * the request decides who is called, never a text.
 */
export function callPlayer(ctx: Pick<Ctx, 'db'>, request: number, message: MessageCreateOptions & { content: string }): MessageCreateOptions | null {
  const asked = ctx.db.getInstruction(request);
  if (!asked || Date.now() - asked.createdAt < CALL_AFTER_MS) return null;
  const answers = ctx.db.messageIdOf(request);
  const user = asked.userId && SNOWFLAKE.test(asked.userId) ? asked.userId : null;
  if (!answers && !user) return null;
  // The message can be the bot's own "Queued" notice, or deleted by now. So the last line names the player too.
  const line = user ? `\n-# <@${user}>` : '';
  return {
    ...message, content: capDiscordText(message.content, DISCORD_MAX - line.length) + line,
    ...(answers ? { reply: { messageReference: answers, failIfNotExists: false } } : {}),
    allowedMentions: { parse: [], ...(user ? { users: [user] } : {}), repliedUser: !!answers },
  };
}

/** A saved result that arrives late, as a message that calls the player like a result in time does. Null for a step that goes on. */
export function callLate(ctx: Pick<Ctx, 'db' | 'clean'>, row: InstructionRow, done: ResultMessage): MessageCreateOptions | null {
  const request = requestOf(row);
  const ended = ctx.db.requestOutcome(row.id);
  // The player knows of a stop of their own. The database does not know who took a next step out of the queue.
  const stop = `Stopped by ${playerName(row.user, ctx.clean)}`;
  const own = [`${stop}.`, `${stop} before I started.`].includes(row.summary?.split('\n').at(-1) ?? '');
  const cancelled = ended === 'stopped' && row.status === 'done';
  return request === null || ended === 'continuing' || own || cancelled ? null : callPlayer(ctx, request, done);
}

const KEY = 'working';
/** So many older messages can wait for their last words while Discord is away. */
const KEPT_MAX = 20;
/** `shown`: another message shows how the row ended. */
export interface WorkMessage { row: number; message: string; shown?: string }
type Keeper = Pick<Ctx, 'db' | 'guildCfg' | 'log'>;

/** The messages that do not show yet how their rows ended, the newest first. */
export function keptWorkMessages(ctx: Keeper): WorkMessage[] {
  try {
    const kept = ctx.db.getSeen<(WorkMessage & { older?: WorkMessage[] }) | null>(ctx.guildCfg.name, KEY)?.value;
    if (!kept) return [];
    const { older = [], ...newest } = kept;
    return [newest, ...older];
  } catch (err) {
    ctx.log(`the message of the last request was not found: ${errText(err)}`);
    return [];
  }
}

/** The message of the last row that ran, until it shows how the row ended. */
export const keptWorkMessage = (ctx: Keeper): WorkMessage | null => keptWorkMessages(ctx)[0] ?? null;

function keep(ctx: Keeper, [newest, ...older]: WorkMessage[]): void {
  ctx.db.setSeen(ctx.guildCfg.name, KEY, newest ? { ...newest, ...(older.length ? { older: older.slice(0, KEPT_MAX) } : {}) } : null);
}

/** Remembers the message that says that this row runs. */
export function keepWorkMessage(ctx: Keeper, row: number, message: string): void {
  try {
    keep(ctx, [{ row, message }, ...keptWorkMessages(ctx).filter(k => k.message !== message)]);
  } catch (err) {
    ctx.log(`the message of instruction ${row} was not kept: ${errText(err)}`);
  }
}

/** The channel shows how this row ended, in the message `shown`. */
export function resultShown(ctx: Ctx, row: number, shown: string): void {
  linkResult(ctx, row, shown);
  const kept = keptWorkMessages(ctx);
  // When `shown` is a new message, the first one still says that the work goes on.
  if (kept.some(k => k.row === row)) keep(ctx, kept.filter(k => k.message !== shown).map(k => k.row === row ? { ...k, shown } : k));
}

/** The result of an ended row as plain text, from what the database keeps. */
export function savedResult(ctx: Ctx, row: InstructionRow): ResultMessage {
  const ended = endOf(ctx, row);
  const report = [requestHead(ctx, labelOf(ctx, row), row), row.summary].filter(Boolean).join('\n');
  // The run of a row that is done was not stopped: somebody cancelled the step that it promised.
  const promised = ended === 'continuing' || (ended === 'stopped' && row.status === 'done');
  return {
    content: resultText(ctx, report, promised ? promiseNow(ctx, row) : ''),
    components: buttonNow(ctx, row),
    files: [],
    allowedMentions: { parse: [] },
  };
}

/**
 * Brings a kept message in line with its row: a row that a restart cut goes on, and a row that ended shows its
 * result. When another message has the result, this one goes away. Failures are only logged. The ID stays then,
 * so a later try can do it. Returns false when Discord did not take the change.
 */
export async function settleWorkMessage(ctx: Ctx, id: string): Promise<boolean> {
  const { db } = ctx;
  const all = keptWorkMessages(ctx);
  const at = all.findIndex(k => k.message === id);
  const work = all[at];
  if (!work) return true;
  try {
    const ch = ctx.channel;
    if (!ch?.messages) return true;
    const message: EditableMessage = { id: work.message, edit: payload => ch.messages.edit(work.message, payload) };
    // A message that somebody deleted promises nothing.
    const orGone = (err: unknown) => { if (!cardIsGone(err)) throw err; };
    const say = (content: string) => message.edit({ content, components: [], files: [], attachments: [], allowedMentions: { parse: [] } }).catch(orGone);
    const row = db.getInstruction(work.row);
    const active = row?.status === 'running' || row?.status === 'waiting';
    // A request that ran again after a restart has a newer message, and the result belongs there.
    const older = all.slice(0, at).some(k => k.row === work.row);
    if (row && (active || older)) {
      // The message of a row that runs is right. At the monthly cap the queue ends a row that waits, and then the
      // message can say so.
      if (!older && (row.status === 'running' || ctx.budget.overCap())) return true;
      // These are the last words of an older message, so they say only what stays true.
      const paused = !older && db.isPaused(ctx.guildCfg.name);
      const stopping = !older && ctx.stopping;
      const next = paused ? 'I am paused. This request goes on when an operator resumes me.'
        : stopping ? 'I go on with this request right after.' : 'I go on with this request below.';
      await say(ctx.cleanUntrusted(`${requestHead(ctx, stopping ? 'Restarting' : 'Restarted', row)}\n${next}`));
      // Somebody can still take the request out of the queue.
      if (!older) return true;
    } else if (row) {
      const receipt = db.receiptOf(row.id) ?? work.shown;
      if (!receipt && db.requestOutcome(row.id)) {
        const done = savedResult(ctx, row);
        const shown = await deliverResult(message, ch, done, ctx.log, callLate(ctx, row, done));
        if (!shown) return false;
        linkResult(ctx, row.id, shown);
        // This message still says that the work goes on.
        if (shown !== work.message) await ch.messages.delete(work.message).catch(orGone);
      } else if (!receipt) {
        // Its player took it back, or nobody asked for this work.
        await say(savedResult(ctx, row).content);
      } else if (receipt !== work.message) await ch.messages.delete(work.message).catch(orGone);
    }
    // The next row can have its own message by now.
    keep(ctx, keptWorkMessages(ctx).filter(k => k.message !== work.message));
    return true;
  } catch (err) {
    ctx.log(`the message of the last request was not changed: ${errText(err)}`);
    return false;
  }
}
