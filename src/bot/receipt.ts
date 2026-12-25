// Card view, receipt, item-id book, and event-card formatting for one guild.
import type { CardDataMap, CardKind, InstructionReceiptCard, LiveStatusState, ReceiptItem, ReceiptSkill, SkillSample } from '../cards/schema';
import type { CardSubject } from '../discord/posts';
import type { CardButton, CardView } from '../discord/status-card';
import { held, totalLevel, type CompactState as EventState, type GameEvent } from '../events/diff';
import type { WakeBlock } from '../orchestrator/budget';
import { formatPlace } from '../shared/regions';
import type { WakeKind } from '../shared/runtime';
import { cutAtWord, hasVisible, sanitizeDiscordText, type SecretSource } from '../shared/sanitize';
import { isResting } from './idle-logout';
import { prayerData, type InfoState } from './info-cards';

export const WAKE_LABELS: Record<Exclude<WakeKind, 'instruction'>, string> = {
  trigger_urgent: 'Auto-safety check',
  trigger: 'Auto-check',
  timer: 'Scheduled check',
  review: 'Daily notes tidy',
  autopilot: 'Autopilot',
  continue: 'Continuing',
};

export function wakeLabel(wake: WakeKind, user?: string): string {
  // A next step still belongs to the player who asked for the request.
  if (user && (wake === 'instruction' || wake === 'continue')) return `from ${user}`;
  return wake === 'instruction' ? 'Request' : WAKE_LABELS[wake];
}

export interface ViewInput {
  goal: string | null;
  /** The measured progress of a structured goal. */
  goalProgress?: CardView['goalProgress'] | null;
  /** What runs now, in words for players. */
  running: string | null;
  /** The player whose request runs. */
  by?: string | null;
  step: string | null;
  hp: { hp: number; maxHp: number } | null;
  runEnergy?: number;
  prayers?: InfoState['prayers'];
  opponent?: CardView['opponent'];
  queueLength: number;
  spend: { usedUsd: number; capUsd: number };
  /** What the budget allows now (BudgetStatus), and when its period starts again. */
  budget?: { blocked: WakeBlock | null; routineOnly: boolean; resetsAt: number };
  tabStatus: string;
  /** Why the tab is out of the game, for example the login message of the server. */
  tabReason?: string | null;
  frame: Uint8Array | null;
  inventory?: { used: number; max: number } | null;
  xpSamples?: SkillSample[];
  lastEvent?: string | null;
  script?: string | null;
  startedAt?: number;
  lastEventAt?: number;
  updatedAt?: number;
  buttons?: CardButton[];
  paused?: boolean;
  readAll?: boolean;
  place?: string;
  queueItems?: { text: string; user?: string; votes?: number }[];
  quests?: { done: number; total?: number };
  totalLevel?: number;
  combatLevel?: number;
  slayer?: CardView['slayer'];
  showSpend?: boolean;
}

/** The status of the game tab in one line, with the reason when the tab is out of the game. */
export function tabLine(status: string, reason: string | null | undefined): string {
  return status !== 'in_game' && reason ? `${status} (${reason.slice(0, 200)})` : status;
}

/** The reply to an info button that needs the live game while the account rests after an idle logout. */
export const RESTING_CARD_NOTE = 'The account is resting (logged out while idle). Send a request and it logs in again; then this card shows the live game.';

/** RESTING_CARD_NOTE while the account rests after an idle logout, else null. */
export function restingCardNote(status: string, reason: string | null | undefined): string | null {
  return isResting(status, reason) ? RESTING_CARD_NOTE : null;
}

/** Friendly tab status line for players (hides internal enums and raw diagnostics). */
export function friendlyTabNote(status: string, reason?: string | null): string | undefined {
  if (status === 'in_game') return undefined;
  if (isResting(status, reason)) return 'Resting. Send a request and I log back in.';
  if (status === 'login_refused') return 'The game refused my login. An operator needs to check the account.';
  return status === 'starting' ? 'Logging in to the game...' : 'Reconnecting to the game...';
}

/** A day in the words of the players, for example "1 January". */
export const dayName = (at: number): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** What the budget means for the players, without amounts: the card is public. */
function budgetNote(b: NonNullable<ViewInput['budget']>): string | undefined {
  if (b.blocked === 'month_cap') return `My budget is used up. I play again from ${dayName(b.resetsAt)}.`;
  if (b.blocked === 'day_allowance') return 'I save my budget for the rest of the day and make no checks of my own. Your requests still work.';
  return b.routineOnly ? 'My budget runs low, so I play with my smaller model.' : undefined;
}

export function cardView(v: ViewInput): CardView {
  // The game tab can be in game before the first Hitpoints update.
  const hp = v.hp && Number.isInteger(v.hp.hp) && v.hp.hp >= 0 && v.hp.hp <= 255
    && Number.isInteger(v.hp.maxHp) && v.hp.maxHp >= 1 && v.hp.maxHp <= 255 ? v.hp : null;
  // The last saved frame can outlive the session. Only show current resources while logged in.
  const live = v.tabStatus === 'in_game';
  const energy = live ? v.runEnergy : undefined;
  const p = live ? v.prayers : undefined;
  const prayer = p && Number.isInteger(p.prayerLevel) && p.prayerLevel > 0 && p.prayerLevel <= 126
    && Number.isInteger(p.prayerPoints) && p.prayerPoints >= 0 && p.prayerPoints <= 255
    ? prayerData({ prayers: p }) : null;
  let stateKind: LiveStatusState;
  let note: string | undefined;
  let noteTone: 'warn' | 'error' | 'info' | undefined;
  if (v.tabStatus !== 'in_game') {
    stateKind = isResting(v.tabStatus, v.tabReason) ? 'resting' : 'offline';
    note = friendlyTabNote(v.tabStatus, v.tabReason);
    noteTone = v.tabStatus === 'login_refused' ? 'error' : 'info';
  } else if (v.paused) {
    stateKind = 'paused';
    note = 'Paused by an operator. New requests wait in the queue.';
    noteTone = 'warn';
  } else {
    // Without a budget nothing starts, so the card must not say "Ready".
    stateKind = v.running !== null ? 'live' : v.budget?.blocked === 'month_cap' ? 'paused' : 'idle';
    note = v.budget && budgetNote(v.budget);
    if (note) noteTone = 'warn';
  }
  return {
    goal: v.goal ?? '',
    ...(v.running ? { request: v.running, ...(v.by ? { by: v.by } : {}) } : {}),
    ...(v.goalProgress ? { goalProgress: v.goalProgress } : {}),
    step: v.running ? v.step ?? 'Starting.' : 'Idle.',
    hp,
    ...(live && v.opponent ? { opponent: v.opponent } : {}),
    ...(energy !== undefined && Number.isInteger(energy) && energy >= 0 && energy <= 100 ? { runEnergy: energy } : {}),
    ...(prayer ? { prayer: {
      points: prayer.points, level: prayer.level,
      active: prayer.points ? prayer.prayers.filter(x => x.active).map(x => x.name) : [],
    } } : {}),
    queueLength: v.queueLength,
    spend: v.spend,
    ...(v.showSpend ? { showSpend: true } : {}),
    running: v.running !== null,
    stateKind,
    ...(note ? { note } : {}),
    ...(noteTone ? { noteTone } : {}),
    ...(v.frame ? { frame: v.frame } : {}),
    ...(v.inventory ? { inventory: v.inventory } : {}),
    ...(v.xpSamples && v.xpSamples.length > 1 ? { xpSamples: v.xpSamples } : {}),
    ...(v.lastEvent ? { lastEvent: v.lastEvent } : {}),
    ...(v.running && v.script ? { script: v.script } : {}),
    ...(v.startedAt !== undefined ? { startedAt: v.startedAt } : {}),
    ...(v.lastEventAt !== undefined ? { lastEventAt: v.lastEventAt } : {}),
    ...(v.updatedAt !== undefined ? { updatedAt: v.updatedAt } : {}),
    ...(v.buttons && v.buttons.length > 0 ? { buttons: v.buttons } : {}),
    ...(v.readAll !== undefined ? { readAll: v.readAll } : {}),
    ...(v.place ? { place: v.place } : {}),
    ...(v.queueItems && v.queueItems.length > 0 ? { queueItems: v.queueItems } : {}),
    ...(v.quests ? { quests: v.quests } : {}),
    ...(v.totalLevel !== undefined ? { totalLevel: v.totalLevel } : {}),
    ...(v.combatLevel !== undefined ? { combatLevel: v.combatLevel } : {}),
    ...(v.slayer ? { slayer: v.slayer } : {}),
  };
}

export interface Receipt {
  chathead?: InstructionReceiptCard['chathead'];
  questCompletions?: InstructionReceiptCard['questCompletions'];
  proof?: InstructionReceiptCard['proof'];
  by?: string;
  ended?: Exclude<Ended, 'done'>;
  instruction: string;
  summary: string;
  turns: number;
  costUsd: number;
  durationMs?: number;
  skills?: ReceiptSkill[];
  inventory?: ReceiptItem[];
}

const RECEIPT_ROWS = 12;

/** The longest summary that the receipt card shows. */
export const RECEIPT_SUMMARY_MAX = 600;
/** The receipt card cuts the summary after this many drawn lines (clamp11 in src/cards/renderer.ts). */
export const RECEIPT_LINES_MAX = 11;
const RECEIPT_LINE_CHARS = 58;

/** About how many lines the receipt card draws for a summary. Chinese, Japanese, Korean and emoji take two places. */
export function receiptLines(summary: string): number {
  return summary.split(/\n+/).filter(l => l.trim()).reduce((n, l) => {
    const width = Array.from(l).reduce((w, c) => w + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]|\p{Extended_Pictographic}/u.test(c) ? 2 : 1), 0);
    return n + Math.ceil(width / RECEIPT_LINE_CHARS);
  }, 0);
}

const PROOF_MARK = { yes: '✅', no: '❌', unknown: '❔' } as const;
/** What the card shows of the check in the game, for the description of the picture and for a result without a card. */
export function proofText({ ended, proof = [] }: Pick<Receipt, 'ended' | 'proof'>): string {
  if (!proof.length) return '';
  // The renderer draws the seal by the same rule.
  const proven = !ended && proof.every(p => p.state === 'yes');
  return `${proven ? 'Proven. ' : ''}The game shows: ${proof.map(p => `${PROOF_MARK[p.state]} ${p.text.replace(/\.$/, '')}`).join(' · ')}.`;
}

export type Ended = NonNullable<InstructionReceiptCard['ended']>;

export const RECEIPT_LABELS: Record<Ended, string> = {
  done: 'Done', stopped: 'Stopped', failed: 'Failed',
  continuing: 'Continuing', blocked: 'Needs your input', incomplete: 'Unfinished',
  unsuccessful: 'Unsuccessful', unverified: 'Unverified', reply: 'Reply',
};

/** How an instruction ended, for the receipt card and the Done message. */
export function endedOf(stopReason: string): Ended {
  if (stopReason === 'continuing' || stopReason === 'blocked' || stopReason === 'incomplete') return stopReason;
  if (stopReason === 'unsuccessful' || stopReason === 'unverified') return stopReason;
  if (stopReason === 'no_tools') return 'reply';
  if (stopReason === 'finished') return 'done';
  if (stopReason === 'refusal' || stopReason === 'error') return 'failed';
  return 'stopped';
}

/**
 * The receipt card data of a finished instruction. The texts come from people and the AI, so
 * clean() (secrets, the account name, mentions) runs on them before they are cut.
 */
export function buildReceipt(v: {
  by?: string; ended?: Ended; instruction: string; summary: string; turns: number; costUsd: number; durationMs: number;
  changes: { skills: ReceiptSkill[]; inventory: ReceiptItem[] };
}, clean: (text: string) => string): Receipt {
  const rawBy = v.by ? clean(v.by).slice(0, 40) : '';
  const rawInstr = cutAtWord(clean(v.instruction), 300);
  const rawSummary = cutAtWord(clean(v.summary), RECEIPT_SUMMARY_MAX);
  return {
    ...(hasVisible(rawBy) ? { by: rawBy } : {}),
    ...(v.ended && v.ended !== 'done' ? { ended: v.ended } : {}),
    instruction: hasVisible(rawInstr) ? rawInstr : 'Request',
    summary: hasVisible(rawSummary) ? rawSummary : 'Done.',
    turns: v.turns,
    costUsd: v.costUsd,
    durationMs: Math.max(0, Math.round(v.durationMs)),
    ...(v.changes.skills.length > 0 ? { skills: v.changes.skills } : {}),
    ...(v.changes.inventory.length > 0 ? { inventory: v.changes.inventory } : {}),
  };
}

export function bankCountMap(items: readonly { name: string; count: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const it of items) {
    if (it.count > 0 && it.name) m.set(it.name, (m.get(it.name) ?? 0) + it.count);
  }
  return m;
}

/** The bank at the start and at the end of a request. A closed bank carries the items that it last had. */
export interface BankObservations {
  opened?: boolean;
  /** `first` is from before the work. A first look at an open bank can come after the transfer. */
  before?: boolean;
  first?: Map<string, number>;
  last?: Map<string, number>;
  /** What stayed in the backpack each time when the bank had got items: the used slots, and the count of each of those items. */
  deposits?: { slots: number; held: Record<string, number> }[];
  /**
   * The coins at the last look, and what the work made of them so far. A move between the backpack and the bank makes
   * nothing. `most` is the highest sum: a later step can spend what an earlier one made. Absent when the bot missed the start.
   */
  coins?: { bag: number; bank: number | null; made: number; most: number };
}

/** `start`: no work was done before this state. */
export function observeBank(bank: BankObservations | undefined, state: InfoState | null, start = false): void {
  if (!bank || !state) return;
  const isOpen = state.bank?.isOpen === true;
  const bag = state.inventory ? bankCountMap(state.inventory) : null;
  // A closed bank has no items until the first visit after a login.
  const counts = isOpen || state.bank?.items.length ? bankCountMap(state.bank!.items) : null;
  if (bag) {
    const now = { bag: bag.get('Coins') ?? 0, bank: counts && (counts.get('Coins') ?? 0) };
    const was = bank.coins;
    if (start) bank.coins = { ...now, made: 0, most: 0 };
    else if (was) {
      // Coins can come out of a bank that the bot sees for the first time. So that moment makes nothing.
      const known = (was.bank === null) === (now.bank === null);
      const made = was.made + (known ? now.bag + (now.bank ?? 0) - was.bag - (was.bank ?? 0) : 0);
      bank.coins = { ...now, made, most: Math.max(was.most, made) };
    }
  }
  if (isOpen) bank.opened = true;
  if (!counts) {
    // The first counts come from a visit during the work then.
    if (start) bank.before = false;
    return;
  }
  if (!bank.first) {
    bank.first = counts;
    bank.before ??= start || !isOpen;
  }
  const same = bank.last?.size === counts.size && [...counts].every(([name, n]) => bank.last!.get(name) === n);
  // The bot looks every few seconds. New counts at a closed bank mean that a visit ended since the last look.
  const got = isOpen || !same ? [...counts.keys()].filter(name => counts.get(name)! > (bank.first!.get(name) ?? 0)) : [];
  if (got.length && bag) {
    (bank.deposits ??= []).push({ slots: state.inventory.length, held: Object.fromEntries(got.map(name => [name, bag.get(name) ?? 0])) });
  }
  // The same counts prove "nothing changed" only for a bank that is open, with counts from before the work.
  if (same && !(isOpen && bank.before)) return;
  bank.last = counts;
}

/** Held items and bank stock have separate deltas. A consumed gain is neither. */
export function receiptChanges(
  before: EventState | null,
  after: EventState | null,
  bank?: BankObservations,
): { skills: ReceiptSkill[]; inventory: ReceiptItem[] } {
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
  if (bank?.first && bank.last) {
    for (const name of new Set([...bank.first.keys(), ...bank.last.keys()])) {
      const b = bank.first.get(name) ?? 0;
      const a = bank.last.get(name) ?? 0;
      if (a !== b) inventory.push({ name: 'Bank · ' + name, before: b, after: a });
    }
  }
  return {
    skills: skills.sort((x, y) => y.xp - x.xp).slice(0, RECEIPT_ROWS),
    inventory: inventory.sort((x, y) => Math.abs(y.after - y.before) - Math.abs(x.after - x.before) || x.name.localeCompare(y.name)).slice(0, RECEIPT_ROWS),
  };
}

export type CardRequest = { [K in CardKind]: { kind: K; data: CardDataMap[K] } }[CardKind];

/**
 * Item ids by name, learned from the game states. The event states keep names only, and a card
 * needs the id to show the item icon. At most max names; the oldest goes first.
 */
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
    const id = idOf?.(it.name.replace(/^Bank · /, ''));
    return id === undefined ? it : { ...it, id };
  });

const placeText = (s: EventState) => formatPlace(s.x, s.z, s.plane ?? s.level ?? 0);

export function cardFor(subject: CardSubject, state: EventState | null, receipt: Receipt | null, at: Date, idOf?: (name: string) => number | undefined, clean?: (text: string) => string): CardRequest | null {
  switch (subject.kind) {
    case 'level_up':
      return {
        kind: 'level_up',
        data: {
          skill: subject.skill, level: subject.level, xp: state?.skills[subject.skill]?.xp ?? 0, from: subject.from,
          ...(state && Object.keys(state.skills).length > 0 ? { totalLevel: totalLevel(state) } : {}),
          ...(subject.by && hasVisible(subject.by) ? { by: subject.by } : {}),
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
      const some = (label: string, value = 0): { label: string; value: number }[] => value > 0 ? [{ label, value }] : [];
      return {
        kind: 'daily_recap',
        data: {
          date: new Date(at.getTime() - 1).toISOString().slice(0, 10),
          // A day without a death is worth a tile. The other zeros say nothing.
          counts: [
            { label: 'XP gained', value: totalXp },
            ...some('Level-ups', r.levelUps), ...some('Quests', r.quests), ...some('Items', r.items),
            ...some('Coins', r.coins), ...some('Requests', r.requests),
            { label: 'Deaths', value: r.deaths },
            ...(r.spendUsd !== null ? [{ label: 'Spend', value: Math.round(Math.max(0, r.spendUsd) * 100), display: `$${Math.max(0, r.spendUsd).toFixed(2)}` }] : []),
          ],
          ...(r.xpBySkill && r.xpBySkill.length > 0 ? { xp: r.xpBySkill } : {}),
          ...(r.party && r.party.length > 0 ? { party: r.party } : {}),
          ...(r.feats && r.feats.length > 0 ? { feats: r.feats } : {}),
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

/** The "Last:" line of the status card: the newest visible event, shortened after redaction. */
export function cardLastEvent(rows: { type: string; text: string; data?: unknown }[], secrets: SecretSource = [], max = 90, names: string[] = [], embedNames = true): string | null {
  const r = rows.find(x => x.type !== 'item_gain' && x.type !== 'wake_skipped');
  if (!r) return null;
  let raw = r.text;
  const d = r.data as { instruction?: unknown; outcome?: unknown } | null | undefined;
  if (r.type === 'instruction_done' && d && typeof d.instruction === 'string') {
    const outcome = typeof d.outcome === 'string' ? d.outcome : '';
    const ended = endedOf(outcome.split(':', 1)[0]!.trim());
    const label = ended === 'done' ? 'Finished' : ended === 'failed' || ended === 'stopped' ? 'Ended' : RECEIPT_LABELS[ended];
    raw = `${label}: ${d.instruction}`;
  }
  return cutAtWord(sanitizeDiscordText(raw, secrets, names, 'my character', Number.MAX_SAFE_INTEGER, embedNames).replace(/\s+/g, ' ').trim(), max);
}
