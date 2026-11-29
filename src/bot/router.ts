// Per-guild Discord message, reaction, and button interaction router, plus info-card data lookup,
// role caching, small-model classification/answering, and operator pause/cancel controls.
import type Anthropic from '@anthropic-ai/sdk';
import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits,
  type ButtonInteraction, type GuildMember, type Message, type TextChannel,
} from 'discord.js';
import { searchKnowledge, type KnowledgeChunk, type KnowledgePack } from '../agent/store';
import { isThumbsUp, QueueVotes, type ReactionInput } from '../discord/queue-votes';
import { STATUS_ID, type StatusCard } from '../discord/status-card';
import type { GuildLink } from '../gamelink/link';
import type { Budget } from '../orchestrator/budget';
import type { InstructionRow, OrchestratorDb } from '../orchestrator/db';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { classifyMessageWithSystem, isPlainStop, isUnambiguousStop, type ChannelLine } from './addressee';
import { questionParts } from './answer';
import type { BotConfig, GuildConfig } from './config';
import type { RunningInstruction } from './executor';
import {
  ADMIT_TEXT, createAdmission, createRateLimit, createSemaphore, hasVisible, type CardRequest,
} from './helpers';
import {
  bankData, bankText, equipmentData, geData, geText, inventoryData, nearbyData, pickInfoCard, prayerData, shopData, skillsData, statusCardData, tradeData,
  type BankSeen, type GeSeen, type InfoKind, type InfoState, type ShopSeen, type TradeSeen,
} from './info-cards';

const SMALL_TIMEOUT_MS = 30_000;
const QUESTION_COOLDOWN_MS = 5_000;
const BUTTON_COOLDOWN_MS = 5_000;
const ROLE_CACHE_TTL_MS = 30_000;

export const SKILLS_BTN_ID = 'skills';
export const INVENTORY_BTN_ID = 'inventory';
export const EQUIPMENT_BTN_ID = 'equipment';
export const PAUSE_BTN_ID = 'pause_toggle';
export const CANCEL_BTN_PREFIX = 'cancel_wait:';

export const isCancelEmoji = (emoji: string | null | undefined): boolean =>
  typeof emoji === 'string' && /^\u{274c}|\u{2716}\u{fe0f}?$/u.test(emoji);

const isPauseCommand = (text: string): 'pause' | 'resume' | null => {
  const m = /^\s*(pause|resume)(?:\s+(?:bot|queue|wakes))?[!.]*\s*$/i.exec(text);
  return m ? (m[1]!.toLowerCase() as 'pause' | 'resume') : null;
};

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Short-TTL positive/negative role check cache to avoid fetching guild members on every reaction.
 */
export function createRoleCheckCache(
  fetchAndCheck: (userId: string) => Promise<{ cacheable: boolean; allowed: boolean }>,
  ttlMs = ROLE_CACHE_TTL_MS,
  now: () => number = Date.now,
  maxEntries = 1_024,
) {
  const cache = new Map<string, { allowed: boolean; at: number }>();
  return async (userId: string): Promise<boolean> => {
    const ts = now();
    const hit = cache.get(userId);
    if (hit && ts - hit.at < ttlMs) return hit.allowed;
    if (cache.size >= 256) {
      for (const [k, v] of cache) {
        if (ts - v.at >= ttlMs) cache.delete(k);
      }
    }
    const res = await fetchAndCheck(userId);
    if (res.cacheable) {
      cache.delete(userId);
      cache.set(userId, { allowed: res.allowed, at: ts });
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
    }
    return res.allowed;
  };
}

export interface GuildRouterOptions {
  cfg: BotConfig;
  guildCfg: GuildConfig;
  db: OrchestratorDb;
  budget: Budget;
  link: GuildLink;
  anthropic: Anthropic;
  knowledge: KnowledgeChunk[] | KnowledgePack;
  cardSemaphore: ReturnType<typeof createSemaphore>;
  freshState: () => BotWorldState | null;
  gameState: () => string;
  rememberSeen: (s: InfoState) => void;
  clean: (text: string) => string;
  log: (line: string) => void;
  getChannel: () => TextChannel | null;
  getCard: () => StatusCard | null;
  getCurrent: () => RunningInstruction | null;
  getGoal: () => string | null;
  getThreadLinks: () => { logId?: string | null; galleryId?: string | null };
  isStopping: () => boolean;
  runNext: () => void;
}

export type RoleCheckMember = GuildMember | { roles: string[] | { cache: { has(id: string): boolean } }; permissions?: { has(bit: bigint): boolean } } | null;

export function createGuildRouter(opts: GuildRouterOptions) {
  const { cfg, guildCfg, db, budget, link, clean, log } = opts;
  const admit = createAdmission({ max: cfg.queueMax, userCooldownMs: cfg.userCooldownMs });
  const classifyLimit = createRateLimit(10, 60_000);
  const questionLimit = createRateLimit(1, QUESTION_COOLDOWN_MS);
  const buttonLimit = createRateLimit(2, BUTTON_COOLDOWN_MS);
  const cancelReactLimit = createRateLimit(5, 10_000);
  const guildQuestionSemaphore = createSemaphore(2);

  function allowed(member: RoleCheckMember): boolean {
    if (!guildCfg.allowedRoleId) return true;
    if (!member) return false;
    return Array.isArray(member.roles) ? member.roles.includes(guildCfg.allowedRoleId) : member.roles.cache.has(guildCfg.allowedRoleId);
  }

  function canOperate(member: RoleCheckMember): boolean {
    if (!allowed(member)) return false;
    if (guildCfg.allowedRoleId) return true;
    const perms = member && 'permissions' in member ? member.permissions : undefined;
    if (perms && typeof perms.has === 'function') {
      return perms.has(PermissionFlagsBits.ManageGuild) || perms.has(PermissionFlagsBits.Administrator);
    }
    return true;
  }

  const mayTalk = createRoleCheckCache(async userId => {
    if (!guildCfg.allowedRoleId) return { cacheable: true, allowed: true };
    const ch = opts.getChannel();
    if (!ch?.guild) return { cacheable: false, allowed: false };
    const member = await ch.guild.members.fetch({ user: userId, force: true, cache: false }).catch(() => null);
    return { cacheable: true, allowed: allowed(member ?? null) };
  });

  async function small(prompt: string | { system: string; user: string }, maxTokens = 512): Promise<string> {
    if (budget.overCap()) throw new Error('monthly spend cap reached');
    const isParts = typeof prompt !== 'string';
    const r = await opts.anthropic.messages.create({
      model: cfg.smallModel,
      max_tokens: maxTokens,
      output_config: { effort: 'low' },
      ...(isParts ? { system: prompt.system } : {}),
      messages: [{ role: 'user', content: isParts ? prompt.user : prompt }],
    }, { signal: AbortSignal.timeout(SMALL_TIMEOUT_MS) });
    budget.add(r.model ?? cfg.smallModel, r.usage, { instructionId: null });
    if (r.stop_reason === 'refusal') return '';
    return r.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n').trim();
  }

  type SeenKey = 'bank' | 'ge' | 'shop' | 'trade';

  function infoCard(kind: InfoKind): { req: CardRequest; facts: string } | null {
    try { return infoCardOf(kind); } catch (err) { log(`${kind} card data failed: ${errText(err)}`); return null; }
  }

  function infoCardOf(kind: InfoKind): { req: CardRequest; facts: string } | null {
    const now = Date.now();
    const cur = opts.freshState() as unknown as InfoState | null;
    if (cur) opts.rememberSeen(cur);
    const saved = <T,>(key: SeenKey) => db.getSeen<T>(guildCfg.name, key);
    let req: CardRequest | null = null;
    let facts = '';
    if (kind === 'bank') {
      const seen = saved<BankSeen>('bank');
      if (seen) { req = { kind, data: bankData(seen.value, now - seen.time) }; facts = bankText(seen.value, now - seen.time); }
    } else if (kind === 'ge') {
      const seen = saved<GeSeen>('ge');
      if (seen) { req = { kind, data: geData(seen.value, now - seen.time) }; facts = geText(seen.value, now - seen.time); }
    } else if (kind === 'shop') {
      const seen = saved<ShopSeen>('shop');
      if (seen) req = { kind, data: shopData(seen.value, now - seen.time) };
    } else if (kind === 'trade') {
      const seen = saved<TradeSeen>('trade');
      if (seen) {
        const d = tradeData(seen.value, now - seen.time);
        const partner = clean(d.partner).slice(0, 40);
        req = { kind, data: { ...d, partner: hasVisible(partner) ? partner : 'player' } };
      }
    } else {
      if (!cur) return null;
      if (kind === 'equipment') req = { kind, data: equipmentData(cur) };
      else if (kind === 'inventory') req = { kind, data: inventoryData(cur) };
      else if (kind === 'skills') req = { kind, data: skillsData(cur) };
      else if (kind === 'nearby') {
        const d = nearbyData(cur);
        req = {
          kind,
          data: {
            ...d,
            players: d.players.map(p => {
              const name = clean(p.name).slice(0, 40);
              return { ...p, name: hasVisible(name) ? name : 'player' };
            }),
          },
        };
      } else {
        const p = prayerData(cur);
        if (p) req = { kind, data: p };
      }
    }
    if (!req) return null;
    return { req, facts: facts || `${kind}: ${JSON.stringify(req.data)}` };
  }

  function statusText(): string {
    const waiting = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting');
    const timers = db.listTimers(guildCfg.name);
    const b = budget.status();
    const paused = db.isPaused(guildCfg.name);
    const current = opts.getCurrent();
    const goal = opts.getGoal();
    const capLine = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const nowText = capLine(clean(current ? current.row.text : 'nothing'), 180);
    const goalText = goal ? ` (goal: ${capLine(clean(goal), 120)})` : '';
    const pausedText = paused ? ' [PAUSED]' : '';
    const queueText = waiting.length
      ? capLine(waiting.map((w, i) => `${i + 1}. ${clean(w.text).replace(/\s+/g, ' ')}`).join(' | '), 350)
      : 'empty';
    const timerText = timers.length
      ? capLine(timers.map(t => `${new Date(t.due).toISOString().slice(11, 16)} UTC ${clean(t.note).replace(/\s+/g, ' ')}`).join(' | '), 250)
      : 'none';
    const safeGameState = clean(opts.gameState()).replace(/```/g, '`\u200b``').slice(0, 900);
    const threads = opts.getThreadLinks();
    const threadParts = [threads.logId ? `<#${threads.logId}>` : null, threads.galleryId ? `<#${threads.galleryId}>` : null].filter(Boolean);
    return [
      `**Now:** ${nowText}${goalText}${pausedText}`,
      `**Queue:** ${queueText}`,
      `**Timers:** ${timerText}`,
      ...(threadParts.length > 0 ? [`**Threads:** ${threadParts.join(' · ')}`] : []),
      `**Spend:** $${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} this period, $${b.todaySpentUsd.toFixed(2)} of $${b.dailyAllowanceUsd.toFixed(2)} today${cfg.guilds.length > 1 ? `, all servers $${b.globalSpentUsd.toFixed(2)} of $${b.globalCapUsd.toFixed(2)}` : ''}${b.reason ? ` (${b.reason})` : b.routineOnly ? ' (budget low: small model only)' : ''}`,
      '```', safeGameState, '```',
    ].join('\n');
  }

  async function answerQuestion(author: string, text: string, history: ChannelLine[], extra = ''): Promise<string> {
    if (budget.overCap()) return 'My monthly spend cap is reached, so I cannot answer right now.';
    let knowledge = '';
    try { knowledge = searchKnowledge(opts.knowledge, text.slice(0, 1_000)); } catch (err) { log(`knowledge search failed: ${errText(err)}`); }
    const parts = questionParts({ status: statusText(), extra, knowledge, history, author, text });
    try {
      return (await small(parts, 4_000)) || 'Sorry, I could not answer that.';
    } catch (err) {
      log(`answer failed: ${errText(err)}`);
      return 'Sorry, I could not answer that right now.';
    }
  }

  const votes = new QueueVotes({
    requestFor: messageId => db.waitingByMessage(guildCfg.name, messageId),
    mayTalk,
    waitingOrder: () => db.waitingOrder(guildCfg.name),
    setOrder: ids => { db.setWaitingOrder(guildCfg.name, ids); void opts.getCard()?.update(); },
    isMovable: id => db.getInstruction(id)?.wake === 'instruction',
    requesterId: id => db.getInstruction(id)?.userId ?? undefined,
    log,
  });

  function tryCancelRow(row: InstructionRow | null, userId: string | undefined, roleAuthorized: boolean): boolean {
    if (!row || row.guild !== guildCfg.name || row.status !== 'waiting' || row.wake !== 'instruction') return false;
    const isRequester = Boolean(userId && row.userId !== null && row.userId === userId);
    const allowedByRole = guildCfg.allowedRoleId !== null && roleAuthorized;
    if (!isRequester && !allowedByRole) return false;
    return db.cancelWaiting(row.id);
  }

  function stopCurrentWork(): { stopped: boolean; replyText: string } {
    const cur = opts.getCurrent();
    if (!cur?.agent) return { stopped: false, replyText: 'I am not doing anything right now.' };
    cur.abort.abort('user');
    return { stopped: true, replyText: 'Okay, I am stopping what I was doing.' };
  }

  async function onMessage(message: Message, text: string, direct: boolean, loadHistory: () => Promise<ChannelLine[]>, botName: string): Promise<void> {
    if (opts.isStopping()) return;
    const reply = (content: string, files: AttachmentBuilder[] = []) =>
      message.reply({ content: clean(content), files, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});

    if (!opts.getChannel()) {
      if (direct) await reply('I am not ready in this channel. The server log has the reason.');
      return;
    }
    const member = message.member as RoleCheckMember;
    if (!allowed(member)) {
      if (direct) await reply('You do not have the role that can talk to me.');
      return;
    }

    // C2: Fast-path unambiguous direct stop phrases before both budget.overCap() and classifyLimit.
    if (direct && isUnambiguousStop(text)) {
      await reply(stopCurrentWork().replyText);
      return;
    }

    // E4: Operator pause / resume direct command.
    if (direct) {
      const pCmd = isPauseCommand(text);
      if (pCmd && canOperate(member)) {
        const nextPaused = pCmd === 'pause';
        db.setPaused(guildCfg.name, nextPaused);
        if (!nextPaused) opts.runNext();
        void opts.getCard()?.update();
        await reply(nextPaused ? 'Bot paused. No new instructions or wakes will start until resumed.' : 'Bot resumed.');
        return;
      }
    }

    if (budget.overCap()) {
      if (direct && isPlainStop(text)) {
        await reply(stopCurrentWork().replyText);
        return;
      }
      if (direct) await reply('My monthly spend cap is reached, so I cannot take new requests until it resets.');
      return;
    }

    if (!classifyLimit(message.author.id)) {
      if (direct) {
        if (isPlainStop(text)) {
          await reply(stopCurrentWork().replyText);
        } else {
          await reply('Too many requests right now; wait a moment before sending another.');
        }
      }
      return;
    }

    const history = await loadHistory();
    if (opts.isStopping()) return;
    const author = message.member?.displayName ?? message.author.username;
    const addr = await classifyMessageWithSystem({ botName, history, author, text, direct }, parts => small(parts, 256), log);
    if (opts.isStopping()) return;

    log(`message from ${author} sorted: ${addr.toBot ? addr.kind : 'not for the bot'}${addr.failed ? ' (sort failed)' : ''}`);
    if (!addr.toBot) return;

    if (addr.failed) {
      if (!isPlainStop(text)) {
        await reply('Sorry, I cannot understand messages right now. Try again in a minute.');
        return;
      }
      addr.kind = 'stop';
    }
    if (addr.kind === 'stop') {
      await reply(stopCurrentWork().replyText);
      return;
    }

    if (addr.kind === 'question') {
      if (!questionLimit(message.author.id)) {
        if (direct) await reply('Wait a few seconds before asking another question.');
        return;
      }
      if (budget.overCap()) {
        if (direct) await reply('My monthly spend cap is reached, so I cannot answer right now.');
        return;
      }
      if ('sendTyping' in message.channel) await message.channel.sendTyping().catch(() => {});
      const kind = cfg.cards ? (addr.card !== undefined ? addr.card : pickInfoCard(text)) : null;
      const info = kind ? infoCard(kind) : null;
      const [answer, png] = await guildQuestionSemaphore.acquire(() =>
        Promise.all([
          answerQuestion(author, text, history, info?.facts.slice(0, 6_000) ?? ''),
          info && !budget.overCap()
            ? opts.cardSemaphore.acquire(() => link.drawCard(info.req.kind, info.req.data as never)).catch(err => {
                log(`${info.req.kind} card not drawn: ${errText(err)}`);
                return null;
              })
            : Promise.resolve(null),
        ]),
      );
      if (opts.isStopping()) return;
      await reply(answer, png ? [new AttachmentBuilder(asBuffer(png), { name: `${info!.req.kind}.png` })] : []);
      return;
    }

    // C13: Re-check budget cap after small-model classification before enqueuing.
    if (budget.overCap()) {
      await reply('My monthly spend cap is reached, so I cannot take new requests until it resets.');
      return;
    }

    const ok = admit(message.author.id, text, db.countWaiting(guildCfg.name), db.countWaitingByUser(guildCfg.name, message.author.id));
    if (!ok.ok) {
      await reply(ADMIT_TEXT[ok.reason]);
      return;
    }
    const id = db.enqueueInstruction(guildCfg.name, author, ok.text, 'instruction', { userId: message.author.id });
    db.setMessageId(id, message.id);
    await message.react(opts.getCurrent() ? '⏳' : '✅').catch(() => {});
    void opts.getCard()?.update();
    opts.runNext();
  }

  async function onReaction(input: ReactionInput): Promise<void> {
    if (opts.isStopping()) return;
    if (isThumbsUp(input.emoji)) {
      if (await votes.onReaction(input)) log('a queue vote moved a request up one place');
      return;
    }
    if (!input.userIsBot && isCancelEmoji(input.emoji)) {
      if (!cancelReactLimit(input.userId)) return;
      const id = db.waitingByMessage(guildCfg.name, input.messageId);
      if (id === null) return;
      const row = db.getInstruction(id);
      if (!row || row.status !== 'waiting' || row.wake !== 'instruction') return;
      const roleOk = await mayTalk(input.userId);
      if (guildCfg.allowedRoleId !== null && !roleOk) return;
      if (tryCancelRow(row, input.userId, roleOk)) {
        log(`instruction ${row.id} cancelled via reaction`);
        void opts.getCard()?.update();
      }
    }
  }

  async function onButton(interaction: ButtonInteraction): Promise<void> {
    const member = interaction.member as RoleCheckMember;
    const userId = interaction.user?.id;

    if (interaction.customId === STATUS_ID) {
      if (!allowed(member)) {
        await interaction.reply({ content: 'You do not have the role that can see the status.', ephemeral: true }).catch(() => {});
        return;
      }
      const canDefer = typeof interaction.deferReply === 'function' && typeof interaction.editReply === 'function';
      const s = opts.freshState() as unknown as InfoState | null;
      const goal = opts.getGoal() ?? opts.getCurrent()?.row.text ?? 'Waiting for an instruction.';
      const statusData = cfg.cards && s && buttonLimit(userId ?? 'anon') ? statusCardData(s, goal) : null;
      if (statusData && canDefer) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
      }
      const png = statusData
        ? await opts.cardSemaphore.acquire(() => link.drawCard('status', statusData)).catch(err => {
            log(`status card not drawn: ${errText(err)}`);
            return null;
          })
        : null;
      const files = png ? [new AttachmentBuilder(asBuffer(png), { name: 'status.png' })] : [];
      const rowButtons: ButtonBuilder[] = [];
      if (canOperate(member)) {
        const paused = db.isPaused(guildCfg.name);
        rowButtons.push(
          new ButtonBuilder()
            .setCustomId(PAUSE_BTN_ID)
            .setLabel(paused ? 'Resume' : 'Pause')
            .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary),
        );
      }
      const waiting = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting' && r.wake === 'instruction');
      for (const w of waiting) {
        if (rowButtons.length >= 5) break;
        if (guildCfg.allowedRoleId === null && w.userId !== userId) continue;
        const label = `Cancel: ${clean(w.text).replace(/\s+/g, ' ').slice(0, 60)}`;
        rowButtons.push(
          new ButtonBuilder()
            .setCustomId(`${CANCEL_BTN_PREFIX}${w.id}`)
            .setLabel(label)
            .setStyle(ButtonStyle.Danger),
        );
      }
      const components = rowButtons.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(rowButtons)] : [];
      const payload = {
        content: clean(statusText()),
        ...(files.length > 0 ? { files } : {}),
        ...(components.length > 0 ? { components } : {}),
        allowedMentions: { parse: [] as [] },
      };
      if (statusData && canDefer) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply({ ...payload, ephemeral: true }).catch(() => {});
      }
      return;
    }

    if (interaction.customId === SKILLS_BTN_ID || interaction.customId === INVENTORY_BTN_ID || interaction.customId === EQUIPMENT_BTN_ID) {
      if (!allowed(member)) {
        await interaction.reply({ content: 'You do not have the role that can see that.', ephemeral: true }).catch(() => {});
        return;
      }
      if (!buttonLimit(userId ?? 'anon')) {
        await interaction.reply({ content: 'Wait a few seconds before requesting another card.', ephemeral: true }).catch(() => {});
        return;
      }
      if (!cfg.cards) {
        await interaction.reply({ content: 'Cards are turned off.', ephemeral: true }).catch(() => {});
        return;
      }
      const info = infoCard(interaction.customId);
      if (!info) {
        await interaction.reply({ content: 'No fresh game state for that card yet.', ephemeral: true }).catch(() => {});
        return;
      }
      const canDefer = typeof interaction.deferReply === 'function' && typeof interaction.editReply === 'function';
      if (canDefer) await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const png = await opts.cardSemaphore.acquire(() => link.drawCard(info.req.kind, info.req.data as never)).catch(err => {
        log(`${info.req.kind} card not drawn: ${errText(err)}`);
        return null;
      });
      const payload = png
        ? { files: [new AttachmentBuilder(asBuffer(png), { name: `${info.req.kind}.png` })], allowedMentions: { parse: [] as [] } }
        : { content: 'Could not render that card right now.', allowedMentions: { parse: [] as [] } };
      if (canDefer) await interaction.editReply(payload).catch(() => {});
      else await interaction.reply({ ...payload, ephemeral: true }).catch(() => {});
      return;
    }

    if (interaction.customId === PAUSE_BTN_ID) {
      if (!canOperate(member)) {
        await interaction.reply({ content: 'You do not have permission to pause or resume the bot.', ephemeral: true }).catch(() => {});
        return;
      }
      const nextPaused = !db.isPaused(guildCfg.name);
      db.setPaused(guildCfg.name, nextPaused);
      if (!nextPaused) opts.runNext();
      void opts.getCard()?.update();
      await interaction.reply({
        content: nextPaused ? 'Bot paused. No new instructions or wakes will start until resumed.' : 'Bot resumed.',
        ephemeral: true,
      }).catch(() => {});
      return;
    }

    if (interaction.customId.startsWith(CANCEL_BTN_PREFIX)) {
      if (!allowed(member)) {
        await interaction.reply({ content: 'You do not have the role that can cancel requests.', ephemeral: true }).catch(() => {});
        return;
      }
      const id = Number(interaction.customId.slice(CANCEL_BTN_PREFIX.length));
      const row = Number.isInteger(id) && id > 0 ? db.getInstruction(id) : null;
      if (tryCancelRow(row, userId, true)) {
        log(`instruction ${id} cancelled via button`);
        void opts.getCard()?.update();
        await interaction.reply({ content: 'Removed from the queue.', ephemeral: true }).catch(() => {});
      } else {
        await interaction.reply({ content: 'That request is no longer waiting or cannot be cancelled by you.', ephemeral: true }).catch(() => {});
      }
    }
  }

  return {
    allowed,
    infoCard,
    statusText,
    onMessage,
    onReaction,
    onButton,
    setPaused(paused: boolean): void {
      db.setPaused(guildCfg.name, paused);
      if (!paused) opts.runNext();
      void opts.getCard()?.update();
    },
    isPaused: (): boolean => db.isPaused(guildCfg.name),
  };
}
