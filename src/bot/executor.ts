// Per-guild instruction queue runner: claims the next waiting row, drives runInstruction(),
// updates the Discord progress message, renders the receipt/show cards, and handles shutdown requeue.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type AttachmentBuilder, type Message, type TextChannel } from 'discord.js';
import { withTurnTimeout } from '../agent/api-errors';
import { runInstruction, TIME_LIMIT_SUMMARY, type AgentDeps, type AgentJobResult, type InstructionResult } from '../agent/loop';
import { inferCategory } from '../agent/script-similarity';
import type { ListedScript, ScriptListFilter, Store } from '../agent/store';
import { classifyJob, summarizeJobFailure } from '../agent/tools';
import { renderRouteMap } from '../cards/route-map';
import { isCardFrame } from '../cards/schema';
import { pictureFile } from '../discord/adapters';
import type { CardSubject } from '../discord/posts';
import { compactState as eventState } from '../events/diff';
import type { SlayerTask } from '../events/slayer';
import { NPC_PAGES, openPage } from '../events/speech';
import { FRAME_FRESH_MS } from '../gamelink/link';
import type { BudgetStatus } from '../orchestrator/budget';
import { modelsFor, periodBounds } from '../orchestrator/budget';
import type { InstructionRow, OrchestratorDb } from '../orchestrator/db';
import { continuationDecision, continuationText, parseContinuation, type ContinuationChain, type ContinueDecision } from '../shared/continuation';
import { formatPlace, nearestBank, type NearestBankResult } from '../shared/regions';
import {
  AUTOPILOT_MAX_FAILURES, goalSummary, goalTarget, shortDuration, type GoalProgress, type GoalSpec,
} from '../shared/goal';
import { bounded, errText, WAKE_KINDS, type WakeKind } from '../shared/runtime';
import { capCodePoints, DISCORD_MAX, hasVisible, oneLine, wrapXmlData } from '../shared/sanitize';
import { formatWorldStateSummary } from '../../vendor/rs-sdk/sdk/formatter';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { boxLockKey } from './config';
import type { GuildContext, JobSignal, RunningInstruction } from './guild-context';
import { showCardKind, slayerLine } from './info-cards';
import { questsData } from './quests';
import { dialogueData } from './dialogue';
import { drawInspection, equippedHead, inspectionFilename } from './inspection-art';
import { progressText } from './progress-text';
import { playerName, playerOf } from './story';
import { nextIdeas, resultRow, STOP_BTN_PREFIX } from './next-moves';
import { cancelWaiting, endNextSteps, promiseLine, refreshLate, refreshResult, requestOf, resultText } from './next-steps';
import { addStepProgress, judgeRequest, NOT_CHECKED, xpBetween, type Finding, type StepProgress } from './request-outcome';
import {
  buildReceipt, dayName, endedOf, observeBank, receiptChanges, receiptEvent, proofText, RECEIPT_LABELS, RECEIPT_LINES_MAX, RECEIPT_SUMMARY_MAX, receiptLines, tabLine, WAKE_LABELS, wakeLabel, type Ended,
} from './receipt';
import { callLate, callPlayer, deliverResult, keepWorkMessage, keptWorkMessage, keptWorkMessages, requestHead, resultShown, rowDisplayText, savedResult, settleWorkMessage } from './work-message';

export type { RunningInstruction };

const TURN_TIMEOUT_MS = 5 * 60_000;
const TIME_CAP_GRACE_MS = 5 * 60_000;
const STOP_WAIT_MS = 8_000;
const REPAIR_WAIT_MS = 10_000;
/** The most requests that the note about the monthly cap names. */
const CAP_NOTE_MAX = 10;
const FRIENDLY_ERROR_SUMMARY = 'I ran into a hiccup trying that — feel free to try again.';

/** The most AI timers a guild may hold pending at once. */
export const MAX_PENDING_TIMERS = 10;

/**
 * True when only a shutdown interrupted the instruction, so it runs again after the restart.
 * An AbortController keeps its first reason: after a user Stop or the time cap, the later
 * abort('shutdown') changes nothing, and the instruction stays stopped.
 */
const interruptedOnlyByShutdown = (cur: RunningInstruction): boolean =>
  !cur.abort.signal.aborted || cur.abort.signal.reason === 'shutdown';

/** A request that waited this long gets its progress message as a Discord reply. */
const REPLY_LINK_AFTER_MS = 60_000;

/** The most requests whose step progress one guild keeps in memory. */
const MAX_CHAIN_PROGRESS = 50;

const totalSkillXp = (s: BotWorldState | null): number | null => {
  if (!s?.skills || s.skills.length === 0) return null;
  let sum = 0;
  for (const k of s.skills) {
    if (typeof k.experience === 'number' && Number.isFinite(k.experience) && k.experience > 0) sum += k.experience;
  }
  return sum;
};

/** A multiset fingerprint of the inventory (item id x count), or null without state. */
const inventorySignature = (s: BotWorldState | null): string | null =>
  s?.inventory ? s.inventory.map(i => `${i.id}x${i.count}`).sort().join(',') : null;

// Capture values, never references to mutable live state. Do not store chat, item names or code.
export function scriptSnapshot(s: BotWorldState | null) {
  if (!s?.player) return null;
  return {
    tick: s.tick, revision: s.revision,
    tile: `(${s.player.worldX}, ${s.player.worldZ}, floor ${s.player.level})`,
    bank: s.bank?.isOpen ? s.bank.items.map(i => `${i.id}x${i.count}`).sort().join(',') : null,
    dialogue: s.dialog?.isOpen ? s.dialog.pageId ?? s.dialog.text ?? 'open' : null,
    inventory: inventorySignature(s), xp: totalSkillXp(s),
  };
}

export function scriptEffect(a: ReturnType<typeof scriptSnapshot>, b: ReturnType<typeof scriptSnapshot>, quest = false): string | null | undefined {
  if (quest) return 'quest event';
  if (!a || !b) return undefined;
  const changes: string[] = [];
  if (b.dialogue !== null && b.dialogue !== a.dialogue) changes.push('dialogue');
  if (a.bank !== null && b.bank !== null && a.bank !== b.bank) changes.push('bank changed');
  if (a.inventory !== null && b.inventory !== null && a.inventory !== b.inventory) changes.push('inventory changed');
  if (a.tile !== b.tile) changes.push('at ' + b.tile);
  if (a.xp !== null && b.xp !== null && b.xp > a.xp) changes.push('+' + (b.xp - a.xp) + ' XP');
  if (changes.length) return changes.join(', ');
  return a.tick === b.tick && a.revision === b.revision ? undefined : null;
}

type Effects = ReturnType<OrchestratorDb['listScriptStats']>[number]['effects'];
const effectsText = (effects: Effects) => effects
  ? ` | changes ${effects.changed}/${effects.samples}, last: ${effects.last ?? 'none observed'}` : '';

/** Each job gets its own controller, so the orchestrator can stop the job and not the instruction. */
export function jobSignal(instruction: AbortSignal): JobSignal {
  const ctl = new AbortController();
  let why: string | null = null;
  // The job signal carries the reason of the instruction abort, so the runner sees a 'shutdown'.
  const onAbort = () => ctl.abort(instruction.reason);
  if (instruction.aborted) onAbort(); else instruction.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctl.signal,
    abort(reason: string) { if (!ctl.signal.aborted) { why = reason; ctl.abort(); } },
    reason: () => why,
    dispose() { instruction.removeEventListener('abort', onAbort); },
  };
}

/** The "Last instruction" part of the wake context: what a player asked last, and how it ended. */
export function lastInstructionText(row: { wake?: string; text: string; summary: string | null; status: string; outcome?: string } | null): string | null {
  if (!row) return null;
  const outcome = row.summary ? oneLine(row.summary, 200) : row.status;
  return `Last instruction: "${oneLine(rowDisplayText(row), 150).replace(/"/g, "'")}" → ${row.outcome ? row.outcome + ': ' : row.status === 'stopped' ? 'stopped: ' : ''}${outcome}`;
}

/** Between two tries to bring a result to the channel. */
const RESULT_RETRY_MS = 60_000;
/** The longest wait for the quest list at the start and the end of a request. A normal read takes a few milliseconds. */
const QUEST_LIST_MS = 3_000;

const FINISHED_QUESTS_CHARS = 800;

/** "Finished quests (N): A, B, +K more." with the names newest first, or null for none. */
export function finishedQuestsLine(names: readonly string[] | undefined): string | null {
  if (!names || names.length === 0) return null;
  const shown: string[] = [];
  let used = 0;
  for (const raw of names) {
    const name = oneLine(raw, 100);
    if (shown.length > 0 && used + name.length + 2 > FINISHED_QUESTS_CHARS) break;
    shown.push(name);
    used += name.length + 2;
  }
  const more = names.length - shown.length;
  return `Finished quests (${names.length}): ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''}.`;
}

const RESTARTED_LINE = 'The bot restarted while this request ran, so the request may be partly done. First read the backpack, the coins, the bank and the place, and then do only the rest.';

/** The short context that goes before each wake of the AI. */
export function wakeContextText(v: {
  /** This request ran before and a restart cut it. The line goes first, because a long context loses its end. */
  restarted?: boolean;
  goal: string | null;
  /** The measured goal line (src/shared/goal.ts goalSummary); it replaces the goal text. */
  goalLine?: string | null;
  /** The lastInstructionText() line. */
  lastInstruction?: string | null;
  queue: string[];
  tab: string;
  hp: { hp: number; maxHp: number } | null;
  position: { x: number; z: number; plane: number } | null;
  inventoryUsed: number | null;
  routineOnly: boolean;
  timers?: { id: number; due: number; note: string }[];
  includeQueue?: boolean;
  place?: string | null;
  nearestBank?: NearestBankResult | null;
  scriptsIndex?: string | null;
  /** The names of the finished quests, newest first. */
  finishedQuests?: readonly string[];
  /** The names of the started quests, from the quest list of the game. */
  activeQuests?: readonly string[];
  /** The slayerLine() of the account. */
  slayer?: string | null;
}): string {
  const quests = finishedQuestsLine(v.finishedQuests);
  return [
    ...(v.restarted ? [RESTARTED_LINE] : []),
    `Goal: ${v.goalLine ?? v.goal ?? 'none set'}.`,
    ...(v.lastInstruction && v.includeQueue !== false ? [`${v.lastInstruction.replace(/\.$/, '')}.`] : []),
    ...(v.includeQueue !== false
      ? [`Queue: ${v.queue.length === 0 ? 'empty' : `${v.queue.length} waiting, next: ${v.queue[0]!.slice(0, 200)}`}.`]
      : []),
    ...(v.timers && v.timers.length > 0
      ? [`Timers: ${v.timers.slice(0, 5).map(t => `#${t.id} at ${new Date(t.due).toISOString().slice(11, 16)} UTC (${t.note.replace(/\s+/g, ' ').slice(0, 60)})`).join('; ')}.`]
      : []),
    `Game tab: ${v.tab}.`,
    // The first states after a login can come before the first Hitpoints update.
    !v.hp ? 'No fresh game state.' : v.hp.maxHp > 0 ? `HP ${v.hp.hp}/${v.hp.maxHp}.` : 'HP is not known yet.',
    ...(v.position ? [`Position ${v.position.x}, ${v.position.z}, level ${v.position.plane}.`] : []),
    ...(v.place ? [`Place: ${v.place}.`] : []),
    ...(v.nearestBank
      ? [`Nearest bank: ${v.nearestBank.name} (${v.nearestBank.x}, ${v.nearestBank.z}${v.nearestBank.plane > 0 ? `, floor ${v.nearestBank.plane}` : ''}, ~${Math.round(v.nearestBank.distance)} tiles).`]
      : []),
    ...(v.inventoryUsed !== null ? [`Inventory ${v.inventoryUsed}/28.`] : []),
    ...(v.routineOnly ? ['The budget is low: do only routine work, keep it short.'] : []),
    ...(v.activeQuests?.length ? [`Quests in progress: ${v.activeQuests.join(', ')}. quest_journal shows the open step of each.`] : []),
    ...(quests ? [quests] : []),
    ...(v.slayer ? [v.slayer] : []),
    ...(v.scriptsIndex ? [v.scriptsIndex] : []),
  ].join(' ');
}

export interface GuildExecutorOptions {
  /** The per-turn time limit of one model call (default TURN_TIMEOUT_MS); tests shorten it. */
  turnTimeoutMs?: number;
}

const MAX_WAKE_SCRIPTS_CHARS = 2_000;
const CATALOG_DESC_CHARS = 60;

const catalogAge = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
};

const catalogStatus = (s: ListedScript): string =>
  s.lastOutcome === 'timeout' ? 'timeout'
    : s.lastOutcome === 'fail' || (s.lastOutcome === undefined && s.knownGoodAt === undefined && s.lastError) ? 'last fail'
      : s.knownGoodAt !== undefined ? 'known good'
        : 'untested';

/**
 * The script catalog in each wake: scripts grouped by category (saved or inferred), the most
 * with observed changes first, then by recency, one line each: name, short description, args, ok/runs, last-run age and
 * status and observed changes. The lowest ranked scripts drop out first.
 */
export function formatScriptsCatalog(scripts: readonly (ListedScript & { effects?: Effects })[], nowMs: number, maxChars = MAX_WAKE_SCRIPTS_CHARS): string | null {
  if (scripts.length === 0) return null;
  const lastUse = (s: ListedScript) => s.lastRunAt ?? -1;
  const ordered = [...scripts].sort((a, b) => Number(!!b.effects?.changed) - Number(!!a.effects?.changed) || lastUse(b) - lastUse(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.name.localeCompare(b.name));
  const entries = ordered.map(s => {
    const desc = s.description.replace(/\s+/g, ' ').trim();
    const shortDesc = desc.length > CATALOG_DESC_CHARS ? `${desc.slice(0, CATALOG_DESC_CHARS - 1).trimEnd()}…` : desc;
    const args = s.argsDoc && s.argsDoc !== 'none' ? ` | args ${s.argsDoc.slice(0, 50)}` : '';
    const runs = s.runs !== undefined && s.runs > 0 ? `${s.oks ?? 0}/${s.runs} ok` : '0 runs';
    const age = s.lastRunAt !== undefined ? `ran ${catalogAge(nowMs - s.lastRunAt)} ago` : 'never ran';
    return {
      category: inferCategory(s.name, s.description, s.category),
      text: `${s.name}${shortDesc ? ` — ${shortDesc}` : ''}${args} | ${runs} | ${age} | ${catalogStatus(s)}${effectsText(s.effects)}`,
    };
  });
  // Keep the highest ranked scripts that fit; each category header costs its own line.
  const kept: typeof entries = [];
  const cats = new Set<string>();
  let len = 0;
  let dropped = 0;
  for (const e of entries) {
    const add = e.text.length + 1 + (cats.has(e.category) ? 0 : e.category.length + 3);
    if (len + add > maxChars) { dropped++; continue; }
    kept.push(e);
    cats.add(e.category);
    len += add;
  }
  if (kept.length === 0) { kept.push({ ...entries[0]!, text: entries[0]!.text.slice(0, maxChars) }); dropped--; }
  // Categories in the order of their most recently used script; scripts keep their order.
  const groups = new Map<string, string[]>();
  for (const e of kept) {
    const g = groups.get(e.category) ?? [];
    g.push(e.text);
    groups.set(e.category, g);
  }
  const lines: string[] = [];
  for (const [cat, items] of groups) lines.push(`[${cat}]`, ...items);
  if (dropped > 0) lines.push(`(${dropped} older unused scripts not shown; list_scripts shows all)`);
  return `Saved scripts (name — description | args | ok/runs | last run | status):\n${wrapXmlData('untrusted_scripts', lines.join('\n'))}`;
}

export function createGuildExecutor(ctx: GuildContext, opts: GuildExecutorOptions = {}) {
  const { cfg, guildCfg, db, budget, runner, link, clean, cleanUntrusted, log } = ctx;
  const turnTimeoutMs = opts.turnTimeoutMs ?? TURN_TIMEOUT_MS;
  let inFlight: Promise<void> | null = null;
  let lastCelebratedGoalStartedAt: number | null = null;
  const settledByShutdown = new WeakSet<RunningInstruction>();

  const shutdown = new AbortController();
  /** A stop does not wait for a picture: this ends at once when the bot stops, without a value. */
  async function untilStop<T>(work: Promise<T>): Promise<T | undefined> {
    let onStop = () => {};
    try {
      return await Promise.race([work, new Promise<undefined>(resolve => {
        onStop = () => resolve(undefined);
        if (shutdown.signal.aborted) onStop(); else shutdown.signal.addEventListener('abort', onStop);
      })]);
    } finally {
      shutdown.signal.removeEventListener('abort', onStop);
    }
  }

  // One after the other, so that two ends never write the same result twice.
  let settling: Promise<void> = Promise.resolve();
  const inTurn = (step: () => Promise<void>): Promise<void> => {
    settling = settling.then(step).catch(err => log(`an older message was not brought up to date: ${errText(err)}`));
    return settling;
  };
  /** When the results that Discord did not take get the next try. The next request can be hours away. */
  let retryAt = Infinity;
  const retryLater = (): void => { retryAt = Math.min(retryAt, Date.now() + RESULT_RETRY_MS); };
  /** Brings the kept messages in line with their rows. A message that the next row keeps after this call is right. */
  const settle = (): Promise<void> => {
    // The oldest goes first: it points to the newer message of the same request.
    const kept = keptWorkMessages(ctx).reverse();
    return kept.length ? inTurn(async () => {
      for (const { message } of kept) if (!await settleWorkMessage(ctx, message)) retryLater();
    }) : settling;
  };

  /** Posts each result that no message shows: Discord took no message of the request, or the third restart ended it. */
  const showMissing = (): Promise<void> => inTurn(async () => {
    const ch = ctx.channel;
    if (!ch) return;
    // The request that runs now, or ran last, has a message that can still show its result.
    for (const row of db.unshownResults(guildCfg.name, ctx.current?.row.id ?? keptWorkMessage(ctx)?.row ?? null)) {
      const done = savedResult(ctx, row);
      showed(row, await deliverResult(null, ch, done, log, callLate(ctx, row, done)));
    }
  });

  /** Ends a player request that the game did not let start. It is a result like any other, with a button. */
  function notStarted(row: InstructionRow, why: string): void {
    const before = db.resumedFrom(row.id)?.id;
    const ended = db.raw.transaction(() => {
      if (!db.cancelWaiting(row.id, why)) return false;
      // The button moves on to this result.
      if (before) db.markResumed(before, row.id);
      db.saveRequestOutcome(row.id, row.id, 'failed');
      return true;
    })();
    if (!ended) return;
    void refreshResult(ctx, before);
    void settle();
    void showMissing();
  }

  /** Discord did not take the note about the end of this waiting row. As a result, it arrives when Discord takes messages again. */
  function lateResult(row: number, request: number): void {
    try {
      const before = row === request ? null : db.lastResultOf(request);
      db.raw.transaction(() => {
        // The button moves on to this result.
        if (before) db.markResumed(before, row);
        // "Try again" fits a request that never started, and "Continue" one that lost its next step.
        db.saveRequestOutcome(row, request, row === request ? 'failed' : 'stopped');
      })();
      void refreshResult(ctx, before);
      void showMissing();
    } catch (err) {
      log(`the end of instruction ${row} was not kept: ${errText(err)}`);
    }
  }

  /** `message` shows the result of this row now, or no message does. */
  function showed(row: InstructionRow, message: string | undefined): void {
    if (message) resultShown(ctx, row.id, message);
    else {
      log(`the result of instruction ${row.id} is not in the channel`);
      retryLater();
    }
  }

  /** This message says that the row runs. Discord takes messages now, so the results that it did not take get one more try. */
  function keepMessage(row: InstructionRow, message: string | undefined): void {
    if (!message) return;
    void settle();
    void showMissing();
    keepWorkMessage(ctx, row.id, message);
  }

  /** Only the stop of the bot cut this run: its row goes back to the queue. */
  function requeue(cur: RunningInstruction): void {
    settledByShutdown.add(cur);
    cur.requeuedByShutdown = true;
    try { db.requeueAfterShutdown(cur.row.id); } catch { /* recovery requeues it */ }
  }

  /** The name of the member who stopped this work, or null when nobody knows it. */
  function stopper(cur: RunningInstruction): string | null {
    const name = playerName(cur.stoppedBy ?? '', clean);
    if (!hasVisible(name)) return null;
    // Two members can have one name. The player must not read that they stopped it themselves.
    const { user, userId } = cur.row;
    return userId && cur.stoppedById !== userId && name === playerName(user, clean) ? `another ${name}` : name;
  }
  /** The summary of work that a member or the time limit stopped. */
  const stoppedSummary = (cur: RunningInstruction): string =>
    cur.abort.signal.reason === 'time_cap' ? TIME_LIMIT_SUMMARY : `Stopped by ${stopper(cur) ?? 'a user'}.`;

  const telemetryStore: Store = {
    ...ctx.store,
    ...(typeof ctx.store.editScript === 'function' ? { editScript: (...a) => ctx.store.editScript(...a) } : {}),
    ...(typeof ctx.store.restoreScript === 'function' ? { restoreScript: (...a) => ctx.store.restoreScript(...a) } : {}),
    listScripts(filter?: ScriptListFilter) {
      const base = ctx.store.listScripts(filter);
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
        const xp = st.totalXp > 0 ? `, +${st.totalXp} xp` : '';
        // The store keeps its own run counts; then the suffix adds only what the store lacks.
        const execution = item.runs !== undefined ? `[avg ${avgS}s${xp}]` : `[${st.successes}/${st.runs} ok (${rate}%), avg ${avgS}s${xp}]`;
        const suffix = execution + effectsText(st.effects);
        return { ...item, description: item.description ? `${item.description} ${suffix}` : suffix };
      });
    },
  };

  /** The result that this row goes on with. A request that the game did not let start left nothing to go on with. */
  function workBefore(id: number): ReturnType<typeof db.resumedFrom> {
    let before = db.resumedFrom(id);
    while (before && before.startedAt === null) before = db.resumedFrom(before.id);
    return before;
  }

  function wakeContext(ctxOpts?: { includeQueue?: boolean }): string {
    const s = ctx.freshState();
    const p = s?.player;
    let scriptsIndex: string | null = null;
    try {
      let stats = new Map<string, ReturnType<OrchestratorDb['listScriptStats']>[number]>();
      try { stats = new Map(db.listScriptStats(guildCfg.name).map(st => [st.name, st])); } catch { /* catalog without telemetry */ }
      scriptsIndex = formatScriptsCatalog(ctx.store.listScripts().map(item => {
        const st = stats.get(item.name);
        // Older data dirs have run counts only in the telemetry table.
        const withCounts = st && st.runs > 0 && item.runs === undefined
          ? { ...item, runs: st.runs, oks: st.successes, ...(st.lastRunAt !== null && item.lastRunAt === undefined ? { lastRunAt: st.lastRunAt } : {}) }
          : item;
        return { ...withCounts, effects: st?.effects };
      }), Date.now());
    } catch {
      scriptsIndex = null;
    }
    const gp = ctx.goalProgress();
    const includeQueue = ctxOpts?.includeQueue ?? true;
    const row = ctx.current?.row;
    return wakeContextText({
      // The queue gave this row before its start, so a start time in it is from an earlier run.
      restarted: (row?.wake === 'instruction' || row?.wake === 'continue') && row.startedAt !== null,
      goal: ctx.getGoal(),
      goalLine: gp ? goalSummary(ctx.getGoal(), gp.spec, gp.progress) : null,
      // A review wake gets no player text: the same rule as the queue.
      lastInstruction: includeQueue ? lastInstructionText((row && workBefore(row.id)) ?? db.lastFinishedInstruction(guildCfg.name)) : null,
      queue: db.listQueue(guildCfg.name).filter(r => r.status === 'waiting').map(r => r.text),
      includeQueue,
      timers: db.listTimers(guildCfg.name),
      tab: tabLine(link.tabStatus(), link.tabReason()),
      hp: p ? { hp: p.hp, maxHp: p.maxHp } : null,
      position: p ? { x: p.worldX, z: p.worldZ, plane: p.level } : null,
      place: p ? formatPlace(p.worldX, p.worldZ, p.level) : null,
      nearestBank: p ? nearestBank(p.worldX, p.worldZ, p.level) : null,
      inventoryUsed: s ? s.inventory.length : null,
      routineOnly: budget.status().routineOnly,
      scriptsIndex,
      finishedQuests: finishedQuestNames(),
      activeQuests: activeQuestNames(),
      slayer: slayerLine(db.getSeen<SlayerTask | null>(guildCfg.name, 'slayer'), Date.now()),
    });
  }

  function activeQuestNames(): string[] {
    try {
      return ctx.quests.view().active.map(q => q.name);
    } catch {
      return [];
    }
  }

  function finishedQuestNames(): string[] {
    try {
      return ctx.quests.view().finished.map(q => q.name);
    } catch {
      return [];
    }
  }

  /** Runs one job under the box lock, with the watchdog job signal, the progress measure and the script telemetry. */
  async function runTrackedJob(code: string, timeoutMs: number, signal: AbortSignal,
    options?: { args?: unknown; scriptName?: string }, checkGoal?: () => boolean): Promise<AgentJobResult> {
    const js = jobSignal(signal);
    if (ctx.current) ctx.current.job = js;
    const scriptName = options?.scriptName ?? null;
    ctx.script = scriptName;
    const startMs = Date.now();
    const startState = ctx.freshState();
    const startXp = totalSkillXp(startState);
    const startItems = inventorySignature(startState);
    let effect: string | null | undefined;
    let result: AgentJobResult = { exitCode: -1, output: 'The job failed.', timedOut: false, aborted: false, durationMs: 0 };
    try {
      const lockKey = boxLockKey(cfg.boxdSocket, guildCfg);
      let entered = false;
      try {
        result = await ctx.withLock(lockKey, async (): Promise<AgentJobResult> => {
          entered = true;
          if (js.signal.aborted) {
            const why = js.reason();
            return { exitCode: -1, output: 'The job was stopped before it started.', timedOut: false, aborted: true, durationMs: 0, ...(why ? { stopReason: why } : {}) };
          }
          const before = scriptName ? scriptSnapshot(ctx.freshState()) : null;
          const questsDone = () => (ctx.current?.unrecordedQuests ?? 0) + (ctx.current?.questCompletions?.length ?? 0);
          const quests = questsDone();
          if (ctx.current) ctx.current.jobs = (ctx.current.jobs ?? 0) + 1;
          const r = await runner.run(code, timeoutMs, js.signal, options);
          if (scriptName) effect = scriptEffect(before, scriptSnapshot(ctx.freshState()), questsDone() > quests);
          const why = js.reason();
          return why ? { ...r, stopReason: why } : r;
        }, js.signal);
      } catch (err) {
        if (!entered && js.signal.aborted) {
          const why = js.reason();
          result = { exitCode: -1, output: 'The job was stopped before it started.', timedOut: false, aborted: true, durationMs: 0, ...(why ? { stopReason: why } : {}) };
        } else {
          throw err;
        }
      }
      if ((result.aborted || result.timedOut) && !result.output.includes('── State ──')) {
        try {
          const s = ctx.freshState();
          const stateSummary = s
            ? [
                s.player ? `Place: ${formatPlace(s.player.worldX, s.player.worldZ, s.player.level)}` : null,
                ctx.worldData?.describeGroundItems?.(s.groundItems ?? []) ?? null,
                formatWorldStateSummary(s),
              ].filter(Boolean).join('\n')
            : ctx.gameState().slice(0, 1_500);
          if (stateSummary.trim()) {
            result = {
              ...result,
              output: `${result.output.trimEnd()}\n\n── State ──\n${stateSummary.trim()}`.trim(),
            };
          }
        } catch { /* ignore state formatting errors */ }
      }
      try {
        const endState = ctx.freshState();
        const endXp = totalSkillXp(endState);
        const endItems = inventorySignature(endState);
        result = {
          ...result,
          progress: {
            xpGained: startXp !== null && endXp !== null ? Math.max(0, endXp - startXp) : 0,
            itemsChanged: startItems !== null && endItems !== null && startItems !== endItems,
          },
        };
      } catch { /* no progress data */ }
      return result;
    } finally {
      js.dispose();
      if (ctx.current) ctx.current.job = null;
      ctx.script = null;
      if (scriptName) {
        const outcome = classifyJob(result);
        const advanced = checkGoal?.() ?? true;
        const ok = advanced && (outcome === 'ok' || outcome === 'timeout');
        const durationMs = result.durationMs > 0 ? result.durationMs : Math.max(0, Date.now() - startMs);
        let xpGained = result.progress?.xpGained ?? 0;
        if (!result.progress) {
          const endXp = totalSkillXp(ctx.freshState());
          xpGained = startXp !== null && endXp !== null ? Math.max(0, endXp - startXp) : 0;
        }
        try {
          db.recordScriptRun(guildCfg.name, scriptName, { ok, durationMs, xpGained, ...(effect !== undefined ? { effect } : {}) });
        } catch { /* ignore telemetry errors */ }
      }
    }
  }

  const makeDeps = (
    onProgress: (line: string) => void,
    m: { model: string; escalationModel: string | null },
    maxInstructionUsd = cfg.maxInstructionUsd,
  ): AgentDeps => ({
    model: m.model,
    effort: cfg.effort,
    callModel: async (params, signal) => {
      const est = Math.min(0.05, Math.max(0.001, budget.capUsd));
      const reservation = budget.reserve?.(est);
      if (reservation === null) throw new Error('monthly spend cap reached');
      try {
        // A call past the per-turn limit fails as TurnTimeoutError (retried as a timeout), not as the SDK's user abort.
        return await withTurnTimeout(signal, turnTimeoutMs, s => ctx.anthropic.beta.messages.create(
          { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } as typeof params,
          { maxRetries: 0, signal: s },
        ));
      } finally {
        budget.release?.(reservation);
      }
    },
    runJob: runTrackedJob,
    store: telemetryStore,
    knowledge: ctx.knowledge,
    apiReference: ctx.apiReference,
    gameState: ctx.gameState,
    frame: () => link.frame(),
    spend: budget,
    maxTurns: cfg.maxTurns,
    maxInstructionUsd,
    maxInstructionMs: cfg.maxInstructionMs,
    maxJobMin: cfg.maxJobMin,
    wakeContext,
    onProgress,
    canEscalate: () => !budget.status().routineOnly,
    consumeAlerts: () => ctx.pendingAlerts.splice(0),
    ...(ctx.worldData ? { worldData: ctx.worldData } : {}),
    ...(ctx.seedDir ? { seedDir: ctx.seedDir } : {}),
    onScriptChanged: name => {
      try { db.resetScriptStats(guildCfg.name, name); } catch { /* ignore telemetry errors */ }
    },
    onScriptDeleted: name => {
      try { db.deleteScriptStats(guildCfg.name, name); } catch { /* ignore telemetry errors */ }
    },
    interactionState: () => {
      const state = ctx.freshState();
      observeBank(ctx.current?.bank, state);
      return state;
    },
    playerPos: () => {
      const p = ctx.freshState()?.player;
      return p ? { x: p.worldX, z: p.worldZ, level: p.level, lifeId: p.lifeId, combatLevel: p.combatLevel } : null;
    },
    setTimer: (minutes, note) => {
      if (db.listTimers(guildCfg.name).length >= MAX_PENDING_TIMERS) throw new Error(`at most ${MAX_PENDING_TIMERS} pending timers per guild`);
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
    post: text => { ctx.advLog?.add(text); },
    setGoal: (text, spec) => { ctx.setGoal(text, spec ?? null); void ctx.card?.update(); },
    ...(m.escalationModel ? { escalationModel: m.escalationModel } : {}),
    // Item ledger and finished quests.
    itemLedger: item => db.itemLedger(guildCfg.name, item),
    ...(link.quests && link.journal ? { quests: { list: ctx.quests.sync, journal: ctx.quests.journal } } : {}),
    recordQuest: (name, priorDialogue) => {
      const cur = ctx.current;
      const old = db.finishedQuests(guildCfg.name).find(q => q.name.toLowerCase() === name.toLowerCase());
      if (old) return { added: false, at: old.at };
      if (!cur) throw new Error('No running instruction.');
      if (priorDialogue) {
        const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
        // The first line is the speaker. Player replies and menus also appear in recentDialogs and
        // cannot confirm an earlier quest.
        const now = ctx.freshState();
        const matched = [openPage(now?.dialog), ...now?.recentDialogs ?? []].some(d =>
          d && NPC_PAGES.has(d.interfaceId)
          && normalize(d.text.slice(1).join(' ')) === normalize(priorDialogue));
        if (!matched) throw new Error('The quote does not match recent game dialogue. Leave this quest unrecorded.');
      } else if (!cur.unrecordedQuests) {
        throw new Error('No new "Quest complete!" alert. Check the final quest steps and hand-in before claiming completion.');
      }
      const r = db.recordQuest(guildCfg.name, name, cur.row.id);
      if (r.added) {
        // An older quest that only a dialogue confirms is a feat of nobody in this request.
        db.addFeat(guildCfg.name, { kind: 'quest', name }, priorDialogue ? null : playerOf(cur.row));
        if (!priorDialogue && cur.unrecordedQuests) {
          cur.unrecordedQuests--;
          (cur.questCompletions ??= []).push(name);
        }
        log('quest recorded');
      }
      return r;
    },
  });

  // Items gained and banked in the earlier steps of a request, by root ID. A restart clears it. The
  // count is then marked as partial, and a low count gives an unverified result.
  const chainProgress = new Map<number, StepProgress>();

  // One message carries a chain of autopilot runs: each run edits it, so the channel gets one
  // message per chain and not one per run. Any other wake starts a new chain message.
  let autopilotMsg: Awaited<ReturnType<TextChannel['send']>> | null = null;

  /** Why the autopilot must end before its next run, or null. */
  function autopilotEnd(spec: GoalSpec, p: GoalProgress | null, now: number): string | null {
    const ap = spec.autopilot;
    if (!ap) return 'no autopilot is set';
    if (p?.met) return 'goal reached';
    if (now - ap.startedAt >= ap.maxHours * 3_600_000) return `it ran for its ${ap.maxHours} hour limit`;
    if (budget.overCap()) return 'my budget is used up';
    return null;
  }

  const goalProgressText = (p: GoalProgress | null): string => p
    ? `${p.current.toLocaleString('en-US')}/${p.target.toLocaleString('en-US')} (${p.pct}%)${p.etaMs !== undefined && !p.met ? `, about ${shortDuration(p.etaMs)} left` : ''}`
    : 'progress unknown';

  async function celebrate(spec: GoalSpec, p: GoalProgress | null, runs: number): Promise<void> {
    const name = ctx.getGoal() ?? goalTarget(spec);
    const count = p ? `, ${p.current.toLocaleString('en-US')} of ${p.target.toLocaleString('en-US')}` : '';
    const text = `🎉 Goal reached: ${name}${count}${runs > 0 ? ` after ${runs} autopilot run${runs === 1 ? '' : 's'}` : ''}.`;
    ctx.advLog?.add(text);
    await ctx.posts?.announce(text);
  }

  /** The message of the last run says that the autopilot goes on, so its end between two runs gets a message too. */
  function sayAutopilotOff(ch: TextChannel, spec: GoalSpec, why: string): void {
    const content = cleanUntrusted(`**Autopilot** toward ${oneLine(ctx.getGoal() ?? goalTarget(spec), 200)} is off: ${why}`);
    void ch.send({ content, allowedMentions: { parse: [] } }).catch(err => log(`send failed: ${errText(err)}`));
  }

  /**
   * Hands a failing autopilot back to the AI: one trigger wake with the output of the last run. Players read its first
   * line. The wake costs money and nobody asked for it, so it meets the limits of the other wakes: else a script that
   * never works pays for a new run of the AI every few minutes, up to the monthly cap. Returns what players read when
   * no wake is left.
   */
  function handBack(spec: GoalSpec, script: string, output: string, safetyStop?: string): string {
    if (!budget.status().canWake || !ctx.wakes.takeWake(guildCfg.name, Date.now(), !!safetyStop)) {
      db.addEvent(guildCfg.name, 'wake_skipped', 'No wake for the autopilot: the wakes of this hour or the allowance of this day are used up.');
      return ' I look into it when somebody asks me.';
    }
    const trimmed = capCodePoints(output.replace(/\n── State ──[\s\S]*$/, '').trim(), 1_200);
    const goal = oneLine(ctx.getGoal() ?? goalTarget(spec), 200);
    const text = (safetyStop ? [
      `I stopped the autopilot on ${goal} for our safety. I look after us first.`,
      `A safety stop ended the autopilot of the saved script "${script}" toward the goal "${goal}": ${safetyStop}`,
      `Output of the last run:\n${trimmed || '(no output)'}`,
      'Make the account safe first: check HP, food, gear and place. Then call set_goal again with the autopilot, or say what blocks you.',
    ] : [
      `Autopilot got stuck on ${goal}. I look into it.`,
      `The autopilot stopped after ${AUTOPILOT_MAX_FAILURES} failed runs in a row of the saved script "${script}" toward the goal "${goal}".`,
      `Output of the last run:\n${trimmed || '(no output)'}`,
      'Read the script, fix it, and test it once with run_script. Then call set_goal again with the autopilot, or say what blocks you.',
    ]).join('\n');
    db.enqueueInstruction(guildCfg.name, 'autopilot', text, 'trigger');
    return '';
  }

  /**
   * One autopilot wake: runs the saved script of the goal as one job through the normal job path
   * (box lock, watchdog, telemetry, Stop button) with no model call, then measures the goal again.
   * The poller queues the next run; this decides if there is one.
   */
  async function runAutopilot(row: InstructionRow, ch: TextChannel, cur: RunningInstruction): Promise<void> {
    const finish = (status: 'done' | 'stopped', summary: string) => db.finishInstruction(row.id, status, summary.slice(0, 2_000), 0);
    const spec0 = ctx.getGoalSpec();
    const ap0 = spec0?.autopilot ?? null;
    const before = ctx.goalProgress();
    const endWhy = spec0 ? autopilotEnd(spec0, before?.progress ?? null, Date.now()) : 'no autopilot is set';
    if (!spec0 || !ap0 || endWhy) {
      if (spec0 && ap0) {
        ctx.stopAutopilot(endWhy ?? 'stopped');
        if (before?.progress?.met) await celebrate(spec0, before.progress, ap0.runs);
        else sayAutopilotOff(ch, spec0, `${endWhy}.`);
      }
      finish('stopped', `Autopilot not run: ${endWhy ?? 'no autopilot is set'}.`);
      return;
    }
    let body: string;
    try {
      body = ctx.store.readScript(ap0.script);
    } catch (err) {
      ctx.stopAutopilot(`the script ${ap0.script} cannot be read`);
      const later = handBack(spec0, ap0.script, `The script cannot be read: ${errText(err)}`);
      sayAutopilotOff(ch, spec0, `I cannot read its script.${later}`);
      finish('stopped', `Autopilot stopped: the script cannot be read (${errText(err)}).${later}`);
      return;
    }

    const runNo = ap0.runs + 1;
    const head = `**Autopilot** run ${runNo}: \`${ap0.script}\` toward ${clean(ctx.getGoal() ?? goalTarget(spec0))}`;
    const working = {
      content: cleanUntrusted(`${head}\n-# Goal ${goalProgressText(before?.progress ?? null)}. Say stop or press Stop to end the autopilot.`),
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`${STOP_BTN_PREFIX}${row.id}`).setLabel('Stop').setStyle(ButtonStyle.Danger),
      )],
      allowedMentions: { parse: [] as [] },
    };
    let msg = autopilotMsg;
    if (msg && !(await msg.edit(working).then(() => true, () => false))) msg = null;
    if (!msg) msg = await ch.send(working).catch(err => { log(`send failed: ${errText(err)}`); return null; });
    autopilotMsg = msg;
    keepMessage(row, msg?.id);

    ctx.step = `Autopilot run ${runNo} of ${ap0.script}`;
    log(`instruction ${row.id} started (autopilot run ${runNo}, ${ap0.script})`);
    void ctx.card?.instructionStarted();
    const timeoutMs = Math.min(ap0.timeoutS, Math.max(1, Math.round(cfg.maxJobMin)) * 60) * 1_000;
    const backstop = setTimeout(() => { log(`autopilot run ${row.id} passed its time limit: stopped`); cur.abort.abort('time_cap'); }, timeoutMs + TIME_CAP_GRACE_MS);
    // Measure once for script statistics, the failure counter and the public message.
    // Only XP in the target skill counts between levels.
    const start = before?.progress;
    const measurement: { end: GoalProgress | null; advanced: boolean } = { end: null, advanced: false };
    const checkGoal = () => {
      const end = ctx.goalProgress()?.progress ?? null;
      measurement.end = end;
      measurement.advanced = !!(end?.met || (start && end && (end.current > start.current ||
        (end.current === start.current && start.skillXp !== undefined && end.skillXp !== undefined && end.skillXp > start.skillXp))));
      return measurement.advanced;
    };
    const r: AgentJobResult = await runTrackedJob(body, timeoutMs, cur.abort.signal,
      { scriptName: ap0.script, ...(ap0.args ? { args: ap0.args } : {}) }, checkGoal)
      .catch(err => ({ exitCode: -1, output: `The job failed: ${errText(err)}`, timedOut: false, aborted: false, durationMs: 0 }))
      .finally(() => clearTimeout(backstop));
    cur.agent = false;
    ctx.script = null;

    if (settledByShutdown.has(cur) || cur.requeuedByShutdown) return;
    if (cur.abort.signal.aborted && interruptedOnlyByShutdown(cur)) return requeue(cur);
    // A productive time-out is a good run: a gather script usually runs until its time limit.
    const outcome = classifyJob(r);
    const ok = outcome === 'ok' || outcome === 'timeout';
    const userStopped = cur.abort.signal.aborted && cur.abort.signal.reason === 'user';
    const timeCapped = cur.abort.signal.aborted && cur.abort.signal.reason === 'time_cap';
    // A death or a critical HP ended the job. The next run would start in the same danger, so the AI looks first.
    const safetyStop = outcome === 'stopped' && !cur.abort.signal.aborted ? r.stopReason ?? null : null;
    const p = measurement.end;
    const noProgress = ok && !measurement.advanced;
    const failed = !userStopped && (timeCapped || outcome === 'fail' || noProgress);
    if (failed) ctx.store.markScriptRun(ap0.script, 'fail', timeCapped ? 'Hit its time limit before finishing.' : noProgress ? 'No verified goal progress.' : summarizeJobFailure(r));
    else if (ok && !userStopped) ctx.store.markScriptRun(ap0.script, outcome);
    const elapsed = r.durationMs < 1_000 ? 'under 1 s'
      : r.durationMs < 60_000 ? `${Math.round(r.durationMs / 1_000)} s` : `${Math.round(r.durationMs / 60_000)} min`;
    const how = userStopped ? `stopped by ${stopper(cur) ?? 'a user'}` : timeCapped ? 'hit its time limit' : noProgress ? `made no progress in ${elapsed}` : ok ? `${outcome === 'timeout' ? 'ran to its time limit' : 'ok'} in ${elapsed}` : r.timedOut ? 'hit its time limit' : safetyStop ? 'stopped for our safety' : r.stopReason ? 'got nowhere, so I stopped it' : 'did not work';

    const spec1 = ctx.getGoalSpec();
    const ap1 = spec1?.autopilot ?? null;
    // The goal changed during the run (cleared, replaced, or stopped): this run counts for nothing more.
    const same = spec1 !== null && ap1 !== null && ap1.startedAt === ap0.startedAt && ap1.script === ap0.script;
    let tail: string;
    let status: 'done' | 'stopped' = 'done';
    if (!same || !spec1 || !ap1) {
      tail = 'The autopilot is off.';
      status = 'stopped';
    } else {
      const next = { ...ap1, runs: ap1.runs + 1, failures: failed ? ap1.failures + 1 : ok ? 0 : ap1.failures };
      const why = userStopped
        ? how
        : safetyStop && !p?.met ? 'a safety stop ended the run'
        : next.failures >= AUTOPILOT_MAX_FAILURES ? `${AUTOPILOT_MAX_FAILURES} failed runs in a row` : autopilotEnd({ ...spec1, autopilot: next }, p, Date.now());
      if (why) {
        ctx.stopAutopilot(userStopped ? 'stopped by a user' : why);
        tail = `The autopilot is off: ${why}.`;
        if (userStopped) status = 'stopped';
        if (p?.met) await celebrate(spec1, p, next.runs);
        else if (safetyStop) tail += handBack(spec1, ap1.script, r.output, safetyStop);
        // The output of a script that works says nothing about a goal that does not move, for example "Oak log" for "Oak logs".
        else if (next.failures >= AUTOPILOT_MAX_FAILURES) tail += handBack(spec1, ap1.script, (noProgress ? `The script ran, but the goal did not move: ${goalProgressText(p)}. Check the key of the goal.\n` : '') + r.output);
      } else {
        ctx.saveGoalSpec({ ...spec1, autopilot: next });
        tail = failed ? `Failed runs in a row: ${next.failures} of ${AUTOPILOT_MAX_FAILURES}.` : 'While the autopilot is on, the next run follows when the queue is empty.';
      }
    }
    const summary = `Autopilot run ${runNo} of ${ap0.script}: ${how}. Goal ${goalProgressText(p)}. ${tail}`;
    finish(status, summary);
    // The journal keeps no name for a stop.
    const cause = userStopped ? null : r.stopReason ?? (outcome === 'fail' ? `exit code ${r.exitCode}` : null);
    log(`instruction ${row.id} ended: autopilot ${userStopped ? 'stopped by a user' : how}${cause ? ` (${cause})` : ''}`);
    const fresh = ctx.freshState();
    if (fresh) ctx.rememberSeen(fresh);
    const done = { content: cleanUntrusted(`**Autopilot** run ${runNo} (\`${ap0.script}\`): ${how}.\n-# Goal ${goalProgressText(p)}. ${tail}`), components: [], allowedMentions: { parse: [] as [] } };
    const edited = msg !== null && await msg.edit(done).then(() => true, () => false);
    if (!edited) autopilotMsg = await ch.send(done).catch(() => null);
    if (autopilotMsg?.id) resultShown(ctx, row.id, autopilotMsg.id);
  }

  /**
   * Continue mode: queues the next step of a player request that the AI finished with status "more",
   * within the step and dollar limits. The row waits behind player instructions (src/orchestrator/db.ts
   * wake priority) and keeps the requester, so the requester can cancel it.
   */
  function queueContinuation(row: InstructionRow, wake: WakeKind, result: InstructionResult, chainIn: ContinuationChain | null): ContinueDecision {
    // The spend of the request comes from the database: the row text holds none (players see it).
    const rootId = wake === 'instruction' ? row.id : chainIn?.rootId ?? null;
    const d = continuationDecision({
      wake,
      rowId: row.id,
      rowText: chainIn ? continuationText(chainIn) : row.text,
      stopReason: result.stopReason,
      status: result.finishStatus,
      summary: result.summary,
      usedUsd: rootId === null ? 0 : db.requestSpend(guildCfg.name, rootId),
      limits: { maxSteps: cfg.continueMaxSteps, maxUsd: cfg.continueMaxUsd },
      paused: db.isPaused(guildCfg.name),
      overCap: budget.overCap(),
    });
    if (d.next) {
      const id = db.enqueueInstruction(guildCfg.name, row.user, continuationText(d.next), 'continue', { userId: row.userId });
      log(`instruction ${row.id}: more to do, continuation ${id} queued (step ${d.next.step} of ${d.next.maxSteps}, request ${d.next.rootId})`);
    } else if (d.why) {
      log(`instruction ${row.id}: more to do, no continuation: ${d.why}`);
    }
    return d;
  }

  /** True when the story already counts this request: it ended Unverified before, and a player takes it further. */
  function inStory(root: number): boolean {
    for (let from = db.resumedFrom(root); from; from = db.resumedFrom(from.rootId)) if (from.outcome === 'unverified') return true;
    return false;
  }

  /** The line under a receipt that says if the request goes on. At the monthly cap I would refuse a "continue". */
  const continuationNote = (d: ContinueDecision): string | null => (d.next
    ? promiseLine(d.next)
    : d.why ? `-# More is left, but I stop here: ${d.why}.${budget.overCap() ? '' : ' Say "continue" to go on.'}` : null);

  function runNext(budgetSnap?: BudgetStatus, paused?: boolean): void {
    const ch = ctx.channel;
    if (ctx.stopping || ctx.current || !ch) return;
    endLostRuns();
    if (Date.now() >= retryAt) {
      retryAt = Infinity;
      void settle();
      void showMissing();
      refreshLate(ctx);
    }
    const overCap = budgetSnap ? budgetSnap.blocked === 'month_cap' : budget.overCap();
    if (overCap) return endQueue(ch);
    if (paused ?? db.isPaused(guildCfg.name)) return;
    const row = db.nextWaiting(guildCfg.name);
    // A row that needs the game waits in the queue while the tab logs in after an idle logout.
    if (!row || ctx.idle?.hold(row) || !db.startInstruction(row.id)) return;
    const p: Promise<void> = runOne(row, ch)
      .catch(err => {
        log(`instruction ${row.id} failed: ${errText(err)}`);
        if (!ctx.stopping) {
          try { endRun(row, FRIENDLY_ERROR_SUMMARY, 'failed'); } catch { /* db is gone */ }
        }
      })
      // Whatever ended the run, its message must not say that the work goes on.
      .then(() => settle())
      .finally(() => { if (inFlight === p) inFlight = null; });
    inFlight = p;
  }

  /**
   * Ends a run that has no result of its own. A player request keeps the outcome, so a button can take it further.
   * Returns false when the row does not run.
   */
  function endRun(row: InstructionRow, summary: string, outcome: Ended): boolean {
    return db.raw.transaction(() => {
      if (!db.finishInstruction(row.id, 'stopped', summary, 0)) return false;
      const request = requestOf(row);
      if (request !== null) db.saveRequestOutcome(row.id, request, outcome);
      return true;
    })();
  }

  /**
   * Ends the whole queue at the monthly cap: no row can start before the reset. A row that waits for it keeps the
   * account in the game, stops the timers and the review, and runs weeks after anybody wanted it.
   */
  function endQueue(ch: TextChannel): void {
    const reached = 'my budget is used up';
    const spec = ctx.getGoalSpec();
    if (spec?.autopilot && ctx.stopAutopilot(reached)) sayAutopilotOff(ch, spec, `${reached}.`);
    const lost = endNextSteps(ctx, { summary: `Stopped: ${reached}.`, why: 'My budget is used up, so I stopped here.' });
    const ended = db.listQueue(guildCfg.name).filter(r => r.status === 'waiting' && cancelWaiting(ctx, r.id, `Stopped: ${reached}.`));
    if (!lost.length && !ended.length) return;
    void settle();
    void ctx.card?.update();
    const requests = ended.filter(r => r.wake === 'instruction');
    if (!requests.length) return;
    log(`waiting instructions ${requests.map(r => r.id).join(', ')} ended: ${reached}`);
    const list = requests.slice(0, CAP_NOTE_MAX).map(r => `- ${oneLine(clean(rowDisplayText(r)), 100)} (${wakeLabel(r.wake, r.user)})`);
    if (requests.length > CAP_NOTE_MAX) list.push(`- and ${requests.length - CAP_NOTE_MAX} more`);
    const reset = dayName(periodBounds(new Date(), cfg.spendResetDay).end);
    const content = `My budget is used up, so I took ${requests.length > 1 ? 'these requests' : 'this request'} out of the queue:\n${list.join('\n')}\nI play again from ${reset}. Please ask me again then.`;
    void ch.send({ content: cleanUntrusted(content), allowedMentions: { parse: [] } }).catch(err => {
      log(`send failed: ${errText(err)}`);
      for (const r of requests) lateResult(r.id, r.id);
    });
  }

  /** Ends the rows that say that they run while nothing runs: their end was not saved, because the disk was full. */
  function endLostRuns(): void {
    try {
      let row = db.runningInstruction(guildCfg.name);
      while (row && endRun(row, FRIENDLY_ERROR_SUMMARY, 'failed')) {
        log(`instruction ${row.id} had no saved end: stopped`);
        void settle();
        void showMissing();
        row = db.runningInstruction(guildCfg.name);
      }
    } catch { /* The next tick tries again. */ }
  }

  /** A run of a row, from its start to its result. */
  interface Run {
    row: InstructionRow;
    ch: TextChannel;
    cur: RunningInstruction;
    wake: WakeKind;
    /** The request and the step, when the row goes on with a request. */
    chainIn: ContinuationChain | null;
    /** The request of a player, or a step of one. Only these keep an outcome and get buttons. */
    played: boolean;
    /** The "Working on" message, and the changes to it that are on their way. */
    msg: Message | null;
    edits(): Promise<unknown>;
    /** The account, the dialogue and the goal before the first action. */
    startState: ReturnType<typeof eventState>;
    dialogueStart: Pick<BotWorldState, 'tick' | 'revision'> | null;
    startGoal: ReturnType<typeof ctx.goalProgress>;
    startGoalMet: boolean;
  }
  type End = ReturnType<typeof saveResult>;

  /** Keeps a map of the walk on the "Working on" message until stop(). `edit` is its last change. */
  function showRoute(msg: Message, cur: RunningInstruction): { edit: Promise<unknown>; stop: () => void } {
    const map = { edit: Promise.resolve() as Promise<unknown>, stop: () => {} };
    if (!cfg.cards || !cfg.gameBanner || !ctx.art) return map;
    const { row, abort } = cur;
    const listeners = ctx.art.routeListeners;
    const clock = ctx.now ?? Date.now;
    let next = clock() + 10_000;
    let busy = false;
    let shown = '';
    const active = () => ctx.current === cur && cur.agent && !ctx.stopping && !abort.signal.aborted;
    listeners.set(guildCfg.name, async route => {
      if (!active() || busy || route.instruction !== row.id || clock() < next) return;
      const end = route.points.at(-1);
      const key = JSON.stringify(route.points);
      if (!end || key === shown || (route.points.length < 2 && !shown)) return;
      busy = true;
      next = clock() + 10_000;
      try {
        const png = route.points.length > 1
          ? await ctx.cardSemaphore.acquire(() => renderRouteMap(route.points.slice()))
          : null;
        const latest = ctx.art?.routes.get(guildCfg.name);
        const player = ctx.freshState()?.player;
        if (!active() || !player || latest?.points !== route.points || player.level !== end.level ||
          Math.max(Math.abs(player.worldX - end.x), Math.abs(player.worldZ - end.z)) > 4) return;
        // Only change the attachment. The progress text and Stop button stay in place.
        const files = png ? [pictureFile(png, 'route.png', 'Map of the way that the account walked for this request.')] : [];
        map.edit = msg.edit({ attachments: [], files, allowedMentions: { parse: [] } });
        await map.edit;
        shown = png ? key : '';
      } catch {
        log('Cannot update the map on the progress message.');
      } finally {
        busy = false;
      }
    });
    map.stop = () => { listeners.delete(guildCfg.name); };
    return map;
  }

  /** One row: its "Working on" message, the work of the AI, then the saved result and its message. */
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
      gainedItems: {},
      bank: {},
    };
    ctx.current = cur;
    ctx.pendingAlerts.length = 0;
    let backstop: ReturnType<typeof setTimeout> | null = null;
    let editTimer: ReturnType<typeof setTimeout> | null = null;
    let map: ReturnType<typeof showRoute> | undefined;
    let isReview = false;
    try {
      const wake = (WAKE_KINDS as readonly string[]).includes(row.wake) ? (row.wake as WakeKind) : 'instruction';
      // Old queued rows can contain a 600-character preview. Never guess which limits were cut.
      const chainIn = wake === 'continue' ? parseContinuation(row.text) : null;
      const original = chainIn ? db.getInstruction(chainIn.rootId) : null;
      const validRoot = original && original.guild === row.guild && original.wake === 'instruction'
        && original.userId === row.userId && original.status === 'done';
      const played = wake === 'instruction' || !!validRoot;
      if (chainIn && validRoot) {
        chainIn.request = original.text;
        row.text = continuationText(chainIn);
      }
      isReview = wake === 'review';
      ctx.step = null;
      if (wake === 'autopilot') {
        await runAutopilot(row, ch, cur);
        return;
      }
      autopilotMsg = null;

      const lines: string[] = [];
      const header = requestHead(ctx, 'Working on', { ...row, wake });
      const body = () => cleanUntrusted(`${header}\n${lines.slice(-8).map(l => `- ${ctx.art?.progress(l) ?? l}`).join('\n')}`);
      const stopComponents = [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${STOP_BTN_PREFIX}${row.id}`)
            .setLabel('Stop')
            .setStyle(ButtonStyle.Danger),
        ),
      ];
      // A request that waited can be far up in the channel. The link shows which message this work answers.
      const askedIn = wake === 'instruction' && startedAt - row.createdAt >= REPLY_LINK_AFTER_MS ? db.messageIdOf(row.id) : null;
      const replyTo = askedIn ? { reply: { messageReference: askedIn, failIfNotExists: false } } : {};
      const msg = isReview
        ? null
        : await ch.send({ content: body(), components: stopComponents, allowedMentions: { parse: [], repliedUser: false }, ...replyTo })
            .catch(err => { log(`send failed: ${errText(err)}`); return null; });
      keepMessage(row, msg?.id);
      // The result that promised this step says that the step runs, and Stop is under this message now.
      if (chainIn && validRoot) void refreshResult(ctx, db.lastResultOf(chainIn.rootId));
      if (ctx.stopping || abort.signal.aborted) {
        if (settledByShutdown.has(cur)) return;
        if (interruptedOnlyByShutdown(cur)) requeue(cur);
        else {
          const by = stopper(cur);
          endRun(row, by ? `Stopped by ${by} before I started.` : 'Stopped before start.', 'stopped');
          showed(row, await deliverResult(msg, ch, savedResult(ctx, db.getInstruction(row.id)!), log));
        }
        return;
      }

      let pendingEdit: Promise<unknown> = Promise.resolve();
      if (msg) map = showRoute(msg, cur);
      const scheduleEdit = () => {
        if (editTimer || !msg || ctx.stopping) return;
        editTimer = setTimeout(() => {
          editTimer = null;
          if (ctx.stopping) return;
          pendingEdit = msg.edit({ content: body(), allowedMentions: { parse: [] } }).catch(() => {});
        }, 3_000);
      };

      const models = modelsFor(budget.status(), cfg);
      const initial = !isReview ? ctx.freshState() : null;
      const startState = initial ? eventState(initial) : null;
      observeBank(cur.bank, initial, true);
      // What the client still shows from before belongs to nobody in this request.
      ctx.deeds.observe(initial, null);
      const dialogueStart = initial && { tick: initial.tick, revision: initial.revision };
      // What turns green after this read belongs to this request.
      if (!isReview) await bounded(ctx.quests.sync(), QUEST_LIST_MS);
      const startGoal = !isReview ? ctx.goalProgress() : null;
      const startGoalMet = startGoal?.progress?.met === true;
      log(`instruction ${row.id} started (${wake}, ${models.model})`);
      if (!isReview) {
        if (link.tabStatus() === 'in_game') link.startFrames();
        void ctx.card?.instructionStarted();
      }

      const onProgress = (raw: string) => {
        log(`instruction ${row.id} step: ${raw}`);
        const line = progressText(raw);
        if (lines.at(-1) === line) return;
        lines.push(line);
        ctx.step = line;
        if (!isReview) scheduleEdit();
      };
      backstop = setTimeout(() => { log(`instruction ${row.id} passed its time limit: stopped`); abort.abort('time_cap'); }, cfg.maxInstructionMs + TIME_CAP_GRACE_MS);

      // A continuation may spend only what is left of the dollar limit of its request.
      const usdCap = chainIn
        ? Math.max(0, Math.min(cfg.maxInstructionUsd, cfg.continueMaxUsd - db.requestSpend(guildCfg.name, chainIn.rootId)))
        : cfg.maxInstructionUsd;
      const recentChat = wake === 'instruction' ? ctx.instructionHistory?.get(row.id) : undefined;
      ctx.instructionHistory?.delete(row.id);
      const result: InstructionResult = wake === 'continue' && !validRoot
        ? { summary: 'I cannot recover the original limits. Please send the full request again.', turns: 0, usd: 0, model: models.model, escalated: false, stopReason: 'finished', finishStatus: 'blocked', lastFrame: null }
        : await runInstruction(makeDeps(onProgress, models, usdCap), chainIn ? continuationText(chainIn) : row.text, row.user, abort.signal, wake, { escalateFromStart: wake === 'trigger_urgent', restarted: row.startedAt !== null, ...(recentChat?.length ? { recentChat } : {}) })
        .catch(err => {
          log(`instruction ${row.id} errored: ${errText(err)}`);
          return { summary: FRIENDLY_ERROR_SUMMARY, turns: 0, usd: 0, model: models.model, escalated: false, stopReason: 'error' as const, lastFrame: null };
        });

      clearTimeout(backstop);
      ctx.script = null;
      if (editTimer) clearTimeout(editTimer);
      log(`instruction ${row.id} ended: ${result.stopReason}, ${result.turns} turns, $${result.usd.toFixed(3)}${result.escalated ? `, escalated to ${result.model}` : ''}`);

      // Only the stop of the bot ended this run.
      const cut = (result.stopReason === 'aborted' || result.stopReason === 'error') && abort.signal.aborted && interruptedOnlyByShutdown(cur);
      // The quest list goes first: it records a quest that the last action finished. A stop still counts until then.
      const questList = isReview || cut ? null : await bounded(ctx.quests.sync(), QUEST_LIST_MS);
      cur.agent = false;
      if (settledByShutdown.has(cur) || cur.requeuedByShutdown) return;
      if (cut) {
        requeue(cur);
        log(`instruction ${row.id} runs again after the restart`);
        return;
      }
      if (result.stopReason === 'aborted') result.summary = stoppedSummary(cur);
      else if (result.finishStatus === 'more' && abort.signal.reason === 'user') {
        // The AI had its last word before the stop. Its report stays, and the request ends here.
        result.stopReason = 'aborted';
        result.summary += `\n${stoppedSummary(cur)}`;
      }
      const run: Run = {
        row, ch, cur, wake, chainIn, played, msg, edits: () => Promise.allSettled([pendingEdit, map?.edit]),
        startState, dialogueStart, startGoal, startGoalMet,
      };
      const end = saveResult(run, result, !!questList);
      if (isReview) {
        const snippet = oneLine(cleanUntrusted(result.summary), 240);
        ctx.advLog?.add(`📝 ${WAKE_LABELS.review}: ${snippet || 'Done.'}`);
        return;
      }
      await showResult(run, result, end);
    } finally {
      map?.stop();
      if (backstop) clearTimeout(backstop);
      if (editTimer) clearTimeout(editTimer);
      if (link.framesActive()) link.stopFrames();
      ctx.pendingAlerts.length = 0;
      ctx.instructionHistory?.delete(row.id);
      ctx.script = null;
      ctx.current = null;
      ctx.step = null;
      if (!ctx.stopping) {
        if (!isReview) {
          void ctx.card?.instructionEnded();
          void ctx.quests.refresh().catch(err => log(`quest journal not refreshed: ${errText(err)}`));
        }
        try { ctx.runTick(); } catch (err) { log(`tick after instruction failed: ${errText(err)}`); }
        runNext();
      }
    }
  }

  /** Judges a result by what the game shows, and saves it together with its next step. `questsRead`: the quest list is fresh. */
  function saveResult({ row, cur, wake, chainIn, played, startState }: Run, result: InstructionResult, questsRead: boolean) {
    const isReview = wake === 'review';
    // One observation for the persisted outcome, channel reply, receipt and event.
    const fresh = !isReview ? ctx.freshState() : null;
    const endState = fresh ? eventState(fresh) : null;
    observeBank(cur.bank, fresh);
    ctx.deeds.observe(fresh, cur);
    cur.xp = xpBetween(startState, endState);
    const rootId = chainIn?.rootId ?? row.id;
    // A player can take an ended request further, and a restart can cut a request. The work from before counts,
    // and when its counts are lost a low count proves nothing.
    const resumed = chainIn ? null : workBefore(row.id);
    const earlier = chainProgress.get(rootId) ?? (resumed && chainProgress.get(resumed.rootId))
      ?? (chainIn || resumed || row.startedAt !== null ? { gained: {}, banked: {}, partial: true } : undefined);
    let proof: Finding[] = [];
    if (played && result.stopReason === 'finished' && (result.finishStatus === 'done' || result.finishStatus === 'unverified')) {
      const verdict = judgeRequest(chainIn?.request ?? row.text, cur, startState, endState,
        {
          count: () => Math.max(db.requestQuests(guildCfg.name, rootId, row.id), cur.questCompletions?.length ?? 0),
          state: name => ctx.quests.state(name, questsRead),
        },
        result, earlier);
      proof = verdict.proof;
      if (verdict.correction) Object.assign(result, verdict.correction);
    }
    if (played) {
      chainProgress.delete(rootId);
      chainProgress.set(rootId, addStepProgress(earlier, cur));
      if (chainProgress.size > MAX_CHAIN_PROGRESS) chainProgress.delete(chainProgress.keys().next().value!);
    }
    // A crash must not leave a finished step without its promised next step.
    const { cont, outcome, ended } = db.raw.transaction(() => {
      db.finishInstruction(row.id, result.stopReason === 'aborted' ? 'stopped' : 'done', result.summary.slice(0, 2_000), result.usd);
      const cont = queueContinuation(row, wake, result, chainIn);
      const outcome = result.stopReason !== 'finished' ? result.stopReason
        : result.finishStatus === 'more' ? (cont.next ? 'continuing' : 'incomplete')
        : result.finishStatus === 'done' ? 'finished' : result.finishStatus ?? 'unverified';
      const ended = endedOf(outcome);
      if (played) db.saveRequestOutcome(row.id, rootId, ended);
      if (played && (ended === 'done' || ended === 'unverified') && !inStory(rootId)) {
        db.addFeat(guildCfg.name, { kind: 'request' }, playerOf(row));
      }
      return { cont, outcome, ended };
    })();
    return { fresh, endState, proof, cont, outcome, ended };
  }

  /** Draws the receipt card with the view of the game, and the cards that belong to the request. */
  async function drawPictures(
    { row, cur, wake, dialogueStart }: Run, result: InstructionResult, { fresh, ended }: End, receiptData: NonNullable<typeof ctx.lastReceipt>,
  ): Promise<{ files: AttachmentBuilder[]; onCard: boolean }> {
    if (cfg.cards && fresh?.equipment && link.tabStatus() === 'in_game') {
      const hat = fresh.equipment.find(item => item.slot === 0);
      const head = await bounded(equippedHead(ctx, hat?.id), 750);
      if (head) receiptData.chathead = head;
    }

    // O5 + O6: Stop frame polling before rendering cards; in split mode use frame: 'latest' when fresh
    // so PNG bytes do not round-trip through the bot process.
    const files: AttachmentBuilder[] = [];
    const latest = link.latestFrame();
    const latestValid = latest && Date.now() - latest.at < FRAME_FRESH_MS && isCardFrame(latest.png) ? latest.png : null;
    let shot: Uint8Array | null = null;
    let receiptPng: Uint8Array | null = null;
    let viewEmbedded = false;

    const receiptSubject: CardSubject = { kind: 'instruction_done', instruction: rowDisplayText(row), outcome: result.summary };
    if (cfg.cards && ctx.splitMode && latestValid) {
      cur.framesStopped = true;
      link.stopFrames();
      receiptPng = await ctx.draw(receiptSubject, 'latest').catch(err => { log(`receipt card not drawn: ${errText(err)}`); return null; });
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
        receiptPng = await ctx.draw(receiptSubject, view).catch(err => { log(`receipt card not drawn: ${errText(err)}`); return null; });
        if (receiptPng && view) viewEmbedded = true;
      }
    }

    if (receiptPng) {
      const request = capCodePoints(rowDisplayText(row), 250).replace(/[\s.]+$/, '');
      const alt = [`Receipt card. ${RECEIPT_LABELS[ended]}: ${request}.`, proofText(receiptData), receiptData.summary];
      files.push(pictureFile(receiptPng, 'receipt.png', cleanUntrusted(alt.filter(Boolean).join(' '))));
    }
    if (!viewEmbedded && shot) files.push(pictureFile(shot, 'frame.png', 'The game view at the end of this request.'));

    const showKind = cfg.cards && wake === 'instruction' && (ended === 'done' || ended === 'reply') ? showCardKind(row.text) : null;
    const shown = showKind && showKind !== 'frame' ? ctx.infoCard(showKind) : null;
    if (showKind && showKind !== 'frame' && !shown) log(`${showKind} card: no data to draw`);
    if (shown) {
      const infoPng = await drawInspection(ctx, shown);
      if (infoPng) files.push(pictureFile(infoPng, inspectionFilename(shown.req.kind, infoPng), cleanUntrusted(shown.facts)));
    }

    if (cfg.cards && fresh && dialogueStart && (wake === 'instruction' || wake === 'continue') && showKind !== 'dialogue') {
      const data = dialogueData(fresh, clean, dialogueStart);
      if (data) {
        if (receiptData.chathead) data.chathead = receiptData.chathead;
        const page = await drawInspection(ctx, { req: { kind: 'dialogue', data }, facts: '' });
        if (page) files.push(pictureFile(page, inspectionFilename('dialogue', page), 'The words of the NPC in this request.'));
      }
    }
    return { files, onCard: receiptPng !== null };
  }

  /** Shows a saved result: the receipt, the text and the buttons in the message of the run, and the line in the log. */
  async function showResult(run: Run, result: InstructionResult, end: End): Promise<void> {
    const { row, ch, cur, wake, chainIn, played, msg, startState, startGoal, startGoalMet } = run;
    const { fresh, endState, proof, cont, outcome, ended } = end;
    if (fresh) ctx.rememberSeen(fresh);
    ctx.lastReceipt = buildReceipt({
      by: wake === 'instruction' || wake === 'continue' ? row.user : WAKE_LABELS[wake],
      ended,
      instruction: rowDisplayText(row),
      summary: result.summary,
      turns: result.turns,
      costUsd: result.usd,
      durationMs: Date.now() - cur.startedAt,
      changes: receiptChanges(startState, endState, cur.bank),
    }, clean);

    const facts = proof.map(p => ({ state: p.state, text: capCodePoints(clean(p.text), 160) })).filter(p => hasVisible(p.text));
    // The receipt has five lines. The last one shows a doubt, so a cut list never looks like full proof.
    if (facts.length > 5) facts.splice(4, Infinity, facts.slice(4).find(p => p.state !== 'yes') ?? facts[4]!);
    if (facts.length) {
      ctx.lastReceipt.proof = facts;
      // The strip under the report shows these lines, so the report does not repeat them.
      const report = ctx.lastReceipt.summary.split('\n').filter(l => !facts.some(p => p.text === l.trim())).join('\n');
      if (hasVisible(report)) ctx.lastReceipt.summary = report;
    }

    if (cur.questCompletions?.length) {
      // Only publish catalog names. The ledger may also hold an unrecognised model suggestion.
      const entries = questsData({ finished: cur.questCompletions.map(name => ({ name, at: 0 })) }, 0).completed;
      const known = entries.filter(q => q.qp !== undefined).slice(0, 3);
      if (known.length) ctx.lastReceipt.questCompletions = known;
    }

    // The result is saved. When the bot stops, or a picture fails, the channel gets it as plain text.
    const drawn = ctx.stopping ? undefined : await untilStop(drawPictures(run, result, end, ctx.lastReceipt)
      .catch(err => { log(`pictures not drawn: ${errText(err)}`); return undefined; }));
    const { files, onCard } = drawn ?? { files: [], onCard: false };
    const cleanedSummary = cleanUntrusted(result.summary);
    // A blocked end asks the players something: its summary is in the text, not only on the card.
    const fullOnCard = onCard && (ended === 'done' || ended === 'reply' || ended === 'continuing') && cleanedSummary.length <= RECEIPT_SUMMARY_MAX && receiptLines(cleanedSummary) <= RECEIPT_LINES_MAX;
    const head = requestHead(ctx, RECEIPT_LABELS[ended], { ...row, wake });
    const b = budget.status();
    const cost = fullOnCard ? '' : `${result.turns} turn${result.turns === 1 ? '' : 's'}, $${result.usd.toFixed(2)} · `;
    const spendLine = cfg.showSpend && `-# ${cost}$${b.periodSpentUsd.toFixed(2)} of $${b.monthlyCapUsd.toFixed(2)} spent this period`;
    // Without a card the facts go in the text.
    const shows = !onCard && proofText(ctx.lastReceipt);
    const factLine = shows && `-# ${shows}`;
    const highlights = ctx.art?.highlights(ctx.lastReceipt);
    const content = resultText(ctx, [head, !fullOnCard && result.summary].filter(Boolean).join('\n'),
      [spendLine, continuationNote(cont), factLine].filter(Boolean).join('\n'));
    const extra = highlights ? cleanUntrusted(highlights) : '';
    // A refused request has no button, and an idea must never cost the player the result.
    let components: ReturnType<typeof resultRow> = [];
    try {
      if (played) components = resultRow(row.id, result.stopReason === 'refusal' ? 'reply' : ended, nextIdeas(ctx.ideaFacts(), 2, chainIn?.request ?? row.text));
    } catch (err) {
      log(`no next moves for #${row.id}: ${errText(err)}`);
    }
    const done = {
      content: extra && content.length + extra.length < DISCORD_MAX ? content + '\n' + extra : content,
      components, files, allowedMentions: { parse: [] as [] },
    };
    await untilStop(run.edits());
    // The player knows of a stop of their own, and a request that goes on is not over.
    const over = played && ended !== 'continuing' && !(row.userId && cur.stoppedById === row.userId);
    showed(row, await deliverResult(msg, ch, done, log, over ? callPlayer(ctx, chainIn?.rootId ?? row.id, done) : null));
    // A stop or a pause that cancelled the next step while the pictures were drawn found no message to change.
    if (played && db.requestOutcome(row.id) !== ended) await refreshResult(ctx, row.id);
    // The log line of an unverified request says this itself.
    ctx.emit(receiptEvent(rowDisplayText(row), `${outcome}: ${result.summary.replace(`\n${NOT_CHECKED}`, '')}`, clean), true, wake === 'instruction' || wake === 'continue' ? row.user : undefined);
    const endGoal = ctx.goalProgress();
    if (
      !ctx.stopping
      && endGoal
      && endGoal.spec.autopilot === null
      && endGoal.progress?.met
      && endGoal.spec.startedAt !== lastCelebratedGoalStartedAt
      && !(startGoal && startGoal.spec.startedAt === endGoal.spec.startedAt && startGoalMet)
    ) {
      lastCelebratedGoalStartedAt = endGoal.spec.startedAt;
      await celebrate(endGoal.spec, endGoal.progress, 0).catch(err => log(`goal celebration failed: ${errText(err)}`));
    }
  }

  /** The first thing after a start: what the last process left open in the channel gets its end. */
  function repair(): Promise<void> {
    void showMissing();
    void inTurn(async () => { for (const id of db.brokenPromises(guildCfg.name)) void refreshResult(ctx, id); });
    refreshLate(ctx);
    return settle();
  }

  async function stopRunning(): Promise<void> {
    shutdown.abort();
    ctx.current?.abort.abort('shutdown');
    const running = inFlight;
    if (!running) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([running.then(() => true), new Promise<false>(r => { t = setTimeout(() => r(false), ctx.stopWaitMs ?? STOP_WAIT_MS); })]);
    clearTimeout(t);
    if (!ended) {
      const cur = ctx.current;
      if (cur?.agent && !interruptedOnlyByShutdown(cur)) {
        log('the stopped instruction did not end in time; it stays stopped');
        settledByShutdown.add(cur);
        try { endRun(cur.row, stoppedSummary(cur), 'stopped'); } catch { /* db is gone */ }
        void settle();
      } else if (cur?.agent) {
        log('the instruction did not end in time; it runs again after the restart');
        if (!settledByShutdown.has(cur) && !cur.requeuedByShutdown) {
          requeue(cur);
          void settle();
        }
      } else {
        log('the instruction wrap-up did not end in time; the next start brings its message up to date');
      }
    }
  }

  return {
    runNext,
    /** Bounded: a slow Discord must not hold back the start of the bot. */
    repair: () => bounded(repair(), REPAIR_WAIT_MS),
    stopRunning,
    settle,
    retryLater,
    notStarted,
    lateResult,
    /** The wake context block; exposed for tests of what each wake kind sees. */
    wakeContext,
  };
}
