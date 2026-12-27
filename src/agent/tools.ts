// Tool schemas, execution dispatch, and job preflight/outcome helpers for the agent loop.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { preflightJobCode } from '../box/preflight';
import { DEFAULT_MAX_JOB_MIN, MAX_JOB_MIN } from '../shared/config';
import { FINISH_STATUSES, parseFinishStatus, type FinishStatus } from '../shared/continuation';
import { GOAL_METRICS, goalTarget, parseGoalInput } from '../shared/goal';
import { formatPlace } from '../shared/regions';
import { wrapXmlData } from '../shared/sanitize';
import type { QuestLogEntry } from '../shared/quest-log';
import { questByName, questKey, type WorldQuest } from '../shared/world-knowledge';
import { readKnowledgeSection, searchKnowledge } from './knowledge';
import { lookupApi } from './prompt';
import { readSeedSource } from './seed';
import { type ListedScript, type SaveScriptMeta, type ScriptListFilter, type ScriptOutcome } from './store';
import type { AgentDeps, AgentJobResult, ItemLedgerEntry, ToolResult } from './types';
import { sharedWorldData, type LookupKind, type WorldData } from './world-data';
import { lookupWorldFacts, matchQuestFacts, WORLD_FACT_KINDS, type WorldFactKind } from './world-facts';

/** Explicit allowlist of tools available during a `review` wake. */
export const REVIEW_TOOLS = new Set([
  'notes_read', 'notes_write', 'notes_search', 'diary_append', 'list_scripts', 'read_script',
  'archive_script', 'mark_reviewed', 'finish',
]);
/** Tools that only a `review` wake gets. */
export const REVIEW_ONLY_TOOLS = new Set(['mark_reviewed']);
export const FINAL_TURN_TOOLS = new Set(['notes_write', 'diary_append', 'finish']);
export const READ_ONLY_TOOLS = new Set([
  'game_state', 'look', 'notes_read', 'notes_search',
  'search_knowledge', 'read_knowledge', 'lookup_api',
  'lookup_game_data', 'find_source', 'inspect_npc',
  'list_scripts', 'read_script', 'list_timers',
  'item_ledger', 'quest_journal',
]);

const DEFAULT_JOB_S = 300;
const MAX_TEXT = 2000;
const MAX_GOAL_CHARS = 200;
const DEFAULT_SEED_DIR = resolve(import.meta.dir, '..', '..', 'seed');
const WATCHDOG_STOP_RE = /watchdog|no progress|no xp/i;
const RUNTIME_ERROR_RE = /(?:^|\n)(?:── Error ──|[A-Za-z]*Error:)/;
const SOFT_FAIL_RE = /"__jobOutcome"\s*:\s*"fail"|(?:^|\n)FAIL:/;

// A job can return an SDK ActionResult ("success") or a helper result ("ok") directly. Only inspect
// the top-level result, since logs and intermediate attempts can contain recovered failures.
function returnedFailure(output: string): string | null {
  const section = output.match(/(?:^|\n)── Result ──\r?\n([\s\S]*?)(?=\n── |$)/)?.[1];
  if (!section) return null;
  try {
    const r = JSON.parse(section);
    if (r?.success === false || r?.ok === false || r?.__jobOutcome === 'fail') return String(r.message || r.reason || 'Job returned failure').slice(0, 200);
  } catch { /* A plain text result. */ }
  return null;
}

function getWorldData(deps: Pick<AgentDeps, 'worldData'>): WorldData {
  return deps.worldData ?? sharedWorldData();
}

export const maxJobS = (min: number | undefined): number =>
  Math.min(Math.max(Math.round(min ?? DEFAULT_MAX_JOB_MIN), 1), MAX_JOB_MIN) * 60;

const timeoutDoc = (maxS: number) => ({ type: 'integer', description: `Seconds, 10 to ${maxS}. Default ${Math.min(DEFAULT_JOB_S, maxS)}.` });
const obj = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });

/** The base tools. maxS is the longest job in seconds. */
function baseTools(maxS = maxJobS(undefined)): Anthropic.Beta.BetaTool[] {
  return [
    {
      name: 'run_code',
      description: 'Run new TypeScript in the game as one job and wait for it to end. The code is the body of an async function with `bot` (BotActions), `sdk` (BotSDK), `protections`, and `helpers` in scope. Await every promise. `return` a value to see it under "Result". The output ends with a short state summary. Use for short tasks and to test code before you save it.',
      input_schema: obj({
        code: { type: 'string' },
        timeout_s: timeoutDoc(maxS),
        label: { type: 'string', description: 'Optional short progress label (e.g. "Chopping oak logs").' },
      }, ['code']),
    },
    {
      name: 'run_script',
      description: 'Run a saved script as one job and wait for it to end. Pass optional JSON `args` (exposed to the script as frozen `args`) instead of editing seed scripts. A run with exit code 0 and no Error/FAIL in the output marks the script known good; a failed run clears the mark. A run that hits timeout_s after it gained XP or changed items is a "timeout", not a failure: it keeps the mark.',
      input_schema: obj({
        name: { type: 'string' },
        timeout_s: timeoutDoc(maxS),
        args: { type: 'object', description: 'Optional JSON object exposed inside the script as frozen `args`.' },
      }, ['name']),
    },
    {
      name: 'save_script',
      description: 'Save code that works, for reuse in later instructions. Same format as run_code. Saving over a name keeps the old code as an earlier version. Check the catalog first: a new name that looks like an existing script gets a note.',
      input_schema: obj({
        name: { type: 'string', description: 'lower case, digits, - and _' },
        description: { type: 'string' },
        code: { type: 'string' },
        category: { type: 'string', description: 'Optional category (e.g. "woodcutting", "combat", "travel").' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional short tags for filtering.' },
        args_doc: { type: 'string', description: 'Optional description of accepted `args` fields.' },
        change_note: { type: 'string', description: 'Optional one-line note for the changelog: what changed and why.' },
        replaces: { type: 'array', items: { type: 'string' }, description: 'Optional names of saved scripts that this script supersedes. They move to the archive (recoverable) and their run counts carry over as lineage.' },
      }, ['name', 'description', 'code']),
    },
    {
      name: 'edit_script',
      description: 'Patch an existing saved script using an exact unique search-and-replace (`old_text` -> `new_text`). The old code stays as an earlier version.',
      input_schema: obj({
        name: { type: 'string' },
        old_text: { type: 'string', description: 'Exact existing snippet (must match once).' },
        new_text: { type: 'string', description: 'Replacement text.' },
        category: { type: 'string', description: 'Optional updated category.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional updated tags.' },
        args_doc: { type: 'string', description: 'Optional updated args documentation.' },
        change_note: { type: 'string', description: 'Optional one-line note for the changelog: what changed and why.' },
      }, ['name', 'old_text', 'new_text']),
    },
    {
      name: 'restore_script',
      description: 'Restore a saved script as a new version: from its known-good version (`last_good`), from an earlier version (`version` with `version` number; list_scripts shows the version), the shipped seed script (`seed`), or from the archive (`archive`).',
      input_schema: obj({
        name: { type: 'string' },
        source: { type: 'string', enum: ['last_good', 'version', 'seed', 'archive'] },
        version: { type: 'integer', description: 'The version number, for source "version".' },
      }, ['name', 'source']),
    },
    {
      name: 'archive_script',
      description: 'Move a saved script to the archive: it leaves the catalog but stays recoverable with restore_script source "archive". Use it for scripts that a newer script superseded, or that went unused for 7+ days with a low success rate.',
      input_schema: obj({
        name: { type: 'string' },
        reason: { type: 'string', description: 'Short reason, for example "superseded by shark-combo-catherby".' },
      }, ['name', 'reason']),
    },
    {
      name: 'mark_reviewed',
      description: 'Record that you reviewed these saved scripts and kept them. A later review skips a script whose code did not change since.',
      input_schema: obj({ names: { type: 'array', items: { type: 'string' } } }, ['names']),
    },
    {
      name: 'list_scripts',
      description: 'List the saved scripts with version, run counts and status. "[known good <time>]" marks a script whose last run went well; "[timeout]" a productive run that hit its time limit.',
      input_schema: obj({
        query: { type: 'string', description: 'Optional substring filter over name, description, tags, or args.' },
        category: { type: 'string', description: 'Optional exact category filter.' },
        tag: { type: 'string', description: 'Optional exact tag filter.' },
      }, []),
    },
    { name: 'read_script', description: 'Read one saved script.', input_schema: obj({ name: { type: 'string' } }, ['name']) },
    { name: 'delete_script', description: 'Remove one saved script. A copy stays in the archive: restore_script source "archive" brings it back.', input_schema: obj({ name: { type: 'string' } }, ['name']) },
    { name: 'search_knowledge', description: 'Search the game knowledge pack: rs-sdk learnings (banking, combat, fishing, mining, walking and more) and the wiki (items, NPCs, shops, quests, skills; an item page lists who sells and drops it). Search by name, such as "bronze axe" or "chicken".', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    { name: 'read_knowledge', description: 'Read a full wiki or knowledge page (or one heading section) by its source path (from search_knowledge, e.g. "wiki/skills/crafting.md").', input_schema: obj({ source: { type: 'string' }, section: { type: 'string', description: 'Optional heading text to read a specific section.' } }, ['source']) },
    { name: 'lookup_api', description: 'Look up rs-sdk method details, runtime rails (helpers, protections, Spells, PRAYER_NAMES, FindOptions), and Result/State TypeScript types from the full SDK API reference.', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    {
      name: 'lookup_game_data',
      description: 'Look up exact rev-289 server facts (items, NPCs, world objects, shops, spells) derived directly from server configs. World kinds, each answer citing its source: site = the 5 nearest places by path from the player with stand tiles (query "bank", "fishing shark", "willow trees", "iron rocks", "furnace", or an NPC such as "imp"); quest = rewards and proven steps ("Imp Catcher"); skill = level and XP per action ("shark", "burnt meat"); travel = boats, carts, tolls and gates ("Karamja", "Al Kharid"); script = rev-289 server .rs2 script logic for an NPC, quest, or exact game dialogue/message (e.g. "Hops", "not sufficiently moved to talk").',
      input_schema: obj({
        query: { type: 'string' },
        kind: { type: 'string', enum: ['all', 'item', 'npc', 'loc', 'shop', 'spell', 'site', 'quest', 'skill', 'travel', 'script'], description: 'Optional filter: all, item, npc, loc, shop, spell, site, quest, skill, travel, or script.' },
      }, ['query']),
    },
    {
      name: 'find_source',
      description: 'Find where to get a rev-289 item: shops selling it, ground spawns, NPC drops with their odds, and shared drop tables (herbs, gems, rare drop table, clue scrolls), sorted nearest-first when position is known. It does not list gathering spots (rocks, trees, fishing, picking): use lookup_game_data with kind "site" for them.',
      input_schema: obj({ item: { type: 'string' } }, ['item']),
    },
    {
      name: 'inspect_npc',
      description: 'Inspect a rev-289 NPC before combat, Slayer, or farming: combat level, HP, estimated max hit, aggressiveness vs current combat level, spawns, and full drop intelligence (always drops, odds, shared herb/gem/rare/clue tables, quantities, GP/alch values, food/stackable tags).',
      input_schema: obj({ npc: { type: 'string' } }, ['npc']),
    },
    { name: 'notes_read', description: 'Read your notes: the fact notes (notes.md) and the task notes (task.md). They stay between instructions and restarts.', input_schema: obj({}, []) },
    {
      name: 'notes_write',
      description: 'Replace one part of your notes with new text. section "facts" (default, notes.md, max 20000 characters): lasting facts such as places, what worked, what failed, gotchas and finished goals; a large cut needs confirm_shrink. section "task" (task.md, max 4000 characters): the steps of the current task; replace it freely, and write empty text to clear it when the task is done.',
      input_schema: obj({
        text: { type: 'string' },
        section: { type: 'string', enum: ['facts', 'task'], description: 'Optional: "facts" (default) or "task".' },
        confirm_shrink: { type: 'boolean', description: 'Facts only. Set true only when you intentionally cut the fact notes below half of their largest size, or clear them.' },
      }, ['text']),
    },
    { name: 'notes_search', description: 'Search your fact notes, your task notes and your diary for words. Each hit shows the file and line.', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    { name: 'diary_append', description: 'Add one short dated line to your diary: what you did in this instruction and how it went. Write one entry per instruction, before finish.', input_schema: obj({ text: { type: 'string', description: 'max 300 characters' } }, ['text']) },
    { name: 'game_state', description: 'Read the current game state: position, HP, skills, inventory, nearby things, recent messages.', input_schema: obj({}, []) },
    { name: 'look', description: 'See the newest picture of the game view.', input_schema: obj({}, []) },
    {
      name: 'finish',
      description: 'End the instruction. Give a short summary for the Discord channel: what you did and the result. Set status "more" ONLY when this specific request still has work left, needs no player input, and you made concrete in-game progress in this step (never after read-only lookups or when the user request is already satisfied). Set status "blocked" when a player must decide or give something: the summary says what.',
      input_schema: obj({
        summary: { type: 'string' },
        status: { type: 'string', enum: [...FINISH_STATUSES], description: 'done means the requested effect was checked. unsuccessful means the attempt ended without the requested effect. unverified means the result is unknown. more requires concrete progress and work left. blocked means a player must decide.' },
      }, ['summary', 'status']),
    },
  ];
}

const OPTIONAL_TOOLS: Record<'set_timer' | 'list_timers' | 'cancel_timer' | 'post' | 'set_goal' | 'escalate', Anthropic.Beta.BetaTool> = {
  set_timer: {
    name: 'set_timer',
    description: 'Wake yourself later, after this instruction ends. The note becomes the instruction of that wake, so write what to check or do. Use it to check on a long plan.',
    input_schema: obj({ minutes: { type: 'integer', description: '1 to 1440' }, note: { type: 'string' } }, ['minutes', 'note']),
  },
  list_timers: {
    name: 'list_timers',
    description: 'List your pending scheduled timers with their IDs, target UTC timestamps, and notes.',
    input_schema: obj({}, []),
  },
  cancel_timer: {
    name: 'cancel_timer',
    description: 'Cancel a pending scheduled timer by its ID (from list_timers).',
    input_schema: obj({ id: { type: ['integer', 'string'], description: 'Timer ID to cancel.' } }, ['id']),
  },
  post: {
    name: 'post',
    description: 'Write one short line to the adventure log channel: a level-up, a find, a death, a finished goal.',
    input_schema: obj({ text: { type: 'string' } }, ['text']),
  },
  set_goal: {
    name: 'set_goal',
    description: 'Set the goal on the status card. Text alone sets a plain goal. For a goal that takes more than one run (a level, an XP total, an item count, coins, a number of quests), also give metric, key and target: the bot then measures the progress and shows it. Add autopilot to repeat a saved script that already ran well until the target, with no model call per run. Empty text clears the goal and stops the autopilot.',
    input_schema: obj({
      text: { type: 'string', description: 'Short goal text, for example "500 cooked sharks". Empty text clears the goal.' },
      metric: { type: 'string', enum: [...GOAL_METRICS], description: 'skill_level, skill_xp, item_count (inventory plus the last seen bank), coins (inventory plus bank) or quests (quests finished after set_goal, from the "Quest complete!" message).' },
      key: { type: 'string', description: 'The skill name (for example "Fishing") or the exact item name (for example "Shark"). Not needed for coins or quests.' },
      target: { type: 'integer', description: 'The level, XP, count, coins or number of quests to reach.' },
      autopilot: {
        type: 'object',
        description: 'Repeat a saved script as one job per run until the target, a 12 hour limit, 2 failed runs in a row, or a stop. A failure wakes you with the job output.',
        properties: {
          script: { type: 'string', description: 'The saved script to repeat.' },
          args: { type: 'object', description: 'Optional JSON args for each run.' },
          timeout_s: { type: 'integer', description: 'Seconds per run. Default 900, cut to the job limit.' },
          max_hours: { type: 'number', description: 'Hours until the autopilot stops. Default 12, at most 24.' },
        },
        required: ['script'],
        additionalProperties: false,
      },
    }, ['text']),
  },
  escalate: {
    name: 'escalate',
    description: 'Switch the rest of this instruction to a stronger, more expensive model. Use it only when you are stuck on a hard problem. Works once per instruction.',
    input_schema: obj({ reason: { type: 'string' } }, ['reason']),
  },
};

/** The tools of one run: the base tools plus each optional tool that deps support. */
export function toolsFor(
  deps: Pick<AgentDeps, 'setTimer' | 'listTimers' | 'cancelTimer' | 'post' | 'setGoal' | 'escalationModel' | 'maxJobMin' | 'itemLedger' | 'recordQuest' | 'quests'>,
): Anthropic.Beta.BetaTool[] {
  const out = baseTools(maxJobS(deps.maxJobMin));
  if (deps.setTimer) out.push(OPTIONAL_TOOLS.set_timer);
  if (deps.listTimers) out.push(OPTIONAL_TOOLS.list_timers);
  if (deps.cancelTimer) out.push(OPTIONAL_TOOLS.cancel_timer);
  if (deps.post) out.push(OPTIONAL_TOOLS.post);
  if (deps.setGoal) out.push(OPTIONAL_TOOLS.set_goal);
  if (deps.escalationModel) out.push(OPTIONAL_TOOLS.escalate);
  out.push(...memoryToolsFor(deps));
  return out;
}

// ---------- Item ledger and finished quests ----------

type MemoryTool = 'item_ledger' | 'record_quest' | 'quest_journal';

const MEMORY_TOOLS: Record<MemoryTool, Anthropic.Beta.BetaTool> = {
  quest_journal: {
    name: 'quest_journal',
    description: 'Read the quest journal of the game: the true stage of a quest on this account. With a name: which steps are done and what is open now. Without a name: every quest in progress, finished and not started. It opens the page in the game for about one second. That can stop fishing, mining or a fight, so do not call it while the account must keep going.',
    input_schema: obj({ name: { type: 'string', description: 'The quest name, for example "Biohazard". Leave it out for the whole list.' } }, []),
  },
  item_ledger: {
    name: 'item_ledger',
    description: 'Where and how this account got an item before: the item gains that the bot saw in the game (kept 90 days after the last gain), with the top places (the centre tile of each 8x8 area), counts, how (the saved script that ran, an instruction, or by hand) and the last time. Check it before you say that an item can not be obtained.',
    input_schema: obj({ item: { type: 'string', description: 'The item name or a part of it, for example "shark".' } }, ['item']),
  },
  record_quest: {
    name: 'record_quest',
    description: 'Name one quest after an alert asks for it. The bot records a finished quest itself when it can read the quest list of the game. This updates the finished-quests list only. Only server events advance a quests goal.',
    input_schema: obj({
      name: { type: 'string', description: 'The quest name, for example "The Restless Ghost".' },
      prior_dialogue: { type: 'string', description: 'Only for an older completion. Quote the full recent NPC dialogue (omit speaker name) confirming the quest was already finished before this wake.' },
    }, ['name']),
  },
};

function memoryToolsFor(deps: Pick<AgentDeps, 'itemLedger' | 'recordQuest' | 'quests'>): Anthropic.Beta.BetaTool[] {
  return [
    ...(deps.itemLedger ? [MEMORY_TOOLS.item_ledger] : []),
    ...(deps.quests ? [MEMORY_TOOLS.quest_journal] : []),
    ...(deps.recordQuest ? [MEMORY_TOOLS.record_quest] : []),
  ];
}

const LEDGER_ITEMS_SHOWN = 3;
const LEDGER_ROWS_PER_ITEM = 5;
const MAX_QUEST_NAME = 100;

const ledgerSource = (source: string): string =>
  source === 'instruction' ? 'during an instruction (no saved script)'
    : source === 'manual' ? 'by hand (no instruction)'
      : `by script ${source}`;

/** The item_ledger answer: per item (the most relevant first), its top places with centre tile, count, source and last time. */
export function formatItemLedger(query: string, rows: readonly ItemLedgerEntry[]): string {
  if (rows.length === 0) {
    return `No gain of "${query}" in the item ledger (it keeps gains for 90 days after the last one). That does not mean the item can not be obtained: check find_source, lookup_game_data and your notes.`;
  }
  const byItem = new Map<string, ItemLedgerEntry[]>();
  for (const r of rows) byItem.set(r.item, [...(byItem.get(r.item) ?? []), r]);
  const parts: string[] = [];
  for (const [item, list] of [...byItem].slice(0, LEDGER_ITEMS_SHOWN)) {
    const sum = list.reduce((n, r) => n + r.total, 0);
    const lines = list.slice(0, LEDGER_ROWS_PER_ITEM).map(r => {
      const place = formatPlace(r.regionX * 8 + 4, r.regionZ * 8 + 4, r.plane);
      return `- ${r.total} at ${place}, ${ledgerSource(r.source)}, ${r.runs} gain${r.runs === 1 ? '' : 's'}, last ${stamp(r.lastAt)} UTC`;
    });
    parts.push(`${item}: ${sum} in all\n${lines.join('\n')}`);
  }
  return `Item ledger (gains that the bot saw, most relevant first):\n${parts.join('\n')}`;
}

/** The quest name of knowledge/world/quests.json that `raw` names (a missing "The" is fine), or null. */
export function knownQuestName(raw: string, quests?: readonly Pick<WorldQuest, 'name' | 'alias'>[]): string | null {
  return (quests ? questByName(raw, quests) : questByName(raw))?.name ?? null;
}

/** The quest list of the game in one text: the open quests first. */
function formatQuestList(list: readonly QuestLogEntry[]): string {
  const names = (state: QuestLogEntry['state']) => list.filter(q => q.state === state).map(q => q.name);
  const line = (label: string, all: string[]) => `${label} (${all.length}): ${all.join(', ') || 'none'}.`;
  return [line('In progress', names('started')), line('Finished', names('done')), line('Not started', names('new'))].join('\n');
}

async function readJournal(input: Record<string, unknown>, quests: NonNullable<AgentDeps['quests']>, onProgress: AgentDeps['onProgress']): Promise<string> {
  const list = await quests.list();
  if (!list) throw new Error('The quest list is not readable now. The account must be in the game and past the tutorial.');
  const raw = str(input.name).trim();
  if (!raw) return wrapXmlData('untrusted_game_state', formatQuestList(list));
  const given = cleanText(raw.replace(/\s+/g, ' '), 'The quest name', MAX_QUEST_NAME);
  const want = questKey(knownQuestName(given) ?? given);
  const entry = list.find(q => questKey(knownQuestName(q.name) ?? q.name) === want);
  if (!entry) throw new Error(`The game has no quest "${given}". Call quest_journal without a name for all names.`);
  onProgress(`Reading the journal page of ${entry.name}.`);
  const page = await quests.journal(entry.name);
  const state = { new: 'not started', started: 'in progress', done: 'finished' }[entry.state];
  if (!page) return `${entry.name}: ${state}. The page did not open. If a talk is open, finish it with helpers.talkThrough, because closing it cancels the quest step. Close any other window. Then call this again.`;
  const steps = (done: boolean) => page.journal.lines.filter(l => l.done === done).map(l => `- ${l.text}`).join('\n') || '- none';
  return wrapXmlData('untrusted_game_state', `${entry.name}: ${state}.${page.live ? '' : ` The page did not open now. This is the page of ${stamp(page.at)} UTC, so it can be old.`}
Done steps:
${steps(true)}
Open now:
${steps(false)}`);
}

async function executeMemoryTool(name: MemoryTool, input: Record<string, unknown>, deps: AgentDeps): Promise<string> {
  if (name === 'item_ledger') {
    if (!deps.itemLedger) throw new Error('item_ledger is not available.');
    const item = cleanText(str(input.item).replace(/\s+/g, ' '), 'The item', 100);
    deps.onProgress(`Checking the item ledger for "${item.slice(0, 60)}".`);
    return wrapXmlData('untrusted_game_state', formatItemLedger(item, await deps.itemLedger(item)));
  }
  if (name === 'quest_journal') {
    if (!deps.quests) throw new Error('quest_journal is not available.');
    return readJournal(input, deps.quests, deps.onProgress);
  }
  if (!deps.recordQuest) throw new Error('record_quest is not available.');
  const given = cleanText(str(input.name).replace(/\s+/g, ' '), 'The quest name', MAX_QUEST_NAME);
  const known = knownQuestName(given);
  const quest = known ?? given;
  const prior = input.prior_dialogue === undefined ? undefined : cleanText(input.prior_dialogue, 'The prior dialogue', 600);
  const r = await deps.recordQuest(quest, prior);
  if (!r.added) return `"${quest}" was already recorded as finished on ${stamp(r.at)} UTC.`;
  deps.onProgress(`Recorded the quest ${quest}.`);
  return `Recorded "${quest}" as a finished quest.${known ? '' : ' The name is not in the quest list of the knowledge pack: check the spelling with lookup_game_data kind "quest".'}`;
}

const clampTimeout = (s: unknown, maxS: number) => {
  const n = typeof s === 'number' && Number.isFinite(s) ? s : Math.min(DEFAULT_JOB_S, maxS);
  return Math.min(Math.max(Math.round(n), 10), maxS) * 1000;
};

/**
 * A job of a saved script went well: exit code 0, not timed out/aborted/stopped,
 * no structured error or Exception/Error traceback, and no FAIL / __jobOutcome:"fail" soft failure.
 */
export function jobWentWell(r: AgentJobResult): boolean {
  return (
    r.exitCode === 0
    && !r.timedOut
    && !r.aborted
    && !r.stopReason
    && !RUNTIME_ERROR_RE.test(r.output)
    && !SOFT_FAIL_RE.test(r.output)
    && returnedFailure(r.output) === null
  );
}

/**
 * True on runtime failures, structured soft failures, timedOut, and watchdog aborts;
 * false only on user stop or non-watchdog safety aborts (such as low HP).
 */
export function jobFailed(r: AgentJobResult): boolean {
  if (r.stopReason) return WATCHDOG_STOP_RE.test(r.stopReason);
  if (r.aborted) return r.timedOut === true;
  return !jobWentWell(r);
}

/** True when the orchestrator measured XP gained or a changed inventory during the job. */
export function jobMadeProgress(r: AgentJobResult): boolean {
  return !!r.progress && (r.progress.xpGained > 0 || r.progress.itemsChanged);
}

/**
 * The outcome of a job for the script record: `ok` (went well), `timeout` (hit timeout_s after it
 * made progress, with no soft failure), `fail`, or `stopped` (a user stop or a non-watchdog safety
 * stop, which says nothing about the script).
 */
export function classifyJob(r: AgentJobResult): ScriptOutcome | 'stopped' {
  if (jobWentWell(r)) return 'ok';
  if (r.timedOut && !r.stopReason && jobMadeProgress(r) && !SOFT_FAIL_RE.test(r.output) && returnedFailure(r.output) === null) return 'timeout';
  return jobFailed(r) ? 'fail' : 'stopped';
}

const ERROR_LINE_RE = /^FAIL:|^── Error ──$|\b[A-Za-z]*Error\b:|"__jobOutcome"\s*:\s*"fail"|\b(?:exception|failed|cannot|could not|unable to)\b/i;

/** A short reason for a failed run: the stop reason, or the last error-looking output line. Never an info line. */
export function summarizeJobFailure(r: AgentJobResult): string {
  if (r.stopReason) return `stopped: ${r.stopReason}`;
  const failure = returnedFailure(r.output);
  if (failure) return failure;
  if (r.timedOut) return 'timed out with no progress';
  const body = r.output.replace(/\n── State ──[\s\S]*$/, '');
  const lines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!ERROR_LINE_RE.test(lines[i]!)) continue;
    // "── Error ──" is a header: the message is on the next line.
    const hit = lines[i] === '── Error ──' ? lines[i + 1] ?? lines[i]! : lines[i]!;
    return hit.slice(0, 200);
  }
  return `exit code ${r.exitCode}, no error line in the output`;
}

/** A warning when `args.minutes` (or `mins`) leaves under 60 s of timeout_s for the final steps. */
export function minutesArgWarning(args: unknown, timeoutS: number): string | null {
  if (!args || typeof args !== 'object') return null;
  const a = args as Record<string, unknown>;
  const key = typeof a.minutes === 'number' ? 'minutes' : typeof a.mins === 'number' ? 'mins' : null;
  if (!key) return null;
  const value = a[key] as number;
  if (!Number.isFinite(value) || value * 60 < timeoutS - 60) return null;
  return `args.${key}=${value} leaves less than 60 s of timeout_s=${timeoutS} for the final bank step, so the job can be killed before it ends cleanly. `
    + `Pass a smaller ${key} (at most ${Math.max(1, Math.floor((timeoutS - 90) / 60))}) or make the script loop with \`while (!helpers.shouldWrapUp(90_000))\`.`;
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const str = (v: unknown) => (typeof v === 'string' ? v : '');

const cleanText = (v: unknown, what: string, maxLen = MAX_TEXT) => {
  const t = str(v).trim();
  if (!t) throw new Error(`${what} is empty.`);
  return t.slice(0, maxLen).toWellFormed();
};

function parseMetaInput(input: Record<string, unknown>): SaveScriptMeta | undefined {
  const meta: SaveScriptMeta = {};
  let has = false;
  if (typeof input.category === 'string') { meta.category = input.category; has = true; }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.some(t => typeof t !== 'string')) {
      throw new Error('tags must be an array of strings.');
    }
    meta.tags = input.tags as string[];
    has = true;
  }
  if (typeof input.args_doc === 'string') { meta.argsDoc = input.args_doc; has = true; }
  return has ? meta : undefined;
}

function parseChangeNote(input: Record<string, unknown>): string | undefined {
  if (input.change_note === undefined) return undefined;
  if (typeof input.change_note !== 'string') throw new Error('change_note must be a string.');
  return input.change_note;
}

function collectWarnings(code: string, pfWarnings: readonly string[] | undefined, wd: WorldData): string[] {
  const nameWarnings = wd.checkRev289Names(code);
  return [...new Set([...(pfWarnings ?? []), ...nameWarnings])];
}

function progressText(r: AgentJobResult): string {
  const p = r.progress;
  if (!p) return '';
  return [p.xpGained > 0 ? `+${p.xpGained} XP` : '', p.itemsChanged ? 'items changed' : ''].filter(Boolean).join(', ');
}

function formatJob(r: AgentJobResult, warnings: readonly string[] = [], heading = 'Preflight warnings'): string {
  const timeoutHead = jobMadeProgress(r)
    ? `Job reached its timeout_s time limit and was stopped after it made progress (${progressText(r)}): this counts as a timeout, not a failure. Loop with \`while (!helpers.shouldWrapUp(90_000))\` so the job banks and ends before timeout_s.`
    : 'Job reached its timeout_s time limit and was stopped (the game connection is still active; use helpers.timeLeftMs() / helpers.shouldWrapUp() to wrap up before timeout_s).';
  const head = r.stopReason
    ? `Job stopped by the orchestrator: ${r.stopReason}.`
    : r.aborted ? 'Job stopped by the user.'
      : r.timedOut ? timeoutHead
        : `Job ended with exit code ${r.exitCode} after ${Math.round(r.durationMs / 1000)} s.`;
  const warnBlock = warnings.length > 0 ? `\n${heading}:\n- ${warnings.join('\n- ')}` : '';
  return `${head}\n${wrapXmlData('untrusted_job_output', r.output)}${warnBlock}`;
}

const ageText = (ms: number): string => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
};

const seedHashCache = new Map<string, string | null>();
function seedSourceHash(seedDir: string, name: string): string | null {
  const key = `${seedDir}\0${name}`;
  if (seedHashCache.has(key)) return seedHashCache.get(key) ?? null;
  const seed = readSeedSource(seedDir, name);
  const hash = seed === null ? null : createHash('sha256').update(seed).digest('hex');
  seedHashCache.set(key, hash);
  return hash;
}

/** "seed" when the script equals the shipped seed of its name, "seed (modified)" when it differs, else null. */
function seedLabel(name: string, source: () => string, seedDir: string): string | null {
  const seedHash = seedSourceHash(seedDir, name);
  if (seedHash === null) return null;
  try {
    const curHash = createHash('sha256').update(source().replace(/\r\n/g, '\n')).digest('hex');
    return curHash === seedHash ? 'seed' : 'seed (modified)';
  } catch {
    return null;
  }
}

/** One list_scripts line. */
function formatListedScript(s: ListedScript, nowMs: number, seed: string | null): string {
  const status = s.lastOutcome === 'timeout' ? ' [timeout: hit its time limit after progress]'
    : s.knownGoodAt !== undefined ? ` [known good ${stamp(s.knownGoodAt)} UTC]` : '';
  const tags = s.tags?.length ? ` #${s.tags.join(' #')}` : '';
  const origin = seed ?? (s.origin === 'seed' ? 'seed' : s.origin ?? '');
  const catPart = [origin, s.category ?? ''].filter(Boolean).join(', ');
  const metaTag = catPart || tags ? ` [${catPart}${tags}]`.replace(/\[\s+/, '[') : '';
  const argsTag = s.argsDoc && s.argsDoc !== 'none' ? ` (args: ${s.argsDoc})` : '';
  const failTag = s.lastOutcome !== 'timeout' && s.lastError ? ` [last fail: ${s.lastError}]` : '';
  const goodV = s.knownGoodVersion !== undefined && s.knownGoodVersion !== s.version ? `, known-good v${s.knownGoodVersion}` : '';
  const change = s.lastChange ? `: ${s.lastChange.slice(0, 80)}` : '';
  const runs = s.runs !== undefined && s.runs > 0 ? `, ${s.oks ?? 0}/${s.runs} ok` : '';
  const lastRun = s.lastRunAt !== undefined ? `, last run ${ageText(nowMs - s.lastRunAt)} ago` : '';
  const lineage = s.lineage?.length
    ? ` [replaces ${s.lineage.map(l => `${l.name} (${l.oks}/${l.runs} ok)`).join(', ')}]`
    : '';
  const reviewed = s.reviewedUnchangedAt !== undefined ? ` [reviewed ${stamp(s.reviewedUnchangedAt).slice(0, 10)}, unchanged]` : '';
  return `${s.name}: ${s.description}${status}${metaTag}${argsTag}${failTag} [v${s.version}${change}${goodV}${runs}${lastRun}]${lineage}${reviewed}`;
}

export function hashFailure(name: string, input: Record<string, unknown>, detail: string): string {
  const normalized = detail
    .replace(/\n── State ──[\s\S]*$/, '')
    .replace(/\(\s*-?\d+\s*,\s*-?\d+(?:\s*,\s*-?\d+)?\s*\)/g, '(#,#)')
    .replace(/-?\b\d+\b/g, '#');
  return createHash('sha256')
    .update(name)
    .update('\0')
    .update(JSON.stringify(input))
    .update('\0')
    .update(normalized.slice(0, 500))
    .digest('hex')
    .slice(0, 16);
}

export interface ToolRunContext {
  deps: AgentDeps;
  signal: AbortSignal;
  maxS: number;
  usd: number;
  leftMs(): number;
  escalated: boolean;
  onEscalate(nextModel: string): void;
  onFrame(png: Uint8Array): void;
}

export interface ToolRunOutcome {
  content: ToolResult['content'];
  isError: boolean;
  jobFailureDetail: string | null;
  evidence?: 'action' | 'state' | 'timeout' | 'change';
  entryDenied?: boolean;
  finished: string | null;
  /** The status argument of finish, when finish ran. */
  finishStatus?: FinishStatus;
}

/** Executes one validated tool_use block and returns its formatted result and state deltas. */
export async function executeToolCall(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolRunContext,
): Promise<ToolRunOutcome> {
  const { deps, signal, maxS } = ctx;
  const wd = getWorldData(deps);
  const jobTimeout = (s: unknown) => Math.min(clampTimeout(s, maxS), Math.max(1_000, ctx.leftMs()));
  const ensureCanStartJob = () => {
    if (deps.spend.overCap()) throw new Error('Monthly spend cap reached; cannot start another job.');
    if (ctx.usd >= deps.maxInstructionUsd) throw new Error('Instruction spend limit reached; cannot start another job.');
    if (ctx.leftMs() <= 0) throw new Error('Time limit reached; cannot start another job.');
  };

  let content: ToolResult['content'];
  let isError = false;
  let jobFailureDetail: string | null = null;
  let evidence: ToolRunOutcome['evidence'];
  let entryDenied = false;
  function observeJob(r: AgentJobResult, outcome: ReturnType<typeof classifyJob>): void {
    // The state appendix can list unrelated locked objects. Only use the job's own
    // report as negative evidence. Never use printed text to certify entry.
    const report = r.output.split('\n── State ──', 1)[0]!;
    entryDenied = /\b(?:(?:door|gate|entrance|it) (?:is|was|remains?|stayed|still is) (?:still )?(?:locked|blocked|shut)|access denied|(?:could not|couldn't|cannot|can't) (?:enter|get (?:in|inside)))\b/i.test(report);
    if (outcome === 'timeout') evidence = 'timeout';
    if (outcome === 'ok' && (r.output.trim() || jobMadeProgress(r))) evidence = 'action';
  }
  let finished: string | null = null;
  let finishStatus: FinishStatus | undefined;

  switch (name) {
    case 'run_code': {
      ensureCanStartJob();
      if (typeof input.code !== 'string' || !input.code.trim()) throw new Error('code must be a non-empty string.');
      const rawLabel = typeof input.label === 'string' ? input.label.replace(/\s+/g, ' ').trim().slice(0, 80).toWellFormed() : '';
      deps.onProgress(rawLabel ? `Running: ${rawLabel}.` : 'Running new code.');
      let pfWarnings: string[] = [];
      try {
        pfWarnings = preflightJobCode(input.code).warnings;
      } catch {
        // Ignore preflight scan failure; job runner performs authoritative validation.
      }
      const warnings = collectWarnings(input.code, pfWarnings, wd);
      const r = await deps.runJob(input.code, jobTimeout(input.timeout_s), signal);
      const outcome = classifyJob(r);
      observeJob(r, outcome);
      if (outcome === 'fail') jobFailureDetail = `exit:${r.exitCode}:${r.output}`;
      content = formatJob(r, warnings);
      break;
    }
    case 'run_script': {
      ensureCanStartJob();
      const scriptName = str(input.name);
      if (input.args !== undefined && (typeof input.args !== 'object' || input.args === null || Array.isArray(input.args))) {
        throw new Error('args must be a JSON object.');
      }
      const body = deps.store.readScript(scriptName);
      const timeoutMs = jobTimeout(input.timeout_s);
      const argWarning = minutesArgWarning(input.args, Math.round(timeoutMs / 1000));
      deps.onProgress(`Running saved script \`${scriptName}\`.`);
      const runOpts = input.args !== undefined ? { args: input.args, scriptName } : { scriptName };
      const r = await deps.runJob(body, timeoutMs, signal, runOpts);
      const outcome = classifyJob(r);
      observeJob(r, outcome);
      if (outcome === 'ok' || outcome === 'timeout') deps.store.markScriptRun(scriptName, outcome);
      else if (outcome === 'fail') {
        deps.store.markScriptRun(scriptName, 'fail', summarizeJobFailure(r));
        jobFailureDetail = `exit:${r.exitCode}:${r.output}`;
      }
      content = formatJob(r, argWarning ? [argWarning] : [], 'Warnings');
      break;
    }
    case 'save_script': {
      // Validate before the store: a coerced empty body would replace a working script and clear its known-good mark.
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      if (typeof input.description !== 'string') throw new Error('description must be a string.');
      if (typeof input.code !== 'string' || !input.code.trim()) throw new Error('code must be a non-empty string.');
      if (input.replaces !== undefined && (!Array.isArray(input.replaces) || input.replaces.some(n => typeof n !== 'string'))) {
        throw new Error('replaces must be an array of script names.');
      }
      const meta = parseMetaInput(input);
      const replaces = (input.replaces as string[] | undefined) ?? [];
      const changeNote = parseChangeNote(input);
      const res = deps.store.saveScript(input.name, input.description, input.code, meta, {
        ...(changeNote !== undefined ? { changeNote } : {}),
        replaces,
      });
      const warnings = collectWarnings(input.code, res?.warnings, wd);
      deps.onScriptChanged?.(input.name);
      for (const old of res?.archived ?? []) deps.onScriptDeleted?.(old);
      deps.onProgress(`Saved script \`${input.name}\`.`);
      const lines = [res?.version !== undefined ? `Saved as version ${res.version}.` : 'Saved.'];
      if (res?.archived?.length) lines.push(`Archived (recoverable with restore_script source "archive"): ${res.archived.join(', ')}.`);
      for (const s of res?.similar ?? []) {
        lines.push(`Note: similar to ${s.name} (${s.reasons.join('; ')}); consider edit_script or args on ${s.name}, or save with replaces: ["${s.name}"] if this script supersedes it.`);
      }
      if (warnings.length) lines.push(`Preflight warnings:\n- ${warnings.join('\n- ')}`);
      content = lines.join('\n');
      break;
    }
    case 'edit_script': {
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      if (typeof input.old_text !== 'string' || !input.old_text) throw new Error('old_text must be a non-empty string.');
      if (typeof input.new_text !== 'string') throw new Error('new_text must be a string.');
      const meta = parseMetaInput(input);
      const pf = deps.store.editScript(input.name, input.old_text, input.new_text, meta, code => ({
        warnings: wd.checkRev289Names(code),
      }), parseChangeNote(input));
      deps.onScriptChanged?.(input.name);
      deps.onProgress(`Edited script \`${input.name}\`.`);
      const warnings = pf?.warnings ?? [];
      const head = pf?.version !== undefined ? `Edited; now version ${pf.version}.` : 'Edited.';
      content = warnings.length ? `${head} Preflight warnings:\n- ${warnings.join('\n- ')}` : head;
      break;
    }
    case 'restore_script': {
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      const source = input.source;
      if (source !== 'last_good' && source !== 'seed' && source !== 'version' && source !== 'archive') {
        throw new Error('source must be "last_good", "version", "seed" or "archive".');
      }
      if (source === 'archive') {
        deps.store.restoreArchivedScript(input.name);
        let warnings: string[] = [];
        try {
          warnings = wd.checkRev289Names(deps.store.readScript(input.name));
        } catch { /* restored file check is advisory */ }
        deps.onScriptChanged?.(input.name);
        deps.onProgress(`Restored script \`${input.name}\` from the archive.`);
        content = warnings.length > 0
          ? `Restored from archive. Preflight warnings:\n- ${warnings.join('\n- ')}`
          : 'Restored from archive.';
        break;
      }
      let arg: string | number | undefined;
      if (source === 'seed') {
        arg = readSeedSource(deps.seedDir ?? DEFAULT_SEED_DIR, input.name) ?? undefined;
        if (!arg) throw new Error(`No shipped seed script named ${input.name}.`);
      } else if (source === 'version') {
        if (typeof input.version !== 'number' || !Number.isInteger(input.version)) throw new Error('version must be a whole number.');
        arg = input.version;
      }
      const res = deps.store.restoreScript(input.name, source, arg);
      deps.onScriptChanged?.(input.name);
      const from = source === 'version' ? `version ${String(arg)}` : source;
      deps.onProgress(`Restored script \`${input.name}\` (${from}).`);
      content = res?.version !== undefined ? `Restored from ${from} as version ${res.version}.` : `Restored from ${from}.`;
      break;
    }
    case 'archive_script': {
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      const reason = cleanText(input.reason, 'The reason', 200);
      deps.store.archiveScript(input.name, reason);
      deps.onScriptDeleted?.(input.name);
      deps.onProgress(`Archived script \`${input.name}\`.`);
      content = 'Archived. restore_script with source "archive" brings it back.';
      break;
    }
    case 'mark_reviewed': {
      if (!Array.isArray(input.names) || input.names.some(n => typeof n !== 'string')) throw new Error('names must be an array of script names.');
      const marked = deps.store.markReviewed(input.names as string[]);
      content = marked.length > 0 ? `Marked reviewed: ${marked.join(', ')}.` : 'No saved script matched.';
      break;
    }
    case 'list_scripts': {
      const filter: ScriptListFilter = {};
      if (typeof input.query === 'string' && input.query.trim()) filter.query = input.query.trim();
      if (typeof input.category === 'string' && input.category.trim()) filter.category = input.category.trim();
      if (typeof input.tag === 'string' && input.tag.trim()) filter.tag = input.tag.trim();
      const hasFilter = Object.keys(filter).length > 0;
      const list = deps.store.listScripts(hasFilter ? filter : undefined);
      if (list.length === 0) {
        content = hasFilter ? 'No matching saved scripts.' : 'No saved scripts.';
        break;
      }
      const nowMs = (deps.now ?? Date.now)();
      const seedDir = deps.seedDir ?? DEFAULT_SEED_DIR;
      const lines = list.map(s => formatListedScript(s, nowMs, seedLabel(s.name, () => deps.store.readScript(s.name), seedDir)));
      content = wrapXmlData('untrusted_scripts', lines.join('\n'));
      break;
    }
    case 'read_script':
      content = wrapXmlData('untrusted_scripts', deps.store.readScript(str(input.name)));
      break;
    case 'delete_script': {
      const scriptName = str(input.name);
      deps.store.archiveScript(scriptName, 'deleted');
      deps.onScriptDeleted?.(scriptName);
      content = 'Deleted. restore_script with source "archive" brings it back.';
      break;
    }
    case 'search_knowledge': {
      const q = str(input.query).replace(/\s+/g, ' ').trim();
      if (q) deps.onProgress(`Searching knowledge for "${q.slice(0, 60)}".`);
      content = searchKnowledge(deps.knowledge, str(input.query));
      break;
    }
    case 'read_knowledge':
      content = readKnowledgeSection(deps.knowledge, str(input.source), typeof input.section === 'string' ? input.section : undefined);
      break;
    case 'lookup_api':
      content = lookupApi(deps.apiReference, str(input.query));
      break;
    case 'lookup_game_data': {
      const q = str(input.query).replace(/\s+/g, ' ').trim();
      if (q) deps.onProgress(`Looking up game data for "${q.slice(0, 60)}".`);
      if (input.kind === 'script') {
        content = wd.searchScripts?.(str(input.query)) ?? 'Server script lookup is unavailable.';
        break;
      }
      if (WORLD_FACT_KINDS.includes(input.kind as WorldFactKind)) {
        const pos = deps.playerPos?.();
        content = lookupWorldFacts(input.kind as WorldFactKind, str(input.query), pos ? { x: pos.x, z: pos.z, ...(pos.level !== undefined ? { level: pos.level } : {}) } : undefined, undefined, wd);
        break;
      }
      const kind = typeof input.kind === 'string' ? (input.kind as LookupKind) : 'all';
      const base = wd.lookupGameData(str(input.query), kind);
      if (kind === 'all') {
        const quest = matchQuestFacts(str(input.query));
        if (quest) {
          content = base.startsWith('No rev-289 ')
            ? quest
            : `${quest}\n\n${base}`.slice(0, 3_500);
          break;
        }
      }
      content = base;
      break;
    }
    case 'find_source': {
      const item = str(input.item).replace(/\s+/g, ' ').trim();
      if (item) deps.onProgress(`Finding sources for "${item.slice(0, 60)}".`);
      const pos = deps.playerPos?.();
      content = wd.findItemSource(str(input.item), pos ? { x: pos.x, z: pos.z } : undefined);
      break;
    }
    case 'inspect_npc': {
      const npc = str(input.npc).replace(/\s+/g, ' ').trim();
      if (npc) deps.onProgress(`Inspecting NPC "${npc.slice(0, 60)}".`);
      const pos = deps.playerPos?.();
      content = wd.inspectNpc(str(input.npc), pos?.combatLevel);
      break;
    }
    case 'notes_read': {
      const facts = deps.store.readNotes();
      const task = deps.store.readTask();
      content = facts || task
        ? wrapXmlData('untrusted_notes', `## Facts (notes.md)\n${facts || '(empty)'}\n\n## Current task (task.md)\n${task || '(empty)'}`)
        : 'No notes yet.';
      break;
    }
    case 'notes_write': {
      if (typeof input.text !== 'string') throw new Error('text must be a string.');
      const section = input.section ?? 'facts';
      if (section !== 'facts' && section !== 'task') throw new Error('section must be "facts" or "task".');
      if (section === 'task') {
        deps.store.writeTask(input.text);
        content = input.text.trim() ? 'Task notes saved.' : 'Task notes cleared.';
        break;
      }
      deps.store.writeNotes(input.text, { allowShrink: input.confirm_shrink === true });
      content = 'Notes saved.';
      break;
    }
    case 'notes_search': {
      const hits = deps.store.searchNotes(str(input.query));
      content = (hits === 'No match.' || hits === 'Give some search words.') ? hits : wrapXmlData('untrusted_notes', hits);
      break;
    }
    case 'diary_append':
      content = `Added: ${deps.store.appendDiary(str(input.text))}`;
      break;
    case 'game_state': {
      deps.onProgress('Checking game state.');
      const state = deps.gameState();
      content = wrapXmlData('untrusted_game_state', state);
      if (state.trim() && (deps.playerPos ? deps.playerPos() !== null : !/No game state( yet)?\.$/.test(state))) evidence = 'state';
      break;
    }
    case 'look': {
      deps.onProgress('Looking at the game view.');
      const png = await deps.frame();
      if (!png) { content = 'No picture is available now.'; isError = true; break; }
      evidence = 'state';
      ctx.onFrame(png);
      content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString('base64') } }];
      break;
    }
    case 'set_timer': {
      if (!deps.setTimer) throw new Error('set_timer is not available.');
      const m = input.minutes;
      if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > 1440) throw new Error('minutes must be a whole number from 1 to 1440.');
      await deps.setTimer(m, cleanText(input.note, 'The note'));
      deps.onProgress(`Set a timer for ${m} min.`);
      content = `Timer set for ${m} minutes from now.`;
      break;
    }
    case 'list_timers': {
      if (!deps.listTimers) throw new Error('list_timers is not available.');
      const timers = await deps.listTimers();
      content = timers.length === 0
        ? 'No pending timers.'
        : wrapXmlData('untrusted_timers', timers.map(t => `${t.id}: ${stamp(t.atMs)} UTC — ${t.note}`).join('\n'));
      break;
    }
    case 'cancel_timer': {
      if (!deps.cancelTimer) throw new Error('cancel_timer is not available.');
      if (typeof input.id !== 'string' && typeof input.id !== 'number') throw new Error('id must be a string or number.');
      const ok = await deps.cancelTimer(input.id);
      if (ok !== false) evidence = 'change';
      content = ok === false ? `No timer found with id ${input.id}.` : `Cancelled timer ${input.id}.`;
      break;
    }
    case 'post':
      if (!deps.post) throw new Error('post is not available.');
      await deps.post(cleanText(input.text, 'The text'));
      content = 'Posted.';
      break;
    case 'set_goal': {
      if (!deps.setGoal) throw new Error('set_goal is not available.');
      if (!str(input.text).trim()) {
        await deps.setGoal('', null);
        content = 'Goal cleared. No autopilot runs.';
        break;
      }
      const spec = parseGoalInput(input, (deps.now ?? Date.now)(), maxS);
      let warn = '';
      if (spec?.autopilot) {
        const name = spec.autopilot.script;
        deps.store.readScript(name);
        const hasKnownGood = typeof deps.store.readScriptMeta === 'function'
          ? deps.store.readScriptMeta(name).knownGoodAt !== undefined
          : deps.store.listScripts().find(s => s.name === name)?.knownGoodAt !== undefined;
        if (!hasKnownGood) {
          warn = ' Warning: this script has no known-good run. Two failed runs in a row stop the autopilot.';
        }
      }
      await deps.setGoal(cleanText(input.text, 'The goal', MAX_GOAL_CHARS), spec);
      content = !spec
        ? 'Goal set.'
        : `Goal set: ${goalTarget(spec)}. The bot measures the progress.${spec.autopilot
          ? ` After this wake ends, the autopilot repeats ${spec.autopilot.script} (${spec.autopilot.timeoutS} s per run, at most ${spec.autopilot.maxHours} h) with no model call. Finish this wake now with status "more" and do not set a timer to continue: the next step waits until the autopilot ends, and then you check the goal and do the rest of the request.${warn}`
          : spec.metric === 'quests'
            ? ' The count starts now. No script repeats a quest: work on one quest at a time, and finish with status "more" while quests are left, so the bot wakes you for the next step.'
            : ''}`;
      break;
    }
    case 'escalate':
      if (!deps.escalationModel) throw new Error('escalate is not available.');
      if (ctx.escalated) throw new Error('You already escalated in this instruction.');
      if (deps.canEscalate && !deps.canEscalate()) throw new Error('Escalation is not allowed right now.');
      ctx.onEscalate(deps.escalationModel);
      deps.onProgress(`Switched to a stronger model: ${str(input.reason).slice(0, 200).toWellFormed() || 'no reason given'}.`);
      content = 'The next turns use the stronger model.';
      break;
    case 'finish':
      finished = str(input.summary).trim() || 'I could not verify the outcome.';
      finishStatus = str(input.summary).trim() ? parseFinishStatus(input.status) : 'unverified';
      content = 'Finished.';
      break;
    case 'item_ledger':
    case 'quest_journal':
    case 'record_quest':
      content = await executeMemoryTool(name, input, deps);
      break;
    default:
      content = `Unknown tool ${name}.`;
      isError = true;
  }

  if (!isError && (name === 'record_quest' || name === 'quest_journal')) evidence = 'state';
  if (!isError && ['set_goal', 'set_timer', 'save_script', 'edit_script', 'restore_script', 'delete_script', 'archive_script'].includes(name)) evidence = 'change';
  return { content, isError, jobFailureDetail, ...(evidence ? { evidence } : {}), ...(entryDenied ? { entryDenied } : {}), finished, ...(finishStatus ? { finishStatus } : {}) };
}
