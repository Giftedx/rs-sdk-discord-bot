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
import { amount, BACKPACK, BAG, bankMove, bare, FILLED, FOR_ITEMS, FOR_NAME, gatherStep, hasLimit, normalize, PLAIN, placesIn, plainWords, requestSteps, TRIP, UNSEEN } from './request-words';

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
  // After a restart the coins since then count alone, as the items do.
  const old = earlier?.coins ?? (!earlier || earlier.partial ? { made: 0, most: 0 } : undefined);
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
  /** The items that left the backpack in this run and that nobody wears and the bank did not get. */
  gone: [string, number][];
  /** What the steps before this one already took from the counts, by name, and from the list of Slayer tasks. `xp`: the skills whose XP proved a step. */
  taken: Record<'gained' | 'felled' | 'banked' | 'gone' | 'quests', Map<string, number>> & { slayer: number; xp: Set<string> };
  /** The words of the request that the bot could not look up: "in full rune". */
  unchecked: string[];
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

/** Words for a group of items, and the names in it: "20 logs" can be oak logs, and "20 fish" any catch. */
const GROUPS: [RegExp, RegExp][] = [
  [/^logs?$/, /(?:^| )logs$/], [/^ores?$/, / ore$/], [/^bars?$/, / bar$/], [/^bones$/, /(?:^| )bones$/], [/^hides?$/, /hide$/],
  [/^fish(?:es)?$/, /^raw (?!beef|chicken|rabbit|.*meat)/], [/^axes?$/, / axe$/], [/^pickaxes?$/, / pickaxe$/], [/^arrows?$/, / arrow$/], [/^runes?$/, / rune$/],
  [/^(?:gp|cash|money|gold (?:coins?|pieces?))$/, /^coins$/],
];
const groupOf = (name: string): RegExp | undefined => GROUPS.find(([words]) => words.test(name))?.[1];
// "Iron" can mean the ore or the bar, and "lobsters" the raw ones. The fact shows the real name.
const KIND = /^(?:raw|ores?|logs?|bars?)$/;
/** The items that a player can mean: the group, the exact name, or else the raw ones ("20 lobsters"). */
function itemsLike(items: Counts, name: string): string[] {
  const all = [...items].map(([key]) => key);
  const group = groupOf(name);
  if (group) return all.filter(key => group.test(normalize(key)));
  const joined = (s: string) => normalize(s).replaceAll(' ', '');
  const exact = all.filter(key => sameName(joined(key), joined(name)));
  if (exact.length) return exact;
  const words = name.split(' ');
  const kinds = all.filter(key => {
    const have = normalize(key).split(' ');
    return words.every(x => have.some(w => sameName(w, x))) && have.every(w => KIND.test(w) || words.some(x => sameName(w, x)));
  });
  // Without gold ore and gold bars "the gold" is the coins.
  return kinds.length || name !== 'gold' ? kinds : all.filter(key => normalize(key) === 'coins');
}
/** Is the NPC one that the player asked for? A "Giant rat" is a rat. A baby dragon is no dragon. */
const sameNpc = (npc: string, name: string): boolean => sameName(npc, name) ||
  (!npc.startsWith('baby ') && forms(name).some(n => npc.endsWith(' ' + n)));

/** The name a player uses for a gathered item: "catch 5 shrimps" gives Raw shrimps, "mine 5 iron" gives Iron ore. */
const GATHER_AFFIX: Record<string, RegExp> = { cook: /^cooked /, catch: /^raw /, fish: /^raw /, mine: / ore$/, chop: / logs$/, cut: / logs$/, smelt: / bar$/ };
/** The gained items that a step means. The raw item wins: a cooked one with the same name is the same catch again. */
const gathered = (items: Record<string, number>, verb: string, name: string): string[] => {
  // What a skill works on is not what it makes: a raw fish is not cooked.
  const names = Object.keys(items).filter(k => !INPUT[verb]?.test(normalize(k)));
  const group = groupOf(name);
  if (group) return names.filter(k => group.test(normalize(k)));
  const affix = GATHER_AFFIX[verb];
  const short = affix ? names.filter(k => affix.test(normalize(k)) && sameName(normalize(k).replace(affix, ''), name)) : [];
  // "Get 10 lobsters" can mean raw ones. A skill makes only what its verb names.
  return short.length ? short : affix || INPUT[verb] || verb === 'make' ? names.filter(k => sameName(normalize(k), name)) : itemsLike(names.map(k => [k, 1]), name);
};

/** What each skill works on. Holding this is no proof of the work: a bag of iron ore is not smelted. */
const INPUT: Record<string, RegExp> = {
  cook: /^raw /, smelt: / ores?$/, smith: / bars?$/, fletch: /(?:^| )logs?$/, spin: /^(?:flax|wool)$/, craft: /^(?:uncut .+|(?:hard )?leather|clay|soft clay)$/,
  burn: /(?:^| )logs?$/, bury: /(?:^| )bones$/,
};

/** Steps after which "them" still means the same items. */
const KEEPS_ITEMS = /^(?:walk|go|run|head|travel|return|teleport|leave|exit|enter|climb|open|talk|speak)\b/;
/** What the gathering steps before this one brought: "them" in "chop 10 oak logs, then bank them". No names when the bot cannot tell. */
function brought(parts: string[], i: number, did: Facts['did']): { names: string[]; min: number } {
  const names: string[] = [];
  let min = 0;
  for (const part of parts.slice(0, i).filter(p => !KEEPS_ITEMS.test(p)).reverse()) {
    const step = gatherStep(part);
    if (!step || PRONOUN.test(step.name)) break;
    const own = step.items.flatMap(item => gathered(did.gained, step.verb, item));
    names.push(...own);
    // "Get 40 attack" and "get a slayer task" bring no items.
    if (own.length) min += step.min;
    // Bars and meals used up what came before them.
    if (INPUT[step.verb]) break;
  }
  return { names: [...new Set(names)], min: min || 1 };
}

/** How many of these the steps after this one ask for. They can come in after a visit to the bank. */
const askedLater = (parts: string[], i: number, name: string): number => parts.slice(i + 1).reduce((n, part) => {
  const step = gatherStep(part);
  return n + (step?.items.some(item => gathered({ [name]: 1 }, step.verb, item).length) ? step.min : 0);
}, 0);

/** "Cook them", "smith the bars": the work uses up what the step names, so none of it stays when the step is done. */
const USE_ALL = new RegExp(`^(${Object.keys(INPUT).join('|')}) (?:(?:all|both) (?:of )?)?(?:them|it|those|these|(?:the|your|our|my|their|all) (.+))$`);
/** "Them" for such a verb: what the steps before it brought, or else all that came in and that the work can use. */
function materials(parts: string[], i: number, verb: string, did: Facts['did']): string[] {
  const fit = (names: string[]) => names.filter(name => INPUT[verb]?.test(normalize(name)));
  const own = fit(brought(parts, i, did).names);
  return own.length ? own : fit(Object.keys(did.gained));
}
/** The items of the request that a player can mean with these words. */
const seenLike = ({ before, after, did }: Facts, words: string): string[] =>
  Object.keys({ ...before?.inventory, ...did.gained, ...did.banked, ...after?.inventory }).filter(name => itemsLike([[name, 1]], words).length > 0);
/** Are there fewer of them now than came in? The XP can be from other items. */
const used = ({ before, after, did }: Facts, name: string): boolean => !before || !after ||
  (before.inventory[name] ?? 0) + (did.gained[name] ?? 0) - (did.banked[name] ?? 0) > (after.inventory[name] ?? 0);
/** Did the work use the items of these words? A meal keeps its name, so the gains show it. */
const usedNamed = (verb: string, words: string, f: Facts): boolean =>
  verb !== 'cook' && words.split(/, | and /).every(item => seenLike(f, item).some(name => used(f, name)));
/** What such a step left over. The next steps can bring more of it, unless they only walk, talk or go to the bank. */
function leftover(parts: string[], i: number, f: Facts): string | null {
  const [, verb, what] = USE_ALL.exec(bare(parts[i]!)) ?? [];
  const deposit = (part: string) => bankMove(part)?.out === false;
  const next = parts.slice(i + 1);
  if (!verb || !f.after || !next.every(part => TRIP.test(part) || TALK.test(part) || deposit(part))) return null;
  // "The lobsters" leaves the raw sharks out of it. "The food" names no item, so it is all of them.
  const meant = what ? seenLike(f, what) : materials(parts, i, verb, f.did);
  const left = (items: Counts) => [...items].filter(([name, n]) => n > 0 && INPUT[verb]!.test(normalize(name)) && (!meant.length || meant.includes(name))).map(([name, n]) => plural(n) + ' ' + name).join(' and ');
  const bag = left(Object.entries(f.after.inventory));
  if (bag) return 'The backpack still holds ' + bag + '.';
  // "Cook them and bank them": the raw ones can be in the bank by now.
  const bank = next.some(deposit) && !parts.slice(0, i).some(deposit) ? left(Object.entries(f.did.banked)) : '';
  return bank ? 'The bank got ' + bank + '.' : null;
}

/** What came in and is not there any more: sold, dropped or used. */
function gone(before: CompactState | null, after: CompactState | null, cur: RunningInstruction): [string, number][] {
  if (!before || !after) return [];
  const { gained, banked } = addStepProgress(undefined, cur);
  const have = (s: CompactState, name: string) => (s.inventory[name] ?? 0) + (s.equipment?.[name] ?? 0);
  return Object.keys({ ...before.inventory, ...gained })
    .map((name): [string, number] => [name, have(before, name) + (gained[name] ?? 0) - (banked[name] ?? 0) - have(after, name)]).filter(([, n]) => n > 0);
}
/** "Sell 20 oak logs to the general store" and "drop the bones". */
const GONE = /^(sell|drop) (.+?)(?: to (?:the |an? )?[a-z' ]+)?$/;

// ---------- places ----------

/** The most tiles between the account and the stand tile of a bank, or a named area, that still count as "at" it. */
const AT_BANK_TILES = 10;
const AT_TILE = 3;
const PLACE_NICKNAMES = new Map(Object.entries({
  ardy: 'ardougne', fally: 'falador', cammy: 'camelot', lumby: 'lumbridge', barb: 'barbarian', edge: 'edgeville', wiz: 'wizards', tav: 'taverley',
}));
// "seers" and "seers' village" both mean the bank "Seers' Village".
const stems = (s: string) => normalize(s).replace(/[()]/g, ' ').split(' ').filter(w => w && !/^(?:village|the|town|city|of)$/.test(w))
  .map(w => (PLACE_NICKNAMES.get(w) ?? w).replace(/'?s?'?$/, ''));
/** The banks that a player can mean: "varrock west" gives one, "varrock" gives two and no words give all. */
const namedBanks = (place: string) => {
  const words = stems(place);
  return BANKS.filter(b => words.every(w => stems(b.name).includes(w)));
};

type Spot = { x: number; z: number; plane: number };
const near = (a: { x: number; z: number }, b: { x: number; z: number }, tiles: number) => Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z)) <= tiles;
const underground = (s: Spot) => s.z >= 6400;
type Rect = readonly [x1: number, z1: number, x2: number, z2: number];
/** A dungeon lies below the place with its name. */
const up = (z: number) => (z >= 6400 ? z - 6400 : z);
const inRects = (s: Spot, rects: readonly Rect[], tiles: number): boolean =>
  rects.some(([x1, z1, x2, z2]) => s.x >= x1 - tiles && s.x <= x2 + tiles && up(s.z) >= up(z1) - tiles && up(s.z) <= up(z2) + tiles);
/** The most tiles outside a named place that still count as near it: the size of one map square. */
const NEAR_PLACE_TILES = 64;

const fits = (name: string, words: string[]): boolean => { const have = stems(name); return words.length > 0 && words.every(w => have.includes(w)); };
const isExactly = (name: string, words: string[]): boolean => fits(name, words) && stems(name).length === words.length;
/**
 * The areas that a player can mean. When the map has exactly the asked name, only that one counts: the Barbarian Outpost
 * is not Barbarian Village. "Ardougne" gives East and West Ardougne, and "the swamp" can be any swamp of the map.
 */
function areasNamed(words: string[]) {
  const all = worldKnowledge().areas().filter(a => fits(a.name, words));
  const exact = all.filter(a => isExactly(a.name, words));
  return exact.length && !/^(?:swamp|temple|ruin)$/.test(words.join(' ')) ? exact : all;
}
/** The map has no "Ardougne", but it has an "Ardougne North bank" and an "Ardougne Zoo". */
const shortNames = (name: string): string[] => [...name.matchAll(/ (?:bank|castle|cellar|sewers|swamp|zoo|north|south|east|west)\b(?! of)/gi)].map(m => name.slice(0, m.index));
/** The name on the map for exactly these words. Without one the bot cannot say that the account was elsewhere: "the trees" can be anywhere. */
const nameOnMap = (areas: readonly { name: string }[], words: string[]) => areas.flatMap(a => [a.name, ...shortNames(a.name)]).find(name => isExactly(name, words));
/** Gives the name of a tile that fits the asked place: its region on the cards, or a named area around it. */
function namesFor(words: string[]): (s: Spot) => string | undefined {
  const areas = areasNamed(words);
  return s => {
    const names = [regionName(s.x, s.z, s.plane), ...worldKnowledge().areas().filter(a => a.rects.some(([x1, z1, x2, z2]) => s.x >= x1 && s.x <= x2 && s.z >= z1 && s.z <= z2)).map(a => a.name)]
      .filter(name => fits(name, words));
    // "Varrock West" is a part of Varrock, but the Barbarian Outpost lies 500 tiles from Barbarian Village.
    return !areas.length || areas.some(a => inRects(s, a.rects, NEAR_PLACE_TILES)) || names.some(name => isExactly(name, words)) ? names[0] : undefined;
  };
}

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
    return spot ? yes('At ' + formatPlace(spot.x, spot.z, spot.plane)) : unknown('The account ended at ' + where + ', not at the tile you asked for.');
  }
  const name = target.replace(/^(?:(?:the|a|my|your|our|nearest|closest) )+/, '');
  const bank = /^(?:(.+?) )?bank(?: (?:in|at|of|near) (?:the )?(.+))?$/.exec(name);
  if (bank) {
    const banks = namedBanks(bank[1] ?? bank[2] ?? '');
    if (!banks.length) return null;
    const at = (s: Spot) => banks.find(b => b.plane === s.plane && near(b, s, AT_BANK_TILES));
    const spot = stood(f, last, s => !!at(s));
    return spot ? yes('At the bank: ' + at(spot)!.name) : unknown('The account ended at ' + where + ', not at the bank you asked for.');
  }
  const words = stems(name);
  if (!words.length) return null;
  const nameOf = namesFor(words);
  const spot = stood(f, last, s => !!nameOf(s));
  if (spot) return yes('At ' + nameOf(spot));
  // The map has a small place as a square of 24 tiles around its label, and of "Lumbridge castle" only the cellar. Right beside one, the bot cannot tell.
  const areas = areasNamed(words);
  const edge = stood(f, last, s => areas.some(a => inRects(s, a.rects.filter(([x1, , x2]) => x2 - x1 < 24), AT_BANK_TILES)));
  // Goblins are at more places than Goblin Village.
  const creatures = /^the [a-z]+s$/.test(target);
  return !creatures && !edge && nameOnMap(areas, words) ? unknown('The account ended at ' + where + ', not at the place you asked for.') : null;
}

const CAVE = '(?:dungeon|caves?|cellar|basement|sewers?|crypt|tunnels?|underground)';
const LEAVE = new RegExp(`^(?:leave|exit|escape(?: from)?|(?:get|go|climb|walk|(?:find|look for) (?:a|the|your) way)(?: back)?(?: up)? (?:out of|out|up from)) (?:the |this |that )?((?:${PLAIN})?)${CAVE}$`);
const ENTER = new RegExp(`^(?:enter|(?:go|get|climb|walk|head|return)(?: back)?(?: down)? (?:in|into|inside|to)) (?:the |a |that )?((?:${PLAIN})?)${CAVE}$`);

/** The game puts every cave far north of the surface, so the tile proves on which side the account is. */
function side(text: string, f: Facts, last: boolean): Finding | null {
  const out = LEAVE.exec(text);
  const into = out ? null : ENTER.exec(text);
  if (!out && !into || !f.after) return null;
  const words = stems((out ?? into)![1]!);
  const nameOf = namesFor(words);
  const spot = stood(f, last, s => underground(s) === !!into && (!into || !words.length || !!nameOf(s)));
  if (spot) return yes(into ? 'Underground' + (words.length ? ': ' + nameOf(spot) : '') : 'On the surface: ' + formatPlace(spot.x, spot.z, spot.plane));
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
const MANY_SKILLS: Record<string, string[]> = { melee: ['Attack', 'Strength', 'Defence'], combat: ['Attack', 'Strength', 'Defence', 'Ranged'] };
const xpLine = (skill: string, n: number) => skill + ' +' + plural(n) + ' xp';
/** XP alone proves one step only: the XP of "fish at Draynor" says nothing about "then fish again". Used items are a proof of their own. */
function xpProof(skill: string, f: Facts, isUsed = false): Finding {
  if (!isUsed && f.taken.xp.has(skill)) return unknown('I could not check that this step gave more ' + skill + ' XP.');
  f.taken.xp.add(skill);
  return yes(xpLine(skill, f.did.xp[skill]!));
}
/** "3 cows" and "3 men": a name with a number before it. */
const counted = (n: number, name: string) => plural(n) + ' ' + (n === 1 ? name.replace(/s$/, '') : /(?:s|men|sheep)$/.test(name) ? name : name + 's');

// ---------- one part of a request ----------

/** Only the words of the game count: a Slayer Master names a task, and a system message ends it. */
function slayerTask(text: string, f: Facts): Finding | null {
  const task = /^(?:go )?(?:and )?(get|finish|complete|do)(?: me| us)? (?:an? |the |your |my |our |this |another )?(?:new |next |current )?(slayer )?(?:task|assignment)( and (?:then )?(?:complete|finish|do) it)?$/.exec(text);
  if (!task || (!task[2] && task[1] !== 'get')) return null;
  // "Get a Slayer task, then finish the Slayer task": the end of an older task proves nothing about the new one.
  const { did: { slayer: seen }, taken } = f;
  const got = task[1] === 'get' ? seen.indexOf('assigned', taken.slayer) : taken.slayer;
  const at = got < 0 || task[1] === 'get' && !task[3] ? got : seen.indexOf('done', got);
  if (at >= 0) {
    taken.slayer = at + 1;
    return yes(task[1] !== 'get' || task[3] ? 'The game ended the Slayer task' : 'A Slayer Master gave a new task');
  }
  return unknown(task[1] === 'get' && got < 0
    ? 'I did not see a Slayer Master give a new task.' : 'I did not see the game message that ends a Slayer task.');
}

function questsByName(text: string, f: Facts): Finding | null {
  const namedQuest = /^(?:finish|complete|do)(?: off)? (?:both )?(?:the quest )?(.+?)(?: quests?)?$/.exec(text);
  if (!namedQuest) return null;
  const names = f.quests.state(namedQuest[1]!) ? [namedQuest[1]!] : namedQuest[1]!.split(/, | and /);
  const states = names.map(name => f.quests.state(name));
  const recorded = (name: string) => f.questCompletions.some(q => normalize(q) === name);
  if (states.every((s, i) => s === 'done' || recorded(names[i]!))) {
    // "Do a quest, then do Cook's Assistant": one finished quest is not both.
    const count = f.quests.count();
    const others = f.taken.quests.get('quest') ?? 0;
    if (others && count < others + names.length) return unknown('I saw ' + count + ' of ' + (others + names.length) + ' quests end.');
    if (count) for (const name of names) f.taken.quests.set(name, 1);
    return yes('Quest list: ' + names.join(' and ') + ' finished');
  }
  const open = states.findIndex(s => s === 'new' || s === 'started');
  if (open < 0 || !states.every(Boolean)) return null;
  return no('The quest list of the game shows that ' + (names.length > 1 ? names[open] : 'this quest') + ' is ' + (states[open] === 'new' ? 'not started.' : 'started, but not finished.'));
}

const PRONOUN = /^(?:them|those|it|these|loot)$/;
/** "Chop 10 more" after another request, "5 eggs and milk", "5 cows or goblins" and "10 to 15 logs": the bot does not know what to count. */
const NO_NAME = /[^a-z' -]|\b(?:more|them|those|these|it|and|or|to|for|near|at|in|on|by|with|that|if|then|but)\b/;
/** "10 oak logs somehow" and "ned and aggie" go on after a name that the bot saw, so "I saw no new oak logs somehow" would be untrue. */
const startsKnown = (name: string, known: (words: string) => boolean): boolean => name.split(' ', 6).some((_, n, words) => n > 0 && known(words.slice(0, n).join(' ')));
const EVERYTHING = /^(?:all|everything|it all|items|stuff|inventory|backpack|bag|pack|inv)?$/;
/** Does another step of the request move the same items the other way? The bank count then shows only the difference. */
const movedBack = (parts: string[], move: { out: boolean; what: string }): boolean => parts.some(p => {
  const other = bankMove(p);
  if (!other || other.out === move.out) return false;
  const vague = (what: string) => PRONOUN.test(what) || EVERYTHING.test(what);
  return vague(other.what) || vague(move.what) || itemsLike([[other.what, 1]], move.what).length > 0 || itemsLike([[move.what, 1]], other.what).length > 0;
});

const INCOME = /^(?:make|earn|get)(?: us| me)? (?:some |more |a bit of )?(?:money|gp|gold|cash|coins)(?: in a safe way| safely)?$/;
const TALK = /^(?:talk|speak)(?: again)? (?:to|with) (?:the |an? )?(.+?)(?: again)?(?: once)?$/;
/** Words that name nobody. The bot cannot say that "him" or "that guy" was silent. */
const NO_NPC = /^(?:him|her|them|it|me|us|(?:some|any|every)(?:one|body)|(?:that|this|first|next|other) .+|npcs?)$/;
function speaker(part: string, did: Facts['did']): string | undefined {
  const words = stems(bare(TALK.exec(part)?.[1] ?? ''));
  return did.deeds.talked.find(name => { const have = stems(name); return words.length > 0 && words.every(w => have.includes(w)); });
}

function judgePart(parts: string[], i: number, f: Facts): Finding | null {
  const { before, after, did } = f;
  const text = parts[i]!;
  const last = i === parts.length - 1;

  // Equipping an item leaves the total held unchanged. Check the worn slot by
  // name, and for removal require the item to have returned to the backpack.
  const gear = /^(equip|wear|wield|put on|unequip|take off|remove) (?:(?:the|my|your|our|an?|some) )?(.+)$/.exec(text);
  if (gear && after?.equipment) {
    const item = gear[2]!;
    const worn = quantity(Object.entries(after.equipment), item);
    if (['equip', 'wear', 'wield', 'put on'].includes(gear[1]!)) {
      if (worn > 0) return yes('Worn: ' + item);
    } else if (before?.equipment && !worn && quantity(Object.entries(before.equipment), item) > 0 &&
        quantity(Object.entries(after.inventory), item) > quantity(Object.entries(before.inventory), item)) {
      return yes('In the backpack: ' + item);
    }
  }

  const goal = bare(text.replace(/ in (?=[a-z]+$)/, ' '));
  const level = /^(?:get|reach|train|raise|level)(?: up)?(?: us| me)?(?: to)? (?:level )?(\d{1,2}) ([a-z]+)$/.exec(goal);
  const skill = /^(?:get|reach|train|raise|level)(?: up)?(?: our| your| my| the)? ([a-z]+)(?: level)?(?: up)? (?:to )?(?:level )?(\d{1,2})$/.exec(goal);
  const key = skillName(level?.[2] ?? skill?.[1] ?? '');
  if (key) {
    const target = Number(level?.[1] ?? skill?.[2]);
    const actual = after?.skills[key]?.level;
    if (actual === undefined) return unknown('I could not read the current skill level.');
    return actual >= target ? yes(key + ' is level ' + actual) : no(key + ' is level ' + actual + '. You asked for level ' + target + '.');
  }

  const xpGoal = /^(?:get|gain|earn|make)(?: us| me)? ([\d,]*\d) (?:more )?(?:([a-z]+) (?:xp|exp|experience)|(?:xp|exp|experience) (?:in|for) ([a-z]+))$/.exec(text);
  const xpSkill = skillName(xpGoal?.[2] ?? xpGoal?.[3] ?? '');
  if (xpSkill) {
    const target = Number(xpGoal![1]!.replaceAll(',', ''));
    const n = did.xp[xpSkill] ?? 0;
    const { need } = share([[xpSkill + ' xp', n]], f.taken.gained, item => item === xpSkill.toLowerCase() + ' xp', target);
    return n >= need ? yes(xpLine(xpSkill, n)) : unknown('I saw ' + plural(n) + ' of ' + plural(need) + ' new ' + xpSkill + ' XP.');
  }

  // forItems() checks the items after "for".
  const train = /^(?:go|start|train|practi[cs]e|work on|do)(?: some| on| our| your| the)* ([a-z]+)$/.exec(bare(text).replace(FOR_NAME, ''));
  const trained = train && (MANY_SKILLS[train[1]!] ?? [skillName(train[1]!)]);
  if (trained?.[0]) {
    const gains = trained.filter(s => did.xp[s!]).sort((a, b) => did.xp[b!]! - did.xp[a!]!);
    const best = gains.find(s => !f.taken.xp.has(s!)) ?? gains[0];
    return best ? xpProof(best, f) : unknown('I saw no new ' + (trained.length > 1 ? train![1] : trained[0]) + ' XP.');
  }

  const quests = /^(?:finish|complete|do) (\d+|an?|one|another|the)(?: (?:more|new|other))* quests?$/.exec(text);
  if (quests) {
    const count = f.quests.count();
    const { need: target } = share([['quest', count]], f.taken.quests, () => true, Number(quests[1]) || 1);
    return count >= target ? yes(count === 1 ? '1 quest complete' : count + ' quests complete') : unknown(count ? 'I saw ' + count + ' of ' + target + ' quests end.' : 'I saw no quest end.');
  }

  // The bank shows its counts only while it is open.
  if (OPEN_BANK.test(bare(text))) return f.bankSeen ? yes('The bank was open') : unknown('I did not see the bank open.');

  const move = bankMove(text);
  // "Withdraw some lobsters" has no number, and one is enough. For "withdraw all lobsters" it is not.
  const some = move?.out && move.count === null && !/\b(?:all|everything|rest)\b/.test(text) ? amount(move.what) : null;
  const count = move?.count ?? some?.min;
  if (move && count !== undefined) {
    const { out: withdraw } = move;
    const asked = some?.name ?? move.what;
    if (!f.bankSeenTwice && !Object.keys(did.banked).length) return unknown('I did not see what the bank held before and after.');
    const moved = Object.entries(did.banked).map(([name, n]): [string, number] => [name, withdraw ? -n : n]).filter(([, n]) => n > 0);
    const pronoun = PRONOUN.test(asked);
    const own = pronoun ? brought(parts, i, did).names : [];
    const names = own.length ? own : !pronoun ? itemsLike(moved, asked) : moved.length === 1 ? [moved[0]![0]] : [];
    const sum = (items: Counts) => total(items, item => names.some(name => normalize(name) === item));
    const { n: delta, need: target } = share(moved, f.taken.banked, item => names.some(name => normalize(name) === item), count);
    // "Withdraw some food" names no item. When only other items moved, the player can have another word for them.
    const held = () => [did.gained, before?.inventory, after?.inventory].some(items => itemsLike(Object.entries(items ?? {}), asked).length > 0);
    if (!names.length && (some || moved.length > 0 && (pronoun || !held()))) return null;
    if (delta < target) {
      if (movedBack(parts, move)) return unknown('Your request moves ' + asked + ' both ways, so the bank count does not show this step.');
      const why = 'I saw ' + plural(delta) + ' of ' + plural(target) + (pronoun ? '' : ' ' + asked) + (withdraw ? ' leave' : ' go into') + ' the bank.';
      return some || did.partial || did.bankLate || pronoun ? unknown(why) : no(why);
    }
    const item = names.length === 1 && quantity([[names[0]!, 1]], asked) === 0 ? names[0]! : pronoun ? names[0]! : asked;
    // Items leave the bank only to the backpack, and the next step can use them.
    if (withdraw && last && (!before || !after || sum(Object.entries(after.inventory)) - sum(Object.entries(before.inventory)) < target)) {
      return unknown('I did not see them reach the backpack.');
    }
    return yes('Bank: ' + item + (withdraw ? ' −' : ' +') + plural(delta));
  }

  const trip = TRIP.exec(text);
  const there = trip && visit(trip[1]!, f, last);
  if (there) return there;

  // "Bank everything" and "bank the oak logs" name no count. The bank must hold more and the backpack must hold none of it.
  if (move && !move.out && after) {
    const { min, name: what } = amount(move.what);
    const both = /^(?:everything )?in (?:the |your |our )?(?:pack|bag|backpack|inventory) and worn$/.test(what);
    const vague = both || PRONOUN.test(what) || EVERYTHING.test(what);
    const moved = Object.entries(did.banked).filter(([, n]) => n > 0);
    // What the step before brought must be in the bank: other items prove nothing about it.
    const { names: own, min: ownMin } = vague ? brought(parts, i, did) : { names: [], min: 1 };
    // "Chop 5 logs and bank" means the logs. The axe can stay in the backpack.
    const pronoun = PRONOUN.test(what) || (own.length > 0 && /^(?:it all)?$/.test(what));
    const missing = own.filter(name => !moved.some(([item]) => item === name) && did.gained[name]! > askedLater(parts, i, name));
    if (missing.length) return unknown('I did not see the ' + missing.join(' and the ').toLowerCase() + ' go into the bank.');
    // The next steps can fill the backpack again, so an earlier step needs what stayed in it at the bank.
    const then = last ? [] : did.deposits.filter(d => !own.length || own.some(name => Object.hasOwn(d.held, name)));
    const slots = Math.min(after.slots ?? Object.keys(after.inventory).length, ...then.map(d => d.slots));
    const held = (names: Counts) => [...names].reduce((n, [name]) => n + Math.min(quantity(Object.entries(after.inventory), normalize(name)), ...then.map(d => d.held[name] ?? Infinity)), 0);
    const left = (what: string) => unknown(then.length ? 'The bank got more, but the backpack still held ' + what : 'The bank holds more now, but the backpack still holds ' + what);
    if (vague) {
      // A cooked or smelted item has another name. Then "them" is something that this request gained.
      const worked = parts.slice(0, i).some(p => gatherStep(p));
      const goods = !pronoun ? moved : moved.filter(([name]) => (own.length ? own.includes(name) : !worked || Object.hasOwn(did.gained, name)));
      const n = goods.reduce((sum, [, count]) => sum + count, 0);
      if (pronoun && moved.length > 0 && n < ownMin) return unknown(n ? 'The bank got ' + n + ' of them.' : 'The bank got nothing that this request brought.');
      const kept = pronoun ? held(goods) : slots + (both ? Object.keys(after.equipment ?? {}).length : 0);
      if (goods.length > 0) {
        const what = goods.length === 1 ? goods[0]![0] + ' +' + plural(goods[0]![1]) : goods.length + ' kinds of items added';
        return kept === 0 ? yes('Bank: ' + what) : left(pronoun ? kept + ' of them.' : counted(kept, 'used slot') + '.');
      }
      // Nothing to bank is no failure. The empty backpack at the start and at the end shows it.
      if (!pronoun && kept === 0 && before && (before.slots ?? Object.keys(before.inventory).length) === 0) return yes('The backpack is empty. It was empty before');
    } else {
      const names = itemsLike(moved, what);
      const named = moved.filter(([name]) => names.includes(name));
      const n = named.reduce((sum, [, count]) => sum + count, 0);
      // "The logs" are all of the logs, also a kind that did not go into the bank.
      const kept = Math.max(held(named), last && groupOf(what) ? total(Object.entries(after.inventory), item => groupOf(what)!.test(item)) : 0);
      // "Some logs" and "a few logs" leave the others where they are.
      if (n > 0 && kept > 0 && !/^(?:some|a few|several) /.test(move.what)) return left(kept + ' of them.');
      if (n > 0) return n >= min ? yes('Bank: ' + (quantity(named, what) ? what : names.join(' and ')) + ' +' + plural(n)) : unknown('The bank got ' + n + ' of them. You asked for ' + (min === BAG ? 'a full bag.' : 'a few.'));
    }
  }

  // "Get a Slayer task, then finish it."
  const isIt = /^(?:finish|complete|do) (?:it|(?:the|this|that) (?:task|assignment))$/.test(text) && /^get .*\bslayer (?:task|assignment)$/.test(parts[i - 1] ?? '');
  const slayer = slayerTask(isIt ? 'finish the slayer task' : text, f);
  if (slayer) return slayer;

  const buy = /^buy ((?:(?! for | and |,).)+) for (?:up to |at most |no more than )?(\d+) (?:coins?|gp)$/.exec(text);
  if (buy) {
    if (!did.coins || did.partial) return unknown('I could not check the items and the coins.');
    const { min, name } = amount(buy[1]!);
    // Coins that went into the bank are not spent.
    const spent = -did.coins.made;
    if (spent > Number(buy[2])) {
      // The bot knows only what the whole request cost. "For 5 gp" can also mean the price of each.
      if (parts.length > 1 || min > 1) return unknown('The request cost ' + plural(spent) + ' gp in all, so I could not check the price of the ' + name + '.');
      return no('It cost ' + plural(spent) + ' gp. The limit was ' + plural(Number(buy[2])) + ' gp.');
    }
    // The item can be worn or in the bank by now. The gains still have it.
    const held = (s: CompactState | null) => quantity(Object.entries(s?.inventory ?? {}), name);
    const { n, need } = share([[name, quantity(Object.entries(did.gained), name) || held(after) - held(before)]], f.taken.gained, item => sameName(item, name), min);
    if (spent <= 0 || n < need) return unknown('I could not check the purchase and its price.');
    return yes('Bought: ' + (n > 1 ? counted(n, name) : name) + ' for ' + (parts.length > 1 ? 'at most ' : '') + plural(spent) + ' gp');
  }

  const talk = TALK.exec(text);
  if (talk) {
    const who = speaker(text, did);
    if (!who) return NO_NPC.test(bare(talk[1]!)) || startsKnown(talk[1]!, words => did.deeds.talked.some(npc => sameNpc(normalize(npc), words))) ? null : unknown('I saw no words from "' + talk[1] + '".');
    // The bot knows who spoke, and not how often.
    return parts.slice(0, i).some(p => speaker(p, did) === who) ? unknown('I could not check that ' + who + ' spoke with us one more time.') : yes(who + ' spoke with us');
  }

  const kill = /^(kill|slay|defeat|beat|fight|attack) (.+?)$/.exec(text);
  if (kill) {
    const { min, name } = amount(bare(kill[2]!).replace(FOR_NAME, ''));
    const { n: fell, need } = share(Object.entries(did.deeds.felled), f.taken.felled, npc => sameNpc(npc, name), min);
    // "Kill 5 rats" shows "Giant rat: 5 fell", the name of the game.
    if (fell >= need && !quantity(Object.entries(did.deeds.felled), name)) {
      return yes(Object.entries(did.deeds.felled).filter(([npc]) => sameNpc(normalize(npc), name)).map(([npc, n]) => npc + ': ' + plural(n) + ' fell').join(', '));
    }
    if (fell >= need) return yes(counted(fell, name) + ' fell');
    const hits = total(Object.entries(did.deeds.hit), npc => sameNpc(npc, name));
    if (/^(?:fight|attack)$/.test(kill[1]!) && min === 1 && hits > 0) return yes('Hits on ' + name + ': ' + plural(hits));
    if (fell > 0 || hits > 0 || need > 1 && !NO_NAME.test(name) && !startsKnown(name, words => total(Object.entries(did.deeds.felled), npc => sameNpc(npc, words)) > 0)) return unknown('I saw ' + fell + ' of ' + counted(need, name) + ' fall.');
  }

  // Coins that the work also spent are no income. The gains alone decide only when the bot missed the start.
  const made = did.coins ? (last ? did.coins.made : did.coins.most) : quantity(Object.entries(did.gained), 'coins');
  const income = (min: number): Finding => {
    const { need } = share([['coins', made]], f.taken.gained, item => item === 'coins', min);
    if (made >= need) return yes('Coins +' + plural(made));
    if (made > 0) return unknown('I saw ' + plural(made) + ' of ' + plural(need) + ' new coins.');
    return unknown(did.coins && did.coins.made < 0 ? 'The coins went from ' + plural(f.coinsNow - did.coins.made) + ' to ' + plural(f.coinsNow) + '.' : 'I saw no new coins.');
  };
  if (INCOME.test(text)) return income(1);

  const away = GONE.exec(bare(text));
  if (away) {
    const { min, name, exact } = amount(away[2]!);
    const own = PRONOUN.test(name) ? brought(parts, i, did) : { names: itemsLike(f.gone, name), min };
    const went = f.gone.filter(([item]) => own.names.includes(item));
    if (went.length) {
      const { n, need } = share(went, f.taken.gone, () => true, own.min);
      if (n < need) return unknown('I saw ' + plural(n) + ' of ' + plural(need) + ' leave the backpack.');
      // "The logs" are all of them. The next steps can bring new ones.
      const kept = exact || !last ? 0 : went.reduce((sum, [item]) => sum + (after?.inventory[item] ?? 0), 0);
      if (kept) return unknown('The backpack still holds ' + plural(kept) + ' of them.');
      const sold = away[1] === 'sell';
      if (sold && made <= 0) return unknown('I saw no coins for it.');
      return yes(went.map(([item, n]) => item + ' −' + plural(n)).join(', ') + (sold ? ', coins +' + plural(made) : ''));
    }
  }

  const rest = leftover(parts, i, f);
  if (rest) return unknown(rest);

  const gather = gatherStep(text);
  if (gather) {
    const { verb, name, exact, items } = gather;
    // "Until the bag is full, bank them, then 10 more": the first step takes a whole bag from the count.
    const min = !last && text.endsWith(FILLED) ? BAG : gather.min;
    if (/^(?:coins?|gp|cash|money)$/.test(name) || /^(?:make|earn|get)$/.test(verb) && /^gold(?: coins| pieces)?$/.test(name)) return income(min);
    if (items.some(item => INPUT[verb]?.test(item)) && usedNamed(verb, name, f)) {
      const work = VERB_SKILL[verb]!;
      if (!did.xp[work]) return unknown('I saw no new ' + work + ' XP.');
      return exact || /\d/.test(name) ? unknown('I could not count the ' + name + ' that I used.') : xpProof(work, f, true);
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
    // A name that the player did not use is the news: "Oak logs +20" for "20 logs", "Raw lobster +10" for "get 10 lobsters".
    const shown = (item: string) => {
      const names = gathered(did.gained, verb, item);
      return groupOf(item) || !GATHER_AFFIX[verb] && !quantity(names.map(k => [k, 1]), item) ? names.join(' and ') : item[0]!.toUpperCase() + item.slice(1);
    };
    // Only a normal tree falls at its first log: ten oak logs can come from one oak.
    if (!short && min > 1 && (/ trees?$/.test(name) || /^trees?$/.test(name) && quantity(Object.entries(did.gained), 'logs') < min)) f.unchecked.push((exact ? plural(min) : 'a few') + ' ' + name);
    if (!short && skill) f.taken.xp.add(skill);
    if (!short) return yes(items.map((item, i) => shown(item) + ' +' + plural(counts[i]!.n)).join(', '));
    // With a verb such as "get" or "make" the words can name something that is no item: "get 5 kills".
    const item = items[counts.indexOf(short)]!;
    if (exact && short.n > 0) return unknown('I saw ' + plural(short.n) + ' of ' + plural(short.need) + ' new ' + (NO_NAME.test(item) ? 'items' : item) + '.');
    if (exact && /^(?:gather|collect|catch|chop|mine)$/.test(verb) && !NO_NAME.test(name) && !startsKnown(name, words => gathered(did.gained, verb, words).length > 0)) return unknown('I saw no new ' + name + '.');
  }

  const [, job, what] = /^([a-z]+)(?: (?:(?:all|both) (?:of )?)?(?:them|it|those|these|(?:(?:the|your|our|my|their|all|any|some) )?(.+)))?$/.exec(bare(text)) ?? [];
  const workSkill = job && Object.hasOwn(VERB_SKILL, job) ? VERB_SKILL[job]! : null;
  if (workSkill && did.xp[workSkill]) {
    const own = what ? [] : materials(parts, i, job!, did);
    const isUsed = what ? usedNamed(job!, what, f) : own.length > 0 && own.every(name => used(f, name));
    // "Cook the food", "light a fire" and "cook them" after a withdrawal name no item that the bot knows.
    if (isUsed || (what ? /^(?:raw )?(?:food|meat|fish|catch|rest|fires?)$/.test(what) : !own.length)) return xpProof(workSkill, f, isUsed);
  }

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

/** The items after "for" in "go fishing for lobsters" are among the gains. */
function forItems(part: string, f: Facts): Finding[] {
  const wanted = FOR_ITEMS.exec(part)?.[1];
  const step = wanted && !f.quests.state(wanted) && gatherStep('get ' + wanted);
  if (!step) return [];
  const got = Object.entries(f.did.gained).filter(entry => step.items.some(item => itemsLike([entry], item).length));
  const enough = step.items.every(item => itemsLike(got, item).length) && got.reduce((n, [, count]) => n + count, 0) >= step.min;
  return [enough ? yes(got.map(([name, n]) => name + ' +' + plural(n)).join(', ')) : unknown('I could not check "for ' + wanted + '".')];
}

const SLOTS = 28;
/** "Mine until the bag is full" names the work and no item. */
const SKILL_LOOT = new Map([['fishing', /^raw /], ['mining', /(?:^| )(?:ore|coal|clay|essence)$/], ['woodcutting', /(?:^| )logs$/]]);
/** "Until the bag is full": the backpack shows it now. When a later step emptied it, only the gain of a whole bag does. */
function filled(part: string, last: boolean, { after, did }: Facts): Finding[] {
  if (last && after?.slots !== undefined) return [after.slots >= SLOTS ? yes('The backpack is full') : unknown('The backpack still has ' + counted(SLOTS - after.slots, 'free slot') + '.')];
  const step = gatherStep(part);
  const loot = SKILL_LOOT.get(part.split(' ')[1]!);
  const names = step ? step.items.flatMap(item => gathered(did.gained, step.verb, item)) : Object.keys(did.gained).filter(name => loot?.test(normalize(name)));
  return names.reduce((n, name) => n + did.gained[name]!, 0) >= BAG ? [] : [unknown('I could not check "' + FILLED + '".')];
}

/** "South-east of Varrock" and "outside Varrock": beyond an edge of the town, and on that side of its middle. */
function beside(s: Spot, [x1, z1, x2, z2]: Rect, way: string): boolean {
  const east = (2 * s.x - x1 - x2) / (x2 - x1), north = (2 * up(s.z) - up(z1) - up(z2)) / (z2 - z1);
  const sides = (way.match(/north|south|east|west/g) ?? []).map(side => ({ north, south: -north, east, west: -east })[side]!);
  return sides.length ? sides.every(n => n > 0) && sides.some(n => n > 1) : Math.max(Math.abs(east), Math.abs(north)) > 1;
}
const OPEN_BANK = /^open (?:up )?(?:(?:the|our|your|my|an?|nearest|closest) )*bank$/;
/** A step that the account does at a bank. */
const atBank = (part: string): boolean => bankMove(part) !== null || OPEN_BANK.test(bare(part));
const IN_BACKPACK = new RegExp(`^${BACKPACK}$`);
/** Places that the work itself shows: the XP of "chop 5 logs from the trees", the payment of "buy a pot from the shop". */
const WORKPLACE: Record<string, RegExp> = { chop: /^trees?$/, mine: /^(?:rocks?|mine)$/, smelt: /^furnace$/, smith: /^anvil$/, spin: /^spinning wheel$/, buy: /^(?:shop|store)$/ };
/** The mark for a bank visit can come one look late, and a run covers 17 tiles in the 5 seconds until then. No two banks are closer than 47 tiles. */
const BANKED_TILES = 20;
/** This work gives XP, and the XP shows where it was: the account can start in Falador and kill the cows of Lumbridge. */
const WORK = new RegExp(`^(?:${[...Object.keys(VERB_SKILL), ...Object.keys(GAIN_SKILL)].join('|')}|cut|kill|slay|defeat|beat|fight|attack|train|practi[cs]e)\\b`);
/**
 * "Chop 5 logs in Varrock", and the account was never near it. Only a tile or a place that the map has by this very name can tell.
 * "At the old farm" and "in full rune" go to the list of the words that nobody checked.
 * `ofTrip`: the place comes from the trip before this bank step. When it has no bank, any bank will do.
 */
function checkPlaces(part: string, f: Facts, ofTrip = false): Finding[] {
  const { trail: walked, felled, talked } = f.did.deeds;
  // The rule for a trip looked at the place, and the rule for money knows "in a safe way".
  if (!walked.length || TRIP.test(part) || INCOME.test(part)) return [];
  const move = atBank(part);
  const work = WORK.test(part);
  // "Buy a pot" and "get 5 feathers" show where they came in, and "get a slayer task" does not.
  const step = move || work ? null : gatherStep(part);
  const item = /^buy /.test(part) || !!step?.items.some(name => gathered(f.did.gained, step.verb, name).length);
  const trail = walked.filter(s => (move ? s.banked : work ? s.worked : !item || s.got));
  return [...new Set(placesIn(part))].flatMap(phrase => {
    if (phrase.startsWith('for ')) {
      // forItems() looked at the cowhides of "kill cows for cowhides". A quest or a skill is only the reason for the work.
      if (!FOR_ITEMS.test(part) && !f.quests.state(phrase.slice(4)) && !skillName(phrase.slice(4))) f.unchecked.push(phrase);
      return [];
    }
    const asked = phrase.replace(/^(?:near|at|in|on|from|by|around|outside|inside|close to|next to|(?:north|south|east|west)[a-z -]* of) (?:(?:the|an?|our|my|your|nearest|closest) )*/, '');
    // "Without dying" is a limit, "get level 20 in range" has no place ("on the range" has one), and "bank everything in the bag" needed an open bank.
    if (/^without /.test(phrase) || /^in [a-z]+$/.test(phrase) && skillName(asked) || IN_BACKPACK.test(asked) || asked === 'bank' && move || WORKPLACE[part.split(' ')[0]!]?.test(asked)) return [];
    // "Get 20 feathers from chickens."
    if ([...Object.keys(felled), ...talked].some(npc => sameNpc(normalize(npc), asked))) return [];
    const words = stems(move ? asked.replace(/\bbank\b/, '') : asked);
    const [, x, z] = /^\(?(\d{4}), ?(\d{4,5})\)?$/.exec(asked) ?? [];
    // "Bank them in Varrock" needs a bank there. The account can start in Varrock and use the bank of Draynor.
    const areas = x && !ofTrip ? [{ name: `(${x}, ${z})`, rects: [[Number(x), Number(z), Number(x), Number(z)] as const] }]
      : move ? BANKS.filter(b => fits(b.name, words)).map(b => ({ name: b.name, rects: [[b.x, b.z, b.x, b.z] as const] })) : areasNamed(words);
    const within = (tiles: number) => trail.filter(s => areas.some(a => inRects(s, a.rects, tiles)));
    const close = within(NEAR_PLACE_TILES);
    const nameOf = namesFor(words);
    // "Near Lumbridge" is wide. "In Lumbridge" needs a tile of that name: the furnace of Al Kharid is close to it too.
    const way = /^(?:outside|(?:north|south|east|west)[a-z -]* of) /.exec(phrase)?.[0];
    const there = move ? within(BANKED_TILES).length > 0
      : way ? close.some(s => areas.some(a => isExactly(a.name, words) && a.rects.every(r => beside(s, r, way))))
      : x || /^(?:near|by|around|close to|next to) /.test(phrase) ? close.length > 0
      : within(AT_BANK_TILES).length > 0 || trail.some(s => nameOf(s) || nameOf({ ...s, z: up(s.z) }));
    // "Get 100 feathers in the bank" tells where the feathers must lie, and not where the account must be.
    const stock = /^in .*\bbank$/.test(phrase) && gatherStep(part);
    if (!stock && there) return [];
    const place = x ? areas[0]?.name : nameOnMap(areas, words);
    // A full trail has lost its first places.
    if (place && !stock && !f.did.partial && walked.length < TRAIL_MAX && (move || !close.length)) return [unknown((item ? 'I did not see it happen near ' : 'I did not see the account ' + (move ? 'at the bank: ' : work ? 'at work near ' : 'near ')) + place + '.')];
    if (!ofTrip) f.unchecked.push(phrase);
    return [];
  });
}

function findingsFor(text: string, f: Facts): Finding[] {
  const parts = requestSteps(text);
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
    const unseen = /\b(?:timers?|remind)\b/.test(part) ? undefined : UNSEEN.exec(part)?.[0];
    const rest = unseen === FILLED ? filled(part, i === parts.length - 1, f) : unseen ? [unknown('I could not check "' + unseen + '".')] : forItems(part, f);
    // "Go to Varrock and chop 5 logs" and "and bank them" mean logs and a bank of Varrock, if it has one. No tree grows at a bank.
    const to = placesIn(part).length ? undefined : TRIP.exec(parts[i - 1] ?? '')?.[1];
    const trip = atBank(part) || (WORK.test(part) || gatherStep(part)) && !/\bbank\b/.test(to ?? '') ? to : undefined;
    return [found, ...rest, ...(!found.text ? [] : trip ? checkPlaces(part + ' at ' + trip, f, true) : checkPlaces(part, f))];
  }) : [unknown(NOT_CHECKED)];
}

/**
 * Compares the request with the game. A "done" of the AI falls when a part is missing or cannot be checked.
 * An "unverified" of the AI becomes done when the game proves every part, and unsuccessful when it shows the opposite.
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
  const unchecked: string[] = [];
  const findings = singleAttempt(text)
    ? [cur.jobs === 1 && cur.jobActions === 1 ? yes('One try, one action') : unknown('I could not check that it was one try.')]
    : findingsFor(text, {
      before, after, quests, did: { ...did, xp: did.xp ?? {}, deeds: addDeeds(did.deeds, undefined), slayer: did.slayer ?? [], deposits: did.deposits ?? [] },
      coinsNow: coins ? coins.bag + (coins.bank ?? 0) : 0,
      bankSeen: cur.bank?.opened === true, bankSeenTwice: !!first && !!last && first !== last,
      questCompletions: cur.questCompletions ?? [], changedBy: result.changedBy,
      gone: gone(before, after, cur), taken: { gained: new Map(), felled: new Map(), banked: new Map(), gone: new Map(), quests: new Map(), slayer: 0, xp: new Set() }, unchecked,
    });
  const proof = answer ? findings.map(p => (p.state === 'no' ? unknown(p.text) : p)) : findings;
  const bad = proof.find(p => p.state === 'no') ?? proof.find(p => p.state === 'unknown');
  const shown = proof.filter(p => p.text && p.text !== NOT_CHECKED);
  // The findings say what happened, not what the account left alone or how it got there.
  const limits = answer !== undefined || hasLimit(text);
  if (shown.length && proof.some(p => p.state === 'yes' && !p.text)) shown.push(unknown('The rest is my own report.'));
  if (shown.length) shown.push(...[...new Set(unchecked)].map(words => unknown('I did not check "' + words + '".')));
  if (limits && shown.length) shown.push(unknown(answer ? 'I did not check your answer.' : 'I did not check the limits in your request.'));
  // The agent loop adds NOT_CHECKED to a success that the AI did not look at. What the game shows is a better answer.
  const report = result.summary.replace('\n' + NOT_CHECKED, '').trim();
  const unverified = result.finishStatus === 'unverified';
  const doubt = bad ?? (unverified ? shown.find(p => p.state === 'unknown') : undefined);
  if (!doubt) return { correction: unverified && shown.length ? { finishStatus: 'done', summary: report } : null, proof: shown };
  // Here the AI said itself what it could not see.
  const honest = unverified && report === result.summary.trim();
  if (honest && doubt.state === 'unknown') return { correction: null, proof: shown };
  // The report of the AI stays when the bot could not check it. A success falls when the game shows the opposite.
  const bare = !!bad && /^(?:all )?(?:done|finished|success|completed?)?[.!\s]*$/i.test(report);
  const summary = bare || (doubt.state === 'no' && !honest) ? doubt.text : report + '\n' + doubt.text;
  return { correction: { finishStatus: doubt.state === 'no' ? 'unsuccessful' : 'unverified', summary }, proof: shown };
}
