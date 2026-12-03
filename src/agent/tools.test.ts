import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpendTracker } from './spend';
import { createStore } from './store';
import {
  executeToolCall, hashFailure, jobFailed, jobWentWell,
  READ_ONLY_TOOLS, REVIEW_TOOLS, toolsFor, type ToolRunContext,
} from './tools';
import type { AgentDeps, AgentJobResult } from './types';
import type { WorldData } from './world-data';

function makeJob(over: Partial<AgentJobResult> = {}): AgentJobResult {
  return { exitCode: 0, output: 'ok', timedOut: false, aborted: false, durationMs: 1000, ...over };
}

function makeDeps(over: Partial<AgentDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  const progress: string[] = [];
  const deps: AgentDeps = {
    model: 'claude-opus-5-5',
    effort: 'medium',
    callModel: async () => { throw new Error('unused'); },
    runJob: async () => makeJob(),
    store: createStore(dir),
    knowledge: [{ source: 'knowledge/woodcutting-axes.md', text: '# Axes\nBronze axe chops.' }],
    apiReference: '# API\n## Result and state types\n### AttackResult\n```ts\ninterface AttackResult { success: boolean; }\n```',
    gameState: () => 'HP 10/10 at Lumbridge',
    frame: async () => new Uint8Array([1, 2, 3]),
    spend: createSpendTracker(join(dir, 'spend.json'), 100),
    maxTurns: 10,
    maxInstructionUsd: 5,
    onProgress: line => progress.push(line),
    ...over,
  };
  return { dir, deps, progress };
}

function makeCtx(deps: AgentDeps): ToolRunContext {
  return {
    deps,
    signal: new AbortController().signal,
    maxS: 900,
    usd: 0,
    leftMs: () => 60_000,
    escalated: false,
    onEscalate: () => {},
    onFrame: () => {},
  };
}

describe('jobWentWell and jobFailed', () => {
  test('classifies successes, runtime errors, soft failures, timeouts, watchdog aborts, and safety/user stops', () => {
    expect(jobWentWell(makeJob())).toBe(true);
    expect(jobFailed(makeJob())).toBe(false);

    expect(jobWentWell(makeJob({ output: 'no errors here' }))).toBe(true);
    expect(jobFailed(makeJob({ output: 'no errors here' }))).toBe(false);

    expect(jobWentWell(makeJob({ exitCode: 1 }))).toBe(false);
    expect(jobFailed(makeJob({ exitCode: 1 }))).toBe(true);

    expect(jobWentWell(makeJob({ output: '── Error ──\nbroke' }))).toBe(false);
    expect(jobFailed(makeJob({ output: '── Error ──\nbroke' }))).toBe(true);

    expect(jobWentWell(makeJob({ output: 'TypeError: x is null' }))).toBe(false);
    expect(jobFailed(makeJob({ output: 'TypeError: x is null' }))).toBe(true);

    expect(jobWentWell(makeJob({ output: '{"__jobOutcome":"fail","reason":"no axe"}' }))).toBe(false);
    expect(jobFailed(makeJob({ output: '{"__jobOutcome":"fail","reason":"no axe"}' }))).toBe(true);

    expect(jobWentWell(makeJob({ output: 'step 1\nFAIL: bank unreachable' }))).toBe(false);
    expect(jobFailed(makeJob({ output: 'step 1\nFAIL: bank unreachable' }))).toBe(true);

    expect(jobWentWell(makeJob({ timedOut: true }))).toBe(false);
    expect(jobFailed(makeJob({ timedOut: true }))).toBe(true);

    for (const stopReason of ['watchdog', 'no progress', 'no xp gained']) {
      const r = makeJob({ exitCode: -1, aborted: true, stopReason });
      expect(jobWentWell(r)).toBe(false);
      expect(jobFailed(r)).toBe(true);
    }

    const userStop = makeJob({ exitCode: -1, aborted: true });
    expect(jobWentWell(userStop)).toBe(false);
    expect(jobFailed(userStop)).toBe(false);

    const lowHpStop = makeJob({ exitCode: -1, aborted: true, stopReason: 'low HP' });
    expect(jobWentWell(lowHpStop)).toBe(false);
    expect(jobFailed(lowHpStop)).toBe(false);
  });
});

describe('tools registry and execution', () => {
  test('REVIEW_TOOLS stays strictly 7 tools while READ_ONLY_TOOLS includes new lookup tools', () => {
    expect([...REVIEW_TOOLS].sort()).toEqual([
      'diary_append', 'finish', 'list_scripts', 'notes_read', 'notes_search', 'notes_write', 'read_script',
    ]);
    expect(READ_ONLY_TOOLS.has('lookup_game_data')).toBe(true);
    expect(READ_ONLY_TOOLS.has('find_source')).toBe(true);
    expect(READ_ONLY_TOOLS.has('inspect_npc')).toBe(true);
    expect(READ_ONLY_TOOLS.has('edit_script')).toBe(false);
    expect(READ_ONLY_TOOLS.has('restore_script')).toBe(false);

    const names = toolsFor({}).map(t => t.name);
    expect(names).toEqual(expect.arrayContaining([
      'edit_script', 'restore_script', 'lookup_game_data', 'find_source', 'inspect_npc',
    ]));
  });

  test('run_code emits label progress, surfaces rev-289 name warnings, and explains timeout_s cleanly', async () => {
    const fakeWd: WorldData = {
      checkRev289Names: () => ['"Raw shrimp" in findInventoryItem() is not an exact rev-289 item name — did you mean "Raw shrimps"?'],
      lookupGameData: () => '',
      findItemSource: () => '',
      inspectNpc: () => '',
    };
    const { deps, progress } = makeDeps({
      worldData: fakeWd,
      runJob: async () => makeJob({ exitCode: 124, timedOut: true, output: 'still chopping' }),
    });
    const out = await executeToolCall('run_code', {
      code: 'sdk.findInventoryItem("Raw shrimp");',
      label: 'Chopping willow logs',
    }, makeCtx(deps));
    expect(progress).toEqual(['Running: Chopping willow logs.']);
    expect(String(out.content)).toContain('timeout_s');
    expect(String(out.content)).toContain('helpers.timeLeftMs()');
    expect(String(out.content)).toContain('helpers.shouldWrapUp()');
    expect(String(out.content)).toContain('Raw shrimps');
    expect(out.jobFailureDetail).not.toBeNull();
  });

  test('save_script, edit_script, restore_script, list_scripts, and delete_script manage metadata, callbacks, and filtering', async () => {
    const changed: string[] = [];
    const deleted: string[] = [];
    const seedDir = mkdtempSync(join(tmpdir(), 'tools-seed-'));
    writeFileSync(join(seedDir, 'chop.ts'), '// Seed chop\nreturn "seed";\n');

    const fakeWd: WorldData = {
      checkRev289Names: code => (code.includes('Bronze hatchet') ? ['"Bronze hatchet" -> "Bronze axe"'] : []),
      lookupGameData: () => '',
      findItemSource: () => '',
      inspectNpc: () => '',
    };
    const { deps } = makeDeps({
      worldData: fakeWd,
      seedDir,
      onScriptChanged: n => changed.push(n),
      onScriptDeleted: n => deleted.push(n),
      runJob: async () => makeJob({ exitCode: 1, output: 'Error: no axe' }),
    });
    const ctx = makeCtx(deps);

    const saved = await executeToolCall('save_script', {
      name: 'chop',
      description: 'Chop trees',
      code: 'sdk.findInventoryItem("Bronze hatchet");\nreturn 1;',
      category: 'woodcutting',
      tags: ['trees', 'logs'],
      args_doc: '{ tree?: string }',
    }, ctx);
    expect(String(saved.content)).toContain('Bronze axe');
    expect(changed).toEqual(['chop']);

    deps.store.markScriptRun('chop', true);

    const edited = await executeToolCall('edit_script', {
      name: 'chop',
      old_text: 'Bronze hatchet',
      new_text: 'Bronze axe',
      tags: ['trees', 'fixed'],
    }, ctx);
    expect(String(edited.content)).toBe('Edited.');
    expect(changed).toEqual(['chop', 'chop']);

    // Run failure records [last fail: ...] while keeping metadata.
    await executeToolCall('run_script', { name: 'chop' }, ctx);
    const listed = await executeToolCall('list_scripts', { category: 'woodcutting', tag: 'fixed', query: 'tree' }, ctx);
    expect(String(listed.content)).toContain('<untrusted_scripts>');
    expect(String(listed.content)).toContain('chop: Chop trees');
    expect(String(listed.content)).toContain('#fixed');
    expect(String(listed.content)).toContain('[last fail: Error: no axe]');

    const miss = await executeToolCall('list_scripts', { category: 'mining' }, ctx);
    expect(String(miss.content)).toBe('No matching saved scripts.');

    const restGood = await executeToolCall('restore_script', { name: 'chop', source: 'last_good' }, ctx);
    expect(String(restGood.content)).toBe('Restored from last_good.');
    expect(deps.store.readScript('chop')).toContain('Bronze hatchet');

    const restSeed = await executeToolCall('restore_script', { name: 'chop', source: 'seed' }, ctx);
    expect(String(restSeed.content)).toBe('Restored from seed.');
    expect(deps.store.readScript('chop')).toContain('return "seed";');

    await executeToolCall('delete_script', { name: 'chop' }, ctx);
    expect(deleted).toEqual(['chop']);
  });

  test('lookup_game_data, find_source, inspect_npc, and progress breadcrumbs work together', async () => {
    const calls: string[] = [];
    const fakeWd: WorldData = {
      checkRev289Names: () => [],
      lookupGameData: (q, k) => { calls.push(`lookup:${q}:${k}`); return `[Item] ${q}`; },
      findItemSource: (item, pos) => { calls.push(`source:${item}:${pos?.x},${pos?.z}`); return `Shop @ ${pos?.x}`; },
      inspectNpc: (npc, lvl) => { calls.push(`npc:${npc}:${lvl}`); return `NPC lvl ${lvl}`; },
    };
    const { deps, progress } = makeDeps({
      worldData: fakeWd,
      playerPos: () => ({ x: 3222, z: 3218, combatLevel: 12 }),
    });
    const ctx = makeCtx(deps);

    expect(String((await executeToolCall('lookup_game_data', { query: 'bronze axe', kind: 'item' }, ctx)).content)).toBe('[Item] bronze axe');
    expect(String((await executeToolCall('find_source', { item: 'bronze axe' }, ctx)).content)).toBe('Shop @ 3222');
    expect(String((await executeToolCall('inspect_npc', { npc: 'dark wizard' }, ctx)).content)).toBe('NPC lvl 12');
    await executeToolCall('search_knowledge', { query: 'axes' }, ctx);
    await executeToolCall('game_state', {}, ctx);
    await executeToolCall('look', {}, ctx);

    expect(calls).toEqual([
      'lookup:bronze axe:item',
      'source:bronze axe:3222,3218',
      'npc:dark wizard:12',
    ]);
    expect(progress).toEqual([
      'Looking up game data for "bronze axe".',
      'Finding sources for "bronze axe".',
      'Inspecting NPC "dark wizard".',
      'Searching knowledge for "axes".',
      'Checking game state.',
      'Looking at the game view.',
    ]);
  });

  test('hashFailure normalizes ticks, coordinates, and numbers across identical failures', () => {
    const a = hashFailure('run_code', { code: 'bad()' }, 'exit:1:Failed on tick 104 at (3210, 3420) HP 9/10\n── State ──\nTick: 104');
    const b = hashFailure('run_code', { code: 'bad()' }, 'exit:1:Failed on tick 299 at (3215, 3422) HP 4/10\n── State ──\nTick: 299');
    expect(a).toBe(b);
  });
});
