// Who ends what. "Stop" ends the work that runs, "cancel" takes back what is yours, and a reply to a message of a
// request, or its Stop button, means that request and no other work. Each answer names what ended.
import type { InstructionRow } from '../orchestrator/db';
import { bounded } from '../shared/runtime';
import { capCodePoints, neutralizeLinks } from '../shared/sanitize';
import { isCancel, isUnambiguousStop, ownRequestAim } from './addressee';
import { rowDisplayText } from './executor';
import type { GuildContext, RunningInstruction } from './guild-context';
import { STOP_BTN_PREFIX } from './next-moves';
import { endNextSteps, requestOf, type LostStep } from './next-steps';

/** So long a stop waits for the message that it replies to. */
const FETCH_MS = 3_000;
const STOP_BTN_RE = new RegExp(`"${STOP_BTN_PREFIX}(\\d+)"`);

/** The member who ends something. */
export interface Who {
  id: string;
  /** The clean display name: a result says who stopped it. */
  name: string;
  operator: boolean;
}

/** `stopping`: the rest of the sentence "I am stopping ...". `said`: the whole answer. */
export type Ended = { stopping: string } | { said: string };

/** The words of a row inside a sentence of the bot: one short line, without the full stop at its end. */
export function requestWords(ctx: Pick<GuildContext, 'cleanUntrusted'>, row: { wake?: string; text: string }): string {
  // The cut can break a link, so the links go last.
  return neutralizeLinks(capCodePoints(ctx.cleanUntrusted(rowDisplayText(row)).replace(/\s+/g, ' ').trim(), 120)).replace(/[\s.]+$/, '');
}

/** `endOffers` ends every open "Shall I ...?". */
export function createStopper(ctx: GuildContext, endOffers: () => void) {
  const { db, guildCfg, cleanUntrusted, log } = ctx;
  const words = (row: { wake?: string; text: string }): string => requestWords(ctx, row);
  const isRequest = (row: InstructionRow): boolean => row.wake === 'instruction' || row.wake === 'continue';
  const isOwn = (row: { userId: string | null }, who: Who): boolean => row.userId !== null && row.userId === who.id;
  // Players read the name in the result. The row of the step and the journal keep none.
  const by = (who: Who) => ({ summary: 'Stopped by a player.', why: `Stopped by ${who.name}.` });

  /** The work that runs now, when it is row `id` or a later step of the same request. */
  function running(id: number): RunningInstruction | null {
    const cur = ctx.current;
    const request = requestOf(db.getInstruction(id));
    return cur && (cur.row.id === id || (request !== null && requestOf(cur.row) === request)) ? cur : null;
  }

  /** Names the requests that lost their next step: else their players wait for nothing. */
  function lostText(lost: readonly LostStep[], who: Who, also = ''): string {
    // The sender knows what they stopped, so the others go first.
    const named = [...lost].sort((a, b) => Number(isOwn(a, who)) - Number(isOwn(b, who)))
      .map(l => ({ own: isOwn(l, who), name: cleanUntrusted(l.user), text: words(l) }));
    const [first] = named;
    if (named.length === 1) {
      return `I ${also}ended the next step of ${first!.own ? 'your request' : first!.name}: ${first!.text}. ${first!.own ? 'You' : first!.name} can say continue.`;
    }
    const two = named.slice(0, 2).map(l => `${l.own ? 'your request' : l.name} (${l.text})`);
    return `I ${also}ended the next steps of ${named.length > 2 ? `${two.join(', ')} and ${named.length - 2} more` : two.join(' and ')}. Each player can say continue.`;
  }

  /** Aborts the work that runs, in the name of a member. Returns what it was, as in "I am stopping ...". */
  function abortWork(cur: RunningInstruction, who: Who): string {
    // Of two members who stop it at once, the result names the first.
    if (!cur.abort.signal.aborted) cur.stoppedBy = who.name;
    cur.abort.abort('user');
    return isRequest(cur.row) && !isOwn(cur.row, who) ? `${cleanUntrusted(cur.row.user)}'s request: ${words(cur.row)}` : 'what I was doing';
  }

  /** Takes a row out of the queue. Returns the answer, or null when it does not wait or is not theirs to take. */
  function removeWaiting(row: InstructionRow | null, who: Who): string | null {
    if (!row || row.guild !== guildCfg.name || row.status !== 'waiting') return null;
    // Removing a waiting autopilot run stops the autopilot, so the next tick does not queue it again.
    if (row.wake === 'autopilot') return ctx.stopAutopilot('cancelled by a user') ? 'Okay, I stopped the autopilot.' : null;
    const own = isOwn(row, who);
    // A timer has no requester: only an operator may take it out of the queue.
    if (!(isRequest(row) && (own || who.operator)) && !(row.wake === 'timer' && who.operator)) return null;
    const request = row.wake === 'continue' ? requestOf(row) : null;
    const lost = request === null ? [] : endNextSteps(ctx, { ...by(who), request });
    if (!lost.length && !db.cancelWaiting(row.id)) return null;
    ctx.instructionHistory?.delete(row.id);
    log(`instruction ${row.id} cancelled by ${own ? 'its player' : 'an operator'}`);
    void ctx.card?.update();
    if (lost.length) return `Okay, ${lostText(lost, who)}`;
    const what = row.wake === 'timer' ? 'a timer' : own ? 'your request' : `${cleanUntrusted(row.user)}'s request`;
    return `Okay, I removed ${what} from the queue: ${words(row)}.`;
  }

  /** Takes back the newest request of a player that waits, also when only its next step waits. Null: none does. */
  function cancelNewest(who: Who): string | null {
    const age = (r: InstructionRow) => requestOf(r) ?? r.id;
    const newest = db.listQueue(guildCfg.name)
      .filter(r => r.status === 'waiting' && isRequest(r) && isOwn(r, who))
      .sort((a, b) => age(b) - age(a))[0];
    const removed = removeWaiting(newest ?? null, who);
    const cur = ctx.current;
    if (!removed || !cur?.agent) return removed;
    const other = isOwn(cur.row, who) ? 'Your other request'
      : cur.row.wake === 'autopilot' ? 'The autopilot'
      : isRequest(cur.row) ? `${cleanUntrusted(cur.row.user)}'s request` : 'My other work';
    return `${removed} ${other} goes on. Say stop to end it.`;
  }

  const noneWaits = (): string => `You have no request in the queue.${ctx.current ? ' Say stop to end the work that runs now.' : ''}`;

  /** Ends the request of row `id`, whichever of its steps runs or waits, and no other work. Null: it has ended. */
  function endRequest(id: number, who: Who): Ended | null {
    const row = db.getInstruction(id);
    if (!row || row.guild !== guildCfg.name) return null;
    const cur = running(id);
    if (cur?.agent) {
      endOffers();
      const what = abortWork(cur, who);
      // The stop of an autopilot run ends the autopilot. The stop of a player's request ends only that request.
      const autopilotOff = cur.row.wake === 'autopilot' && ctx.stopAutopilot('stopped by a user');
      return { stopping: `${what}.${autopilotOff ? ' The autopilot is off.' : ''}` };
    }
    const request = requestOf(row);
    const lost = request === null ? [] : endNextSteps(ctx, { ...by(who), request });
    if (lost.length) {
      endOffers();
      return { said: `Okay, ${lostText(lost, who)}` };
    }
    if (cur) return { said: 'I am wrapping up that request right now.' };
    if (row.status !== 'waiting') return null;
    return { said: removeWaiting(row, who) ?? 'Only the player who sent that request, or an operator, can cancel it.' };
  }

  /**
   * A plain stop: it ends the work that runs and every waiting next step, also of other players. `target` is the row
   * that ran when the stop was sent, read before any await: a late stop never aborts work that started since.
   */
  function stopAll(who: Who, target: number | null): string {
    endOffers();
    const cur = target === null ? null : running(target);
    // A stop of an autopilot run, or a stop of work that runs no more, also ends the autopilot. A stop of a
    // player's request that came between autopilot runs ends only that request.
    const autopilotOff = (!cur || cur.row.wake === 'autopilot') && ctx.stopAutopilot('stopped by a user');
    const lost = endNextSteps(ctx, by(who));
    const also = lost.length ? ` ${lostText(lost, who, 'also ')}` : '';
    if (cur) {
      const now = cur.agent ? `Okay, I am stopping ${abortWork(cur, who)}.` : 'I am wrapping up that request right now.';
      return `${now}${autopilotOff ? ' The autopilot is off.' : ''}${also}`;
    }
    if (autopilotOff) return `Okay, I stopped the autopilot.${also}`;
    if (lost.length) return `Okay, ${lostText(lost, who)}`;
    return target === null ? 'I am not doing anything right now.' : 'That request already ended.';
  }

  /** The row that a message belongs to: the message of the player, a result or the "Working on" message. */
  async function rowOfMessage(messageId: string): Promise<number | null> {
    const known = db.rowByMessage(guildCfg.name, messageId);
    if (known) return known.id;
    // The database learns the "Working on" message only when its work has ended, but its Stop button names the row.
    const message = await bounded(ctx.channel?.messages?.fetch(messageId), FETCH_MS);
    const row = STOP_BTN_RE.exec(JSON.stringify(message?.components ?? []))?.[1];
    return row ? Number(row) : null;
  }

  /** The answer to a typed stop or cancel. `target`: see `stopAll`. `repliedTo`: the message that it replies to. */
  async function byMessage(text: string, who: Who, target: number | null, repliedTo?: string): Promise<string> {
    const say = (e: Ended | null): string =>
      !e ? 'That request already ended.' : 'stopping' in e ? `Okay, I am stopping ${e.stopping}` : e.said;
    const own = ownRequestAim(text);
    const replied = repliedTo ? await rowOfMessage(repliedTo) : null;
    if (replied !== null) {
      const ended = endRequest(replied, who);
      if (ended || (isCancel(text) && !own)) return say(ended);
    }
    const ran = target === null ? null : db.getInstruction(target);
    const ownRan = ran !== null && isOwn(ran, who);
    // "Cancel" alone takes back an own request before it ends the work of somebody else.
    const bareCancel = isCancel(text) && isUnambiguousStop(text);
    if (own === 'waiting' || ((own === 'running' || bareCancel) && !ownRan)) {
      const removed = cancelNewest(who);
      if (removed) return removed;
    }
    if (!own) return stopAll(who, target);
    // "Stop my request" means the one that ran when it was sent. One that waited then can run by now.
    const mine = own === 'running' && ownRan ? ran : ctx.current?.row ?? null;
    return mine && isOwn(mine, who) ? say(endRequest(mine.id, who)) : noneWaits();
  }

  return { byMessage, stopAll, endRequest, abortWork, removeWaiting, cancelNewest, noneWaits };
}
