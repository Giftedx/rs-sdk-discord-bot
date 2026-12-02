// Tool schemas, execution dispatch, and job preflight/outcome helpers for the agent loop.
import { createHash } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_MAX_JOB_MIN, MAX_JOB_MIN } from '../shared/config';
import { wrapXmlData } from '../shared/sanitize';
import { readKnowledgeSection, searchKnowledge } from './knowledge';
import { lookupApi } from './prompt';
import type { AgentDeps, AgentJobResult, ToolResult } from './types';

/** Explicit allowlist of tools available during a `review` wake. */
export const REVIEW_TOOLS = new Set(['notes_read', 'notes_write', 'notes_search', 'diary_append', 'list_scripts', 'read_script', 'finish']);
export const FINAL_TURN_TOOLS = new Set(['notes_write', 'diary_append', 'finish']);
export const READ_ONLY_TOOLS = new Set([
  'game_state', 'look', 'notes_read', 'notes_search',
  'search_knowledge', 'read_knowledge', 'lookup_api',
  'list_scripts', 'read_script', 'list_timers',
]);

const DEFAULT_JOB_S = 300;
const MAX_TEXT = 2000;
const MAX_GOAL_CHARS = 200;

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
      }, ['code']),
    },
    {
      name: 'run_script',
      description: 'Run a saved script as one job and wait for it to end. Pass optional JSON `args` (exposed to the script as frozen `args`) instead of editing seed scripts. A run with exit code 0 and no Error in the output marks the script known good; a failed run clears the mark.',
      input_schema: obj({
        name: { type: 'string' },
        timeout_s: timeoutDoc(maxS),
        args: { type: 'object', description: 'Optional JSON object exposed inside the script as frozen `args`.' },
      }, ['name']),
    },
    {
      name: 'save_script',
      description: 'Save code that works, for reuse in later instructions. Same format as run_code.',
      input_schema: obj({ name: { type: 'string', description: 'lower case, digits, - and _' }, description: { type: 'string' }, code: { type: 'string' } }, ['name', 'description', 'code']),
    },
    { name: 'list_scripts', description: 'List the saved scripts. "[known good <time>]" marks a script whose last run went well.', input_schema: obj({}, []) },
    { name: 'read_script', description: 'Read one saved script.', input_schema: obj({ name: { type: 'string' } }, ['name']) },
    { name: 'delete_script', description: 'Delete one saved script.', input_schema: obj({ name: { type: 'string' } }, ['name']) },
    { name: 'search_knowledge', description: 'Search the game knowledge pack: rs-sdk learnings (banking, combat, fishing, mining, walking and more) and the wiki (items, NPCs, shops, quests, skills; an item page lists who sells and drops it). Search by name, such as "bronze axe" or "chicken".', input_schema: obj({ query: { type: 'string' } }, ['query']) },
    { name: 'read_knowledge', description: 'Read a full wiki or knowledge page (or one heading section) by its source path (from search_knowledge, e.g. "wiki/skills/crafting.md").', input_schema: obj({ source: { type: 'string' }, section: { type: 'string', description: 'Optional heading text to read a specific section.' } }, ['source']) },
    { name: 'lookup_api', description: 'Look up rs-sdk method details and Result/State TypeScript types from the full SDK API reference (such as AttackResult, PlayerState, BotWorldState, chopTree, openBank).', input_schema: obj({ query: { type: 'string' } }, ['query']) },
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

/** A job of a saved script went well: exit code 0, not stopped, and no structured error or Exception/Error traceback in the output. */
function jobWentWell(r: AgentJobResult): boolean {
  return r.exitCode === 0 && !r.timedOut && !r.aborted && !r.stopReason && !/(?:^|\n)(?:── Error ──|[A-Za-z]*Error:)/.test(r.output);
}

/** A failure clears the known-good mark. A stop by a user or the orchestrator says nothing about the script. */
const jobFailed = (r: AgentJobResult) => !r.aborted && !r.stopReason && !jobWentWell(r);

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const str = (v: unknown) => (typeof v === 'string' ? v : '');

const cleanText = (v: unknown, what: string, maxLen = MAX_TEXT) => {
  const t = str(v).trim();
  if (!t) throw new Error(`${what} is empty.`);
  return t.slice(0, maxLen).toWellFormed();
};

function formatJob(r: AgentJobResult): string {
  const head = r.stopReason
    ? `Job stopped by the orchestrator: ${r.stopReason}.`
    : r.aborted ? 'Job stopped by the user.'
      : r.timedOut ? 'Job hit its time limit and was killed.'
        : `Job ended with exit code ${r.exitCode} after ${Math.round(r.durationMs / 1000)} s.`;
  return `${head}\n${wrapXmlData('untrusted_job_output', r.output)}`;
}

export function hashFailure(name: string, input: Record<string, unknown>, detail: string): string {
  const normalized = detail.replace(/\n── State ──[\s\S]*$/, '');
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
      deps.onProgress('Running new code.');
      const r = await deps.runJob(input.code, jobTimeout(input.timeout_s), signal);
      if (jobFailed(r)) jobFailureDetail = `exit:${r.exitCode}:${r.output}`;
      content = formatJob(r);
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
        deps.store.markScriptRun(scriptName, false);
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
      const pf = deps.store.saveScript(input.name, input.description, input.code);
      deps.onProgress(`Saved script \`${input.name}\`.`);
      content = pf?.warnings?.length ? `Saved. Preflight warnings:\n- ${pf.warnings.join('\n- ')}` : 'Saved.';
      break;
    }
    case 'list_scripts': {
      const list = deps.store.listScripts();
      content = list.length
        ? wrapXmlData('untrusted_scripts', list.map(s => `${s.name}: ${s.description}${s.knownGoodAt !== undefined ? ` [known good ${stamp(s.knownGoodAt)} UTC]` : ''}`).join('\n'))
        : 'No saved scripts.';
      break;
    }
    case 'read_script':
      content = wrapXmlData('untrusted_scripts', deps.store.readScript(str(input.name)));
      break;
    case 'delete_script':
      deps.store.deleteScript(str(input.name));
      content = 'Deleted.';
      break;
    case 'search_knowledge':
      content = searchKnowledge(deps.knowledge, str(input.query));
      break;
    case 'read_knowledge':
      content = readKnowledgeSection(deps.knowledge, str(input.source), typeof input.section === 'string' ? input.section : undefined);
      break;
    case 'lookup_api':
      content = lookupApi(deps.apiReference, str(input.query));
      break;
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
      content = wrapXmlData('untrusted_game_state', deps.gameState());
      break;
    case 'look': {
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
