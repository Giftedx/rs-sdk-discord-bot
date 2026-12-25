// Per-guild Discord message, reaction, slash-command, and button interaction router, plus info-card
// data lookup, role caching, small-model classification/answering, and operator pause/cancel controls.
import {
  ActionRowBuilder, type AttachmentBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type GuildMember, type Message, type ModalSubmitInteraction,
} from 'discord.js';
import { requestedWalk, requiresWalkMode } from '../agent/walk';
import { searchKnowledge } from '../agent/knowledge';
import { lookupWorldFacts, placeFactsForQuestion } from '../agent/world-facts';
import { xpChartData } from '../cards/xp-chart';
import { pictureFile } from '../discord/adapters';
import { xpGains } from '../discord/posts';
import { isThumbsUp, QueueVotes, type ReactionInput } from '../discord/queue-votes';
import { STATUS_ID } from '../discord/status-card';
import { periodBounds } from '../orchestrator/budget';
import type { InstructionRow } from '../orchestrator/db';
import type { CompactState as WakeState } from '../orchestrator/wakes';
import { storyData, storyText } from './story';
import { createRateLimit, createSemaphore } from '../shared/concurrency';
import { formatPlace } from '../shared/regions';
import { goalTarget, progressBar, shortDuration } from '../shared/goal';
import { CLARIFICATION } from '../shared/continuation';
import type { SlayerTask } from '../events/slayer';
import { errText } from '../shared/runtime';
import { questsData, questsText } from './quests';
import { questKey, questNames, worldKnowledge } from '../shared/world-knowledge';
import { capCodePoints, capDiscordText, DISCORD_MAX, hasVisible, neutralizeLinks, sliceCodePoints } from '../shared/sanitize';
import { classifyMessageWithSystem, isOwnRequestCancel, isPlainStop, isUnambiguousStop, type ChannelLine } from './addressee';
import { offeredAction, offerReply, parseQuickAnswerRaw, questionParts, type QuickAnswer } from './answer';
import { lastInstructionText, MAX_PENDING_TIMERS } from './executor';
import type { GuildContext, Inspection } from './guild-context';
import {
  bankData, bankText, equipmentData, equipmentText, geData, geText, inventoryData, inventoryText, nearbyData, nearbyText, pickInfoCard, prayerData, prayerText, shopData, shopText, skillsData, skillsText, slayerLine, tradeData, tradeText,
  type BankSeen, type GeSeen, type InfoKind, type ShopSeen, type TradeSeen,
} from './info-cards';
import { helpEmbed, welcomeText } from './help-text';
import { dialogueData } from './dialogue';
import { drawInspection, inspectionArt, inspectionFilename } from './inspection-art';
import {
  ANSWER_BTN_PREFIX, ANSWER_INPUT_ID, ANSWER_MODAL_PREFIX, BOARD_BTN_ID, BOARD_SIZE, boardData, boardText, CONTINUE_BTN_PREFIX, IDEA_BTN_PREFIX, ideaByKey, ideaRow, nextIdeas, STOP_BTN_PREFIX,
} from './next-moves';
import { endNextSteps, requestOf } from './next-steps';
import { friendlyTabNote, restingCardNote, type CardRequest } from './receipt';

const SMALL_TIMEOUT_MS = 30_000;
const QUESTION_COOLDOWN_MS = 5_000;
const BUTTON_COOLDOWN_MS = 5_000;
const ROLE_CACHE_TTL_MS = 30_000;
const REFUSAL_REPLY_USER_MS = 30_000;
const REFUSAL_REPLIES_PER_GUILD_MINUTE = 10;
const CONFIRM_TTL_MS = 60_000;
const MAX_PENDING_CONFIRMS = 256;
const MAX_PENDING_CONFIRMS_PER_USER = 4;
const MAX_INSTRUCTION_HISTORY = 64;
const DESTRUCTIVE_RE = /\b(?:drop(?:ping|ped)?|discard(?:ing|ed|s)?|(?:throw(?:ing|n|s)?|threw)\s+away|(?:giv(?:e|es|ing|en)|gave)\s+away|destroy(?:ing|ed|s)?|(?:high\s*|low\s*)?alch(?:ing|ed|s)?|sell(?:ing|s)?\s+(?:my|all|everything|gear|items)|empt(?:y|ies|ied|ying)|clear(?:ing|ed|s)?\s+(?:my\s+|the\s+|your\s+)?(?:inv(?:entory)?|bag|backpack|bank|gear|equipment|items?|all|everything|notes?|scripts?)|wilderness|wildy|stak(?:e|es|ed|ing)|reset(?:ting|s)?|delet(?:e|es|ed|ing)|trad(?:e|es|ed|ing)|pk(?:ing|ed|s)?|pvp(?:ing)?)\b/i;

// A failed sort drops a plain message. During an API outage that is every message, so the guild
// gets one notice per window instead of silence (2026-11-28: 23 messages dropped with no reply).
const SORT_FAILED_NOTICE_MS = 30 * 60_000;
export const SORT_FAILED_NOTICE = 'I could not read that message, so I may have missed a request. React 🤖 to it or mention me to send it for sure, or try again in a few minutes.';
// The author of a message that the bot did not take can react 🤖 to send it as a mention, once,
// within this window (2026-12-03: "get all the items you need for goblin diplomacy" sorted as chat).
export const PROMOTE_WINDOW_MS = 10 * 60_000;
const MAX_PROMOTABLE = 256;
/** The longest instruction text that the queue takes. */
export const MAX_INSTRUCTION_CHARS = 1_000;
export const DEFAULT_MAX_QUEUED_PER_USER = 2;

export type AdmitResult = { ok: true; text: string } | { ok: false; reason: 'full' | 'cooldown' | 'empty' | 'too_long' | 'user_limit' };

export interface AdmissionCheck {
  (userId: string, text: string, waiting: number, userWaiting?: number, opts?: { commit?: boolean }): AdmitResult;
  check(userId: string, text: string, waiting: number, userWaiting?: number): AdmitResult;
  commit(userId: string): void;
  cooldownLeftMs(userId: string): number;
}

/** Checks a new instruction against length, cooldown, queue cap, and per-user queue limit. */
export function createAdmission(opts: { max: number; userCooldownMs: number; now?: () => number; maxTrackedUsers?: number; maxPerUser?: number }): AdmissionCheck {
  const now = opts.now ?? Date.now;
  const maxTracked = opts.maxTrackedUsers ?? 4_096;
  const maxPerUser = opts.maxPerUser ?? DEFAULT_MAX_QUEUED_PER_USER;
  const lastByUser = new Map<string, number>();

  function check(userId: string, text: string, waiting: number, userWaiting = 0): AdmitResult {
    const t = text.trim();
    if (t === '') return { ok: false, reason: 'empty' };
    if (t.length > MAX_INSTRUCTION_CHARS) return { ok: false, reason: 'too_long' };
    const ts = now();
    const last = lastByUser.get(userId);
    if (last !== undefined && ts - last < opts.userCooldownMs) return { ok: false, reason: 'cooldown' };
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

export const ADMIT_TEXT: Record<Exclude<AdmitResult, { ok: true }>['reason'], string> = {
  full: 'The queue is full. Try again later.',
  cooldown: 'Wait a little before your next instruction.',
  empty: 'Try telling me what to do or asking a question! For example: "chop some oak trees" or "what\'s in your bank?". Run /help or click **How to Play** for more ideas.',
  too_long: `That request is too long (max ${MAX_INSTRUCTION_CHARS.toLocaleString('en-US')} characters). Please shorten it a bit.`,
  user_limit: `You already have ${DEFAULT_MAX_QUEUED_PER_USER} requests waiting in the queue — use /cancel (or react ❌) to cancel one first.`,
};

export const STORY_BTN_ID = 'story';
export const SKILLS_BTN_ID = 'skills';
export const INVENTORY_BTN_ID = 'inventory';
export const EQUIPMENT_BTN_ID = 'equipment';
export const BANK_BTN_ID = 'bank';
export const QUESTS_BTN_ID = 'quests';
export const GE_BTN_ID = 'ge';
export const NEARBY_BTN_ID = 'nearby';
export const DIALOGUE_BTN_ID = 'dialogue';
export const PRAYER_BTN_ID = 'prayer';
export const HELP_BTN_ID = 'how_to_play';
/** Opens the cards that have no button of their own on the status card. */
export const MORE_BTN_ID = 'more';
/** The button under "I haven't opened the bank yet": it queues CHECK_BANK_INSTRUCTION like a typed request. */
export const CHECK_BANK_BTN_ID = 'check_bank';
export const CHECK_BANK_INSTRUCTION = 'walk to the nearest bank and open it';
/** At most this many welcome replies per guild and minute, so a raid of new members cannot flood the channel. */
const WELCOMES_PER_GUILD_MINUTE = 5;
const welcomeKey = (userId: string): string => `welcomed:${userId}`;
export const PAUSE_BTN_ID = 'pause_bot';
export const RESUME_BTN_ID = 'resume_bot';
const PAUSED_PREFIX = '**[PAUSED]**\n';
export const CANCEL_BTN_PREFIX = 'cancel_wait:';
export const CANCEL_TIMER_BTN_PREFIX = 'cancel_timer:';
export const CONFIRM_INST_PREFIX = 'confirm_inst:';
export const CANCEL_INST_PREFIX = 'cancel_inst:';

/** A due time as the Status list shows it, e.g. `14:05 UTC`. */
const utcClock = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/** Discord's button label limit, which discord.js checks in UTF-16 units. */
const BUTTON_LABEL_MAX = 80;
const BUTTON_LABEL_TEXT_CODE_POINTS = 60;

/**
 * A button label of a fixed `prefix` and untrusted `text`: at most 60 code points of the text and
 * at most 80 UTF-16 units in all, cut on whole code points so an emoji is never split in half.
 */
function buttonLabel(prefix: string, text: string): string {
  const capped = capCodePoints(text, BUTTON_LABEL_TEXT_CODE_POINTS);
  if (prefix.length + capped.length <= BUTTON_LABEL_MAX) return `${prefix}${capped}`;
  const room = BUTTON_LABEL_MAX - prefix.length - 1;
  let kept = '';
  for (const cp of capped) {
    if (kept.length + cp.length > room) break;
    kept += cp;
  }
  return `${prefix}${kept}…`;
}

const CARD_BUTTON_IDS = new Set<InfoKind>([
  STORY_BTN_ID,
  SKILLS_BTN_ID,
  INVENTORY_BTN_ID,
  EQUIPMENT_BTN_ID,
  BANK_BTN_ID,
  QUESTS_BTN_ID,
  GE_BTN_ID,
  NEARBY_BTN_ID,
  PRAYER_BTN_ID,
  DIALOGUE_BTN_ID,
]);

const ROLE_REFUSAL_MSG = 'You need the player role to send commands, but you can watch the Adventure Log, Gallery, and Status Card!';

const PERSONAL_STATE_RE = /\b(?:you|your|yours|you're|you've|we|our|ours|we're|we've|current(?:ly)?|right now|screenshot|recap|xp today|gains?|chart|show|check|view|open)\b|what(?:'s| is) in\b/i;
const isPersonalStateQuestion = (text: string): boolean => PERSONAL_STATE_RE.test(text);

const UNSEEN_CARD_MSG: Partial<Record<InfoKind, string>> = {
  dialogue: 'No recent dialogue yet. This card shows the last six spoken pages from conversations with NPCs.',
  prayer: 'I need current prayer data to show this card.',
  bank: "I haven't opened the bank yet, so I don't know what's inside. Press **Go check the bank** and I'll walk to the nearest one and open it!",
  ge: "I haven't opened the Grand Exchange yet — tell me to check the GE and I'll walk over and take a look!",
  shop: "I haven't opened a shop yet — tell me to visit a shop and I'll check its stock!",
  trade: "I haven't had a trade screen open recently.",
};

const boardRow = (): ActionRowBuilder<ButtonBuilder>[] => [new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(BOARD_BTN_ID).setLabel('What next?').setStyle(ButtonStyle.Primary),
)];

const FULL_WALK_MSG = 'Please send the complete walk in order with each tile and the no-running limit.';
const resumedText = (request: string, answer?: string): string => request + (answer ? CLARIFICATION + answer : '');
/** "What should we do next?" gets the notice board. */
const BOARD_RE = /^(?:so |ok |now )?(?:what(?: else)? (?:should|can|shall|do) (?:we|i) do(?: next| now)?|what(?:['’]s| is)? next|(?:any )?ideas?(?: please)?|i(?:['’]?m| am) bored)[?.! ]*$/i;

const checkBankRow = (): ActionRowBuilder<ButtonBuilder> => new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(CHECK_BANK_BTN_ID).setLabel('🏦 Go check the bank').setStyle(ButtonStyle.Primary),
);

const isCancelEmoji = (emoji: string | null | undefined): boolean =>
  typeof emoji === 'string' && /^(?:\u{274c}|\u{2716}\u{fe0f}?)$/u.test(emoji);
export { isCancelEmoji };

/** The robot face, with or without a trailing U+FE0F: the reaction that sends a message to the bot. */
export const isPromoteEmoji = (emoji: string | null | undefined): boolean =>
  typeof emoji === 'string' && /^\u{1F916}\u{FE0F}?$/u.test(emoji);

const isPauseCommand = (text: string): 'pause' | 'resume' | null => {
  const m = /^\s*(pause|resume)(?:\s+(?:bot|queue|wakes))?[!.]*\s*$/i.exec(text);
  return m ? (m[1]!.toLowerCase() as 'pause' | 'resume') : null;
};

/** Discord's REST answer that the user is not in the guild: Unknown Member (10007) or Unknown User (10013). */
const isNotAMember = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 10007 || code === 10013;
};

export type RoleCheckMember =
  | GuildMember
  | {
      roles: string[] | { cache: { has(id: string): boolean } };
      permissions?: { has(bit: bigint): boolean } | string | bigint;
    }
  | null;

const hasRole = (member: RoleCheckMember, roleId: string): boolean => {
  if (!member) return false;
  return Array.isArray(member.roles) ? member.roles.includes(roleId) : member.roles.cache.has(roleId);
};

const hasManagePerms = (member: RoleCheckMember): boolean => {
  if (!member || !('permissions' in member)) return false;
  const perms = member.permissions;
  if (!perms) return false;
  if (typeof perms === 'object' && 'has' in perms && typeof perms.has === 'function') {
    return perms.has(PermissionFlagsBits.ManageGuild) || perms.has(PermissionFlagsBits.Administrator);
  }
  if (typeof perms === 'bigint') {
    return (perms & (PermissionFlagsBits.ManageGuild | PermissionFlagsBits.Administrator)) !== 0n;
  }
  if (typeof perms === 'string' && /^\d+$/.test(perms)) {
    return (BigInt(perms) & (PermissionFlagsBits.ManageGuild | PermissionFlagsBits.Administrator)) !== 0n;
  }
  return false;
};

export function createGuildRouter(ctx: GuildContext) {
  const { cfg, guildCfg, db, budget, link, clean, cleanUntrusted, log } = ctx;
  const operatorRoleId = guildCfg.operatorRoleId ?? cfg.operatorRoleId ?? null;
  const admit = createAdmission({ max: cfg.queueMax, userCooldownMs: cfg.userCooldownMs });
  const classifyLimit = createRateLimit(10, 60_000);
  const ambientClassifyLimit = createRateLimit(6, 60_000);
  const ambientClassifySemaphore = createSemaphore(1, 4);
  const sortFailedNoticeLimit = createRateLimit(1, SORT_FAILED_NOTICE_MS);
  const questionLimit = createRateLimit(1, QUESTION_COOLDOWN_MS);
  const buttonLimit = createRateLimit(2, BUTTON_COOLDOWN_MS);
  const queueCommandLimit = createRateLimit(10, 60_000);
  const cancelReactLimit = createRateLimit(5, 10_000);
  const promoteReactLimit = createRateLimit(5, 10_000);
  const dedicatedChannel = guildCfg.dedicatedChannel ?? cfg.dedicatedChannel ?? false;
  const offers = new Map<string, { messageId: string; content: string; action: string; expiresAt: number }>();
  let generation = 0;
  function clearOffers(): void {
    generation++;
    offers.clear();
  }
  const resume = /^(?:continue|keep going|carry on)(?:[.!]| with (.+))?$/i;
  /** Messages the bot did not take, by message id: the author can send one with a 🤖 reaction. Never persisted. */
  const promotable = new Map<string, {
    userId: string;
    sentAt: number;
    message: Message;
    text: string;
    loadHistory: () => Promise<ChannelLine[]>;
    botName: string;
  }>();
  let lastPromotableSweepAt = 0;
  function sweepPromotable(now = Date.now()): void {
    lastPromotableSweepAt = now;
    for (const [k, v] of promotable) if (now - v.sentAt > PROMOTE_WINDOW_MS) promotable.delete(k);
  }
  // Refusal and limit replies spend no model call, so they need their own bound: else anyone who can
  // post fills the channel (and the bot's message bucket) with one bot reply per mention.
  // A member gets at most one refusal and one queue or confirmation limit reply per window: a limit
  // reply does not silence the "Too many requests" notice that may follow it. All share the guild bound.
  const refusalUserLimit = createRateLimit(1, REFUSAL_REPLY_USER_MS);
  const limitReplyUserLimit = createRateLimit(1, REFUSAL_REPLY_USER_MS);
  const refusalGuildLimit = createRateLimit(REFUSAL_REPLIES_PER_GUILD_MINUTE, 60_000);
  const mayReplyRefusal = (userId: string, kind: 'refusal' | 'limit' = 'refusal'): boolean =>
    (kind === 'limit' ? limitReplyUserLimit : refusalUserLimit)(userId) && refusalGuildLimit(guildCfg.name);
  const guildQuestionSemaphore = createSemaphore(2);
  const capReachedMessage = (): string => {
    const resetDate = new Date(periodBounds(new Date(), cfg.spendResetDay).end).toISOString().slice(0, 10);
    return `My monthly spend cap is reached, so I cannot take new requests until it resets on ${resetDate}.`;
  };
  const admitMessage = (reason: Exclude<AdmitResult, { ok: true }>['reason'], userId: string): string => {
    if (reason === 'cooldown') {
      const secs = Math.max(1, Math.ceil(admit.cooldownLeftMs(userId) / 1000));
      return `Please wait ${secs}s before sending another request.`;
    }
    return ADMIT_TEXT[reason];
  };
  const pendingConfirms = new Map<string, { userId: string; author: string; text: string; messageId?: string; resumeId?: number; history?: ChannelLine[]; expiresAt: number }>();
  let confirmSeq = 0;
  const welcomeLimit = createRateLimit(WELCOMES_PER_GUILD_MINUTE, 60_000);

  /**
   * True once per member and guild: on the first message of a member who never gave an instruction.
   * The `seen` row is written before the reply, so a failed reply never repeats. A member who gave
   * instructions before this feature shipped is marked and not greeted.
   */
  function takeWelcome(userId: string): boolean {
    if (!cfg.welcome) return false;
    try {
      if (db.getSeen(guildCfg.name, welcomeKey(userId))) return false;
      if (db.hasInstructionFrom(guildCfg.name, userId)) {
        db.setSeen(guildCfg.name, welcomeKey(userId), 1);
        return false;
      }
      // Past the guild bound, the member is not marked: the next message greets them.
      if (!welcomeLimit(guildCfg.name)) return false;
      db.setSeen(guildCfg.name, welcomeKey(userId), 1);
      return true;
    } catch (err) {
      log(`welcome check failed: ${errText(err)}`);
      return false;
    }
  }

  function allowed(member: RoleCheckMember): boolean {
    if (!guildCfg.allowedRoleId) return true;
    return hasRole(member, guildCfg.allowedRoleId);
  }

  function canOperate(member: RoleCheckMember): boolean {
    if (!member) return false;
    if (operatorRoleId) return hasRole(member, operatorRoleId);
    if (!allowed(member)) return false;
    return hasManagePerms(member);
  }

  const memberCache = new Map<string, { member: RoleCheckMember; at: number }>();
  const fetchMemberCached = async (userId: string): Promise<RoleCheckMember | undefined> => {
    const ts = Date.now();
    const hit = memberCache.get(userId);
    if (hit && ts - hit.at < ROLE_CACHE_TTL_MS) return hit.member;
    if (memberCache.size >= 256) {
      for (const [k, v] of memberCache) if (ts - v.at >= ROLE_CACHE_TTL_MS) memberCache.delete(k);
    }
    const ch = ctx.channel;
    if (!ch?.guild) return undefined;
    let member: RoleCheckMember;
    try {
      member = (await ch.guild.members.fetch({ user: userId, force: true, cache: false })) as RoleCheckMember;
    } catch (err) {
      // Only Discord's own "not a member" answer is remembered. Any other failure (an outage, DNS)
      // denies this one check and asks again next time, so a recovered REST API is used at once.
      if (!isNotAMember(err)) {
        log(`member fetch failed: ${errText(err)}`);
        return null;
      }
      member = null;
    }
    memberCache.delete(userId);
    memberCache.set(userId, { member, at: ts });
    while (memberCache.size > 1_024) memberCache.delete(memberCache.keys().next().value as string);
    return member;
  };

  const mayTalk = async (userId: string): Promise<boolean> => {
    if (!guildCfg.allowedRoleId) return true;
    const member = await fetchMemberCached(userId);
    return member !== undefined && allowed(member);
  };

  const mayOperate = async (userId: string): Promise<boolean> => {
    const member = await fetchMemberCached(userId);
    return member !== undefined && canOperate(member);
  };

  async function small(prompt: string | { system: string; user: string }, maxTokens = 1_024): Promise<string> {
    if (budget.overCap()) throw new Error('monthly spend cap reached');
    const est = Math.min(0.01, Math.max(0.001, budget.capUsd));
    const reservation = budget.reserve?.(est);
    if (reservation === null) throw new Error('monthly spend cap reached');
    try {
      const isParts = typeof prompt !== 'string';
      const r = await ctx.anthropic.messages.create({
        model: cfg.smallModel,
        max_tokens: maxTokens,
        output_config: { effort: 'low' },
        ...(isParts ? { system: prompt.system } : {}),
        messages: [{ role: 'user', content: isParts ? prompt.user : prompt }],
      }, { signal: AbortSignal.timeout(SMALL_TIMEOUT_MS) });
      budget.add(r.model ?? cfg.smallModel, r.usage, { instructionId: null });
      if (r.stop_reason === 'max_tokens') log(`small model hit max_tokens=${maxTokens} (output=${r.usage?.output_tokens ?? '?'})`);
      if (r.stop_reason === 'refusal') return '';
      return r.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n').trim();
    } finally {
      budget.release?.(reservation);
    }
  }

  type SeenKey = 'bank' | 'ge' | 'shop' | 'trade';

  const pictures = inspectionArt(ctx);
  function infoCard(kind: InfoKind): Inspection | null {
    try { return infoCardOf(kind); } catch (err) { log(`${kind} card data failed: ${errText(err)}`); return null; }
  }

  /** The name of another player of the game, as the cards and the texts may show it. */
  const playerName = (name: string): string => {
    const shown = clean(name).slice(0, 40);
    return hasVisible(shown) ? shown : 'player';
  };

  function infoCardOf(kind: InfoKind): Inspection | null {
    const now = Date.now();
    const live = ctx.freshState();
    if (live) ctx.rememberSeen(live);
    // Nothing changes the account while it rests, but the characters around it move.
    const cur = kind === 'nearby' ? live : ctx.restingState();
    const saved = <T,>(key: SeenKey) => db.getSeen<T>(guildCfg.name, key);
    if (kind === 'frame') return null;
    if (kind === 'dialogue') {
      const data = cur && dialogueData(cur, clean);
      return data ? { req: { kind, data }, facts: 'Recent NPC dialogue is on the attached card.' } : null;
    }
    if (kind === 'story') {
      const levels = cur ? skillsData(cur).skills.reduce((n, k) => n + k.base, 0) : 0;
      const data = storyData(db.story(guildCfg.name), { totalLevel: levels, quests: ctx.quests.view().finished.length }, now, clean);
      return { req: { kind, data }, facts: storyText(data) };
    }
    if (kind === 'quests') {
      const view = ctx.quests.view();
      return { req: { kind: 'quests', data: questsData(view, now, clean) }, facts: clean(questsText(view, now)) };
    }
    if (kind === 'xp_chart') {
      const samples = db.snapshotsSince<WakeState>(guildCfg.name, now - 24 * 3_600_000)
        .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
        .map(s => ({ time: s.time, skills: s.state.skills }));
      const chart = xpChartData(samples, now);
      if (!chart) return null;
      const gains = xpGains(samples);
      const gainList = Object.entries(gains)
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k} +${v.toLocaleString('en-US')}`)
        .join(', ');
      return {
        req: { kind: 'xp_chart', data: chart },
        facts: gainList ? `XP gained in the last 24 hours: ${gainList}.` : 'XP chart for the last 24 hours.',
      };
    }
    if (kind === 'bank') {
      const seen = saved<BankSeen>('bank');
      return seen && { req: { kind, data: bankData(seen.value, now - seen.time) }, facts: bankText(seen.value, now - seen.time) };
    }
    if (kind === 'ge') {
      const seen = saved<GeSeen>('ge');
      return seen && { req: { kind, data: geData(seen.value, now - seen.time) }, facts: geText(seen.value, now - seen.time) };
    }
    if (kind === 'shop') {
      const seen = saved<ShopSeen>('shop');
      const data = seen && shopData(seen.value, now - seen.time);
      return data && { req: { kind, data }, facts: shopText(data) };
    }
    if (kind === 'trade') {
      const seen = saved<TradeSeen>('trade');
      if (!seen) return null;
      const data = { ...tradeData(seen.value, now - seen.time), partner: playerName(seen.value.partner) };
      return { req: { kind, data }, facts: tradeText(data) };
    }
    if (!cur) return null;
    if (kind === 'equipment') {
      const data = equipmentData(cur);
      const gear = cur.equipment.map(({ slot, id }) => ({ slot, id }));
      const whole = data.worn.length === gear.length && data.worn.every(it => it.id !== undefined);
      return { req: { kind, data }, facts: equipmentText(data), ...(whole ? { art: () => pictures.equipment(gear, data) } : {}) };
    }
    if (kind === 'inventory') {
      const data = inventoryData(cur);
      return { req: { kind, data }, facts: inventoryText(data) };
    }
    if (kind === 'skills') {
      const data = skillsData(cur);
      return { req: { kind, data }, facts: skillsText(data) };
    }
    if (kind === 'nearby') {
      const { data: near, markers } = nearbyData(cur);
      const data = { ...near, players: near.players.map(p => ({ ...p, name: playerName(p.name) })) };
      const at = cur.player;
      return { req: { kind, data }, facts: nearbyText(data), art: at ? pictures.nearby({ x: at.worldX, z: at.worldZ, level: at.level }, markers) : undefined };
    }
    const data = prayerData(cur);
    return data && { req: { kind, data }, facts: prayerText(data) };
  }

  /** The Status reply text, already cleaned for Discord; also the status facts of a quick answer. */
  function statusText(includeOperatorInfo = false, paused = db.isPaused(guildCfg.name)): string {
    const waiting = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting');
    const timers = db.listTimers(guildCfg.name);
    const b = budget.status();
    const current = ctx.current;
    const goal = ctx.getGoal();
    const capLine = (s: string, n: number) => capCodePoints(s, n);
    // The goal and the timer notes are AI text, and a fired timer runs as a queue row whose text is
    // its note, so the Now, goal, Queue and Timers text all have their links neutralised. The cut can
    // leave "<https://..." without its '>', so the links are wrapped again after it.
    const capUntrusted = (s: string, n: number) => neutralizeLinks(capLine(s, n));
    const nowText = capUntrusted(cleanUntrusted(current ? current.row.text : 'nothing'), 180);
    const goalText = goal ? ` (goal: ${capUntrusted(cleanUntrusted(goal), 120)})` : '';
    const pausedText = paused ? ' [PAUSED]' : '';
    const queueText = waiting.length
      ? capUntrusted(waiting.map((w, i) => {
          const votes = db.countQueueVotes(w.id);
          const by = w.wake === 'instruction' ? ` — by ${clean(w.user)}` : '';
          const voteBadge = votes > 0 ? ` (👍 ${votes})` : '';
          return `${i + 1}. #${w.id}: ${cleanUntrusted(w.text).replace(/\s+/g, ' ')}${by}${voteBadge}`;
        }).join(' | '), 350)
      : 'empty';
    const timerText = timers.length
      ? capUntrusted(timers.map(t => `${utcClock(t.due)} ${cleanUntrusted(t.note).replace(/\s+/g, ' ')}`).join(' | '), 250)
      : 'none';
    const threads = threadsLine();
    const s = ctx.freshState();
    const p = s?.player;
    const tabNote = friendlyTabNote(link.tabStatus(), link.tabReason());
    const playerGameLine = p
      ? `**Location:** ${formatPlace(p.worldX, p.worldZ, p.level)} · **HP:** ${p.maxHp > 0 ? `${p.hp}/${p.maxHp}` : 'not known yet'}${p.combat?.inCombat ? ' (in combat)' : ''} · **Combat:** lvl ${p.combatLevel}`
      : `**Game:** ${tabNote ?? 'Connecting to the game...'}`;

    const healthLine = includeOperatorInfo ? ctx.getHealthSummary?.() ?? null : null;
    let scriptLine: string | null = null;
    if (includeOperatorInfo) {
      try {
        const stats = db.listScriptStats(guildCfg.name).slice(0, 3);
        if (stats.length > 0) {
          scriptLine = stats.map(st => `${st.name} (${st.successes}/${st.runs})`).join(' · ');
        }
      } catch { /* ignore */ }
    }
    // clean() breaks every <#id> mention, so it runs on the lines before and after the Threads line,
    // and the bot's own thread mentions are joined after it.
    const slayer = slayerLine(db.getSeen<SlayerTask | null>(guildCfg.name, 'slayer'), Date.now());
    const lastRequest = lastInstructionText(db.lastFinishedInstruction(guildCfg.name));
    const head = clean([
      `**Now:** ${nowText}${goalText}${pausedText}`,
      ...(!includeOperatorInfo ? [playerGameLine] : []),
      ...(slayer ? [slayer.replace(/^Slayer task:/, '**Slayer task:**')] : []),
      ...(lastRequest ? [capUntrusted(cleanUntrusted(lastRequest), 380)] : []),
      `**Queue:** ${queueText}`,
      `**Timers:** ${timerText}`,
    ].join('\n'));
    const tail = clean([
      ...(scriptLine ? [`**Scripts:** ${scriptLine}`] : []),
      ...(healthLine ? [`**Health:** ${healthLine}`] : []),
      // Players see the spend only with DISCORD_SHOW_SPEND; operators always see it.
      ...(includeOperatorInfo || cfg.showSpend ? [`**Spend:** $${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} this period, $${b.todaySpentUsd.toFixed(2)} of $${b.dailyAllowanceUsd.toFixed(2)} today${cfg.guilds.length > 1 ? `, all guilds $${b.globalSpentUsd.toFixed(2)} of $${b.globalCapUsd.toFixed(2)}` : ''}${b.reason ? ` (${b.reason})` : b.routineOnly ? ' (budget low: small model only)' : ''}`] : []),
    ].join('\n'));
    const out = [head, ...(threads ? [threads] : []), tail].join('\n');
    if (!includeOperatorInfo) return capDiscordText(out);
    // Reserve space for the pause indicator, closing fence and omission notice. Clean before
    // measuring so a redacted name, a broken mention or an emoji cannot change the cut.
    const limit = DISCORD_MAX - PAUSED_PREFIX.length;
    const report = clean(ctx.gameState()).replace(/```/g, '`\u200b``');
    const fence = '\n```\n', end = '\n```', cut = '\n[... cut ...]';
    const room = limit - out.length - fence.length - end.length;
    if (report.length <= room) return out + fence + report + end;
    const lines = report.slice(0, Math.max(0, room - cut.length + 1));
    const last = lines.lastIndexOf('\n');
    if (last > 0) return out + fence + lines.slice(0, last).trimEnd() + end + cut;
    const summary = out.split('\n');
    while (summary.length && summary.join('\n').length + cut.length > limit) summary.pop();
    return summary.join('\n') + cut;
  }

  /**
   * The Threads line of the Status reply: links to the bot's own Adventure log and Gallery threads,
   * or null. Their mentions skip clean(), so a thread id is used only when it is a Discord id (all digits).
   */
  function threadsLine(): string | null {
    const ids = [ctx.logThreadInfo?.id, ctx.galleryThreadInfo?.id].filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id));
    return ids.length > 0 ? `**Threads:** ${ids.map(id => `<#${id}>`).join(' · ')}` : null;
  }

  function matchQuestForQuestion(text: string, history: readonly ChannelLine[]): string | null {
    const quests = worldKnowledge().quests();
    const findIn = (raw: string): string[] => {
      const hay = ` ${questKey(raw)} `;
      const matches: string[] = [];
      for (const q of quests) {
        if (questNames(q).map(questKey).some(name => name.length >= 4 && hay.includes(` ${name} `))) matches.push(q.name);
      }
      return matches;
    };
    const directHits = findIn(text);
    if (directHits.length === 1) return directHits[0]!;
    if (directHits.length === 0 && /\bquest\b/i.test(text)) {
      const recent = history.slice(-2).map(l => l.text).join(' ');
      const histHits = findIn(recent);
      if (histHits.length === 1) return histHits[0]!;
    }
    return null;
  }

  function matchDropFactsForQuestion(text: string): string | null {
    const wd = ctx.worldData;
    if (!wd || isPersonalStateQuestion(text)) return null;
    if (!/\b(?:drops?|dropped|loot|where)\b/i.test(text)) return null;

    const cleanTarget = (raw: string) => raw.replace(/[?!.,'"]+$/g, '').trim();
    // A loose lookup of a phrase such as "which monster" gives facts about an unrelated NPC, and the
    // small model then repeats them. So the phrase must hold a name that the game has.
    const nameIn = (kind: 'item' | 'npc', raw: string): string | null => {
      const phrase = cleanTarget(raw);
      if (phrase.length < 2) return null;
      return wd.findNameIn ? wd.findNameIn(kind, phrase) : phrase;
    };
    const found = (facts: string): string | null =>
      facts.startsWith('No rev-289 ') || facts.startsWith('Game data content')
        ? null
        : `Server code:\n${facts.slice(0, 1_500).toWellFormed()}`;
    const player = ctx.freshState()?.player;

    const itemPatterns = [
      /\b(?:who|what|which\s+(?:npc|monster|mob|enemy|creature)s?)\s+drops?\s+(?:a|an|the|some)?\s*([a-z][a-z0-9 '’()-]{1,40})/i,
      /\bwhere\s+(?:do|can|could|should)\s+(?:i|we|you)\s+(?:get|find|buy)\s+(?:a|an|the|some)?\s*([a-z][a-z0-9 '’()-]{1,40})/i,
      /\bwhere\s+to\s+(?:get|find|buy)\s+(?:a|an|the|some)?\s*([a-z][a-z0-9 '’()-]{1,40})/i,
    ];
    for (const re of itemPatterns) {
      const item = nameIn('item', re.exec(text)?.[1] ?? '');
      const facts = item && found(wd.findItemSource(item, player ? { x: player.worldX, z: player.worldZ } : undefined));
      if (facts) return facts;
    }

    const npcPatterns = [
      /\bwhat\s+(?:loot\s+|items?\s+)?(?:do|does|can|will)\s+(?:a|an|the)?\s*([a-z][a-z0-9 '’-]{1,40}?)\s+(?:usually\s+)?drop\b/i,
      /\b([a-z][a-z0-9 '’-]{1,40}?)\s+(?:drop\s+table|drops|loot)\b/i,
      /\b(?:drops?|drop\s+table|loot)\s+(?:of|from|for)\s+(?:a|an|the)?\s*([a-z][a-z0-9 '’-]{1,40})/i,
    ];
    for (const re of npcPatterns) {
      const npc = nameIn('npc', re.exec(text)?.[1] ?? '');
      const facts = npc && found(wd.inspectNpc(npc, player?.combatLevel));
      if (facts) return facts;
    }
    return null;
  }

  /**
   * Exact numbers for a question that names one NPC or item: "how strong is a black knight", "how much is
   * a rune scimitar". The guide search gives a page with similar words, and the answer is then wrong or empty.
   */
  function matchStatFactsForQuestion(text: string): string | null {
    const wd = ctx.worldData;
    if (!wd?.findNameIn) return null;
    const cut = (facts: string, max: number): string | null =>
      facts.startsWith('No rev-289 ') || facts.startsWith('Game data content') ? null : `Server code:\n${facts.slice(0, max).toWellFormed()}`;
    const player = ctx.freshState()?.player;
    if (/\b(?:hp|hit ?points|health|combat level|strong|tough|hard|weak|dangerous|safe|aggressive|kill|fight|beat|max hit)\b|\bwhat (?:level|lvl) (?:is|are)\b/i.test(text)) {
      const npc = wd.findNameIn('npc', text);
      if (npc) return cut(wd.inspectNpc(npc, player?.combatLevel), 1_200);
    }
    if (/\b(?:how much (?:is|are|does|do|for)|costs?|price|prices|worth|value|alch|alchemy|sells?|buy)\b/i.test(text)) {
      const item = wd.findNameIn('item', text);
      if (item) return cut(wd.findItemSource(item, player ? { x: player.worldX, z: player.worldZ } : undefined), 1_000);
    }
    return null;
  }

  /** "where is the nearest anvil", "how far is Falador", "what level for willow logs": the guide search has no places or distances. */
  function matchPlaceFactsForQuestion(text: string): string | null {
    if (isPersonalStateQuestion(text)) return null;
    const p = ctx.freshState()?.player;
    const facts = placeFactsForQuestion(text, p ? { x: p.worldX, z: p.worldZ, level: p.level } : undefined, undefined, ctx.worldData);
    return facts && `Server code:\n${facts.slice(0, 1_200).toWellFormed()}`;
  }

  async function answerQuestion(author: string, text: string, history: ChannelLine[], extra = ''): Promise<QuickAnswer> {
    if (budget.overCap()) return { text: capReachedMessage(), action: null };
    let knowledge = '';
    try { knowledge = searchKnowledge(ctx.knowledge, text.slice(0, 1_000), 5, 1_500, { minScore: 2.5 }); } catch (err) { log(`knowledge search failed: ${errText(err)}`); }
    try {
      const questName = matchQuestForQuestion(text, history);
      if (questName) {
        const qFacts = lookupWorldFacts('quest', questName);
        const hasBase = knowledge && knowledge !== 'No match.' && knowledge !== 'Give some search words.';
        knowledge = hasBase ? `${qFacts}\n\n---\n\n${knowledge}` : qFacts;
      }
    } catch (err) { log(`quest lookup failed: ${errText(err)}`); }
    try {
      const dropFacts = matchDropFactsForQuestion(text) ?? matchStatFactsForQuestion(text) ?? matchPlaceFactsForQuestion(text);
      if (dropFacts) {
        const hasBase = knowledge && knowledge !== 'No match.' && knowledge !== 'Give some search words.';
        knowledge = hasBase ? `${dropFacts}\n\n---\n\n${knowledge}` : dropFacts;
      }
    } catch (err) { log(`drop lookup failed: ${errText(err)}`); }
    const summary = ctx.gameStateSummary?.() ?? null;
    let questLine = '';
    try {
      const view = ctx.quests.view();
      // The facts of a Quests card hold the same lines.
      if (!extra?.includes('Finished quests') && (view.readAt || view.finished.length > 0)) questLine = `\n${clean(questsText(view, Date.now()))}`;
    } catch { /* ignore quest lookup failure */ }
    const qaStatus = (summary
      ? `${statusText(false)}\n\`\`\`\n${clean(summary).replace(/```/g, '`\u200b``').slice(0, 1_800)}\n\`\`\``
      : statusText(false)) + questLine;
    const parts = questionParts({
      status: qaStatus,
      extra,
      knowledge,
      history,
      author,
      text,
      personality: ctx.store.readPersonality(),
      readAll: cfg.readAll,
    });
    const shape = (raw: string) => `${raw.length} chars: ${JSON.stringify(raw.slice(0, 80))}`;
    try {
      const raw = await small(parts, 1_024);
      const first = parseQuickAnswerRaw(raw);
      if (first.parsed) return first.result;
      if (!budget.overCap()) {
        log(`quick answer: unparseable model reply (${shape(raw)}); asking again`);
        const retryRaw = await small(parts, 1_536);
        const second = parseQuickAnswerRaw(retryRaw);
        if (second.parsed) return second.result;
        log(`quick answer failed: unparseable model reply (${shape(retryRaw)})`);
        return second.result;
      }
      log(`quick answer failed: unparseable model reply (${shape(raw)})`);
      return first.result;
    } catch (err) {
      log(`answer failed: ${errText(err)}`);
      return { text: 'Sorry, I could not answer that right now.', action: null };
    }
  }

  const votes = new QueueVotes({
    requestFor: messageId => db.waitingByMessage(guildCfg.name, messageId),
    mayTalk,
    waitingOrder: () => db.waitingOrder(guildCfg.name),
    setOrder: ids => { db.setWaitingOrder(guildCfg.name, ids); void ctx.card?.update(); },
    isMovable: id => db.getInstruction(id)?.wake === 'instruction',
    requesterId: id => db.getInstruction(id)?.userId ?? undefined,
    getVotes: id => db.getQueueVotes(id),
    addVote: (id, userId) => db.addQueueVote(id, userId),
    log,
  });

  function tryCancelRow(row: InstructionRow | null, userId: string | undefined, operatorAuthorized: boolean): boolean {
    if (!row || row.guild !== guildCfg.name || row.status !== 'waiting') return false;
    // A timer wake has no requester: only an operator may take it out of the queue.
    if (row.wake === 'timer') return operatorAuthorized && db.cancelWaiting(row.id);
    // Removing a waiting autopilot run stops the autopilot, so the next tick does not queue it again.
    if (row.wake === 'autopilot') return ctx.stopAutopilot('cancelled by a user');
    // A continuation keeps the requester of its player instruction, so the same rule applies.
    if (row.wake !== 'instruction' && row.wake !== 'continue') return false;
    const isRequester = Boolean(userId && row.userId !== null && row.userId === userId);
    if (!isRequester && !operatorAuthorized) return false;
    const cancelled = db.cancelWaiting(row.id);
    if (cancelled) ctx.instructionHistory?.delete(row.id);
    return cancelled;
  }

  /**
   * A stop that aims at a waiting request, not at the work that runs now: a reply to the message of
   * that request, or "cancel my request". Returns the answer, or null when the stop is for the current work.
   */
  function cancelByMessage(text: string, userId: string, operatorOk: boolean, repliedTo: string | undefined): string | null {
    const done = (row: InstructionRow): string => {
      log(`instruction ${row.id} cancelled by a message`);
      void ctx.card?.update();
      return `Okay, I removed request #${row.id} from the queue.`;
    };
    const id = repliedTo ? db.waitingByMessage(guildCfg.name, repliedTo) : null;
    if (id !== null) {
      const row = db.getInstruction(id);
      return tryCancelRow(row, userId, operatorOk) ? done(row!) : 'Only the player who sent that request, or an operator, can cancel it.';
    }
    if (!isOwnRequestCancel(text)) return null;
    const mine = db.listQueue(guildCfg.name).filter(r => r.userId === userId && (r.wake === 'instruction' || r.wake === 'continue'));
    if (mine.some(r => r.status === 'running')) return null;
    const row = mine.at(-1) ?? null;
    if (tryCancelRow(row, userId, false)) return done(row!);
    return ctx.current ? 'You have no request in the queue. To end the work of another player, say stop.' : 'You have no request in the queue.';
  }

  // The messages of players that asked for a row, and whether their text is the request itself: an accepted offer or a
  // resumed request has other text. The notice of the bot for a /queue request is not here.
  const asked = new Map<string, boolean>();
  // The messages that the small model sorts now. They have no row yet, so an edit or a delete is kept here until then.
  const sorting = new Map<string, { deleted?: boolean; text?: string }>();
  // The newest edit of each message whose role check runs now.
  const editing = new Map<string, string>();
  const takesBack = (text: string): boolean => isUnambiguousStop(text) || isOwnRequestCancel(text);

  /** The author changed the message of a waiting request: the request takes the new text. */
  async function onMessageEdit(message: Pick<Message, 'id' | 'react' | 'reply'>, text: string): Promise<void> {
    const early = sorting.get(message.id);
    if (early) { early.text = text.trim(); return; }
    if (ctx.stopping || asked.get(message.id) !== true) return;
    const requested = () => {
      const id = db.waitingByMessage(guildCfg.name, message.id);
      return id === null ? null : db.getInstruction(id);
    };
    let row = requested();
    if (!row) { asked.delete(message.id); return; }
    const next = text.trim();
    // The author can have lost the player role since the request. Taking a request back needs no role.
    if (!takesBack(next)) {
      editing.set(message.id, next);
      const may = row.userId !== null && await mayTalk(row.userId);
      if (editing.get(message.id) !== next) return;
      editing.delete(message.id);
      row = requested();
      if (!may || !row || ctx.stopping) return;
    }
    if (next === row.text) return;
    if (takesBack(next) && db.cancelWaiting(row.id)) {
      asked.delete(message.id);
      ctx.instructionHistory?.delete(row.id);
      log(`instruction ${row.id} cancelled by an edit of its message`);
      void ctx.card?.update();
      await message.react('\u274c').catch(() => {});
      return;
    }
    const keep = next === '' ? 'the new text is empty'
      : next.length > MAX_INSTRUCTION_CHARS ? 'the new text is too long'
      : db.countQueueVotes(row.id) > 0 ? 'other players voted for it'
      : needsConfirm(next) ? 'the new text needs a confirmation'
      : null;
    if (keep) {
      if (mayReplyRefusal(row.userId ?? message.id, 'limit')) {
        await message.reply({
          content: `I kept the original text of request #${row.id}, because ${keep}. To change it, cancel it and send a new one.`,
          allowedMentions: { parse: [], repliedUser: false },
        }).catch(() => {});
      }
      return;
    }
    if (!db.updateWaitingText(row.id, next)) return;
    ctx.instructionHistory?.delete(row.id);
    log(`instruction ${row.id} changed by an edit of its message`);
    void ctx.card?.update();
    await message.react('\u270f\ufe0f').catch(() => {});
  }

  /** The message of a waiting request is gone: the player took the request back. */
  function onMessageDelete(messageId: string): void {
    const early = sorting.get(messageId);
    if (early) early.deleted = true;
    const byPlayer = asked.delete(messageId);
    if (ctx.stopping) return;
    ctx.card?.messageDeleted(messageId);
    // A cleanup of the bot's own notices takes no request back.
    if (!byPlayer) return;
    const id = db.waitingByMessage(guildCfg.name, messageId);
    if (id === null || !db.cancelWaiting(id)) return;
    ctx.instructionHistory?.delete(id);
    log(`instruction ${id} cancelled: its message was deleted`);
    void ctx.card?.update();
  }

  /** True when `running` is a later step (a continuation) of the request of row `target`. */
  function laterStepOf(running: InstructionRow, target: number): boolean {
    if (running.wake !== 'continue' || running.id === target) return false;
    const root = requestOf(running);
    return root !== null && root === requestOf(db.getInstruction(target));
  }

  /** Cancels the waiting next step of the request of row `target`. Returns the count. */
  function cancelNextSteps(target: number): number {
    const request = requestOf(db.getInstruction(target));
    return request === null ? 0 : endNextSteps(ctx, { summary: 'Removed from the queue.', why: 'A player stopped this request.', request }).length;
  }

  /**
   * Stops the instruction that was running when the stop was sent (`target`, read before any await),
   * like the [Stop] button binds its row: a late stop never aborts an instruction that started since.
   */
  function stopCurrentWork(target: number | null): { stopped: boolean; replyText: string } {
    clearOffers();
    // A stop of an autopilot run, or a stop while nothing else runs, also ends the autopilot. A stop of a
    // player's request that came between autopilot runs ends only that request.
    const runningRow = ctx.current?.row ?? null;
    const autopilotOff = runningRow === null || runningRow.wake === 'autopilot' || runningRow.id !== target
      ? ctx.stopAutopilot('stopped by a user')
      : false;
    // A stop also ends continue mode: the next step of a request that waits in the queue does not run.
    const continuations = endNextSteps(ctx, { summary: 'Stopped by a user.', why: 'A player stopped this request.' }).length;
    const apText = autopilotOff ? ' The autopilot is off.' : '';
    if (target === null) {
      if (continuations) return { stopped: true, replyText: `I cancelled the waiting continuation steps.${apText}` };
      return autopilotOff
        ? { stopped: true, replyText: 'Okay, I stopped the autopilot.' }
        : { stopped: false, replyText: 'I am not doing anything right now.' };
    }
    const cur = ctx.current;
    // The step that the stop targets can end, and its continuation start, while the stop is sorted.
    if (!cur || (cur.row.id !== target && !laterStepOf(cur.row, target))) {
      return { stopped: autopilotOff, replyText: `That instruction already ended.${apText}` };
    }
    if (cur.agent) {
      cur.abort.abort('user');
      return { stopped: true, replyText: `Okay, I am stopping what I was doing.${apText}` };
    }
    return { stopped: true, replyText: `I am wrapping up that instruction right now.${apText}` };
  }

  /** The /goal reply: the goal, a progress bar and the autopilot state. Already cleaned for Discord. */
  function goalText(): string {
    const goal = ctx.getGoal();
    const gp = ctx.goalProgress();
    if (!goal && !gp) return 'No goal is set. Ask for something long, for example "fish 500 sharks", and I set one.';
    const name = neutralizeLinks(capCodePoints(cleanUntrusted(goal ?? (gp ? goalTarget(gp.spec) : '')), 200));
    const lines = [`**Goal:** ${name}`];
    if (gp) {
      const p = gp.progress;
      lines.push(p
        ? `${progressBar(p.pct)} · ${p.current.toLocaleString('en-US')}/${p.target.toLocaleString('en-US')}${p.met ? ' · reached' : p.etaMs !== undefined ? ` · about ${shortDuration(p.etaMs)} left` : ''}`
        : `Progress: unknown until the game state is fresh (target ${goalTarget(gp.spec)}).`);
      const ap = gp.spec.autopilot;
      lines.push(ap
        ? `**Autopilot:** on. It repeats \`${clean(ap.script)}\`: ${ap.runs} run${ap.runs === 1 ? '' : 's'} done, ${ap.failures} failed in a row. It stops <t:${Math.floor((ap.startedAt + ap.maxHours * 3_600_000) / 1000)}:R> at the latest.`
        : '**Autopilot:** off.');
      if (ap) lines.push('-# To stop it, say stop, or use /goal clear:true.');
    }
    return capDiscordText(lines.join('\n'));
  }

  async function handleGoalCommand(interaction: ChatInputCommandInteraction, member: RoleCheckMember): Promise<void> {
    if (!allowed(member) && !canOperate(member)) {
      await interaction.reply({ content: 'You do not have the role that can see or stop the goal.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    if (interaction.options?.getBoolean?.('clear') === true) {
      const had = ctx.getGoal() !== null || ctx.getGoalSpec() !== null;
      ctx.setGoal('');
      // A running autopilot job stops too; a running instruction of a player goes on.
      const cur = ctx.current;
      if (cur?.agent && cur.row.wake === 'autopilot') cur.abort.abort('user');
      log('goal cleared via slash command');
      void ctx.card?.update();
      await interaction.reply({ content: had ? 'Goal cleared. The autopilot is off.' : 'No goal is set.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    await interaction.reply({ content: goalText(), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
  }

  function rememberInstructionHistory(id: number, history?: readonly ChannelLine[]): void {
    const map = ctx.instructionHistory;
    if (!map || !history?.length) return;
    while (map.size >= MAX_INSTRUCTION_HISTORY) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(id, history.slice(-6));
  }

  function enqueueAndRun(author: string, text: string, userId: string, messageId?: string, resumeId?: number, history?: readonly ChannelLine[], editableText = false): number {
    clearOffers();
    admit.commit(userId);
    const id = db.raw.transaction(() => {
      const next = db.enqueueInstruction(guildCfg.name, author, text, 'instruction', { userId });
      if (messageId) db.setMessageId(next, messageId);
      if (resumeId) db.markResumed(resumeId, next);
      return next;
    })();
    rememberInstructionHistory(id, history);
    if (messageId) {
      if (asked.size >= MAX_INSTRUCTION_HISTORY) asked.delete(asked.keys().next().value!);
      asked.set(messageId, editableText);
    }
    void ctx.card?.update();
    ctx.runNext();
    return id;
  }

  // Ephemeral replies cannot be edited through the channel. Keep only recent, private
  // edit handles, never persist them, and never send new operator data to a past viewer.
  const panels = new Map<string, { refresh(): Promise<void>; timer: ReturnType<typeof setTimeout> }>();
  function forgetPanel(id: string) {
    clearTimeout(panels.get(id)?.timer);
    panels.delete(id);
  }

  function applyPaused(paused: boolean, reason?: string, sourceId?: string): string {
    db.setPaused(guildCfg.name, paused);
    if (paused) {
      clearOffers();
      ctx.stopAutopilot('the bot was paused');
      endNextSteps(ctx, { summary: 'Stopped: the bot was paused.', why: 'An operator paused the bot, so I stopped here.' });
    }
    if (!paused) ctx.runNext();
    for (const [id, panel] of panels) if (id !== sourceId) void panel.refresh();
    void ctx.card?.update();
    if (reason) log(`bot ${paused ? 'paused' : 'resumed'} (${reason})`);
    return paused ? 'Bot paused. No new instructions or wakes will start until resumed.' : 'Bot resumed.';
  }

  const needsConfirm = (text: string): boolean =>
    cfg.confirmDestructive === true && guildCfg.allowedRoleId === null && DESTRUCTIVE_RE.test(text);

  type DestructiveConfirmOutcome =
    | { kind: 'prompt'; payload: { content: string; components: [ActionRowBuilder<ButtonBuilder>] } }
    | { kind: 'limit'; content: string };

  function createDestructiveConfirm(req: {
    userId: string;
    author: string;
    text: string;
    messageId?: string;
    resumeId?: number;
    history?: readonly ChannelLine[];
  }): DestructiveConfirmOutcome | null {
    if (!needsConfirm(req.text)) return null;
    const now = Date.now();
    let userActive = 0;
    for (const [k, v] of pendingConfirms) {
      if (v.expiresAt <= now) pendingConfirms.delete(k);
      else if (v.userId === req.userId) userActive++;
    }
    if (userActive >= MAX_PENDING_CONFIRMS_PER_USER) {
      return {
        kind: 'limit',
        content: 'You already have too many pending confirmations. Confirm or cancel one first.',
      };
    }
    while (pendingConfirms.size >= MAX_PENDING_CONFIRMS) {
      const oldest = pendingConfirms.keys().next().value;
      if (oldest === undefined) break;
      pendingConfirms.delete(oldest);
    }
    const token = `${++confirmSeq}`;
    pendingConfirms.set(token, {
      userId: req.userId,
      author: req.author,
      text: req.text,
      ...(req.resumeId ? { resumeId: req.resumeId } : {}),
      ...(req.messageId ? { messageId: req.messageId } : {}),
      ...(req.history?.length ? { history: req.history.slice(-6) } : {}),
      expiresAt: now + CONFIRM_TTL_MS,
    });
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${CONFIRM_INST_PREFIX}${token}`).setLabel('Confirm').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`${CANCEL_INST_PREFIX}${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    );
    const preview = neutralizeLinks(sliceCodePoints(cleanUntrusted(req.text), 140));
    return {
      kind: 'prompt',
      payload: {
        content: neutralizeLinks(`Confirm potentially destructive request: "${preview}"?`),
        components: [row],
      },
    };
  }

  async function replyStatus(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
  ): Promise<void> {
    if (!allowed(member) && !canOperate(member)) {
      await interaction.reply({ content: 'You do not have the role that can see the status.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const canDefer = typeof interaction.deferReply === 'function' && typeof interaction.editReply === 'function';
    const card = cfg.cards && buttonLimit(userId ?? 'anon') ? ctx.card : null;
    let deferred = false;
    const operator = canOperate(member);
    if ((card || operator) && canDefer) {
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        deferred = true;
      } catch {
        return;
      }
    }
    const picture = card ? await card.picture() : null;
    if (ctx.stopping) return;
    const files = picture ? [pictureFile(picture.png, 'status.png', picture.alt)] : [];
    const panel = statusPanel(operator, userId);
    const paused = db.isPaused(guildCfg.name);
    const payload = { ...panel(paused), ...(files.length > 0 ? { files } : {}) };
    if (deferred) {
      const message = await interaction.editReply(payload).catch(() => null);
      if (operator && message) watchPanel(message.id, interaction.webhook, panel, paused);
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }

  function statusPanel(operator: boolean, userId: string | undefined) {
    const rowButtons: ButtonBuilder[] = [];
    const waiting = db.listQueue(guildCfg.name)
      .filter(r => r.status === 'waiting' && (r.wake === 'instruction' || (operator && r.wake === 'timer')));
    for (const w of waiting) {
      if (rowButtons.length >= (operator ? 4 : 5)) break;
      if (!operator && w.userId !== userId) continue;
      const label = buttonLabel('Cancel: ', clean(w.text).replace(/\s+/g, ' '));
      rowButtons.push(
        new ButtonBuilder()
          .setCustomId(`${CANCEL_BTN_PREFIX}${w.id}`)
          .setLabel(label)
          .setStyle(ButtonStyle.Danger),
      );
    }
    // Operators can remove any pending AI timer, so a timer that re-arms itself cannot outlive them.
    // Each label names the due time the Status list shows, so timers with the same note can be told apart.
    const timerButtons = operator
      ? db.listTimers(guildCfg.name).slice(0, MAX_PENDING_TIMERS).map(t => new ButtonBuilder()
          .setCustomId(`${CANCEL_TIMER_BTN_PREFIX}${t.id}`)
          .setLabel(buttonLabel(`Cancel timer (${utcClock(t.due)}): `, clean(t.note).replace(/\s+/g, ' ')))
          .setStyle(ButtonStyle.Danger))
      : [];
    // Discord takes at most 5 buttons per row and 5 rows: one control row plus up to two timer rows.
    const timerRows: ButtonBuilder[][] = [];
    for (let i = 0; i < timerButtons.length; i += 5) timerRows.push(timerButtons.slice(i, i + 5));
    const snapshot = statusText(operator, !operator && db.isPaused(guildCfg.name));
    return (paused: boolean) => {
      const actions = operator ? [new ButtonBuilder()
        .setCustomId(paused ? RESUME_BTN_ID : PAUSE_BTN_ID)
        .setLabel(paused ? 'Resume' : 'Pause')
        .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary), ...rowButtons] : rowButtons;
      const components = [actions, ...timerRows]
        .filter(b => b.length > 0)
        .map(b => new ActionRowBuilder<ButtonBuilder>().addComponents(b));
      return {
        content: (operator && paused ? PAUSED_PREFIX : '') + snapshot,
        ...(components.length ? { components } : {}),
        allowedMentions: { parse: [] as [] },
      };
    };
  }

  function watchPanel(id: string, webhook: ButtonInteraction['webhook'], panel: ReturnType<typeof statusPanel>, shown: boolean) {
    forgetPanel(id);
    if (panels.size >= 16) forgetPanel(panels.keys().next().value!);
    let edits = Promise.resolve();
    const entry = {
      timer: setTimeout(() => forgetPanel(id), 14 * 60_000).unref(),
      refresh: () => edits = edits.then(async () => {
        if (panels.get(id) !== entry || ctx.stopping) return;
        await webhook.editMessage(id, panel(db.isPaused(guildCfg.name)));
      }).catch(() => { if (panels.get(id) === entry) forgetPanel(id); }),
    };
    panels.set(id, entry);
    if (shown !== db.isPaused(guildCfg.name)) void entry.refresh();
  }

  /** Remembers a plain message that the bot did not take, so that its author can send it with 🤖. */
  function rememberUntaken(message: Message, text: string, loadHistory: () => Promise<ChannelLine[]>, botName: string): void {
    const now = Date.now();
    if (promotable.size >= MAX_PROMOTABLE || (promotable.size > 0 && now - lastPromotableSweepAt >= 60_000)) {
      sweepPromotable(now);
    }
    while (promotable.size >= MAX_PROMOTABLE) promotable.delete(promotable.keys().next().value as string);
    const created: unknown = message.createdTimestamp;
    promotable.set(message.id, {
      userId: message.author.id,
      sentAt: typeof created === 'number' && Number.isFinite(created) ? created : now,
      message,
      text,
      loadHistory,
      botName,
    });
  }

  /** A 🤖 reaction of the author on a message that the bot did not take: handle it as a mention, once. */
  async function promoteByReaction(input: ReactionInput): Promise<void> {
    if (input.userIsBot) return;
    const now = Date.now();
    if (promotable.size > 0 && now - lastPromotableSweepAt >= 60_000) sweepPromotable(now);
    const entry = promotable.get(input.messageId);
    if (!entry || entry.userId !== input.userId) return;
    if (now - entry.sentAt > PROMOTE_WINDOW_MS) {
      promotable.delete(input.messageId);
      return;
    }
    if (!promoteReactLimit(input.userId)) return;
    // Taken before the role check waits, so a second reaction event cannot send it twice.
    promotable.delete(input.messageId);
    const member = await fetchMemberCached(input.userId);
    if (!member || !allowed(member)) return;
    log(`message ${input.messageId} sent to the bot by its author's reaction`);
    await onMessage(entry.message, entry.text, true, entry.loadHistory, entry.botName, member);
  }

  async function onMessage(...args: Parameters<typeof takeMessage>): Promise<void> {
    const id = args[0].id;
    sorting.set(id, {});
    try {
      await takeMessage(...args);
    } finally {
      sorting.delete(id);
    }
  }

  async function takeMessage(
    message: Message,
    text: string,
    direct: boolean,
    loadHistory: () => Promise<ChannelLine[]>,
    botName: string,
    memberOverride?: RoleCheckMember,
  ): Promise<void> {
    if (ctx.stopping) return;
    // A stop aims at the instruction running now, not at whichever one runs when the sort returns.
    const stopTarget = ctx.current?.row.id ?? null;
    // `untrusted` marks a small-model answer: its links are neutralised, not just its secrets and names.
    const beforeQuestion = generation;
    const reply = async (content: string, files: AttachmentBuilder[] = [], untrusted = false, components: ActionRowBuilder<ButtonBuilder>[] = [], proposed?: string | null) => {
      const sent = await message.reply({
        content: untrusted ? cleanUntrusted(content) : clean(content),
        files,
        ...(components.length > 0 ? { components } : {}),
        allowedMentions: { parse: [], repliedUser: false },
      }).catch(() => {});
      if (untrusted && proposed && sent?.content && beforeQuestion === generation && offeredAction(sent.content) === proposed) {
        for (const [id, o] of offers) if (o.expiresAt <= Date.now()) offers.delete(id);
        if (offers.size >= 100) offers.delete(offers.keys().next().value!);
        offers.set(message.author.id, { messageId: sent.id, content: sent.content, action: proposed, expiresAt: Date.now() + 120_000 });
      }
    };
    // Past its bound, a refusal or limit reply stays silent.
    const refuse = async (content: string, kind: 'refusal' | 'limit' = 'refusal') => {
      if (mayReplyRefusal(message.author.id, kind)) await reply(content);
    };

    if (!ctx.channel) {
      if (direct) await refuse('I am not ready in this channel. The server log has the reason.');
      return;
    }
    const member = (memberOverride !== undefined ? memberOverride : message.member) as RoleCheckMember;
    const isAllowed = allowed(member);
    const isOperator = canOperate(member);

    const stopReply = (): string =>
      cancelByMessage(text, message.author.id, isOperator, message.reference?.messageId)
        ?? stopCurrentWork(stopTarget).replyText;

    // C2: Fast-path unambiguous direct stop phrases before both budget.overCap() and classifyLimit.
    if (direct && (isAllowed || isOperator) && isUnambiguousStop(text)) {
      await reply(stopReply());
      return;
    }

    // E4: Operator pause / resume direct command.
    if (direct && isOperator) {
      const pCmd = isPauseCommand(text);
      if (pCmd) {
        await reply(applyPaused(pCmd === 'pause', 'command'));
        return;
      }
    }

    if (!isAllowed) {
      if (direct) await refuse(ROLE_REFUSAL_MSG);
      return;
    }

    if (budget.overCap()) {
      if (direct && isPlainStop(text)) {
        await reply(stopReply());
        return;
      }
      if (direct) await refuse(capReachedMessage());
      return;
    }

    if (!direct && !ambientClassifyLimit(guildCfg.name)) {
      rememberUntaken(message, text, loadHistory, botName);
      return;
    }

    if (!classifyLimit(message.author.id)) {
      if (direct) {
        if (isPlainStop(text)) {
          await reply(stopReply());
        } else {
          await refuse('Too many requests right now; wait a moment before sending another.');
        }
      } else {
        rememberUntaken(message, text, loadHistory, botName);
      }
      return;
    }

    const history = await loadHistory();
    if (ctx.stopping) return;
    const author = message.member?.displayName ?? message.author.username;
    let addr: Awaited<ReturnType<typeof classifyMessageWithSystem>>;
    const sortInput = { botName, history, author, text, direct, dedicatedChannel };
    if (direct) {
      addr = await classifyMessageWithSystem(sortInput, parts => small(parts, 256), log);
    } else {
      try {
        addr = await ambientClassifySemaphore.acquire(() =>
          classifyMessageWithSystem(sortInput, parts => small(parts, 256), log),
        );
      } catch {
        rememberUntaken(message, text, loadHistory, botName);
        return;
      }
    }
    if (ctx.stopping) return;

    log(`message from ${author} sorted: ${addr.toBot ? addr.kind : 'not for the bot'}${addr.failed ? ' (sort failed)' : ''}`);
    if (!addr.toBot) {
      rememberUntaken(message, text, loadHistory, botName);
      // Only an API error: a reply that could not be parsed is often a one-off on chat between people.
      if (addr.apiError && sortFailedNoticeLimit(guildCfg.name)) await reply(SORT_FAILED_NOTICE);
      return;
    }
    // Only a message for the bot gets the one-time welcome: chat between people stays quiet.
    if (takeWelcome(message.author.id)) await reply(welcomeText(cfg.readAll), [], false, boardRow());

    if (addr.failed) {
      if (!isPlainStop(text)) {
        await refuse('Sorry, I cannot understand messages right now. Try again in a minute.');
        return;
      }
      addr.kind = 'stop';
    }
    if (addr.kind === 'stop') {
      await reply(stopReply());
      return;
    }

    const uid = message.author.id;
    if ((offers.get(uid)?.expiresAt ?? 0) <= Date.now()) offers.delete(uid);
    const offer = offers.get(uid);
    let resumeId: number | undefined;
    let acceptedOffer = false;
    const approval = offerReply(text);
    const target = message.reference?.messageId;
    const line = target ? history.find(l => l.id === target) : history.at(-1);
    const matches = offer && line?.isBot &&
      line.id === offer.messageId && line.text === offer.content;
    const follow = resume.exec(text.trim());
    if (matches && /^(?:no|nope|no thanks|decline)[.!]?$/i.test(text.trim())) {
      offers.delete(uid);
      return;
    }
    if (follow && addr.kind === 'instruction') {
      const candidates = db.resumeCandidates(guildCfg.name, target ? { target } : { userId: uid });
      const candidate = candidates[0];
      if (candidates.length !== 1 || !candidate || candidate.userId !== uid) {
        await refuse('Which request? Press the button under the result, reply “continue” to your own result, or send the full request with its limits.');
        return;
      }
      if (candidate.outcome === 'blocked' && !follow[1]) {
        await refuse('I still need your choice. Press **Answer** under the result, or reply “continue with …” and include the missing detail.');
        return;
      }
      resumeId = candidate.id;
      text = resumedText(candidate.request, follow[1]);
      if (requiresWalkMode(text) && !requestedWalk(text)) {
        await refuse(FULL_WALK_MSG);
        return;
      }
    } else if (approval === 'accept' || (approval === 'clarify' && addr.kind === 'instruction')) {
      // An acknowledgement in ambient conversation is not permission to play.
      if (!direct && addr.kind !== 'instruction') return;
      if (approval !== 'accept' || !offer || !matches) {
        await refuse('Please tell me what you want me to do in the game, including any limits.');
        return;
      }
      text = offer.action;
      acceptedOffer = true;
    } else if (addr.kind === 'question') {
      await handleQuestion(message, text, author, history, direct, addr.card, reply, refuse);
      return;
    }

    // The player changed or deleted the message while the model sorted it.
    const early = sorting.get(message.id);
    if (early?.deleted) return;
    if (early?.text && !resumeId && !acceptedOffer) {
      if (takesBack(early.text)) {
        await message.react('\u274c').catch(() => {});
        return;
      }
      text = early.text;
    }

    // C13: Re-check budget cap after small-model classification before enqueuing.
    if (budget.overCap()) {
      await refuse(capReachedMessage());
      return;
    }

    // Limit replies spend no further model call, so they are bounded like refusals (per user and per guild).
    const ok = admit.check(message.author.id, text, db.countWaiting(guildCfg.name), db.countWaitingByUser(guildCfg.name, message.author.id));
    if (!ok.ok) {
      await refuse(admitMessage(ok.reason, message.author.id), 'limit');
      return;
    }

    // Consume only after admission, before any await. A cooldown can be retried.
    offers.delete(uid);
    const chatHistory = acceptedOffer ? undefined : history;
    const confirmOutcome = createDestructiveConfirm({ userId: message.author.id, author, text: ok.text, messageId: message.id, ...(resumeId ? { resumeId } : {}), ...(chatHistory ? { history: chatHistory } : {}) });
    if (confirmOutcome) {
      if (confirmOutcome.kind === 'limit') {
        await refuse(confirmOutcome.content, 'limit');
      } else {
        await message.reply({
          ...confirmOutcome.payload,
          allowedMentions: { parse: [], repliedUser: false },
        }).catch(() => {});
      }
      return;
    }

    const wasBusy = ctx.current !== null;
    const id = enqueueAndRun(author, ok.text, message.author.id, message.id, resumeId, chatHistory, !resumeId && !acceptedOffer);
    const startedNow = !wasBusy && ctx.current?.row.id === id;
    const reactEmoji = db.isPaused(guildCfg.name) ? '⏸️' : startedNow ? '✅' : '⏳';
    await message.react(reactEmoji).catch(() => {});
  }

  async function handleQuestion(
    message: Message,
    text: string,
    author: string,
    history: ChannelLine[],
    direct: boolean,
    cardHint: InfoKind | null | undefined,
    reply: (content: string, files?: AttachmentBuilder[], untrusted?: boolean, components?: ActionRowBuilder<ButtonBuilder>[], proposed?: string | null) => Promise<unknown>,
    refuse: (content: string) => Promise<void>,
  ): Promise<void> {
    if (!questionLimit(message.author.id)) {
      if (direct) await refuse('Wait a few seconds before asking another question.');
      return;
    }
    if (budget.overCap()) {
      if (direct) await refuse(capReachedMessage());
      return;
    }
    if ('sendTyping' in message.channel) await message.channel.sendTyping().catch(() => {});
    if (BOARD_RE.test(text.trim())) {
      const board = await boardReply();
      await reply(board.content || 'Pick one, or tell me your own idea.', board.files, true, board.components);
      return;
    }
    const kind = cardHint !== undefined && cardHint !== null
      ? cardHint
      : (cardHint === undefined || isPersonalStateQuestion(text))
        ? pickInfoCard(text)
        : null;
    if (kind === 'frame') {
      const s = ctx.freshState();
      const p = s?.player;
      const frameFacts = p ? `Location: ${formatPlace(p.worldX, p.worldZ, p.level)}.` : '';
      const [answer, png] = await guildQuestionSemaphore.acquire(() =>
        Promise.all([
          answerQuestion(author, text, history, frameFacts),
          link.frame().catch(() => null),
        ]),
      );
      if (ctx.stopping) return;
      // With no view of now, the last picture still helps when its age is clear.
      const old = png ? null : link.latestFrame();
      if (old) {
        await reply(`${answer.text}\nMy last picture is from <t:${Math.floor(old.at / 1000)}:R>.`, [pictureFile(old.png, 'frame.png', 'An older game view of the account.')], true, [], answer.action);
        return;
      }
      await reply(answer.text, png ? [pictureFile(png, 'frame.png', `The game view of the account. ${frameFacts}`)] : [], true, [], answer.action);
      return;
    }
    const info = kind ? infoCard(kind) : null;
    const bankUnseen = kind === 'bank' && !info;
    const extraFacts = info?.facts.slice(0, 6_000)
      ?? (kind === 'xp_chart' ? 'No XP gained in the last 24 hours yet.'
        : bankUnseen ? 'The bank was never opened, so nobody knows what is in it yet. A "Go check the bank" button goes with this answer: pressing it sends me to the nearest bank to open it.'
          : '');
    const [answer, png] = await guildQuestionSemaphore.acquire(() =>
      Promise.all([
        answerQuestion(author, text, history, extraFacts),
        cfg.cards && info && !budget.overCap()
          ? drawInspection(ctx, info)
          : Promise.resolve(null),
      ]),
    );
    if (ctx.stopping) return;
    await reply(answer.text, png ? [pictureFile(png, inspectionFilename(info!.req.kind, png), clean(info!.facts))] : [], true, bankUnseen ? [checkBankRow()] : [], answer.action);
  }

  async function onReaction(input: ReactionInput): Promise<void> {
    if (ctx.stopping) return;
    if (isThumbsUp(input.emoji)) {
      if (await votes.onReaction(input)) log('a queue vote moved a request up one place');
      return;
    }
    if (isPromoteEmoji(input.emoji)) {
      await promoteByReaction(input);
      return;
    }
    if (!input.userIsBot && isCancelEmoji(input.emoji)) {
      if (!cancelReactLimit(input.userId)) return;
      const id = db.waitingByMessage(guildCfg.name, input.messageId);
      if (id === null) return;
      const row = db.getInstruction(id);
      if (!row || row.status !== 'waiting' || row.wake !== 'instruction') return;
      const isRequester = Boolean(row.userId && row.userId === input.userId);
      let operatorOk = false;
      if (isRequester) {
        if (guildCfg.allowedRoleId !== null && !(await mayTalk(input.userId))) return;
      } else {
        operatorOk = await mayOperate(input.userId);
        if (!operatorOk) return;
      }
      if (tryCancelRow(row, input.userId, operatorOk)) {
        log(`instruction ${row.id} cancelled via reaction`);
        void ctx.card?.update();
      }
    }
  }

  async function handleCardButton(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
    cardKind: InfoKind,
  ): Promise<void> {
    if (!allowed(member) && !canOperate(member)) {
      await interaction.reply({ content: 'You do not have the role that can see that.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    if (!buttonLimit(userId ?? 'anon')) {
      await interaction.reply({ content: 'Wait a few seconds before requesting another card.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const info = infoCard(cardKind);
    if (!info) {
      await interaction.reply({
        content: UNSEEN_CARD_MSG[cardKind] ?? restingCardNote(link.tabStatus(), link.tabReason()) ?? "I'm still connecting to the game — try again in a moment!",
        ...(cardKind === 'bank' ? { components: [checkBankRow()] } : {}),
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
      return;
    }
    // The facts hold names of players and text of the game. The cut can break a link, so the links go last.
    const factsReply = (lead: string) => ({ content: lead + neutralizeLinks(capDiscordText(capCodePoints(cleanUntrusted(info.facts), 1_800), DISCORD_MAX - lead.length - 2)), allowedMentions: { parse: [] as [] } });
    if (!cfg.cards) {
      await interaction.reply({ ...factsReply(''), flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const canDefer = typeof interaction.deferReply === 'function' && typeof interaction.editReply === 'function';
    let deferred = false;
    if (canDefer) {
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        deferred = true;
      } catch {
        return;
      }
    }
    const png = await drawInspection(ctx, info);
    if (ctx.stopping) return;
    const payload = png
      ? { files: [pictureFile(png, inspectionFilename(info.req.kind, png), clean(info.facts))], allowedMentions: { parse: [] as [] } }
      // The facts still answer the player when the picture fails.
      : factsReply('I could not draw that card right now.\n');
    if (deferred) await interaction.editReply(payload).catch(() => {});
    else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
  }

  async function handleConfirmButton(
    interaction: ButtonInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
  ): Promise<void> {
    const isConfirm = interaction.customId.startsWith(CONFIRM_INST_PREFIX);
    const token = interaction.customId.slice(isConfirm ? CONFIRM_INST_PREFIX.length : CANCEL_INST_PREFIX.length);
    const pending = pendingConfirms.get(token);
    if (!pending || pending.expiresAt <= Date.now()) {
      pendingConfirms.delete(token);
      await interaction.reply({ content: 'That confirmation prompt has expired.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    if (userId !== pending.userId && !canOperate(member)) {
      await interaction.reply({ content: 'Only the requester or an operator can confirm or cancel that.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    pendingConfirms.delete(token);
    const clearConfirmButtons = async (content: string) => {
      const opts = { content, allowedMentions: { parse: [] as [] } };
      if (typeof interaction.update === 'function') {
        await interaction.update({ ...opts, components: [] }).catch(() =>
          interaction.reply({ ...opts, flags: MessageFlags.Ephemeral }).catch(() => {}));
      } else {
        await interaction.reply({ ...opts, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    };
    if (!isConfirm) {
      await clearConfirmButtons('Request cancelled.');
      return;
    }
    if (budget.overCap()) {
      await clearConfirmButtons(capReachedMessage());
      return;
    }
    const ok = admit.check(pending.userId, pending.text, db.countWaiting(guildCfg.name), db.countWaitingByUser(guildCfg.name, pending.userId));
    if (!ok.ok) {
      await clearConfirmButtons(admitMessage(ok.reason, pending.userId));
      return;
    }
    if (pending.resumeId && !db.resumeTarget(guildCfg.name, pending.resumeId)) {
      await clearConfirmButtons('This request expired or was already resumed.');
      return;
    }
    enqueueAndRun(pending.author, ok.text, pending.userId, pending.messageId, pending.resumeId, pending.history);
    await clearConfirmButtons(cleanUntrusted(`Confirmed and queued: ${ok.text}`));
  }

  async function replyHelp(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    member: RoleCheckMember,
  ): Promise<void> {
    const watchOnly = Boolean(guildCfg.allowedRoleId) && !allowed(member) && !canOperate(member);
    const raw = helpEmbed({ readAll: cfg.readAll, state: ctx.restingState(), jobMinutes: cfg.maxJobMin, watchOnly });
    const embed = {
      ...raw,
      description: clean(raw.description),
      fields: raw.fields.map(f => ({ name: clean(f.name), value: clean(f.value) })),
    };
    await interaction.reply({ embeds: [embed], components: watchOnly ? [] : boardRow(), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
  }

  /** The cards without a button on the status card, and the threads. A member without the player role gets the threads. */
  async function replyMore(interaction: ButtonInteraction, member: RoleCheckMember): Promise<void> {
    const may = allowed(member) || canOperate(member);
    const cards = may ? [
      [EQUIPMENT_BTN_ID, 'Equipment'], [NEARBY_BTN_ID, 'Nearby'], [PRAYER_BTN_ID, 'Prayer'],
      [DIALOGUE_BTN_ID, 'Dialogue'], [GE_BTN_ID, 'Market (GE)'],
    ].map(([id, label]) => new ButtonBuilder().setCustomId(id!).setLabel(label!).setStyle(ButtonStyle.Secondary)) : [];
    const threads = [['Adventure Log', ctx.logThreadInfo?.url], ['Gallery', ctx.galleryThreadInfo?.url]]
      .flatMap(([label, url]) => url ? [new ButtonBuilder().setURL(url).setLabel(label!).setStyle(ButtonStyle.Link)] : []);
    const rows = [cards, threads].filter(row => row.length > 0);
    await interaction.reply({
      content: rows.length ? 'More to look at:' : 'You do not have the role that can see that.',
      components: rows.map(row => new ActionRowBuilder<ButtonBuilder>().addComponents(row)),
      flags: MessageFlags.Ephemeral,
    }).catch(() => {});
  }

  type Press = ButtonInteraction | ModalSubmitInteraction;

  /**
   * Queues a request for the member who pressed a button, with the same role, rate, spend, queue and
   * confirmation checks as `/queue`, and the same public notice that others can vote on. The request
   * comes after the checks, because each press reads the game again.
   */
  async function queueFromPress(interaction: Press, member: RoleCheckMember, userId: string | undefined, request: () => { text: string; resumeId?: number; note?: string } | { refuse: string }): Promise<void> {
    const ephemeral = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
    if (!allowed(member)) {
      await ephemeral(ROLE_REFUSAL_MSG);
      return;
    }
    const uid = userId ?? 'anon';
    if (!queueCommandLimit(uid)) {
      await ephemeral('Too many requests right now; wait a moment before sending another.');
      return;
    }
    if (budget.overCap()) {
      await ephemeral(capReachedMessage());
      return;
    }
    const wanted = request();
    if ('refuse' in wanted) {
      await ephemeral(wanted.refuse);
      return;
    }
    const { resumeId } = wanted;
    const already = db.listQueue(guildCfg.name).find(r => r.text === wanted.text && (r.status === 'waiting' || r.status === 'running'));
    if (already) {
      await ephemeral(`Already on it: request #${already.id} asks for the same.`);
      return;
    }
    const ok = admit.check(uid, wanted.text, db.countWaiting(guildCfg.name), db.countWaitingByUser(guildCfg.name, uid));
    if (!ok.ok) {
      await ephemeral(admitMessage(ok.reason, uid));
      return;
    }
    const author = (member as { displayName?: string } | null)?.displayName ?? interaction.user?.username ?? 'user';
    const confirm = createDestructiveConfirm({ userId: uid, author, text: ok.text, ...(resumeId ? { resumeId } : {}) });
    if (confirm) {
      if (confirm.kind === 'limit') await ephemeral(confirm.content);
      else await interaction.reply({ ...confirm.payload, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
    clearOffers();
    admit.commit(uid);
    const id = db.raw.transaction(() => {
      const next = db.enqueueInstruction(guildCfg.name, author, ok.text, 'instruction', { userId: uid });
      if (resumeId) db.markResumed(resumeId, next);
      return next;
    })();
    const preview = capCodePoints(cleanUntrusted(ok.text).replace(/\s+/g, ' '), 200);
    const pubContent = cleanUntrusted(`Queued (#${id}) by ${clean(author)}: ${preview} · React 👍 to vote it up`);
    const pubSend = ctx.channel?.send({ content: pubContent, allowedMentions: { parse: [] } })
      .then(pubMsg => {
        const pubId = (pubMsg as { id?: string } | null | undefined)?.id;
        if (pubId) db.setMessageId(id, pubId);
      })
      .catch(() => {});
    // A resumed result needs its button no more.
    const spent = resumeId && (interaction.isButton() || interaction.isFromMessage()) ? interaction : null;
    await Promise.all([
      pubSend,
      spent ? spent.update({ components: [] }).catch(() => {})
        : ephemeral(cleanUntrusted(`Queued (#${id}): ${preview}.${wanted.note ? ' ' + wanted.note : ''}`)),
    ]);
    void ctx.card?.update();
    ctx.runNext();
  }

  /** The request of a result that a button takes further. Anyone who may play may press it. */
  function furtherRequest(id: number, answer?: string): { text: string; resumeId: number } | { refuse: string } {
    const target = Number.isSafeInteger(id) ? db.resumeTarget(guildCfg.name, id) : null;
    if (!target) return { refuse: 'That result is done, older than 24 hours or already picked up. Press **What next?** or send a new request.' };
    if (target.outcome === 'blocked' && !answer) return { refuse: 'I need your answer first. Press **Answer** under the result.' };
    const text = resumedText(target.request, answer);
    return requiresWalkMode(text) && !requestedWalk(text) ? { refuse: FULL_WALK_MSG } : { text, resumeId: id };
  }

  async function openAnswerForm(interaction: ButtonInteraction, member: RoleCheckMember): Promise<void> {
    const id = Number(interaction.customId.slice(ANSWER_BTN_PREFIX.length));
    const target = Number.isSafeInteger(id) ? db.resumeTarget(guildCfg.name, id) : null;
    // The answer goes behind the request, and both must fit into one request.
    const room = target ? Math.min(300, MAX_INSTRUCTION_CHARS - resumedText(target.request, ' ').length) : 0;
    const why = !allowed(member) ? ROLE_REFUSAL_MSG
      : !target ? 'Somebody already answered, or the question is older than 24 hours.'
      : room < 20 ? 'The request is too long for an answer. Send a new, shorter request with your choice in it.' : null;
    if (why) {
      await interaction.reply({ content: why, flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const question = clean(db.getInstruction(id)?.summary ?? '').replace(/\s+/g, ' ').trim();
    const input = new TextInputBuilder().setCustomId(ANSWER_INPUT_ID).setStyle(TextInputStyle.Paragraph).setMaxLength(room).setRequired(true)
      .setPlaceholder(capCodePoints(question, 90) || 'For example: use the west gate');
    const label = new LabelBuilder().setLabel('What should I do?').setDescription('I keep your original request and its limits.').setTextInputComponent(input);
    await interaction.showModal(new ModalBuilder().setCustomId(ANSWER_MODAL_PREFIX + id).setTitle('Answer the question').addLabelComponents(label)).catch(err => log(`answer form not shown: ${errText(err)}`));
  }

  async function onModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (ctx.stopping || !interaction.customId.startsWith(ANSWER_MODAL_PREFIX)) return;
    const answer = interaction.fields.getTextInputValue(ANSWER_INPUT_ID).replace(/\s+/g, ' ').trim();
    await queueFromPress(interaction, interaction.member as RoleCheckMember, interaction.user?.id, () => answer
      ? furtherRequest(Number(interaction.customId.slice(ANSWER_MODAL_PREFIX.length)), answer)
      : { refuse: 'Your answer was empty.' });
  }

  /** The notice board: ideas that fit the account now, with a button for each. No model call. */
  async function boardReply(): Promise<{ content: string; files: AttachmentBuilder[]; components: ActionRowBuilder<ButtonBuilder>[]; allowedMentions: { parse: [] } }> {
    const ideas = nextIdeas(ctx.ideaFacts(), BOARD_SIZE);
    const data = boardData(ideas, clean);
    const facts = cleanUntrusted(boardText(data));
    const png = cfg.cards ? await drawInspection(ctx, { req: { kind: 'board', data }, facts }) : null;
    return {
      content: png ? '' : neutralizeLinks(capDiscordText(facts, DISCORD_MAX - 2)),
      files: png ? [pictureFile(png, 'board.png', `Notice board. ${facts}`)] : [],
      components: ideaRow(ideas, true), allowedMentions: { parse: [] },
    };
  }

  async function handleBoardButton(interaction: ButtonInteraction, member: RoleCheckMember, userId: string | undefined): Promise<void> {
    const why = !allowed(member) ? ROLE_REFUSAL_MSG : buttonLimit(userId ?? 'anon') ? null : 'Wait a few seconds before requesting another card.';
    if (why) {
      await interaction.reply({ content: why, flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const deferred = await interaction.deferReply({ flags: MessageFlags.Ephemeral }).then(() => true, () => false);
    if (!deferred) return;
    const board = await boardReply();
    if (!ctx.stopping) await interaction.editReply(board).catch(err => log(`notice board not sent: ${errText(err)}`));
  }

  async function onButton(interaction: ButtonInteraction): Promise<void> {
    if (ctx.stopping) return;
    const member = interaction.member as RoleCheckMember;
    const userId = interaction.user?.id;

    if (interaction.customId === STATUS_ID) {
      await replyStatus(interaction, member, userId);
      return;
    }

    if (interaction.customId === HELP_BTN_ID) {
      await replyHelp(interaction, member);
      return;
    }

    if (interaction.customId === MORE_BTN_ID) {
      await replyMore(interaction, member);
      return;
    }

    if (interaction.customId === CHECK_BANK_BTN_ID) {
      await queueFromPress(interaction, member, userId, () => ({ text: CHECK_BANK_INSTRUCTION, note: 'Press **Bank** again after I get there.' }));
      return;
    }

    if (interaction.customId === BOARD_BTN_ID) {
      await handleBoardButton(interaction, member, userId);
      return;
    }

    if (interaction.customId.startsWith(CONTINUE_BTN_PREFIX)) {
      await queueFromPress(interaction, member, userId, () => furtherRequest(Number(interaction.customId.slice(CONTINUE_BTN_PREFIX.length))));
      return;
    }

    if (interaction.customId.startsWith(ANSWER_BTN_PREFIX)) {
      await openAnswerForm(interaction, member);
      return;
    }

    if (interaction.customId.startsWith(IDEA_BTN_PREFIX)) {
      await queueFromPress(interaction, member, userId, () => {
        const idea = ideaByKey(ctx.ideaFacts(), interaction.customId.slice(IDEA_BTN_PREFIX.length));
        return idea ? { text: idea.text } : { refuse: 'That idea no longer fits our account. Press **What next?** for new ones.' };
      });
      return;
    }

    if (CARD_BUTTON_IDS.has(interaction.customId as InfoKind)) {
      await handleCardButton(interaction, member, userId, interaction.customId as InfoKind);
      return;
    }

    if ([PAUSE_BTN_ID, RESUME_BTN_ID, 'pause_toggle'].includes(interaction.customId)) {
      if (!canOperate(member)) {
        await interaction.reply({ content: 'You do not have permission to pause or resume the bot.', flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      // Never invert the current state on a stale click. Old toggle buttons only refresh.
      const paused = db.isPaused(guildCfg.name);
      const target = interaction.customId === 'pause_toggle' ? paused : interaction.customId === PAUSE_BTN_ID;
      const id = interaction.message?.id;
      if (target !== paused) applyPaused(target, 'button', id);
      if (interaction.message?.flags.has(MessageFlags.Ephemeral)) {
        const panel = statusPanel(true, userId);
        forgetPanel(id);
        try {
          await interaction.update(panel(target));
          watchPanel(id, interaction.webhook, panel, target);
          return;
        } catch { /* The old panel may have expired. Give the operator the actual state. */ }
      }
      await interaction.reply({ content: db.isPaused(guildCfg.name) ? 'Bot paused.' : 'Bot resumed.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }

    if (interaction.customId.startsWith(STOP_BTN_PREFIX)) {
      if (!allowed(member) && !canOperate(member)) {
        await interaction.reply({ content: 'You do not have permission to stop that.', flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      const rowId = Number(interaction.customId.slice(STOP_BTN_PREFIX.length));
      const cur = ctx.current;
      // A step of a request in continue mode: the button also stops the later steps of that request.
      const target = cur && (cur.row.id === rowId || laterStepOf(cur.row, rowId)) ? cur : null;
      if (!target || !target.agent) {
        const cancelled = cancelNextSteps(rowId) > 0;
        if (cancelled) clearOffers();
        const content = cancelled
          ? 'That step already ended. Its next step will not run.'
          : 'That instruction is no longer running.';
        await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      clearOffers();
      target.abort.abort('user');
      // The Stop button of an autopilot run ends the autopilot; on a player's request it ends only that request.
      const apOff = target.row.wake === 'autopilot' && ctx.stopAutopilot('stopped by a user');
      await interaction.reply({ content: `Stopping what I was doing.${apOff ? ' The autopilot is off.' : ''}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }

    if (interaction.customId.startsWith(CANCEL_BTN_PREFIX)) {
      if (!allowed(member) && !canOperate(member)) {
        await interaction.reply({ content: 'You do not have the role that can cancel requests.', flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      const id = Number(interaction.customId.slice(CANCEL_BTN_PREFIX.length));
      const row = Number.isInteger(id) && id > 0 ? db.getInstruction(id) : null;
      if (tryCancelRow(row, userId, canOperate(member))) {
        log(`instruction ${id} cancelled via button`);
        void ctx.card?.update();
        await interaction.reply({ content: 'Removed from the queue.', flags: MessageFlags.Ephemeral }).catch(() => {});
      } else {
        await interaction.reply({ content: 'That request is no longer waiting or cannot be cancelled by you.', flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      return;
    }

    if (interaction.customId.startsWith(CANCEL_TIMER_BTN_PREFIX)) {
      if (!canOperate(member)) {
        await interaction.reply({ content: 'Only an operator can remove timers.', flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      const id = Number(interaction.customId.slice(CANCEL_TIMER_BTN_PREFIX.length));
      if (Number.isInteger(id) && id > 0 && db.deleteTimerForGuild(guildCfg.name, id)) {
        log(`timer ${id} removed by an operator`);
        void ctx.card?.update();
        await interaction.reply({ content: `Removed timer #${id}.`, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else {
        await interaction.reply({ content: 'That timer is no longer pending.', flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      return;
    }

    if (interaction.customId.startsWith(CONFIRM_INST_PREFIX) || interaction.customId.startsWith(CANCEL_INST_PREFIX)) {
      await handleConfirmButton(interaction, member, userId);
    }
  }

  async function handleQueueCommand(
    interaction: ChatInputCommandInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
    author: string,
  ): Promise<void> {
    if (!allowed(member)) {
      await interaction.reply({ content: ROLE_REFUSAL_MSG, flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const raw = interaction.options?.getString?.('instruction') ?? null;
    if (raw === null || raw.trim() === '') {
      const waiting = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting');
      // A fired timer waits as a queue row whose text is the AI's timer note, so each row has its
      // links neutralised, as in statusText. The cut can leave "<https://..." without its '>', so
      // the links are wrapped again after it. The list is cut at 1800 code points and then at
      // Discord's limit in UTF-16 units (an astral character counts two), with room for that '>'.
      const listLine = (w: InstructionRow, i: number) => {
        const votes = db.countQueueVotes(w.id);
        const by = w.wake === 'instruction' ? ` — by ${clean(w.user)}` : '';
        const voteBadge = votes > 0 ? ` (👍 ${votes})` : '';
        return `${i + 1}. #${w.id}: ${cleanUntrusted(w.text).replace(/\s+/g, ' ')}${by}${voteBadge}`;
      };
      const text = waiting.length > 0
        ? neutralizeLinks(capDiscordText(capCodePoints(waiting.map(listLine).join('\n'), 1800), DISCORD_MAX - 2))
        : 'Queue is empty.';
      await interaction.reply({ content: text, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }
    const uid = userId ?? 'anon';
    if (!queueCommandLimit(uid)) {
      await interaction.reply({ content: 'Too many requests right now; wait a moment before sending another.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    if (budget.overCap()) {
      await interaction.reply({ content: capReachedMessage(), flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    if (resume.test(raw.trim()) || offerReply(raw) === 'accept') {
      await interaction.reply({ content: 'Reply to the original message in the channel or enter the full request.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const ok = admit.check(uid, raw, db.countWaiting(guildCfg.name), db.countWaitingByUser(guildCfg.name, uid));
    if (!ok.ok) {
      await interaction.reply({ content: admitMessage(ok.reason, uid), flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const confirmOutcome = createDestructiveConfirm({ userId: uid, author, text: ok.text });
    if (confirmOutcome) {
      if (confirmOutcome.kind === 'limit') {
        await interaction.reply({ content: confirmOutcome.content, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else {
        await interaction.reply({ ...confirmOutcome.payload, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      }
      return;
    }
    clearOffers();
    admit.commit(uid);
    const id = db.enqueueInstruction(guildCfg.name, author, ok.text, 'instruction', { userId: uid });
    const preview = capCodePoints(cleanUntrusted(ok.text).replace(/\s+/g, ' '), 200);
    const pubContent = cleanUntrusted(`Queued (#${id}) by ${clean(author)}: ${preview} · React 👍 to vote it up`);
    const pubSend = ctx.channel?.send({ content: pubContent, allowedMentions: { parse: [] } })
      .then(pubMsg => {
        const pubId = (pubMsg as { id?: string } | null | undefined)?.id;
        if (pubId) db.setMessageId(id, pubId);
      })
      .catch(() => {});
    await Promise.all([
      pubSend,
      interaction.reply({ content: clean(`Queued (#${id}): ${ok.text}`), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {}),
    ]);
    void ctx.card?.update();
    ctx.runNext();
  }

  async function onCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (ctx.stopping) return;
    const member = interaction.member as RoleCheckMember;
    const userId = interaction.user?.id;
    const author = (member as { displayName?: string } | null)?.displayName ?? interaction.user?.username ?? 'user';

    switch (interaction.commandName) {
      case 'help':
        await replyHelp(interaction, member);
        return;
      case 'status':
        await replyStatus(interaction, member, userId);
        return;
      case 'goal':
        await handleGoalCommand(interaction, member);
        return;
      case 'stop': {
        if (!allowed(member) && !canOperate(member)) {
          await interaction.reply({ content: 'You do not have the role that can stop me.', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        await interaction.reply({ content: clean(stopCurrentWork(ctx.current?.row.id ?? null).replyText), flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      case 'story': {
        if (interaction.options?.getBoolean?.('forget_me') && userId) {
          const changed = db.forgetPlayer(guildCfg.name, userId);
          await interaction.reply({
            content: changed > 0
              ? 'Done. Your name is out of our story. It comes back when a request of yours does something new.'
              : 'Your name is not in our story.',
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
          return;
        }
        await handleCardButton(interaction, member, userId, 'story');
        return;
      }
      case 'pause': {
        if (!canOperate(member)) {
          await interaction.reply({ content: 'You do not have permission to pause or resume the bot.', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const optPaused = interaction.options?.getBoolean?.('paused') ?? null;
        const msg = applyPaused(optPaused !== null ? optPaused : !db.isPaused(guildCfg.name), 'slash');
        await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }
      case 'queue':
        await handleQueueCommand(interaction, member, userId, author);
        return;
      case 'cancel': {
        if (!allowed(member) && !canOperate(member)) {
          await interaction.reply({ content: 'You do not have the role that can cancel requests.', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const optId = interaction.options?.getInteger?.('id') ?? null;
        const operatorOk = canOperate(member);
        let row: InstructionRow | null = null;
        if (optId !== null) {
          row = optId > 0 ? db.getInstruction(optId) : null;
        } else if (userId) {
          const waiting = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting' && r.wake === 'instruction' && r.userId === userId);
          row = waiting.at(-1) ?? null;
        }
        if (tryCancelRow(row, userId, operatorOk)) {
          log(`instruction ${row!.id} cancelled via slash command`);
          void ctx.card?.update();
          await interaction.reply({ content: `Cancelled queued request #${row!.id}.`, flags: MessageFlags.Ephemeral }).catch(() => {});
        } else {
          await interaction.reply({ content: 'No matching waiting request could be cancelled.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }
        return;
      }
    }
  }

  return {
    allowed,
    canOperate,
    infoCard,
    statusText,
    onMessage,
    onMessageEdit,
    onMessageDelete,
    onReaction,
    onButton,
    onModal,
    onCommand,
    setPaused(paused: boolean): void {
      applyPaused(paused);
    },
    isPaused: (): boolean => db.isPaused(guildCfg.name),
    stop(): void {
      for (const id of [...panels.keys()]) forgetPanel(id);
      promotable.clear();
      asked.clear();
      clearOffers();
      pendingConfirms.clear();
    },
  };
}
