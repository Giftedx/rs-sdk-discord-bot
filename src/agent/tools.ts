// Tool schemas, execution dispatch, and job preflight/outcome helpers for the agent loop.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { preflightJobCode } from '../box/preflight';
import { DEFAULT_MAX_JOB_MIN, MAX_JOB_MIN } from '../shared/config';
import { wrapXmlData } from '../shared/sanitize';
import { readKnowledgeSection, searchKnowledge } from './knowledge';
import { lookupApi } from './prompt';
import { readSeedSource } from './seed';
import { filterListedScripts, type SaveScriptMeta, type ScriptListFilter } from './store';
import type { AgentDeps, AgentJobResult, ToolResult } from './types';
import { createWorldData, type LookupKind, type WorldData } from './world-data';
import { lookupWorldFacts, WORLD_FACT_KINDS, type WorldFactKind } from './world-facts';

/** Explicit allowlist of tools available during a `review` wake. */
export const REVIEW_TOOLS = new Set(['notes_read', 'notes_write', 'notes_search', 'diary_append', 'list_scripts', 'read_script', 'finish']);
export const FINAL_TURN_TOOLS = new Set(['notes_write', 'diary_append', 'finish']);
export const READ_ONLY_TOOLS = new Set([
  'game_state', 'look', 'notes_read', 'notes_search',
  'search_knowledge', 'read_knowledge', 'lookup_api',
  'lookup_game_data', 'find_source', 'inspect_npc',
  'list_scripts', 'read_script', 'list_timers',
]);

const DEFAULT_JOB_S = 300;
const MAX_TEXT = 2000;
const MAX_GOAL_CHARS = 200;
const DEFAULT_SEED_DIR = resolve(import.meta.dir, '..', '..', 'seed');
const WATCHDOG_STOP_RE = /watchdog|no progress|no xp/i;
const RUNTIME_ERROR_RE = /(?:^|\n)(?:── Error ──|[A-Za-z]*Error:)/;
const SOFT_FAIL_RE = /"__jobOutcome"\s*:\s*"fail"|(?:^|\n)FAIL:/;

let defaultWorldDataCache: WorldData | undefined;
function getWorldData(deps: Pick<AgentDeps, 'worldData'>): WorldData {
  return deps.worldData ?? (defaultWorldDataCache ??= createWorldData());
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
      description: 'Run a saved script as one job and wait for it to end. Pass optional JSON `args` (exposed to the script as frozen `args`) instead of editing seed scripts. A run with exit code 0 and no Error/FAIL in the output marks the script known good; a failed run clears the mark.',
      input_schema: obj({
        name: { type: 'string' },
        timeout_s: timeoutDoc(maxS),
        args: { type: 'object', description: 'Optional JSON object exposed inside the script as frozen `args`.' },
      }, ['name']),
    },
    {
      name: 'save_script',
      description: 'Save code that works, for reuse in later instructions. Same format as run_code.',
      input_schema: obj({
        name: { type: 'string', description: 'lower case, digits, - and _' },
        description: { type: 'string' },
        code: { type: 'string' },
        category: { type: 'string', description: 'Optional category (e.g. "woodcutting", "combat", "travel").' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional short tags for filtering.' },
        args_doc: { type: 'string', description: 'Optional description of accepted `args` fields.' },
      }, ['name', 'description', 'code']),
    },
    {
      name: 'edit_script',
      description: 'Patch an existing saved script using an exact unique search-and-replace (`old_text` -> `new_text`). Preserves `<name>.good.ts` backup.',
      input_schema: obj({
        name: { type: 'string' },
        old_text: { type: 'string', description: 'Exact existing snippet (must match once).' },
        new_text: { type: 'string', description: 'Replacement text.' },
        category: { type: 'string', description: 'Optional updated category.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional updated tags.' },
        args_doc: { type: 'string', description: 'Optional updated args documentation.' },
      }, ['name', 'old_text', 'new_text']),
    },
    {
      name: 'restore_script',
      description: 'Restore a saved script from its last known-good backup (`last_good`) or the shipped seed script (`seed`).',
      input_schema: obj({
        name: { type: 'string' },
        source: { type: 'string', enum: ['last_good', 'seed'] },
      }, ['name', 'source']),
    },
    {
      name: 'list_scripts',
      description: 'List the saved scripts. "[known good <time>]" marks a script whose last run went well.',
      input_schema: obj({
        query: { type: 'string', description: 'Optional substring filter over name, description, tags, or args.' },
        category: { type: 'string', description: 'Optional exact category filter.' },
        tag: { type: 'string', description: 'Optional exact tag filter.' },
      }, []),
    },
    { name: 'read_script', description: 'Read one saved script.', input_schema: obj({ name: { type: 'string' } }, ['name']) },
    { name: 'delete_script', description: 'Delete one saved script.', input_schema: obj({ name: { type: 'string' } }, ['name']) },
    { name: 'search_knowledge', description: 'Search the game knowledge pack: rs-sdk learnings (banking, combat, fishing, mining, walking and more) and the wiki (items, NPCs, shops, quests, skills; an item page lists who sells and drops it). Search by name, such as "bronze axe" or "chicken".', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    { name: 'read_knowledge', description: 'Read a full wiki or knowledge page (or one heading section) by its source path (from search_knowledge, e.g. "wiki/skills/crafting.md").', input_schema: obj({ source: { type: 'string' }, section: { type: 'string', description: 'Optional heading text to read a specific section.' } }, ['source']) },
    { name: 'lookup_api', description: 'Look up rs-sdk method details, runtime rails (helpers, protections, Spells, PRAYER_NAMES, FindOptions), and Result/State TypeScript types from the full SDK API reference.', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    {
      name: 'lookup_game_data',
      description: 'Look up exact rev-289 server facts (items, NPCs, world objects, shops, spells) derived directly from server configs. World kinds, each answer citing its source: site = the 5 nearest places by path from the player with stand tiles (query "bank", "fishing shark", "willow trees", "iron rocks", "furnace", or an NPC such as "imp"); quest = rewards and proven steps ("Imp Catcher"); skill = level and XP per action ("shark", "burnt meat"); travel = boats, carts, tolls and gates ("Karamja", "Al Kharid").',
      input_schema: obj({
        query: { type: 'string' },
        kind: { type: 'string', enum: ['all', 'item', 'npc', 'loc', 'shop', 'spell', 'site', 'quest', 'skill', 'travel'], description: 'Optional filter: all, item, npc, loc, shop, spell, site, quest, skill, or travel.' },
      }, ['query']),
    },
    {
      name: 'find_source',
      description: 'Find where to get a rev-289 item: shops selling it, ground spawns, and NPC drops (sorted nearest-first when position is known).',
      input_schema: obj({ item: { type: 'string' } }, ['item']),
    },
    {
      name: 'inspect_npc',
      description: 'Inspect a rev-289 NPC: combat level, HP, estimated max hit, aggressiveness vs current combat level, spawns, and notable drops.',
      input_schema: obj({ npc: { type: 'string' } }, ['npc']),
    },
    { name: 'notes_read', description: 'Read your notes. They stay between instructions and restarts.', input_schema: obj({}, []) },
    {
      name: 'notes_write',
      description: 'Replace your notes with new text (max 20000 characters). Keep what you learned: places, what worked, what failed, long-term goals.',
      input_schema: obj({
        text: { type: 'string' },
        confirm_shrink: { type: 'boolean', description: 'Set true only when intentionally shrinking notes by >80% or clearing them.' },
      }, ['text']),
    },
    { name: 'notes_search', description: 'Search your notes and your diary for words. Each hit shows the file and line.', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    { name: 'diary_append', description: 'Add one short dated line to your diary: what you did in this instruction and how it went. Write one entry per instruction, before finish.', input_schema: obj({ text: { type: 'string', description: 'max 300 characters' } }, ['text']) },
    { name: 'game_state', description: 'Read the current game state: position, HP, skills, inventory, nearby things, recent messages.', input_schema: obj({}, []) },
    { name: 'look', description: 'See the newest picture of the game view.', input_schema: obj({}, []) },
    { name: 'finish', description: 'End the instruction. Give a short summary for the Discord channel: what you did and the result.', input_schema: obj({ summary: { type: 'string' } }, ['summary']) },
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
    description: 'Set the current goal text on the status card. Keep it short.',
    input_schema: obj({ text: { type: 'string' } }, ['text']),
  },
  escalate: {
    name: 'escalate',
    description: 'Switch the rest of this instruction to a stronger, more expensive model. Use it only when you are stuck on a hard problem. Works once per instruction.',
    input_schema: obj({ reason: { type: 'string' } }, ['reason']),
  },
};

/** The tools of one run: the base tools plus each optional tool that deps support. */
export function toolsFor(
  deps: Pick<AgentDeps, 'setTimer' | 'listTimers' | 'cancelTimer' | 'post' | 'setGoal' | 'escalationModel' | 'maxJobMin'>,
): Anthropic.Beta.BetaTool[] {
  const out = baseTools(maxJobS(deps.maxJobMin));
  if (deps.setTimer) out.push(OPTIONAL_TOOLS.set_timer);
  if (deps.listTimers) out.push(OPTIONAL_TOOLS.list_timers);
  if (deps.cancelTimer) out.push(OPTIONAL_TOOLS.cancel_timer);
  if (deps.post) out.push(OPTIONAL_TOOLS.post);
  if (deps.setGoal) out.push(OPTIONAL_TOOLS.set_goal);
  if (deps.escalationModel) out.push(OPTIONAL_TOOLS.escalate);
  return out;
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

function summarizeJobFailure(r: AgentJobResult): string {
  if (r.stopReason) return `stopped: ${r.stopReason}`;
  if (r.timedOut) return 'timed out';
  const body = r.output.replace(/\n── State ──[\s\S]*$/, '');
  const lines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const hit = lines.find(l => /(?:^FAIL:|[A-Za-z]*Error:|"__jobOutcome"\s*:\s*"fail")/.test(l)) ?? lines[0];
  return hit ? hit.slice(0, 200) : `exit code ${r.exitCode}`;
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

function collectWarnings(code: string, pfWarnings: readonly string[] | undefined, wd: WorldData): string[] {
  const nameWarnings = wd.checkRev289Names(code);
  return [...new Set([...(pfWarnings ?? []), ...nameWarnings])];
}

function formatJob(r: AgentJobResult, warnings: readonly string[] = []): string {
  const head = r.stopReason
    ? `Job stopped by the orchestrator: ${r.stopReason}.`
    : r.aborted ? 'Job stopped by the user.'
      : r.timedOut
        ? 'Job reached its timeout_s time limit and was stopped (the game connection is still active; use helpers.timeLeftMs() / helpers.shouldWrapUp() to wrap up before timeout_s).'
        : `Job ended with exit code ${r.exitCode} after ${Math.round(r.durationMs / 1000)} s.`;
  const warnBlock = warnings.length > 0 ? `\nPreflight warnings:\n- ${warnings.join('\n- ')}` : '';
  return `${head}\n${wrapXmlData('untrusted_job_output', r.output)}${warnBlock}`;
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
  finished: string | null;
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
  let finished: string | null = null;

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
      if (jobFailed(r)) jobFailureDetail = `exit:${r.exitCode}:${r.output}`;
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
      deps.onProgress(`Running saved script \`${scriptName}\`.`);
      const runOpts = input.args !== undefined ? { args: input.args, scriptName } : { scriptName };
      const r = await deps.runJob(body, jobTimeout(input.timeout_s), signal, runOpts);
      if (jobWentWell(r)) deps.store.markScriptRun(scriptName, true);
      else if (jobFailed(r)) {
        deps.store.markScriptRun(scriptName, false, summarizeJobFailure(r));
        jobFailureDetail = `exit:${r.exitCode}:${r.output}`;
      }
      content = formatJob(r);
      break;
    }
    case 'save_script': {
      // Validate before the store: a coerced empty body would replace a working script and clear its known-good mark.
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      if (typeof input.description !== 'string') throw new Error('description must be a string.');
      if (typeof input.code !== 'string' || !input.code.trim()) throw new Error('code must be a non-empty string.');
      const meta = parseMetaInput(input);
      const pf = deps.store.saveScript(input.name, input.description, input.code, meta);
      const warnings = collectWarnings(input.code, pf?.warnings, wd);
      deps.onScriptChanged?.(input.name);
      deps.onProgress(`Saved script \`${input.name}\`.`);
      content = warnings.length ? `Saved. Preflight warnings:\n- ${warnings.join('\n- ')}` : 'Saved.';
      break;
    }
    case 'edit_script': {
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      if (typeof input.old_text !== 'string' || !input.old_text) throw new Error('old_text must be a non-empty string.');
      if (typeof input.new_text !== 'string') throw new Error('new_text must be a string.');
      const meta = parseMetaInput(input);
      const pf = deps.store.editScript(input.name, input.old_text, input.new_text, meta, code => ({
        warnings: wd.checkRev289Names(code),
      }));
      deps.onScriptChanged?.(input.name);
      deps.onProgress(`Edited script \`${input.name}\`.`);
      const warnings = pf?.warnings ?? [];
      content = warnings.length ? `Edited. Preflight warnings:\n- ${warnings.join('\n- ')}` : 'Edited.';
      break;
    }
    case 'restore_script': {
      if (typeof input.name !== 'string') throw new Error('name must be a string.');
      const source = input.source;
      if (source !== 'last_good' && source !== 'seed') {
        throw new Error('source must be "last_good" or "seed".');
      }
      let seedSource: string | undefined;
      if (source === 'seed') {
        seedSource = readSeedSource(deps.seedDir ?? DEFAULT_SEED_DIR, input.name) ?? undefined;
        if (!seedSource) throw new Error(`No shipped seed script named ${input.name}.`);
      }
      deps.store.restoreScript(input.name, source, seedSource);
      deps.onScriptChanged?.(input.name);
      deps.onProgress(`Restored script \`${input.name}\` (${source}).`);
      content = `Restored from ${source}.`;
      break;
    }
    case 'list_scripts': {
      const filter: ScriptListFilter = {};
      if (typeof input.query === 'string' && input.query.trim()) filter.query = input.query.trim();
      if (typeof input.category === 'string' && input.category.trim()) filter.category = input.category.trim();
      if (typeof input.tag === 'string' && input.tag.trim()) filter.tag = input.tag.trim();
      const hasFilter = Object.keys(filter).length > 0;
      const rawList = deps.store.listScripts(hasFilter ? filter : undefined);
      const list = hasFilter ? filterListedScripts(rawList, filter) : rawList;
      if (list.length === 0) {
        content = hasFilter ? 'No matching saved scripts.' : 'No saved scripts.';
        break;
      }
      const lines = list.map(s => {
        const goodTag = s.knownGoodAt !== undefined ? ` [known good ${stamp(s.knownGoodAt)} UTC]` : '';
        const tags = s.tags?.length ? ` #${s.tags.join(' #')}` : '';
        const catPart = [s.origin === 'seed' ? 'seed' : s.origin ?? '', s.category ?? ''].filter(Boolean).join(', ');
        const metaTag = catPart || tags ? ` [${catPart}${tags}]`.replace(/\[\s+/, '[') : '';
        const argsTag = s.argsDoc && s.argsDoc !== 'none' ? ` (args: ${s.argsDoc})` : '';
        const failTag = s.lastError ? ` [last fail: ${s.lastError}]` : '';
        return `${s.name}: ${s.description}${goodTag}${metaTag}${argsTag}${failTag}`;
      });
      content = wrapXmlData('untrusted_scripts', lines.join('\n'));
      break;
    }
    case 'read_script':
      content = wrapXmlData('untrusted_scripts', deps.store.readScript(str(input.name)));
      break;
    case 'delete_script': {
      const scriptName = str(input.name);
      deps.store.deleteScript(scriptName);
      deps.onScriptDeleted?.(scriptName);
      content = 'Deleted.';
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
      if (WORLD_FACT_KINDS.includes(input.kind as WorldFactKind)) {
        const pos = deps.playerPos?.();
        content = lookupWorldFacts(input.kind as WorldFactKind, str(input.query), pos ? { x: pos.x, z: pos.z } : undefined);
        break;
      }
      const kind = typeof input.kind === 'string' ? (input.kind as LookupKind) : 'all';
      content = wd.lookupGameData(str(input.query), kind);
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
      const notes = deps.store.readNotes();
      content = notes ? wrapXmlData('untrusted_notes', notes) : 'No notes yet.';
      break;
    }
    case 'notes_write': {
      if (typeof input.text !== 'string') throw new Error('text must be a string.');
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
    case 'game_state':
      deps.onProgress('Checking game state.');
      content = wrapXmlData('untrusted_game_state', deps.gameState());
      break;
    case 'look': {
      deps.onProgress('Looking at the game view.');
      const png = await deps.frame();
      if (!png) { content = 'No picture is available now.'; isError = true; break; }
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
      content = ok === false ? `No timer found with id ${input.id}.` : `Cancelled timer ${input.id}.`;
      break;
    }
    case 'post':
      if (!deps.post) throw new Error('post is not available.');
      await deps.post(cleanText(input.text, 'The text'));
      content = 'Posted.';
      break;
    case 'set_goal':
      if (!deps.setGoal) throw new Error('set_goal is not available.');
      await deps.setGoal(cleanText(input.text, 'The goal', MAX_GOAL_CHARS));
      content = 'Goal set.';
      break;
    case 'escalate':
      if (!deps.escalationModel) throw new Error('escalate is not available.');
      if (ctx.escalated) throw new Error('You already escalated in this instruction.');
      if (deps.canEscalate && !deps.canEscalate()) throw new Error('Escalation is not allowed right now.');
      ctx.onEscalate(deps.escalationModel);
      deps.onProgress(`Switched to a stronger model: ${str(input.reason).slice(0, 200).toWellFormed() || 'no reason given'}.`);
      content = 'The next turns use the stronger model.';
      break;
    case 'finish':
      finished = str(input.summary) || 'Done.';
      content = 'Finished.';
      break;
    default:
      content = `Unknown tool ${name}.`;
      isError = true;
  }

  return { content, isError, jobFailureDetail, finished };
}
