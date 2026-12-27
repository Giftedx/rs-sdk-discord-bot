// Per-guild state polling tick: state snapshots, event diffing, death-frame preservation,
// seen-window tracking, wake scheduling, and frame capture lifecycle.
import { canConsume } from '../box/protections';
import { compactState, type CompactState } from '../events/compact';
import { createDeathEnricher, diffStates, guessKiller } from '../events/diff';
import { createQuestWatcher } from '../events/quest';
import { createPageReader } from '../events/speech';
import { createSlayerWatcher, nextSlayerTask, type SlayerEvent, type SlayerTask } from '../events/slayer';
import { goalSummary, goalTarget } from '../shared/goal';
import { errText } from '../shared/runtime';
import type { WakeEventKind } from '../orchestrator/wakes';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { GuildContext } from './guild-context';
import { isResting } from './idle-logout';
import { heldRequest } from './next-steps';
import { bankCountMap, observeBank } from './receipt';
import { bankSeen, geSeen, shopSeen, tradeSeen, type InfoState } from './info-cards';

// A snapshot row is written when the compact state differs from the last row, at most one per
// SNAPSHOT_MIN_GAP_MS, and at least one per SNAPSHOT_HEARTBEAT_MS while the tab is in the game.
// The rows are a step function: a reader takes the newest row at or before a time as the state then
// (OrchestratorDb.snapshotsSince leads with the state at its start time).
export const SNAPSHOT_MIN_GAP_MS = 30_000;
export const SNAPSHOT_HEARTBEAT_MS = 10 * 60_000;
export const IDLE_FRAME_REFRESH_MS = 60_000;

type SeenKey = 'bank' | 'ge' | 'shop' | 'trade';

/** What the adventure log says when a rule of the bot steps in. The full text is for the AI and the operator. */
const LOG_LINES: Partial<Record<WakeEventKind, string>> = {
  watchdog: '🔁 I got nowhere with that, so I stopped it.',
  low_hp: '❤️ Our health is low.',
};

/** Whether the running job can eat something from the bag. `undefined`: the game did not say what an item can do. */
function hasEdibleFood(s: BotWorldState): boolean | undefined {
  if (s.inventory.length === 0) return false;
  let hasOptionsMeta = false;
  for (const it of s.inventory) {
    if (!Array.isArray(it.optionsWithIndex)) continue;
    hasOptionsMeta = true;
    if (canConsume(it)) return true;
  }
  return hasOptionsMeta ? false : undefined;
}

function buildActivityKey(s: BotWorldState): string {
  // Combat events also include spectators' hits on nearby NPCs.
  const ownHits = (s.combatEvents ?? []).filter(ev => ev.sourceType === 'player' || ev.targetType === 'player'
    || (ev.sourceType !== 'other_player' && ev.targetType !== 'other_player'));
  const lastHitTick = ownHits.reduce(
    (max, ev) => (typeof ev.tick === 'number' && ev.tick > max ? ev.tick : max),
    -1,
  );
  const eq = (s.equipment ?? [])
    .map(e => `${e.slot}:${e.id}:${e.count}`)
    .sort()
    .join(',');
  return [
    `b${s.bank?.isOpen ? 1 : 0}`,
    `s${s.shop?.isOpen ? 1 : 0}`,
    `g${s.ge?.isOpen ? 1 : 0}`,
    `t${s.trade?.isOpen ? 1 : 0}`,
    `c${s.player?.combat?.inCombat ? 1 : 0}`,
    `h${lastHitTick}:${ownHits.length}`,
    `d${s.dialog?.isOpen ? s.dialog.pageId ?? s.dialog.text ?? 'open' : ''}`,
    `eq:${eq}`,
  ].join('|');
}

/** While a request runs, the quest list is read this often, so that the card shows a quest that just started. */
const QUEST_LIST_MS = 60_000;
/** The list fills a moment after the login. */
const QUEST_LIST_RETRY_MS = 3_000;

export function createGuildPoller(ctx: GuildContext) {
  const { cfg, guildCfg, db, wakes, budget, runner, link, log } = ctx;
  const guildName = guildCfg.name;
  const nowFn = ctx.now ?? Date.now;
  const enrichDeaths = createDeathEnricher();
  const quests = createQuestWatcher();
  const slayer = createSlayerWatcher();
  let pages = createPageReader();
  const lastSeenJson: Record<SeenKey, string> = { bank: '', ge: '', shop: '', trade: '' };
  let prevEvents: CompactState | null = null;
  let prevBankItems: Map<string, number> | null = null;
  let lastSnapshotAt = 0;
  let lastSnapshotJson = '';
  let lastTab: string | null = null;
  let sessionFlushed = false;
  let lastBufferedFrameAt = -1;
  let lastBufferedFramePng: Uint8Array | null = null;
  let lastInstructionId: number | null = null;
  let pendingDeathFrame: Promise<Uint8Array | null> | null = null;
  let initialFrameInFlight = false;
  let initialFrameAttempted = false;
  let initialFrameSeenLatest: Uint8Array | null = null;
  let lastIdleFrameAt = 0;
  let lastBudgetKey: string | null = null;
  // The list fills a moment after the login, so the poller asks again until it is there.
  let questListRead = false;
  let questListAt = 0;

  /**
   * Saves open bank/GE/shop/trade snapshots when changed; clears lastSeenJson when a window
   * closes so reopening unchanged refreshes seen.time.
   */
  function rememberSeen(s: InfoState): void {
    observeBank(ctx.current?.bank, s);
    const parts: [SeenKey, unknown][] = [
      ['bank', bankSeen(s)],
      ['ge', geSeen(s)],
      ['shop', shopSeen(s)],
      ['trade', tradeSeen(s)],
    ];
    for (const [key, value] of parts) {
      if (!value) {
        lastSeenJson[key] = '';
        continue;
      }
      const json = JSON.stringify(value);
      if (json === lastSeenJson[key]) continue;
      try {
        db.setSeen(guildName, key, value);
        lastSeenJson[key] = json;
      } catch (err) {
        log(`${key} not saved: ${errText(err)}`);
      }
    }
  }

  function noteSlayer(e: SlayerEvent): void {
    try {
      const task = nextSlayerTask(db.getSeen<SlayerTask | null>(guildName, 'slayer')?.value ?? null, e);
      db.setSeen(guildName, 'slayer', task);
      if (e.kind === 'done') ctx.advLog?.add(`🗡️ Slayer task complete${task?.name ? `: ${task.name}` : ''}.`);
      else if (e.kind === 'assigned') ctx.advLog?.add(`🗡️ New Slayer task: ${e.name}, ${e.count} to kill.`);
    } catch (err) {
      log(`slayer task not saved: ${errText(err)}`);
    }
    if (e.kind !== 'done' && e.kind !== 'assigned') return;
    if (ctx.current) (ctx.current.slayer ??= []).push(e.kind);
    if (e.kind === 'done' && ctx.current?.agent) {
      ctx.pushAlert('The game said that the Slayer task is complete. More kills do not count until a Slayer Master gives a new task.');
    }
  }

  /** The message has no quest name. The quest list of the game has it. */
  function questsFinished(n: number): void {
    const cur = ctx.current?.agent ? ctx.current : null;
    if (cur) cur.unrecordedQuests = (cur.unrecordedQuests ?? 0) + n;
    void ctx.quests.completed(n).then(names => {
      void ctx.card?.update();
      if (!cur || ctx.current !== cur) return;
      // The quest list can show the quest before the message comes. So the count goes down here.
      cur.unrecordedQuests = Math.max(0, (cur.unrecordedQuests ?? 0) - names.length);
      ctx.pushAlert(names.length > 0
        ? `Quest complete: ${names.join(', ')}. The bot recorded it from the quest list of the game.`
        : 'The game said "Quest complete!". Call record_quest with the name of the quest that you finished.');
    }).catch(err => log(`finished quest not saved: ${errText(err)}`));
  }

  function flushSession(canEmit: boolean): void {
    questListRead = false;
    prevBankItems = null;
    quests.reset();
    slayer.reset();
    pages = createPageReader();
    wakes.resetSession?.(guildName);
    const flushed = enrichDeaths.flushAndReset();
    if (canEmit) {
      for (const e of flushed) {
        const df = pendingDeathFrame;
        pendingDeathFrame = null;
        ctx.emit(e, false, undefined, df);
      }
    }
    pendingDeathFrame = null;
    // The death card reads its place from the last state, so clear the state after the held deaths go out.
    prevEvents = null;
    if (ctx.current === null && !link.framesActive()) {
      ctx.recentFrames.length = 0;
    }
    sessionFlushed = true;
  }

  function tick(): void {
    if (ctx.stopping) return;
    const now = nowFn();
    const tab = link.tabStatus();
    const inGame = tab === 'in_game';

    if (tab !== lastTab) {
      // A refused login stops reloads in gamelink. The bot does not retry; the server log has the alert.
      if (tab === 'login_refused') {
        const reason = link.tabReason() ?? 'no reason given';
        log(`ALERT game login refused: ${reason}. Fix the account settings and restart gamelink.`);
        if (ctx.current) ctx.pushAlert(`Game login refused: ${reason}`);
      }
      // Clear prevEvents across logout/relogin transitions so stale pre-logout state cannot diff falsely.
      if (lastTab === 'in_game' || (!inGame && !sessionFlushed)) flushSession(ctx.channel !== null);
      if (inGame) sessionFlushed = false;
      if (!inGame) {
        ctx.initialFrame = null;
        initialFrameSeenLatest = null;
        initialFrameAttempted = false;
        lastIdleFrameAt = 0;
      }
      lastTab = tab;
      void ctx.card?.update();
    } else if (!inGame && !sessionFlushed) {
      flushSession(ctx.channel !== null);
    }

    const latestNow = link.latestFrame();
    if (latestNow && latestNow.png !== initialFrameSeenLatest) {
      ctx.initialFrame = null;
      initialFrameSeenLatest = null;
    }

    // Wait until attach() sets the channel so early events and wakes are never dropped silently.
    if (ctx.channel === null) return;

    let cardDirty = false;
    if (ctx.current !== null || link.framesActive() || !inGame) {
      lastIdleFrameAt = 0;
    } else if (!initialFrameInFlight) {
      if (lastIdleFrameAt === 0 && latestNow) lastIdleFrameAt = latestNow.at;
      const needInitial = !initialFrameAttempted && !latestNow && !ctx.initialFrame;
      const needPeriodic = lastIdleFrameAt > 0
        && now - lastIdleFrameAt >= IDLE_FRAME_REFRESH_MS
        && (!latestNow || now - latestNow.at >= IDLE_FRAME_REFRESH_MS);
      if (needInitial || needPeriodic) {
        if (needInitial) initialFrameAttempted = true;
        initialFrameInFlight = true;
        lastIdleFrameAt = now;
        void link.frame()
          .then(png => {
            if (png && !ctx.stopping && link.tabStatus() === 'in_game') {
              initialFrameSeenLatest = link.latestFrame()?.png ?? null;
              ctx.initialFrame = png;
              void ctx.card?.update();
            }
          })
          .catch(() => {})
          .finally(() => { initialFrameInFlight = false; });
      }
    }

    const curId = ctx.current?.row.id ?? null;
    if (curId !== null && curId !== lastInstructionId) {
      if (pendingDeathFrame === null) ctx.recentFrames.length = 0;
      lastInstructionId = curId;
    }
    if (ctx.current !== null || link.framesActive()) {
      const latest = link.latestFrame();
      if (latest && (latest.at !== lastBufferedFrameAt || latest.png !== lastBufferedFramePng)) {
        lastBufferedFrameAt = latest.at;
        lastBufferedFramePng = latest.png;
        if (!ctx.recentFrames.some(f => f.at === latest.at && f.png === latest.png)) {
          ctx.recentFrames.push({ at: latest.at, png: latest.png });
          if (ctx.recentFrames.length > 3) ctx.recentFrames.splice(0, ctx.recentFrames.length - 3);
        }
      }
    }

    const state = ctx.freshState();
    const cs = inGame && state ? compactState(state) : null;
    if (cs && now - lastSnapshotAt >= SNAPSHOT_MIN_GAP_MS) {
      const json = JSON.stringify(cs);
      if (json !== lastSnapshotJson || now - lastSnapshotAt >= SNAPSHOT_HEARTBEAT_MS) {
        db.addSnapshot(guildName, cs, now);
        lastSnapshotAt = now;
        lastSnapshotJson = json;
        if (!ctx.current) cardDirty = true;
      }
    }

    if (cs && state) {
      ctx.itemIds.learn(state.inventory);
      if (state.equipment) ctx.itemIds.learn(state.equipment);
      rememberSeen(state);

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
        pendingDeathFrame = link.frame()
          .then(f => f ?? link.latestFrame()?.png ?? null)
          .catch(() => link.latestFrame()?.png ?? null);
      }
      for (const e of enriched) {
        if (e.kind === 'death') {
          const df = pendingDeathFrame;
          pendingDeathFrame = null;
          ctx.emit(e, false, undefined, df);
          if (ctx.current === null && !link.framesActive()) ctx.recentFrames.length = 0;
          if (ctx.current) {
            ctx.pushAlert(`Account died${e.killer ? ` (killer: ${e.killer})` : ''}.`);
          }
        } else if (e.kind === 'item_gain') {
          // The item ledger files the gain under the place of this state.
          ctx.emit(e, false, undefined, undefined, { x: cs.x, z: cs.z, plane: cs.plane });
        } else {
          ctx.emit(e);
          cardDirty = true;
        }
      }
      const finished = quests.observe(state.gameMessages ?? []);
      if (finished > 0) questsFinished(finished);
      if (now - questListAt >= (questListRead ? QUEST_LIST_MS : QUEST_LIST_RETRY_MS) && (!questListRead || ctx.current !== null)) {
        questListRead = true;
        questListAt = now;
        void ctx.quests.sync().then(list => { if (!list && link.quests) questListRead = false; }, () => { questListRead = false; });
      }
      ctx.deeds.observe(state, ctx.current, enriched.some(e => e.kind === 'item_gain'));
      for (const e of slayer.observe(state.gameMessages ?? [], pages(state))) noteSlayer(e);
      prevEvents = cs;
      sessionFlushed = false;
    }

    // Share one budget.status() and paused snapshot across wakes.tick and runNext();
    // skip non-urgent queue/timer/review queries when a wake cannot start.
    const bStatus = budget.status();
    const budgetKey = `${bStatus.reason ?? ''}|${bStatus.routineOnly ? 1 : 0}`;
    if (lastBudgetKey !== null && budgetKey !== lastBudgetKey) cardDirty = true;
    lastBudgetKey = budgetKey;
    const paused = db.isPaused(guildName);
    const jobRunning = runner.isRunning();
    const canNonUrgent = ctx.current === null && !paused && bStatus.canWake;
    // An autopilot run makes no model call: only a pause, the monthly cap or other work holds it back.
    // A run without the game fails at once, and two failures end the autopilot. So it waits while the tab starts
    // or reloads. A tab that rests after an idle logout logs in for the queued run.
    const canReachGame = inGame || isResting(tab, link.tabReason());
    // Without the game no run can end the autopilot at its limit, and the request that waits for it would wait on.
    const ap = ctx.getGoalSpec()?.autopilot;
    if (ap && !canReachGame && ctx.current === null && heldRequest(ctx) !== null && now - ap.startedAt >= ap.maxHours * 3_600_000) {
      ctx.stopAutopilot(`it reached its ${ap.maxHours} hour limit out of the game`);
    }
    const autopilotOn = canReachGame && ctx.current === null && !paused && bStatus.blocked !== 'month_cap'
      && ctx.getGoalSpec()?.autopilot != null && !db.hasActiveWake(guildName, 'autopilot');
    const hasWaiting = canNonUrgent || autopilotOn ? db.countWaiting(guildName, heldRequest(ctx)) > 0 : false;
    const checkTimersAndReview = canNonUrgent && !hasWaiting && !jobRunning;
    const hasFood = state ? hasEdibleFood(state) : undefined;
    const actions = wakes.tick({
      guild: guildName,
      now,
      state: cs,
      instructionRunning: ctx.current !== null,
      jobRunning,
      jobId: runner.currentJobId(),
      hasWaiting,
      dueTimers: checkTimersAndReview ? db.dueTimers(guildName, now).map(t => ({ id: t.id, note: t.note })) : [],
      budgetOk: bStatus.canWake,
      paused,
      lastReviewAt: checkTimersAndReview && cfg.notesReviewHourUtc !== null ? db.lastWakeAt(guildName, 'review') : null,
      wrappingUp: ctx.current?.framesStopped === true,
      ...(hasFood !== undefined ? { hasFood } : {}),
      ...(state ? {
        activityKey: buildActivityKey(state),
        routeActivityKey: [
          state.dialog?.isOpen ? state.dialog.pageId ?? state.dialog.text ?? 'open' : '',
          state.shop?.isOpen, state.trade?.isOpen, state.ge?.isOpen, state.modalInterface,
          state.player?.combat?.lastDamageTick,
        ].join('|'),
      } : {}),
      autopilot: autopilotOn ? autopilotText() : null,
    });
    for (const a of actions) {
      if (a.type === 'abort_job') {
        log(`job stopped: ${a.reason}`);
        ctx.current?.job?.abort(a.reason);
        if (ctx.current) ctx.pushAlert(`Job stopped: ${a.reason}`);
      } else if (a.type === 'event') {
        // The events diff (src/events/diff.ts) already reports a death: keep one line per death.
        if (a.event !== 'death') {
          db.addEvent(guildName, a.event, a.text);
          const line = LOG_LINES[a.event];
          if (line) ctx.advLog?.add(line);
        }
        if (ctx.current && a.event === 'low_hp') {
          ctx.pushAlert(a.text);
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
    const wantFrames = ctx.current !== null && inGame && !ctx.current.framesStopped;
    if (wantFrames && !link.framesActive()) link.startFrames();
    if (!wantFrames && link.framesActive()) link.stopFrames();
    if (ctx.current === null && !link.framesActive()) {
      if (pendingDeathFrame === null) ctx.recentFrames.length = 0;
      const stale = link.latestFrame();
      lastBufferedFrameAt = stale?.at ?? -1;
      lastBufferedFramePng = stale?.png ?? null;
      lastInstructionId = null;
    }
    if (cardDirty) void ctx.card?.update();
    ctx.idle?.tick(now);
    ctx.runNext(bStatus, paused);
  }

  /** The queue text of an autopilot run: our goal for the players, then the script and the progress for the logs. */
  function autopilotText(): string {
    const gp = ctx.goalProgress();
    const ap = gp?.spec.autopilot;
    if (!gp || !ap) return 'Autopilot run.';
    const goal = (ctx.getGoal() ?? goalTarget(gp.spec)).replace(/\s+/g, ' ').trim();
    return `Our goal: ${goal}\nAutopilot run of ${ap.script}: ${goalSummary(ctx.getGoal(), gp.spec, gp.progress)}`;
  }

  return {
    rememberSeen,
    tick,
    prevEvents: () => prevEvents,
  };
}
