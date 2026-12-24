// Card data types, size limits, XP curve helpers, and runtime schema validation.
import { readChathead, type Chathead } from '../shared/chathead';
import { xpForLevel } from '../shared/goal';
import { LANDMARK_RADIUS, MAP_FUNCTIONS, MAX_LANDMARKS, type Landmark } from './route-map';

export type CardKind = 'level_up' | 'death' | 'instruction_receipt' | 'daily_recap' | 'status' | 'live_status' | 'xp_chart' | 'equipment' | 'inventory' | 'bank' | 'skills' | 'ge' | 'shop' | 'prayer' | 'nearby' | 'trade' | 'quests' | 'dialogue' | 'story' | 'board';

export const CARD_KINDS: readonly CardKind[] = ['level_up', 'death', 'instruction_receipt', 'daily_recap', 'status', 'live_status', 'xp_chart', 'equipment', 'inventory', 'bank', 'skills', 'ge', 'shop', 'prayer', 'nearby', 'trade', 'quests', 'dialogue', 'story', 'board'];

/** The wear slots of the 2004 equipment screen. */
export type EquipSlot = 'head' | 'cape' | 'neck' | 'ammo' | 'weapon' | 'body' | 'shield' | 'legs' | 'hands' | 'feet' | 'ring';
export const EQUIP_SLOTS: readonly EquipSlot[] = ['head', 'cape', 'neck', 'ammo', 'weapon', 'body', 'shield', 'legs', 'hands', 'feet', 'ring'];

export interface EquipmentCard {
  /** One entry per worn item. A slot that is not in the list is empty. */
  worn: (CardItem & { slot: EquipSlot })[];
  combatLevel?: number;
  /** The attack style, for example "Accurate (Chop)". */
  style?: string;
}

export interface InventoryCard {
  /** slot: the place in the 4 by 7 grid, 0 to 27. */
  items: (CardItem & { slot: number })[];
  health?: { hp: number; maxHp: number };
  magic?: number;
  rightHandId?: number;
}

export interface BankCard {
  /** When the bot last saw the bank, preformatted, for example "2 hours ago". */
  seen: string;
  /** The first items of the bank, in bank order. */
  items: CardItem[];
  /** The number of different items in the bank. Can be more than items.length. */
  total: number;
}

export interface SkillsCard {
  /** level: the current level (boosted or drained). base: the real level. */
  skills: { name: string; level: number; base: number; xp?: number; progress?: { toNext: number; pct: number } }[];
  combatLevel?: number;
}

export interface GeOffer {
  id?: number;
  name: string;
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  filled: number;
  state: 'open' | 'completed' | 'cancelled';
}

export interface ShopItemCard extends CardItem {
  /** What the shop asks for one, in coins. */
  price: number;
}

export interface ShopCard {
  title: string;
  seen: string;
  items: ShopItemCard[];
}

export interface PrayerCard {
  points: number;
  level: number;
  /** The 15 prayers of 2004, in prayer book order. level: the Prayer level that it needs. */
  prayers: { name: string; level: number; active: boolean }[];
}

/** Bearing in degrees clockwise from north. */
type Proximity = { distance: number; bearing?: number };
export interface NearbyCard {
  area?: string;
  landmarks?: Landmark[];
  npcs: (Proximity & { name: string; level: number; hpPct?: number; npcId?: number; service?: string; tackle?: number[] })[];
  players: (Proximity & { name: string; level: number })[];
  items: (CardItem & Proximity)[];
}

export interface TradeCard {
  partner: string;
  seen: string;
  screen: 'offer' | 'confirm';
  mine: CardItem[];
  theirs: CardItem[];
  myAccepted: boolean;
  theirAccepted: boolean;
}

export interface GeCard {
  /** When the bot last saw the exchange, preformatted. */
  seen: string;
  offers: GeOffer[];
}

export interface QuestEntry {
  name: string;
  qp?: number;
  date?: string;
}

/** A quest in progress with the last finished steps and the open steps of its journal page. */
export interface ActiveQuestEntry {
  name: string;
  done?: string[];
  /** All finished steps, also those that the card leaves out. */
  doneCount?: number;
  next?: string[];
  /** When the bot read the page, preformatted: "2 hours ago". */
  read?: string;
}

export interface QuestsCard {
  completed: QuestEntry[];
  active?: ActiveQuestEntry[];
  /** The names of the other quests in progress. */
  moreActive?: string[];
  notStarted?: number;
  /** When the bot read the quest list of the game. Absent when it never did. */
  read?: string;
  questPoints?: number;
  totalQuests?: number;
  totalQp?: number;
}

export interface CardItem {
  /** The item id, for the icon. Without it the card shows the name. */
  id?: number;
  name: string;
  count: number;
}

/** What the requests of one player did for the account. */
export interface PartyMember {
  name: string;
  levels: number;
  quests: number;
  requests: number;
}

export interface StoryFeat {
  kind: 'level' | 'total' | 'quest' | 'death';
  /** The skill or the quest. */
  name?: string;
  /** The new level or total level. */
  value?: number;
  /** The level at the start of the day, when the day gained more than one. */
  from?: number;
  /** The player whose request did it. */
  by?: string;
  /** Preformatted, for example "today" or "20 Dec". */
  when: string;
}

export interface StoryCard {
  /** Days since the first feat or request. The first day is 1. */
  day: number;
  totalLevel?: number;
  quests?: number;
  /** The number of players in the party. Can be more than party.length. */
  players: number;
  party: PartyMember[];
  /** Newest first. */
  feats: StoryFeat[];
}

export interface LevelUpCard {
  /** The player whose request did it. */
  by?: string;
  skill: string;
  level: number;
  xp: number;
  /** The level before. */
  from?: number;
  totalLevel?: number;
  /** Set by validateCardData from level and xp; input is ignored. Absent at level 99 and above. */
  progress?: { toNext: number; pct: number };
}

export interface DeathCard {
  place: string;
  // Preformatted by the caller, for example "2026-11-27 14:05 UTC".
  time: string;
  items?: CardItem[];
  /** A guess from the game state. The card says so. */
  killer?: string;
}

export interface ReceiptSkill {
  name: string;
  before: number;
  after: number;
  xp: number;
}

export interface ReceiptItem {
  /** The item id, for the icon. */
  id?: number;
  name: string;
  before: number;
  after: number;
}

const RECEIPT_STATES = ['done', 'stopped', 'failed', 'continuing', 'blocked', 'incomplete', 'unsuccessful', 'unverified', 'reply'] as const;

/** One fact that the bot looked up in the game to check a request. */
export interface ProofLine {
  state: 'yes' | 'no' | 'unknown';
  text: string;
}

/** One idea on the notice board, with a picture: a quest, a skill or a tab of the game. */
export interface BoardNote {
  title: string;
  why: string;
  icon?: { quest: string } | { skill: string } | { tab: string };
}
export interface BoardCard {
  notes: BoardNote[];
}

export interface InstructionReceiptCard {
  /** What the game showed about each part of the request. */
  proof?: ProofLine[];
  chathead?: Chathead;
  /** Up to three newly recorded completions, separate from item and XP changes. */
  questCompletions?: QuestEntry[];
  /** Who asked, or the kind of wake. The card shows it as the speaker of the instruction. */
  by?: string;
  /** How the instruction ended. Absent means done. */
  ended?: typeof RECEIPT_STATES[number];
  instruction: string;
  summary: string;
  turns: number;
  costUsd: number;
  durationMs?: number;
  /** Only the skills that changed. */
  skills?: ReceiptSkill[];
  /** Only the items whose count changed. */
  inventory?: ReceiptItem[];
}

export interface DailyRecapCard {
  date: string;
  counts: { label: string; value: number; display?: string }[];
  /** XP gained per skill. */
  xp?: { skill: string; xp: number }[];
  /** The players whose requests made the day, most levels and quests first. */
  party?: PartyMember[];
}

export type LiveStatusState = 'live' | 'idle' | 'resting' | 'paused' | 'offline';

export interface LiveStatusGoal {
  title: string;
  current?: number;
  target?: number;
  pct?: number;
  met?: boolean;
  eta?: string;
  autopilot?: boolean;
}

export interface LiveStatusQueueItem {
  text: string;
  user?: string;
  votes?: number;
}

export interface LiveStatusCard {
  state: LiveStatusState;
  place?: string;
  headline: string;
  detail?: string;
  detailLabel?: string;
  goal?: LiveStatusGoal;
  hp?: { hp: number; maxHp: number };
  opponent?: { npcId: number; name: string; level: number; hpPct: number };
  prayer?: { points: number; level: number; active: string[] };
  runEnergy?: number;
  inventory?: { used: number; max: number };
  quests?: { done: number; total?: number };
  totalLevel?: number;
  combatLevel?: number;
  training?: { name: string; level: number; xpPerHour: number };
  /** The Slayer task, as the game last said it. */
  slayer?: { name: string; left: number };
  queueLength: number;
  queue?: LiveStatusQueueItem[];
  note?: string;
  noteTone?: 'warn' | 'error' | 'info';
  spend?: { usedUsd: number; capUsd: number };
  hint?: string;
}

export interface StatusCard {
  hp: number;
  maxHp: number;
  goal: string;
  skills: { name: string; level: number; xp: number }[];
  items?: CardItem[];
}

/** One stored snapshot of the skills. */
export interface SkillSample {
  time: number;
  skills: Record<string, { level: number; xp: number }>;
}

/**
 * The one rule for a usable skill entry of a SkillSample: a finite level of at least 1 and finite,
 * non-negative XP. The status card, the recap text and the recap chart all use it, so they count
 * the same XP.
 */
export function isValidSkillEntry(k: { level: number; xp: number } | undefined): k is { level: number; xp: number } {
  return k !== undefined && typeof k.level === 'number' && Number.isFinite(k.level) && k.level >= 1
    && typeof k.xp === 'number' && Number.isFinite(k.xp) && k.xp >= 0;
}

/** XP gained per hour. Each series has one value per label. The first series is the total. */
export interface XpChartCard {
  title: string;
  /** One short label per hour, for example "14". */
  labels: string[];
  series: { name: string; values: number[] }[];
}

export interface DialogueCard {
  lines: { player: boolean; speaker: string; text: string; npcId?: number; sequence?: number }[];
  chathead?: Chathead;
}

export interface CardDataMap {
  story: StoryCard;
  board: BoardCard;
  dialogue: DialogueCard;
  level_up: LevelUpCard;
  death: DeathCard;
  instruction_receipt: InstructionReceiptCard;
  daily_recap: DailyRecapCard;
  status: StatusCard;
  live_status: LiveStatusCard;
  xp_chart: XpChartCard;
  equipment: EquipmentCard;
  inventory: InventoryCard;
  bank: BankCard;
  skills: SkillsCard;
  ge: GeCard;
  shop: ShopCard;
  prayer: PrayerCard;
  nearby: NearbyCard;
  trade: TradeCard;
  quests: QuestsCard;
}

/** The width of each card and its largest height. The picture is as high as its content. */
export const CARD_SIZES: Readonly<Record<CardKind, { width: number; height: number }>> = {
  story: { width: 560, height: 1000 },
  board: { width: 640, height: 760 },
  dialogue: { width: 560, height: 1100 },
  level_up: { width: 560, height: 460 },
  death: { width: 560, height: 400 },
  // 548 holds the 512 by 334 game view at its own size, in its frame; 1180 prevents clipping with 6-9 drops + 11-line summary.
  instruction_receipt: { width: 548, height: 1180 },
  daily_recap: { width: 600, height: 680 },
  status: { width: 720, height: 600 },
  // 548 matches instruction_receipt so the 512x334 game view renders crisp 1:1 inside its frame.
  live_status: { width: 548, height: 1120 },
  xp_chart: { width: 600, height: 400 },
  equipment: { width: 560, height: 440 },
  inventory: { width: 560, height: 900 },
  bank: { width: 560, height: 520 },
  skills: { width: 560, height: 720 },
  ge: { width: 560, height: 1060 },
  shop: { width: 560, height: 560 },
  prayer: { width: 560, height: 480 },
  nearby: { width: 560, height: 900 },
  trade: { width: 560, height: 480 },
  // Three journal pages and all 69 finished quests.
  quests: { width: 560, height: 2500 },
};

/** The smallest height of a card picture. */
export const CARD_MIN_HEIGHT = 120;

export const CARD_DEVICE_SCALE = 2;

/** The largest game frame that the receipt card takes. In base64 it stays below the 1 MB request
 *  limit of the gamelink interface. A larger frame goes to Discord as its own picture. */
export const CARD_FRAME_MAX_BYTES = 700_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** True for a PNG byte buffer (starts with the 8-byte PNG signature). */
export function isPng(b: Uint8Array): boolean {
  return b.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((v, i) => b[i] === v);
}

export function isCardGif(bytes: Uint8Array) {
  return bytes.length > 12 && bytes.length <= 6_000_000 && bytes.at(-1) === 0x3b
    && Buffer.from(bytes.subarray(0, 6)).toString() === 'GIF89a';
}

/** True for a PNG of at most CARD_FRAME_MAX_BYTES. */
export function isCardFrame(b: Uint8Array): boolean {
  return b.length <= CARD_FRAME_MAX_BYTES && isPng(b);
}

export class CardDataError extends Error {}

const LIMITS = {
  name: 40,
  place: 80,
  time: 40,
  goal: 200,
  instruction: 300,
  summary: 600,
  date: 40,
  deathItems: 28,
  statusItems: 28,
  skills: 24,
  counts: 8,
  receiptRows: 12,
  chartPoints: 25,
  chartSeries: 4,
  chartLabel: 8,
  bankItems: 80,
  geOffers: 12,
  style: 40,
  shopItems: 40,
  nearby: 8,
  tradeItems: 28,
  quests: 100,
  questName: 60,
  activeQuests: 3,
  questSteps: 6,
  questStep: 260,
  party: 6,
  feats: 8,
};

export const MAX_LEVEL = 99;

export { xpForLevel };

/** XP to the next level and the percent done in this level, or null at level 99 and above. */
export function levelProgress(level: number, xp: number): { toNext: number; pct: number } | null {
  if (level >= MAX_LEVEL) return null;
  const start = xpForLevel(level);
  const end = xpForLevel(level + 1);
  // XP outside the level (an unknown XP of 0, for example) gives no true progress.
  if (xp < start || xp >= end) return null;
  const toNext = Math.max(0, end - xp);
  const pct = Math.max(0, Math.min(100, Math.floor(((xp - start) / (end - start)) * 100)));
  return { toNext, pct };
}

type Obj = Record<string, unknown>;

function obj(v: unknown, where: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new CardDataError(`${where}: not an object`);
  return v as Obj;
}

// Control and format characters other than newline become spaces, so a name cannot hide text,
// reverse its direction or break the layout. Repeated/leading newlines are collapsed to preserve line budget.
function str(o: Obj, key: string, max: number, where: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new CardDataError(`${where}.${key}: not a string`);
  const clean = v
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    // The joiner inside one emoji (a family, a flag) stays: without it the emoji falls apart.
    .replace(/\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?\u200d(?=\p{Extended_Pictographic})|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' || c.endsWith('\u200d') && c.length > 1 ? c : ' '))
    .replace(/[ \t]*\n+[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (clean.length === 0) throw new CardDataError(`${where}.${key}: empty`);
  const cps = Array.from(clean);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : clean;
}

function num(o: Obj, key: string, where: string, min = 0, max = Number.MAX_SAFE_INTEGER, int = true): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new CardDataError(`${where}.${key}: not a finite number`);
  if (int && !Number.isInteger(v)) throw new CardDataError(`${where}.${key}: not an integer`);
  if (v < min || v > max) throw new CardDataError(`${where}.${key}: out of range ${min}..${max}`);
  return v;
}

function arr(o: Obj, key: string, max: number, where: string, optional: boolean): unknown[] | undefined {
  const v = o[key];
  if (v === undefined && optional) return undefined;
  if (!Array.isArray(v)) throw new CardDataError(`${where}.${key}: not an array`);
  if (v.length > max) throw new CardDataError(`${where}.${key}: more than ${max} entries`);
  return v;
}

function items(o: Obj, max: number, where: string): CardItem[] | undefined {
  return arr(o, 'items', max, where, true)?.map((e, i) => {
    const it = obj(e, `${where}.items[${i}]`);
    const w = `${where}.items[${i}]`;
    const out: CardItem = { name: str(it, 'name', LIMITS.name, w), count: num(it, 'count', w, 1, 2_147_483_647) };
    if (it.id !== undefined) out.id = num(it, 'id', w, 0, 999_999);
    return out;
  });
}

function optStr(o: Obj, key: string, max: number, where: string): string | undefined {
  return o[key] === undefined ? undefined : str(o, key, max, where);
}

function optNum(o: Obj, key: string, where: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return o[key] === undefined ? undefined : num(o, key, where, min, max);
}

function rows<T>(o: Obj, key: string, max: number, where: string, one: (r: Obj, w: string) => T): T[] | undefined {
  return arr(o, key, max, where, true)?.map((e, i) => one(obj(e, `${where}.${key}[${i}]`), `${where}.${key}[${i}]`));
}

function questEntry(k: Obj, kw: string): QuestEntry {
  const entry: QuestEntry = { name: str(k, 'name', LIMITS.questName, kw) };
  const qp = optNum(k, 'qp', kw, 0, 50);
  if (qp !== undefined) entry.qp = qp;
  const date = optStr(k, 'date', LIMITS.time, kw);
  if (date) entry.date = date;
  return entry;
}

function partyMember(p: Obj, pw: string): PartyMember {
  const n = (key: string) => num(p, key, pw, 0, 1_000_000);
  return { name: str(p, 'name', 32, pw).replace(/\n/g, ' '), levels: n('levels'), quests: n('quests'), requests: n('requests') };
}

// rs-sdk skill_fishing/scripts/fishing_spots. A single Net or Bait can be a quest spot.
const fishingTools = new Map([
  ['Net / Bait', [303, 307]], ['Net / Harpoon', [305, 311]],
  ['Lure / Bait', [309, 307]], ['Cage / Harpoon', [301, 311]],
]);

// Returns a clean copy of the data, or throws CardDataError. Strings are trimmed and clamped.
export function validateCardData<K extends CardKind>(kind: K, data: unknown): CardDataMap[K] {
  const w = kind;
  const o = obj(data, w);
  let out: CardDataMap[CardKind];
  switch (kind) {
    case 'dialogue': {
      const lines = rows(o, 'lines', 6, w, (r, rw) => {
        if (typeof r.player !== 'boolean') throw new CardDataError(`${rw}.player: not a boolean`);
        const npcId = r.player ? undefined : optNum(r, 'npcId', rw, 0, 65535);
        const sequence = optNum(r, 'sequence', rw, 0, 65534);
        return { player: r.player, speaker: r.player ? 'Adventurer' : str(r, 'speaker', 40, rw).replace(/\n/g, ' '),
          ...(sequence === undefined ? {} : { sequence }),
          text: str(r, 'text', 260, rw).replace(/\n/g, ' '), ...(npcId === undefined ? {} : { npcId }) };
      });
      if (!lines?.length) throw new CardDataError('Missing dialogue');
      const chathead = readChathead(o.chathead);
      out = { lines, ...(chathead ? { chathead } : {}) };
      break;
    }
    case 'board': {
      const notes = rows(o, 'notes', 5, w, (n, nw): BoardNote => {
        const i = n.icon as Record<string, unknown> | undefined;
        const kind = i && typeof i === 'object' ? (['quest', 'skill', 'tab'] as const).find(k => typeof i[k] === 'string') : undefined;
        return {
          title: str(n, 'title', 120, nw), why: str(n, 'why', 120, nw),
          ...(kind ? { icon: { [kind]: str(i!, kind, LIMITS.questName, nw) } as BoardNote['icon'] } : {}),
        };
      });
      if (!notes?.length) throw new CardDataError(`${w}.notes: empty`);
      out = { notes };
      break;
    }
    case 'story': {
      const story: StoryCard = {
        day: num(o, 'day', w, 1, 100_000),
        players: num(o, 'players', w, 0, 1_000_000),
        party: rows(o, 'party', LIMITS.party, w, partyMember) ?? [],
        feats: rows(o, 'feats', LIMITS.feats, w, (f, fw): StoryFeat => {
          const kind = (['level', 'total', 'quest', 'death'] as const).find(k => k === f.kind);
          if (!kind) throw new CardDataError(`${fw}.kind: unknown feat`);
          const name = optStr(f, 'name', LIMITS.questName, fw);
          const value = optNum(f, 'value', fw, 1, 3_000);
          const from = optNum(f, 'from', fw, 1, 126);
          const by = optStr(f, 'by', 32, fw);
          return { kind, ...(from !== undefined ? { from } : {}), when: str(f, 'when', 20, fw), ...(name ? { name } : {}), ...(value !== undefined ? { value } : {}), ...(by ? { by } : {}) };
        }) ?? [],
      };
      const total = optNum(o, 'totalLevel', w, 1, 3_000);
      if (total !== undefined) story.totalLevel = total;
      const quests = optNum(o, 'quests', w, 0, 500);
      if (quests !== undefined) story.quests = quests;
      out = story;
      break;
    }
    case 'level_up': {
      const l: LevelUpCard = { skill: str(o, 'skill', LIMITS.name, w), level: num(o, 'level', w, 1, 126), xp: num(o, 'xp', w, 0, 200_000_000) };
      const from = optNum(o, 'from', w, 1, 126);
      if (from !== undefined) l.from = from;
      const total = optNum(o, 'totalLevel', w, 1, 3_000);
      if (total !== undefined) l.totalLevel = total;
      const by = optStr(o, 'by', 32, w);
      if (by) l.by = by;
      const p = levelProgress(l.level, l.xp);
      if (p) l.progress = p;
      out = l;
      break;
    }
    case 'death': {
      const d: DeathCard = { place: str(o, 'place', LIMITS.place, w), time: str(o, 'time', LIMITS.time, w) };
      const it = items(o, LIMITS.deathItems, w);
      if (it) d.items = it;
      const killer = optStr(o, 'killer', LIMITS.name, w);
      if (killer) d.killer = killer;
      out = d;
      break;
    }
    case 'instruction_receipt': {
      const r: InstructionReceiptCard = {
        instruction: str(o, 'instruction', LIMITS.instruction, w),
        summary: str(o, 'summary', LIMITS.summary, w),
        turns: num(o, 'turns', w, 0, 10_000),
        costUsd: num(o, 'costUsd', w, 0, 10_000, false),
      };
      const head = readChathead(o.chathead);
      if (head) r.chathead = head;
      const by = optStr(o, 'by', LIMITS.name, w);
      if (by) r.by = by;
      if (o.ended !== undefined) {
        const state = RECEIPT_STATES.find(s => s === o.ended);
        if (!state) throw new CardDataError(`${w}.ended: unknown receipt state`);
        r.ended = state;
      }
      const dur = optNum(o, 'durationMs', w, 0, 30 * 86_400_000);
      if (dur !== undefined) r.durationMs = dur;
      const sk = rows(o, 'skills', LIMITS.receiptRows, w, (k, kw) => ({
        name: str(k, 'name', LIMITS.name, kw), before: num(k, 'before', kw, 1, 126), after: num(k, 'after', kw, 1, 126), xp: num(k, 'xp', kw, 0, 200_000_000),
      }));
      if (sk) r.skills = sk;
      const quests = rows(o, 'questCompletions', 3, w, questEntry);
      if (quests?.length) r.questCompletions = quests;
      const inv = rows(o, 'inventory', LIMITS.receiptRows, w, (k, kw) => {
        const row: ReceiptItem = { name: str(k, 'name', LIMITS.name, kw), before: num(k, 'before', kw, 0, 2_147_483_647), after: num(k, 'after', kw, 0, 2_147_483_647) };
        if (k.id !== undefined) row.id = num(k, 'id', kw, 0, 999_999);
        return row;
      });
      if (inv) r.inventory = inv;
      const proof = rows(o, 'proof', 5, w, (p, pw): ProofLine => {
        const state = (['yes', 'no', 'unknown'] as const).find(s => s === p.state);
        if (!state) throw new CardDataError(`${pw}.state: unknown proof state`);
        return { state, text: str(p, 'text', 160, pw) };
      });
      if (proof?.length) r.proof = proof;
      out = r;
      break;
    }
    case 'daily_recap': {
      const d: DailyRecapCard = {
        date: str(o, 'date', LIMITS.date, w),
        counts: arr(o, 'counts', LIMITS.counts, w, false)!.map((e, i) => {
          const cw = `${w}.counts[${i}]`;
          const c = obj(e, cw);
          const display = optStr(c, 'display', LIMITS.name, cw);
          return { label: str(c, 'label', LIMITS.name, cw), value: num(c, 'value', cw), ...(display ? { display } : {}) };
        }),
      };
      const xp = rows(o, 'xp', LIMITS.skills, w, (k, kw) => ({ skill: str(k, 'skill', LIMITS.name, kw), xp: num(k, 'xp', kw, 0, 200_000_000) }));
      if (xp) d.xp = xp;
      const party = rows(o, 'party', 4, w, partyMember);
      if (party?.length) d.party = party;
      out = d;
      break;
    }
    case 'status': {
      const maxHp = num(o, 'maxHp', w, 1, 10_000);
      const s: StatusCard = {
        // Boosted HP (e.g. Saradomin brew / anglerfish) can exceed maxHp up to 255.
        hp: num(o, 'hp', w, 0, 255),
        maxHp,
        goal: str(o, 'goal', LIMITS.goal, w),
        skills: arr(o, 'skills', LIMITS.skills, w, false)!.map((e, i) => {
          const k = obj(e, `${w}.skills[${i}]`);
          const kw = `${w}.skills[${i}]`;
          return { name: str(k, 'name', LIMITS.name, kw), level: num(k, 'level', kw, 1, 126), xp: num(k, 'xp', kw, 0, 200_000_000) };
        }),
      };
      const it = items(o, LIMITS.statusItems, w);
      if (it) s.items = it;
      out = s;
      break;
    }
    case 'xp_chart': {
      const labels = arr(o, 'labels', LIMITS.chartPoints, w, false)!.map((v, i) => str({ v }, 'v', LIMITS.chartLabel, `${w}.labels[${i}]`));
      if (labels.length < 2) throw new CardDataError(`${w}.labels: fewer than 2 entries`);
      const series = arr(o, 'series', LIMITS.chartSeries, w, false)!.map((e, i) => {
        const sw = `${w}.series[${i}]`;
        const so = obj(e, sw);
        const values = arr(so, 'values', LIMITS.chartPoints, sw, false)!.map((v, j) => num({ v }, 'v', `${sw}.values[${j}]`, 0, 200_000_000));
        if (values.length !== labels.length) throw new CardDataError(`${sw}.values: not one value per label`);
        return { name: str(so, 'name', LIMITS.name, sw), values };
      });
      if (series.length === 0) throw new CardDataError(`${w}.series: empty`);
      out = { title: str(o, 'title', LIMITS.date, w), labels, series } satisfies XpChartCard;
      break;
    }
    case 'equipment': {
      const seen = new Set<string>();
      const worn = (rows(o, 'worn', EQUIP_SLOTS.length, w, (k, kw) => {
        const slot = k.slot;
        if (typeof slot !== 'string' || !(EQUIP_SLOTS as readonly string[]).includes(slot)) throw new CardDataError(`${kw}.slot: not a wear slot`);
        if (seen.has(slot)) throw new CardDataError(`${kw}.slot: ${slot} twice`);
        seen.add(slot);
        const it: CardItem & { slot: EquipSlot } = { slot: slot as EquipSlot, name: str(k, 'name', LIMITS.name, kw), count: num(k, 'count', kw, 1, 2_147_483_647) };
        if (k.id !== undefined) it.id = num(k, 'id', kw, 0, 999_999);
        return it;
      }) ?? []);
      const e: EquipmentCard = { worn };
      const cl = optNum(o, 'combatLevel', w, 3, 200);
      if (cl !== undefined) e.combatLevel = cl;
      const style = optStr(o, 'style', LIMITS.style, w);
      if (style) e.style = style;
      out = e;
      break;
    }
    case 'inventory': {
      const used = new Set<number>();
      const list = rows(o, 'items', 28, w, (k, kw) => {
        const slot = num(k, 'slot', kw, 0, 27);
        if (used.has(slot)) throw new CardDataError(`${kw}.slot: ${slot} twice`);
        used.add(slot);
        const it: CardItem & { slot: number } = { slot, name: str(k, 'name', LIMITS.name, kw), count: num(k, 'count', kw, 1, 2_147_483_647) };
        if (k.id !== undefined) it.id = num(k, 'id', kw, 0, 999_999);
        return it;
      }) ?? [];
      const bag: InventoryCard = { items: list };
      if (o.health !== undefined) {
        const hw = w + '.health';
        const h = obj(o.health, hw);
        bag.health = { hp: num(h, 'hp', hw, 0, 255), maxHp: num(h, 'maxHp', hw, 1, 255) };
      }
      if (o.magic !== undefined) bag.magic = num(o, 'magic', w, 0, 126);
      if (o.rightHandId !== undefined) bag.rightHandId = num(o, 'rightHandId', w, 0, 999_999);
      out = bag;
      break;
    }
    case 'bank': {
      const list = items(o, LIMITS.bankItems, w) ?? [];
      const total = num(o, 'total', w, 0, 10_000);
      if (total < list.length) throw new CardDataError(`${w}.total: less than the items`);
      out = { seen: str(o, 'seen', LIMITS.time, w), items: list, total } satisfies BankCard;
      break;
    }
    case 'skills': {
      const skills = arr(o, 'skills', LIMITS.skills, w, false)!.map((e, i) => {
        const kw = `${w}.skills[${i}]`;
        const k = obj(e, kw);
        const base = num(k, 'base', kw, 1, 126);
        const xp = optNum(k, 'xp', kw, 0, 200_000_000);
        const progress = xp === undefined ? null : levelProgress(base, xp);
        return { name: str(k, 'name', LIMITS.name, kw), level: num(k, 'level', kw, 0, 255), base,
          ...(xp === undefined ? {} : { xp }), ...(progress ? { progress } : {}) };
      });
      const s: SkillsCard = { skills };
      const cl = optNum(o, 'combatLevel', w, 3, 200);
      if (cl !== undefined) s.combatLevel = cl;
      out = s;
      break;
    }
    case 'shop': {
      const list = rows(o, 'items', LIMITS.shopItems, w, (k, kw) => {
        const it: ShopItemCard = { name: str(k, 'name', LIMITS.name, kw), count: num(k, 'count', kw, 0, 2_147_483_647), price: num(k, 'price', kw, 0, 2_147_483_647) };
        if (k.id !== undefined) it.id = num(k, 'id', kw, 0, 999_999);
        return it;
      }) ?? [];
      out = { title: str(o, 'title', LIMITS.place, w), seen: str(o, 'seen', LIMITS.time, w), items: list } satisfies ShopCard;
      break;
    }
    case 'prayer': {
      const level = num(o, 'level', w, 1, 126);
      const prayers = arr(o, 'prayers', 30, w, false)!.map((e, i) => {
        const kw = `${w}.prayers[${i}]`;
        const k = obj(e, kw);
        if (typeof k.active !== 'boolean') throw new CardDataError(`${kw}.active: not a boolean`);
        return { name: str(k, 'name', LIMITS.name, kw), level: num(k, 'level', kw, 1, 126), active: k.active };
      });
      out = { points: num(o, 'points', w, 0, 255), level, prayers } satisfies PrayerCard;
      break;
    }
    case 'nearby': {
      const proximity = (k: Obj, kw: string): Proximity => {
        const bearing = optNum(k, 'bearing', kw, 0, 359);
        return { distance: num(k, 'distance', kw, 0, 200), ...(bearing === undefined ? {} : { bearing }) };
      };
      const npcs = rows(o, 'npcs', LIMITS.nearby, w, (k, kw) => {
        const n: NearbyCard['npcs'][number] = { name: str(k, 'name', LIMITS.name, kw), level: num(k, 'level', kw, 0, 2_000), ...proximity(k, kw) };
        const hp = optNum(k, 'hpPct', kw, 0, 100);
        if (hp !== undefined) n.hpPct = hp;
        if (k.npcId !== undefined) n.npcId = num(k, 'npcId', kw, 0, 65535);
        const service = optStr(k, 'service', 32, kw);
        if (service) n.service = service;
        const tools = service && n.name.toLowerCase() === 'fishing spot' && fishingTools.get(service);
        if (tools) n.tackle = tools.slice();
        return n;
      }) ?? [];
      const players = rows(o, 'players', LIMITS.nearby, w, (k, kw) => ({ name: str(k, 'name', LIMITS.name, kw), level: num(k, 'level', kw, 0, 200), ...proximity(k, kw) })) ?? [];
      const list = rows(o, 'items', LIMITS.nearby, w, (k, kw) => {
        const it: CardItem & Proximity = { name: str(k, 'name', LIMITS.name, kw), count: num(k, 'count', kw, 1, 2_147_483_647), ...proximity(k, kw) };
        if (k.id !== undefined) it.id = num(k, 'id', kw, 0, 999_999);
        return it;
      }) ?? [];
      const nearby: NearbyCard = { npcs, players, items: list };
      const area = optStr(o, 'area', 48, w);
      if (area) nearby.area = area;
      const landmarks = rows(o, 'landmarks', MAX_LANDMARKS, w, (k, kw) => {
        const icon = num(k, 'icon', kw, 0, MAP_FUNCTIONS.length - 1);
        if (!MAP_FUNCTIONS[icon]) throw new CardDataError(`${kw}.icon: empty map cell`);
        const distance = num(k, 'distance', kw, 0, LANDMARK_RADIUS);
        return { icon, distance, ...(distance ? { bearing: num(k, 'bearing', kw, 0, 359) } : {}) };
      });
      if (landmarks?.length) nearby.landmarks = landmarks;
      out = nearby;
      break;
    }
    case 'trade': {
      const screen = o.screen;
      if (screen !== 'offer' && screen !== 'confirm') throw new CardDataError(`${w}.screen: not offer or confirm`);
      if (typeof o.myAccepted !== 'boolean' || typeof o.theirAccepted !== 'boolean') throw new CardDataError(`${w}: accepted flags must be booleans`);
      const side = (key: string) => rows(o, key, LIMITS.tradeItems, w, (k, kw) => {
        const it: CardItem = { name: str(k, 'name', LIMITS.name, kw), count: num(k, 'count', kw, 1, 2_147_483_647) };
        if (k.id !== undefined) it.id = num(k, 'id', kw, 0, 999_999);
        return it;
      }) ?? [];
      out = { partner: str(o, 'partner', LIMITS.name, w), seen: str(o, 'seen', LIMITS.time, w), screen, mine: side('mine'), theirs: side('theirs'), myAccepted: o.myAccepted, theirAccepted: o.theirAccepted } satisfies TradeCard;
      break;
    }
    case 'ge': {
      const offers = arr(o, 'offers', LIMITS.geOffers, w, false)!.map((e, i) => {
        const kw = `${w}.offers[${i}]`;
        const k = obj(e, kw);
        const side = k.side;
        if (side !== 'buy' && side !== 'sell') throw new CardDataError(`${kw}.side: not buy or sell`);
        const state = k.state;
        if (state !== 'open' && state !== 'completed' && state !== 'cancelled') throw new CardDataError(`${kw}.state: not open, completed or cancelled`);
        const quantity = num(k, 'quantity', kw, 1, 2_147_483_647);
        const of: GeOffer = { name: str(k, 'name', LIMITS.name, kw), side, quantity, price: num(k, 'price', kw, 0, 2_147_483_647), filled: num(k, 'filled', kw, 0, quantity), state };
        if (k.id !== undefined) of.id = num(k, 'id', kw, 0, 999_999);
        return of;
      });
      out = { seen: str(o, 'seen', LIMITS.time, w), offers } satisfies GeCard;
      break;
    }
    case 'quests': {
      const completed = rows(o, 'completed', LIMITS.quests, w, questEntry) ?? [];
      const q: QuestsCard = { completed };
      const steps = (k: Obj, key: string, kw: string) => arr(k, key, LIMITS.questSteps, kw, true)?.map((_, i, all) => str(all as unknown as Obj, String(i), LIMITS.questStep, kw + '.' + key));
      const active = rows(o, 'active', LIMITS.activeQuests, w, (k, kw): ActiveQuestEntry => {
        const e: ActiveQuestEntry = { name: str(k, 'name', LIMITS.questName, kw) };
        const done = steps(k, 'done', kw);
        if (done?.length) e.done = done;
        const doneCount = optNum(k, 'doneCount', kw, 0, 100);
        if (doneCount) e.doneCount = doneCount;
        const next = steps(k, 'next', kw);
        if (next?.length) e.next = next;
        const read = optStr(k, 'read', LIMITS.time, kw);
        if (read) e.read = read;
        return e;
      });
      if (active?.length) q.active = active;
      const more = arr(o, 'moreActive', LIMITS.quests, w, true)?.map((_, i, all) => str(all as unknown as Obj, String(i), LIMITS.questName, w + '.moreActive'));
      if (more?.length) q.moreActive = more;
      const notStarted = optNum(o, 'notStarted', w, 0, 500);
      if (notStarted !== undefined) q.notStarted = notStarted;
      const read = optStr(o, 'read', LIMITS.time, w);
      if (read) q.read = read;
      const questPoints = optNum(o, 'questPoints', w, 0, 500);
      if (questPoints !== undefined) q.questPoints = questPoints;
      const totalQuests = optNum(o, 'totalQuests', w, 1, 500);
      if (totalQuests !== undefined) q.totalQuests = totalQuests;
      const totalQp = optNum(o, 'totalQp', w, 1, 1000);
      if (totalQp !== undefined) q.totalQp = totalQp;
      out = q;
      break;
    }
    case 'live_status': {
      const state = o.state;
      if (state !== 'live' && state !== 'idle' && state !== 'resting' && state !== 'paused' && state !== 'offline') {
        throw new CardDataError(`${w}.state: invalid state`);
      }
      const ls: LiveStatusCard = {
        state,
        headline: str(o, 'headline', 200, w),
        queueLength: num(o, 'queueLength', w, 0, 10_000),
      };
      const place = optStr(o, 'place', 80, w);
      if (place) ls.place = place;
      const detail = optStr(o, 'detail', 200, w);
      if (detail) ls.detail = detail;
      const detailLabel = optStr(o, 'detailLabel', 24, w);
      if (detailLabel) ls.detailLabel = detailLabel;
      const hint = optStr(o, 'hint', 140, w);
      if (hint) ls.hint = hint;
      const note = optStr(o, 'note', 300, w);
      if (note) ls.note = note;
      if (o.noteTone !== undefined) {
        if (o.noteTone !== 'warn' && o.noteTone !== 'error' && o.noteTone !== 'info') {
          throw new CardDataError(`${w}.noteTone: invalid tone`);
        }
        ls.noteTone = o.noteTone;
      }
      if (o.goal !== undefined) {
        const gw = `${w}.goal`;
        const g = obj(o.goal, gw);
        const goal: LiveStatusGoal = { title: str(g, 'title', 120, gw) };
        const current = optNum(g, 'current', gw);
        if (current !== undefined) goal.current = current;
        const target = optNum(g, 'target', gw, 1, 2_147_483_647);
        if (target !== undefined) goal.target = target;
        if (g.pct !== undefined) goal.pct = num(g, 'pct', gw, 0, 100, false);
        if (g.met !== undefined) {
          if (typeof g.met !== 'boolean') throw new CardDataError(`${gw}.met: not a boolean`);
          goal.met = g.met;
        }
        const eta = optStr(g, 'eta', 40, gw);
        if (eta) goal.eta = eta;
        if (g.autopilot !== undefined) {
          if (typeof g.autopilot !== 'boolean') throw new CardDataError(`${gw}.autopilot: not a boolean`);
          goal.autopilot = g.autopilot;
        }
        ls.goal = goal;
      }
      if (o.hp !== undefined) {
        const hw = `${w}.hp`;
        const h = obj(o.hp, hw);
        ls.hp = { hp: num(h, 'hp', hw, 0, 255), maxHp: num(h, 'maxHp', hw, 1, 255) };
      }
      if (o.runEnergy !== undefined) ls.runEnergy = num(o, 'runEnergy', w, 0, 100);
      if (o.opponent !== undefined) {
        const nw = `${w}.opponent`;
        const n = obj(o.opponent, nw);
        ls.opponent = {
          npcId: num(n, 'npcId', nw, 0, 65535), name: str(n, 'name', LIMITS.name, nw),
          level: num(n, 'level', nw, 0, 2000), hpPct: num(n, 'hpPct', nw, 0, 100),
        };
      }
      if (o.prayer !== undefined) {
        const pw = `${w}.prayer`;
        const p = obj(o.prayer, pw);
        const active = arr(p, 'active', 15, pw, false)!.map((name, i) => str({ name }, 'name', 32, `${pw}.active[${i}]`));
        ls.prayer = { points: num(p, 'points', pw, 0, 255), level: num(p, 'level', pw, 1, 126), active };
      }
      if (o.inventory !== undefined) {
        const iw = `${w}.inventory`;
        const iv = obj(o.inventory, iw);
        ls.inventory = { used: num(iv, 'used', iw, 0, 28), max: num(iv, 'max', iw, 1, 28) };
      }
      if (o.quests !== undefined) {
        const qw = `${w}.quests`;
        const q = obj(o.quests, qw);
        const total = optNum(q, 'total', qw, 1, 500);
        ls.quests = { done: num(q, 'done', qw, 0, 500), ...(total !== undefined ? { total } : {}) };
      }
      const totalLevel = optNum(o, 'totalLevel', w, 1, 3_000);
      if (totalLevel !== undefined) ls.totalLevel = totalLevel;
      const combatLevel = optNum(o, 'combatLevel', w, 1, 200);
      if (combatLevel !== undefined) ls.combatLevel = combatLevel;
      if (o.training !== undefined) {
        const tw = `${w}.training`;
        const tr = obj(o.training, tw);
        ls.training = {
          name: str(tr, 'name', 30, tw),
          level: num(tr, 'level', tw, 1, 99),
          xpPerHour: num(tr, 'xpPerHour', tw, 0, 1_000_000_000),
        };
      }
      if (o.slayer !== undefined) {
        const sw = `${w}.slayer`;
        const task = obj(o.slayer, sw);
        ls.slayer = { name: str(task, 'name', LIMITS.name, sw), left: num(task, 'left', sw, 1, 10_000) };
      }
      const qList = rows(o, 'queue', 3, w, (k, kw) => {
        const item: LiveStatusQueueItem = { text: str(k, 'text', 60, kw) };
        const user = optStr(k, 'user', 24, kw);
        if (user) item.user = user;
        const votes = optNum(k, 'votes', kw, 0, 10_000);
        if (votes !== undefined) item.votes = votes;
        return item;
      });
      if (qList && qList.length > 0) ls.queue = qList;
      if (o.spend !== undefined) {
        const sw = `${w}.spend`;
        const sp = obj(o.spend, sw);
        ls.spend = { usedUsd: num(sp, 'usedUsd', sw, 0, 1_000_000_000, false), capUsd: num(sp, 'capUsd', sw, 0, 1_000_000_000, false) };
      }
      out = ls;
      break;
    }
    default:
      throw new CardDataError(`unknown card kind: ${String(kind)}`);
  }
  return out as CardDataMap[K];
}

export function isCardKind(v: unknown): v is CardKind {
  return typeof v === 'string' && (CARD_KINDS as readonly string[]).includes(v);
}

// The item ids whose icons the card shows, without duplicates.
export function cardIconIds(kind: CardKind, data: CardDataMap[CardKind]): number[] {
  let list: { id?: number }[] = [];
  if (kind === 'death' || kind === 'status' || kind === 'inventory' || kind === 'bank') list = (data as DeathCard | StatusCard | InventoryCard | BankCard).items ?? [];
  else if (kind === 'instruction_receipt') list = (data as InstructionReceiptCard).inventory ?? [];
  else if (kind === 'equipment') list = (data as EquipmentCard).worn;
  else if (kind === 'ge') list = (data as GeCard).offers;
  else if (kind === 'shop') list = (data as ShopCard).items;
  else if (kind === 'nearby') {
    const nearby = data as NearbyCard;
    list = [...nearby.items, ...nearby.npcs.flatMap(n => (n.tackle ?? []).map(id => ({ id })))];
  }
  else if (kind === 'trade') list = [...(data as TradeCard).mine, ...(data as TradeCard).theirs];
  return [...new Set(list.flatMap((i) => (i.id === undefined ? [] : [i.id])))];
}
