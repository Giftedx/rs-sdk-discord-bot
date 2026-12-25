// The message of a request in the channel. "Working on" is a promise, and the process that made it can end first.
// So the database keeps the ID of that message (seen, key "working") until the message shows how the work ended.
// Whoever finds the ID after that (a stop, the next start, a run that lost its end) brings the message in line
// with its row here.
import type { AttachmentBuilder, TextChannel } from 'discord.js';
import { cardIsGone } from '../discord/status-card';
import type { InstructionRow } from '../orchestrator/db';
import { parseContinuation } from '../shared/continuation';
import { errText } from '../shared/runtime';
import { capCodePoints } from '../shared/sanitize';
import type { GuildContext } from './guild-context';
import type { resultRow } from './next-moves';
import { buttonNow, endOf, linkResult, promiseNow, resultText } from './next-steps';
import { RECEIPT_LABELS, wakeLabel } from './receipt';

type Ctx = Pick<GuildContext, 'db' | 'budget' | 'guildCfg' | 'channel' | 'stopping' | 'log' | 'clean' | 'cleanUntrusted'>;

const HEADER_TEXT_MAX = 250;

/**
 * The text of a row for players. A next step shows its request and its step. A row that the bot queued for
 * itself has a line for players first. What the AI reads after that is an order, and here it would look like
 * one to the players.
 */
export function rowDisplayText(row: { wake?: string; text: string }): string {
  const c = row.wake === 'continue' ? parseContinuation(row.text) : null;
  if (c) return `${c.request} (step ${c.step} of ${c.maxSteps})`;
  return row.wake === undefined || row.wake === 'instruction' ? row.text : row.text.split('\n', 1)[0]!;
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

/** Writes a result into the message of its request, or into a new message when that fails. Returns the ID of the message that shows it. */
export async function deliverResult(msg: EditableMessage | null, ch: TextChannel, done: ResultMessage, log: (line: string) => void): Promise<string | undefined> {
  const sendFallback = () =>
    ch.send(done).catch(() => (done.files.length > 0 ? ch.send({ ...done, files: [] }).catch(() => {}) : Promise.resolve()));
  if (!msg) return (await sendFallback())?.id;
  return msg.edit({ ...done, attachments: [] }).then(() => msg.id, async err => {
    if (cardIsGone(err)) return (await sendFallback())?.id;
    log(`edit failed: ${errText(err)}`);
    if (done.files.length > 0) {
      const editedWithoutFiles = await msg.edit({ ...done, files: [], attachments: [] }).then(() => true, () => false);
      if (editedWithoutFiles) return msg.id;
    }
    return (await sendFallback())?.id;
  });
}

const KEY = 'working';
export interface WorkMessage { row: number; message: string }

/** The message of the last row that ran, until it shows how the row ended. */
export function keptWorkMessage(ctx: Pick<Ctx, 'db' | 'guildCfg' | 'log'>): WorkMessage | null {
  try {
    return ctx.db.getSeen<WorkMessage | null>(ctx.guildCfg.name, KEY)?.value ?? null;
  } catch (err) {
    ctx.log(`the message of the last request was not found: ${errText(err)}`);
    return null;
  }
}

/** Remembers the message that says that this row runs. */
export function keepWorkMessage(ctx: Pick<Ctx, 'db' | 'guildCfg' | 'log'>, row: number, message: string): void {
  try {
    ctx.db.setSeen(ctx.guildCfg.name, KEY, { row, message } satisfies WorkMessage);
  } catch (err) {
    ctx.log(`the message of instruction ${row} was not kept: ${errText(err)}`);
  }
}

/** The channel shows how this row ended, in the message `shown`. */
export function resultShown(ctx: Ctx, row: number, shown: string): void {
  linkResult(ctx, row, shown);
  const kept = keptWorkMessage(ctx);
  // When Discord refused the edit, `shown` is a new message, and the first one still says that the work goes on.
  if (kept?.row === row && kept.message === shown) ctx.db.setSeen(ctx.guildCfg.name, KEY, null);
}

/**
 * The result of an ended row as plain text, from what the database keeps. A `copy` stands beside the message that
 * has the result, and only that message follows the queue: a copy promises no next step.
 */
export function savedResult(ctx: Ctx, row: InstructionRow, copy = false): ResultMessage {
  const ended = endOf(ctx, row);
  const report = [requestHead(ctx, RECEIPT_LABELS[ended], row), row.summary].filter(Boolean).join('\n');
  // The run of a row that is done was not stopped: somebody cancelled the step that it promised.
  const promised = ended === 'continuing' ? !copy : ended === 'stopped' && row.status === 'done';
  return {
    content: resultText(ctx, report, promised ? promiseNow(ctx, row) : ''),
    components: buttonNow(ctx, row),
    files: [],
    allowedMentions: { parse: [] },
  };
}

/**
 * Brings the message in line with its row: a row that a restart cut goes on, and a row that ended shows its
 * result. Failures are only logged. The ID stays then, so the next stop, start or request tries again.
 */
export async function settleWorkMessage(ctx: Ctx, work: WorkMessage): Promise<void> {
  const { db } = ctx;
  try {
    const ch = ctx.channel;
    if (!ch?.messages) return;
    const message: EditableMessage = { id: work.message, edit: payload => ch.messages.edit(work.message, payload) };
    // A message that somebody deleted promises nothing.
    const say = (content: string) => message.edit({ content, components: [], files: [], attachments: [], allowedMentions: { parse: [] } })
      .catch(err => { if (!cardIsGone(err)) throw err; });
    const row = db.getInstruction(work.row);
    const newest = keptWorkMessage(ctx);
    const kept = newest?.message === work.message;
    const active = row?.status === 'running' || row?.status === 'waiting';
    // A request that ran again after a restart has a newer message, and the result belongs there.
    const older = !kept && newest?.row === work.row;
    if (row && (active || older)) {
      // The message of a row that runs is right. At the monthly cap the queue ends a row that waits, and then the
      // message can say so.
      if (kept && (row.status === 'running' || ctx.budget.overCap())) return;
      // Nobody comes back to a message that is not kept, so it says only what stays true.
      const paused = kept && db.isPaused(ctx.guildCfg.name);
      const stopping = kept && ctx.stopping;
      const next = paused ? 'I am paused. This request goes on when an operator resumes me.'
        : stopping ? 'I go on with this request right after.' : 'I go on with this request below.';
      await say(ctx.cleanUntrusted(`${requestHead(ctx, stopping ? 'Restarting' : 'Restarted', row)}\n${next}`));
      // This is not the last word: somebody can still take the request out of the queue.
      return;
    }
    if (row) {
      const receipt = db.receiptOf(row.id);
      if (!receipt && db.requestOutcome(row.id)) {
        const shown = await deliverResult(message, ch, savedResult(ctx, row), ctx.log);
        if (!shown) return;
        linkResult(ctx, row.id, shown);
        // Discord refused the edit, and this message still says that the work goes on.
        if (shown !== work.message) return;
      } else if (receipt !== work.message) {
        // Another message shows this result and has the button, or nobody asked for this work.
        await say(savedResult(ctx, row, true).content);
      }
    }
    // The next row can have its own message by now.
    if (keptWorkMessage(ctx)?.message === work.message) db.setSeen(ctx.guildCfg.name, KEY, null);
  } catch (err) {
    ctx.log(`the message of the last request was not changed: ${errText(err)}`);
  }
}
