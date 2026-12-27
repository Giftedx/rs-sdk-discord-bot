// Per-guild Discord message, reaction, slash-command, and button interaction router, plus info-card
// data lookup, role caching, small-model classification, and operator pause/cancel controls.
import {
  ActionRowBuilder, type AttachmentBuilder, ButtonBuilder, ButtonStyle, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type GuildMember, type Message, type ModalSubmitInteraction,
} from 'discord.js';
import { requestedWalk, requiresWalkMode } from '../agent/walk';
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
import { capCodePoints, capDiscordText, DISCORD_MAX, hasVisible, neutralizeLinks } from '../shared/sanitize';
import { classifyMessage, isPlainStop, isUnambiguousStop, ownRequestAim, type ChannelLine } from './addressee';
import { askedSentence, offeredAction, offerReply, resumeReply } from './answer';
import { lastInstructionText, MAX_PENDING_TIMERS } from './executor';
import { rowDisplayText } from './work-message';
import type { GuildContext, Inspection } from './guild-context';
import {
  bankData, bankText, equipmentData, equipmentText, geData, geText, inventoryData, inventoryText, nearbyData, nearbyText, prayerData, prayerText, shopData, shopText, skillsData, skillsText, slayerLine, tradeData, tradeText,
  type BankSeen, type GeSeen, type InfoKind, type ShopSeen, type TradeSeen,
} from './info-cards';
import { helpEmbed, welcomeText } from './help-text';
import { dialogueData } from './dialogue';
import { drawInspection, inspectionArt, inspectionFilename } from './inspection-art';
import {
  ANSWER_BTN_PREFIX, ANSWER_INPUT_ID, ANSWER_MODAL_PREFIX, BOARD_BTN_ID, BOARD_SIZE, boardData, boardText, CONTINUE_BTN_PREFIX, IDEA_BTN_PREFIX, ideaByKey, ideaRow, nextIdeas, STOP_BTN_PREFIX,
} from './next-moves';
import { endNextSteps, heldRequest, requestOf } from './next-steps';
import { dayName, friendlyTabNote, RECEIPT_LABELS, restingCardNote, type Ended } from './receipt';
import { createAnswerer } from './questions';
import { createStopper, requestWords, visibleName, type Who } from './stop';
import { ADMIT_TEXT, CANCEL_INST_PREFIX, CONFIRM_INST_PREFIX, createSubmitter, MAX_INSTRUCTION_CHARS, type PlayerRequest, type RefusalReason, type Submitted } from './submit';

export { ADMIT_TEXT, CANCEL_INST_PREFIX, CONFIRM_INST_PREFIX, createAdmission, DEFAULT_MAX_QUEUED_PER_USER, MAX_INSTRUCTION_CHARS } from './submit';

const SMALL_TIMEOUT_MS = 30_000;
/** A member can look at so many cards in this time: each one is a drawing. */
const CARDS_PER_MEMBER = 4;
const CARD_WINDOW_MS = 10_000;
const CARD_LIMIT_TEXT = 'Wait a few seconds, then press again.';
const ROLE_CACHE_TTL_MS = 30_000;
export const REFUSAL_REPLY_USER_MS = 30_000;
const REFUSAL_REPLIES_PER_GUILD_MINUTE = 10;

// A failed sort drops a plain message. During an API outage that is every message, so the guild
// gets one notice per window instead of silence (2026-11-28: 23 messages dropped with no reply).
const SORT_FAILED_NOTICE_MS = 30 * 60_000;
export const SORT_FAILED_NOTICE = 'I could not read that message, so I may have missed a request. React 🤖 to it or mention me to send it for sure, or try again in a few minutes.';
const SORT_NEEDS_OPERATOR_NOTICE = 'I cannot read messages right now, so I may have missed a request. The operator has to fix my AI access first.';
// The author of a message that the bot did not take can react 🤖 to send it as a mention, once,
// within this window (2026-12-03: "get all the items you need for goblin diplomacy" sorted as chat).
export const PROMOTE_WINDOW_MS = 10 * 60_000;
const MAX_PROMOTABLE = 256;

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
/** Under "Shall I ...?". The offer itself is in memory, so the ID names none. */
export const OFFER_BTN_ID = 'offer_yes';
const OFFER_MS = 120_000;
/** At most this many welcome replies per guild and minute, so a raid of new members cannot flood the channel. */
const WELCOMES_PER_GUILD_MINUTE = 5;
const welcomeKey = (userId: string): string => `welcomed:${userId}`;
export const PAUSE_BTN_ID = 'pause_bot';
export const RESUME_BTN_ID = 'resume_bot';
const PAUSED_PREFIX = '**[PAUSED]**\n';
export const CANCEL_BTN_PREFIX = 'cancel_wait:';
export const CANCEL_TIMER_BTN_PREFIX = 'cancel_timer:';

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

const PAUSED_NOTE = 'The bot is paused. Requests start when an operator resumes it.';
/** The reaction of an author that sends a missed message to the bot. The bot shows it where a press helps. */
const PROMOTE_EMOJI = '\u{1f916}';

const UNSEEN_CARD_MSG: Partial<Record<InfoKind, string>> = {
  dialogue: 'No recent dialogue yet. This card shows the last six spoken pages from conversations with NPCs.',
  bank: "I haven't opened the bank yet, so I don't know what's inside. Press **Go check the bank**, and I'll walk to the nearest one and open it.",
  ge: 'I haven\'t opened the Grand Exchange yet. Tell me "go to the Grand Exchange and open it", and I take a look.',
};

const boardRow = (): ActionRowBuilder<ButtonBuilder>[] => [new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(BOARD_BTN_ID).setLabel('What next?').setStyle(ButtonStyle.Primary),
)];

const offerRow = (): ActionRowBuilder<ButtonBuilder> => new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(OFFER_BTN_ID).setLabel('Yes, do it').setStyle(ButtonStyle.Primary),
);

const FULL_WALK_MSG = 'Please send the complete walk in order with each tile and the no-running limit.';
const TOO_LONG_FOR_ANSWER_MSG = 'The request is too long for an answer. Send a new, shorter request with your choice in it.';
const resumedText = (request: string, answer?: string): string => request + (answer ? CLARIFICATION + answer : '');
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
  const classifyLimit = createRateLimit(10, 60_000);
  const ambientClassifyLimit = createRateLimit(6, 60_000);
  const ambientClassifySemaphore = createSemaphore(1, 4);
  const sortFailedNoticeLimit = createRateLimit(1, SORT_FAILED_NOTICE_MS);
  const buttonLimit = createRateLimit(CARDS_PER_MEMBER, CARD_WINDOW_MS);
  const queueCommandLimit = createRateLimit(10, 60_000);
  const cancelReactLimit = createRateLimit(5, 10_000);
  const promoteReactLimit = createRateLimit(5, 10_000);
  const dedicatedChannel = guildCfg.dedicatedChannel ?? cfg.dedicatedChannel ?? false;
  /** The open "Shall I ...?" of each player who asked something. `name` is the player. */
  const offers = new Map<string, { messageId: string; content: string; action: string; name: string; expiresAt: number }>();
  // The messages in work. They have no row yet, so an edit or a delete of one is kept here until it has one.
  // `takenBack`: no request may come of it. `question`: none will, because the bot writes an answer. `noOffer`: that
  // answer may not end in an offer any more.
  const inWork = new Map<string, { userId: string; deleted?: boolean; text?: string; takenBack?: boolean; question?: boolean; noOffer?: boolean }>();
  const inWorkOf = (userId: string | undefined): string[] => [...inWork].flatMap(([id, m]) => m.userId === userId ? [id] : []);
  /** A request ends the offer of its player. A stop and the pause (no `userId`) end every offer. */
  function endOffers(userId?: string): void {
    if (userId === undefined) offers.clear();
    else offers.delete(userId);
    for (const m of inWork.values()) if (userId === undefined || m.userId === userId) m.noOffer = true;
  }
  const { submit, asked, ...queue } = createSubmitter(ctx, endOffers);
  const stopper = createStopper(ctx, {
    endOffers,
    takeBack(messageId, userId) {
      const m = inWork.get(messageId);
      if (m?.userId !== userId || m.question) return false;
      m.takenBack = true;
      return true;
    },
    dropConfirm(userId) {
      const open = queue.confirming(userId);
      if (open) queue.unstage(open.token);
      return open?.text ?? null;
    },
  });
  /** Messages the bot did not take, by message id: the author can send one with a 🤖 reaction. Never persisted. */
  const promotable = new Map<string, {
    userId: string;
    sentAt: number;
    message: Message;
    text: string;
    loadHistory: () => Promise<ChannelLine[]>;
    botName: string;
    /** It came too soon, or the bot could not read it. */
    later: boolean;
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
  const capReachedMessage = (): string => {
    return `My budget is used up, so I cannot take new requests. I play again from ${dayName(periodBounds(new Date(), cfg.spendResetDay).end)}.`;
  };
  const { handleQuestion } = createAnswerer(ctx, { small, statusText, infoCard, boardReply, checkBankRow, capReachedMessage });
  const refusalText = (reason: RefusalReason, userId: string): string => {
    if (reason === 'cap') return capReachedMessage();
    if (reason === 'game') return ctx.idle?.closed() ?? 'I am back in the game. Please ask again.';
    if (reason === 'taken') return 'Somebody already took that further, or it is older than 24 hours.';
    if (reason === 'confirmations') return 'You already have too many pending confirmations. Confirm or cancel one first.';
    if (reason === 'cooldown') return `Please wait ${Math.max(1, Math.ceil(queue.cooldownLeftMs(userId) / 1000))}s before sending another request.`;
    return ADMIT_TEXT[reason];
  };
  /** The cooldown text for a typed message: it need not be typed again. */
  function typedTooSoon(userId: string): string {
    const text = refusalText('cooldown', userId);
    const editable = db.listQueue(guildCfg.name).some(r => r.userId === userId && r.status === 'waiting' && asked.get(db.messageIdOf(r.id) ?? '') === r.text);
    return editable ? text.replace(/\.$/, ', or edit your waiting request.') : `${text} Then react ${PROMOTE_EMOJI} to your message, and I take it.`;
  }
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

  /** Names the role that a member lacks. The ID comes from the settings. Not for `clean()`: that breaks the mention. */
  const needsRole = (what: string): string => `You need the <@&${guildCfg.allowedRoleId}> role to ${what}.`;
  const requestsNeedRole = `${needsRole('send requests')} You can watch the status card, the Adventure Log and the Gallery.`;
  /** The mark on a message whose request the bot took. */
  const takenMark = (started: boolean): string => (db.isPaused(guildCfg.name) ? '⏸️' : started ? '✅' : '⏳');
  /** Goes behind a "Queued": else its player waits for nothing. */
  const pausedNote = (): string => db.isPaused(guildCfg.name) ? `\n${PAUSED_NOTE}` : '';

  /** An answer that only this member sees. */
  const privately = (interaction: Press | ChatInputCommandInteraction, content: string, components: ActionRowBuilder<ButtonBuilder>[] = []) =>
    interaction.reply({ content: capDiscordText(content), components, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});

  function canOperate(member: RoleCheckMember): boolean {
    if (!member) return false;
    if (operatorRoleId) return hasRole(member, operatorRoleId);
    if (!allowed(member)) return false;
    return hasManagePerms(member);
  }

  /** The member as the one who stops or cancels something. */
  function whoIs(member: RoleCheckMember, user: { id: string; username?: string } | undefined): Who {
    const name = cleanUntrusted((member as { displayName?: string } | null)?.displayName ?? user?.username ?? '');
    return { id: user?.id ?? '', name: visibleName(name), operator: canOperate(member) };
  }

  /** The requester, who takes the request back through its message. */
  const requesterOf = (row: InstructionRow): Who => ({ id: row.userId ?? '', name: clean(row.user), operator: false });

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

  /** The player behind a request or its next step. Work that the bot gave itself has none. */
  const byPlayer = (r: InstructionRow): string => r.wake === 'instruction' || r.wake === 'continue' ? ` — by ${visibleName(cleanUntrusted(r.user))}` : '';

  /** The place, the words and the votes of each row that waits. The caller caps it. */
  const queueLines = (waiting: InstructionRow[]): string[] => waiting.map((w, i) => {
    const held = w.wake === 'continue' && requestOf(w) === heldRequest(ctx) ? ' (after the autopilot)' : '';
    const votes = db.countQueueVotes(w.id);
    return `${i + 1}. #${w.id}: ${cleanUntrusted(rowDisplayText(w)).replace(/\s+/g, ' ')}${byPlayer(w)}${held}${votes > 0 ? ` (👍 ${votes})` : ''}`;
  });

  /**
   * The Status reply text, already cleaned for Discord; also the status facts of a quick answer.
   * `underPicture`: the picture shows the account, so the text says only what the picture has no room for.
   */
  function statusText(includeOperatorInfo = false, paused = db.isPaused(guildCfg.name), underPicture = false): string {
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
    const nowText = current ? capUntrusted(cleanUntrusted(rowDisplayText(current.row)), 180) + byPlayer(current.row) : 'nothing';
    const goalText = goal ? ` (goal: ${capUntrusted(cleanUntrusted(goal), 120)})` : '';
    const pausedText = paused ? ' [PAUSED]' : '';
    const queueText = waiting.length ? capUntrusted(queueLines(waiting).join(' | '), 350) : 'empty';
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
    const lastRow = db.lastFinishedInstruction(guildCfg.name);
    // The same word as on the result: "Needs your input", not "blocked".
    const lastRequest = lastInstructionText(lastRow?.outcome ? { ...lastRow, outcome: RECEIPT_LABELS[lastRow.outcome as Ended] } : lastRow);
    const head = clean([
      ...(underPicture && !current ? [] : [`**Now:** ${nowText}${goalText}${pausedText}`]),
      ...(!includeOperatorInfo && !underPicture ? [playerGameLine] : []),
      ...(slayer ? [slayer.replace(/^Slayer task:/, '**Slayer task:**')] : []),
      ...(lastRequest ? [capUntrusted(cleanUntrusted(lastRequest.replace(/^Last instruction:/, () => `**Last request** (from ${visibleName(clean(lastRow!.user))}):`)), 380)] : []),
      ...(underPicture && !waiting.length ? [] : [`**Queue:** ${queueText}`]),
      ...(underPicture && !timers.length ? [] : [`**Timers:** ${timerText}`]),
    ].join('\n'));
    const tail = clean([
      ...(scriptLine ? [`**Scripts:** ${scriptLine}`] : []),
      ...(healthLine ? [`**Health:** ${healthLine}`] : []),
      // Players see the spend only with DISCORD_SHOW_SPEND; operators always see it.
      ...(includeOperatorInfo || cfg.showSpend ? [`**Spend:** $${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} this period, $${b.todaySpentUsd.toFixed(2)} of $${b.dailyAllowanceUsd.toFixed(2)} today${cfg.guilds.length > 1 ? `, all guilds $${b.globalSpentUsd.toFixed(2)} of $${b.globalCapUsd.toFixed(2)}` : ''}${b.reason ? ` (${b.reason})` : b.routineOnly ? ' (budget low: small model only)' : ''}`] : []),
    ].join('\n'));
    const out = [head, threads, tail].filter(Boolean).join('\n');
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

  // The newest edit of each message whose role check runs now.
  const editing = new Map<string, string>();
  const takesBack = (text: string): boolean => isUnambiguousStop(text) || ownRequestAim(text) !== null;

  /** The author changed the message of a waiting request: the request takes the new text. */
  async function onMessageEdit(message: Pick<Message, 'id' | 'react' | 'reply'>, text: string): Promise<void> {
    const next = text.trim();
    const early = inWork.get(message.id);
    if (early) {
      if (takesBack(next)) early.takenBack = true;
      else early.text = next;
      return;
    }
    const missed = promotable.get(message.id);
    if (missed) missed.text = next;
    const said = asked.get(message.id);
    // Discord also calls it an edit when it adds the preview of a link.
    if (ctx.stopping || said === undefined || next === said) return;
    const requested = () => {
      const id = db.waitingByMessage(guildCfg.name, message.id);
      return id === null ? null : db.getInstruction(id);
    };
    let row = requested();
    if (!row) {
      // The request, or its next step, is under way with the words from before.
      const step = db.listQueue(guildCfg.name).find(r => db.messageIdOf(requestOf(r) ?? r.id) === message.id);
      if (step && (next.toLowerCase() === said.toLowerCase() || !mayReplyRefusal(step.userId ?? message.id, 'limit'))) return;
      asked.delete(message.id);
      if (step) {
        await message.reply({
          content: 'I already started with the old text. To change it, press **Stop** on my **Working on** message and send the new request.',
          allowedMentions: { parse: [], repliedUser: false },
        }).catch(() => {});
      }
      return;
    }
    // The author can have lost the player role since the request. Taking a request back needs no role.
    if (!takesBack(next)) {
      editing.set(message.id, next);
      const may = row.userId !== null && await mayTalk(row.userId);
      if (editing.get(message.id) !== next) return;
      editing.delete(message.id);
      row = requested();
      if (!may || !row || ctx.stopping) return;
    }
    if (takesBack(next) && stopper.removeWaiting(row, requesterOf(row))) {
      asked.delete(message.id);
      await message.react('\u274c').catch(() => {});
      return;
    }
    const keep = said !== row.text ? 'your message is not the whole request'
      : next === '' ? 'the new text is empty'
      : next.length > MAX_INSTRUCTION_CHARS ? 'the new text is too long'
      : db.countQueueVotes(row.id) > 0 ? 'other players voted for it'
      : queue.needsConfirm(next) ? 'the new text needs a confirmation'
      : null;
    if (keep) {
      if (mayReplyRefusal(row.userId ?? message.id, 'limit')) {
        await message.reply({
          content: `I kept the original text of your request, because ${keep}. To change it, cancel it and send a new one.`,
          allowedMentions: { parse: [], repliedUser: false },
        }).catch(() => {});
      }
      return;
    }
    if (!db.updateWaitingText(row.id, next)) return;
    asked.set(message.id, next);
    ctx.instructionHistory?.delete(row.id);
    log(`instruction ${row.id} changed by an edit of its message`);
    void ctx.card?.update();
    await message.react('\u270f\ufe0f').catch(() => {});
  }

  /** The message of a waiting request is gone: the player took the request back. */
  function onMessageDelete(messageId: string): void {
    const early = inWork.get(messageId);
    if (early) early.deleted = true;
    const byPlayer = asked.delete(messageId);
    promotable.delete(messageId);
    if (ctx.stopping) return;
    ctx.card?.messageDeleted(messageId);
    // A cleanup of the bot's own notices takes no request back.
    if (!byPlayer) return;
    const id = db.waitingByMessage(guildCfg.name, messageId);
    const row = id === null ? null : db.getInstruction(id);
    if (row) stopper.removeWaiting(row, requesterOf(row));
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
        : `I can tell the progress when I am back in the game (target ${goalTarget(gp.spec)}).`);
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
      await privately(interaction, needsRole('see or stop the goal'));
      return;
    }
    if (interaction.options?.getBoolean?.('clear') === true) {
      const had = ctx.getGoal() !== null || ctx.getGoalSpec() !== null;
      const held = heldRequest(ctx);
      ctx.setGoal('');
      // Else the next step of the request sets the same goal again.
      if (held !== null) endNextSteps(ctx, { summary: 'Stopped: the goal was cleared.', why: 'The goal was cleared, so I stopped here.', request: held });
      // A running autopilot job stops too; a running instruction of a player goes on.
      const cur = ctx.current;
      if (cur?.agent && cur.row.wake === 'autopilot') stopper.abortWork(cur, whoIs(member, interaction.user));
      log('goal cleared via slash command');
      void ctx.card?.update();
      await interaction.reply({ content: had ? 'Goal cleared. The autopilot is off.' : 'No goal is set.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    await interaction.reply({ content: goalText(), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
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
    let autopilotOff = false;
    if (paused) {
      endOffers();
      autopilotOff = ctx.stopAutopilot('the bot was paused');
      endNextSteps(ctx, { summary: 'Stopped: the bot was paused.', why: 'An operator paused the bot, so I stopped here.' });
    }
    if (!paused) ctx.runNext();
    for (const [id, panel] of panels) if (id !== sourceId) void panel.refresh();
    void ctx.card?.update();
    if (reason) log(`bot ${paused ? 'paused' : 'resumed'} (${reason})`);
    return paused ? `Bot paused. New requests wait until an operator resumes me.${autopilotOff ? ' The autopilot is off.' : ''}` : 'Bot resumed.';
  }

  async function replyStatus(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
  ): Promise<void> {
    if (!allowed(member) && !canOperate(member)) {
      await privately(interaction, needsRole('see the status'));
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
    const panel = statusPanel(operator, userId, files.length > 0);
    const paused = db.isPaused(guildCfg.name);
    const payload = { ...panel(paused), ...(files.length > 0 ? { files } : {}) };
    if (deferred) {
      const message = await interaction.editReply(payload).catch(() => null);
      if (operator && message) watchPanel(message.id, interaction.webhook, panel, paused);
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }

  function statusPanel(operator: boolean, userId: string | undefined, underPicture = false) {
    const rowButtons: ButtonBuilder[] = [];
    const waiting = db.listQueue(guildCfg.name)
      .filter(r => r.status === 'waiting' && (r.wake === 'instruction' || r.wake === 'continue' || (operator && r.wake === 'timer')));
    for (const w of waiting) {
      if (rowButtons.length >= (operator ? 4 : 5)) break;
      if (!operator && w.userId !== userId) continue;
      const label = buttonLabel('Cancel: ', clean(rowDisplayText(w)).replace(/\s+/g, ' '));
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
    const snapshot = statusText(operator, !operator && db.isPaused(guildCfg.name), !operator && underPicture);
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

  /** Remembers a message that the bot did not take, so that its author can send it with 🤖, or with "try again" when it was `later`. */
  function rememberUntaken(message: Message, text: string, loadHistory: () => Promise<ChannelLine[]>, botName: string, later: boolean): void {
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
      later,
    });
  }

  /** The message that "try again" of this player means, or null when it means their last result: that one ended later. */
  function turnedDown(userId: string) {
    const last = [...promotable.values()].findLast(m => m.later && m.userId === userId && Date.now() - m.sentAt <= PROMOTE_WINDOW_MS && !resumeReply(m.text));
    return last && last.sentAt > (db.newestResult(guildCfg.name, { userId })?.endedAt ?? 0) ? last : null;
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
    const { id, author } = args[0];
    inWork.set(id, { userId: author.id });
    try {
      await takeMessage(...args);
    } finally {
      inWork.delete(id);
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
    const justSent = inWorkOf(message.author.id).filter(id => id !== message.id);
    const inHand = inWork.get(message.id);
    // `untrusted` marks a small-model answer: its links are neutralised, not just its secrets and names.
    const reply = async (content: string, files: AttachmentBuilder[] = [], untrusted = false, components: ActionRowBuilder<ButtonBuilder>[] = [], proposed?: string | null) => {
      const shown = untrusted ? cleanUntrusted(content) : clean(content);
      // The player accepts the words that they see. A stop in the meantime ended the offer.
      const isOffer = (text: string | undefined) => !!proposed && !inHand?.noOffer && offeredAction(text ?? '') === proposed;
      const rows = isOffer(shown) ? [...components, offerRow()] : components;
      const sent = await message.reply({
        content: shown,
        files,
        ...(rows.length > 0 ? { components: rows } : {}),
        allowedMentions: { parse: [], repliedUser: false },
      }).catch(() => {});
      if (sent && proposed && isOffer(sent.content)) {
        for (const [id, o] of offers) if (o.expiresAt <= Date.now()) offers.delete(id);
        if (offers.size >= 100) offers.delete(offers.keys().next().value!);
        const { name } = whoIs(member, message.author);
        offers.set(message.author.id, { messageId: sent.id, content: sent.content, action: proposed, name, expiresAt: Date.now() + OFFER_MS });
      }
    };
    // Past its bound, a refusal or limit reply stays silent.
    const refuse = async (content: string, kind: 'refusal' | 'limit' = 'refusal', components: ActionRowBuilder<ButtonBuilder>[] = []) => {
      const may = mayReplyRefusal(message.author.id, kind);
      if (may) await reply(content, [], false, components);
      return may;
    };
    const remember = (later = false) => rememberUntaken(message, inHand?.text ?? text, loadHistory, botName, later);
    // A limit dropped a plain message. In a channel for the bot alone, its author waits for an answer.
    const miss = async (later = false) => {
      remember(later);
      if (dedicatedChannel) await message.react(PROMOTE_EMOJI).catch(() => {});
    };
    // With no words left for a refusal, a stopwatch says "not yet". Only after the sort, which bounds it.
    const turnDown = async (content: string, kind: 'refusal' | 'limit' = 'refusal', components: ActionRowBuilder<ButtonBuilder>[] = [], later = true) => {
      remember(later);
      if (!await refuse(content, kind, components)) await message.react('\u23f1\ufe0f').catch(() => {});
    };

    if (!ctx.channel) {
      if (direct) await refuse('I cannot play in this channel yet. An operator finds the reason in my log.');
      return;
    }
    const member = (memberOverride !== undefined ? memberOverride : message.member) as RoleCheckMember;
    const isAllowed = allowed(member);
    const isOperator = canOperate(member);

    const stopReply = async (): Promise<void> => {
      await reply(stopper.byMessage(text, whoIs(member, message.author), stopTarget, justSent, message.reference?.messageId));
    };

    // C2: Fast-path unambiguous direct stop phrases before both budget.overCap() and classifyLimit.
    // A plain "stop" of the player whose request runs is clear without a mention too.
    const isRequester = ctx.current?.row.userId === message.author.id;
    if ((direct || isRequester) && (isAllowed || isOperator) && isUnambiguousStop(text)) {
      await stopReply();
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
      if (direct && mayReplyRefusal(message.author.id)) {
        await message.reply({ content: requestsNeedRole, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
      }
      return;
    }

    if (budget.overCap()) {
      if (direct && isPlainStop(text)) {
        await stopReply();
        return;
      }
      if (direct) await refuse(capReachedMessage());
      return;
    }

    if (!direct && !ambientClassifyLimit(guildCfg.name)) {
      await miss();
      return;
    }

    if (!classifyLimit(message.author.id)) {
      if (direct) {
        if (isPlainStop(text)) {
          await stopReply();
        } else {
          remember(true);
          await refuse('Too many requests right now; wait a moment before sending another.');
        }
      } else {
        await miss();
      }
      return;
    }

    const history = await loadHistory();
    if (ctx.stopping) return;
    const author = message.member?.displayName ?? message.author.username;
    let addr: Awaited<ReturnType<typeof classifyMessage>>;
    const sortInput = { botName, history, author, text, direct, dedicatedChannel };
    if (direct) {
      addr = await classifyMessage(sortInput, parts => small(parts, 256), log);
    } else {
      try {
        addr = await ambientClassifySemaphore.acquire(() =>
          classifyMessage(sortInput, parts => small(parts, 256), log),
        );
      } catch {
        await miss();
        return;
      }
    }
    if (ctx.stopping) return;

    log(`message from ${author} sorted: ${addr.toBot ? addr.kind : 'not for the bot'}${addr.failed ? ' (sort failed)' : ''}`);
    if (!addr.toBot) {
      if (addr.failed) await miss(addr.apiError);
      else remember();
      // Only an API error: a reply that could not be parsed is often a one-off on chat between people.
      if (addr.apiError && sortFailedNoticeLimit(guildCfg.name)) await reply(addr.needsOperator ? SORT_NEEDS_OPERATOR_NOTICE : SORT_FAILED_NOTICE);
      return;
    }
    // Only a message for the bot gets the one-time welcome: chat between people stays quiet.
    if (takeWelcome(message.author.id)) await reply(welcomeText(cfg.readAll), [], false, boardRow());

    if (addr.failed) {
      if (!isPlainStop(text)) {
        await turnDown(`Sorry, I cannot understand messages right now. ${addr.needsOperator ? 'The operator has to fix my AI access first.' : 'Try again in a minute.'}`);
        return;
      }
      addr.kind = 'stop';
    }
    if (addr.kind === 'stop') {
      await stopReply();
      return;
    }

    const uid = message.author.id;
    // The player can change the words while the model sorts them.
    const words = inHand?.text ?? text;
    if ((offers.get(uid)?.expiresAt ?? 0) <= Date.now()) offers.delete(uid);
    const offer = offers.get(uid);
    const target = message.reference?.messageId;
    // Without a reply, a message can only answer the line just before it.
    const line = target ? history.find(l => l.id === target) : history.at(-1);
    const matches = offer && line?.isBot &&
      line.id === offer.messageId && line.text === offer.content;
    if (matches && /^(?:no|nope|nah|decline)\b[\s,]*(?:thanks|thank you)?[\s.!]*$/i.test(words.trim())) {
      offers.delete(uid);
      return;
    }
    const isRequest = addr.kind === 'instruction';
    const again = (direct || isRequest) && /\b(?:try (?:it |that )?again|retry)\b/i.test(words) && resumeReply(words)?.detail === null
      && !(target && db.rowByMessage(guildCfg.name, target)) && turnedDown(uid);
    if (again) {
      promotable.delete(again.message.id);
      await onMessage(again.message, again.text, true, again.loadHistory, again.botName, member);
      // The mark on that message can be far above, so these words get it too.
      const row = db.rowByMessage(guildCfg.name, again.message.id);
      if (row) await message.react(takenMark(row.status !== 'waiting')).catch(() => {});
      return;
    }
    // Right after an offer, "go on" takes the offer.
    const approval = matches && resumeReply(words)?.detail === null ? 'accept' : offerReply(words);
    const further = (matches && approval) || !(direct || isRequest) ? null
      : furtherByWords(uid, words, isRequest, target, line?.isBot ? line.id : undefined);
    let asks: Omit<PlayerRequest, 'userId' | 'author' | 'messageId'> | { refuse: string; board?: true };
    if (further) {
      asks = 'refuse' in further ? further : { ...further, said: words, history };
    } else if (approval === 'accept' || (approval === 'clarify' && isRequest)) {
      // An acknowledgement in ambient conversation is not permission to play.
      if (!direct && !isRequest) { remember(); return; }
      asks = approval === 'accept' && offer && matches ? { text: offer.action, said: words }
        : { refuse: approval === 'accept' && queue.confirming(uid) ? 'Press **Confirm** under my question to send that request.'
          : 'Please tell me what you want me to do in the game, including any limits.' };
    } else if (isRequest) {
      asks = { text: words, history };
    } else {
      if (inHand) inHand.question = true;
      await handleQuestion(message, words, author, history, direct, addr.card, reply, refuse, content => direct ? turnDown(content) : miss());
      return;
    }

    // The player deleted the message or took it back while the model sorted it.
    if (inHand?.deleted) return;
    if (inHand?.takenBack) {
      await message.react('\u274c').catch(() => {});
      return;
    }
    if ('refuse' in asks) {
      await turnDown(asks.refuse, 'refusal', asks.board ? boardRow() : [], false);
      return;
    }

    // From here on, the row holds the words: an edit goes there, also while Discord takes the reaction.
    inWork.delete(message.id);
    const taken = submit({ userId: uid, author, messageId: message.id, ...asks });
    if (taken.kind === 'refused') {
      // Limit replies spend no further model call, so they are bounded like refusals (per user and per guild).
      await turnDown(taken.reason === 'cooldown' ? typedTooSoon(uid) : refusalText(taken.reason, uid), taken.reason === 'cap' || taken.reason === 'game' ? 'refusal' : 'limit');
    } else if (taken.kind === 'confirm') {
      await message.reply({ ...taken.prompt, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
    } else {
      await message.react(takenMark(taken.started)).catch(() => {});
    }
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
      const isRequester = row.userId !== null && row.userId === input.userId;
      if (!(isRequester ? await mayTalk(input.userId) : await mayOperate(input.userId))) return;
      stopper.removeWaiting(row, isRequester ? requesterOf(row) : { id: input.userId, name: 'an operator', operator: true });
    }
  }

  async function handleCardButton(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
    cardKind: InfoKind,
  ): Promise<void> {
    if (!allowed(member) && !canOperate(member)) {
      await privately(interaction, needsRole('see that'));
      return;
    }
    if (!buttonLimit(userId ?? 'anon')) {
      await privately(interaction, CARD_LIMIT_TEXT);
      return;
    }
    const info = infoCard(cardKind);
    if (!info) {
      await interaction.reply({
        content: UNSEEN_CARD_MSG[cardKind] ?? restingCardNote(link.tabStatus(), link.tabReason())
          ?? friendlyTabNote(link.tabStatus(), link.tabReason()) ?? "I'm still connecting to the game. Try again in a moment.",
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
    const pending = queue.stagedRequest(token);
    if (!pending) {
      await privately(interaction, 'That confirmation expired. Send the request again.');
      return;
    }
    if (userId !== pending.userId && !canOperate(member)) {
      await interaction.reply({ content: 'Only the requester or an operator can confirm or cancel that.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    queue.unstage(token);
    const clearConfirmButtons = async (content: string) => {
      const opts = { content, allowedMentions: { parse: [] as [] } };
      if (typeof interaction.update === 'function') {
        await interaction.update({ ...opts, components: [] }).catch(() =>
          interaction.reply({ ...opts, flags: MessageFlags.Ephemeral }).catch(() => {}));
      } else {
        await interaction.reply({ ...opts, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    };
    const taken = isConfirm ? submit(pending, true) : null;
    await clearConfirmButtons(taken?.kind === 'queued' ? cleanUntrusted(`Confirmed and queued: ${rowDisplayText(taken)}`) + pausedNote()
      : taken?.kind === 'refused' ? refusalText(taken.reason, pending.userId)
      : 'Request cancelled.');
  }

  async function replyHelp(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    member: RoleCheckMember,
  ): Promise<void> {
    const watchOnly = Boolean(guildCfg.allowedRoleId) && !allowed(member) && !canOperate(member);
    const raw = helpEmbed({ readAll: cfg.readAll, state: ctx.restingState(), watchOnly });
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
      content: rows.length ? 'More to look at:' : needsRole('see that'),
      components: rows.map(row => new ActionRowBuilder<ButtonBuilder>().addComponents(row)),
      flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] },
    }).catch(() => {});
  }

  type Press = ButtonInteraction | ModalSubmitInteraction;

  /**
   * Queues a request for the member who pressed a button, with the same limits as `/queue`. The request
   * comes after the role and rate checks, because each press reads the game again. A refusal gives `typed`
   * back: the form is gone, and with it the words of the player.
   */
  async function queueFromPress(interaction: Press, member: RoleCheckMember, userId: string | undefined, request: () => Further & { note?: string; once?: true } | { refuse: string }, typed = ''): Promise<void> {
    const giveBack = typed && `\nYour answer was: ${cleanUntrusted(typed)}`;
    const refuse = (content: string) => privately(interaction, content + giveBack);
    if (!allowed(member)) {
      await refuse(requestsNeedRole);
      return;
    }
    const uid = userId ?? 'anon';
    if (!queueCommandLimit(uid)) {
      await refuse('Too many requests right now; wait a moment before sending another.');
      return;
    }
    const wanted = request();
    if ('refuse' in wanted) {
      await refuse(wanted.refuse);
      return;
    }
    const { note, once, ...asks } = wanted;
    const already = db.listQueue(guildCfg.name).find(r => r.text === asks.text);
    if (already) {
      await refuse(`Already on it: ${already.userId === uid ? 'you' : visibleName(cleanUntrusted(already.user))} asked for the same.`);
      return;
    }
    const author = (member as { displayName?: string } | null)?.displayName ?? interaction.user?.username ?? 'user';
    // A resumed result or an accepted offer needs its button no more.
    const spent = (asks.resumeId || once) && (interaction.isButton() || interaction.isFromMessage()) ? interaction : null;
    await answerSubmitted(interaction, uid, author, submit({ userId: uid, author, ...asks }), { note, giveBack, ...(spent ? { spent: () => spent.update({ components: [] }) } : {}) });
  }

  /**
   * Tells the member who pressed a button or used `/queue`, and the channel, what became of the request.
   * `spent` takes the buttons of a message away, and that is then the answer to the member. `giveBack` ends a refusal.
   */
  async function answerSubmitted(interaction: Press | ChatInputCommandInteraction, userId: string, author: string, taken: Submitted, opts: { note?: string; giveBack?: string; spent?: () => Promise<unknown> } = {}): Promise<void> {
    if (taken.kind === 'refused') {
      await privately(interaction, refusalText(taken.reason, userId) + (opts.giveBack ?? ''));
      return;
    }
    if (taken.kind === 'confirm') {
      await privately(interaction, taken.prompt.content, taken.prompt.components);
      return;
    }
    const { id, started } = taken;
    const preview = capCodePoints(cleanUntrusted(rowDisplayText(taken)).replace(/\s+/g, ' '), 200);
    // The "Working on" message tells the channel about a request that started at once: nobody can vote on it.
    const notice = started ? null : ctx.channel?.send({ content: cleanUntrusted(`Queued (#${id}) by ${visibleName(clean(author))}: ${preview} · React 👍 to vote it up`) + pausedNote(), allowedMentions: { parse: [] } })
      .then(sent => {
        const messageId = (sent as { id?: string } | null | undefined)?.id;
        if (messageId) db.setMessageId(id, messageId);
      })
      .catch(() => {});
    await Promise.all([
      notice,
      opts.spent ? opts.spent().catch(() => {})
        : privately(interaction, cleanUntrusted(`${started ? 'I start now' : `Queued (#${id})`}: ${preview}${opts.note ? `\n${opts.note}` : ''}`) + pausedNote()),
    ]);
  }

  /** "Yes, do it" takes the offer above it, as a typed "yes" does: for the player who asked, once, in time. */
  function offerFromPress(interaction: ButtonInteraction, userId: string | undefined): { text: string; once: true } | { refuse: string } {
    const message = interaction.message;
    const [asker, offer] = [...offers].find(([, o]) => o.messageId === message?.id && o.expiresAt > Date.now()) ?? [];
    if (offer && asker === userId) return { text: offer.action, once: true };
    // The buttons outlive the memory of the bot, so the words come from the message.
    const action = cleanUntrusted(offeredAction(message?.content ?? '') ?? '');
    return { refuse: `${offer ? `Only ${offer.name} can take that offer.` : 'That offer has ended.'} ${action ? `You can still ask for it. Send me: “${action}”.` : 'Tell me in a message what to do.'}` };
  }

  type Further = Pick<PlayerRequest, 'text' | 'resumeId' | 'answer'>;

  /** The request of a result that a button or a message takes further. Anyone who may play may press the button. */
  function furtherRequest(id: number, answer?: string): Further | { refuse: string } {
    const target = Number.isSafeInteger(id) ? db.resumeTarget(guildCfg.name, id) : null;
    if (!target) return { refuse: 'That result is done, older than 24 hours or already picked up. Press **What next?** or send a new request.' };
    const asks = target.outcome === 'blocked';
    if (asks && !answer) return { refuse: 'I need your answer first. Press **Answer** under the result, or reply to it with your choice.' };
    const text = resumedText(target.request, answer?.replace(/\s+/g, ' ').trim());
    if (text.length > MAX_INSTRUCTION_CHARS) return { refuse: TOO_LONG_FOR_ANSWER_MSG };
    return requiresWalkMode(text) && !requestedWalk(text) ? { refuse: FULL_WALK_MSG } : { text, resumeId: id, answer: asks };
  }

  /**
   * What the words of a player take further: their own result after "continue", or the question that they answer.
   * Null: they do neither. `line` is the message of the bot just before theirs: a "yes" without a reply answers it.
   */
  function furtherByWords(uid: string, text: string, isRequest: boolean, target?: string, line?: string): Further | { refuse: string; board?: true } | null {
    const again = resumeReply(text);
    const approval = offerReply(text);
    const about = target ?? (approval && !again ? line : undefined);
    if (!again && !about) return null;
    const newest = db.newestResult(guildCfg.name, about ? { target: about } : { userId: uid });
    const outcome = newest && db.requestOutcome(newest.id);
    // A plain reply of the bot is no result that can go further.
    const last = outcome === 'reply' ? null : newest;
    const own = last?.userId === uid ? last : null;
    // "Continue" alone answers no question. "Yes, continue" does, and so do free words. "OK, but why?" asks one back.
    const answers = approval ? isRequest || !/\?\s*$/.test(text) : isRequest && !again;
    const answer = own && outcome === 'blocked' && answers ? text : undefined;
    if (!again && !answer) return null;
    if (own && db.resumeTarget(guildCfg.name, own.id)) return furtherRequest(own.id, again?.detail ?? answer);

    const cur = ctx.current?.row;
    if (!about && cur?.userId === uid) return { refuse: `I am still working on your request: ${requestWords(ctx, cur)}.` };
    const request = last && db.getInstruction(requestOf(last) ?? last.id);
    if (request && outcome === 'done') {
      return { refuse: `${about ? 'That' : 'Your last'} request is done: ${requestWords(ctx, request)}. Tell me what to do next, or pick an idea.`, board: true };
    }
    if (request && outcome === 'continuing') return { refuse: `I go on with that request by myself: ${requestWords(ctx, request)}.` };
    // "Go on" can also mean "tell me more": then the sort calls it a question.
    if (!isRequest && !(target && last)) return null;
    // Without its request, an answer would start work that knows none of the limits.
    return { refuse: own ? 'Somebody already took that further, or it is older than 24 hours. To ask again, send me the whole request with its limits in a new message.'
      : 'Which request? Press the button under the result, reply “continue” to your own result, or send the full request with its limits.' };
  }

  async function openAnswerForm(interaction: ButtonInteraction, member: RoleCheckMember): Promise<void> {
    const id = Number(interaction.customId.slice(ANSWER_BTN_PREFIX.length));
    const target = Number.isSafeInteger(id) ? db.resumeTarget(guildCfg.name, id) : null;
    // The answer goes behind the request, and both must fit into one request.
    const room = target ? Math.min(300, MAX_INSTRUCTION_CHARS - resumedText(target.request, ' ').length) : 0;
    const uid = interaction.user?.id ?? 'anon';
    // Before the form opens: nobody types an answer that the queue does not take.
    const refused = target && queue.refusal({ userId: uid, text: target.request, resumeId: id, answer: true });
    const why = !allowed(member) ? requestsNeedRole
      : !target ? 'Somebody already answered, or the question is older than 24 hours.'
      : room < 20 ? TOO_LONG_FOR_ANSWER_MSG
      : refused ? refusalText(refused, uid) : null;
    if (why) {
      await privately(interaction, why);
      return;
    }
    const question = cleanUntrusted(db.getInstruction(id)?.summary ?? '').trim();
    const form = new ModalBuilder().setCustomId(ANSWER_MODAL_PREFIX + id).setTitle('Answer the question');
    // On a phone the form covers the message, so the question stands in the form too.
    if (hasVisible(question)) form.addTextDisplayComponents(new TextDisplayBuilder().setContent(capDiscordText(question)));
    const input = new TextInputBuilder().setCustomId(ANSWER_INPUT_ID).setStyle(TextInputStyle.Paragraph).setMaxLength(room).setRequired(true)
      .setPlaceholder(capDiscordText(capCodePoints(askedSentence(question), 90), 100) || 'For example: use the west gate');
    form.addLabelComponents(new LabelBuilder().setLabel('What should I do?').setDescription('I keep your original request and its limits.').setTextInputComponent(input));
    await interaction.showModal(form).catch(err => log(`answer form not shown: ${errText(err)}`));
  }

  async function onModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (ctx.stopping || !interaction.customId.startsWith(ANSWER_MODAL_PREFIX)) return;
    const typed = interaction.fields.getTextInputValue(ANSWER_INPUT_ID).replace(/\s+/g, ' ').trim();
    const answer = hasVisible(typed) ? typed : '';
    await queueFromPress(interaction, interaction.member as RoleCheckMember, interaction.user?.id, () => answer
      ? furtherRequest(Number(interaction.customId.slice(ANSWER_MODAL_PREFIX.length)), answer)
      : { refuse: 'Your answer was empty.' }, answer);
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
    const why = !allowed(member) ? requestsNeedRole : buttonLimit(userId ?? 'anon') ? null : CARD_LIMIT_TEXT;
    if (why) {
      await privately(interaction, why);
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

    if (interaction.customId === OFFER_BTN_ID) {
      await queueFromPress(interaction, member, userId, () => offerFromPress(interaction, userId));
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
        await privately(interaction, needsRole('stop that'));
        return;
      }
      const rowId = Number(interaction.customId.slice(STOP_BTN_PREFIX.length));
      const ended = stopper.endRequest(rowId, whoIs(member, interaction.user));
      const content = !ended ? 'That request already ended.' : 'stopping' in ended ? `Stopping ${ended.stopping}` : ended.said;
      await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
      return;
    }

    if (interaction.customId.startsWith(CANCEL_BTN_PREFIX)) {
      if (!allowed(member) && !canOperate(member)) {
        await privately(interaction, needsRole('cancel requests'));
        return;
      }
      const id = Number(interaction.customId.slice(CANCEL_BTN_PREFIX.length));
      const row = Number.isInteger(id) && id > 0 ? db.getInstruction(id) : null;
      if (stopper.removeWaiting(row, whoIs(member, interaction.user))) {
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
      const timer = db.listTimers(guildCfg.name).find(t => t.id === id);
      if (timer && db.deleteTimerForGuild(guildCfg.name, id)) {
        log(`timer ${id} removed by an operator`);
        void ctx.card?.update();
        await privately(interaction, `I removed the timer: ${requestWords(ctx, { wake: 'timer', text: timer.note })}.`);
      } else {
        await interaction.reply({ content: 'That timer is already over.', flags: MessageFlags.Ephemeral }).catch(() => {});
      }
      return;
    }

    if (interaction.customId.startsWith(CONFIRM_INST_PREFIX) || interaction.customId.startsWith(CANCEL_INST_PREFIX)) {
      await handleConfirmButton(interaction, member, userId);
      return;
    }
    // A message from another version of the bot. Without an answer, Discord says that the application did not respond.
    await privately(interaction, 'This button no longer works. Press **Status** on the pinned card, or tell me in a message what you want.');
  }

  async function handleQueueCommand(
    interaction: ChatInputCommandInteraction,
    member: RoleCheckMember,
    userId: string | undefined,
    author: string,
  ): Promise<void> {
    if (!allowed(member)) {
      await privately(interaction, requestsNeedRole);
      return;
    }
    // After an update, Discord can offer the old name of this option for a while.
    const raw = interaction.options?.getString?.('request') ?? interaction.options?.getString?.('instruction') ?? null;
    if (raw === null || raw.trim() === '') {
      const waiting = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting');
      // A fired timer waits as a queue row whose text is the AI's timer note, so each row has its
      // links neutralised, as in statusText. The cut can leave "<https://..." without its '>', so
      // the links are wrapped again after it. The list is cut at 1800 code points and then at
      // Discord's limit in UTF-16 units (an astral character counts two), with room for that '>'.
      const now = ctx.current?.row;
      const paused = db.isPaused(guildCfg.name) ? `${PAUSED_NOTE}\n` : '';
      const text = waiting.length > 0
        ? paused + neutralizeLinks(capDiscordText(capCodePoints(queueLines(waiting).join('\n'), 1800), DISCORD_MAX - 2 - paused.length))
        : now ? `Nothing is waiting. I am working on: ${requestWords(ctx, now)}${byPlayer(now)}`
        : 'Queue is empty.';
      await privately(interaction, text);
      return;
    }
    const uid = userId ?? 'anon';
    // Discord keeps no copy of a command.
    const giveBack = `\nYour request was: ${cleanUntrusted(raw.trim())}`;
    if (!queueCommandLimit(uid)) {
      await privately(interaction, 'Too many requests right now; wait a moment before sending another.' + giveBack);
      return;
    }
    const further = furtherByWords(uid, raw, true)
      ?? (offerReply(raw) === 'accept' ? { refuse: 'Reply to the original message in the channel or enter the full request.' } : { text: raw });
    if ('refuse' in further) {
      await privately(interaction, clean(further.refuse), 'board' in further ? boardRow() : []);
      return;
    }
    await answerSubmitted(interaction, uid, author, submit({ userId: uid, author, ...further }), { giveBack });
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
          await privately(interaction, needsRole('stop me'));
          return;
        }
        const content = clean(stopper.stopAll(whoIs(member, interaction.user), ctx.current?.row.id ?? null, inWorkOf(userId)));
        await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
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
          await privately(interaction, needsRole('cancel requests'));
          return;
        }
        const id = interaction.options?.getInteger?.('id') ?? null;
        const who = whoIs(member, interaction.user);
        const content = id === null ? stopper.cancelNewest(who, inWorkOf(userId)) ?? stopper.noneWaits()
          : stopper.removeWaiting(id > 0 ? db.getInstruction(id) : null, who) ?? 'I found no waiting request to cancel.';
        await interaction.reply({ content: clean(content), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } }).catch(() => {});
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
      queue.clear();
      endOffers();
    },
  };
}
