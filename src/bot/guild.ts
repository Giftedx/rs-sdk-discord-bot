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
import type { JobCgroup, JobLimits } from '../box/cgroup';
import { createJobRunner, createLockoutCoordinator, type LockoutCoordinator } from '../box/job-runner';
import type { SkillSample, XpChartCard } from '../cards/schema';
import { cardChannel, logThreadHost, postChannel } from '../discord/adapters';
import { AdventureLog, logLine } from '../discord/adventure-log';
import { Gallery, isGalleryEvent } from '../discord/gallery';
import { MainPosts, xpGains, type CardSubject } from '../discord/posts';
import { StatusCard, XP_RATE_WINDOW_MS, type CardButton } from '../discord/status-card';
import { realTimers } from '../discord/types';
import { eventText, type GameEvent } from '../events/diff';
import { WAIT_IDLE_CAP_MS, type GameLink } from '../gamelink/link';
import { createBudget } from '../orchestrator/budget';
import type { OrchestratorDb } from '../orchestrator/db';
import type { CompactState as WakeState, WakeCoordinator } from '../orchestrator/wakes';
import { createSemaphore, retryBackoff, type createKeyedLock } from '../shared/concurrency';
import type { GuildConfig } from '../shared/game-config';
import { bounded, errText } from '../shared/runtime';
import { capCodePoints, sanitizeDiscordText } from '../shared/sanitize';
import { formatWorldState } from '../../vendor/rs-sdk/sdk/formatter';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { BotConfig } from './config';
import { createGuildExecutor } from './executor';
import type { GuildContext } from './guild-context';
import { createGuildPoller } from './poller';
import { cardFor, cardLastEvent, cardView, createItemIdBook, tabLine } from './receipt';
import {
  BANK_BTN_ID, createGuildRouter, EQUIPMENT_BTN_ID, GE_BTN_ID, INVENTORY_BTN_ID, NEARBY_BTN_ID, SKILLS_BTN_ID,
} from './router';

export interface Shared {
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

function threadHostFor(ch: Parameters<typeof logThreadHost>[0]): ReturnType<typeof logThreadHost> {
  type ThreadCol = { find?(fn: (t: unknown) => boolean): unknown; values?(): Iterable<unknown> };
  const patchThreads = (col: ThreadCol | undefined) => {
    if (!col || typeof col.values !== 'function') return col;
    const origFind = typeof col.find === 'function' ? col.find.bind(col) : undefined;
    return new Proxy(col, {
      get(target, prop, receiver) {
        if (prop === 'find') {
          return (fn: (t: unknown) => boolean) => origFind?.(fn) ?? [...col.values!()].find(fn);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  const threads = ch.threads;
  if (!threads) return logThreadHost(ch);
  const wrapFetch = <T extends (...args: never[]) => Promise<{ threads: unknown }>>(fn: T) =>
    async (...args: Parameters<T>) => {
      const res = await fn.apply(threads, args);
      return new Proxy(res, {
        get(target, prop, receiver) {
          if (prop === 'threads') return patchThreads(target.threads as ThreadCol | undefined);
          return Reflect.get(target, prop, receiver);
        },
      });
    };
  const patched = new Proxy(ch, {
    get(target, prop, receiver) {
      if (prop !== 'threads') return Reflect.get(target, prop, receiver);
      return new Proxy(threads, {
        get(tTarget, tProp, tReceiver) {
          if (tProp === 'fetchActive' && typeof threads.fetchActive === 'function') {
            return wrapFetch(threads.fetchActive as never);
          }
          if (tProp === 'fetchArchived' && typeof threads.fetchArchived === 'function') {
            return wrapFetch(threads.fetchArchived as never);
          }
          return Reflect.get(tTarget, tProp, tReceiver);
        },
      });
    },
  });
  return logThreadHost(patched);
}

export type Guild = Awaited<ReturnType<typeof startGuild>>;

export async function startGuild(sh: Shared, g: GuildConfig) {
  const { cfg, db } = sh;
  const log = (line: string) => sh.log(`[${g.name}] ${line}`);
  const allAccounts = sh.accounts ?? [g.game.account.name];
  mkdirSync(g.dataDir, { recursive: true });
  const found = sh.link.guilds.get(g.name);
  if (!found) throw new Error('the game link has no such guild');
  const link = found;

  // I11: Verify serverHost parity against link.serverHost in split mode.
  if (cfg.gamelink && link.serverHost && link.serverHost.toLowerCase() !== g.game.serverHost.toLowerCase()) {
    throw new Error(`gamelink serves serverHost ${link.serverHost}, expected ${g.game.serverHost}`);
  }

  const secretList = (): string[] => (link.bootToken ? [...sh.secrets, link.bootToken] : sh.secrets);
  const clean = (text: string) => sanitizeDiscordText(text, secretList, allAccounts, 'my character', undefined, true);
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
      setJobActive: async active => link.setJobActive(active),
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
  const added = seedStore(store, join(sh.root, 'seed'), fileSeedRecord(join(g.dataDir, 'seed-hashes.json')));
  log(added.length > 0 ? `seed scripts added: ${added.join(', ')}` : 'seed scripts: none new');

  const freshState = (): BotWorldState | null => {
    const s = lastGame();
    return s && Date.now() - s.at < STATE_FRESH_MS ? s.state : null;
  };

  function gameState(): string {
    const ps = link.proxyStatus();
    const head = `Game tab: ${tabLine(link.tabStatus(), link.tabReason())}. Gateway connection: ${ps.connected ? `up (${ps.gateway})` : `down${ps.lastError ? ` (${ps.lastError})` : ''}`}.`;
    const last = lastGame();
    if (!last) return `${head}\nNo game state yet.`;
    const text = formatWorldState(last.state, Date.now() - last.at, { brief: true });
    return `${head}\n${text.length > 8_000 ? `${text.slice(0, 8_000).toWellFormed()}\n[... cut ...]` : text.toWellFormed()}`;
  }

  const budget = createBudget(db, cfg.monthlyCapUsd, {
    resetDay: cfg.spendResetDay,
    guild: g.name,
    guildCount: cfg.guilds.length,
    ...(g.monthlyCapUsd !== undefined ? { guildCapUsd: g.monthlyCapUsd } : {}),
    context: () => ({ guild: g.name, instructionId: ctx.current?.row.id ?? null }),
  });

  function collectStripFrames(skipLatest = false): Uint8Array[] {
    const fromLink = link.bufferedFrames?.();
    if (Array.isArray(fromLink) && fromLink.length > 0) {
      return (skipLatest ? fromLink.slice(0, -1) : fromLink).slice(-2);
    }
    const list = skipLatest ? ctx.recentFrames.slice(0, -1) : ctx.recentFrames;
    return list.slice(-2).map(f => f.png);
  }

  const savedGoal = db.getGoal(g.name);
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
    itemIds: createItemIdBook(),
    ...(sh.stopWaitMs !== undefined ? { stopWaitMs: sh.stopWaitMs } : {}),
    ...(sh.getHealthSummary ? { getHealthSummary: () => sh.getHealthSummary!(g.name) } : {}),

    stopping: false,
    channel: null,
    card: null,
    advLog: null,
    gallery: null,
    posts: null,
    goal: savedGoal ? clean(savedGoal) : null,
    step: null,
    script: null,
    lastReceipt: null,
    logThreadInfo: null,
    galleryThreadInfo: null,
    recentFrames: [],
    pendingAlerts: [],
    current: null,

    clean,
    log,
    freshState,
    gameState,
    getGoal: () => (ctx.goal ? clean(ctx.goal) : null),
    setGoal: t => {
      const cleaned = clean(t);
      ctx.goal = cleaned;
      db.setGoal(g.name, cleaned);
    },
    pushAlert: alert => {
      if (ctx.pendingAlerts.length < 10) ctx.pendingAlerts.push(alert);
    },
    emit(e: GameEvent, ownMessage = false, requester?: string, deathFrame?: Promise<Uint8Array | null> | null): void {
      db.addEvent(g.name, e.kind, eventText(e), e);
      if (e.kind === 'item_gain') ctx.advLog?.addItems(e.items);
      else ctx.advLog?.add(logLine(e, requester));
      if (ctx.gallery && isGalleryEvent(e, cfg.milestoneLevels ?? undefined)) {
        const extraFrames = collectStripFrames(e.kind === 'death');
        void ctx.gallery.onEvent(e, e.kind === 'death' ? deathFrame : undefined, extraFrames);
      }
      if (ownMessage) ctx.posts?.record(e);
      else void ctx.posts?.onEvent(e);
    },
    async draw(subject: CardSubject, frame?: Uint8Array | 'latest' | null): Promise<Uint8Array | null> {
      const req = cardFor(subject, ctx.prevEvents(), ctx.lastReceipt, new Date(), ctx.itemIds.get, clean);
      if (!req) return null;
      return cardSemaphore.acquire(() => link.drawCard(req.kind, req.data as never, frame));
    },

    prevEvents: () => null,
    rememberSeen: () => {},
    infoCard: () => null,
    runTick: () => {},
    runNext: () => {},
  };

  const poller = createGuildPoller(ctx);
  ctx.prevEvents = poller.prevEvents;
  ctx.rememberSeen = poller.rememberSeen;
  ctx.runTick = poller.tick;

  const router = createGuildRouter(ctx);
  ctx.infoCard = router.infoCard;

  const executor = createGuildExecutor(ctx);
  ctx.runNext = executor.runNext;

  const skillSamples = (since: number): SkillSample[] =>
    db.snapshotsSince<WakeState>(g.name, since)
      .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
      .map(s => ({ time: s.time, skills: s.state.skills }));

  function view() {
    const s = freshState();
    const p = s?.player;
    const b = budget.status();
    const cur = ctx.current;
    const waiting = db.listQueue(g.name).filter(r => r.status === 'waiting');
    const lastVisibleEvent = db.lastVisibleEvent(g.name, ['item_gain', 'wake_skipped']);
    // Row 1 (with Status prepended): [Status] [Skills] [Inventory] [Equipment] [Bank]
    // Row 2: [GE] [Nearby] [Adventure Log ↗] [Gallery ↗]
    const buttons: CardButton[] = [
      { id: SKILLS_BTN_ID, label: 'Skills' },
      { id: INVENTORY_BTN_ID, label: 'Inventory' },
      { id: EQUIPMENT_BTN_ID, label: 'Equipment' },
      { id: BANK_BTN_ID, label: 'Bank' },
      { id: GE_BTN_ID, label: 'GE' },
      { id: NEARBY_BTN_ID, label: 'Nearby' },
    ];
    if (ctx.logThreadInfo?.url) buttons.push({ id: 'thread_log', label: 'Adventure Log ↗', url: ctx.logThreadInfo.url });
    if (ctx.galleryThreadInfo?.url) buttons.push({ id: 'thread_gallery', label: 'Gallery ↗', url: ctx.galleryThreadInfo.url });

    return cardView({
      goal: ctx.goal ? clean(ctx.goal) : null,
      running: cur?.row.text ?? null,
      step: ctx.step,
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      queueLength: waiting.length,
      queuePreview: waiting.slice(0, 3).map(r => {
        const safeText = clean(r.text);
        const votes = db.countQueueVotes(r.id);
        if (votes <= 0) return safeText;
        const badge = ` (👍 ${votes})`;
        const maxText = Math.max(8, 49 - badge.length);
        return `${capCodePoints(safeText, maxText)}${badge}`;
      }),
      spend: { usedUsd: b.periodSpentUsd, capUsd: b.monthlyCapUsd },
      budgetNote: b.reason ?? (b.routineOnly ? 'budget low: small model only' : null),
      tabStatus: link.tabStatus(),
      tabReason: link.tabReason(),
      frame: link.latestFrame()?.png ?? null,
      inventory: s ? { used: s.inventory.length, max: 28 } : null,
      xpSamples: skillSamples(Date.now() - XP_RATE_WINDOW_MS),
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
    tabStatus: () => link.tabStatus(),
    tabReason: () => link.tabReason(),
    proxyStatus: () => link.proxyStatus(),

    async attach(discord: Client, onFatal: (why: string) => void): Promise<void> {
      if (ctx.stopping) return;
      let ch: Awaited<ReturnType<Client['channels']['fetch']>>;
      try {
        ch = await retryBackoff(() => discord.channels.fetch(g.channelId), {
          delaysMs: ATTACH_RETRY_MS,
          signal: attachAbort.signal,
          onRetry: (err, n) => log(`channel fetch failed (try ${n} of ${ATTACH_RETRY_MS.length + 1}): ${errText(err)}`),
        });
      } catch (err) {
        if (ctx.stopping) return;
        log(`ALERT the channel cannot be fetched: ${errText(err)}`);
        onFatal('channel fetch failed');
        return;
      }
      if (ctx.stopping) return;
      if (!ch || ch.type !== ChannelType.GuildText) {
        log('ALERT the channel is not a reachable text channel: the bot takes no requests here');
        onFatal('channel is not a text channel');
        return;
      }

      // Resolve thread links best-effort for StatusCard thread buttons/ephemeral links.
      try {
        const discoveryHost = threadHostFor(ch);
        const [logT, galT] = await Promise.all([
          discoveryHost.findThread(cfg.logThreadName),
          discoveryHost.findThread(cfg.galleryThreadName),
        ]);
        if (logT?.id) ctx.logThreadInfo = { id: logT.id, url: logT.url ?? null };
        if (galT?.id) ctx.galleryThreadInfo = { id: galT.id, url: galT.url ?? null };
      } catch { /* optional thread discovery */ }

      const dynamicSecrets = { secrets: secretList, names: allAccounts, embedNames: true };
      const sc = new StatusCard({ channel: cardChannel(ch), view, ...dynamicSecrets, timers: realTimers, log });
      await sc.init().catch(err => log(`status card failed: ${errText(err)}`));
      if (ctx.stopping) { sc.stop(); return; }
      ctx.card = sc;
      const silent = cfg.suppressNotifications;
      ctx.advLog = new AdventureLog({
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
        channel: postChannel(ch),
        ...dynamicSecrets,
        timers: realTimers,
        log,
        maxPerHour: cfg.postsPerHour,
        recapHourUtc: cfg.recapHourUtc,
        ...(cfg.milestoneLevels ? { milestoneLevels: cfg.milestoneLevels } : {}),
        spendSince: guildSpendSince,
        eventsSince: since => db.eventsSince(g.name, since),
        xpGainedSince: since => xpGains(skillSamples(since)),
        xpSamplesSince: skillSamples,
        ...(cfg.cards ? {
          draw: (subj: CardSubject) => ctx.draw(subj),
          drawChart: (d: XpChartCard) => cardSemaphore.acquire(() => link.drawCard('xp_chart', d)),
        } : {}),
        portrait: () => link.portrait(),
        silent: silent ?? false,
      });
      ctx.posts.start();
      ctx.channel = ch;
      executor.runNext();
    },

    tick: poller.tick,
    allowed: router.allowed,
    onMessage: router.onMessage,
    onReaction: router.onReaction,
    onButton: router.onButton,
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
      ctx.card?.stop();
      await bounded(ctx.posts?.flushLevels(), SHUTDOWN_DRAIN_CAP_MS);
      ctx.posts?.stop();
      await bounded(ctx.advLog?.drain(), SHUTDOWN_DRAIN_CAP_MS);
      ctx.advLog?.stop();
      await link.close();
    },
  };
}
