// One guild of the bot: its job runner, store, queue, wakes and Discord output. The game parts
// (game tab, supervisor, proxy, frame store, card tab) are behind a GuildLink (src/gamelink/link.ts),
// in this process or in the gamelink process. main.ts makes one per guild and shares the game
// link, the Anthropic client, the database and the job cgroup between them.
import type Anthropic from '@anthropic-ai/sdk';
import {
  AttachmentBuilder, ChannelType,
  type ButtonInteraction, type Client, type GuildMember, type Message, type TextChannel,
} from 'discord.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runInstruction, WAKE_KINDS, type AgentDeps, type AgentJobResult, type InstructionResult, type WakeKind } from '../agent/loop';
import { createStore, searchKnowledge, type KnowledgeChunk, type KnowledgePack } from '../agent/store';
import type { JobCgroup } from '../box/cgroup';
import { createJobRunner } from '../box/job-runner';
import { fileSeedRecord, seedStore } from '../box/seed';
import { cardChannel, logThreadHost, postChannel } from '../discord/adapters';
import { isCardFrame, type XpChartCard } from '../cards/templates';
import { AdventureLog, logLine } from '../discord/adventure-log';
import { Gallery } from '../discord/gallery';
import { MainPosts, xpGains, type CardSubject } from '../discord/posts';
import { QueueVotes, type ReactionInput } from '../discord/queue-votes';
import { cardIsGone, StatusCard, STATUS_ID, XP_RATE_WINDOW_MS, type SkillSample } from '../discord/status-card';
import { sanitizeDiscordText } from '../shared/sanitize';
import { classifyMessage, isPlainStop, type ChannelLine } from './addressee';
import { questionPrompt } from './answer';
import { realTimers } from '../discord/types';
import { compactState as eventState, diffStates, eventText, guessKiller, type CompactState as EventState, type GameEvent } from '../events/diff';
import type { GameLink } from '../gamelink/link';
import { WAIT_IDLE_CAP_MS } from '../gamelink/proxy';
import { createBudget, modelsFor } from '../orchestrator/budget';
import type { InstructionRow, OrchestratorDb } from '../orchestrator/db';
import { compactState as wakeState, type CompactState as WakeState, type WakeScheduler } from '../orchestrator/wakes';
import { formatWorldState } from '../../vendor/rs-sdk/sdk/formatter';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { BotConfig, GuildConfig } from './config';
import {
  ADMIT_TEXT, buildReceipt, endedOf, RECEIPT_SUMMARY_MAX, cardFor, createItemIdBook, cardLastEvent, cardView, createAdmission, createDeathEnricher, createRateLimit, hasVisible, jobSignal, receiptChanges, receiptEvent,
  retryBackoff, scriptFromProgress, tabLine, wakeContextText, type CardRequest, type Receipt, type createKeyedLock,
} from './helpers';
import {
  bankData, bankSeen, bankText, equipmentData, geData, geSeen, geText, inventoryData, nearbyData, pickInfoCard, prayerData, shopData, shopSeen, showCardKind, skillsData, tradeData, tradeSeen,
  type BankSeen, type GeSeen, type InfoKind, type InfoState, type ShopSeen, type TradeSeen,
} from './info-cards';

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
  clean(text: string): string;
  log(line: string): void;
  wakes: WakeScheduler;
  withLock: ReturnType<typeof createKeyedLock>;
}

const STATE_FRESH_MS = 30_000;
const SNAPSHOT_MS = 30_000;
const TURN_TIMEOUT_MS = 5 * 60_000;
// The loop checks its time limit before each turn. This backstop stops a model call that hangs.
const TIME_CAP_GRACE_MS = 5 * 60_000;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
// stop() waits this long for the running instruction and its job.
const STOP_WAIT_MS = 8_000;
// The waits between the tries to fetch the channel at start: 5 tries in about 1 min.
const ATTACH_RETRY_MS = [4_000, 8_000, 16_000, 32_000];

export type Guild = Awaited<ReturnType<typeof startGuild>>;

export async function startGuild(sh: Shared, g: GuildConfig) {
  const { cfg, db } = sh;
  const log = (line: string) => sh.log(`[${g.name}] ${line}`);
  // Discord text also hides every managed account name (half of the game login).
  const allAccounts = sh.accounts ?? [g.game.account.name];
  const discordSecrets = [...sh.secrets, ...allAccounts];
  const clean = (text: string) => sanitizeDiscordText(text, sh.secrets, allAccounts, 'my character', undefined, true);
  mkdirSync(g.dataDir, { recursive: true });
  const found = sh.link.guilds.get(g.name);
  if (!found) throw new Error('the game link has no such guild');
  const link = found;
  const sup = { status: () => link.tabStatus() };
  const prx = { status: () => link.proxyStatus() };
  const frames = {
    latest: () => link.latestFrame(),
    get active() { return link.framesActive(); },
    start: () => link.startFrames(),
    stop: () => link.stopFrames(),
  };
  const lastGame = () => link.state() as { state: BotWorldState; at: number } | null;

  const runner = createJobRunner({
    rootDir: sh.root, scratchDir: join(g.dataDir, 'jobs'), account: link.account, get bootToken() { return link.bootToken; }, secrets: sh.secrets,
    maxJobMs: cfg.maxJobMin * 60_000,
    proxy: {
      get port() { return link.proxyPort; },
      // At the end of a job, wait until the gateway answered every action of the job, so the
      // next job does not start while the account still acts. Server log only.
      setJobActive: async active => {
        // Close the gate first, so that no new action passes; then let the sent ones finish.
        await link.setJobActive(active);
        if (!active && !(await link.waitIdle(WAIT_IDLE_CAP_MS))) log(`job ended with ${link.actionsInFlight()} actions in flight`);
      },
    },
    boxUser: g.boxUser, ...(g.boxUser ? { bunPath: cfg.boxBunPath } : {}),
    ...(sh.cgroup ? { cgroupProcsPath: join(sh.cgroup.path, 'cgroup.procs') } : {}),
    log,
  });
  const store = createStore(g.dataDir);
  const added = seedStore(store, join(sh.root, 'seed'), fileSeedRecord(join(g.dataDir, 'seed-hashes.json')));
  log(added.length > 0 ? `seed scripts added: ${added.join(', ')}` : 'seed scripts: none new');

  let current: { row: InstructionRow; abort: AbortController; job: ReturnType<typeof jobSignal> | null; agent: boolean } | null = null;
  const budget = createBudget(db, cfg.monthlyCapUsd, {
    resetDay: cfg.spendResetDay,
    guild: g.name,
    guildCount: cfg.guilds.length,
    context: () => ({ guild: g.name, instructionId: current?.row.id ?? null }),
  });
  const admit = createAdmission({ max: cfg.queueMax, userCooldownMs: cfg.userCooldownMs });

  let channel: TextChannel | null = null;
  let card: StatusCard | null = null;
  let advLog: AdventureLog | null = null;
  let gallery: Gallery | null = null;
  let posts: MainPosts | null = null;
  let goal: string | null = null;
  let step: string | null = null;
  let prevEvents: EventState | null = null;
  // Item ids by name, for the item icons of the death and receipt cards.
  const itemIds = createItemIdBook();
  let lastReceipt: Receipt | null = null;
  let lastSnapshotAt = 0;
  let stopping = false;
  let script: string | null = null;
  let lastTab: string | null = null;
  const enrichDeaths = createDeathEnricher();

  // Skill snapshots of the last 15 minutes, for the XP per hour on the status card.
  const xpSamples = (): SkillSample[] =>
    db.snapshotsSince<WakeState>(g.name, Date.now() - XP_RATE_WINDOW_MS)
      .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
      .map(s => ({ time: s.time, skills: s.state.skills }));

  const freshState = (): BotWorldState | null => {
    const s = lastGame();
    return s && Date.now() - s.at < STATE_FRESH_MS ? s.state : null;
  };

  function gameState(): string {
    const ps = prx.status();
    const head = `Game tab: ${tabLine(sup.status(), link.tabReason())}. Gateway connection: ${ps.connected ? `up (${ps.gateway})` : `down${ps.lastError ? ` (${ps.lastError})` : ''}`}.`;
    const last = lastGame();
    if (!last) return `${head}\nNo game state yet.`;
    const text = formatWorldState(last.state, Date.now() - last.at, { brief: true });
    return `${head}\n${text.length > 8_000 ? `${text.slice(0, 8_000)}\n[... cut ...]` : text}`;
  }

  // The look tool: the newest stored frame, or a new capture when the store has none that is fresh.
  const frame = (): Promise<Uint8Array | null> => link.frame();

  // The posts flow draws the receipt card with no frame.
  async function draw(subject: CardSubject, frame?: Uint8Array | null): Promise<Uint8Array | null> {
    const req = cardFor(subject, prevEvents, lastReceipt, new Date(), itemIds.get, clean);
    if (!req) return null;
    return link.drawCard(req.kind, req.data as never, frame);
  }

  function view() {
    const s = freshState();
    const p = s?.player;
    const b = budget.status();
    return cardView({
      goal,
      running: current?.row.text ?? null,
      step,
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      queueLength: db.countWaiting(g.name),
      spend: { usedUsd: b.periodSpentUsd, capUsd: b.monthlyCapUsd },
      budgetNote: b.reason ?? (b.routineOnly ? 'budget low: small model only' : null),
      tabStatus: sup.status(),
      tabReason: link.tabReason(),
      frame: frames.latest()?.png ?? null,
      inventory: s ? { used: s.inventory.length, max: 28 } : null,
      xpSamples: xpSamples(),
      lastEvent: cardLastEvent(db.recentEvents(10, g.name), discordSecrets, 90, allAccounts),
      script,
    });
  }

  function wakeContext(): string {
    const s = freshState();
    const p = s?.player;
    return wakeContextText({
      goal,
      queue: db.listQueue(g.name).filter(r => r.status === 'waiting').map(r => r.text),
      tab: tabLine(sup.status(), link.tabReason()),
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      position: p ? { x: p.worldX, z: p.worldZ, plane: p.level } : null,
      inventoryUsed: s ? s.inventory.length : null,
      routineOnly: budget.status().routineOnly,
    });
  }

  const guildSpendSince = (since: number) => db.spendBetween(since, Number.MAX_SAFE_INTEGER, g.name);

  // requester: the person who asked for a finished request, for "for <name>" in the log.
  function emit(e: GameEvent, ownMessage = false, requester?: string): void {
    db.addEvent(g.name, e.kind, eventText(e), e);
    if (e.kind === 'item_gain') advLog?.addItems(e.items); else advLog?.add(logLine(e, requester));
    void gallery?.onEvent(e);
    if (ownMessage) posts?.record(e);
    else void posts?.onEvent(e);
  }

  const deps = (onProgress: (line: string) => void, m: { model: string; escalationModel: string | null }): AgentDeps => ({
    model: m.model,
    effort: cfg.effort,
    // Server-side fallback: if the model declines, the API runs the request on a fallback model.
    callModel: (params, signal) => sh.anthropic.beta.messages.create(
      { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } as typeof params,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]) },
    ),
    // Guilds that share a box user run one job at a time: the runner kills every process of
    // the box user after a job.
    // Stop, the watchdog and triggers see the job (current.job) while it waits for the lock too.
    runJob: async (code, timeoutMs, signal) => {
      const js = jobSignal(signal);
      if (current) current.job = js;
      try {
        return await sh.withLock(g.boxUser ? `box:${g.boxUser}` : `guild:${g.name}`, async (): Promise<AgentJobResult> => {
          if (js.signal.aborted) {
            const why = js.reason();
            return { exitCode: -1, output: 'The job was stopped before it started.', timedOut: false, aborted: true, durationMs: 0, ...(why ? { stopReason: why } : {}) };
          }
          const r = await runner.run(code, timeoutMs, js.signal);
          const why = js.reason();
          return why ? { ...r, stopReason: why } : r;
        }, js.signal);
      } finally {
        if (current) current.job = null;
      }
    },
    store, knowledge: sh.knowledge, apiReference: sh.apiReference, gameState, frame, spend: budget,
    maxTurns: cfg.maxTurns,
    maxInstructionUsd: cfg.maxInstructionUsd,
    maxInstructionMs: cfg.maxInstructionMs,
    maxJobMin: cfg.maxJobMin,
    wakeContext,
    onProgress,
    setTimer: (minutes, note) => {
      if (db.listTimers(g.name).length >= 10) throw new Error('at most 10 pending timers per guild');
      db.addTimer(g.name, Date.now() + minutes * 60_000, note);
      log(`timer set for ${minutes} min`);
    },
    post: text => { advLog?.add(text); },
    setGoal: text => { goal = text; void card?.update(); },
    ...(m.escalationModel ? { escalationModel: m.escalationModel } : {}),
  });

  function allowed(member: GuildMember | { roles: string[] | { cache: { has(id: string): boolean } } } | null): boolean {
    if (!g.allowedRoleId) return true;
    if (!member) return false;
    return Array.isArray(member.roles) ? member.roles.includes(g.allowedRoleId) : member.roles.cache.has(g.allowedRoleId);
  }

  // The promise of the instruction that runs now, so stop() can wait for it.
  let inFlight: Promise<void> | null = null;

  function runNext(): void {
    if (stopping || current || !channel || budget.overCap()) return;
    const row = db.nextWaiting(g.name);
    if (!row || !db.startInstruction(row.id)) return;
    const p: Promise<void> = runOne(row, channel)
      .catch(err => {
        log(`instruction ${row.id} failed: ${errText(err)}`);
        // Do not leave the row 'running' with nothing running. In a shutdown, recovery requeues it.
        if (!stopping) { try { db.finishInstruction(row.id, 'stopped', `Error: ${errText(err)}`.slice(0, 2_000), 0); } catch { /* the db is gone */ } }
      })
      .finally(() => { if (inFlight === p) inFlight = null; });
    inFlight = p;
  }

  async function runOne(row: InstructionRow, ch: TextChannel): Promise<void> {
    const abort = new AbortController();
    // agent: true while runInstruction runs. The wrap-up after it (receipt, frame, Done edit) does
    // not count as a running instruction for the wakes, so a trigger in that time is not lost.
    const cur: NonNullable<typeof current> = { row, abort, job: null, agent: true };
    current = cur;
    let backstop: ReturnType<typeof setTimeout> | null = null;
    let editTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const wake = (WAKE_KINDS as readonly string[]).includes(row.wake) ? row.wake as WakeKind : 'instruction';
      step = null;

      const lines: string[] = [];
      const from = wake === 'instruction' ? `from ${row.user}` : `${wake} wake`;
      const header = `**Working on** (${from}): ${row.text}`;
      const body = () => clean(`${header}\n${lines.slice(-8).map(l => `- ${l}`).join('\n')}`);
      const msg = await ch.send({ content: body(), allowedMentions: { parse: [] } }).catch(err => { log(`send failed: ${errText(err)}`); return null; });
      if (stopping || abort.signal.aborted) {
        if (abort.signal.reason === 'shutdown') {
          try { db.requeueAfterShutdown(row.id); } catch { /* recovery requeues it */ }
        } else {
          db.finishInstruction(row.id, 'stopped', 'Stopped before start.', 0);
          if (msg) {
            await msg.edit({
              content: clean(`**Stopped** (${from}): ${row.text}\nStopped before start.`),
              allowedMentions: { parse: [] },
            }).catch(() => {});
          }
        }
        return;
      }
      let pendingEdit: Promise<unknown> = Promise.resolve();
      const scheduleEdit = () => {
        if (editTimer || !msg) return;
        editTimer = setTimeout(() => {
          editTimer = null;
          pendingEdit = msg.edit({ content: body(), allowedMentions: { parse: [] } }).catch(() => {});
        }, 3_000);
      };

      // At 80% of the cap the main loop runs on the small model, with no escalation.
      const models = modelsFor(budget.status(), cfg);
      const startedAt = Date.now();
      const startState = (() => { const s = freshState(); return s ? eventState(s) : null; })();
      log(`instruction ${row.id} started (${wake}, ${models.model})`);
      if (sup.status() === 'in_game') frames.start();
      void card?.instructionStarted();
      const onProgress = (line: string) => {
        lines.push(line); step = line; scheduleEdit();
        const sc = scriptFromProgress(line);
        if (sc !== undefined) script = sc;
      };
      backstop = setTimeout(() => { log(`instruction ${row.id} passed its time limit: stopped`); abort.abort('time_cap'); }, cfg.maxInstructionMs + TIME_CAP_GRACE_MS);
      // A trigger wake (low HP, death) starts on the stronger model when there is one.
      const result: InstructionResult = await runInstruction(deps(onProgress, models), row.text, row.user, abort.signal, wake, { escalateFromStart: wake === 'trigger' })
        .catch(err => ({ summary: `Error: ${errText(err)}`, turns: 0, usd: 0, model: models.model, escalated: false, stopReason: 'error' as const, lastFrame: null }));
      cur.agent = false;
      clearTimeout(backstop);
      script = null;
      if (editTimer) clearTimeout(editTimer);
      log(`instruction ${row.id} ended: ${result.stopReason}, ${result.turns} turns, $${result.usd.toFixed(3)}${result.escalated ? `, escalated to ${result.model}` : ''}`);
      // The bot stops: the row goes back to waiting, and runs again at the next start. A clean stop
      // does not count as a crash restart. No Done edit and no receipt event.
      // Only when the shutdown really cut the loop: a request that ended by itself must not run twice.
      if (abort.signal.reason === 'shutdown' && result.stopReason === 'aborted') {
        try { db.requeueAfterShutdown(row.id); } catch { /* the row stays running: recovery requeues it */ }
        log(`instruction ${row.id} runs again after the restart`);
        return;
      }
      db.finishInstruction(row.id, result.stopReason === 'aborted' ? 'stopped' : 'done', result.summary.slice(0, 2_000), result.usd);

      const endState = (() => { const s = freshState(); return s ? eventState(s) : null; })();
      const ended = endedOf(result.stopReason);
      lastReceipt = buildReceipt({
        by: wake === 'instruction' ? row.user : `${wake} wake`, ended, instruction: row.text, summary: result.summary, turns: result.turns, costUsd: result.usd,
        durationMs: Date.now() - startedAt, changes: receiptChanges(startState, endState),
      }, clean);
      // One picture: the receipt card holds the game view, the summary and the changes. A frame
      // that is too large for the card goes to Discord as its own picture.
      const files: AttachmentBuilder[] = [];
      const shot = (await frame()) ?? result.lastFrame;
      const view = shot && isCardFrame(shot) ? shot : null;
      const receiptPng = cfg.cards ? await draw({ kind: 'instruction_done', instruction: row.text, outcome: result.summary }, view).catch(err => { log(`receipt card not drawn: ${errText(err)}`); return null; }) : null;
      if (receiptPng) files.push(new AttachmentBuilder(asBuffer(receiptPng), { name: 'receipt.png' }));
      const png = receiptPng && view ? null : shot;
      if (png) files.push(new AttachmentBuilder(asBuffer(png), { name: 'frame.png' }));
      // A show request ("show bank") also gets the card that it asks for, drawn from the state that
      // the instruction just saw.
      const showKind = cfg.cards && wake === 'instruction' && ended === 'done' ? showCardKind(row.text) : null;
      const shown = showKind ? infoCard(showKind) : null;
      if (showKind && !shown) log(`${showKind} card: no data to draw`);
      if (shown) {
        const card = await link.drawCard(shown.req.kind, shown.req.data as never).catch(err => { log(`${shown.req.kind} card not drawn: ${errText(err)}`); return null; });
        if (card) files.push(new AttachmentBuilder(asBuffer(card), { name: `${shown.req.kind}.png` }));
      }
      frames.stop();
      const b = budget.status();
      const period = `$${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} spent this period`;
      // The card shows the summary, the turns and the cost. The text keeps the summary when there
      // is no card, when the card cut it, or when the instruction did not end normally.
      const fullOnCard = receiptPng !== null && ended === 'done' && clean(result.summary).length <= RECEIPT_SUMMARY_MAX;
      const head = `**${ended === 'done' ? 'Done' : ended === 'stopped' ? 'Stopped' : 'Failed'}** (${from}): ${row.text}`;
      const text = fullOnCard
        ? `${head}\n-# ${period}`
        : `${head}\n${result.summary}\n-# ${result.turns} turns, $${result.usd.toFixed(2)} · ${period}`;
      const done = { content: clean(text), components: [], files, allowedMentions: { parse: [] as [] } };
      await pendingEdit;
      if (msg) {
        await msg.edit(done).catch(err => (cardIsGone(err) ? ch.send(done).catch(() => {}) : log(`edit failed: ${errText(err)}`)));
      } else {
        await ch.send(done).catch(() => {});
      }
      emit(receiptEvent(row.text, `${result.stopReason}: ${result.summary}`, clean), true, wake === 'instruction' ? row.user : undefined);
    } finally {
      // Also when a database or Discord call above throws: the queue must go on.
      if (backstop) clearTimeout(backstop);
      if (editTimer) clearTimeout(editTimer);
      script = null;
      current = null;
      step = null;
      if (!stopping) {
        void card?.instructionEnded();
        runNext();
      }
    }
  }

  // One call to the small model. It counts in the spend like every other call.
  // Each user can make the small model sort at most 10 messages a minute.
  const classifyLimit = createRateLimit(10, 60_000);
  const SMALL_TIMEOUT_MS = 30_000;

  async function small(prompt: string, maxTokens = 2_000): Promise<string> {
    const r = await sh.anthropic.messages.create({
      model: cfg.smallModel,
      max_tokens: maxTokens,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: prompt }],
    }, { signal: AbortSignal.timeout(SMALL_TIMEOUT_MS) });
    budget.add(r.model ?? cfg.smallModel, r.usage, { instructionId: null });
    if (r.stop_reason === 'refusal') return '';
    return r.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n').trim();
  }

  // Keeps the bank, the exchange, the shop and the trade while their window is open. It writes only
  // on a change, because a state comes several times a second.
  type SeenKey = 'bank' | 'ge' | 'shop' | 'trade';
  const lastSeenJson: Record<SeenKey, string> = { bank: '', ge: '', shop: '', trade: '' };
  function rememberSeen(s: InfoState): void {
    const parts: [SeenKey, unknown][] = [['bank', bankSeen(s)], ['ge', geSeen(s)], ['shop', shopSeen(s)], ['trade', tradeSeen(s)]];
    for (const [key, value] of parts) {
      if (!value) continue;
      const json = JSON.stringify(value);
      if (json === lastSeenJson[key]) continue;
      lastSeenJson[key] = json;
      try { db.setSeen(g.name, key, value); } catch (err) { log(`${key} not saved: ${errText(err)}`); }
    }
  }

  // The card for a question about the account, and the facts behind it for the answer. Null when
  // the question asks for no card, or the bot has no data for it (no fresh state, bank never seen).
  function infoCard(kind: InfoKind): { req: CardRequest; facts: string } | null {
    // Saved data from an older version can have another shape. No card is better than a lost reply.
    try { return infoCardOf(kind); } catch (err) { log(`${kind} card data failed: ${errText(err)}`); return null; }
  }

  function infoCardOf(kind: InfoKind): { req: CardRequest; facts: string } | null {
    const now = Date.now();
    const saved = <T,>(key: SeenKey) => db.getSeen<T>(g.name, key);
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
      const s = freshState() as unknown as InfoState | null;
      if (!s) return null;
      if (kind === 'equipment') req = { kind, data: equipmentData(s) };
      else if (kind === 'inventory') req = { kind, data: inventoryData(s) };
      else if (kind === 'skills') req = { kind, data: skillsData(s) };
      else if (kind === 'nearby') {
        const d = nearbyData(s);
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
      }
      else { const p = prayerData(s); if (p) req = { kind, data: p }; }
    }
    if (!req) return null;
    return { req, facts: facts || `${kind}: ${JSON.stringify(req.data)}` };
  }

  // A question gets a short answer at once, from the status, the game state and a search of the
  // knowledge pack, with no job.

  async function answerQuestion(author: string, text: string, history: ChannelLine[], extra = ''): Promise<string> {
    let knowledge = '';
    try { knowledge = searchKnowledge(sh.knowledge, text.slice(0, 1_000)); } catch (err) { log(`knowledge search failed: ${errText(err)}`); }
    const prompt = questionPrompt({ status: statusText(), extra, knowledge, history, author, text });
    try {
      return (await small(prompt, 4_000)) || 'Sorry, I could not answer that.';
    } catch (err) {
      log(`answer failed: ${errText(err)}`);
      return 'Sorry, I could not answer that right now.';
    }
  }

  function statusText(): string {
    const waiting = db.listQueue(g.name).filter(r => r.status === 'waiting');
    const timers = db.listTimers(g.name);
    const b = budget.status();
    const capLine = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const nowText = capLine(clean(current ? current.row.text : 'nothing'), 180);
    const goalText = goal ? ` (goal: ${capLine(clean(goal), 120)})` : '';
    const queueText = waiting.length
      ? capLine(waiting.map((w, i) => `${i + 1}. ${clean(w.text).replace(/\s+/g, ' ')}`).join(' | '), 350)
      : 'empty';
    const timerText = timers.length
      ? capLine(timers.map(t => `${new Date(t.due).toISOString().slice(11, 16)} UTC ${clean(t.note).replace(/\s+/g, ' ')}`).join(' | '), 250)
      : 'none';
    const safeGameState = clean(gameState()).replace(/```/g, '`\u200b``').slice(0, 900);
    return [
      `**Now:** ${nowText}${goalText}`,
      `**Queue:** ${queueText}`,
      `**Timers:** ${timerText}`,
      `**Spend:** $${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} this period, $${b.todaySpentUsd.toFixed(2)} of $${b.dailyAllowanceUsd.toFixed(2)} today${cfg.guilds.length > 1 ? `, all servers $${b.globalSpentUsd.toFixed(2)} of $${b.globalCapUsd.toFixed(2)}` : ''}${b.reason ? ` (${b.reason})` : b.routineOnly ? ' (budget low: small model only)' : ''}`,
      '```', safeGameState, '```',
    ].join('\n');
  }

  // A thumbs-up on the message of a waiting request moves it up one place. The role check applies.
  const votes = new QueueVotes({
    requestFor: messageId => db.waitingByMessage(g.name, messageId),
    mayTalk: async userId => {
      if (!g.allowedRoleId) return true;
      const member = await channel?.guild.members.fetch({ user: userId, force: true, cache: false }).catch(() => null);
      return allowed(member ?? null);
    },
    waitingOrder: () => db.waitingOrder(g.name),
    setOrder: ids => { db.setWaitingOrder(g.name, ids); void card?.update(); },
    log,
  });

  return {
    name: g.name,
    channelId: g.channelId,
    account: g.game.account.name,

    // onFatal: the channel cannot be read after all tries. main.ts exits, so systemd restarts the bot.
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
      if (!ch || ch.type !== ChannelType.GuildText) { log('ALERT the channel is not a reachable text channel: the bot takes no requests here'); return; }
      const sc = new StatusCard({ channel: cardChannel(ch), view, secrets: discordSecrets, names: allAccounts, timers: realTimers, log });
      await sc.init().catch(err => log(`status card failed: ${errText(err)}`));
      if (stopping) { sc.stop(); return; }
      card = sc;
      const silent = cfg.suppressNotifications;
      advLog = new AdventureLog({ host: logThreadHost(ch), secrets: discordSecrets, names: allAccounts, timers: realTimers, log, name: cfg.logThreadName, silent: silent ?? true });
      gallery = new Gallery({
        host: logThreadHost(ch), secrets: discordSecrets, names: allAccounts, timers: realTimers, log,
        frame: () => link.frame(), portrait: () => link.portrait(), name: cfg.galleryThreadName, silent: silent ?? true,
        ...(cfg.milestoneLevels ? { milestoneLevels: cfg.milestoneLevels } : {}),
      });
      const skillSamples = (since: number): SkillSample[] => db.snapshotsSince<WakeState>(g.name, since)
        .filter(s => s.state && typeof s.state.skills === 'object' && s.state.skills !== null)
        .map(s => ({ time: s.time, skills: s.state.skills }));
      posts = new MainPosts({
        channel: postChannel(ch), secrets: discordSecrets, names: allAccounts, timers: realTimers, log,
        maxPerHour: cfg.postsPerHour, recapHourUtc: cfg.recapHourUtc, ...(cfg.milestoneLevels ? { milestoneLevels: cfg.milestoneLevels } : {}), spendSince: guildSpendSince,
        eventsSince: since => db.eventsSince(g.name, since),
        xpGainedSince: since => xpGains(skillSamples(since)),
        xpSamplesSince: skillSamples,
        ...(cfg.cards ? { draw, drawChart: (d: XpChartCard) => link.drawCard('xp_chart', d) } : {}),
        portrait: () => link.portrait(),
        silent: silent ?? false,
      });
      posts.start();
      // Last: runNext() and the other users of `channel` need the card, the log and the posts.
      channel = ch;
      runNext();
    },

    // Called every few seconds by main.ts.
    tick(): void {
      if (stopping) return;
      const now = Date.now();
      const state = freshState();
      const inGame = sup.status() === 'in_game';
      const ws = inGame ? wakeState(state) : null;
      if (ws && now - lastSnapshotAt >= SNAPSHOT_MS) { db.addSnapshot(g.name, ws); lastSnapshotAt = now; }
      const tab = sup.status();
      if (tab !== lastTab) {
        // A refused login stops the reloads in gamelink. The bot does not retry; the server log has the alert.
        if (tab === 'login_refused') log(`ALERT game login refused: ${link.tabReason() ?? 'no reason given'}. Fix the account settings and restart gamelink.`);
        lastTab = tab;
        void card?.update();
      }
      const es = inGame && state ? eventState(state) : null;
      if (es && state) {
        itemIds.learn(state.inventory);
        if (state.equipment) itemIds.learn(state.equipment);
        rememberSeen(state as unknown as InfoState);
        for (const e of enrichDeaths(diffStates(prevEvents, es), es, guessKiller(state))) emit(e);
        prevEvents = es;
      }
      const actions = sh.wakes.tick({
        guild: g.name, now, state: ws,
        instructionRunning: current?.agent === true,
        jobRunning: runner.isRunning(),
        jobId: runner.currentJobId(),
        hasWaiting: db.countWaiting(g.name) > 0,
        dueTimers: db.dueTimers(g.name, now).map(t => ({ id: t.id, note: t.note })),
        budgetOk: budget.status().canWake,
        lastReviewAt: db.lastWakeAt(g.name, 'review'),
      });
      for (const a of actions) {
        if (a.type === 'abort_job') { log(`job stopped: ${a.reason}`); current?.job?.abort(a.reason); }
        // The events diff (src/events/diff.ts) already reports a death: keep one line per death.
        else if (a.type === 'event') { if (a.event !== 'death') { db.addEvent(g.name, a.event, a.text); advLog?.add(a.text); } }
        else if (a.type === 'wake') {
          if (a.timerId !== undefined) {
            if (db.fireTimer(a.timerId, g.name, a.user, a.text) !== null) log(`${a.kind} wake queued`);
          } else {
            db.enqueueInstruction(g.name, a.user, a.text, a.kind, {
              priority: a.kind === 'trigger' && (a.trigger === 'death' || a.trigger === 'low_hp'),
            });
            log(`${a.kind} wake queued`);
          }
        }
      }
      if (current && inGame && !frames.active) frames.start();
      if ((!current || !inGame) && frames.active) frames.stop();
      void runNext();
    },

    // Every message of the channel comes here. A small model decides if it talks to the bot.
    // loadHistory reads the lines before the message from Discord. It runs only after the cheap
    // checks, so a member without the role or a fast sender costs no Discord request.
    async onMessage(message: Message, text: string, direct: boolean, loadHistory: () => Promise<ChannelLine[]>, botName: string): Promise<void> {
      if (stopping) return;
      const reply = (content: string, files: AttachmentBuilder[] = []) => message.reply({ content: clean(content), files, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
      // attach() did not finish: nothing can run, so take no request.
      if (!channel) {
        if (direct) await reply('I am not ready in this channel. The server log has the reason.');
        return;
      }
      // The role check comes before any model call, so a member without the role costs nothing.
      if (!allowed(message.member)) {
        if (direct) await reply('You do not have the role that can talk to me.');
        return;
      }
      if (budget.overCap()) {
        // A direct plain stop still ends a running job even when the cap is reached (no AI call).
        if (direct && isPlainStop(text)) {
          if (!current?.agent) { await reply('I am not doing anything right now.'); return; }
          current.abort.abort('user');
          await reply('Okay, I am stopping what I was doing.');
          return;
        }
        if (direct) await reply('My monthly spend cap is reached, so I cannot take new requests until it resets.');
        return;
      }
      if (!classifyLimit(message.author.id)) return;
      const history = await loadHistory();
      if (stopping) return;
      const author = message.member?.displayName ?? message.author.username;
      const addr = await classifyMessage({ botName, history, author, text, direct }, small, log);
      if (stopping) return;
      // One line per sorted message, so that a message that got no answer can be found in the journal.
      log(`message from ${author} sorted: ${addr.toBot ? addr.kind : 'not for the bot'}${addr.failed ? ' (sort failed)' : ''}`);
      if (!addr.toBot) return;
      // The model call failed: a direct plain stop word still stops; any other direct message is not
      // queued on a guess.
      if (addr.failed) {
        if (!isPlainStop(text)) { await reply('Sorry, I cannot understand messages right now. Try again in a minute.'); return; }
        addr.kind = 'stop';
      }
      if (addr.kind === 'stop') {
        // In the wrap-up (receipt, frame) the work is already over: nothing to stop.
        if (!current?.agent) { await reply('I am not doing anything right now.'); return; }
        current.abort.abort('user');
        await reply('Okay, I am stopping what I was doing.');
        return;
      }
      if (addr.kind === 'question') {
        if ('sendTyping' in message.channel) await message.channel.sendTyping().catch(() => {});
        const kind = cfg.cards ? pickInfoCard(text) : null;
        const info = kind ? infoCard(kind) : null;
        const [answer, png] = await Promise.all([
          answerQuestion(author, text, history, info?.facts.slice(0, 6_000) ?? ''),
          info ? link.drawCard(info.req.kind, info.req.data as never).catch(err => { log(`${info.req.kind} card not drawn: ${errText(err)}`); return null; }) : Promise.resolve(null),
        ]);
        if (stopping) return;
        await reply(answer, png ? [new AttachmentBuilder(asBuffer(png), { name: `${info!.req.kind}.png` })] : []);
        return;
      }
      const ok = admit(message.author.id, text, db.countWaiting(g.name));
      if (!ok.ok) { await reply(ADMIT_TEXT[ok.reason]); return; }
      const id = db.enqueueInstruction(g.name, message.member?.displayName ?? message.author.username, ok.text);
      db.setMessageId(id, message.id);
      await message.react(current ? '⏳' : '✅').catch(() => {});
      void card?.update();
      void runNext();
    },

    async onReaction(input: ReactionInput): Promise<void> {
      if (stopping) return;
      if (await votes.onReaction(input)) log('a queue vote moved a request up one place');
    },

    async onButton(interaction: ButtonInteraction): Promise<void> {
      if (interaction.customId === STATUS_ID) {
        if (!allowed(interaction.member as GuildMember | { roles: string[] } | null)) {
          await interaction.reply({ content: 'You do not have the role that can see the status.', ephemeral: true }).catch(() => {});
          return;
        }
        await interaction.reply({ content: clean(statusText()), ephemeral: true, allowedMentions: { parse: [] } }).catch(() => {});
        return;
      }
    },

    // Draws the status card again now, for example after the game revision changed.
    refreshCard(): void { void card?.update(); },

    async stop(): Promise<void> {
      if (stopping) return;
      stopping = true;
      current?.abort.abort('shutdown');
      // Wait for the instruction (and its job child) to end, at most STOP_WAIT_MS.
      const running = inFlight;
      if (running) {
        let t: ReturnType<typeof setTimeout> | undefined;
        const ended = await Promise.race([running.then(() => true), new Promise<false>(r => { t = setTimeout(() => r(false), STOP_WAIT_MS); })]);
        clearTimeout(t);
        if (!ended) log('the instruction did not end in time; it runs again after the restart');
      }
      frames.stop();
      card?.stop();
      await posts?.flushLevels().catch(() => false);
      posts?.stop();
      await advLog?.drain().catch(() => {});
      advLog?.stop();
      await link.close();
    },
  };
}
