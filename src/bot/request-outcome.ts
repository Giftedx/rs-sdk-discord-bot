import type { InstructionResult } from '../agent/loop';
import type { CompactState } from '../events/compact';
import { singleAttempt } from '../shared/continuation';
import { SKILL_NAMES } from '../shared/goal';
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

type Correction = Pick<InstructionResult, 'finishStatus' | 'summary'>;
const unknown = (summary: string): Correction => ({ finishStatus: 'unverified', summary });
const missed = (summary: string): Correction => ({ finishStatus: 'unsuccessful', summary });

/** A successful tool call alone cannot certify a player request. Only downgrade a
 * proposed completion. Never turn an error, a stop or a request for input into success. */
export function checkCompletion(
  request: string, cur: RunningInstruction, before: CompactState | null, after: CompactState | null,
  questCount: () => number, result: InstructionResult,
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
  const key = SKILL_NAMES.find(k => k.toLowerCase() === (level?.[2] ?? skill?.[1]));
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
    const { first, last } = cur.bank ?? {};
    const withdraw = bank[1] === 'withdraw';
    if (!first || !last || first === last) return unknown('I need bank counts from before and after the transfer.');
    const target = Number(bank[2]);
    const item = bank[3]!;
    const delta = (quantity(last, item) - quantity(first, item)) * (withdraw ? -1 : 1);
    if (delta < target) {
      return missed('The observed bank ' + (withdraw ? 'decrease' : 'increase') + ' was ' + Math.max(0, delta) + ' of ' + target + ' requested.');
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

  const gather = /^(?:gather|collect|catch|chop|mine) (\d+) (.+)$/.exec(text);
  if (gather) {
    const n = quantity(Object.entries(cur.gainedItems ?? {}), gather[2]!);
    return n >= Number(gather[1]) ? null : unknown('I only observed ' + n + ' of the requested ' + gather[1] + ' items gained.');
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
