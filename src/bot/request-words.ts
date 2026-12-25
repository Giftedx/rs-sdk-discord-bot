// Reads a request in the words of a player: its steps, and what each step asks for. Nothing here looks at the
// game. The outcome check (src/bot/request-outcome.ts) compares the answers with it.
import { skillName } from '../shared/goal';

export const normalize = (s: string) => s.trim().toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ');

// ---------- the request ----------

const SMALL = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const MANY: Record<string, number> = { dozen: 12, hundred: 100, thousand: 1000 };
const NUMBER = new RegExp(`\\b(?:(${TENS.join('|')})(?:[- ](${SMALL.slice(0, 9).join('|')}))?|(${SMALL.slice(1).join('|')}))\\b(?!-)`, 'g');
/** "Twenty-five", "a dozen", "20x" and "10k" in digits. "One" stays a word, because "that one" is no number. */
const digits = (s: string): string => s
  .replace(NUMBER, (_, ten?: string, one?: string, small?: string) => String(small ? SMALL.indexOf(small) + 1 : (TENS.indexOf(ten!) + 2) * 10 + SMALL.indexOf(one ?? '') + 1))
  .replace(/\ba couple(?: of)?\b/g, '2')
  .replace(/\b(?:(\d+) |an? |one )?(dozen|hundred|thousand)\b(?: of)?/g, (_, n: string | undefined, many: string) => String(Number(n ?? 1) * MANY[many]!))
  .replace(/\b(\d+) ?x(?= )/g, '$1').replace(/(\dk?)(?=(?:gp|xp|gold|coins?)\b)/g, '$1 ')
  .replace(/\b(\d+(?:\.\d+)?)k\b/g, (_, n: string) => String(Math.round(Number(n) * 1000)))
  // A count proves "at least 10" as it proves "10". "Around 3200, 3400" is a place.
  .replace(/\b(?:at least|about|around|roughly) (?=\d)(?!\d{4},? ?\d{4})/g, '');

/** Polite and small words before a request or before a step. */
const ASK = "(?:i (?:just |already )?(?:did|said|told (?:you|u)|asked|meant)|(?:i|we|you|u)(?: need| want| have|(?: would|'d) like)(?: (?:you|u|us))? to|(?:you|u|we) (?:must|should|can)|(?:can|could|would|will) (?:you|u|we)|" +
  "(?:go|come|try) and|(?:try|remember|(?:do not|don't|dont) forget) to|(?:ok(?:ay)?|so|now|hey|hi|yo|oi|alright|well|please|pls|plz|just|maybe|first|next|lets|let's|bot|bro|dude|mate|quick(?:ly)?|if possible|(?:at|in) the end)\\b)";
const LEAD = new RegExp(`^(?:(?:${ASK}|(?:no|nope|yes|yeah|lol|good|great|nice|cool|perfect|thanks|thank you|thx|ty|fine)(?=[,.]))[\\s,.]*)+`);
/** Words at the end of a request or of a step that ask for nothing. */
const TAIL = /(?:,? (?:for (?:me|us)|please|pls|plz|thanks|thank you|thx|ty|cheers|in advance|lol|haha|xd|bot|bro|dude|mate|buddy|my friend|rn|(?:right )?now|real quick|quickly|fast|asap|today|first|ok(?:ay)?|btw|by the way|by any chance|in total|tho(?:ugh)?|if possible|(?:if|when|as (?:fast|soon) as) (?:you|u|we) can|as (?:fast|soon) as possible))+$/;
/** Each way to end a sentence, and to write "and" or "then", also "but remember to". "(Near Draynor)" stands in the sentence like the other words. */
const sentences = (s: string): string => normalize(s.replace(/\s*\n\s*/g, '. ')).replace(/ [-–—>]+ |[.!?:…]+ +/g, '. ')
  .replace(/ ?& ?| (?:\+|nd?|plus|as well as|along with) | an (?=[^aeiouh])(?!npc|xp)|,? but (?=(?:also|remember|(?:do not|don't|dont) forget)\b)/g, ' and ').replace(/(^| )\(([a-z][^()]{2,})\)/g, '$1$2');
export const plainWords = (request: string): string => digits(sentences(request).replace(/\blvl(s?)\b/g, 'level$1').replace(/\bur\b/g, 'your').replace(/ '?em\b/g, ' them')).replace(LEAD, '')
  // Smileys and the last full stop. "Prayer potion(4)" keeps its end.
  .replace(/(?:[:;=]-?[()dp3]|<3|[^\p{L}\p{N})'])+$/u, '').replace(TAIL, '').replace(/[,.;]? (?:then |and |and then )?stop(?: there)?$/, '');

const ACTIONS = 'walk|go|run|head|travel|return|teleport|visit|leave|enter|climb|jump|swim|escape|deposit|withdraw|get|grab|fetch|take|loot|pick|pickpocket|steal|rob|find|buy|sell|make|earn|gather|collect|catch|chop|cut|smelt|craft|fletch|spin|tan|brew|mix|grind|clean|bury|burn|kill|slay|defeat|beat|attack|hunt|shoot|cast|alch|train|practice|reach|talk|speak|ask|tell|say|give|open|equip|unequip|wear|wield|put|remove|drop|eat|drink|heal|pray|begin|finish|complete|claim|do|repeat|check|look|show|report|read|list|inspect|prepare|prep|stop|clear|set|fill|push|pull|turn|try|choose|come|wait|follow|explore|help|dance|wave|log out|log off';
// These can be a part of a place too: "at the mine", "the Dig Site", "near the exit".
const VERBS = ACTIONS + '|bank|store|mine|fish|cook|smith|light|trade|fight|level|use|start|keep|search|exit|dig';
const AFTER = "(?:then|after that|afterwards|also|finally|lastly|later|followed by|but first|(?:when|once) (?:(?:you|u|we|it|that)(?:'re|'s| are| is)? )?(?:done|finished))";
const NEXT = new RegExp(`\\s*(?:[;.]\\s+(?:(?:and|${AFTER}),? )*|,?\\s*\\b(?:and )?${AFTER}\\b,?\\s+|,\\s*(?:and )?(?=(?:${VERBS})\\b)|\\s+(?:and|than)\\s+(?=(?:${VERBS})\\b))`);
// "Go kill 5 cows" and "and please go and bank": the walk is not a step of its own, and polite words are none.
const GO = new RegExp(`(^|[,;.] |\\b(?:and|then),? )(?:(?:${ASK}|go|come|i|you|u|we),? )+(?=(?:${VERBS})\\b)`, 'g');
const FIRST_WORD = '(?:^|[,;.] |\\b(?:and|then) )';
// "Fight and kill 5 cows" and "mine and collect 5 ore": one step, because both verbs count the same thing.
const ONE_STEP = new RegExp(`(?<=${FIRST_WORD})(?:find|hunt|fight|attack) and (?=(?:kill|slay|defeat)\\b)|(?<=${FIRST_WORD}(?:mine|chop|cut|catch|pick|fish)(?: down| up)?) and (?:collect|gather)\\b`, 'g');
// "Chop and bank logs" has two verbs for the logs. "Bank and collect logs" has not: the bank comes first. In "go to the bank and look around" the first word is a place.
const TWO_VERBS = new RegExp(`(?<=${FIRST_WORD})(?!(?:bank|deposit|store) )(${VERBS}) and (?!prep|(?:walk|go|run|head|travel|return|teleport|visit|climb|come)\\b)(${VERBS}) (?!to\\b)((?:(?!\\b(?:and|then)\\b)[^,;.])+)`, 'g');

// "Keep fishing" and "keep them in the bank" ask for work.
const KEEP = 'keep(?! (?:on )?[a-z]+ing\\b|[^,;.]* bank\\b)';
const LIMIT = new RegExp(`\\b(?:do not|don't|dont|never|without|avoid|only|except|unless|at most|no more than|max(?:imum)?|exactly|${KEEP}|no (?!one\\b)\\w+)\\b`);
const NO_LIMIT = /for (?:up to|at most|no more than) \d+ (?:coins?|gp)|(?:do not|don't|dont) forget/g;
/** "Do not", "without" and "only": the findings say what happened, not what the account left alone. */
export const hasLimit = (text: string): boolean => LIMIT.test(text.replace(NO_LIMIT, ''));

// "But keep the key" and "and do not die" are no steps. A clause with another action is one: "do not forget to bank them", "do not stop before we have 20".
const NAME_ONLY = `(?:(?!\\b(?:and|then|than|but|so|once|when|after|before|while|if|unless|as|not|no|to|without|instead|because|since|until|till|${ACTIONS})\\b)[a-z0-9' -])`;
const LIMITS = new RegExp("(?:(?:(?:^|, |,? (?:and|but) )(?:(?:do not|don't|dont|never) (?!forget|mind)(?:(?:go|walk|run|come|talk|speak) to|[a-z]+)|avoid|only (?:use|using|with)|" +
  `${KEEP})|,? with no)\\b${NAME_ONLY}*)+$`);

/** "chop oak logs, then bank them" gives two parts. "Chop and bank oak logs" also does. */
export function requestParts(text: string): string[] {
  const parts = text.replace(GO, '$1').replace(ONE_STEP, '').replace(TWO_VERBS, '$1 $3 and $2 $3').split(NEXT).map(p => p.replace(LIMITS, '').trim()).filter(Boolean);
  // "Bank and prepare, then get a task": the step that needed the preparation proves it.
  return parts.flatMap((p, i) => {
    const prep = /^(?:prep|prepare|get ready)\b(?: (?:to|for)(?: us| me)? (.+))?/.exec(p);
    return !prep ? [p] : prep[1] ? [prep[1]] : i === parts.length - 1 ? [p] : [];
  });
}

// "Train fishing for an hour", "in 5 minutes", "until we have the drop" and "with magic": the facts show the work, not when it had to end or how it was done.
const TIME = '(?:(?:about|around|at least|at most|under|less than|the next|another|half) )*(?:\\d+(?:\\.\\d+)? ?|(?:an?|a single|one|a few|several|the|the whole|the rest of the) )(?:more )?' +
  '(?:s|m|h|sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|levels?|go|runs?|trips?)\\b';
export const UNSEEN = new RegExp(`\\b(?:(?:until|till)\\b.+|(?<!(?:talk|speak)(?: again)? )(?:with|using) .+|by (?:\\d|noon|midnight|tonight|tomorrow).*|(?:at|around) (?:noon|night|midnight)|for (?:ever|good|ages|long|as long as)\\b.*|(?:for|in|within) ${TIME}.*)`);
const UNTIL_LEVEL = /^(?:(?:go|do|start|train|practi[cs]e|work|level|up|on|some|our|your|the) )+([a-z]+)( .+?)? (?:until|till)(?: (?:we|you|it)(?:'re| are| have| reach| hit| get| is)*)?(?: to)? (?:level )?(\d{1,2})$/;
const levelGoal = (part: string): string => {
  const m = UNTIL_LEVEL.exec(part);
  // "For 2 hours or until level 40" is no promise of level 40, and "for lobsters until 40" can mean 40 lobsters.
  if (/ or\b/.test(m?.[2] ?? '') || / for /.test(m?.[2] ?? '') && !/ level /.test(part)) return part;
  return m && skillName(m[1]!) ? 'get ' + m[1] + ' to ' + m[3] + (m[2] ?? '') : part;
};

// "For a while" and "for fun" name no item.
const NO_ITEM = "(?:(?:an?|the|some|more|our|my|your) )*(?:me|us|(?:[a-z']+ )?(?:while|bit|now|fun|xp|exp|experience|practice|training|task|quest|goal))\\b";
export const FOR_NAME = new RegExp(` for (?!${NO_ITEM}).+$`);
/** "Go fishing for lobsters" and "kill cows for cowhides" ask for the items too. */
export const FOR_ITEMS = new RegExp(`^(?:go|start|train|practi[cs]e|work on|do some|kill|slay|defeat|beat|fight|attack)\\b.*? for (?!${NO_ITEM})(.+)$`);

const COMBAT = 'attack|strength|defen[cs]e|ranged?|magic|melee|combat';
const ON_PLACE = "(?:(?:the|an?) )?(?:[a-z']+ )?(?:karamja|entrana|crandor|island|docks?|pier|platform|ground|range|fire|stove|anvil|altar|bridge|surface|field|farm)";
const GATHER_VERBS = 'gather|collect|catch|fish|chop|cut|mine|get|grab|fetch|take|loot|pick up|pick|find|buy|cook|smelt|smith|make|craft|fletch|spin';
const BANK_NAME = "(?:(?!(?:near|at|in|by|from|around|to|and)\\b)[a-z']+ ){0,4}bank";
export const BACKPACK = '(?:bag|backpack|inventory|inv|pack)';
export const FILLED = 'until the bag is full';
// "Mine until 28" can mean 28 pieces of ore. "Until level 28" and "until we hit 28" mean the level.
const WHERE_OR_WHEN = `(?= (?:(?:at|in|near|around|by)\\b|(?:until|till)\\b(?! (?:(?:we|you) (?:have|get) )?\\d+$))| for (?:${NO_ITEM}|${TIME})|$)`;
/** Other words for a step that a rule knows, in the order in which they are replaced. */
const SAME_STEP: [RegExp, string][] = [
  [TAIL, ''],
  [/ (them|those|these) all\b/, ' all of $1'],
  [/^((?!(?:talk|speak|do|finish|complete|start|begin)\b).+) again$/, '$1'],
  [/^visit /, 'go to '],
  [/^cook (?:all|both) (?:of )?(?:(?:the|your|our|my|their) )?(?!(?:of )?(?:them|it|those|these)\b)/, 'cook the '],
  [/^(?:i|we)(?: need| want|(?: would|'d) like) (?=(?:\d+|an?|some|more) )/, 'get '],
  [/^((?:make|earn|get)(?: us| me)? \d{3,})$/, '$1 coins'],
  [new RegExp(`(?:until|till) (?:(?:the |our |your |my )?${BACKPACK}(?:'s| is| gets)? )?full(?: ${BACKPACK})?$`), FILLED],
  [new RegExp(`^fill (?:up )?(?:the |our |your |my )?${BACKPACK} with (.+)$`), 'get $1 ' + FILLED],
  [new RegExp(`^(${GATHER_VERBS}) (?:an? |the |our |your )?full ${BACKPACK} of (.+)$`), '$1 $2 ' + FILLED],
  // A gain is no proof that something came out of the bank.
  [new RegExp(`^(?:take|get|grab|fetch)(?: out)? (.+?) (?:from|out of) (${BANK_NAME}(?: .+)?)$`), 'withdraw $1 from $2'],
  [new RegExp(`^(?:put|place|stash|dump|drop off) (.+?) (?:in|into) (${BANK_NAME}(?: .+)?)$`), 'bank $1 in $2'],
  [/^(?:chop|cut)(?: down)? (?=(?:.+ )?(?:logs?|trees?|wood|oaks?|willows?|maples?|yews?)\b)/, 'chop '],
  [/^(?:light|make|build|start) (?:an?|the|some) (?:camp)?fires?$/, 'light the fire'],
  [/^light (?=(?:(?:all|both) (?:of )?)?(?:them|it|those|these)$|.*\blogs?$)/, 'burn '],
  [new RegExp(`^(fish|mine|chop|train [a-z]+) (?=${TIME}$)`), '$1 for '],
  // "Train woodcutting on oaks" asks for oak logs.
  [new RegExp(`^((?:train|practi[cs]e|level|work on)(?: up| our| your| my| the)* (?!${COMBAT})[a-z]+) on (?!${ON_PLACE}$)`), '$1 for '],
  // "Fish at Draynor" and "mine for an hour" name the work and no item.
  [new RegExp('^fish' + WHERE_OR_WHEN), 'train fishing'],
  [new RegExp('^mine' + WHERE_OR_WHEN), 'train mining'],
  [new RegExp('^chop' + WHERE_OR_WHEN), 'train woodcutting'],
];

export const TRIP = /^(?:go|walk|run|head|travel|return|get|come|teleport|tele)(?: back)?(?: over)? to (.+)$/;
const LISTED = new RegExp(`^(${GATHER_VERBS}|kill|slay|defeat|bank|deposit|store|withdraw|bury|burn|reach)\\b`);
const NEXT_COUNT = /(?:, and|,| and) (?=(?:\d[\d,]*|an?|some|the|another) (?!(?:half|sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|levels?|[hms])\b)[a-z])/;
const TRAIN_ON = new RegExp(`^((?:train|practi[cs]e|work on|level)(?: up| our| your| my| the)* (?:${COMBAT})\\b.*?) on (.+?)( (?:until|till) .+)?$`);
/** "Mine 5 copper and 5 tin" and "kill cows and goblins" are two steps with one verb. "All but the axe and the pickaxe" is one. */
function listed(step: string): string[] {
  const on = TRAIN_ON.exec(step);
  if (on) return [on[1]! + (on[3] ?? ''), 'fight ' + on[2]!];
  const verb = LISTED.exec(step)?.[1];
  if (!verb || /\b(?:except|but|not|without)\b/.test(step)) return [step];
  const names = step.slice(verb.length + 1).split(/^(?:kill|slay|defeat)$/.test(verb) && !/\d| for /.test(step) ? /, | and / : NEXT_COUNT);
  // No monster has the name "bring me the hide".
  const action = /^(?!(?:all|both|half|some|any)\b)[a-z]+ (?:me|us|it|them|the|an?|my|your|our|some|all)\b/;
  return names.map((name, i) => (i && action.test(name) ? name : (verb + ' ' + name).trim()));
}

/** "Kill 5 cows, then kill 5 more" and "then kill another": more of the same. */
function moreOfThat(step: string, before: string[]): string {
  const [, verb, more] = /^([a-z]+) ((?:\d[\d,]*|some|a few) more|another)(?: one)?$/.exec(step) ?? [];
  const name = verb && before.findLast(s => s.startsWith(verb + ' '))?.replace(/^[a-z]+ (?:(?:\d[\d,]*|an?|the|some|another) )?(?:more )?/, '').replace(UNSEEN, '').trimEnd();
  return name ? verb + ' ' + more + ' ' + name : step;
}

/** The steps of a request, in the words that the rules know. */
export function requestSteps(text: string): string[] {
  const steps: string[] = [];
  for (const words of requestParts(text)) {
    const before = steps.at(-1) ?? '';
    // "Go to Varrock and chop 5 logs there" asks for logs in Varrock.
    const place = steps.map(step => TRIP.exec(step)?.[1]).findLast(Boolean);
    const part = place && !/^(?:go|walk|run|head|travel|stay|wait|stop)\b/.test(words) ? words.replace(/(?<=.) there(?= (?:until|till|for) |$)/, () => ' at ' + place) : words;
    // "Then 5 goblins" after "kill 5 cows" has the same verb. "10 oak logs pls" has none and means "get".
    const verb = /^(?:\d|(?:some|another|a few|several)\b)/.test(part) && (before ? LISTED.exec(before)?.[1] : 'get');
    // "Open it" after a walk to the bank means the bank.
    const whole = verb ? verb + ' ' + part : part === 'open it' && /\bbank$/.test(before) ? 'open the bank' : part;
    for (const step of listed(SAME_STEP.reduce((s, [words, known]) => s.replace(words, known), whole))) steps.push(levelGoal(moreOfThat(step, steps)));
  }
  return steps;
}

// ---------- one step ----------

// "Near Draynor" is no part of the item name. The count is the evidence for the items, and checkPlaces() in the check looks at the place.
// A limit ("without dying") is no part of it either: the receipt says that nobody checked the limits.
// A number, a comma, "and" or an action asks for more than a place, so the words stay and no rule knows them.
// "Near the cook" and "at Draynor bank" are places. In "at Draynor cook and bank" the cook is an action.
const ACTION = `\\b(?:and|then|than|but|so|next|once|when|after|before|while (?:you|u|we|it|the)|followed|again|twice|times|them|it|all|everything|rest|more|some|each|every|half|if|unless|as|like|not|no|to|instead|because|since|forever|nonstop|tonight|tomorrow|${ACTIONS})\\b` +
  "|(?<!\\b(?:the|an?|nearest|closest|our|your|my) )\\b(?:fish|cook(?!')|smith|light|trade|fight(?! arena)|level|use|start|keep(?! le)|search|exit|dig(?! site)|(?:bank|store|mine)(?! *$| chest| entrance))\\b";
export const PLAIN = `(?:(?!${ACTION})[a-z' -])+`;
const PLACE_WORDS = new RegExp(` (?:(?:near|at|in|from|by|around|outside|inside|without|about|close to|next to|(?:north|south|east|west)(?:[ -]?(?:east|west))? of) ${PLAIN}|on ${ON_PLACE})$`);
const TILE = / (?:near|at|by|around) \(?\d{4}, ?\d{4,5}\)?$/;
/** Twice, for "at Draynor next to the river". */
const withoutPlace = (item: string, cut = (_words: string) => ''): string => item.replace(TILE, cut).replace(PLACE_WORDS, cut).replace(PLACE_WORDS, cut);
const PURPOSE = new RegExp(` for ${PLAIN}$`);
const FOR_NOTHING = new RegExp(`^for ${NO_ITEM}`);
/** A step without its time, its place and its purpose ("for Doric's quest"). A rule must know each word that is left. */
export const bare = (step: string): string => withoutPlace(step.replace(UNSEEN, '').trimEnd()).replace(PURPOSE, '');
/** The words that bare() leaves out, for the check of the place: "near draynor", and also "in full rune" and "for bob". */
export function placesIn(step: string): string[] {
  const places: string[] = [];
  const cut = (words: string) => {
    places.push(...words.trim().split(/ (?=(?:near|at|in|from|by|around|outside|inside|about|on|for) )/));
    return '';
  };
  // "Fish for shrimps" names the items. "For xp" and "for the quest" ask for nothing more.
  withoutPlace(step.replace(UNSEEN, '').trimEnd().replace(/^([a-z]+) for /, '$1 '), cut).replace(PURPOSE, cut);
  return places.filter(words => !FOR_NOTHING.test(words));
}
const IN_BANK = / (?:in|into|to|at|inside) (?:(?:the|my|your|our|nearest|closest) )*bank$/;

/** The least number of items that counts as "one bag of": 28 slots without the tools. */
export const BAG = 20;
/** "20 oak logs", "a bag of oak logs", "a few oak logs" and "oak logs": the least number, and the name. */
export function amount(raw: string): { min: number; name: string; exact: boolean } {
  const bag = /^(?:(\d+)|an?|one|the|our|your)?\s*(?:full )?(?:bag|bagful|inventory|inventorie|inv|load)s? (?:full )?of (.+)$/.exec(raw);
  if (bag) return { min: BAG * Number(bag[1] ?? 1), name: amount(bag[2]!).name, exact: true };
  const n = /^(?:(?:all|the|my|your|our|these|those|next|another) )*([\d,]+) (?:more )?(.+)$/.exec(raw);
  // Nobody can say how many "a lot" is, so those words stay in the name, and no rule knows them.
  const name = (n?.[2] ?? raw.replace(/^(?:a few|several|another|an?|one|some|more|any)(?: more)? /, '')).replace(/^(?:of )?(?:(?:the|my|your|our|their|its|these|those) )?/, '');
  return n ? { min: Number(n[1]!.replaceAll(',', '')), name, exact: true } : { min: /^(?:a few|several) /.test(raw) ? 3 : 1, name, exact: false };
}

const GATHER = new RegExp(`^(${GATHER_VERBS})(?: for)?(?: us| me)? (.+)$`);
/** What a gathering step asks for: the verb, the least count and the names of the items. */
export function gatherStep(text: string): { verb: string; min: number; name: string; exact: boolean; items: string[] } | null {
  const m = GATHER.exec(text);
  if (!m) return null;
  // "For cheap" is no purpose, and the count does not show it.
  const { min, name, exact } = amount(m[1] === 'buy' ? withoutPlace(m[2]!) : bare(' ' + m[2]).trim());
  // "Chop trees" and "chop willow trees" ask for logs, and "mine iron rocks" asks for ore.
  const plain = name.replace(/^(?:trees?|wood)$/, 'logs').replace(/ (?:trees?|rocks?)$/, '');
  // "Cook 5 raw lobsters" gives lobsters, and "cook the beef" gives cooked meat.
  const meal = (item: string) => item.replace(/^raw /, '').replace(/^(?:beef|(?:rat|bear) meat)$/, 'cooked meat');
  return { verb: m[1]!, min, name, exact, items: (exact ? [plain] : plain.split(/, | and /)).map(item => (m[1] === 'cook' ? meal(item) : item)) };
}

/** A step that moves items into the bank or out of it: the direction, the count and the words for the items. */
export function bankMove(part: string): { out: boolean; count: number | null; what: string } | null {
  const m = /^(?:bank|deposit|store|(withdraw))(?: (?!1 (?:full )?(?:bag|inv|load))([\d,]*\d)(?= ))?(?: (.+))?$/.exec(part);
  if (!m) return null;
  const what = bare((' ' + (m[3] ?? '')).replace(IN_BANK, '')).trim().replace(/^(?:more )?(?:all )?(?:of )?(?:(?:the|my|your|our) )?/, '');
  return { out: !!m[1], count: m[2] ? Number(m[2].replaceAll(',', '')) : null, what };
}
