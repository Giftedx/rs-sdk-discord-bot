// The one way into the queue. A typed message, the 🤖 reaction, an accepted offer, an idea, Continue, the Answer form,
// "Go check the bank" and /queue all end here, so each of them meets the same limits and leaves the same row. The
// caller checks who asks and how often, and turns the result into its own words.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { hasVisible, neutralizeLinks, sliceCodePoints } from '../shared/sanitize';
import type { ChannelLine } from './addressee';
import type { GuildContext } from './guild-context';
import { rowDisplayText } from './work-message';

/** The longest request text that the queue takes. */
export const MAX_INSTRUCTION_CHARS = 1_000;
export const DEFAULT_MAX_QUEUED_PER_USER = 2;
export const CONFIRM_INST_PREFIX = 'confirm_inst:';
export const CANCEL_INST_PREFIX = 'cancel_inst:';
const CONFIRM_TTL_MS = 60_000;
const MAX_PENDING_CONFIRMS = 256;
const MAX_PENDING_CONFIRMS_PER_USER = 4;
/** So many requests keep the chat before them, and the link to their message, in memory. */
const MAX_REMEMBERED = 64;
const DESTRUCTIVE_RE = /\b(?:drop(?:ping|ped)?|discard(?:ing|ed|s)?|(?:throw(?:ing|n|s)?|threw)\s+away|(?:giv(?:e|es|ing|en)|gave)\s+away|destroy(?:ing|ed|s)?|(?:high\s*|low\s*)?alch(?:ing|ed|s)?|sell(?:ing|s)?\s+(?:my|all|everything|gear|items)|empt(?:y|ies|ied|ying)|clear(?:ing|ed|s)?\s+(?:my\s+|the\s+|your\s+)?(?:inv(?:entory)?|bag|backpack|bank|gear|equipment|items?|all|everything|notes?|scripts?)|wilderness|wildy|stak(?:e|es|ed|ing)|reset(?:ting|s)?|delet(?:e|es|ed|ing)|trad(?:e|es|ed|ing)|pk(?:ing|ed|s)?|pvp(?:ing)?)\b/i;

export type AdmitReason = 'full' | 'cooldown' | 'empty' | 'too_long' | 'user_limit';
export type AdmitResult = { ok: true; text: string } | { ok: false; reason: AdmitReason };

export interface AdmissionCheck {
  (userId: string, text: string, waiting: number, userWaiting?: number, opts?: { commit?: boolean }): AdmitResult;
  /** `answer`: the text answers a question of the bot, so the cooldown does not count. */
  check(userId: string, text: string, waiting: number, userWaiting?: number, answer?: boolean): AdmitResult;
  commit(userId: string): void;
  cooldownLeftMs(userId: string): number;
}

/** Checks a new request against length, cooldown, queue cap, and per-user queue limit. */
export function createAdmission(opts: { max: number; userCooldownMs: number; now?: () => number; maxTrackedUsers?: number; maxPerUser?: number }): AdmissionCheck {
  const now = opts.now ?? Date.now;
  const maxTracked = opts.maxTrackedUsers ?? 4_096;
  const maxPerUser = opts.maxPerUser ?? DEFAULT_MAX_QUEUED_PER_USER;
  const lastByUser = new Map<string, number>();

  function check(userId: string, text: string, waiting: number, userWaiting = 0, answer = false): AdmitResult {
    const t = text.trim();
    if (!hasVisible(t)) return { ok: false, reason: 'empty' };
    if (t.length > MAX_INSTRUCTION_CHARS) return { ok: false, reason: 'too_long' };
    if (!answer && cooldownLeftMs(userId) > 0) return { ok: false, reason: 'cooldown' };
    if (waiting >= opts.max) return { ok: false, reason: 'full' };
    if (userWaiting >= maxPerUser) return { ok: false, reason: 'user_limit' };
    return { ok: true, text: t };
  }

  function cooldownLeftMs(userId: string): number {
    const last = lastByUser.get(userId);
    if (last === undefined) return 0;
    return Math.max(0, opts.userCooldownMs - (now() - last));
  }

  function commit(userId: string): void {
    const ts = now();
    // Prune expired cooldown entries once the map grows so unique callers cannot accumulate forever.
    if (lastByUser.size >= 256) {
      const cutoff = ts - opts.userCooldownMs;
      for (const [k, at] of lastByUser) {
        if (at <= cutoff) lastByUser.delete(k);
      }
    }
    lastByUser.delete(userId);
    lastByUser.set(userId, ts);
    while (lastByUser.size > maxTracked) lastByUser.delete(lastByUser.keys().next().value as string);
  }

  const fn = ((userId: string, text: string, waiting: number, userWaiting = 0, callOpts?: { commit?: boolean }): AdmitResult => {
    const res = check(userId, text, waiting, userWaiting);
    if (res.ok && callOpts?.commit !== false) commit(userId);
    return res;
  }) as AdmissionCheck;
  fn.check = check;
  fn.commit = commit;
  fn.cooldownLeftMs = cooldownLeftMs;
  return fn;
}

export const ADMIT_TEXT: Record<AdmitReason, string> = {
  full: 'The queue is full. Try again later.',
  cooldown: 'Wait a little before your next request.',
  empty: 'Tell me what to do, or ask a question. For example: "chop some oak trees" or "what\'s in your bank?". Run /help or press **How to Play** for more ideas.',
  too_long: `That request is too long (max ${MAX_INSTRUCTION_CHARS.toLocaleString('en-US')} characters). Please shorten it a bit.`,
  user_limit: `You already have ${DEFAULT_MAX_QUEUED_PER_USER} requests waiting in the queue — use /cancel (or react ❌) to cancel one first.`,
};

/** What a player wants the account to do, from wherever it was said. */
export interface PlayerRequest {
  userId: string;
  /** The display name as Discord gives it. */
  author: string;
  text: string;
  /** The message of the player. Votes, ❌, an edit and a delete act on the request through it. */
  messageId?: string;
  /** The words of that message when they are not the request itself: an answer, "continue" or "yes". */
  said?: string;
  /** The result that this request takes further. */
  resumeId?: number;
  /** An answer to a question of the bot: the player may give it at once. */
  answer?: boolean;
  /** The chat before the request. */
  history?: readonly ChannelLine[];
}

/** `cap`: the monthly spend cap. `taken`: somebody took the result further before. `confirmations`: too many open prompts. */
export type RefusalReason = AdmitReason | 'cap' | 'taken' | 'confirmations';

export type Submitted =
  /** `started`: nothing was in its way, and the request runs already. */
  | { kind: 'queued'; id: number; text: string; started: boolean }
  /** Nothing is queued until the player presses Confirm in this prompt. */
  | { kind: 'confirm'; prompt: { content: string; components: [ActionRowBuilder<ButtonBuilder>] } }
  | { kind: 'refused'; reason: RefusalReason };

/** `forgetOffer` ends the open "Shall I ...?" of a player whose request was taken. */
export function createSubmitter(ctx: GuildContext, forgetOffer: (userId: string) => void) {
  const { cfg, guildCfg, db, budget } = ctx;
  const admit = createAdmission({ max: cfg.queueMax, userCooldownMs: cfg.userCooldownMs });
  // The prompts that wait for Confirm, by the token in their buttons. Never persisted.
  const staged = new Map<string, { request: PlayerRequest; expiresAt: number }>();
  // Not from 0: after a restart, the button of an old prompt would confirm a newer request.
  let lastToken = Date.now();
  /** The words of each message that asked for a row. An edit changes the request when they are the text of the row. */
  const asked = new Map<string, string>();

  const needsConfirm = (text: string): boolean =>
    cfg.confirmDestructive === true && guildCfg.allowedRoleId === null && DESTRUCTIVE_RE.test(text);

  /** Why the queue would not take this request now, or null. Changes nothing. */
  function refusal(req: Pick<PlayerRequest, 'userId' | 'text' | 'resumeId' | 'answer'>): RefusalReason | null {
    if (budget.overCap()) return 'cap';
    if (req.resumeId && !db.resumeTarget(guildCfg.name, req.resumeId)) return 'taken';
    const admitted = admit.check(req.userId, req.text, db.countWaiting(guildCfg.name), db.countWaitingByUser(guildCfg.name, req.userId), req.answer);
    return admitted.ok ? null : admitted.reason;
  }

  function submit(req: PlayerRequest, confirmed = false): Submitted {
    const reason = refusal(req);
    if (reason) return { kind: 'refused', reason };
    const text = req.text.trim();
    if (!confirmed && needsConfirm(text)) {
      const prompt = stage({ ...req, text });
      if (!prompt) return { kind: 'refused', reason: 'confirmations' };
      forgetOffer(req.userId);
      return { kind: 'confirm', prompt };
    }
    admit.commit(req.userId);
    const id = db.raw.transaction(() => {
      const next = db.enqueueInstruction(guildCfg.name, req.author, text, 'instruction', { userId: req.userId });
      if (req.messageId) db.setMessageId(next, req.messageId);
      if (req.resumeId) db.markResumed(req.resumeId, next);
      return next;
    })();
    remember(id, req);
    forgetOffer(req.userId);
    void ctx.card?.update();
    const idle = ctx.current === null;
    ctx.runNext();
    return { kind: 'queued', id, text, started: idle && ctx.current?.row.id === id };
  }

  function remember(id: number, req: PlayerRequest): void {
    const put = <K, V>(map: Map<K, V>, key: K, value: V) => {
      while (map.size >= MAX_REMEMBERED) map.delete(map.keys().next().value as K);
      map.set(key, value);
    };
    if (ctx.instructionHistory && req.history?.length) put(ctx.instructionHistory, id, req.history.slice(-6));
    if (req.messageId) put(asked, req.messageId, (req.said ?? req.text).trim());
  }

  /** Keeps a destructive request until its player confirms it. Null when too many of their prompts are open. */
  function stage(req: PlayerRequest): Extract<Submitted, { kind: 'confirm' }>['prompt'] | null {
    const now = Date.now();
    let open = 0;
    for (const [token, s] of staged) {
      if (s.expiresAt <= now) staged.delete(token);
      else if (s.request.userId === req.userId) open++;
    }
    if (open >= MAX_PENDING_CONFIRMS_PER_USER) return null;
    while (staged.size >= MAX_PENDING_CONFIRMS) staged.delete(staged.keys().next().value as string);
    const token = `${++lastToken}`;
    staged.set(token, { request: { ...req, ...(req.history ? { history: req.history.slice(-6) } : {}) }, expiresAt: now + CONFIRM_TTL_MS });
    const preview = neutralizeLinks(sliceCodePoints(ctx.cleanUntrusted(rowDisplayText(req)), 140));
    return {
      content: neutralizeLinks(`This can cost us items or progress. Shall I really do this: "${preview}"?`),
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`${CONFIRM_INST_PREFIX}${token}`).setLabel('Confirm').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`${CANCEL_INST_PREFIX}${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      )],
    };
  }

  return {
    submit,
    refusal,
    needsConfirm,
    asked,
    cooldownLeftMs: admit.cooldownLeftMs,
    /** The request behind a confirmation button, or null when it expired. */
    stagedRequest(token: string): PlayerRequest | null {
      const s = staged.get(token);
      if (s && s.expiresAt > Date.now()) return s.request;
      staged.delete(token);
      return null;
    },
    /** The newest request of this player that waits for Confirm, or null. */
    confirming(userId: string): { token: string; text: string } | null {
      const [token, s] = [...staged].findLast(([, s]) => s.request.userId === userId && s.expiresAt > Date.now()) ?? [];
      return token && s ? { token, text: s.request.text } : null;
    },
    /** The player confirmed or cancelled: the buttons work once. */
    unstage(token: string): void { staged.delete(token); },
    clear(): void {
      staged.clear();
      asked.clear();
    },
  };
}
