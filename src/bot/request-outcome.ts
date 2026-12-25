// Decides what the game itself proves about a request. The report of the AI proves nothing. Each part of
// the request ("bank everything", "then walk to Falador") gets a finding with the fact behind it, and the
// receipt shows those facts. A part without a rule stays unverified.
import type { InstructionResult } from '../agent/loop';
import type { CompactState } from '../events/compact';
import { CLARIFICATION, singleAttempt } from '../shared/continuation';
import { skillName } from '../shared/goal';
import type { QuestState } from '../shared/quest-log';
import { BANKS, formatPlace, regionName } from '../shared/regions';
import { worldKnowledge } from '../shared/world-knowledge';
import { addDeeds, TRAIL_MAX, type Deeds } from './deeds';
import type { RunningInstruction } from './guild-context';

const normalize = (s: string) => s.trim().toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ');
const plural = (n: number) => n.toLocaleString('en-US');

type Coins = Pick<NonNullable<NonNullable<RunningInstruction['bank']>['coins']>, 'made' | 'most'>;

/** What the finished steps of one request gained and moved into the bank. A withdrawal is negative. */
export interface StepProgress {
  gained: Record<string, number>;
  banked: Record<string, number>;
  /** What stayed in the backpack at each deposit, in order. */
  deposits?: NonNullable<RunningInstruction['bank']>['deposits'];
  /** What the steps made of the coins. Absent when the bot missed the start of a step. */
  coins?: Coins;
  /** XP by skill. */
  xp?: Record<string, number>;
  deeds?: Deeds;
  /** The Slayer tasks that the steps got and finished, in order. */
  slayer?: RunningInstruction['slayer'];
  /** A restart lost the counts and the places of an earlier step. A low count then proves nothing. */
  partial?: boolean;
  /** The first look at the bank came during the work. A low bank count then proves nothing. */
  bankLate?: boolean;
}

/** Adds the gains and the bank change of the step that just ended to those of the earlier steps. */
export function addStepProgress(earlier: StepProgress | undefined, cur: Pick<RunningInstruction, 'gainedItems' | 'bank' | 'slayer' | 'xp' | 'deeds'>): StepProgress {
  const gained = { ...earlier?.gained };
  const banked = { ...earlier?.banked };
  const xp = { ...earlier?.xp };
  for (const [name, n] of Object.entries(cur.gainedItems ?? {})) gained[name] = (gained[name] ?? 0) + n;
  for (const [name, n] of Object.entries(cur.xp ?? {})) xp[name] = (xp[name] ?? 0) + n;
  const { first, last } = cur.bank ?? {};
  if (first && last && first !== last) {
    for (const name of new Set([...first.keys(), ...last.keys()])) {
      const change = (last.get(name) ?? 0) - (first.get(name) ?? 0);
      if (change) banked[name] = (banked[name] ?? 0) + change;
    }
  }
  const slayer = [...earlier?.slayer ?? [], ...cur.slayer ?? []];
  const old = earlier ? earlier.coins : { made: 0, most: 0 };
  const now = cur.bank?.coins;
  return {
    gained, banked, xp, deeds: addDeeds(earlier?.deeds, cur.deeds), deposits: [...earlier?.deposits ?? [], ...cur.bank?.deposits ?? []],
    ...(old && now ? { coins: { made: old.made + now.made, most: Math.max(old.most, old.made + now.most) } } : {}),
    ...(slayer.length ? { slayer } : {}), ...(earlier?.partial ? { partial: true } : {}),
    ...(earlier?.bankLate || cur.bank?.before === false ? { bankLate: true } : {}),
  };
}

/** The XP that each skill gained between two states. */
export function xpBetween(before: CompactState | null, after: CompactState | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, a] of Object.entries(after?.skills ?? {})) {
    const b = before?.skills[name];
    if (b && a.xp > b.xp) out[name] = a.xp - b.xp;
  }
  return out;
}

/** The coins from two states alone. Then the bank counts only when it was read twice, and no more than the gains that the bot saw. */
function coinsBetween(before: CompactState | null, after: CompactState | null, { bank, gainedItems }: Pick<RunningInstruction, 'bank' | 'gainedItems'>): NonNullable<RunningInstruction['bank']>['coins'] {
  if (!before || !after) return undefined;
  const count = (items: Counts) => quantity(items, 'coins');
  const bag = count(Object.entries(after.inventory));
  const inBank = bank?.last ? count(bank.last) : null;
  const made = Math.min(bag - count(Object.entries(before.inventory)) + (inBank ?? 0) - count(bank?.first ?? []), count(Object.entries(gainedItems ?? {})));
  return { bag, bank: inBank, made, most: made };
}

/** What the server and the quest list of the game say about quests. */
export interface QuestFacts {
  /** Quests finished in this request. */
  count(): number;
  /** Where a quest stands, or null when the name is no quest or the game gave no list. */
  state(name: string): QuestState | null;
}

/** One thing that the bot looked up in the game. An empty text on "yes": only the report of the AI stands. */
export interface Finding {
  state: 'yes' | 'no' | 'unknown';
  text: string;
}
const yes = (text = ''): Finding => ({ state: 'yes', text });
const no = (text: string): Finding => ({ state: 'no', text });
const unknown = (text: string): Finding => ({ state: 'unknown', text });

export const NOT_CHECKED = 'I could not check this in the game.';

export interface Verdict {
  /** What replaces the status and the summary of the AI, or null when its report stands. */
  correction: Pick<InstructionResult, 'finishStatus' | 'summary'> | null;
  /** The facts, in the order of the request. */
  proof: Finding[];
}

interface Facts {
  before: CompactState | null;
  after: CompactState | null;
  quests: QuestFacts;
  did: Required<Omit<StepProgress, 'partial' | 'bankLate' | 'coins'>> & Pick<StepProgress, 'partial' | 'bankLate' | 'coins'>;
  /** The coins now, in the backpack and in the bank that the bot saw. */
  coinsNow: number;
  bankSeen: boolean;
  bankSeenTwice: boolean;
  questCompletions: readonly string[];
  changedBy: string | undefined;
  /** What the steps before this one already took from the counts, by name. */
  taken: Record<'gained' | 'felled' | 'banked' | 'quests', Map<string, number>>;
}

// ---------- items ----------

/** A name as it is, and the singulars that it can stand for: "wolves" gives wolf, "oak logs" gives oak log. */
const forms = (name: string): string[] => [name, ...([[/s$/, ''], [/es$/, ''], [/ves$/, 'f'], [/ves$/, 'fe'], [/ies$/, 'y'], [/men$/, 'man'], [/s of /, ' of ']] as const)
  .flatMap(([end, one]) => (end.test(name) ? [name.replace(end, one)] : []))];
const sameName = (a: string, b: string): boolean => forms(a).some(x => forms(b).includes(x));
type Counts = Iterable<[string, number]>;
const total = (items: Counts, match: (item: string) => boolean): number => [...items].reduce((n, [key, count]) => n + (match(normalize(key)) ? count : 0), 0);
const quantity = (items: Counts, name: string): number => total(items, item => sameName(item, name));

/**
 * A count proves one step only: "chop 10 oak logs, bank them, then chop 10 more oak logs" needs 20 of them.
 * Gives the whole count, and the number that this step needs together with the steps before it.
 */
function share(all: Counts, taken: Map<string, number>, match: (item: string) => boolean, min: number): { n: number; need: number } {
  const n = total(all, match);
  const need = total(taken, match) + min;
  let left = n < need ? 0 : min;
  for (const [name, count] of all) {
    const some = match(normalize(name)) ? Math.min(left, count - (taken.get(name) ?? 0)) : 0;
    if (some > 0) taken.set(name, (taken.get(name) ?? 0) + some);
    left -= Math.max(0, some);
  }
  return { n, need };
}

// "Iron" can mean the ore or the bar, and "lobsters" the raw ones. The fact shows the real name.
const KIND = /^(?:raw|ores?|logs?|bars?)$/;
/** The items that a player can mean: the exact name, else the raw ones ("20 lobsters") or each kind ("20 logs"). */
function itemsLike(items: Counts, name: string): string[] {
  const all = [...items].map(([key]) => key);
  const joined = (s: string) => normalize(s).replaceAll(' ', '');
  const exact = all.filter(key => sameName(joined(key), joined(name)));
  if (exact.length) return exact;
  const words = name.split(' ');
  return all.filter(key => {
    const have = normalize(key).split(' ');
    if (words.length === 1 && KIND.test(name)) return sameName(have.at(-1)!, name);
    const rest = have.filter(w => !words.some(x => sameName(w, x)));
    return rest.length === have.length - words.length && rest.every(w => KIND.test(w));
  });
}
/** Is the NPC one that the player asked for? A "Giant rat" is a rat. A baby dragon is no dragon. */
const sameNpc = (npc: string, name: string): boolean => sameName(npc, name) ||
  (!npc.startsWith('baby ') && forms(name).some(n => npc.endsWith(' ' + n)));

/** The name a player uses for a gathered item: "catch 5 shrimps" gives Raw shrimps, "mine 5 iron" gives Iron ore. */
const GATHER_AFFIX: Record<string, RegExp> = { catch: /^raw /, fish: /^raw /, mine: / ore$/, chop: / logs$/, cut: / logs$/, smelt: / bar$/ };
// "near Draynor" is not a part of the item name. The count is the evidence for the items, and neverThere() looks at the place.
// Words after "and", "then" or a comma ask for more than the count, so they stay and the count proves nothing.
// A limit ("without dying") is no part of it either: the receipt says that nobody checked the limits.
const PLACE_WORDS = / (?:near|at|in|from|by|around|outside|inside|without|close to|next to|(?:north|south|east|west)(?:-?(?:east|west))? of) (?:(?!\b(?:and|then)\b)[^,;.])+$/;
const withoutPlace = (item: string): string => item.replace(PLACE_WORDS, '');
const IN_BANK = / (?:in|into|to|at|inside) (?:(?:the|my|your|our|nearest|closest) )*bank$/;
/** The gained items that a step means. The raw item wins: a cooked one with the same name is the same catch again. */
const gathered = (items: Record<string, number>, verb: string, name: string): string[] => {
  const affix = GATHER_AFFIX[verb];
  const names = Object.keys(items);
  const short = affix ? names.filter(k => affix.test(normalize(k)) && sameName(normalize(k).replace(affix, ''), name)) : [];
  return short.length ? short : names.filter(k => sameName(normalize(k), name));
};

/** The least number of items that counts as "one bag of": 28 slots without the tools. */
const BAG = 20;
/** "20 oak logs", "a bag of oak logs", "some oak logs" and "oak logs": the least number, and the name. */
function amount(raw: string): { min: number; name: string; exact: boolean } {
  const bag = /^(?:an?|one|1|the|our|your)?\s*(?:full )?(?:bag|bagful|inventory|inv|load)s? (?:full )?of (.+)$/.exec(raw);
  if (bag) return { min: BAG, name: bag[1]!, exact: true };
  const n = /^([\d,]+) (?:more )?(.+)$/.exec(raw);
  if (n) return { min: Number(n[1]!.replaceAll(',', '')), name: n[2]!, exact: true };
  return { min: 1, name: raw.replace(/^(?:an?|one|some|more|the|my|your|our|a few|any)(?: more)? /, ''), exact: false };
}

/** What each skill works on. Holding this is no proof of the work: a bag of iron ore is not smelted. */
const INPUT: Record<string, RegExp> = {
  cook: /^raw /, smelt: / ores?$/, smith: / bars?$/, fletch: /(?:^| )logs?$/, spin: /^(?:flax|wool)$/, craft: /^(?:uncut .+|(?:hard )?leather|clay|soft clay)$/,
  burn: /(?:^| )logs?$/, bury: /(?:^| )bones$/,
};

const GATHER = /^(gather|collect|catch|fish|chop|cut|mine|get|grab|fetch|take|pick up|pick|find|buy|cook|smelt|smith|make|craft|fletch|spin)(?: for)?(?: us| me)? (.+)$/;
/** What a gathering step asks for: the verb, the least count and the names of the items. */
function gatherStep(text: string): { verb: string; min: number; name: string; exact: boolean; items: string[] } | null {
  const m = GATHER.exec(text);
  if (!m) return null;
  const { min, name, exact } = amount(withoutPlace(m[2]!));
  // "chop trees" and "chop willow trees" ask for logs.
  const plain = name.replace(/^trees?$/, 'logs').replace(/ trees?$/, '');
  return { verb: m[1]!, min, name, exact, items: exact ? [plain] : plain.split(/, | and /) };
}

/** Steps after which "them" still means the same items. */
const KEEPS_ITEMS = /^(?:walk|go|run|head|travel|return|teleport|leave|exit|enter|climb|open|talk|speak)\b/;
/** What the gathering step before this one brought: "them" in "chop 10 oak logs, then bank them". No names when the bot cannot tell. */
function brought(parts: string[], i: number, did: Facts['did']): { names: string[]; min: number } {
  const step = gatherStep(parts.slice(0, i).findLast(p => !KEEPS_ITEMS.test(p)) ?? '');
  return { names: step ? step.items.flatMap(item => gathered(did.gained, step.verb, item)) : [], min: step?.min ?? 1 };
}

/** "Cook them", "bury the bones": verbs that use one item for each action, so none of them stays when the step is done. */
const USE_ALL = /^(cook|burn|bury|fletch|spin) (?:(?:all|both) (?:of )?)?(?:them|it|those|these|(?:the|your|our|my|all) (.+))$/;
/** What such a step left in the backpack. */
function unused(parts: string[], i: number, { before, after, did }: Facts): string[] {
  const [, verb, what] = USE_ALL.exec(withoutPlace(parts[i]!)) ?? [];
  if (!verb || !after) return [];
  const seen = Object.keys({ ...before?.inventory, ...did.gained, ...after.inventory });
  // "The lobsters" leaves the raw sharks out of it. "The food" names no item, so it is all of them.
  const meant = what ? seen.filter(name => itemsLike([[name, 1]], what).length > 0) : brought(parts, i, did).names;
  return Object.entries(after.inventory).filter(([name]) => INPUT[verb]!.test(normalize(name)) && (!meant.length || meant.includes(name))).map(([name, n]) => plural(n) + ' ' + name);
}

// ---------- places ----------

/** The most tiles between the account and the stand tile of a bank that still count as "at the bank". */
const AT_BANK_TILES = 10;
const AT_TILE = 3;
const PLACE_NICKNAMES: Record<string, string> = {
  ardy: 'ardougne', fally: 'falador', cammy: 'camelot', lumby: 'lumbridge', barb: 'barbarian', edge: 'edgeville', wiz: 'wizards', tav: 'taverley',
};
// "seers" and "seers' village" both mean the bank "Seers' Village".
const stems = (s: string) => normalize(s).replace(/[()]/g, ' ').split(' ').filter(w => w && !/^(?:village|the|town|city|of)$/.test(w))
  .map(w => (PLACE_NICKNAMES[w] ?? w).replace(/'?s?'?$/, ''));
/** The banks that a player can mean: "varrock west" gives one, "varrock" gives two and no words give all. */
const namedBanks = (place: string) => {
  const words = stems(place);
  return BANKS.filter(b => words.every(w => stems(b.name).includes(w)));
};

type Spot = { x: number; z: number; plane: number };
const near = (a: { x: number; z: number }, b: { x: number; z: number }, tiles: number) => Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z)) <= tiles;
const underground = (s: Spot) => s.z >= 6400;
/** Every name of a tile: the region that the cards show and the named areas around it. */
const namesAt = (s: Spot): string[] => [
  regionName(s.x, s.z, s.plane),
  ...worldKnowledge().areas().filter(a => a.rects.some(([x1, z1, x2, z2]) => s.x >= x1 && s.x <= x2 && s.z >= z1 && s.z <= z2)).map(a => a.name),
];
const nameFor = (s: Spot, words: string[]) => namesAt(s).find(name => { const have = stems(name); return words.every(w => have.includes(w)); });

/** Was the account at such a spot? The last part of a request needs it now. An earlier part needs it once. */
function stood(f: Facts, last: boolean, at: (s: Spot) => boolean): Spot | null {
  if (last) return f.after && at(f.after) ? f.after : null;
  return f.did.deeds.trail.find(at) ?? (f.after && at(f.after) ? f.after : null);
}

function visit(target: string, f: Facts, last: boolean): Finding | null {
  if (!f.after) return null;
  const where = formatPlace(f.after.x, f.after.z, f.after.plane);
  const tile = /\(?\b(\d{4}), ?(\d{4,5})\b\)?/.exec(target);
  if (tile) {
    const goal = { x: Number(tile[1]), z: Number(tile[2]) };
    const spot = stood(f, last, s => near(s, goal, last ? AT_TILE : AT_TILE + 4));
    return spot ? yes('At ' + formatPlace(spot.x, spot.z, spot.plane)) : unknown('The account ended at ' + where + '. That is not the requested tile.');
  }
  const name = target.replace(/^(?:(?:the|a|my|your|our|nearest|closest) )+/, '');
  const bank = /^(?:(.+?) )?bank(?: (?:in|at|of|near) (?:the )?(.+))?$/.exec(name);
  if (bank) {
    const banks = namedBanks(bank[1] ?? bank[2] ?? '');
    if (!banks.length) return null;
    const at = (s: Spot) => banks.find(b => b.plane === s.plane && near(b, s, AT_BANK_TILES));
    const spot = stood(f, last, s => !!at(s));
    return spot ? yes('At the bank: ' + at(spot)!.name) : unknown('The account ended at ' + f.after.x + ', ' + f.after.z + '. That is not at the requested bank.');
  }
  const words = stems(name);
  if (!words.length) return null;
  const spot = stood(f, last, s => !!nameFor(s, words));
  if (spot) return yes('At ' + nameFor(spot, words));
  const known = worldKnowledge().areas().some(a => { const have = stems(a.name); return words.every(w => have.includes(w)); });
  return known ? unknown('The account ended at ' + where + '. That is not the requested place.') : null;
}

const CAVE = '(?:dungeon|caves?|cellar|basement|sewers?|crypt|tunnels?|underground)';
const LEAVE = new RegExp(`^(?:leave|exit|escape(?: from)?|(?:get|go|climb|walk|(?:find|look for) (?:a|the|your) way)(?: back)?(?: up)? (?:out of|out|up from)) (?:the |this |that )?(.*?)\\s*${CAVE}$`);
const ENTER = new RegExp(`^(?:enter|(?:go|get|climb|walk|head|return)(?: back)?(?: down)? (?:in|into|inside|to)) (?:the |a |that )?(.*?)\\s*${CAVE}$`);

/** The game puts every cave far north of the surface, so the tile proves on which side the account is. */
function side(text: string, f: Facts, last: boolean): Finding | null {
  const out = LEAVE.exec(text);
  const into = out ? null : ENTER.exec(text);
  if (!out && !into || !f.after) return null;
  const words = stems((out ?? into)![1]!);
  const spot = stood(f, last, s => underground(s) === !!into && (!into || !words.length || !!nameFor(s, words)));
  if (spot) return yes(into ? 'Underground' + (words.length ? ': ' + nameFor(spot, words) : '') : 'On the surface: ' + formatPlace(spot.x, spot.z, spot.plane));
  if (!last) return unknown('I did not see the account ' + (into ? 'go underground.' : 'come back to the surface.'));
  return into && words.length ? null : no('The account is ' + (underground(f.after) ? 'still underground.' : 'on the surface.'));
}

// ---------- skills ----------

/** A step with no count: the XP of its skill shows that it happened. */
const VERB_SKILL: Record<string, string> = {
  cook: 'Cooking', smelt: 'Smithing', smith: 'Smithing', bury: 'Prayer', burn: 'Firemaking', light: 'Firemaking', fletch: 'Fletching', craft: 'Crafting', spin: 'Crafting',
};
/** These verbs give XP with every item. Without XP the items came from the ground, a shop or another player. */
const GAIN_SKILL: Record<string, string> = {
  chop: 'Woodcutting', mine: 'Mining', catch: 'Fishing', fish: 'Fishing', cook: 'Cooking', smelt: 'Smithing', smith: 'Smithing', fletch: 'Fletching', spin: 'Crafting',
};
const xpLine = (skill: string, n: number) => skill + ' +' + plural(n) + ' xp';
/** "3 cows" and "3 men": a name with a number before it. */
const counted = (n: number, name: string) => plural(n) + ' ' + (n === 1 ? name.replace(/s$/, '') : /(?:s|men|sheep)$/.test(name) ? name : name + 's');

// ---------- one part of a request ----------

/** Only the words of the game count: a Slayer Master names a task, and a system message ends it. */
function slayerTask(text: string, f: Facts): Finding | null {
  const task = /^(?:go )?(?:and )?(get|finish|complete|do)(?: me| us)? (?:an? |the |your |ur |my |our |this |another )?(?:new |next |current )?(slayer )?(?:task|assignment)( and (?:then )?(?:complete|finish|do) it)?$/.exec(text);
  if (!task || (!task[2] && task[1] !== 'get')) return null;
  const seen = f.did.slayer;
  const got = seen.indexOf('assigned');
  const ok = task[1] !== 'get' ? seen.includes('done') : got >= 0 && (!task[3] || seen.indexOf('done', got) >= 0);
  if (ok) return yes(task[1] !== 'get' || task[3] ? 'The game ended the Slayer task' : 'A Slayer Master gave a new task');
  return unknown(task[1] === 'get' && got < 0
    ? 'I did not see a Slayer Master give a new task.' : 'I did not see the game message that ends a Slayer task.');
}

function questsByName(text: string, f: Facts): Finding | null {
  const namedQuest = /^(?:finish|complete|do)(?: off)? (?:both )?(?:the quest )?(.+?)(?: quests?)?$/.exec(text);
  if (!namedQuest) return null;
  const names = f.quests.state(namedQuest[1]!) ? [namedQuest[1]!] : namedQuest[1]!.split(/, | and /);
  const states = names.map(name => f.quests.state(name));
  const recorded = (name: string) => f.questCompletions.some(q => normalize(q) === name);
  if (states.every((s, i) => s === 'done' || recorded(names[i]!))) return yes('Quest list: ' + names.join(' and ') + ' finished');
  const open = states.findIndex(s => s === 'new' || s === 'started');
  if (open < 0 || !states.every(Boolean)) return null;
  return no('The quest list of the game shows that ' + (names.length > 1 ? names[open] : 'this quest') + ' is ' + (states[open] === 'new' ? 'not started.' : 'started, but not finished.'));
}

/** A step that moves items into the bank or out of it: the direction, the count and the words for the items. */
function bankMove(part: string): { out: boolean; count: number | null; what: string } | null {
  const m = /^(?:bank|deposit|store|(withdraw))(?: (?!1 (?:full )?(?:bag|inv|load))([\d,]*\d)(?= ))?(?: (.+))?$/.exec(part);
  if (!m) return null;
  const what = withoutPlace((' ' + (m[3] ?? 'everything')).replace(IN_BANK, '')).trim().replace(/^(?:more )?(?:all )?(?:of )?(?:(?:the|my|your|our) )?/, '');
  return { out: !!m[1], count: m[2] ? Number(m[2].replaceAll(',', '')) : null, what };
}
const PRONOUN = /^(?:them|those|it|these|loot)$/;
const EVERYTHING = /^(?:all|everything|it all|items|stuff|inventory|backpack|bag|pack|inv)?$/;
/** Does another step of the request move the same items the other way? The bank count then shows only the difference. */
const movedBack = (parts: string[], move: { out: boolean; what: string }): boolean => parts.some(p => {
  const other = bankMove(p);
  if (!other || other.out === move.out) return false;
  const vague = (what: string) => PRONOUN.test(what) || EVERYTHING.test(what);
  return vague(other.what) || vague(move.what) || itemsLike([[other.what, 1]], move.what).length > 0 || itemsLike([[move.what, 1]], other.what).length > 0;
});

const TALK = /^(?:talk|speak)(?: again)? (?:to|with) (?:the |an? )?(.+?)(?: again)?(?: once)?$/;
function speaker(part: string, did: Facts['did']): string | undefined {
  const words = stems(withoutPlace(TALK.exec(part)?.[1] ?? ''));
  return did.deeds.talked.find(name => { const have = stems(name); return words.length > 0 && words.every(w => have.includes(w)); });
}

function judgePart(parts: string[], i: number, f: Facts): Finding | null {
  const { before, after, did } = f;
  const text = parts[i]!;
  const last = i === parts.length - 1;

  // Equipping an item leaves the total held unchanged. Check the worn slot by
  // name, and for removal require the item to have returned to the backpack.
  const gear = /^(equip|wear|put on|unequip|take off|remove) (?:the |my |your |our )?(.+)$/.exec(text);
  if (gear && after?.equipment) {
    const item = gear[2]!;
    const worn = quantity(Object.entries(after.equipment), item);
    if (['equip', 'wear', 'put on'].includes(gear[1]!)) {
      if (worn > 0) return yes('Worn: ' + item);
    } else if (before?.equipment && !worn && quantity(Object.entries(before.equipment), item) > 0 &&
        quantity(Object.entries(after.inventory), item) > quantity(Object.entries(before.inventory), item)) {
      return yes('In the backpack: ' + item);
    }
  }

  const level = /^(?:get|reach|train|raise|level)(?: us| me)?(?: to)? (?:level )?(\d{1,2}) ([a-z]+)$/.exec(text);
  const skill = /^(?:get|reach|train|raise|level) ([a-z]+) to (?:level )?(\d{1,2})$/.exec(text);
  const key = skillName(level?.[2] ?? skill?.[1] ?? '');
  if (key) {
    const target = Number(level?.[1] ?? skill?.[2]);
    const actual = after?.skills[key]?.level;
    if (actual === undefined) return unknown('I could not read the current skill level.');
    return actual >= target ? yes(key + ' is level ' + actual) : no(key + ' is level ' + actual + '. The requested level was ' + target + '.');
  }

  const xpGoal = /^(?:get|gain|earn|make)(?: us| me)? ([\d,]*\d) (?:more )?(?:([a-z]+) (?:xp|exp|experience)|(?:xp|exp|experience) (?:in|for) ([a-z]+))$/.exec(text);
  const xpSkill = skillName(xpGoal?.[2] ?? xpGoal?.[3] ?? '');
  if (xpSkill) {
    const target = Number(xpGoal![1]!.replaceAll(',', ''));
    const n = did.xp[xpSkill] ?? 0;
    return n >= target ? yes(xpLine(xpSkill, n)) : unknown('I saw ' + plural(n) + ' of ' + plural(target) + ' new ' + xpSkill + ' XP.');
  }

  const train = /^(?:go|start|train|practi[cs]e|work on|do)(?: some| on| our| your| the)* ([a-z]+)(?: for .+| near .+| at .+| in .+)?$/.exec(text);
  const trained = train && (train[1] === 'melee' ? ['Attack', 'Strength', 'Defence'] : [skillName(train[1]!)]);
  if (trained?.[0]) {
    const [best] = trained.map(s => [s!, did.xp[s!] ?? 0] as const).sort((a, b) => b[1] - a[1]);
    return best![1] > 0 ? yes(xpLine(best![0], best![1])) : unknown('I saw no new ' + best![0] + ' XP.');
  }

  const quests = /^(?:finish|complete|do) (\d+|an?|one|another|the)(?: (?:more|new|other))* quests?$/.exec(text);
  if (quests) {
    const count = f.quests.count();
    const { need: target } = share([['quest', count]], f.taken.quests, () => true, Number(quests[1]) || 1);
    return count >= target ? yes(count === 1 ? '1 quest complete' : count + ' quests complete') : unknown('I could verify ' + count + ' of ' + target + ' requested quests.');
  }

  // The bank shows its counts only while it is open.
  if (/^open (?:up )?(?:(?:the|our|your|my|nearest|closest) )*bank$/.test(text)) return f.bankSeen ? yes('The bank was open') : unknown('I did not see the bank open.');

  const move = bankMove(text);
  // "Withdraw some lobsters" has no number, and one is enough. For "withdraw all lobsters" it is not.
  const some = move?.out && move.count === null && !/\b(?:all|everything|rest)\b/.test(text) ? amount(move.what) : null;
  const count = move?.count ?? some?.min;
  if (move && count !== undefined) {
    const { out: withdraw } = move;
    const asked = some?.name ?? move.what;
    if (!f.bankSeenTwice && !Object.keys(did.banked).length) return unknown('I need bank counts from before and after the transfer.');
    const moved = Object.entries(did.banked).map(([name, n]): [string, number] => [name, withdraw ? -n : n]).filter(([, n]) => n > 0);
    const pronoun = PRONOUN.test(asked);
    const own = pronoun ? brought(parts, i, did).names : [];
    const names = own.length ? own : !pronoun ? itemsLike(moved, asked) : moved.length === 1 ? [moved[0]![0]] : [];
    const sum = (items: Counts) => total(items, item => names.some(name => normalize(name) === item));
    const { n: delta, need: target } = share(moved, f.taken.banked, item => names.some(name => normalize(name) === item), count);
    // "Withdraw some food" names no item.
    if (some && !names.length) return null;
    if (delta < target) {
      if (movedBack(parts, move)) return unknown('Your request moves ' + asked + ' both ways, so the bank count does not show this step.');
      const why = 'The observed bank ' + (withdraw ? 'decrease' : 'increase') + ' was ' + delta + ' of ' + target + ' requested.';
      // Other items moved, and none has this name: the player can have another word for them.
      const held = [f.did.gained, before?.inventory, after?.inventory].some(items => itemsLike(Object.entries(items ?? {}), asked).length > 0);
      return some || did.partial || did.bankLate || pronoun || (!names.length && moved.length > 0 && !held) ? unknown(why) : no(why);
    }
    const item = names.length === 1 && quantity([[names[0]!, 1]], asked) === 0 ? names[0]! : pronoun ? names[0]! : asked;
    // Items leave the bank only to the backpack, and the next step can use them.
    if (withdraw && last && (!before || !after || sum(Object.entries(after.inventory)) - sum(Object.entries(before.inventory)) < target)) {
      return unknown('I could not verify that the withdrawn items reached the inventory.');
    }
    return yes('Bank: ' + item + (withdraw ? ' −' : ' +') + plural(delta));
  }

  const trip = /^(?:go|walk|run|head|travel|return|get|come|teleport|tele)(?: back)?(?: over)? to (.+)$/.exec(text);
  const there = trip && visit(trip[1]!, f, last);
  if (there) return there;

  // "Bank everything" and "bank the oak logs" name no count. The bank must hold more and the backpack must hold none of it.
  if (move && !move.out && after) {
    const { min, name: what } = amount(move.what);
    const both = /^(?:everything )?in (?:the |your |our )?(?:pack|bag|backpack|inventory) and worn$/.test(what);
    const pronoun = PRONOUN.test(what);
    const vague = both || pronoun || EVERYTHING.test(what);
    const moved = Object.entries(did.banked).filter(([, n]) => n > 0);
    // What the step before brought must be in the bank: other items prove nothing about it.
    const { names: own, min: ownMin } = vague ? brought(parts, i, did) : { names: [], min: 1 };
    const missing = own.filter(name => !moved.some(([item]) => item === name));
    if (missing.length) return unknown('I did not see the ' + missing.join(' and the ').toLowerCase() + ' go into the bank.');
    // The next steps can fill the backpack again, so an earlier step needs what stayed in it at the bank.
    const then = last ? [] : did.deposits.filter(d => !own.length || own.some(name => Object.hasOwn(d.held, name)));
    const slots = Math.min(after.slots ?? Object.keys(after.inventory).length, ...then.map(d => d.slots));
    const held = (names: Counts) => [...names].reduce((n, [name]) => n + Math.min(quantity(Object.entries(after.inventory), normalize(name)), ...then.map(d => d.held[name] ?? Infinity)), 0);
    const left = (what: string) => unknown(then.length ? 'The bank got more, but the backpack still held ' + what : 'The bank holds more now, but the backpack still holds ' + what);
    if (vague) {
      // A cooked or smelted item has another name. Then "them" is something that this request gained.
      const worked = parts.slice(0, i).some(p => GATHER.test(p));
      const goods = !pronoun ? moved : moved.filter(([name]) => (own.length ? own.includes(name) : !worked || Object.hasOwn(did.gained, name)));
      const n = goods.reduce((sum, [, count]) => sum + count, 0);
      if (pronoun && moved.length > 0 && n < ownMin) return unknown(n ? 'The bank got ' + n + ' of them.' : 'The bank got nothing that this request brought.');
      const kept = pronoun ? held(goods) : slots + (both ? Object.keys(after.equipment ?? {}).length : 0);
      if (goods.length > 0) {
        const what = goods.length === 1 ? goods[0]![0] + ' +' + plural(goods[0]![1]) : goods.length + ' kinds of items added';
        return kept === 0 ? yes('Bank: ' + what) : left(kept + (pronoun ? ' of them.' : ' used slots.'));
      }
      // Nothing to bank is no failure. The empty backpack at the start and at the end shows it.
      if (!pronoun && kept === 0 && before && (before.slots ?? Object.keys(before.inventory).length) === 0) return yes('The backpack is empty. It was empty before');
    } else {
      const named = moved.filter(([name]) => sameName(normalize(name), what));
      const n = named.reduce((sum, [, count]) => sum + count, 0);
      const kept = held(named);
      if (kept > 0) return left(kept + ' of them.');
      if (n > 0) return n >= min ? yes('Bank: ' + what + ' +' + plural(n)) : unknown('The bank got ' + n + ' ' + what + '. You asked for ' + (min === BAG ? 'a full bag.' : min + '.'));
    }
  }

  const slayer = slayerTask(text, f);
  if (slayer) return slayer;

  const buy = /^buy ((?:(?! for | and |,).)+) for (?:up to |at most |no more than )?(\d+) (?:coins?|gp)$/.exec(text);
  if (buy) {
    if (!did.coins) return unknown('I could not verify the item and coin balances.');
    const { min, name } = amount(buy[1]!);
    // Coins that went into the bank are not spent.
    const spent = -did.coins.made;
    if (spent > Number(buy[2])) {
      // The bot knows only what the whole request cost. "For 5 gp" can also mean the price of each.
      if (parts.length > 1 || min > 1) return unknown('The request cost ' + plural(spent) + ' gp in all, so I could not check the price of the ' + name + '.');
      return no('The coin balance fell by ' + spent + ', above the requested limit.');
    }
    // The item can be worn or in the bank by now. The gains still have it.
    const held = (s: CompactState | null) => quantity(Object.entries(s?.inventory ?? {}), name);
    const { n, need } = share([[name, quantity(Object.entries(did.gained), name) || held(after) - held(before)]], f.taken.gained, item => sameName(item, name), min);
    if (spent <= 0 || n < need) return unknown('I could not verify the purchase and price.');
    return yes('Bought: ' + (n > 1 ? counted(n, name) : name) + ' for ' + (parts.length > 1 ? 'at most ' : '') + plural(spent) + ' gp');
  }

  const talk = TALK.exec(text);
  if (talk) {
    const who = speaker(text, did);
    if (!who) return unknown('I saw no words from "' + talk[1] + '".');
    // The bot knows who spoke, and not how often.
    return parts.slice(0, i).some(p => speaker(p, did) === who) ? unknown('I could not check that ' + who + ' spoke with us one more time.') : yes(who + ' spoke with us');
  }

  const kill = /^(kill|slay|defeat|beat|fight|attack) (.+?)$/.exec(text);
  if (kill) {
    const { min, name } = amount(withoutPlace(kill[2]!).replace(/ for .+$/, ''));
    const { n: fell, need } = share(Object.entries(did.deeds.felled), f.taken.felled, npc => sameNpc(npc, name), min);
    // "Kill 5 rats" shows "Giant rat: 5 fell", the name of the game.
    if (fell >= need && !quantity(Object.entries(did.deeds.felled), name)) {
      return yes(Object.entries(did.deeds.felled).filter(([npc]) => sameNpc(normalize(npc), name)).map(([npc, n]) => npc + ': ' + plural(n) + ' fell').join(', '));
    }
    if (fell >= need) return yes(counted(fell, name) + ' fell');
    const hits = total(Object.entries(did.deeds.hit), npc => sameNpc(npc, name));
    if (/^(?:fight|attack)$/.test(kill[1]!) && min === 1 && hits > 0) return yes('Hits on ' + name + ': ' + plural(hits));
    if (fell > 0 || hits > 0 || need > 1) return unknown('I saw ' + fell + ' of ' + counted(need, name) + ' fall.');
  }

  // Coins that the work also spent are no income. The gains alone decide only when the bot missed the start.
  const made = did.coins ? (last ? did.coins.made : did.coins.most) : quantity(Object.entries(did.gained), 'coins');
  const income = (min: number): Finding => {
    if (made >= min) return yes('Coins +' + plural(made));
    if (made > 0) return unknown('I saw ' + plural(made) + ' of ' + plural(min) + ' new coins.');
    return unknown(did.coins && did.coins.made < 0 ? 'The coins went from ' + plural(f.coinsNow - did.coins.made) + ' to ' + plural(f.coinsNow) + '.' : 'I saw no new coins.');
  };
  if (/^(?:make|earn|get)(?: us| me)? (?:some |more |a bit of )?(?:money|gp|gold|cash|coins)(?: in a safe way| safely)?$/.test(text)) return income(1);

  // The next steps can gather more, so only the last step shows what it left.
  const rest = last ? unused(parts, i, f) : [];
  if (rest.length) return unknown('The backpack still holds ' + rest.join(' and ') + '.');

  const gather = gatherStep(text);
  if (gather) {
    const { verb, min, name, exact, items } = gather;
    if (items.length === 1 && /^coins?$/.test(items[0]!)) return income(min);
    if (items.some(item => INPUT[verb]?.test(item))) {
      const xp = did.xp[VERB_SKILL[verb]!];
      if (!xp) return unknown('I saw no new ' + VERB_SKILL[verb] + ' XP.');
      return exact ? unknown('I could not count the ' + name + ' that I used.') : yes(xpLine(VERB_SKILL[verb]!, xp));
    }
    const counts = items.map(item => {
      const names = gathered(did.gained, verb, item).map(normalize);
      return share(Object.entries(did.gained), f.taken.gained, name => names.includes(name), min);
    });
    const short = counts.find(c => c.n < c.need);
    const skill = GAIN_SKILL[verb];
    if (!short && skill && before?.skills[skill] && after?.skills[skill] && !did.xp[skill]) return unknown('I saw no new ' + skill + ' XP.');
    // Coins that came in during the work can hide the ones that went out.
    if (!short && verb === 'buy' && did.coins && did.coins.made >= 0 && !quantity(Object.entries(did.gained), 'coins')) return unknown('I saw no payment for it.');
    if (!short) return yes(items.map((item, i) => item[0]!.toUpperCase() + item.slice(1) + ' +' + plural(counts[i]!.n)).join(', '));
    // With a verb such as "get" or "make" the words can name something that is no item: "get 5 kills".
    if (exact && (short.n > 0 || /^(?:gather|collect|catch|chop|mine)$/.test(verb))) return unknown('I only observed ' + short.n + ' of the requested ' + short.need + ' items gained.');
  }

  const work = /^([a-z]+)(?: (?:(?:all|both) (?:of )?)?(?:them|it|those|these|(?:the|your|our|all|any) .+))?$/.exec(text);
  const workSkill = work && Object.hasOwn(VERB_SKILL, work[1]!) ? VERB_SKILL[work[1]!]! : null;
  if (workSkill && did.xp[workSkill]) return yes(xpLine(workSkill, did.xp[workSkill]!));

  const cave = side(text, f, last);
  if (cave) return cave;

  const begun = /^(?:start|begin) (?:the |a )?(?:quest )?(.+?)$/.exec(text);
  if (begun) {
    const state = f.quests.state(begun[1]!);
    if (state) return state === 'new' ? no('The quest list of the game shows that this quest is not started.') : yes('Quest list: ' + begun[1]!.replace(/ quest$/, '') + (state === 'done' ? ' finished' : ' started'));
  }
  const named = questsByName(text, f);
  if (named) return named;

  if (f.changedBy === 'set_goal' && /\b(?:goals?|autopilot)\b/.test(text)) return yes();
  if (f.changedBy?.endsWith('_timer') && /\b(?:timers?|remind)\b/.test(text)) return yes();
  if (f.changedBy?.endsWith('_script') && /\bscripts?\b/.test(text)) return yes();
  if (/^(?:check|inspect|show|look|read|report|tell|list)\b/.test(text)) return yes();
  return null;
}

// ---------- the whole request ----------

const LEAD = /^(?:(?:i (?:just |already )?(?:did|said|told you|asked|meant|want you to|need you to)|(?:ok(?:ay)?|so|now|hey|hi|oi|alright|well|please|pls|plz|just|lets|let's)\b|(?:no|nope|yes|yeah|lol|good|great|thanks|fine)(?=[,.!:])|(?:can|could|would|will) you|you (?:need|have) to|(?:go|come|try) and)[\s,.:!]*)+/;
const plainWords = (request: string): string => normalize(request).replace(LEAD, '')
  .replace(/[.!?\s]+$/, '').replace(/,? (?:for (?:me|us)|please|pls|thanks|thank you|now)$/, '').replace(/[,.;]? (?:then |and |and then )?stop(?: there)?$/, '');

const VERBS = 'walk|go|run|head|travel|return|teleport|leave|exit|enter|climb|bank|deposit|store|withdraw|get|grab|fetch|take|pick|find|buy|sell|make|earn|gather|collect|catch|fish|chop|cut|mine|cook|smelt|smith|craft|fletch|spin|bury|burn|light|kill|slay|defeat|beat|fight|attack|train|practice|talk|speak|ask|tell|give|use|open|equip|wear|put|remove|drop|eat|drink|start|begin|finish|complete|do|check|look|show|report|read|list|inspect|prepare|prep|stop|clear|set|try|choose|come|wait|keep|follow|explore|search';
const NEXT = new RegExp(`\\s*(?:[;.]\\s+(?:and |then )*|,?\\s*\\b(?:and then|then|after that)\\b,?\\s+|,\\s*(?:and )?(?=(?:${VERBS})\\b)|\\s+and\\s+(?=(?:${VERBS})\\b))`);
// "Chop and bank logs" has two verbs. In "go to the bank and look around" the first word is a place.
const TWO_VERBS = new RegExp(`(?<=^|[,;.] |\\b(?:and|then) )(${VERBS}) and (?!prep)(${VERBS}) ((?:(?!\\b(?:and|then)\\b)[^,;.])+)`, 'g');

const LIMIT = /\b(?:do not|don't|dont|never|without|avoid|only|except|unless|at most|no more than|max(?:imum)?|exactly|keep|no (?!one\b)\w+)\b/;
const PRICE = /for (?:up to|at most|no more than) \d+ (?:coins?|gp)/;

/** "chop oak logs, then bank them" gives two parts. "Chop and bank oak logs" also does. */
export function requestParts(text: string): string[] {
  const parts = text.replace(TWO_VERBS, '$1 $3 and $2 $3').split(NEXT).map(p => p.trim()).filter(Boolean);
  // "Bank and prepare, then get a task": the step that needed the preparation proves it.
  return parts.flatMap((p, i) => {
    const prep = /^(?:prep|prepare|get ready)\b(?: (?:to|for)(?: us| me)? (.+))?/.exec(p);
    return !prep ? [p] : prep[1] ? [prep[1]] : i === parts.length - 1 ? [p] : [];
  });
}

// "Train fishing for an hour", "in 5 minutes" and "kill goblins until we have the drop": the facts show the work, not when it had to end.
const END = new RegExp('\\b(?:(?:until|till)\\b.+|by (?:\\d|noon|midnight|tonight|tomorrow).*|(?:for|in|within) (?:(?:about|around|at least|at most|under|less than|the next|another|half) )*' +
  '(?:\\d+(?:\\.\\d+)? ?|(?:an?|a single|one|two|three|four|five|six|ten|fifteen|twenty|thirty|sixty|a few|several) )(?:more )?' +
  '(?:s|m|h|sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|levels?|lvls?|go|runs?|trips?)\\b.*)');
const UNTIL_LEVEL = /^(?:go |start )?(?:train|practi[cs]e|work on|level)(?: up| some| on| our| your| the)* ([a-z]+)(?: .+?)? (?:until|till)(?: (?:we|you|it)(?:'re| are| have| reach| hit| get| is)*)?(?: to)? (?:level |lvl )?(\d{1,2})$/;
const levelGoal = (part: string): string => {
  const m = UNTIL_LEVEL.exec(part);
  return m && skillName(m[1]!) ? 'get ' + m[1] + ' to ' + m[2] : part;
};

// "Go fishing for lobsters" and "kill cows for cowhides" ask for the items too. "For a while" and "for fun" do not.
const FOR_ITEMS = /^(?:go|start|train|practi[cs]e|work on|do some|kill|slay|fight|attack)\b.*? for (?!(?:(?:an?|the|some|more|our|my|your) )*(?:me|us|(?:[a-z]+ )?(?:while|bit|now|fun|xp|exp|experience|practice|training|task|quest|goal))\b)(.+)$/;
function forItems(part: string, f: Facts): Finding[] {
  const wanted = FOR_ITEMS.exec(part)?.[1];
  const step = wanted && gatherStep('get ' + wanted);
  if (!step) return [];
  const got = Object.entries(f.did.gained).filter(entry => step.items.some(item => itemsLike([entry], item).length));
  const enough = step.items.every(item => itemsLike(got, item).length) && got.reduce((n, [, count]) => n + count, 0) >= step.min;
  return [enough ? yes(got.map(([name, n]) => name + ' +' + plural(n)).join(', ')) : unknown('I could not check "for ' + wanted + '".')];
}

/** The most tiles outside a named place that still count as near it: the size of one map square. */
const NEAR_PLACE_TILES = 64;
const AT_PLACE = /^.* (?:near|at|in|by|around|outside|inside|close to|next to) (.+)$/;
/** "Chop 5 logs in Varrock", and the account was never near it. Only a place that the map has by this very name can tell. */
function neverThere(part: string, { did }: Facts): Finding[] {
  const words = stems(AT_PLACE.exec(part)?.[1] ?? '');
  const { trail } = did.deeds;
  // A full trail has lost its first places.
  if (!words.length || did.partial || !trail.length || trail.length >= TRAIL_MAX) return [];
  const areas = worldKnowledge().areas().filter(a => { const have = stems(a.name); return words.every(w => have.includes(w)); });
  const place = areas.find(a => stems(a.name).length === words.length);
  // A dungeon lies below the place with its name.
  const up = (z: number) => (z >= 6400 ? z - 6400 : z);
  const within = (n: number, low: number, high: number) => n >= low - NEAR_PLACE_TILES && n <= high + NEAR_PLACE_TILES;
  if (!place || trail.some(s => areas.some(a => a.rects.some(([x1, z1, x2, z2]) => within(s.x, x1, x2) && within(up(s.z), up(z1), up(z2)))))) return [];
  return [unknown('I did not see the account near ' + place.name + '.')];
}

const BANK_NAME = "(?:(?!(?:near|at|in|by|from|around|to|and)\\b)[a-z']+ ){0,4}bank";
/** Other words for a step that a rule knows. A gain is no proof that something came out of the bank. */
const SAME_STEP: [RegExp, string][] = [
  [new RegExp(`^(?:take|get|grab|fetch)(?: out)? (.+?) (?:from|out of) (${BANK_NAME})$`), 'withdraw $1 from $2'],
  [new RegExp(`^(?:put|place|stash|dump|drop off) (.+?) (?:in|into) (${BANK_NAME})$`), 'bank $1 in $2'],
];

function findingsFor(text: string, f: Facts): Finding[] {
  const parts = requestParts(text).map((p, i, all) => {
    // "Open it" after a walk to the bank means the bank.
    if (p === 'open it' && /\bbank$/.test(all[i - 1] ?? '')) return 'open the bank';
    return levelGoal(SAME_STEP.reduce((s, [words, step]) => s.replace(words, step), p));
  });
  // One rule must not swallow the steps after its own: only these two know a request with more than one step.
  const whole = parts.length > 1 ? slayerTask(text, f) ?? questsByName(text, f) : null;
  if (whole?.state === 'yes') return [whole];
  // Moving near an entrance or gaining XP does not establish which side we reached.
  const fallback = (part: string) => unknown(/\b(?:get inside|way (?:in|inside)|enter|go inside|go through)\b/.test(part) ? 'I could not check that I got inside.'
    : parts.length > 1 ? 'I could not check "' + part + '" in the game.' : NOT_CHECKED);
  // "Ok, please" has no part that the game can show.
  return parts.length ? parts.flatMap((part, i) => {
    const found = judgePart(parts, i, f) ?? fallback(part);
    if (found.state !== 'yes') return [found];
    // The time of a timer is what the timer itself knows.
    const end = /\b(?:timers?|remind)\b/.test(part) ? undefined : END.exec(part)?.[0];
    return [found, ...(end ? [unknown('I could not check "' + end + '".')] : forItems(part, f)), ...(found.text ? neverThere(part, f) : [])];
  }) : [unknown(NOT_CHECKED)];
}

/**
 * Compares the request with the game. A "done" of the AI falls when a part is missing or cannot be checked.
 * An "unverified" of the AI becomes done when the game proves every part.
 */
export function judgeRequest(
  request: string, cur: RunningInstruction, before: CompactState | null, after: CompactState | null,
  quests: QuestFacts, result: InstructionResult, earlier?: StepProgress,
): Verdict {
  if (result.verifiedWalk || result.verifiedSteps !== undefined) {
    const fact = result.finishStatus !== 'done' ? '' : result.verifiedWalk ? 'The account stood on each tile of the walk' : result.verifiedSteps ? 'The game confirmed each step' : '';
    return { correction: null, proof: fact ? [yes(fact)] : [] };
  }
  // The answer of a player can change the request, so the words from before it can prove a success only.
  const [asked, answer] = request.split(CLARIFICATION);
  const text = plainWords(asked!);
  const { first, last } = cur.bank ?? {};
  const coins = cur.bank?.coins ?? coinsBetween(before, after, cur);
  const did = addStepProgress(earlier, { ...cur, xp: cur.xp ?? xpBetween(before, after), ...(coins ? { bank: { ...cur.bank, coins } } : {}) });
  const findings = singleAttempt(text)
    ? [cur.jobs === 1 && cur.jobActions === 1 ? yes('One try, one action') : unknown('I could not verify a single attempt.')]
    : findingsFor(text, {
      before, after, quests, did: { ...did, xp: did.xp ?? {}, deeds: addDeeds(did.deeds, undefined), slayer: did.slayer ?? [], deposits: did.deposits ?? [] },
      coinsNow: coins ? coins.bag + (coins.bank ?? 0) : 0,
      bankSeen: cur.bank?.opened === true, bankSeenTwice: !!first && !!last && first !== last,
      questCompletions: cur.questCompletions ?? [], changedBy: result.changedBy,
      taken: { gained: new Map(), felled: new Map(), banked: new Map(), quests: new Map() },
    });
  const proof = answer ? findings.map(p => (p.state === 'no' ? unknown(p.text) : p)) : findings;
  const bad = proof.find(p => p.state === 'no') ?? proof.find(p => p.state === 'unknown');
  const shown = proof.filter(p => p.text && p.text !== NOT_CHECKED);
  // The findings say what happened, not what the account left alone or how it got there.
  const limited = answer !== undefined || LIMIT.test(text.replace(PRICE, ''));
  if (shown.length && proof.some(p => p.state === 'yes' && !p.text)) shown.push(unknown('The rest is my own report.'));
  if (limited && shown.length) shown.push(unknown(answer ? 'I did not check your answer.' : 'I did not check the limits in your request.'));
  if (result.finishStatus === 'unverified') {
    if (bad || limited || !proof.every(p => p.text)) return { correction: null, proof: shown };
    return { correction: { finishStatus: 'done', summary: result.summary.replace('\n' + NOT_CHECKED, '') }, proof: shown };
  }
  if (!bad) return { correction: null, proof: shown };
  // The report of the AI stays when the bot could not check it. It falls when the game shows the opposite.
  const report = result.summary.trim();
  const bare = /^(?:all )?(?:done|finished|success|completed?)?[.!\s]*$/i.test(report);
  const summary = bad.state === 'no' || bare ? bad.text : report + '\n' + bad.text;
  return { correction: { finishStatus: bad.state === 'no' ? 'unsuccessful' : 'unverified', summary }, proof: shown };
}
