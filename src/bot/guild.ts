// One guild of the bot: its job runner, store, queue, wakes and Discord output. The game parts
// (game tab, supervisor, proxy, frame store, card tab) are behind a GuildLink (src/gamelink/link.ts),
// in this process or in the gamelink process. main.ts makes one per guild and shares the game
// link, the Anthropic client, the database and the job cgroup between them.
import type Anthropic from '@anthropic-ai/sdk';
import { ChannelType, type Client, type TextChannel } from 'discord.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createStore, type KnowledgeChunk, type KnowledgePack } from '../agent/store';
import type { JobCgroup, JobLimits } from '../box/cgroup';
import { createJobRunner } from '../box/job-runner';
import { fileSeedRecord, seedStore } from '../box/seed';
import type { XpChartCard } from '../cards/templates';
import { cardChannel, logThreadHost, postChannel } from '../discord/adapters';
import { AdventureLog, logLine } from '../discord/adventure-log';
import { Gallery } from '../discord/gallery';
import { MainPosts, xpGains, type CardSubject } from '../discord/posts';
import { StatusCard, XP_RATE_WINDOW_MS, type CardButton, type SkillSample } from '../discord/status-card';
import { realTimers } from '../discord/types';
import { eventText, type GameEvent } from '../events/diff';
import type { GameLink } from '../gamelink/link';
import { WAIT_IDLE_CAP_MS } from '../gamelink/proxy';
import { createBudget } from '../orchestrator/budget';
import type { OrchestratorDb } from '../orchestrator/db';
import type { CompactState as WakeState, WakeScheduler } from '../orchestrator/wakes';
import { sanitizeDiscordText } from '../shared/sanitize';
import { formatWorldState } from '../../vendor/rs-sdk/sdk/formatter';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { BotConfig, GuildConfig } from './config';
import { createGuildExecutor } from './executor';
import {
  cardFor, cardLastEvent, cardView, createItemIdBook, createSemaphore, retryBackoff, tabLine,
  type createKeyedLock, type Receipt,
} from './helpers';
import { bankSeen, geSeen, shopSeen, tradeSeen } from './info-cards';
import { createGuildPoller } from './poller';
import { createGuildRouter, EQUIPMENT_BTN_ID, INVENTORY_BTN_ID, SKILLS_BTN_ID } from './router';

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
  wakes: WakeScheduler;
  withLock: ReturnType<typeof createKeyedLock>;
  cardSemaphore?: ReturnType<typeof createSemaphore>;
  stopWaitMs?: number;
}

const STATE_FRESH_MS = 30_000;
const SHUTDOWN_WAIT_IDLE_CAP_MS = 3_000;
const ATTACH_RETRY_MS = [4_000, 8_000, 16_000, 32_000];
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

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

  let stopping = false;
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
        await link.setJobActive(active);
        const cap = stopping ? SHUTDOWN_WAIT_IDLE_CAP_MS : WAIT_IDLE_CAP_MS;
        if (!active && !(await link.waitIdle(cap))) log(`job ended with ${link.actionsInFlight()} actions in flight`);
      },
    },
    boxUser: g.boxUser,
    ...(g.boxUser ? { bunPath: cfg.boxBunPath } : {}),
    ...(guildCgroup ? { cgroup: guildCgroup, jobLimits } : {}),
    log,
  });

  const store = createStore(g.dataDir);
  const added = seedStore(store, join(sh.root, 'seed'), fileSeedRecord(join(g.dataDir, 'seed-hashes.json')));
  log(added.length > 0 ? `seed scripts added: ${added.join(', ')}` : 'seed scripts: none new');

  let channel: TextChannel | null = null;
  let card: StatusCard | null = null;
  let advLog: AdventureLog | null = null;
  let gallery: Gallery | null = null;
  let posts: MainPosts | null = null;
  let goal: string | null = null;
  let step: string | null = null;
  let script: string | null = null;
  let lastReceipt: Receipt | null = null;
  let logThreadInfo: { id: string; url: string | null } | null = null;
  let galleryThreadInfo: { id: string; url: string | null } | null = null;
  let nextDeathFrame: Promise<Uint8Array | null> | null = null;
  const itemIds = createItemIdBook();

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

  let executorRef: ReturnType<typeof createGuildExecutor>;
  const budget = createBudget(db, cfg.monthlyCapUsd, {
    resetDay: cfg.spendResetDay,
    guild: g.name,
    guildCount: cfg.guilds.length,
    ...(g.monthlyCapUsd !== undefined ? { guildCapUsd: g.monthlyCapUsd } : {}),
    context: () => ({ guild: g.name, instructionId: executorRef?.current()?.row.id ?? null }),
  });

  function emit(e: GameEvent, ownMessage = false, requester?: string, deathFrame?: Promise<Uint8Array | null> | null): void {
    db.addEvent(g.name, e.kind, eventText(e), e);
    if (e.kind === 'item_gain') advLog?.addItems(e.items);
    else advLog?.add(logLine(e, requester));
    nextDeathFrame = e.kind === 'death' ? (deathFrame ?? null) : null;
    void gallery?.onEvent(e);
    nextDeathFrame = null;
    if (ownMessage) posts?.record(e);
    else void posts?.onEvent(e);
  }

  const poller = createGuildPoller({
    guildName: g.name,
    db,
    wakes: sh.wakes,
    budget,
    runner,
    notesReviewHourUtc: cfg.notesReviewHourUtc,
    freshState,
    tabStatus: () => link.tabStatus(),
    tabReason: () => link.tabReason(),
    frames: { get active() { return link.framesActive(); }, start: () => link.startFrames(), stop: () => link.stopFrames() },
    captureDeathFrame: () => link.frame().then(f => f ?? link.latestFrame()?.png ?? null).catch(() => link.latestFrame()?.png ?? null),
    itemIds,
    emit,
    log,
    onTabChange: () => { void card?.update(); },
    isStopping: () => stopping,
    hasChannel: () => channel !== null,
    hasCurrent: () => executorRef.current() !== null,
    isAgentRunning: () => executorRef.current()?.agent === true,
    isWrappingUp: () => executorRef.current()?.framesStopped === true,
    abortCurrentJob: reason => { executorRef.current()?.job?.abort(reason); },
    addWakeEvent: (event, text) => { db.addEvent(g.name, event, text); advLog?.add(text); },
    runNext: bStatus => executorRef.runNext(bStatus),
  }, { bankSeen, geSeen, shopSeen, tradeSeen });

  async function draw(subject: CardSubject, frame?: Uint8Array | 'latest' | null): Promise<Uint8Array | null> {
    const req = cardFor(subject, poller.prevEvents(), lastReceipt, new Date(), itemIds.get, clean);
    if (!req) return null;
    return link.drawCard(req.kind, req.data as never, frame);
  }

  const cardSemaphore = sh.cardSemaphore ?? createSemaphore(2);
  const router = createGuildRouter({
    cfg,
    guildCfg: g,
    db,
    budget,
    link,
    anthropic: sh.anthropic,
    knowledge: sh.knowledge,
    cardSemaphore,
    freshState,
    gameState,
    rememberSeen: poller.rememberSeen,
    clean,
    log,
    getChannel: () => channel,
    getCard: () => card,
    getCurrent: () => executorRef.current(),
    getGoal: () => goal,
    getThreadLinks: () => ({ logId: logThreadInfo?.id ?? null, galleryId: galleryThreadInfo?.id ?? null }),
    isStopping: () => stopping,
    runNext: () => executorRef.runNext(),
  });

  executorRef = createGuildExecutor({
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
    withLock: sh.withLock,
    freshState,
    gameState,
    rememberSeen: poller.rememberSeen,
    infoCard: router.infoCard,
    draw,
    emit: (e, own, req) => emit(e, own, req),
    clean,
    log,
    getChannel: () => channel,
    getCard: () => card,
    getGoal: () => goal,
    setGoal: t => { goal = t; },
    setStep: t => { step = t; },
    setScript: n => { script = n; },
    setLastReceipt: r => { lastReceipt = r; },
    addAdvLog: text => advLog?.add(text),
    isStopping: () => stopping,
    ...(sh.stopWaitMs !== undefined ? { stopWaitMs: sh.stopWaitMs } : {}),
  });

  const xpSamples = (): SkillSample[] =>
    db.snapshotsSince<WakeState>(g.name, Date.now() - XP_RATE_WINDOW_MS)
      .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
      .map(s => ({ time: s.time, skills: s.state.skills }));

  function view() {
    const s = freshState();
    const p = s?.player;
    const b = budget.status();
    const cur = executorRef.current();
    const waiting = db.listQueue(g.name).filter(r => r.status === 'waiting');
    const recent = db.recentEvents(10, g.name);
    const lastVisibleEvent = recent.find(x => x.type !== 'item_gain' && x.type !== 'wake_skipped');
    const buttons: CardButton[] = [
      { id: SKILLS_BTN_ID, label: 'Skills' },
      { id: INVENTORY_BTN_ID, label: 'Inventory' },
      { id: EQUIPMENT_BTN_ID, label: 'Equipment' },
    ];
    if (logThreadInfo?.url) buttons.push({ id: 'thread_log', label: 'Adventure Log', url: logThreadInfo.url });
    else if (galleryThreadInfo?.url) buttons.push({ id: 'thread_gallery', label: 'Gallery', url: galleryThreadInfo.url });

    return cardView({
      goal,
      running: cur?.row.text ?? null,
      step,
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      queueLength: waiting.length,
      queuePreview: waiting.slice(0, 3).map(r => r.text),
      spend: { usedUsd: b.periodSpentUsd, capUsd: b.monthlyCapUsd },
      budgetNote: b.reason ?? (b.routineOnly ? 'budget low: small model only' : null),
      tabStatus: link.tabStatus(),
      tabReason: link.tabReason(),
      frame: link.latestFrame()?.png ?? null,
      inventory: s ? { used: s.inventory.length, max: 28 } : null,
      xpSamples: xpSamples(),
      lastEvent: cardLastEvent(recent, secretList, 90, allAccounts, true),
      lastEventAt: lastVisibleEvent?.time,
      startedAt: cur?.startedAt,
      updatedAt: Date.now(),
      buttons,
      paused: db.isPaused(g.name),
      script,
    });
  }

  const guildSpendSince = (since: number) => db.spendBetween(since, Number.MAX_SAFE_INTEGER, g.name);

  return {
    name: g.name,
    channelId: g.channelId,
    account: g.game.account.name,

    async attach(discord: Client, onFatal: (why: string) => void): Promise<void> {
      if (stopping) return;
      let ch: Awaited<ReturnType<Client['channels']['fetch']>>;
      try {
        ch = await retryBackoff(() => discord.channels.fetch(g.channelId), {
          delaysMs: ATTACH_RETRY_MS,
          onRetry: (err, n) => log(`channel fetch failed (try ${n} of ${ATTACH_RETRY_MS.length + 1}): ${errText(err)}`),
        });
      } catch (err) {
        if (stopping) return;
        log(`ALERT the channel cannot be fetched: ${errText(err)}`);
        onFatal('channel fetch failed');
        return;
      }
      if (stopping) return;
      if (!ch || ch.type !== ChannelType.GuildText) {
        log('ALERT the channel is not a reachable text channel: the bot takes no requests here');
        onFatal('channel is not a text channel');
        return;
      }

      // Resolve thread links best-effort for StatusCard thread buttons/ephemeral links.
      try {
        const active = await ch.threads?.fetchActive?.();
        const threads = active ? [...active.threads.values()] : [];
        const logT = threads.find(t => t.name === cfg.logThreadName && !t.locked);
        const galT = threads.find(t => t.name === cfg.galleryThreadName && !t.locked);
        const urlOf = (t: { id: string; url?: string }) => t.url ?? (ch.guildId ? `https://discord.com/channels/${ch.guildId}/${t.id}` : null);
        if (logT) logThreadInfo = { id: logT.id, url: urlOf(logT) };
        if (galT) galleryThreadInfo = { id: galT.id, url: urlOf(galT) };
      } catch { /* optional thread discovery */ }

      const dynamicSecrets = { secrets: secretList, names: allAccounts, embedNames: true };
      const sc = new StatusCard({ channel: cardChannel(ch), view, ...dynamicSecrets, timers: realTimers, log });
      await sc.init().catch(err => log(`status card failed: ${errText(err)}`));
      if (stopping) { sc.stop(); return; }
      card = sc;
      const silent = cfg.suppressNotifications;
      advLog = new AdventureLog({ host: logThreadHost(ch), ...dynamicSecrets, timers: realTimers, log, name: cfg.logThreadName, silent: silent ?? true });
      gallery = new Gallery({
        host: logThreadHost(ch),
        ...dynamicSecrets,
        timers: realTimers,
        log,
        frame: async () => {
          const df = nextDeathFrame;
          nextDeathFrame = null;
          if (df) {
            const f = await df.catch(() => null);
            if (f) return f;
          }
          return link.frame();
        },
        portrait: () => link.portrait(),
        name: cfg.galleryThreadName,
        silent: silent ?? true,
        ...(cfg.milestoneLevels ? { milestoneLevels: cfg.milestoneLevels } : {}),
      });
      const skillSamples = (since: number): SkillSample[] => db.snapshotsSince<WakeState>(g.name, since)
        .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
        .map(s => ({ time: s.time, skills: s.state.skills }));
      posts = new MainPosts({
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
        ...(cfg.cards ? { draw: (subj: CardSubject) => draw(subj), drawChart: (d: XpChartCard) => link.drawCard('xp_chart', d) } : {}),
        portrait: () => link.portrait(),
        silent: silent ?? false,
      });
      posts.start();
      channel = ch;
      executorRef.runNext();
    },

    tick: poller.tick,
    allowed: router.allowed,
    onMessage: router.onMessage,
    onReaction: router.onReaction,
    onButton: router.onButton,
    setPaused: router.setPaused,
    isPaused: router.isPaused,
    refreshCard(): void { void card?.update(); },

    async stop(): Promise<void> {
      if (stopping) return;
      stopping = true;
      await executorRef.stopRunning();
      if (ownsGuildCgroup && guildCgroup) {
        const k = guildCgroup.killAll();
        if (k.ok) guildCgroup.remove();
      }
      card?.stop();
      await posts?.flushLevels().catch(() => false);
      posts?.stop();
      await advLog?.drain().catch(() => {});
      advLog?.stop();
      await link.close();
    },
  };
}
