// One guild of the bot: its job runner, store, queue, wakes and Discord output. The game parts
// (game tab, supervisor, proxy, frame store, card tab) are behind a GuildLink (src/gamelink/link.ts),
// in this process or in the gamelink process. main.ts makes one per guild and shares the game
// link, the Anthropic client, the database and the job cgroup between them.
import type Anthropic from '@anthropic-ai/sdk';
import { ChannelType, type Client } from 'discord.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { KnowledgeChunk, KnowledgePack } from '../agent/knowledge';
import { fileSeedRecord, seedStore } from '../agent/seed';
import { createStore } from '../agent/store';
import { sharedWorldData } from '../agent/world-data';
import type { JobCgroup, JobLimits } from '../box/cgroup';
import { createJobRunner, createLockoutCoordinator, type LockoutCoordinator } from '../box/job-runner';
import { isCardFrame, type SkillSample, type XpChartCard } from '../cards/schema';
import { cardChannel, logThreadHost, postChannel } from '../discord/adapters';
import { AdventureLog, logLine } from '../discord/adventure-log';
import { Gallery, isGalleryEvent } from '../discord/gallery';
import type { GameArt } from '../discord/game-art';
import { missingPermissions } from '../discord/permissions';
import { MainPosts, xpGains, type CardSubject } from '../discord/posts';
import { currentSkill, STATUS_ID, StatusCard, XP_RATE_WINDOW_MS, type CardButton } from '../discord/status-card';
import { realTimers } from '../discord/types';
import { eventText, isRealSkill, type GameEvent } from '../events/diff';
import type { SlayerTask } from '../events/slayer';
import { WAIT_IDLE_CAP_MS, type GameLink } from '../gamelink/link';
import { createBudget, periodBounds } from '../orchestrator/budget';
import type { OrchestratorDb } from '../orchestrator/db';
import type { CompactState as WakeState, WakeCoordinator } from '../orchestrator/wakes';
import { createSemaphore, retryBackoff, type createKeyedLock } from '../shared/concurrency';
import type { GuildConfig } from '../shared/game-config';
import { formatPlace, nearestBank, regionName } from '../shared/regions';
import { goalBaseline, goalProgress, readGoalSpec, type GoalBank, type GoalCounters, type GoalSpec } from '../shared/goal';
import { bounded, errText } from '../shared/runtime';
import { redactSecrets, sanitizeDiscordText } from '../shared/sanitize';
import { worldKnowledge } from '../shared/world-knowledge';
import { formatWorldState } from '../../vendor/rs-sdk/sdk/formatter';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { BotConfig } from './config';
import { createDeedsWatcher } from './deeds';
import { createGuildExecutor } from './executor';
import type { GuildContext } from './guild-context';
import { createIdleLogout, isResting } from './idle-logout';
import { npcOpponent, type BankSeen } from './info-cards';
import { createGuildPoller } from './poller';
import { BOARD_BTN_ID } from './next-moves';
import { cancelWaiting, endNextSteps, requestOf } from './next-steps';
import { createQuestBook } from './quests';
import { dayStory, featOf, playerOf } from './story';
import { cardFor, cardLastEvent, cardView, createItemIdBook, tabLine } from './receipt';
import {
  BANK_BTN_ID, createGuildRouter, HELP_BTN_ID, INVENTORY_BTN_ID, MORE_BTN_ID, QUESTS_BTN_ID, SKILLS_BTN_ID, STORY_BTN_ID,
} from './router';
import { callPlayer, keptWorkMessages, requestHead, rowDisplayText } from './work-message';

export interface Shared {
  art?: GameArt;
  cfg: BotConfig;
  root: string;
  link: GameLink;
  anthropic: Anthropic;
  db: OrchestratorDb;
  cgroup: JobCgroup | null;
  knowledge: KnowledgeChunk[] | KnowledgePack;
  apiReference: string;
  secrets: string[];
  accounts?: string[];
  log(line: string): void;
  wakes: WakeCoordinator;
  withLock: ReturnType<typeof createKeyedLock>;
  lockoutFor?: (g: GuildConfig) => LockoutCoordinator;
  lockout?: LockoutCoordinator;
  cardSemaphore?: ReturnType<typeof createSemaphore>;
  getHealthSummary?: (guildName: string) => string | null;
  stopWaitMs?: number;
}

const STATE_FRESH_MS = 30_000;
const SHUTDOWN_WAIT_IDLE_CAP_MS = 3_000;
const SHUTDOWN_DRAIN_CAP_MS = 2_500;
const ATTACH_RETRY_MS = [4_000, 8_000, 16_000, 32_000];

// Discord API errors that no retry fixes: Unknown Channel, Missing Access, Missing Permissions.
const PERMANENT_DISCORD_CODES = new Set([10003, 50001, 50013]);

/** True for a Discord API error that stays until someone changes the channel or the bot's access. */
export function isPermanentDiscordError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'number' && PERMANENT_DISCORD_CODES.has(code);
}

export type Guild = Awaited<ReturnType<typeof startGuild>>;

/** How an item gain came: the saved script that runs, else 'instruction' while one runs, else 'manual'. */
export function itemLedgerSource(ctx: Pick<GuildContext, 'script' | 'current'>): string {
  return ctx.script ?? (ctx.current ? 'instruction' : 'manual');
}

/**
 * The skill samples of snapshot rows (OrchestratorDb.snapshotsSince). A row is written on change, so
 * with `now` the newest row is repeated at `now`: it is still the state then. The status card needs
 * that sample, because its XP rate is over the time up to the last sample.
 */
export function skillSamplesOf(rows: readonly { time: number; state: WakeState | null }[], now?: number): SkillSample[] {
  const out = rows
    .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
    .map(s => ({ time: s.time, skills: s.state!.skills }));
  const last = out.at(-1);
  if (now !== undefined && last && last.time < now) out.push({ time: now, skills: last.skills });
  return out;
}

export async function startGuild(sh: Shared, g: GuildConfig) {
  const { cfg, db } = sh;
  const log = (line: string) => sh.log(`[${g.name}] ${line}`);
  const allAccounts = sh.accounts ?? [g.game.account.name];
  mkdirSync(g.dataDir, { recursive: true });
  const found = sh.link.guilds.get(g.name);
  if (!found) throw new Error('the game link has no such guild');
  const link = found;
  let artRevision = sh.art?.revision;

  // I11: Verify serverHost parity against link.serverHost in split mode.
  if (cfg.gamelink && link.serverHost && link.serverHost.toLowerCase() !== g.game.serverHost.toLowerCase()) {
    throw new Error(`gamelink serves serverHost ${link.serverHost}, expected ${g.game.serverHost}`);
  }

  const secretList = (): string[] => (link.bootToken ? [...sh.secrets, link.bootToken] : sh.secrets);
  const clean = (text: string) => sanitizeDiscordText(text, secretList, allAccounts, 'my character', undefined, true);
  // For text from the AI or the game: a masked link could show one site and open another as the bot.
  const cleanUntrusted = (text: string) => sanitizeDiscordText(text, secretList, allAccounts, 'my character', undefined, true, true);
  const lastGame = () => link.state() as { state: BotWorldState; at: number } | null;

  // C6: Per-guild sub-cgroup + per-job sub-cgroup inside createJobRunner.
  let guildCgroup: JobCgroup | null = null;
  let ownsGuildCgroup = false;
  if (sh.cgroup) {
    const sub = sh.cgroup.createJobCgroup(g.name);
    if (sub.ok) {
      guildCgroup = sub.value;
      ownsGuildCgroup = true;
    } else {
      log(`per-guild cgroup unavailable (${sub.reason}); using shared job cgroup`);
      guildCgroup = sh.cgroup;
    }
  }
  const jobLimits: JobLimits | undefined = guildCgroup
    ? {
        memoryBytes: cfg.jobLimits.memoryBytes,
        pids: cfg.jobLimits.pids,
        ...(guildCgroup.controllers.includes('cpu') ? { cpu: { quotaUs: cfg.jobLimits.cpuPercent * 1_000, periodUs: 100_000 } } : {}),
      }
    : undefined;

  const attachAbort = new AbortController();
  const lockout = sh.lockoutFor?.(g) ?? sh.lockout ?? createLockoutCoordinator();
  const runner = createJobRunner({
    rootDir: sh.root,
    scratchDir: join(g.dataDir, 'jobs'),
    transpilerCacheDir: join(g.dataDir, 'jobs', '.bun-cache'),
    prewarmCache: true,
    account: link.account,
    get bootToken() { return link.bootToken; },
    secrets: sh.secrets,
    maxJobMs: cfg.maxJobMin * 60_000,
    proxy: {
      get port() { return link.proxyPort; },
      setJobActive: async active => {
        const current = ctx.current;
        const result = await link.setJobActive(active);
        if (!active && current && result?.jobActions !== undefined) current.jobActions = result.jobActions;
        return result;
      },
      waitIdle: async () => {
        const cap = ctx.stopping ? SHUTDOWN_WAIT_IDLE_CAP_MS : WAIT_IDLE_CAP_MS;
        if (!(await link.waitIdle(cap))) log(`job ended with ${link.actionsInFlight()} actions in flight`);
      },
    },
    boxUser: g.boxUser,
    ...(cfg.boxdSocket ? { boxdSocket: cfg.boxdSocket } : {}),
    ...(g.boxUser ? { bunPath: cfg.boxBunPath } : {}),
    ...(guildCgroup ? { cgroup: guildCgroup, jobLimits } : {}),
    lockout,
    log,
  });

  const store = createStore(g.dataDir);
  const seedDir = join(sh.root, 'seed');
  const added = seedStore(store, seedDir, fileSeedRecord(join(g.dataDir, 'seed-hashes.json')));
  log(added.length > 0 ? `seed scripts added: ${added.join(', ')}` : 'seed scripts: none new');
  const worldData = sharedWorldData(join(sh.root, 'vendor', 'rs-sdk', 'server', 'content'));

  const freshState = (): BotWorldState | null => {
    const s = lastGame();
    return s && Date.now() - s.at < STATE_FRESH_MS ? s.state : null;
  };
  // Nothing changes the account while it rests, so its last state still holds.
  const restingState = (): BotWorldState | null =>
    freshState() ?? (isResting(link.tabStatus(), link.tabReason()) ? (lastGame()?.state ?? null) : null);

  function formatNearbyOptions(s: BotWorldState): string[] {
    const lines: string[] = [];
    const dedup = <T extends { name: string; distance: number; options?: string[] }>(list: T[] | undefined, cap: number): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      const sorted = [...(list ?? [])]
        .filter(x => x.distance <= 12 && Array.isArray(x.options) && x.options.some(o => Boolean(o && o.trim())))
        .sort((a, b) => a.distance - b.distance);
      for (const item of sorted) {
        const opts = item.options!.map(o => o.trim()).filter(Boolean);
        const key = `${item.name}|${opts.join(',')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(`${item.name} (${Math.round(item.distance)}t): [${opts.join(', ')}]`);
        if (out.length >= cap) break;
      }
      return out;
    };
    const npcOpts = dedup(s.nearbyNpcs, 10);
    if (npcOpts.length > 0) lines.push(`Nearby NPC options (<=12t): ${npcOpts.join('; ')}`);
    const locOpts = dedup(s.nearbyLocs, 14);
    if (locOpts.length > 0) lines.push(`Nearby loc options (<=12t): ${locOpts.join('; ')}`);
    return lines;
  }

  function gameStateSummary(): string | null {
    const last = lastGame();
    if (!last) return null;
    const p = last.state.player;
    const placeLine = p
      ? (() => {
          const bank = nearestBank(p.worldX, p.worldZ, p.level);
          return `Place: ${formatPlace(p.worldX, p.worldZ, p.level)}. Nearest bank: ${bank.name} (${bank.x}, ${bank.z}${bank.plane > 0 ? `, floor ${bank.plane}` : ''}, ~${Math.round(bank.distance)} tiles).`;
        })()
      : null;
    const optLines = formatNearbyOptions(last.state);
    const lootLine = worldData.describeGroundItems?.(last.state.groundItems ?? []) ?? null;
    const combatTarget = p?.combat?.inCombat
      ? last.state.nearbyNpcs.find(n => n.index === p.combat.targetIndex)
      : undefined;
    const targetDropsLine = combatTarget ? (worldData.npcLootSummary?.(combatTarget.name, combatTarget.id) ?? null) : null;
    const text = formatWorldState(last.state, Date.now() - last.at, { brief: true });
    const body = [placeLine, targetDropsLine, lootLine, ...optLines, text].filter(Boolean).join('\n');
    return body.length > 8_000 ? `${body.slice(0, 8_000).toWellFormed()}\n[... cut ...]` : body.toWellFormed();
  }

  function gameState(): string {
    const ps = link.proxyStatus();
    const head = `Game tab: ${tabLine(link.tabStatus(), link.tabReason())}. Gateway connection: ${ps.connected ? `up (${ps.gateway})` : `down${ps.lastError ? ` (${ps.lastError})` : ''}`}.`;
    const body = gameStateSummary();
    return body ? `${head}\n${body}` : `${head}\nNo game state yet.`;
  }

  const budget = createBudget(db, cfg.monthlyCapUsd, {
    resetDay: cfg.spendResetDay,
    guild: g.name,
    guildCount: cfg.guilds.length,
    ...(g.monthlyCapUsd !== undefined ? { guildCapUsd: g.monthlyCapUsd } : {}),
    context: () => ({ guild: g.name, instructionId: ctx.current?.row.id ?? null }),
  });

  // Strip frames come from the poller's own list of recent frames (read through latestFrame() and
  // cleared at instruction ends and when idle), so one-process and split mode post the same strips.
  function collectStripFrames(skipLatest = false): Uint8Array[] {
    const list = skipLatest ? ctx.recentFrames.slice(0, -1) : ctx.recentFrames;
    return list.slice(-2).map(f => f.png);
  }

  const savedGoal = db.getGoal(g.name);
  const savedGoalSpec = readGoalSpec(db.getGoalSpec(g.name));
  const seenBank = (): GoalBank | null => db.getSeen<BankSeen>(g.name, 'bank')?.value ?? null;
  // The quests metric counts the quest events (the "Quest complete!" message) since the goal was set.
  const goalCounters: GoalCounters = { questsSince: since => db.countEventsSince(g.name, 'quest', since) };
  const cardSemaphore = sh.cardSemaphore ?? createSemaphore(2);

  const ctx: GuildContext = {
    cfg,
    guildCfg: g,
    splitMode: cfg.gamelink !== null,
    db,
    budget,
    runner,
    link,
    anthropic: sh.anthropic,
    store,
    knowledge: sh.knowledge,
    apiReference: sh.apiReference,
    wakes: sh.wakes,
    withLock: sh.withLock,
    cardSemaphore,
    art: sh.art,
    itemIds: createItemIdBook(),
    worldData,
    seedDir,
    ...(sh.stopWaitMs !== undefined ? { stopWaitMs: sh.stopWaitMs } : {}),
    ...(sh.getHealthSummary ? { getHealthSummary: () => sh.getHealthSummary!(g.name) } : {}),

    stopping: false,
    channel: null,
    card: null,
    advLog: null,
    gallery: null,
    posts: null,
    // The goal is agent state: kept as the agent wrote it (secrets redacted), and cleaned only for display.
    goal: savedGoal,
    goalSpec: savedGoalSpec,
    step: null,
    script: null,
    lastReceipt: null,
    initialFrame: null,
    logThreadInfo: null,
    galleryThreadInfo: null,
    recentFrames: [],
    pendingAlerts: [],
    current: null,
    instructionHistory: new Map(),

    clean,
    cleanUntrusted,
    log,
    freshState,
    restingState,
    gameState,
    gameStateSummary,
    getGoal: () => ctx.goal,
    setGoal: (t, spec = null) => {
      if (!t.trim()) {
        ctx.stopAutopilot('the goal was cleared');
        ctx.goal = null;
        ctx.saveGoalSpec(null);
        db.setGoal(g.name, null);
        return;
      }
      const kept = redactSecrets(t, secretList);
      // A new goal replaces the old one, autopilot included: stop runs that wait for the old one.
      if (ctx.goalSpec?.autopilot) db.cancelWaitingWakes(g.name, 'autopilot', 'Replaced by a new goal.');
      ctx.goal = kept;
      db.setGoal(g.name, kept);
      const withBase: GoalSpec | null = spec ? { ...spec, baseline: goalBaseline(spec, freshState(), seenBank(), goalCounters) } : null;
      ctx.saveGoalSpec(withBase);
    },
    getGoalSpec: () => ctx.goalSpec,
    saveGoalSpec: spec => {
      ctx.goalSpec = spec;
      db.setGoalSpec(g.name, spec);
    },
    goalProgress: () => {
      const spec = ctx.goalSpec;
      if (!spec) return null;
      const s = freshState();
      const bank = seenBank();
      if (spec.baseline === null && s) {
        const base = goalBaseline(spec, s, bank, goalCounters);
        if (base !== null) ctx.saveGoalSpec({ ...spec, baseline: base, startedAt: Date.now() });
      }
      const cur = ctx.goalSpec ?? spec;
      return { spec: cur, progress: goalProgress(cur, s, bank, Date.now(), goalCounters) };
    },
    stopAutopilot: reason => {
      const spec = ctx.goalSpec;
      const cancelled = db.cancelWaitingWakes(g.name, 'autopilot', `Autopilot stopped: ${reason}.`);
      if (cancelled) ctx.settle?.();
      if (!spec?.autopilot) return cancelled > 0;
      ctx.saveGoalSpec({ ...spec, autopilot: null });
      log(`autopilot stopped: ${reason}`);
      void ctx.card?.update();
      return true;
    },
    pushAlert: alert => {
      if (ctx.pendingAlerts.length < 10) ctx.pendingAlerts.push(alert);
    },
    emit(e: GameEvent, ownMessage = false, requester?: string, deathFrame?: Promise<Uint8Array | null> | null, at?: { x: number; z: number; plane: number }): void {
      const data = e.kind === 'quest' && ctx.current ? { ...e, instructionId: ctx.current.row.id } : e;
      db.addEvent(g.name, e.kind, eventText(e), data);
      const player = playerOf(ctx.current?.row);
      const feat = featOf(e);
      if (feat) {
        try {
          // A death names nobody: the story thanks players and blames none.
          db.addFeat(g.name, feat, e.kind === 'death' ? null : player);
        } catch (err) {
          log(`feat not saved: ${errText(err)}`);
        }
      }
      if (e.kind === 'item_gain') {
        if (at) {
          try {
            db.addItemGains(g.name, e.items, at, itemLedgerSource(ctx));
          } catch (err) {
            log(`item ledger not updated: ${errText(err)}`);
          }
        }
        ctx.advLog?.addItems(e.items);
        if (ctx.current?.gainedItems) {
          for (const it of e.items) {
            if (it.count > 0 && it.name) {
              ctx.current.gainedItems[it.name] = (ctx.current.gainedItems[it.name] ?? 0) + it.count;
            }
          }
        }
      } else {
        const tag = e.kind === 'level_up' ? sh.art?.tag(e.skill)
          : e.kind === 'total_level' ? sh.art?.tag('skills')
          : e.kind === 'death' ? sh.art?.tag('bones')
          : e.kind === 'quest' ? sh.art?.reaction({ kind: 'quest' }) : undefined;
        const line = logLine(e, requester);
        ctx.advLog?.add(tag ? tag + line.slice(line.indexOf(' ')) : line);
      }
      if (ctx.gallery && isGalleryEvent(e, cfg.milestoneLevels ?? undefined)) {
        const extraFrames = collectStripFrames(e.kind === 'death');
        void ctx.gallery.onEvent(e, e.kind === 'death' ? deathFrame : undefined, extraFrames);
      }
      if (ownMessage) ctx.posts?.record(e);
      else void ctx.posts?.onEvent(player && (e.kind === 'level_up' || e.kind === 'total_level' || e.kind === 'quest') ? { ...e, by: clean(player.user) } : e);
    },
    async draw(subject: CardSubject, frame?: Uint8Array | 'latest' | null): Promise<Uint8Array | null> {
      const receipt = ctx.lastReceipt && cfg.showSpend ? { ...ctx.lastReceipt, showCost: true } : ctx.lastReceipt;
      const req = cardFor(subject, ctx.prevEvents(), receipt, new Date(), ctx.itemIds.get, clean);
      if (!req) return null;
      return cardSemaphore.acquire(() => link.drawCard(req.kind, req.data as never, frame));
    },

    deeds: createDeedsWatcher(),

    // The parts below need the context, so they come right after it.
    quests: undefined!,
    prevEvents: () => null,
    rememberSeen: () => {},
    ideaFacts: () => {
      const goal = ctx.goalProgress();
      const state = ctx.restingState();
      return {
        state,
        quests: ctx.quests.view(),
        slayer: db.getSeen<SlayerTask | null>(g.name, 'slayer')?.value ?? null,
        // The AI wrote the key, and an idea shows it on a button.
        goal: goal ? {
          spec: { ...goal.spec, key: clean(goal.spec.key) },
          progress: goal.progress ?? goalProgress(goal.spec, state, seenBank(), Date.now(), goalCounters),
        } : null,
      };
    },
    infoCard: () => null,
    runTick: () => {},
    runNext: () => {},
  };

  ctx.quests = createQuestBook(ctx);
  const poller = createGuildPoller(ctx);
  ctx.prevEvents = poller.prevEvents;
  ctx.rememberSeen = poller.rememberSeen;
  ctx.runTick = poller.tick;

  const router = createGuildRouter(ctx);
  ctx.infoCard = router.infoCard;

  const executor = createGuildExecutor(ctx);
  ctx.runNext = executor.runNext;
  ctx.settle = () => { void executor.settle(); };
  ctx.retryLater = executor.retryLater;
  ctx.lateResult = executor.lateResult;

  /** `ended`: the player request that this note ends. */
  const sendNote = (content: string, ended?: { row: number; request: number }) => {
    const note = { content, allowedMentions: { parse: [] } };
    void ctx.channel?.send((ended && callPlayer(ctx, ended.request, note)) || note).catch(err => {
      log(`send failed: ${errText(err)}`);
      if (ended) executor.lateResult(ended.row, ended.request);
    });
  };
  ctx.idle = createIdleLogout({
    idleMs: cfg.idleLogoutMs,
    lastGameWakeEnd: cfg.idleLogoutMs > 0 ? db.lastGameWakeEnd(g.name) : null,
    link,
    working: () => ctx.current !== null || runner.isRunning() || ctx.goalSpec?.autopilot != null,
    // At the monthly cap a timer starts nothing.
    workAhead: now => db.countWaiting(g.name) > 0 || (!budget.overCap() && db.listTimers(g.name).some(t => t.due <= now + cfg.idleLogoutMs)),
    log,
    now: () => Date.now(),
    endRow: (row, text) => {
      if (row.wake === 'instruction') return executor.notStarted(row, text);
      // The result before a next step promised that step.
      const request = requestOf(row);
      const ended = request === null ? cancelWaiting(ctx, row.id, text) : endNextSteps(ctx, { summary: text, why: text, request }).length > 0;
      // The message of the bot's own work that a restart cut shows the end itself.
      if (ended && !(request === null && keptWorkMessages(ctx).some(k => k.row === row.id))) sendNote(cleanUntrusted(`${requestHead(ctx, 'Not started', row)}\n${text}`), request === null ? undefined : { row: row.id, request });
    },
    onWait: note => sendNote(note),
    onChange: () => { void ctx.card?.update(); },
  });

  const skillSamples = (since: number, now?: number): SkillSample[] =>
    skillSamplesOf(db.snapshotsSince<WakeState>(g.name, since), now);

  let totalQuestsCache: number | undefined;
  try {
    const q = worldKnowledge().quests().length;
    if (q > 0) totalQuestsCache = q;
  } catch { /* optional world knowledge pack */ }

  function view() {
    const tabStatus = link.tabStatus();
    const tabReason = link.tabReason();
    const s = restingState();
    const p = s?.player;
    const b = budget.status();
    const cur = ctx.current;
    const waiting = db.listQueue(g.name).filter(r => r.status === 'waiting');
    const lastVisibleEvent = db.lastVisibleEvent(g.name, ['item_gain', 'wake_skipped']);
    const gp = ctx.goalProgress();
    const xpSamples = skillSamples(Date.now() - XP_RATE_WINDOW_MS, Date.now());
    const training = tabStatus === 'in_game' ? currentSkill(xpSamples) : null;
    // Row 1 is for playing together and row 2 for a look at the account. The other cards are behind More….
    const buttons: CardButton[] = [
      { id: BOARD_BTN_ID, label: 'What next?', primary: true, emojiId: sh.art?.id('map') },
      { id: STATUS_ID, label: 'Status', emojiId: sh.art?.id('hitpoints') },
      { id: STORY_BTN_ID, label: 'Our Story', emojiId: sh.art?.id('quest_complete') ?? sh.art?.id('quests') },
      { id: HELP_BTN_ID, label: 'How to Play' },
      { id: SKILLS_BTN_ID, label: 'Skills', newRow: true, emojiId: sh.art?.id(training?.name ?? 'skills') ?? sh.art?.id('skills') },
      { id: INVENTORY_BTN_ID, label: 'Inventory', emojiId: sh.art?.id('inventory') },
      { id: BANK_BTN_ID, label: 'Bank', emojiId: sh.art?.id('bank') },
      { id: QUESTS_BTN_ID, label: 'Quests', emojiId: sh.art?.id('quests') },
      { id: MORE_BTN_ID, label: 'More…' },
    ];

    const queueItems = waiting.slice(0, 3).map(r => ({
      text: clean(rowDisplayText(r)),
      ...(r.wake === 'instruction' || r.wake === 'continue' ? { user: clean(r.user) } : {}),
      votes: db.countQueueVotes(r.id),
    }));
    const totalLevel = s
      ? s.skills
          .filter(k => isRealSkill(k.name))
          .reduce((sum, k) => sum + (Number.isFinite(k.baseLevel) ? k.baseLevel : 0), 0)
      : 0;
    const combatLevel = p && Number.isFinite(p.combatLevel) && p.combatLevel > 0 ? p.combatLevel : undefined;
    const doneQuests = ctx.quests.view().finished.length;
    const slayer = db.getSeen<SlayerTask | null>(g.name, 'slayer')?.value;
    const frame = ctx.initialFrame ?? link.latestFrame()?.png ?? null;
    const byPlayer = cur !== null && (cur.row.wake === 'instruction' || cur.row.wake === 'continue');
    const area = p ? regionName(p.worldX, p.worldZ, p.level) : 'Unknown';

    return cardView({
      goal: ctx.goal ? clean(ctx.goal) : null,
      goalProgress: gp?.progress ? { ...gp.progress, autopilot: gp.spec.autopilot !== null } : null,
      running: cur ? rowDisplayText(cur.row) : null,
      by: byPlayer ? clean(cur.row.user) : null,
      step: ctx.step,
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      runEnergy: p?.runEnergy,
      prayers: p ? s?.prayers : undefined,
      opponent: p && p.hp > 0 ? npcOpponent(p.combat, s?.nearbyNpcs) : undefined,
      queueLength: waiting.length,
      queueItems,
      readAll: cfg.readAll,
      ...(area !== 'Unknown' ? { place: area === 'Underground/Dungeon' ? 'Underground' : area } : {}),
      ...(slayer && slayer.left > 0 ? { slayer: { name: clean(slayer.name), left: slayer.left } } : {}),
      quests: { done: doneQuests, ...(totalQuestsCache !== undefined ? { total: totalQuestsCache } : {}) },
      ...(totalLevel > 0 ? { totalLevel } : {}),
      ...(combatLevel !== undefined ? { combatLevel } : {}),
      spend: { usedUsd: b.periodSpentUsd, capUsd: b.monthlyCapUsd },
      showSpend: cfg.showSpend,
      budget: { blocked: b.blocked, routineOnly: b.routineOnly, resetsAt: periodBounds(new Date(), cfg.spendResetDay).end },
      tabStatus,
      tabReason,
      frame,
      inventory: s ? { used: s.inventory.length, max: 28 } : null,
      xpSamples,
      lastEvent: cardLastEvent(lastVisibleEvent ? [lastVisibleEvent] : [], secretList, 90, allAccounts, true),
      lastEventAt: lastVisibleEvent?.time,
      startedAt: cur?.startedAt,
      updatedAt: Date.now(),
      buttons,
      paused: db.isPaused(g.name),
      script: ctx.script,
    });
  }

  const guildSpendSince = (since: number) => db.spendBetween(since, Number.MAX_SAFE_INTEGER, g.name);

  return {
    name: g.name,
    channelId: g.channelId,
    account: g.game.account.name,
    currentInstruction: () => ctx.current?.row.id ?? null,
    tabStatus: () => link.tabStatus(),
    tabReason: () => link.tabReason(),
    proxyStatus: () => link.proxyStatus(),

    // onFatal gets the fetch error too, so that the bot can tell a permanent refusal from a
    // transient failure. Keep the `why` texts: src/bot/main.ts matches them. onWarning gets a problem
    // that the operator must fix while the guild runs.
    async attach(discord: Client, onFatal: (why: string, err?: unknown) => void, onWarning: (text: string) => void = () => {}): Promise<void> {
      if (ctx.stopping) return;
      let ch: Awaited<ReturnType<Client['channels']['fetch']>>;
      try {
        // A permanent refusal ends the retries at once: it comes back the same on every try.
        const fetched = await retryBackoff(() => discord.channels.fetch(g.channelId).then(
          channel => ({ channel }),
          err => { if (isPermanentDiscordError(err)) return { refused: err }; throw err; },
        ), {
          delaysMs: ATTACH_RETRY_MS,
          signal: attachAbort.signal,
          onRetry: (err, n) => log(`channel fetch failed (try ${n} of ${ATTACH_RETRY_MS.length + 1}): ${errText(err)}`),
        });
        if ('refused' in fetched) throw fetched.refused;
        ch = fetched.channel;
      } catch (err) {
        if (ctx.stopping) return;
        log(`ALERT the channel cannot be fetched: ${errText(err)}`);
        onFatal('channel fetch failed', err);
        return;
      }
      if (ctx.stopping) return;
      if (!ch || ch.type !== ChannelType.GuildText) {
        log('ALERT the channel is not a reachable text channel: the bot takes no requests here');
        onFatal('channel is not a text channel');
        return;
      }
      const missing = missingPermissions(ch, discord.user);
      const vital = missing.filter(p => p.without === null);
      if (vital.length > 0) {
        const why = `the bot lacks permissions in the channel (${vital.map(p => p.name).join(', ')})`;
        log(`ALERT ${why}: it takes no requests here`);
        // Discord answers each post with this code, so no retry fixes it.
        onFatal(why, { code: 50013 });
        return;
      }
      if (missing.length > 0) {
        onWarning(`the bot lacks permissions in the channel: ${missing.map(p => `${p.name} (${p.without})`).join(', ')}. Grant them to the role of the bot, then restart the bot.`);
      }

      // Resolve thread links best-effort for StatusCard thread buttons/ephemeral links.
      try {
        const discoveryHost = logThreadHost(ch);
        const [logT, galT] = await Promise.all([
          discoveryHost.findThread(cfg.logThreadName),
          discoveryHost.findThread(cfg.galleryThreadName),
        ]);
        if (logT?.id) ctx.logThreadInfo = { id: logT.id, url: logT.url ?? null };
        if (galT?.id) ctx.galleryThreadInfo = { id: galT.id, url: galT.url ?? null };
      } catch { /* optional thread discovery */ }
      if (ctx.stopping) return;

      const dynamicSecrets = { secrets: secretList, names: allAccounts, embedNames: true };
      const sc = new StatusCard({
        channel: cardChannel(ch),
        view,
        ...dynamicSecrets,
        timers: realTimers,
        log,
        ...(cfg.cards ? {
          renderImage: (data, frame) => {
            const latest = link.latestFrame()?.png;
            const arg = frame
              ? (ctx.splitMode && latest && frame === latest
                  ? 'latest'
                  : (isCardFrame(frame) ? frame : null))
              : null;
            return ctx.cardSemaphore.acquire(() => link.drawCard('live_status', data, arg));
          },
        } : {}),
      });
      await sc.init().catch(err => log(`status card failed: ${errText(err)}`));
      if (ctx.stopping) { sc.stop(); return; }
      ctx.card = sc;
      const silent = cfg.suppressNotifications;
      ctx.advLog = new AdventureLog({
        itemTag: name => sh.art?.tag(name) ?? '',
        host: logThreadHost(ch),
        ...dynamicSecrets,
        timers: realTimers,
        log,
        name: cfg.logThreadName,
        silent: silent ?? true,
        onThreadResolved: info => {
          ctx.logThreadInfo = info;
          void ctx.card?.update();
        },
      });
      ctx.gallery = new Gallery({
        host: logThreadHost(ch),
        ...dynamicSecrets,
        timers: realTimers,
        log,
        frame: () => link.frame(),
        portrait: () => link.portrait(),
        name: cfg.galleryThreadName,
        silent: silent ?? true,
        ...(cfg.milestoneLevels ? { milestoneLevels: cfg.milestoneLevels } : {}),
        onThreadResolved: info => {
          ctx.galleryThreadInfo = info;
          void ctx.card?.update();
        },
      });
      ctx.posts = new MainPosts({
        reaction: subject => sh.art?.reaction(subject),
        channel: postChannel(ch),
        ...dynamicSecrets,
        timers: realTimers,
        log,
        maxPerHour: cfg.postsPerHour,
        recapHourUtc: cfg.recapHourUtc,
        ...(cfg.milestoneLevels ? { milestoneLevels: cfg.milestoneLevels } : {}),
        ...(cfg.showSpend ? { spendSince: guildSpendSince } : {}),
        eventsSince: since => db.eventsSince(g.name, since),
        xpGainedSince: since => xpGains(skillSamples(since)),
        xpSamplesSince: since => skillSamples(since),
        storySince: since => dayStory(db.story(g.name, { from: since, party: Infinity }), Date.now(), clean),
        levelsSummary: () => {
          const s = freshState() ?? (lastGame()?.state ?? null);
          if (!s) return null;
          const total = s.skills
            .filter(k => isRealSkill(k.name))
            .reduce((sum, k) => sum + (Number.isFinite(k.baseLevel) ? k.baseLevel : 0), 0);
          const combat = s.player?.combatLevel;
          return total > 0 || (combat !== undefined && combat > 0)
            ? { ...(total > 0 ? { totalLevel: total } : {}), ...(combat !== undefined && combat > 0 ? { combatLevel: combat } : {}) }
            : null;
        },
        ...(cfg.cards ? {
          draw: (subj: CardSubject) => ctx.draw(subj),
          drawChart: (d: XpChartCard) => cardSemaphore.acquire(() => link.drawCard('xp_chart', d)),
        } : {}),
        portrait: () => link.portrait(),
        silent: silent ?? false,
      });
      ctx.posts.start();
      ctx.channel = ch;
      await executor.repair();
      executor.runNext();
    },

    tick() {
      poller.tick();
      if (artRevision !== sh.art?.revision) {
        artRevision = sh.art?.revision;
        void ctx.card?.update();
      }
    },
    allowed: router.allowed,
    onMessage: router.onMessage,
    onReaction: router.onReaction,
    onMessageEdit: router.onMessageEdit,
    onMessageDelete: router.onMessageDelete,
    onButton: router.onButton,
    onModal: router.onModal,
    onCommand: router.onCommand,
    setPaused: router.setPaused,
    isPaused: router.isPaused,
    refreshCard(): void { void ctx.card?.update(); },

    async stop(): Promise<void> {
      if (ctx.stopping) return;
      ctx.stopping = true;
      attachAbort.abort();
      await executor.stopRunning();
      if (ownsGuildCgroup && guildCgroup) {
        const k = guildCgroup.killAll();
        if (k.ok) guildCgroup.remove();
      }
      router.stop();
      ctx.card?.stop();
      await bounded(ctx.posts?.flushLevels(), SHUTDOWN_DRAIN_CAP_MS);
      ctx.posts?.stop();
      await bounded(ctx.advLog?.drain(), SHUTDOWN_DRAIN_CAP_MS);
      ctx.advLog?.stop();
      await link.close();
    },
  };
}
