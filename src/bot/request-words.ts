// Reads a request in the words of a player: its steps, and what each step asks for. Nothing here looks at the
// game. The outcome check (src/bot/request-outcome.ts) compares the answers with it.
import { skillName } from '../shared/goal';

export const normalize = (s: string) => s.trim().toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ');

// ---------- the request ----------

const LEAD = /^(?:(?:i (?:just |already )?(?:did|said|told you|asked|meant|want you to|need you to)|(?:ok(?:ay)?|so|now|hey|hi|oi|alright|well|please|pls|plz|just|lets|let's)\b|(?:no|nope|yes|yeah|lol|good|great|thanks|fine)(?=[,.!:])|(?:can|could|would|will) you|you (?:need|have) to|(?:go|come|try) and)[\s,.:!]*)+/;
export const plainWords = (request: string): string => normalize(request).replace(LEAD, '')
  .replace(/[.!?\s]+$/, '').replace(/,? (?:for (?:me|us)|please|pls|thanks|thank you|now)$/, '').replace(/[,.;]? (?:then |and |and then )?stop(?: there)?$/, '');

const VERBS = 'walk|go|run|head|travel|return|teleport|leave|exit|enter|climb|bank|deposit|store|withdraw|get|grab|fetch|take|pick|find|buy|sell|make|earn|gather|collect|catch|fish|chop|cut|mine|cook|smelt|smith|craft|fletch|spin|bury|burn|light|kill|slay|defeat|beat|fight|attack|train|practice|talk|speak|ask|tell|give|use|open|equip|wear|put|remove|drop|eat|drink|start|begin|finish|complete|do|check|look|show|report|read|list|inspect|prepare|prep|stop|clear|set|try|choose|come|wait|keep|follow|explore|search';
const NEXT = new RegExp(`\\s*(?:[;.]\\s+(?:and |then )*|,?\\s*\\b(?:and then|then|after that)\\b,?\\s+|,\\s*(?:and )?(?=(?:${VERBS})\\b)|\\s+and\\s+(?=(?:${VERBS})\\b))`);
// "Chop and bank logs" has two verbs. In "go to the bank and look around" the first word is a place.
const TWO_VERBS = new RegExp(`(?<=^|[,;.] |\\b(?:and|then) )(${VERBS}) and (?!prep)(${VERBS}) ((?:(?!\\b(?:and|then)\\b)[^,;.])+)`, 'g');

const LIMIT = /\b(?:do not|don't|dont|never|without|avoid|only|except|unless|at most|no more than|max(?:imum)?|exactly|keep|no (?!one\b)\w+)\b/;
const PRICE = /for (?:up to|at most|no more than) \d+ (?:coins?|gp)/;
/** "Do not", "without" and "only": the findings say what happened, not what the account left alone. */
export const hasLimit = (text: string): boolean => LIMIT.test(text.replace(PRICE, ''));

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
export const END = new RegExp('\\b(?:(?:until|till)\\b.+|by (?:\\d|noon|midnight|tonight|tomorrow).*|(?:for|in|within) (?:(?:about|around|at least|at most|under|less than|the next|another|half) )*' +
  '(?:\\d+(?:\\.\\d+)? ?|(?:an?|a single|one|two|three|four|five|six|ten|fifteen|twenty|thirty|sixty|a few|several) )(?:more )?' +
  '(?:s|m|h|sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|levels?|lvls?|go|runs?|trips?)\\b.*)');
const UNTIL_LEVEL = /^(?:go |start )?(?:train|practi[cs]e|work on|level)(?: up| some| on| our| your| the)* ([a-z]+)(?: .+?)? (?:until|till)(?: (?:we|you|it)(?:'re| are| have| reach| hit| get| is)*)?(?: to)? (?:level |lvl )?(\d{1,2})$/;
const levelGoal = (part: string): string => {
  const m = UNTIL_LEVEL.exec(part);
  return m && skillName(m[1]!) ? 'get ' + m[1] + ' to ' + m[2] : part;
};

const BANK_NAME = "(?:(?!(?:near|at|in|by|from|around|to|and)\\b)[a-z']+ ){0,4}bank";
/** Other words for a step that a rule knows. A gain is no proof that something came out of the bank. */
const SAME_STEP: [RegExp, string][] = [
  [new RegExp(`^(?:take|get|grab|fetch)(?: out)? (.+?) (?:from|out of) (${BANK_NAME})$`), 'withdraw $1 from $2'],
  [new RegExp(`^(?:put|place|stash|dump|drop off) (.+?) (?:in|into) (${BANK_NAME})$`), 'bank $1 in $2'],
];

/** The steps of a request, in the words that the rules know. */
export function requestSteps(text: string): string[] {
  return requestParts(text).map((p, i, all) => {
    // "Open it" after a walk to the bank means the bank.
    if (p === 'open it' && /\bbank$/.test(all[i - 1] ?? '')) return 'open the bank';
    return levelGoal(SAME_STEP.reduce((s, [words, step]) => s.replace(words, step), p));
  });
}

// ---------- one step ----------

// "near Draynor" is not a part of the item name. The count is the evidence for the items, and neverThere() looks at the place.
// Words after "and", "then" or a comma ask for more than the count, so they stay and the count proves nothing.
// A limit ("without dying") is no part of it either: the receipt says that nobody checked the limits.
const PLACE_WORDS = / (?:near|at|in|from|by|around|outside|inside|without|close to|next to|(?:north|south|east|west)(?:-?(?:east|west))? of) (?:(?!\b(?:and|then)\b)[^,;.])+$/;
export const withoutPlace = (item: string): string => item.replace(PLACE_WORDS, '');
const IN_BANK = / (?:in|into|to|at|inside) (?:(?:the|my|your|our|nearest|closest) )*bank$/;

/** The least number of items that counts as "one bag of": 28 slots without the tools. */
export const BAG = 20;
/** "20 oak logs", "a bag of oak logs", "some oak logs" and "oak logs": the least number, and the name. */
export function amount(raw: string): { min: number; name: string; exact: boolean } {
  const bag = /^(?:an?|one|1|the|our|your)?\s*(?:full )?(?:bag|bagful|inventory|inv|load)s? (?:full )?of (.+)$/.exec(raw);
  if (bag) return { min: BAG, name: bag[1]!, exact: true };
  const n = /^([\d,]+) (?:more )?(.+)$/.exec(raw);
  if (n) return { min: Number(n[1]!.replaceAll(',', '')), name: n[2]!, exact: true };
  return { min: 1, name: raw.replace(/^(?:an?|one|some|more|the|my|your|our|a few|any)(?: more)? /, ''), exact: false };
}

const GATHER = /^(gather|collect|catch|fish|chop|cut|mine|get|grab|fetch|take|pick up|pick|find|buy|cook|smelt|smith|make|craft|fletch|spin)(?: for)?(?: us| me)? (.+)$/;
/** What a gathering step asks for: the verb, the least count and the names of the items. */
export function gatherStep(text: string): { verb: string; min: number; name: string; exact: boolean; items: string[] } | null {
  const m = GATHER.exec(text);
  if (!m) return null;
  const { min, name, exact } = amount(withoutPlace(m[2]!));
  // "chop trees" and "chop willow trees" ask for logs.
  const plain = name.replace(/^trees?$/, 'logs').replace(/ trees?$/, '');
  return { verb: m[1]!, min, name, exact, items: exact ? [plain] : plain.split(/, | and /) };
}

// "Go fishing for lobsters" and "kill cows for cowhides" ask for the items too. "For a while" and "for fun" do not.
export const FOR_ITEMS = /^(?:go|start|train|practi[cs]e|work on|do some|kill|slay|fight|attack)\b.*? for (?!(?:(?:an?|the|some|more|our|my|your) )*(?:me|us|(?:[a-z]+ )?(?:while|bit|now|fun|xp|exp|experience|practice|training|task|quest|goal))\b)(.+)$/;

/** A step that moves items into the bank or out of it: the direction, the count and the words for the items. */
export function bankMove(part: string): { out: boolean; count: number | null; what: string } | null {
  const m = /^(?:bank|deposit|store|(withdraw))(?: (?!1 (?:full )?(?:bag|inv|load))([\d,]*\d)(?= ))?(?: (.+))?$/.exec(part);
  if (!m) return null;
  const what = withoutPlace((' ' + (m[3] ?? 'everything')).replace(IN_BANK, '')).trim().replace(/^(?:more )?(?:all )?(?:of )?(?:(?:the|my|your|our) )?/, '');
  return { out: !!m[1], count: m[2] ? Number(m[2].replaceAll(',', '')) : null, what };
}
