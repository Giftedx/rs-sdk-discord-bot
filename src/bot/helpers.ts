// Small pure parts of the bot wiring, kept here so that they have unit tests.
import type { CardDataMap, CardKind, ReceiptItem, ReceiptSkill } from '../cards/templates';
import { held, lostItems, totalLevel, type CompactState as EventState, type GameEvent } from '../events/diff';
import type { CardSubject } from '../discord/posts';
import type { CardButton, CardView, SkillSample } from '../discord/status-card';
import type { ChannelLine } from './addressee';
import { MAX_INSTRUCTION_CHARS } from './queue';
import { sanitizeDiscordText, type SecretSource } from '../shared/sanitize';

// A lock per key. Guilds that share a box user share one key, because the job runner kills
// every process of the box user after a job.
export function createKeyedLock() {
  const tails = new Map<string, Promise<void>>();
  // With a signal, an abort ends the wait at once. fn then runs without the lock and must check
  // the signal first. The chain stays in order: the next waiter still waits for `before`.
  return async function withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const before = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>(r => { release = r; });
    const tail = before.then(() => mine);
    tails.set(key, tail);
    // Delete the key only when this tail settles. An aborted waiter releases early, while the
    // holder before it still runs; a delete then would let the next caller pass that holder.
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    if (signal && !signal.aborted) {
      let onAbort: () => void = () => {};
      const aborted = new Promise<void>(r => { onAbort = r; signal.addEventListener('abort', onAbort, { once: true }); });
      await Promise.race([before, aborted]);
      signal.removeEventListener('abort', onAbort);
    } else if (!signal) {
      await before;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

export const DEFAULT_MAX_QUEUED_PER_USER = 2;

export type AdmitResult = { ok: true; text: string } | { ok: false; reason: 'full' | 'cooldown' | 'empty' | 'too_long' | 'user_limit' };

// The checks of a new instruction. The queue itself is in the database.
export function createAdmission(opts: { max: number; userCooldownMs: number; now?: () => number; maxTrackedUsers?: number; maxPerUser?: number }) {
  const now = opts.now ?? Date.now;
  const maxTracked = opts.maxTrackedUsers ?? 4_096;
  const maxPerUser = opts.maxPerUser ?? DEFAULT_MAX_QUEUED_PER_USER;
  const lastByUser = new Map<string, number>();
  return (userId: string, text: string, waiting: number, userWaiting = 0): AdmitResult => {
    const t = text.trim();
    if (t === '') return { ok: false, reason: 'empty' };
    if (t.length > MAX_INSTRUCTION_CHARS) return { ok: false, reason: 'too_long' };
    const ts = now();
    const last = lastByUser.get(userId);
    if (last !== undefined && ts - last < opts.userCooldownMs) return { ok: false, reason: 'cooldown' };
    if (waiting >= opts.max) return { ok: false, reason: 'full' };
    if (userWaiting >= maxPerUser) return { ok: false, reason: 'user_limit' };
    // Prune expired cooldown entries once the map grows so unique callers cannot accumulate forever.
    if (lastByUser.size >= 256) {
      const cutoff = ts - opts.userCooldownMs;
      for (const [k, at] of lastByUser) {
        if (at <= cutoff) lastByUser.delete(k);
      }
    }
    lastByUser.delete(userId);
    lastByUser.set(userId, ts);
    while (lastByUser.size > maxTracked) lastByUser.delete(lastByUser.keys().next().value as string);
    return { ok: true, text: t };
  };
}

export const ADMIT_TEXT: Record<Exclude<AdmitResult, { ok: true }>['reason'], string> = {
  full: 'The queue is full. Try again later.',
  cooldown: 'Wait a little before your next instruction.',
  empty: 'Give me an instruction.',
  too_long: 'That instruction is too long.',
  user_limit: 'You already have enough requests waiting in the queue.',
};

export interface ViewInput {
  goal: string | null;
  running: string | null;
  step: string | null;
  hp: { hp: number; maxHp: number } | null;
  queueLength: number;
  spend: { usedUsd: number; capUsd: number };
  budgetNote: string | null;
  tabStatus: string;
  /** Why the tab is out of the game, for example the login message of the server. */
  tabReason?: string | null;
  frame: Uint8Array | null;
  inventory?: { used: number; max: number } | null;
  xpSamples?: SkillSample[];
  lastEvent?: string | null;
  script?: string | null;
  queuePreview?: string[];
  startedAt?: number;
  lastEventAt?: number;
  updatedAt?: number;
  buttons?: CardButton[];
  paused?: boolean;
}

/** The status of the game tab in one line, with the reason when the tab is out of the game. */
export function tabLine(status: string, reason: string | null | undefined): string {
  return status !== 'in_game' && reason ? `${status} (${reason.slice(0, 200)})` : status;
}

export function cardView(v: ViewInput): CardView {
  const note = v.tabStatus !== 'in_game'
    ? `game tab: ${tabLine(v.tabStatus, v.tabReason)}`
    : (v.paused ? 'Paused by operator.' : v.budgetNote ?? undefined);
  return {
    goal: v.goal ?? v.running ?? 'Waiting for an instruction.',
    step: v.running ? v.step ?? 'Starting.' : 'Idle.',
    hp: v.hp,
    queueLength: v.queueLength,
    spend: v.spend,
    running: v.running !== null,
    ...(note ? { note } : {}),
    ...(v.frame ? { frame: v.frame } : {}),
    ...(v.inventory ? { inventory: v.inventory } : {}),
    ...(v.xpSamples && v.xpSamples.length > 1 ? { xpSamples: v.xpSamples } : {}),
    ...(v.lastEvent ? { lastEvent: v.lastEvent } : {}),
    ...(v.running && v.script ? { script: v.script } : {}),
    ...(v.queuePreview && v.queuePreview.length > 0 ? { queuePreview: v.queuePreview } : {}),
    ...(v.startedAt !== undefined ? { startedAt: v.startedAt } : {}),
    ...(v.lastEventAt !== undefined ? { lastEventAt: v.lastEventAt } : {}),
    ...(v.updatedAt !== undefined ? { updatedAt: v.updatedAt } : {}),
    ...(v.buttons && v.buttons.length > 0 ? { buttons: v.buttons } : {}),
  };
}

export interface Receipt {
  by?: string;
  ended?: 'stopped' | 'failed';
  instruction: string;
  summary: string;
  turns: number;
  costUsd: number;
  durationMs?: number;
  skills?: ReceiptSkill[];
  inventory?: ReceiptItem[];
}

const RECEIPT_ROWS = 12;

/** The receipt card data of a finished instruction. The texts come from people and the AI, so
 *  clean() (secrets, the account name, mentions) runs on them before they are cut. */
/** The longest summary that the receipt card shows. */
export const RECEIPT_SUMMARY_MAX = 600;

export type Ended = 'done' | 'stopped' | 'failed';

/** How an instruction ended, for the receipt card and the Done message. */
export function endedOf(stopReason: string): Ended {
  if (stopReason === 'finished' || stopReason === 'no_tools') return 'done';
  if (stopReason === 'refusal' || stopReason === 'error') return 'failed';
  return 'stopped';
}

// Match validateCardData() emptiness check without stripping sanitizeForDiscord's zero-width spaces.
export const hasVisible = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().length > 0;

/** Slices `text` to at most `max` Unicode code points without splitting surrogate pairs. */
export function sliceCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  return Array.from(well).slice(0, max).join('');
}

/** Caps `text` to at most `max` Unicode code points, appending `ellipsis` when truncated. */
export function capCodePoints(text: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return '';
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  const cps = Array.from(well);
  return cps.length > max ? `${cps.slice(0, Math.max(0, max - ellipsis.length)).join('')}${ellipsis}` : cps.join('');
}

export function buildReceipt(v: {
  by?: string; ended?: Ended; instruction: string; summary: string; turns: number; costUsd: number; durationMs: number;
  changes: { skills: ReceiptSkill[]; inventory: ReceiptItem[] };
}, clean: (text: string) => string): Receipt {
  const rawBy = v.by ? clean(v.by).slice(0, 40) : '';
  const rawInstr = clean(v.instruction).slice(0, 300);
  const rawSummary = clean(v.summary).slice(0, RECEIPT_SUMMARY_MAX);
  return {
    ...(hasVisible(rawBy) ? { by: rawBy } : {}),
    ...(v.ended && v.ended !== 'done' ? { ended: v.ended } : {}),
    instruction: hasVisible(rawInstr) ? rawInstr : 'Request',
    summary: hasVisible(rawSummary) ? rawSummary : 'Done.',
    turns: v.turns, costUsd: v.costUsd,
    durationMs: Math.max(0, Math.round(v.durationMs)),
    ...(v.changes.skills.length > 0 ? { skills: v.changes.skills } : {}),
    ...(v.changes.inventory.length > 0 ? { inventory: v.changes.inventory } : {}),
  };
}

/** The skills and items that changed between the start and the end of an instruction. */
export function receiptChanges(before: EventState | null, after: EventState | null): { skills: ReceiptSkill[]; inventory: ReceiptItem[] } {
  if (!before || !after) return { skills: [], inventory: [] };
  const skills: ReceiptSkill[] = [];
  for (const [name, a] of Object.entries(after.skills)) {
    const b = before.skills[name];
    if (b && a.xp > b.xp) skills.push({ name, before: b.level, after: a.level, xp: a.xp - b.xp });
  }
  const eq = before.equipment !== undefined && after.equipment !== undefined;
  const beforeHeld = held(before, eq);
  const afterHeld = held(after, eq);
  const inventory: ReceiptItem[] = [];
  for (const name of new Set([...Object.keys(beforeHeld), ...Object.keys(afterHeld)])) {
    const b = beforeHeld[name] ?? 0;
    const a = afterHeld[name] ?? 0;
    if (a !== b) inventory.push({ name, before: b, after: a });
  }
  return {
    skills: skills.sort((x, y) => y.xp - x.xp).slice(0, RECEIPT_ROWS),
    inventory: inventory.sort((x, y) => Math.abs(y.after - y.before) - Math.abs(x.after - x.before) || x.name.localeCompare(y.name)).slice(0, RECEIPT_ROWS),
  };
}

type DeathEvent = Extract<GameEvent, { kind: 'death' }>;

/**
 * Adds the lost items and a guess of the killer to death events. At hp 0 the items can still be in
 * the inventory, so a death at hp 0 waits for the respawn (at most holdMs), and the inventory after
 * the respawn is compared with the last inventory while alive.
 */
export function createDeathEnricher(opts: { holdMs?: number; now?: () => number } = {}) {
  const holdMs = opts.holdMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let alive: { state: EventState; killer?: string } | null = null;
  let pending: { e: DeathEvent; at: number; before: EventState | null } | null = null;
  const withLost = (e: DeathEvent, before: EventState | null, after: EventState | null): DeathEvent => {
    if (!before || !after) return e;
    const eq = before.equipment !== undefined && after.equipment !== undefined;
    const lost = lostItems(held(before, eq), held(after, eq));
    return lost.length > 0 ? { ...e, lost } : e;
  };
  const enrich = (events: GameEvent[], s: EventState, killerNow: string | undefined): GameEvent[] => {
    const out: GameEvent[] = [];
    for (const e of events) {
      if (e.kind !== 'death') { out.push(e); continue; }
      const killer = killerNow ?? alive?.killer;
      const base: DeathEvent = killer ? { ...e, killer } : { ...e };
      const before = alive?.state ?? null;
      if (s.hp > 0) out.push(withLost(base, before, s));
      else pending = { e: base, at: now(), before };
    }
    if (pending && s.hp > 0) { out.push(withLost(pending.e, pending.before, s)); pending = null; }
    else if (pending && now() - pending.at >= holdMs) { out.push(pending.e); pending = null; }
    if (s.hp > 0 && !pending) {
      const killer = killerNow ?? (s.inCombat ? alive?.killer : undefined);
      alive = killer ? { state: s, killer } : { state: s };
    }
    return out;
  };
  enrich.flushAndReset = (): DeathEvent[] => {
    const out = pending ? [pending.e] : [];
    pending = null;
    alive = null;
    return out;
  };
  return enrich;
}

/** The script name from a progress line of the loop, or null for new code and other lines. */
export function scriptFromProgress(line: string): string | null | undefined {
  const m = /^Running saved script `([^`]{1,100})`\.$/.exec(line);
  if (m) return m[1]!;
  return line === 'Running new code.' ? null : undefined;
}

/** The short context that goes before each wake of the AI. */
export function wakeContextText(v: {
  goal: string | null;
  queue: string[];
  tab: string;
  hp: { hp: number; maxHp: number } | null;
  position: { x: number; z: number; plane: number } | null;
  inventoryUsed: number | null;
  routineOnly: boolean;
  timers?: { id: number; due: number; note: string }[];
  includeQueue?: boolean;
}): string {
  return [
    `Goal: ${v.goal ?? 'none set'}.`,
    ...(v.includeQueue !== false
      ? [`Queue: ${v.queue.length === 0 ? 'empty' : `${v.queue.length} waiting, next: ${v.queue[0]!.slice(0, 200)}`}.`]
      : []),
    ...(v.timers && v.timers.length > 0
      ? [`Timers: ${v.timers.slice(0, 5).map(t => `#${t.id} at ${new Date(t.due).toISOString().slice(11, 16)} UTC (${t.note.replace(/\s+/g, ' ').slice(0, 60)})`).join('; ')}.`]
      : []),
    `Game tab: ${v.tab}.`,
    v.hp ? `HP ${v.hp.hp}/${v.hp.maxHp}.` : 'No fresh game state.',
    ...(v.position ? [`Position ${v.position.x}, ${v.position.z}, level ${v.position.plane}.`] : []),
    ...(v.inventoryUsed !== null ? [`Inventory ${v.inventoryUsed}/28.`] : []),
    ...(v.routineOnly ? ['The budget is low: do only routine work, keep it short.'] : []),
  ].join(' ');
}

/** Reads and removes the flag file of the revision check. Null when there is no flag. */
export function takeRevisionFlag(path: string, fs: { read(p: string): string; remove(p: string): void }): string | null {
  let text: string;
  try { text = fs.read(path); } catch { return null; }
  try { fs.remove(path); } catch { /* the next tick tries again; the line is the same */ }
  return text.trim().split('\n')[0]!.slice(0, 300);
}

export type CardRequest = { [K in CardKind]: { kind: K; data: CardDataMap[K] } }[CardKind];

// The card for a post, or null when the subject has no card.
/** Item ids by name, learned from the game states. The event states keep names only, and a card
 *  needs the id to show the item icon. At most max names; the oldest goes first. */
export function createItemIdBook(max = 2_000) {
  const ids = new Map<string, number>();
  return {
    learn(items: readonly { id: number; name: string }[]): void {
      for (const it of items) {
        if (typeof it.name !== 'string' || !Number.isInteger(it.id) || it.id < 0 || it.id > 999_999) continue;
        if (ids.get(it.name) === it.id) continue;
        ids.delete(it.name);
        ids.set(it.name, it.id);
        if (ids.size > max) ids.delete(ids.keys().next().value as string);
      }
    },
    get: (name: string): number | undefined => ids.get(name),
    size: () => ids.size,
  };
}

const withId = <T extends { name: string }>(list: T[], idOf?: (name: string) => number | undefined): (T & { id?: number })[] =>
  list.map(it => {
    const id = idOf?.(it.name);
    return id === undefined ? it : { ...it, id };
  });

// The place of a death: the tile, and the floor when it is not the ground floor.
const placeText = (s: EventState) => `Tile ${s.x}, ${s.z}${s.plane > 0 ? `, floor ${s.plane}` : ''}`;

export function cardFor(subject: CardSubject, state: EventState | null, receipt: Receipt | null, at: Date, idOf?: (name: string) => number | undefined, clean?: (text: string) => string): CardRequest | null {
  switch (subject.kind) {
    case 'level_up':
      return {
        kind: 'level_up',
        data: {
          skill: subject.skill, level: subject.level, xp: state?.skills[subject.skill]?.xp ?? 0, from: subject.from,
          ...(state && Object.keys(state.skills).length > 0 ? { totalLevel: totalLevel(state) } : {}),
        },
      };
    case 'death': {
      const rawKiller = subject.killer ? (clean ? clean(subject.killer).slice(0, 40) : subject.killer) : '';
      const killer = hasVisible(rawKiller) ? rawKiller : undefined;
      return {
        kind: 'death',
        data: {
          place: state ? placeText(state) : 'Unknown place', time: `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
          ...(subject.lost && subject.lost.length > 0 ? { items: withId(subject.lost.slice(0, 28), idOf) } : {}),
          ...(killer ? { killer } : {}),
        },
      };
    }
    case 'instruction_done':
      if (!receipt) return null;
      return { kind: 'instruction_receipt', data: receipt.inventory ? { ...receipt, inventory: withId(receipt.inventory, idOf) } : receipt };
    case 'recap': {
      const r = subject.recap;
      const totalXp = (r.xpBySkill ?? []).reduce((sum, x) => sum + Math.max(0, Math.round(x.xp)), 0);
      const counts: { label: string; value: number; display?: string }[] = [
        { label: 'Level-ups', value: r.levelUps },
        { label: 'Items', value: r.items },
        ...(r.distinctItems !== undefined ? [{ label: 'Distinct loot', value: r.distinctItems }] : []),
        ...(r.coins !== undefined && r.coins > 0 ? [{ label: 'Coins', value: r.coins }] : []),
        { label: 'Deaths', value: r.deaths },
        { label: 'Instructions', value: r.instructions },
        { label: 'Total XP', value: totalXp },
        ...(r.spendUsd !== null ? [{ label: 'Spend', value: Math.round(Math.max(0, r.spendUsd) * 100), display: `$${Math.max(0, r.spendUsd).toFixed(2)}` }] : []),
      ];
      return {
        kind: 'daily_recap',
        data: {
          // The recap counts the 24 hours before "at". The day of the last millisecond names that
          // period, so a recap at 00:00 UTC shows the day that just ended.
          date: new Date(at.getTime() - 1).toISOString().slice(0, 10),
          counts: counts.slice(0, 8),
          ...(r.xpBySkill && r.xpBySkill.length > 0 ? { xp: r.xpBySkill.slice(0, 12) } : {}),
        },
      };
    }
    default:
      return null;
  }
}

export function receiptEvent(instruction: string, outcome: string, clean?: (text: string) => string): GameEvent {
  // Clean before slicing so secrets or account names crossing the cut boundary cannot leak.
  const safeInstruction = clean ? clean(instruction) : instruction;
  const safeOutcome = clean ? clean(outcome) : outcome;
  return { kind: 'instruction_done', instruction: safeInstruction.slice(0, 200), outcome: safeOutcome.slice(0, 300) };
}

/**
 * Coordinates startup abort and awaiting in-flight startup cleanup during shutdown so an early
 * signal cannot skip closing resources or exit before startup settles.
 */
export function createShutdownLifecycle(opts: {
  capMs: number;
  cleanup: () => Promise<void>;
  onShutdown?: () => void;
  onCap?: () => void | Promise<void>;
  capOnCapMs?: number;
  exit: (code: number) => void;
}) {
  const startupAbort = new AbortController();
  let startupDone: Promise<void> | null = null;
  let shutdownPromise: Promise<void> | null = null;

  return {
    startupSignal: startupAbort.signal,
    isShuttingDown: () => shutdownPromise !== null,
    trackStartup<T>(p: Promise<T>, onResolved?: (value: T) => void): Promise<T> {
      startupDone = p.then(
        v => { onResolved?.(v); },
        () => {},
      );
      return p;
    },
    shutdown(code: number): Promise<void> {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        startupAbort.abort();
        const cap = setTimeout(() => {
          void (async () => {
            try {
              if (opts.onCap) {
                let t: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([
                  Promise.resolve().then(() => opts.onCap!()).catch(() => {}),
                  new Promise<void>(r => { t = setTimeout(r, opts.capOnCapMs ?? 2_500); }),
                ]).finally(() => clearTimeout(t));
              }
            } finally {
              opts.exit(code);
            }
          })();
        }, opts.capMs);
        cap.unref?.();
        opts.onShutdown?.();
        await startupDone?.catch(() => {});
        await opts.cleanup();
        clearTimeout(cap);
        opts.exit(code);
      })();
      return shutdownPromise;
    },
  };
}

// Each job gets its own controller, so the orchestrator can stop the job and not the instruction.
export function jobSignal(instruction: AbortSignal): { signal: AbortSignal; abort(reason: string): void; reason(): string | null } {
  const ctl = new AbortController();
  let why: string | null = null;
  // The job signal carries the reason of the instruction abort, so the runner sees a 'shutdown'.
  const onAbort = () => ctl.abort(instruction.reason);
  if (instruction.aborted) onAbort(); else instruction.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctl.signal,
    abort(reason: string) { if (!ctl.signal.aborted) { why = reason; ctl.abort(); } },
    reason: () => why,
  };
}

// A message is for the bot when it mentions the bot user or the role that Discord made for the
// bot (that role has the bot's name, and the mention list of Discord offers both).
export function mentionsBot(userIds: Iterable<string>, roleIds: Iterable<string>, botId: string, botRoleId: string | null): boolean {
  for (const id of userIds) if (id === botId) return true;
  if (botRoleId !== null) for (const id of roleIds) if (id === botRoleId) return true;
  return false;
}

// The instruction text without mentions of the bot (or all mentions when no botIds are given).
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function stripMentions(content: string, botIds?: readonly (string | null | undefined)[]): string {
  if (!botIds) return content.replace(/<@[!&]?\d+>/g, '').trim();
  const ids = botIds.filter((id): id is string => typeof id === 'string' && /^\d+$/.test(id));
  if (ids.length === 0) return content.trim();
  const re = new RegExp(`<@[!&]?(?:${ids.map(escapeRe).join('|')})>`, 'g');
  return content.replace(re, '').trim();
}

// At most `max` events per key in a sliding window.
export function createRateLimit(max: number, windowMs: number, now: () => number = Date.now, maxTrackedKeys = 4_096) {
  const seen = new Map<string, number[]>();
  return (key: string): boolean => {
    const t = now();
    const cutoff = t - windowMs;
    if (seen.size >= 256) {
      for (const [k, times] of seen) {
        if (times.length === 0 || times[times.length - 1]! <= cutoff) seen.delete(k);
      }
    }
    const prev = seen.get(key);
    const list = prev ? prev.filter(x => x > cutoff) : [];
    if (list.length >= max) {
      seen.delete(key);
      seen.set(key, list);
      return false;
    }
    list.push(t);
    seen.delete(key);
    seen.set(key, list);
    while (seen.size > maxTrackedKeys) seen.delete(seen.keys().next().value as string);
    return true;
  };
}

// The "Last:" line of the status card: the newest event that is not an item gain, short.
// A finished request shows as "Finished: <request>", from the stored event data (its text holds the
// whole summary).
export function cardLastEvent(rows: { type: string; text: string; data?: unknown }[], secrets: SecretSource = [], max = 90, names: string[] = [], embedNames = true): string | null {
  const r = rows.find(x => x.type !== 'item_gain' && x.type !== 'wake_skipped');
  if (!r) return null;
  let raw = r.text;
  const d = r.data as { instruction?: unknown; outcome?: unknown } | null | undefined;
  if (r.type === 'instruction_done' && d && typeof d.instruction === 'string') {
    const outcome = typeof d.outcome === 'string' ? d.outcome : '';
    raw = `${/^(finished|done)\b/i.test(outcome) ? 'Finished' : 'Ended'}: ${d.instruction}`;
  }
  // Hide the secrets first, then shorten: a cut through a secret would leave a part that no longer matches.
  const t = sanitizeDiscordText(raw, secrets, names, 'my character', Number.MAX_SAFE_INTEGER, embedNames).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20))}…`;
}

// Runs fn; after a failure waits delaysMs[i] and tries again. After the last delay the error goes
// to the caller, so the count of tries is delaysMs.length + 1.
export async function retryBackoff<T>(
  fn: () => Promise<T>,
  opts: {
    delaysMs: readonly number[];
    onRetry?: (err: unknown, n: number) => void;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<T> {
  const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (signal?.aborted) { resolve(); return; }
    let onAbort: (() => void) | undefined;
    const t = setTimeout(() => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => { clearTimeout(t); resolve(); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  const sleep = opts.sleep ?? defaultSleep;
  for (let n = 1; ; n++) {
    if (opts.signal?.aborted) throw new Error('aborted');
    try {
      return await fn();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const delay = opts.delaysMs[n - 1];
      if (delay === undefined) throw err;
      opts.onRetry?.(err, n);
      await sleep(delay, opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}

// Retries fn until it works or the deadline passes. shouldRetry(err) false or signal abort stops at once.
export async function retryUntil<T>(
  fn: () => Promise<T>,
  opts: {
    deadlineMs: number;
    delayMs: number;
    shouldRetry: (err: unknown) => boolean;
    onRetry?: (err: unknown, n: number) => void;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<T> {
  const now = opts.now ?? Date.now;
  const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (signal?.aborted) { resolve(); return; }
    let onAbort: (() => void) | undefined;
    const t = setTimeout(() => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => { clearTimeout(t); resolve(); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  const sleep = opts.sleep ?? defaultSleep;
  const end = now() + opts.deadlineMs;
  for (let n = 1; ; n++) {
    if (opts.signal?.aborted) throw new Error('aborted');
    try {
      return await fn();
    } catch (err) {
      if (opts.signal?.aborted || !opts.shouldRetry(err) || now() + opts.delayMs > end) throw err;
      opts.onRetry?.(err, n);
      await sleep(opts.delayMs, opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}

/** Bounds concurrent async work (e.g. Chromium card draws or small-model answers). */
export function createSemaphore(max: number, maxQueue = 32) {
  const limit = Math.max(1, Math.floor(max));
  const queueCap = Math.max(0, Math.floor(maxQueue));
  let active = 0;
  const waiters: (() => void)[] = [];
  return {
    active: () => active,
    queued: () => waiters.length,
    async acquire<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= limit) {
        if (waiters.length >= queueCap) throw new Error('semaphore queue full');
        await new Promise<void>(resolve => waiters.push(resolve));
      }
      active++;
      try {
        return await fn();
      } finally {
        active--;
        const next = waiters.shift();
        if (next) next();
      }
    },
  };
}

export interface BufferedChannelMessage<TMember = unknown> {
  id: string;
  author: string;
  isBot: boolean;
  otherBot: boolean;
  member: TMember;
  text: string;
}

/**
 * Per-channel in-memory ring buffer for recent Discord lines.
 * Seeded once from Discord REST on first miss so normal messages require no messages.fetch().
 */
export function createChannelHistoryBuffer<TMember = unknown>(limit = 8, maxRetained = 24) {
  const channels = new Map<string, { seeded: boolean; lines: BufferedChannelMessage<TMember>[] }>();
  const ensure = (channelId: string) => {
    let entry = channels.get(channelId);
    if (!entry) {
      entry = { seeded: false, lines: [] };
      channels.set(channelId, entry);
    }
    return entry;
  };
  const trim = (lines: BufferedChannelMessage<TMember>[]) => {
    if (lines.length > maxRetained) lines.splice(0, lines.length - maxRetained);
  };
  return {
    isSeeded: (channelId: string) => channels.get(channelId)?.seeded === true,
    push(channelId: string, msg: BufferedChannelMessage<TMember>): void {
      const entry = ensure(channelId);
      const idx = entry.lines.findIndex(m => m.id === msg.id);
      if (idx >= 0) entry.lines[idx] = msg;
      else entry.lines.push(msg);
      trim(entry.lines);
    },
    update(channelId: string, id: string, text: string): void {
      const entry = channels.get(channelId);
      if (!entry) return;
      const found = entry.lines.find(m => m.id === id);
      if (found) found.text = text;
    },
    remove(channelId: string, id: string): void {
      const entry = channels.get(channelId);
      if (!entry) return;
      const idx = entry.lines.findIndex(m => m.id === id);
      if (idx >= 0) entry.lines.splice(idx, 1);
    },
    seed(channelId: string, initialOldestFirst: BufferedChannelMessage<TMember>[]): void {
      const entry = ensure(channelId);
      const byId = new Map<string, BufferedChannelMessage<TMember>>();
      for (const m of initialOldestFirst) byId.set(m.id, m);
      for (const m of entry.lines) byId.set(m.id, m);
      entry.lines = [...byId.values()];
      trim(entry.lines);
      entry.seeded = true;
    },
    getBefore(channelId: string, beforeId: string, allowedMember: (m: TMember) => boolean): ChannelLine[] {
      const entry = channels.get(channelId);
      if (!entry) return [];
      const out: ChannelLine[] = [];
      for (const m of entry.lines) {
        if (m.id === beforeId) break;
        if (m.otherBot) continue;
        if (!m.isBot && !allowedMember(m.member)) continue;
        out.push({ author: m.author, isBot: m.isBot, text: m.text });
      }
      return out.slice(-limit);
    },
  };
}
