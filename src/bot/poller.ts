// Per-guild state polling tick: state snapshots, event diffing, death-frame preservation,
// seen-window tracking, wake scheduling, and frame capture lifecycle.
import { compactState as eventState, diffStates, guessKiller, type CompactState as EventState, type GameEvent } from '../events/diff';
import type { Budget, BudgetStatus } from '../orchestrator/budget';
import type { OrchestratorDb } from '../orchestrator/db';
import { compactState as wakeState, type WakeScheduler } from '../orchestrator/wakes';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { createDeathEnricher } from './helpers';
import type { InfoState } from './info-cards';

const SNAPSHOT_MS = 30_000;

export interface GuildPollerOptions {
  guildName: string;
  db: OrchestratorDb;
  wakes: WakeScheduler;
  budget: Budget;
  runner: { isRunning(): boolean; currentJobId(): number | null };
  notesReviewHourUtc: number | null;
  freshState: () => BotWorldState | null;
  tabStatus: () => string;
  tabReason: () => string | null;
  frames: { readonly active: boolean; start(): void; stop(): void };
  captureDeathFrame: () => Promise<Uint8Array | null>;
  itemIds: { learn(items: readonly { id: number; name: string }[]): void };
  emit: (e: GameEvent, ownMessage?: boolean, requester?: string, deathFrame?: Promise<Uint8Array | null> | null) => void;
  log: (line: string) => void;
  onTabChange: (tab: string) => void;
  isStopping: () => boolean;
  hasChannel: () => boolean;
  hasCurrent: () => boolean;
  isAgentRunning: () => boolean;
  isWrappingUp?: () => boolean;
  abortCurrentJob: (reason: string) => void;
  addWakeEvent: (event: string, text: string) => void;
  runNext: (budgetStatus?: BudgetStatus) => void;
  now?: () => number;
}

type SeenKey = 'bank' | 'ge' | 'shop' | 'trade';

export function createGuildPoller(
  opts: GuildPollerOptions,
  seenFns: {
    bankSeen: (s: InfoState) => unknown;
    geSeen: (s: InfoState) => unknown;
    shopSeen: (s: InfoState) => unknown;
    tradeSeen: (s: InfoState) => unknown;
  },
) {
  const { guildName, db, wakes, budget, runner, log } = opts;
  const nowFn = opts.now ?? Date.now;
  const enrichDeaths = createDeathEnricher();
  const lastSeenJson: Record<SeenKey, string> = { bank: '', ge: '', shop: '', trade: '' };
  let prevEvents: EventState | null = null;
  let lastSnapshotAt = 0;
  let lastTab: string | null = null;
  let pendingDeathFrame: Promise<Uint8Array | null> | null = null;

  /**
   * Saves open bank/GE/shop/trade snapshots when changed; clears lastSeenJson when a window
   * closes so reopening unchanged refreshes seen.time.
   */
  function rememberSeen(s: InfoState): void {
    const parts: [SeenKey, unknown][] = [
      ['bank', seenFns.bankSeen(s)],
      ['ge', seenFns.geSeen(s)],
      ['shop', seenFns.shopSeen(s)],
      ['trade', seenFns.tradeSeen(s)],
    ];
    for (const [key, value] of parts) {
      if (!value) {
        lastSeenJson[key] = '';
        continue;
      }
      const json = JSON.stringify(value);
      if (json === lastSeenJson[key]) continue;
      lastSeenJson[key] = json;
      try {
        db.setSeen(guildName, key, value);
      } catch (err) {
        log(`${key} not saved: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  function tick(): void {
    if (opts.isStopping()) return;
    const now = nowFn();
    const tab = opts.tabStatus();
    const inGame = tab === 'in_game';

    if (tab !== lastTab) {
      // A refused login stops reloads in gamelink. The bot does not retry; the server log has the alert.
      if (tab === 'login_refused') {
        log(`ALERT game login refused: ${opts.tabReason() ?? 'no reason given'}. Fix the account settings and restart gamelink.`);
      }
      // Clear prevEvents across logout/relogin transitions so stale pre-logout state cannot diff falsely.
      if (lastTab === 'in_game' || !inGame) prevEvents = null;
      lastTab = tab;
      opts.onTabChange(tab);
    }
    if (!inGame) prevEvents = null;

    // Wait until attach() sets the channel so early events and wakes are never dropped silently.
    if (!opts.hasChannel()) return;

    const state = opts.freshState();
    const ws = inGame ? wakeState(state) : null;
    if (ws && now - lastSnapshotAt >= SNAPSHOT_MS) {
      db.addSnapshot(guildName, ws);
      lastSnapshotAt = now;
    }

    const es = inGame && state ? eventState(state) : null;
    if (es && state) {
      opts.itemIds.learn(state.inventory);
      if (state.equipment) opts.itemIds.learn(state.equipment);
      rememberSeen(state as unknown as InfoState);
      const rawEvents = diffStates(prevEvents, es);
      const enriched = enrichDeaths(rawEvents, es, guessKiller(state));
      // When hp === 0 defers death enrichment until respawn, capture the death-moment frame now.
      if (rawEvents.some(e => e.kind === 'death') && !enriched.some(e => e.kind === 'death')) {
        pendingDeathFrame = opts.captureDeathFrame();
      }
      for (const e of enriched) {
        if (e.kind === 'death') {
          const df = pendingDeathFrame;
          pendingDeathFrame = null;
          opts.emit(e, false, undefined, df);
        } else {
          opts.emit(e);
        }
      }
      prevEvents = es;
    }

    // Share one budget.status() snapshot across wakes.tick and runNext(); skip lastWakeAt when review is off.
    const bStatus = budget.status();
    const paused = db.isPaused(guildName);
    const actions = wakes.tick({
      guild: guildName,
      now,
      state: ws,
      instructionRunning: opts.isAgentRunning(),
      jobRunning: runner.isRunning(),
      jobId: runner.currentJobId(),
      hasWaiting: db.countWaiting(guildName) > 0,
      dueTimers: db.dueTimers(guildName, now).map(t => ({ id: t.id, note: t.note })),
      budgetOk: !paused && bStatus.canWake,
      lastReviewAt: opts.notesReviewHourUtc !== null ? db.lastWakeAt(guildName, 'review') : null,
    });
    for (const a of actions) {
      if (a.type === 'abort_job') {
        log(`job stopped: ${a.reason}`);
        opts.abortCurrentJob(a.reason);
      } else if (a.type === 'event') {
        // The events diff (src/events/diff.ts) already reports a death: keep one line per death.
        if (a.event !== 'death') opts.addWakeEvent(a.event, a.text);
      } else if (a.type === 'wake') {
        if (a.timerId !== undefined) {
          if (db.fireTimer(a.timerId, guildName, a.user, a.text) !== null) log(`${a.kind} wake queued`);
        } else {
          db.enqueueInstruction(guildName, a.user, a.text, a.kind, {
            priority: a.kind === 'trigger' && (a.trigger === 'death' || a.trigger === 'low_hp'),
          });
          log(`${a.kind} wake queued`);
        }
      }
    }
    const wantFrames = opts.hasCurrent() && inGame && !(opts.isWrappingUp?.() ?? false);
    if (wantFrames && !opts.frames.active) opts.frames.start();
    if (!wantFrames && opts.frames.active) opts.frames.stop();
    opts.runNext(bStatus);
  }

  return {
    rememberSeen,
    tick,
    prevEvents: () => prevEvents,
  };
}
