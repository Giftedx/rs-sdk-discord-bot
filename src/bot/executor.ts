// Per-guild instruction queue runner: claims the next waiting row, drives runInstruction(),
// updates the Discord progress message, renders the receipt/show cards, and handles shutdown requeue.
import type Anthropic from '@anthropic-ai/sdk';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, type TextChannel } from 'discord.js';
import type { KnowledgeChunk, KnowledgePack } from '../agent/knowledge';
import { runInstruction, type AgentDeps, type AgentJobResult, type InstructionResult } from '../agent/loop';
import type { Store } from '../agent/store';
import type { JobRunner } from '../box/job-runner';
import { isCardFrame } from '../cards/templates';
import type { CardSubject } from '../discord/posts';
import { cardIsGone, type StatusCard } from '../discord/status-card';
import { compactState as eventState, type GameEvent } from '../events/diff';
import { FRAME_FRESH_MS, type GuildLink } from '../gamelink/link';
import type { Budget, BudgetStatus } from '../orchestrator/budget';
import { modelsFor } from '../orchestrator/budget';
import type { InstructionRow, OrchestratorDb } from '../orchestrator/db';
import { WAKE_KINDS, type WakeKind } from '../orchestrator/wakes';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { BotConfig, GuildConfig } from './config';
import {
  buildReceipt, capCodePoints, endedOf, jobSignal, receiptChanges, receiptEvent, RECEIPT_SUMMARY_MAX,
  scriptFromProgress, tabLine, wakeContextText, type CardRequest, type createKeyedLock, type createSemaphore, type Receipt,
} from './helpers';
import { showCardKind, type InfoKind, type InfoState } from './info-cards';

const TURN_TIMEOUT_MS = 5 * 60_000;
const TIME_CAP_GRACE_MS = 5 * 60_000;
const STOP_WAIT_MS = 8_000;
const HEADER_TEXT_MAX = 250;
const MAX_RECEIPT_NEWLINES = 11;

export const STOP_BTN_PREFIX = 'stop_current:';

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const capHeaderText = (s: string, max = HEADER_TEXT_MAX): string =>
  capCodePoints(s.replace(/\s+/g, ' ').trim(), max);

const totalSkillXp = (s: BotWorldState | null): number => {
  if (!s?.skills) return 0;
  let sum = 0;
  for (const k of s.skills) {
    if (typeof k.experience === 'number' && Number.isFinite(k.experience) && k.experience > 0) sum += k.experience;
  }
  return sum;
};

export interface RunningInstruction {
  row: InstructionRow;
  abort: AbortController;
  job: ReturnType<typeof jobSignal> | null;
  agent: boolean;
  framesStopped: boolean;
  requeuedByShutdown: boolean;
  startedAt: number;
}

export interface GuildExecutorOptions {
  cfg: BotConfig;
  guildCfg: GuildConfig;
  splitMode: boolean;
  db: OrchestratorDb;
  budget: Budget;
  runner: JobRunner;
  link: GuildLink;
  anthropic: Anthropic;
  store: Store;
  knowledge: KnowledgeChunk[] | KnowledgePack;
  apiReference: string;
  withLock: ReturnType<typeof createKeyedLock>;
  cardSemaphore?: ReturnType<typeof createSemaphore>;
  freshState: () => BotWorldState | null;
  gameState: () => string;
  rememberSeen: (s: InfoState) => void;
  infoCard: (kind: InfoKind) => { req: CardRequest; facts: string } | null;
  draw: (subject: CardSubject, frame?: Uint8Array | 'latest' | null) => Promise<Uint8Array | null>;
  emit: (e: GameEvent, ownMessage?: boolean, requester?: string) => void;
  clean: (text: string) => string;
  log: (line: string) => void;
  getChannel: () => TextChannel | null;
  getCard: () => StatusCard | null;
  getGoal: () => string | null;
  setGoal: (text: string) => void;
  setStep: (text: string | null) => void;
  setScript: (name: string | null) => void;
  setLastReceipt: (r: Receipt) => void;
  addAdvLog: (text: string) => void;
  consumeAlerts?: () => string[];
  clearAlerts?: () => void;
  isStopping: () => boolean;
  stopWaitMs?: number;
}

export function createGuildExecutor(opts: GuildExecutorOptions) {
  const { cfg, guildCfg, db, budget, runner, link, clean, log } = opts;
  let current: RunningInstruction | null = null;
  let inFlight: Promise<void> | null = null;

  function wakeContext(ctxOpts?: { includeQueue?: boolean }): string {
    const s = opts.freshState();
    const p = s?.player;
    return wakeContextText({
      goal: opts.getGoal(),
      queue: db.listQueue(guildCfg.name).filter(r => r.status === 'waiting').map(r => r.text),
      includeQueue: ctxOpts?.includeQueue ?? true,
      timers: db.listTimers(guildCfg.name),
      tab: tabLine(link.tabStatus(), link.tabReason()),
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      position: p ? { x: p.worldX, z: p.worldZ, plane: p.level } : null,
      inventoryUsed: s ? s.inventory.length : null,
      routineOnly: budget.status().routineOnly,
    });
  }

  const telemetryStore: Store = {
    ...opts.store,
    listScripts() {
      const base = opts.store.listScripts();
      let statsMap = new Map<string, ReturnType<OrchestratorDb['listScriptStats']>[number]>();
      try {
        statsMap = new Map(db.listScriptStats(guildCfg.name).map(s => [s.name, s]));
      } catch {
        return base;
      }
      return base.map(item => {
        const st = statsMap.get(item.name);
        if (!st || st.runs <= 0) return item;
        const rate = Math.round((st.successes / st.runs) * 100);
        const avgS = Math.round(st.totalMs / st.runs / 1000);
        const suffix = `[${st.successes}/${st.runs} ok (${rate}%), avg ${avgS}s${st.totalXp > 0 ? `, +${st.totalXp} xp` : ''}]`;
        return { ...item, description: item.description ? `${item.description} ${suffix}` : suffix };
      });
    },
  };

  const makeDeps = (
    onProgress: (line: string) => void,
    m: { model: string; escalationModel: string | null },
    scriptTracker: { active: string | null; startMs: number; startXp: number },
  ): AgentDeps => ({
    model: m.model,
    effort: cfg.effort,
    callModel: async (params, signal) => {
      const est = Math.min(0.05, Math.max(0.001, budget.capUsd));
      const reservation = budget.reserve?.(est);
      if (reservation === null) throw new Error('monthly spend cap reached');
      try {
        return await opts.anthropic.beta.messages.create(
          { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } as typeof params,
          { maxRetries: 0, signal: AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]) },
        );
      } finally {
        budget.release?.(reservation);
      }
    },
    runJob: async (code, timeoutMs, signal, options) => {
      const js = jobSignal(signal);
      if (current) current.job = js;
      const scriptName = scriptTracker.active;
      const startMs = scriptTracker.startMs || Date.now();
      const startXp = scriptTracker.startXp;
      let result: AgentJobResult = { exitCode: -1, output: 'The job failed.', timedOut: false, aborted: false, durationMs: 0 };
      try {
        const lockKey = cfg.boxdSocket
          ? `boxd:${cfg.boxdSocket}`
          : guildCfg.boxUser
            ? `box:${guildCfg.boxUser}`
            : `guild:${guildCfg.name}`;
        result = await opts.withLock(lockKey, async (): Promise<AgentJobResult> => {
          if (js.signal.aborted) {
            const why = js.reason();
            return { exitCode: -1, output: 'The job was stopped before it started.', timedOut: false, aborted: true, durationMs: 0, ...(why ? { stopReason: why } : {}) };
          }
          const r = await runner.run(code, timeoutMs, js.signal, options);
          const why = js.reason();
          return why ? { ...r, stopReason: why } : r;
        }, js.signal);
        return result;
      } finally {
        if (current) current.job = null;
        if (scriptName) {
          scriptTracker.active = null;
          const ok = !result.aborted && !result.timedOut && result.exitCode === 0;
          const durationMs = result.durationMs > 0 ? result.durationMs : Math.max(0, Date.now() - startMs);
          const xpGained = Math.max(0, totalSkillXp(opts.freshState()) - startXp);
          try {
            db.recordScriptRun(guildCfg.name, scriptName, { ok, durationMs, xpGained });
          } catch { /* ignore telemetry errors */ }
        }
      }
    },
    store: telemetryStore,
    knowledge: opts.knowledge,
    apiReference: opts.apiReference,
    gameState: opts.gameState,
    frame: () => link.frame(),
    spend: budget,
    maxTurns: cfg.maxTurns,
    maxInstructionUsd: cfg.maxInstructionUsd,
    maxInstructionMs: cfg.maxInstructionMs,
    maxJobMin: cfg.maxJobMin,
    wakeContext,
    onProgress,
    canEscalate: () => !budget.status().routineOnly,
    ...(opts.consumeAlerts ? { consumeAlerts: opts.consumeAlerts } : {}),
    setTimer: (minutes, note) => {
      if (db.listTimers(guildCfg.name).length >= 10) throw new Error('at most 10 pending timers per guild');
      db.addTimer(guildCfg.name, Date.now() + minutes * 60_000, note);
      log(`timer set for ${minutes} min`);
    },
    listTimers: () => db.listTimers(guildCfg.name).map(t => ({ id: t.id, atMs: t.due, note: t.note })),
    cancelTimer: id => {
      const n = typeof id === 'number' ? id : Number(id);
      if (!Number.isInteger(n) || n <= 0) return false;
      const ok = db.deleteTimerForGuild(guildCfg.name, n);
      if (ok) log(`timer ${n} cancelled`);
      return ok;
    },
    post: text => { opts.addAdvLog(text); },
    setGoal: text => { opts.setGoal(text); void opts.getCard()?.update(); },
    ...(m.escalationModel ? { escalationModel: m.escalationModel } : {}),
  });

  function runNext(budgetSnap?: BudgetStatus): void {
    const ch = opts.getChannel();
    const overCap = budgetSnap ? budgetSnap.blocked === 'month_cap' : budget.overCap();
    if (opts.isStopping() || current || !ch || db.isPaused(guildCfg.name) || overCap) return;
    const row = db.nextWaiting(guildCfg.name);
    if (!row || !db.startInstruction(row.id)) return;
    const p: Promise<void> = runOne(row, ch)
      .catch(err => {
        log(`instruction ${row.id} failed: ${errText(err)}`);
        if (!opts.isStopping()) {
          try { db.finishInstruction(row.id, 'stopped', `Error: ${errText(err)}`.slice(0, 2_000), 0); } catch { /* db is gone */ }
        }
      })
      .finally(() => { if (inFlight === p) inFlight = null; });
    inFlight = p;
  }

  async function runOne(row: InstructionRow, ch: TextChannel): Promise<void> {
    const abort = new AbortController();
    const startedAt = Date.now();
    const cur: RunningInstruction = {
      row,
      abort,
      job: null,
      agent: true,
      framesStopped: false,
      requeuedByShutdown: false,
      startedAt,
    };
    current = cur;
    opts.clearAlerts?.();
    let backstop: ReturnType<typeof setTimeout> | null = null;
    let editTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const wake = (WAKE_KINDS as readonly string[]).includes(row.wake) ? (row.wake as WakeKind) : 'instruction';
      opts.setStep(null);

      const lines: string[] = [];
      const from = wake === 'instruction' ? `from ${row.user}` : `${wake} wake`;
      const safeRowText = capHeaderText(clean(row.text));
      const header = `**Working on** (${from}): ${safeRowText}`;
      const body = () => clean(`${header}\n${lines.slice(-8).map(l => `- ${l}`).join('\n')}`);
      const stopComponents = [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${STOP_BTN_PREFIX}${row.id}`)
            .setLabel('Stop')
            .setStyle(ButtonStyle.Danger),
        ),
      ];
      const msg = await ch.send({ content: body(), components: stopComponents, allowedMentions: { parse: [] } })
        .catch(err => { log(`send failed: ${errText(err)}`); return null; });
      if (opts.isStopping() || abort.signal.aborted) {
        if (abort.signal.reason === 'shutdown' || opts.isStopping()) {
          if (!cur.requeuedByShutdown) {
            cur.requeuedByShutdown = true;
            try { db.requeueAfterShutdown(row.id); } catch { /* recovery requeues it */ }
          }
        } else {
          db.finishInstruction(row.id, 'stopped', 'Stopped before start.', 0);
          if (msg) {
            await msg.edit({
              content: clean(`**Stopped** (${from}): ${safeRowText}\nStopped before start.`),
              components: [],
              allowedMentions: { parse: [] },
            }).catch(() => {});
          }
        }
        return;
      }

      let pendingEdit: Promise<unknown> = Promise.resolve();
      const scheduleEdit = () => {
        if (editTimer || !msg || opts.isStopping()) return;
        editTimer = setTimeout(() => {
          editTimer = null;
          if (opts.isStopping()) return;
          pendingEdit = msg.edit({ content: body(), allowedMentions: { parse: [] } }).catch(() => {});
        }, 3_000);
      };

      const models = modelsFor(budget.status(), cfg);
      const startState = (() => { const s = opts.freshState(); return s ? eventState(s) : null; })();
      log(`instruction ${row.id} started (${wake}, ${models.model})`);
      if (link.tabStatus() === 'in_game') link.startFrames();
      void opts.getCard()?.instructionStarted();

      const scriptTracker = { active: null as string | null, startMs: 0, startXp: 0 };
      const onProgress = (line: string) => {
        lines.push(line);
        opts.setStep(line);
        scheduleEdit();
        const sc = scriptFromProgress(line);
        if (sc !== undefined) {
          opts.setScript(sc);
          if (typeof sc === 'string') {
            scriptTracker.active = sc;
            scriptTracker.startMs = Date.now();
            scriptTracker.startXp = totalSkillXp(opts.freshState());
          } else {
            scriptTracker.active = null;
          }
        }
      };
      backstop = setTimeout(() => { log(`instruction ${row.id} passed its time limit: stopped`); abort.abort('time_cap'); }, cfg.maxInstructionMs + TIME_CAP_GRACE_MS);

      const result: InstructionResult = await runInstruction(makeDeps(onProgress, models, scriptTracker), row.text, row.user, abort.signal, wake, { escalateFromStart: wake === 'trigger_urgent' })
        .catch(err => ({ summary: `Error: ${errText(err)}`, turns: 0, usd: 0, model: models.model, escalated: false, stopReason: 'error' as const, lastFrame: null }));

      cur.agent = false;
      clearTimeout(backstop);
      opts.setScript(null);
      if (editTimer) clearTimeout(editTimer);
      log(`instruction ${row.id} ended: ${result.stopReason}, ${result.turns} turns, $${result.usd.toFixed(3)}${result.escalated ? `, escalated to ${result.model}` : ''}`);

      if (cur.requeuedByShutdown) return;
      if (opts.isStopping() || (abort.signal.reason === 'shutdown' && result.stopReason === 'aborted')) {
        cur.requeuedByShutdown = true;
        try { db.requeueAfterShutdown(row.id); } catch { /* recovery requeues it */ }
        log(`instruction ${row.id} runs again after the restart`);
        return;
      }
      db.finishInstruction(row.id, result.stopReason === 'aborted' ? 'stopped' : 'done', result.summary.slice(0, 2_000), result.usd);

      const fresh = opts.freshState();
      if (fresh) opts.rememberSeen(fresh as unknown as InfoState);
      const endState = fresh ? eventState(fresh) : null;
      const ended = endedOf(result.stopReason);
      opts.setLastReceipt(buildReceipt({
        by: wake === 'instruction' ? row.user : `${wake} wake`,
        ended,
        instruction: row.text,
        summary: result.summary,
        turns: result.turns,
        costUsd: result.usd,
        durationMs: Date.now() - startedAt,
        changes: receiptChanges(startState, endState),
      }, clean));

      if (opts.isStopping()) return;

      // O5 + O6: Stop frame polling before rendering cards; in split mode use frame: 'latest' when fresh
      // so PNG bytes do not round-trip through the bot process.
      const files: AttachmentBuilder[] = [];
      const latest = link.latestFrame();
      const latestValid = latest && Date.now() - latest.at < FRAME_FRESH_MS && isCardFrame(latest.png) ? latest.png : null;
      let shot: Uint8Array | null = null;
      let receiptPng: Uint8Array | null = null;
      let viewEmbedded = false;

      const receiptSubject: CardSubject = { kind: 'instruction_done', instruction: row.text, outcome: result.summary };
      if (cfg.cards && opts.splitMode && latestValid) {
        cur.framesStopped = true;
        link.stopFrames();
        receiptPng = await opts.draw(receiptSubject, 'latest').catch(err => { log(`receipt card not drawn: ${errText(err)}`); return null; });
        if (receiptPng) {
          viewEmbedded = true;
        } else {
          shot = latestValid ?? (await link.frame()) ?? result.lastFrame;
        }
      } else {
        shot = (await link.frame()) ?? result.lastFrame;
        cur.framesStopped = true;
        link.stopFrames();
        const view = shot && isCardFrame(shot) ? shot : null;
        if (cfg.cards) {
          receiptPng = await opts.draw(receiptSubject, view).catch(err => { log(`receipt card not drawn: ${errText(err)}`); return null; });
          if (receiptPng && view) viewEmbedded = true;
        }
      }

      if (opts.isStopping()) return;

      if (receiptPng) files.push(new AttachmentBuilder(asBuffer(receiptPng), { name: 'receipt.png' }));
      if (!viewEmbedded && shot) files.push(new AttachmentBuilder(asBuffer(shot), { name: 'frame.png' }));

      const showKind = cfg.cards && wake === 'instruction' && ended === 'done' ? showCardKind(row.text) : null;
      const shown = showKind ? opts.infoCard(showKind) : null;
      if (showKind && !shown) log(`${showKind} card: no data to draw`);
      if (shown && !opts.isStopping()) {
        const drawFn = () => link.drawCard(shown.req.kind, shown.req.data as never);
        const infoPng = await (opts.cardSemaphore ? opts.cardSemaphore.acquire(drawFn) : drawFn())
          .catch(err => { log(`${shown.req.kind} card not drawn: ${errText(err)}`); return null; });
        if (infoPng) files.push(new AttachmentBuilder(asBuffer(infoPng), { name: `${shown.req.kind}.png` }));
      }

      if (opts.isStopping()) return;

      const b = budget.status();
      const period = `$${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} spent this period`;
      const cleanedSummary = clean(result.summary);
      const newlineCount = (cleanedSummary.match(/\n/g) ?? []).length;
      const fullOnCard = receiptPng !== null && ended === 'done' && cleanedSummary.length <= RECEIPT_SUMMARY_MAX && newlineCount <= MAX_RECEIPT_NEWLINES;
      const head = `**${ended === 'done' ? 'Done' : ended === 'stopped' ? 'Stopped' : 'Failed'}** (${from}): ${safeRowText}`;
      const text = fullOnCard
        ? `${head}\n-# ${period}`
        : `${head}\n${result.summary}\n-# ${result.turns} turns, $${result.usd.toFixed(2)} · ${period}`;
      const done = { content: clean(text), components: [], files, allowedMentions: { parse: [] as [] } };
      await pendingEdit;
      if (opts.isStopping()) return;
      if (msg) {
        await msg.edit(done).catch(err => (cardIsGone(err) ? ch.send(done).catch(() => {}) : log(`edit failed: ${errText(err)}`)));
      } else {
        await ch.send(done).catch(() => {});
      }
      opts.emit(receiptEvent(row.text, `${result.stopReason}: ${result.summary}`, clean), true, wake === 'instruction' ? row.user : undefined);
    } finally {
      if (backstop) clearTimeout(backstop);
      if (editTimer) clearTimeout(editTimer);
      if (link.framesActive()) link.stopFrames();
      opts.clearAlerts?.();
      opts.setScript(null);
      current = null;
      opts.setStep(null);
      if (!opts.isStopping()) {
        void opts.getCard()?.instructionEnded();
        runNext();
      }
    }
  }

  async function stopRunning(): Promise<void> {
    current?.abort.abort('shutdown');
    const running = inFlight;
    if (!running) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([running.then(() => true), new Promise<false>(r => { t = setTimeout(() => r(false), opts.stopWaitMs ?? STOP_WAIT_MS); })]);
    clearTimeout(t);
    if (!ended) {
      log('the instruction did not end in time; it runs again after the restart');
      if (current?.agent && !current.requeuedByShutdown) {
        current.requeuedByShutdown = true;
        try { db.requeueAfterShutdown(current.row.id); } catch { /* recovery requeues it */ }
      }
    }
  }

  return {
    current: () => current,
    runNext,
    stopRunning,
  };
}
