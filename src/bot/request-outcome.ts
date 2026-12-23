import type { InstructionResult } from '../agent/loop';
import type { CompactState } from '../events/compact';
import { singleAttempt } from '../shared/continuation';
import { skillName } from '../shared/goal';
import type { RunningInstruction } from './guild-context';

const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const quantity = (items: Iterable<[string, number]>, name: string): number => {
  let n = 0;
  for (const [key, count] of items) {
    const item = normalize(key);
    // The game uses “Coins” and “Oak logs” even for a single item.
    if (item === name || item + 's' === name || (/\b(?:coins|logs)$/.test(item) && item === name + 's')) n += count;
  }
  return n;
};

/** The name a player uses for a gathered item: "catch 5 shrimps" gives Raw shrimps, "mine 5 iron" gives Iron ore. */
const GATHER_AFFIX: Record<string, RegExp> = { catch: /^raw /, fish: /^raw /, mine: / ore$/, chop: / logs$/, cut: / logs$/, smelt: / bar$/ };
// "near Draynor" is not a part of the item name. The count is the evidence. The place stays the agent's report.
// Words after "and", "then" or a comma ask for more than the count, so they stay and the count proves nothing.
const withoutPlace = (item: string): string => /[,;.]|\b(?:and|then)\b/.test(item) ? item : item.replace(/ (?:near|at|in|from|by|around|outside|inside|close to|next to) .+$/, '');
const gathered = (items: Record<string, number>, verb: string, name: string): number => {
  const affix = GATHER_AFFIX[verb];
  const short = affix
    ? quantity(Object.entries(items).flatMap(([k, n]): [string, number][] =>
      affix.test(normalize(k)) ? [[normalize(k).replace(affix, ''), n]] : []), name)
    : 0;
  // The raw item wins. A cooked one with the same name is the same catch again.
  return short || quantity(Object.entries(items), name);
};

/** What the finished steps of one request gained and moved into the bank. A withdrawal is negative. */
export interface StepProgress {
  gained: Record<string, number>;
  banked: Record<string, number>;
  /** A restart lost the counts of an earlier step, so a low count proves nothing. */
  partial?: boolean;
}

/** Adds the gains and the bank change of the step that just ended to those of the earlier steps. */
export function addStepProgress(earlier: StepProgress | undefined, cur: Pick<RunningInstruction, 'gainedItems' | 'bank'>): StepProgress {
  const gained = { ...earlier?.gained };
  const banked = { ...earlier?.banked };
  for (const [name, n] of Object.entries(cur.gainedItems ?? {})) gained[name] = (gained[name] ?? 0) + n;
  const { first, last } = cur.bank ?? {};
  if (first && last && first !== last) {
    for (const name of new Set([...first.keys(), ...last.keys()])) {
      const change = (last.get(name) ?? 0) - (first.get(name) ?? 0);
      if (change) banked[name] = (banked[name] ?? 0) + change;
    }
  }
  return { gained, banked, ...(earlier?.partial ? { partial: true } : {}) };
}

type Correction = Pick<InstructionResult, 'finishStatus' | 'summary'>;
const unknown = (summary: string): Correction => ({ finishStatus: 'unverified', summary });
const missed = (summary: string): Correction => ({ finishStatus: 'unsuccessful', summary });

/** A successful tool call alone cannot certify a player request. Only downgrade a
 * proposed completion. Never turn an error, a stop or a request for input into success. */
export function checkCompletion(
  request: string, cur: RunningInstruction, before: CompactState | null, after: CompactState | null,
  questCount: () => number, result: InstructionResult, earlier?: StepProgress,
): Correction | null {
  if (result.verifiedWalk || result.verifiedSteps) return null;
  const text = normalize(request).replace(/^(?:(?:can|could|would) you )?(?:please )?/, '')
    .replace(/[.!?]+$/, '').replace(/,? (?:then|and) stop$/, '');
  if (singleAttempt(text)) {
    return cur.jobs === 1 && cur.jobActions === 1 ? null : unknown('I could not verify a single attempt.');
  }

  // Equipping an item leaves the total held unchanged. Check the worn slot by
  // name, and for removal require the item to have returned to the backpack.
  const gear = /^(equip|wear|put on|unequip|take off|remove) (?:the |my )?(.+)$/.exec(text);
  if (gear && after?.equipment) {
    const item = gear[2]!;
    const worn = quantity(Object.entries(after.equipment), item);
    if (['equip', 'wear', 'put on'].includes(gear[1]!)) {
      if (worn > 0) return null;
    } else if (before?.equipment && !worn && quantity(Object.entries(before.equipment), item) > 0 &&
        quantity(Object.entries(after.inventory), item) > quantity(Object.entries(before.inventory), item)) {
      return null;
    }
  }

  const level = /^(?:get|reach|train|raise|level)(?: us| me)?(?: to)? (?:level )?(\d{1,2}) ([a-z]+)$/.exec(text);
  const skill = /^(?:get|reach|train|raise|level) ([a-z]+) to (?:level )?(\d{1,2})$/.exec(text);
  const key = skillName(level?.[2] ?? skill?.[1] ?? '');
  if (key) {
    const target = Number(level?.[1] ?? skill?.[2]);
    const actual = after?.skills[key]?.level;
    if (actual === undefined) return unknown('I could not read the current skill level.');
    return actual >= target ? null : missed(key + ' is level ' + actual + '. The requested level was ' + target + '.');
  }

  const quests = /^(?:finish|complete|do) (\d+|a|one) quests?$/.exec(text);
  if (quests) {
    const count = questCount();
    const target = Number(quests[1]) || 1;
    return count >= target ? null : unknown('I could verify ' + count + ' of ' + target + ' requested quests.');
  }

  const bank = /^(bank|deposit|withdraw) (\d+) (.+)$/.exec(text);
  if (bank) {
    const withdraw = bank[1] === 'withdraw';
    const { banked } = addStepProgress(earlier, cur);
    const { first, last } = cur.bank ?? {};
    if ((!first || !last || first === last) && !Object.keys(banked).length) return unknown('I need bank counts from before and after the transfer.');
    const target = Number(bank[2]);
    const item = withoutPlace(bank[3]!);
    const delta = quantity(Object.entries(banked), item) * (withdraw ? -1 : 1);
    if (delta < target) {
      const text = 'The observed bank ' + (withdraw ? 'decrease' : 'increase') + ' was ' + Math.max(0, delta) + ' of ' + target + ' requested.';
      return earlier?.partial ? unknown(text) : missed(text);
    }
    if (withdraw && (!before || !after ||
        quantity(Object.entries(after.inventory), item) - quantity(Object.entries(before.inventory), item) < target)) {
      return unknown('I could not verify that the withdrawn items reached the inventory.');
    }
    return null;
  }

  const buy = /^buy (?:an? |one |1 )?(.+?) for (?:up to |at most |no more than )?(\d+) (?:coins?|gp)$/.exec(text);
  if (buy) {
    if (!before || !after) return unknown('I could not verify the item and coin balances.');
    const change = (name: string) => quantity(Object.entries(after.inventory), name) - quantity(Object.entries(before.inventory), name);
    const spent = -change('coins');
    if (spent > Number(buy[2])) return missed('The coin balance fell by ' + spent + ', above the requested limit.');
    return spent > 0 && change(buy[1]!) === 1 ? null : unknown('I could not verify the purchase and price.');
  }

  const gather = /^(gather|collect|catch|fish|chop|cut|mine|get|cook|smelt|smith|make|craft|fletch) (\d+) (.+)$/.exec(text);
  if (gather) {
    const n = gathered(addStepProgress(earlier, cur).gained, gather[1]!, withoutPlace(gather[3]!));
    // With a verb such as "get" or "make" the words can name something that is no item: "get 5 kills".
    if (n >= Number(gather[2])) return null;
    if (n > 0 || /^(?:gather|collect|catch|chop|mine)$/.test(gather[1]!)) return unknown('I only observed ' + n + ' of the requested ' + gather[2] + ' items gained.');
  }

  // Moving near an entrance or gaining XP does not establish which side we reached.
  if (/\b(?:get inside|way (?:in|inside)|enter|go inside|go through)\b/.test(text)) {
    return unknown('I could not independently verify entry.');
  }
  const namedQuest = /^(?:finish|complete|do) (?:the quest )?(.+?)(?: quest)?$/.exec(text);
  if (namedQuest && cur.questCompletions?.some(name => normalize(name).replaceAll('’', "'") === namedQuest[1]!.replaceAll('’', "'"))) return null;
  if (result.changedBy === 'set_goal' && /\b(?:goal|autopilot)\b/.test(text)) return null;
  if (result.changedBy?.endsWith('_timer') && /\b(?:timer|remind)\b/.test(text)) return null;
  if (result.changedBy?.endsWith('_script') && /\bscript\b/.test(text)) return null;
  if (/^(?:check|inspect|show|look|read|report|tell|list)\b/.test(text) && !/\b(?:and|then)\b/.test(text)) return null;
  // Retain the agent's account of open-ended work, but keep the distinction visible
  // everywhere the result is read. An unrelated world change cannot certify success.
  const report = /^(?:all )?(?:done|finished|success|completed?)[.!\s]*$/i.test(result.summary.trim()) ? '' : '\nThe agent reported “' + result.summary + '”';
  return unknown('I could not independently verify this request.' + report);
}
