// Who ends what. "Stop" ends the work that runs, "cancel" takes back what is yours, and a reply to a message of a
// request, or its Stop button, means that request and no other work. Each answer names what ended.
import type { InstructionRow } from '../orchestrator/db';
import { capCodePoints, hasVisible, neutralizeLinks } from '../shared/sanitize';
import { isCancel, isUnambiguousStop, ownRequestAim } from './addressee';
import type { GuildContext, RunningInstruction } from './guild-context';
import { cancelWaiting, endNextSteps, heldRequest, requestOf, type LostStep } from './next-steps';
import { keptWorkMessages, rowDisplayText } from './work-message';

/** The member who ends something. */
export interface Who {
  id: string;
  /** The clean display name: a result says who stopped it. */
  name: string;
  operator: boolean;
}

/** `stopping`: the rest of the sentence "I am stopping ...". `said`: the whole answer. */
export type Ended = { stopping: string } | { said: string };
const answer = (e: Ended | null): string =>
  !e ? 'That request already ended.' : 'stopping' in e ? `Okay, I am stopping ${e.stopping}` : e.said;
const NOT_STARTED = 'Okay, I will not start what you just sent me.';
const TAKEN_OUT = 'An operator took this request out of the queue.';

/** What a player asked for and that has no row yet. */
interface NoRowYet {
  /** Ends every open "Shall I ...?". */
  endOffers(): void;
  /** Takes back a message of this player that can still become a request. False: it cannot. */
  takeBack(messageId: string, userId: string): boolean;
  /** Takes back the newest request of this player that waits for Confirm. Returns its words. */
  dropConfirm(userId: string): string | null;
}

/** The words of a row inside a sentence of the bot: one short line, without the full stop at its end. */
export function requestWords(ctx: Pick<GuildContext, 'cleanUntrusted'>, row: { wake?: string; text: string }): string {
  // The cut can break a link, so the links go last.
  return neutralizeLinks(capCodePoints(ctx.cleanUntrusted(rowDisplayText(row)).replace(/\s+/g, ' ').trim(), 120)).replace(/[\s.]+$/, '');
}

/** A name can have no visible character, and that would leave a hole in the sentence. */
export const visibleName = (name: string): string => hasVisible(name) ? name : 'a player';

export function createStopper(ctx: GuildContext, { endOffers, takeBack, dropConfirm }: NoRowYet) {
  const { db, guildCfg, cleanUntrusted, log } = ctx;
  const words = (row: { wake?: string; text: string }): string => requestWords(ctx, row);
  const nameOf = (row: { user: string }): string => visibleName(cleanUntrusted(row.user));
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
      .map(l => ({ own: isOwn(l, who), name: nameOf(l), text: words(l) }));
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
    if (!cur.abort.signal.aborted) Object.assign(cur, { stoppedBy: who.name, stoppedById: who.id });
    cur.abort.abort('user');
    return isRequest(cur.row) && !isOwn(cur.row, who) ? `${nameOf(cur.row)}'s request: ${words(cur.row)}` : 'what I was doing';
  }

  /** Takes a row out of the queue. Returns the answer, or null when it does not wait or is not theirs to take. */
  function removeWaiting(row: InstructionRow | null, who: Who): string | null {
    if (!row || row.guild !== guildCfg.name || row.status !== 'waiting') return null;
    // Removing a waiting autopilot run stops the autopilot, so the next tick does not queue it again.
    if (row.wake === 'autopilot') {
      const held = heldRequest(ctx);
      if (!ctx.stopAutopilot('cancelled by a user')) return null;
      if (held !== null) endNextSteps(ctx, { ...by(who), request: held });
      return 'Okay, I stopped the autopilot.';
    }
    const own = isOwn(row, who);
    // A timer has no requester: only an operator may take it out of the queue.
    if (!(isRequest(row) && (own || who.operator)) && !(row.wake === 'timer' && who.operator)) return null;
    const request = row.wake === 'continue' ? requestOf(row) : null;
    if (request !== null && request === heldRequest(ctx)) {
      const ended = endRequest(row.id, who);
      return ended ? answer(ended) : null;
    }
    const lost = request === null ? [] : endNextSteps(ctx, { ...by(who), request });
    // The player of a request that an operator takes out reads that in a result.
    const cancel = () => (own || row.wake !== 'instruction' ? cancelWaiting(ctx, row.id) : ctx.endEarly(row, TAKEN_OUT));
    if (!lost.length && !cancel()) return null;
    ctx.instructionHistory?.delete(row.id);
    log(`instruction ${row.id} cancelled by ${own ? 'its player' : 'an operator'}`);
    void ctx.card?.update();
    if (lost.length) return `Okay, ${lostText(lost, who)}`;
    const what = row.wake === 'timer' ? 'a timer' : own ? 'your request' : `${nameOf(row)}'s request`;
    return `Okay, I removed ${what} from the queue: ${words(row)}.`;
  }

  /** Takes back what a player just sent and the model still sorts. The bot marks each message with ❌ then. */
  const unsend = (messageIds: readonly string[], who: Who): boolean => messageIds.filter(id => takeBack(id, who.id)).length > 0;

  /** Ends the requests of messages that got their row in the meantime. Returns the sentences about them, or ''. */
  const endRowsOf = (messageIds: readonly string[], who: Who): string => messageIds.flatMap(id => {
    const row = db.rowByMessage(guildCfg.name, id);
    const ended = row && endRequest(row.id, who);
    return ended ? [answer(ended).replace('Okay, ', '')] : [];
  }).join(' ');

  function dropUnconfirmed(who: Who): string | null {
    const text = dropConfirm(who.id);
    return text === null ? null : `Okay, I took back your request: ${words({ text })}.`;
  }

  /**
   * Takes back the newest request of a player that has not started, also when only its next step waits. Null: there
   * is none. `justSent`: see `stopAll`.
   */
  function cancelNewest(who: Who, justSent: readonly string[]): string | null {
    const age = (r: InstructionRow) => requestOf(r) ?? r.id;
    const newest = db.listQueue(guildCfg.name)
      .filter(r => r.status === 'waiting' && isRequest(r) && isOwn(r, who))
      .sort((a, b) => age(b) - age(a))[0];
    const since = endRowsOf(justSent, who);
    const removed = unsend(justSent, who) ? NOT_STARTED
      : since ? `Okay, ${since}`
      : dropUnconfirmed(who) ?? removeWaiting(newest ?? null, who);
    const cur = ctx.current;
    if (!removed || !cur?.agent || cur.abort.signal.aborted) return removed;
    const other = isOwn(cur.row, who) ? 'Your other request'
      : cur.row.wake === 'autopilot' ? 'The autopilot'
      : isRequest(cur.row) ? `${nameOf(cur.row)}'s request` : 'My other work';
    return `${removed} ${other} goes on. Say stop to end it.`;
  }

  const noneWaits = (): string => `You have no request in the queue.${ctx.current ? ' Say stop to end the work that runs now.' : ''}`;

  /** After Continue or an answer, a request goes on in a new row. The one that runs or waits now, else row `id` itself. */
  function goesOnAs(id: number): number {
    const request = requestOf(db.getInstruction(id));
    const takesFurther = (row: InstructionRow): boolean => {
      for (let from = db.resumedFrom(requestOf(row) ?? 0); from; from = db.resumedFrom(from.rootId)) if (from.rootId === request) return true;
      return false;
    };
    return db.listQueue(guildCfg.name).find(takesFurther)?.id ?? id;
  }

  /**
   * True when a stop of this work also ends the autopilot: it is a run of the autopilot, or the request that just
   * started it. The stop of another request ends only that request.
   */
  const endsAutopilot = (row: InstructionRow): boolean =>
    row.wake === 'autopilot' || (requestOf(row) !== null && requestOf(row) === heldRequest(ctx));

  /** Ends the request of row `id`, whichever of its steps runs or waits, and no other work. Null: it has ended. */
  function endRequest(id: number, who: Who): Ended | null {
    const row = db.getInstruction(goesOnAs(id));
    if (!row || row.guild !== guildCfg.name) return null;
    const cur = running(row.id);
    if (cur?.agent) {
      endOffers();
      const what = abortWork(cur, who);
      const held = heldRequest(ctx);
      const autopilotOff = endsAutopilot(cur.row) && ctx.stopAutopilot('stopped by a user');
      // The request that started the autopilot ends with it. Else its next step starts the autopilot again.
      if (autopilotOff && held !== null) endNextSteps(ctx, { ...by(who), request: held });
      return { stopping: `${what}.${autopilotOff ? ' The autopilot is off.' : ''}` };
    }
    const request = requestOf(row);
    // The autopilot does the work of this request, so it ends too.
    const autopilotOff = request !== null && request === heldRequest(ctx);
    const lost = request === null ? [] : endNextSteps(ctx, { ...by(who), request });
    if (lost.length) {
      endOffers();
      if (autopilotOff) {
        if (ctx.current?.agent && ctx.current.row.wake === 'autopilot') abortWork(ctx.current, who);
        ctx.stopAutopilot('stopped by a user');
      }
      return { said: `Okay, ${lostText(lost, who)}${autopilotOff ? ' The autopilot is off.' : ''}` };
    }
    if (cur) return { said: 'I am wrapping up that request right now.' };
    if (row.status !== 'waiting') return null;
    return { said: removeWaiting(row, who) ?? 'Only the player who sent that request, or an operator, can cancel it.' };
  }

  /**
   * A plain stop: it ends the work that runs and every waiting next step, also of other players. `target` is the row
   * that ran when the stop was sent, read before any await: a late stop never aborts work that started since. Only
   * `justSent` can have, the messages of the same player that the model still sorted then: the last word counts.
   */
  function stopAll(who: Who, target: number | null, justSent: readonly string[]): string {
    endOffers();
    const cur = target === null ? null : running(target);
    // A stop of work that runs no more also ends the autopilot. While the autopilot goes on, the request that it
    // works for keeps its next step: else nobody checks the goal.
    const held = heldRequest(ctx);
    const autopilotOff = (!cur || endsAutopilot(cur.row)) && ctx.stopAutopilot('stopped by a user');
    const lost = endNextSteps(ctx, { ...by(who), except: autopilotOff ? null : held });
    const unsent = unsend(justSent, who);
    const steps = lost.length ? lostText(lost, who, cur || autopilotOff ? 'also ' : '') : '';
    const rest = [steps, endRowsOf(justSent, who)].filter(Boolean).join(' ');
    const also = rest && ` ${rest}`;
    if (cur) {
      const now = cur.agent ? `Okay, I am stopping ${abortWork(cur, who)}.` : 'I am wrapping up that request right now.';
      return `${now}${autopilotOff ? ' The autopilot is off.' : ''}${also}`;
    }
    if (autopilotOff) return `Okay, I stopped the autopilot.${also}`;
    if (rest) return `Okay, ${rest}`;
    if (unsent) return NOT_STARTED;
    if (target !== null) return answer(null);
    // A login, an outage or a pause holds the queue back.
    const removed = cancelNewest(who, []);
    const next = db.listQueue(guildCfg.name).find(r => r.status === 'waiting' && isRequest(r) && (!removed || isOwn(r, who)));
    if (removed) return next ? `${removed} Your other request still waits: ${words(next)}.` : removed;
    if (!next) return 'I am not doing anything right now.';
    const how = who.operator ? `Use /cancel with the ID ${next.id} to take it out.` : `Only ${nameOf(next)} or an operator can take it out.`;
    return `Nothing runs yet. ${nameOf(next)}'s request waits: ${words(next)}. ${how}`;
  }

  /** The row that a message belongs to: the message of the player, a result, or one that says that the work goes on. */
  const rowOfMessage = (messageId: string): number | null =>
    db.rowByMessage(guildCfg.name, messageId)?.id ?? keptWorkMessages(ctx).find(k => k.message === messageId)?.row ?? null;

  /** The answer to a typed stop or cancel. `target`, `justSent`: see `stopAll`. `repliedTo`: the message that it replies to. */
  function byMessage(text: string, who: Who, target: number | null, justSent: readonly string[], repliedTo?: string): string {
    const own = ownRequestAim(text);
    if (repliedTo && takeBack(repliedTo, who.id)) return NOT_STARTED;
    const replied = repliedTo ? rowOfMessage(repliedTo) : null;
    if (replied !== null) {
      const ended = endRequest(replied, who);
      if (ended) return answer(ended);
      // The reply means that request, so the work of somebody else goes on. Under work of the bot itself it is a plain stop.
      if (!own && (isCancel(text) || requestOf(db.getInstruction(replied)) !== null)) {
        return answer(null) + (ctx.current ? ' To end the work that runs now, press **Stop** on my message about it, or use /stop.' : '');
      }
    }
    const ran = target === null ? null : db.getInstruction(target);
    const ownRan = ran !== null && isOwn(ran, who);
    // "Cancel" alone takes back an own request before it ends the work of somebody else.
    const bareCancel = isCancel(text) && isUnambiguousStop(text);
    if (own === 'waiting' || ((own === 'running' || bareCancel) && !ownRan)) {
      const removed = cancelNewest(who, justSent);
      if (removed) return removed;
    }
    if (!own) return stopAll(who, target, justSent);
    // "Stop my request" means the one that ran when it was sent. One that waited then can run by now.
    const mine = own === 'running' && ownRan ? ran : ctx.current?.row ?? null;
    return mine && isOwn(mine, who) ? answer(endRequest(mine.id, who)) : noneWaits();
  }

  return { byMessage, stopAll, endRequest, abortWork, removeWaiting, cancelNewest, noneWaits };
}
