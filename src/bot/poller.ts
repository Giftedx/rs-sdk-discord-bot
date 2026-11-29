// Per-guild state polling tick: state snapshots, event diffing, death-frame preservation,
// seen-window tracking, wake scheduling, and frame capture lifecycle.
import { compactState, type CompactState } from '../events/compact';
import { diffStates, guessKiller, type GameEvent } from '../events/diff';
import type { Budget, BudgetStatus } from '../orchestrator/budget';
import type { OrchestratorDb } from '../orchestrator/db';
import type { WakeScheduler } from '../orchestrator/wakes';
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
  frames: { readonly active: boolean; start(): void; stop(): void; latest?: () => { at: number; png: Uint8Array } | null };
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
  pushAlert?: (alert: string) => void;
  onBufferedFrame?: (at: number, png: Uint8Array) => void;
  runNext: (budgetStatus?: BudgetStatus) => void;
  now?: () => number;
}

type SeenKey = 'bank' | 'ge' | 'shop' | 'trade';

function bankCountMap(items: readonly { name: string; count: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) {
    if (it.count > 0 && it.name) m.set(it.name, (m.get(it.name) ?? 0) + it.count);
  }
  return m;
}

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
  let prevEvents: CompactState | null = null;
  let prevBankItems: Map<string, number> | null = null;
  let lastSnapshotAt = 0;
  let lastTab: string | null = null;
  let lastBufferedFrameAt = -1;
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

  function flushSession(canEmit: boolean): void {
    prevEvents = null;
    prevBankItems = null;
    wakes.resetSession?.(guildName);
    const flushed = enrichDeaths.flushAndReset();
    if (canEmit) {
      for (const e of flushed) {
        const df = pendingDeathFrame;
        pendingDeathFrame = null;
        opts.emit(e, false, undefined, df);
      }
    } else {
      pendingDeathFrame = null;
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
        const reason = opts.tabReason() ?? 'no reason given';
        log(`ALERT game login refused: ${reason}. Fix the account settings and restart gamelink.`);
        if (opts.hasCurrent()) opts.pushAlert?.(`Game login refused: ${reason}`);
      }
      // Clear prevEvents across logout/relogin transitions so stale pre-logout state cannot diff falsely.
      if (lastTab === 'in_game' || !inGame) flushSession(opts.hasChannel());
      lastTab = tab;
      opts.onTabChange(tab);
    } else if (!inGame) {
      flushSession(opts.hasChannel());
    }

    // Wait until attach() sets the channel so early events and wakes are never dropped silently.
    if (!opts.hasChannel()) return;

    const latest = opts.frames.latest?.();
    if (latest && latest.at !== lastBufferedFrameAt) {
      lastBufferedFrameAt = latest.at;
      opts.onBufferedFrame?.(latest.at, latest.png);
    }

    const state = opts.freshState();
    const cs = inGame && state ? compactState(state) : null;
    if (cs && now - lastSnapshotAt >= SNAPSHOT_MS) {
      db.addSnapshot(guildName, cs);
      lastSnapshotAt = now;
    }

    if (cs && state) {
      opts.itemIds.learn(state.inventory);
      if (state.equipment) opts.itemIds.learn(state.equipment);
      rememberSeen(state as unknown as InfoState);

      let bankDelta: Record<string, number> | undefined;
      if (state.bank && (state.bank.isOpen || state.bank.items.length > 0)) {
        const currBank = bankCountMap(state.bank.items);
        if (prevBankItems) {
          const delta: Record<string, number> = {};
          for (const [name, prevCount] of prevBankItems) {
            const diff = (currBank.get(name) ?? 0) - prevCount;
            if (diff < 0) delta[name] = diff;
          }
          if (Object.keys(delta).length > 0) bankDelta = delta;
        }
        prevBankItems = currBank;
      }

      const rawEvents = diffStates(prevEvents, cs, bankDelta ? { bankDelta } : undefined);
      const enriched = enrichDeaths(rawEvents, cs, guessKiller(state));
      // When hp === 0 defers death enrichment until respawn, capture the death-moment frame now.
      if (rawEvents.some(e => e.kind === 'death') && !enriched.some(e => e.kind === 'death')) {
        pendingDeathFrame = opts.captureDeathFrame();
      }
      for (const e of enriched) {
        if (e.kind === 'death') {
          const df = pendingDeathFrame;
          pendingDeathFrame = null;
          opts.emit(e, false, undefined, df);
          if (opts.hasCurrent()) {
            opts.pushAlert?.(`Player died${e.killer ? ` (killer: ${e.killer})` : ''}.`);
          }
        } else {
          opts.emit(e);
        }
      }
      prevEvents = cs;
    }

    // Share one budget.status() snapshot across wakes.tick and runNext(); skip lastWakeAt when review is off.
    const bStatus = budget.status();
    const paused = db.isPaused(guildName);
    const actions = wakes.tick({
      guild: guildName,
      now,
      state: cs,
      instructionRunning: opts.hasCurrent(),
      jobRunning: runner.isRunning(),
      jobId: runner.currentJobId(),
      hasWaiting: db.countWaiting(guildName) > 0,
      dueTimers: db.dueTimers(guildName, now).map(t => ({ id: t.id, note: t.note })),
      budgetOk: bStatus.canWake,
      paused,
      lastReviewAt: opts.notesReviewHourUtc !== null ? db.lastWakeAt(guildName, 'review') : null,
      wrappingUp: opts.isWrappingUp?.(),
    });
    for (const a of actions) {
      if (a.type === 'abort_job') {
        log(`job stopped: ${a.reason}`);
        opts.abortCurrentJob(a.reason);
        if (opts.hasCurrent()) opts.pushAlert?.(`Job stopped: ${a.reason}`);
      } else if (a.type === 'event') {
        // The events diff (src/events/diff.ts) already reports a death: keep one line per death.
        if (a.event !== 'death') opts.addWakeEvent(a.event, a.text);
        if (opts.hasCurrent() && (a.event === 'low_hp' || a.event === 'inventory_full')) {
          opts.pushAlert?.(a.text);
        }
      } else if (a.type === 'wake') {
        if (a.timerId !== undefined) {
          if (db.fireTimer(a.timerId, guildName, a.user, a.text) !== null) log(`${a.kind} wake queued`);
        } else {
          const urgent = a.kind === 'trigger' && (a.trigger === 'death' || a.trigger === 'low_hp');
          const wakeKind = urgent ? 'trigger_urgent' : a.kind;
          db.enqueueInstruction(guildName, a.user, a.text, wakeKind, { priority: urgent });
          log(`${wakeKind} wake queued`);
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
