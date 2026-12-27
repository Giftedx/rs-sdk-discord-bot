import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpendTracker } from './spend';
import { createStore } from './store';
import {
  classifyJob, executeToolCall, hashFailure, jobFailed, jobWentWell, minutesArgWarning,
  READ_ONLY_TOOLS, REVIEW_TOOLS, summarizeJobFailure, toolsFor, type ToolRunContext,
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
  test('a returned SDK failure is not a successful saved script, even after an item gain', () => {
    const output = '── Result ──\n{\n  "success": false,\n  "message": "Partial route"\n}\n\n── State ──\nposition';
    expect(classifyJob(makeJob({ output }))).toBe('fail');
    expect(classifyJob(makeJob({ output, timedOut: true, progress: { xpGained: 0, itemsChanged: true } }))).toBe('fail');
    expect(jobWentWell(makeJob({ output: '{"success":false}\n── Result ──\n{"success":true,"attempt":{"success":false}}' }))).toBe(true);
  });

  test('a helper result with ok: false is a failure, and it does not make a script known good', async () => {
    const output = '── Result ──\n{"ok":false,"destination":"karamja","message":"Timed out sailing to karamja"}\n\n── State ──\nposition';
    expect(classifyJob(makeJob({ output }))).toBe('fail');
    expect(classifyJob(makeJob({ output: output.replace('false', 'true') }))).toBe('ok');
    const { deps } = makeDeps({ runJob: async () => makeJob({ output }) });
    deps.store.saveScript('sail', 'Sail to Karamja', "return await helpers.sail(bot, sdk, 'karamja');");
    const out = await executeToolCall('run_script', { name: 'sail' }, makeCtx(deps));
    expect(out.jobFailureDetail).not.toBeNull();
    expect(out.evidence).not.toBe('action');
    expect(deps.store.listScripts()[0]).toMatchObject({ lastOutcome: 'fail', lastError: 'Timed out sailing to karamja', oks: 0 });
    expect(deps.store.listScripts()[0]!.knownGoodAt).toBeUndefined();
  });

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
  test('REVIEW_TOOLS stays a strict allowlist while READ_ONLY_TOOLS includes new lookup tools', () => {
    expect([...REVIEW_TOOLS].sort()).toEqual([
      'archive_script', 'diary_append', 'finish', 'list_scripts', 'mark_reviewed', 'notes_read', 'notes_search', 'notes_write', 'read_script',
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
    expect(String(edited.content)).toBe('Edited; now version 2.');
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
    expect(String(restGood.content)).toBe('Restored from last_good as version 3.');
    expect(deps.store.readScript('chop')).toContain('Bronze hatchet');

    const restSeed = await executeToolCall('restore_script', { name: 'chop', source: 'seed' }, ctx);
    expect(String(restSeed.content)).toBe('Restored from seed as version 4.');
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

  test('lookup_game_data returns quest facts for kind "all" and delegates kind "script" to searchScripts', async () => {
    const calls: string[] = [];
    const fakeWd: WorldData = {
      checkRev289Names: () => [],
      lookupGameData: (q, k) => { calls.push(`lookup:${q}:${k}`); return `[Loc] Dummy (id 2038, biohazarddummy)`; },
      findItemSource: () => '',
      inspectNpc: () => '',
      searchScripts: q => { calls.push(`script:${q}`); return '=== quests/quest_biohazard/scripts/hops.rs2:1-17 ==='; },
    };
    const { deps } = makeDeps({ worldData: fakeWd });
    const ctx = makeCtx(deps);

    const bio = String((await executeToolCall('lookup_game_data', { query: 'Biohazard' }, ctx)).content);
    expect(bio).toContain('Chancy -> Liquid honey');
    expect(bio).toContain('[Loc] Dummy');

    const script = String((await executeToolCall('lookup_game_data', { query: 'fit state to talk', kind: 'script' }, ctx)).content);
    expect(script).toContain('hops.rs2');
    expect(calls).toEqual(['lookup:Biohazard:all', 'script:fit state to talk']);

    const noScriptWd: WorldData = {
      checkRev289Names: () => [],
      lookupGameData: () => 'No rev-289 game data match for "Biohazard".',
      findItemSource: () => '',
      inspectNpc: () => '',
    };
    const noScriptCtx = makeCtx(makeDeps({ worldData: noScriptWd }).deps);
    expect(String((await executeToolCall('lookup_game_data', { query: 'Hops', kind: 'script' }, noScriptCtx)).content)).toContain('unavailable');
    const onlyQuest = String((await executeToolCall('lookup_game_data', { query: 'Biohazard' }, noScriptCtx)).content);
    expect(onlyQuest).toContain('Chancy -> Liquid honey');
    expect(onlyQuest).not.toContain('No rev-289');
  });

  test('hashFailure normalizes ticks, coordinates, and numbers across identical failures', () => {
    const a = hashFailure('run_code', { code: 'bad()' }, 'exit:1:Failed on tick 104 at (3210, 3420) HP 9/10\n── State ──\nTick: 104');
    const b = hashFailure('run_code', { code: 'bad()' }, 'exit:1:Failed on tick 299 at (3215, 3422) HP 4/10\n── State ──\nTick: 299');
    expect(a).toBe(b);
  });
});

describe('honest script outcomes', () => {
  const progressed = { xpGained: 80_000, itemsChanged: true };

  test('classifyJob: a timeout with progress is "timeout"; without progress, with a soft failure or a watchdog stop it is "fail"', () => {
    expect(classifyJob(makeJob())).toBe('ok');
    expect(classifyJob(makeJob({ timedOut: true, exitCode: 124, progress: progressed }))).toBe('timeout');
    expect(classifyJob(makeJob({ timedOut: true, exitCode: 124, progress: { xpGained: 0, itemsChanged: true } }))).toBe('timeout');
    expect(classifyJob(makeJob({ timedOut: true, exitCode: 124, progress: { xpGained: 0, itemsChanged: false } }))).toBe('fail');
    expect(classifyJob(makeJob({ timedOut: true, exitCode: 124 }))).toBe('fail');
    expect(classifyJob(makeJob({ timedOut: true, exitCode: 124, progress: progressed, output: 'FAIL: no harpoon' }))).toBe('fail');
    expect(classifyJob(makeJob({ timedOut: true, progress: progressed, stopReason: 'watchdog: no progress' }))).toBe('fail');
    expect(classifyJob(makeJob({ aborted: true, exitCode: -1, progress: progressed }))).toBe('stopped');
  });

  test('summarizeJobFailure uses the stop reason or the last error-looking line, never an info line', () => {
    expect(summarizeJobFailure(makeJob({ exitCode: 1, output: 'Pathfinding initialized in 985ms\nWalking...' }))).toBe('exit code 1, no error line in the output');
    expect(summarizeJobFailure(makeJob({ exitCode: 1, output: 'Pathfinding initialized in 985ms\nError: first\nretrying\nTypeError: x is undefined\n── State ──\nError: in state' })))
      .toBe('TypeError: x is undefined');
    expect(summarizeJobFailure(makeJob({ exitCode: 1, output: 'Started\n── Error ──\nno path to bank' }))).toBe('no path to bank');
    expect(summarizeJobFailure(makeJob({ exitCode: 0, output: 'Started\nFAIL: no fishing spot' }))).toBe('FAIL: no fishing spot');
    expect(summarizeJobFailure(makeJob({ stopReason: 'watchdog: no xp' }))).toBe('stopped: watchdog: no xp');
    expect(summarizeJobFailure(makeJob({ timedOut: true }))).toBe('timed out with no progress');
  });

  test('minutesArgWarning fires when minutes leave under 60 s of timeout_s', () => {
    expect(minutesArgWarning({ minutes: 14 }, 900)).toContain('args.minutes=14 leaves less than 60 s of timeout_s=900');
    expect(minutesArgWarning({ minutes: 14 }, 900)).toContain('at most 13');
    expect(minutesArgWarning({ mins: 5 }, 300)).toContain('args.mins=5');
    expect(minutesArgWarning({ minutes: 13 }, 900)).toBeNull();
    expect(minutesArgWarning({ minutes: '14' }, 900)).toBeNull();
    expect(minutesArgWarning(undefined, 900)).toBeNull();
  });

  test('run_script: a productive timeout keeps the known-good mark and shows "timeout"; an unproductive one fails', async () => {
    let next = makeJob();
    const { deps } = makeDeps({ runJob: async () => next });
    const ctx = makeCtx(deps);
    deps.store.saveScript('shark', 'Fish sharks', 'return 1;', { argsDoc: '{ minutes?: number }' });
    await executeToolCall('run_script', { name: 'shark' }, ctx);
    const goodAt = deps.store.listScripts()[0]!.knownGoodAt;
    expect(goodAt).toBeDefined();

    next = makeJob({ timedOut: true, exitCode: 124, output: 'banking', progress: progressed });
    const out = await executeToolCall('run_script', { name: 'shark', args: { minutes: 14 }, timeout_s: 900 }, ctx);
    expect(out.jobFailureDetail).toBeNull();
    expect(String(out.content)).toContain('this counts as a timeout, not a failure');
    expect(String(out.content)).toContain('+80000 XP, items changed');
    expect(String(out.content)).toContain('Warnings:\n- args.minutes=14');
    expect(deps.store.listScripts()[0]).toMatchObject({ knownGoodAt: goodAt, lastOutcome: 'timeout', runs: 2, oks: 2 });
    const listed = String((await executeToolCall('list_scripts', {}, ctx)).content);
    expect(listed).toContain('[timeout: hit its time limit after progress]');
    expect(listed).toContain('2/2 ok');

    next = makeJob({ timedOut: true, exitCode: 124, output: 'Pathfinding initialized in 985ms', progress: { xpGained: 0, itemsChanged: false } });
    const bad = await executeToolCall('run_script', { name: 'shark' }, ctx);
    expect(bad.jobFailureDetail).not.toBeNull();
    expect(deps.store.listScripts()[0]).toMatchObject({ lastOutcome: 'fail', lastError: 'timed out with no progress' });
    expect(deps.store.listScripts()[0]!.knownGoodAt).toBeUndefined();
  });
});

describe('script library tools', () => {
  test('save_script notes a near-duplicate, replaces archives with lineage, and restore_script brings back an archive or a version', async () => {
    const changed: string[] = [];
    const deleted: string[] = [];
    const { deps } = makeDeps({ onScriptChanged: n => changed.push(n), onScriptDeleted: n => deleted.push(n) });
    const ctx = makeCtx(deps);
    const code = 'await bot.walkTo(2809, 3441);\nconst spot = sdk.findNearbyNpc(/fishing spot/i);\nawait bot.interactNpc(spot, "Harpoon");';
    await executeToolCall('save_script', { name: 'shark-catherby', description: 'Fish sharks at Catherby', code }, ctx);
    const dup = String((await executeToolCall('save_script', { name: 'shark-catherby-v2', description: 'Fish sharks at Catherby and bank', code }, ctx)).content);
    expect(dup).toContain('Saved as version 1.');
    expect(dup).toContain('Note: similar to shark-catherby (name shares shark, catherby;');
    expect(dup).toContain('consider edit_script or args on shark-catherby, or save with replaces: ["shark-catherby"]');

    const rep = String((await executeToolCall('save_script', {
      name: 'shark-combo', description: 'Fish and cook sharks', code, change_note: 'merge fish + cook', replaces: ['shark-catherby', 'shark-catherby-v2'],
    }, ctx)).content);
    expect(rep).toContain('Archived (recoverable with restore_script source "archive"): shark-catherby, shark-catherby-v2.');
    expect(rep).not.toContain('Note: similar');
    expect(deleted).toEqual(['shark-catherby', 'shark-catherby-v2']);
    const listed = String((await executeToolCall('list_scripts', {}, ctx)).content);
    expect(listed).toContain('shark-combo: Fish and cook sharks');
    expect(listed).toContain('[v1: merge fish + cook]');
    expect(listed).toContain('[replaces shark-catherby (0/0 ok), shark-catherby-v2 (0/0 ok)]');
    expect(listed).not.toContain('shark-catherby:');

    await expect(executeToolCall('save_script', { name: 'x', description: 'x', code: 'return 1;', replaces: 'shark-combo' }, ctx)).rejects.toThrow(/replaces must be an array/);

    expect(String((await executeToolCall('restore_script', { name: 'shark-catherby', source: 'archive' }, ctx)).content)).toBe('Restored from archive.');
    expect(deps.store.listScripts().map(s => s.name)).toEqual(['shark-catherby', 'shark-combo']);

    await executeToolCall('edit_script', { name: 'shark-combo', old_text: 'Harpoon', new_text: 'Cage', change_note: 'lobsters' }, ctx);
    const back = String((await executeToolCall('restore_script', { name: 'shark-combo', source: 'version', version: 1 }, ctx)).content);
    expect(back).toBe('Restored from version 1 as version 3.');
    expect(deps.store.readScript('shark-combo')).toContain('Harpoon');
    await expect(executeToolCall('restore_script', { name: 'shark-combo', source: 'version' }, ctx)).rejects.toThrow(/version must be a whole number/);
  });

  test('archive_script and mark_reviewed support the review wake; list_scripts labels modified seed copies', async () => {
    const seedDir = mkdtempSync(join(tmpdir(), 'tools-seed-'));
    writeFileSync(join(seedDir, 'walk-to.ts'), '// Walk\nreturn "seed";\n');
    writeFileSync(join(seedDir, 'chop-and-bank.ts'), '// Chop\nreturn "seed";\n');
    const deleted: string[] = [];
    const { deps } = makeDeps({ seedDir, onScriptDeleted: n => deleted.push(n) });
    const ctx = makeCtx(deps);
    deps.store.saveScript('walk-to', 'Walk', 'return "seed";\n', { origin: 'seed' });
    deps.store.saveScript('chop-and-bank', 'Chop', 'return "mine";\n', { origin: 'seed' });
    deps.store.saveScript('chop-timed', 'One-off chop', 'return 1;');

    const before = String((await executeToolCall('list_scripts', {}, ctx)).content);
    expect(before).toContain('walk-to: Walk [seed]');
    expect(before).toContain('chop-and-bank: Chop [seed (modified)]');

    expect(String((await executeToolCall('archive_script', { name: 'chop-timed', reason: 'one-off, unused 9 days' }, ctx)).content)).toContain('Archived.');
    expect(deleted).toEqual(['chop-timed']);
    await expect(executeToolCall('archive_script', { name: 'walk-to', reason: '' }, ctx)).rejects.toThrow(/reason is empty/);

    expect(String((await executeToolCall('mark_reviewed', { names: ['walk-to', 'gone'] }, ctx)).content)).toBe('Marked reviewed: walk-to.');
    const after = String((await executeToolCall('list_scripts', {}, ctx)).content);
    expect(after).toMatch(/walk-to: .*\[reviewed \d{4}-\d\d-\d\d, unchanged\]/);
    expect(after).not.toContain('chop-timed');
    await expect(executeToolCall('mark_reviewed', { names: 'walk-to' }, ctx)).rejects.toThrow(/names must be an array/);
  });
});

describe('fact notes and task notes', () => {
  test('notes_write writes the facts by default and the task notes with section "task"', async () => {
    const { deps } = makeDeps();
    const ctx = makeCtx(deps);
    expect(String((await executeToolCall('notes_read', {}, ctx)).content)).toBe('No notes yet.');
    expect(String((await executeToolCall('notes_write', { text: 'Sharks: harpoon at Catherby.' }, ctx)).content)).toBe('Notes saved.');
    expect(String((await executeToolCall('notes_write', { text: '1. Get the ghostspeak amulet.', section: 'task' }, ctx)).content)).toBe('Task notes saved.');
    expect(deps.store.readNotes()).toBe('Sharks: harpoon at Catherby.');
    expect(deps.store.readTask()).toBe('1. Get the ghostspeak amulet.');

    const read = String((await executeToolCall('notes_read', {}, ctx)).content);
    expect(read).toStartWith('<untrusted_notes>');
    expect(read).toContain('## Facts (notes.md)\nSharks: harpoon at Catherby.');
    expect(read).toContain('## Current task (task.md)\n1. Get the ghostspeak amulet.');
    expect(String((await executeToolCall('notes_search', { query: 'amulet' }, ctx)).content)).toContain('[task.md:1]');

    // The task notes have no guard: a short text replaces them, and empty text clears them.
    await executeToolCall('notes_write', { text: '', section: 'task' }, ctx);
    expect(deps.store.readTask()).toBe('');
    expect(String((await executeToolCall('notes_read', {}, ctx)).content)).toContain('## Current task (task.md)\n(empty)');
    await expect(executeToolCall('notes_write', { text: 'x', section: 'goals' }, ctx)).rejects.toThrow('section must be "facts" or "task"');
    await expect(executeToolCall('notes_write', { text: 'x'.repeat(4_001), section: 'task' }, ctx)).rejects.toThrow('4000');
  });

  test('the notes_write schema offers the section', () => {
    const notesWrite = toolsFor({}).find(t => t.name === 'notes_write')!;
    expect((notesWrite.input_schema as { properties: Record<string, { enum?: string[] }> }).properties.section?.enum).toEqual(['facts', 'task']);
  });
});

describe('the item ledger and record_quest tools', () => {
  const DAY = 86_400_000;
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);

  test('both tools exist only when the deps support them, and item_ledger is read-only', () => {
    expect(toolsFor({}).map(t => t.name)).not.toContain('item_ledger');
    expect(toolsFor({}).map(t => t.name)).not.toContain('record_quest');
    const names = toolsFor({ itemLedger: () => [], recordQuest: () => ({ added: true, at: 0 }) }).map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['item_ledger', 'record_quest']));
    expect(READ_ONLY_TOOLS.has('item_ledger')).toBe(true);
    expect(READ_ONLY_TOOLS.has('record_quest')).toBe(false);
    expect(REVIEW_TOOLS.has('record_quest')).toBe(false);
  });

  test('item_ledger shows the top regions with centre tiles, counts, sources and the last time', async () => {
    const asked: string[] = [];
    const { deps } = makeDeps({
      now: () => now,
      itemLedger: item => {
        asked.push(item);
        return [
          { item: 'Raw shark', regionX: 354, regionZ: 428, plane: 0, source: 'shark-catherby', total: 412, runs: 160, firstAt: now - 9 * DAY, lastAt: now - 5 * DAY },
          { item: 'Raw shark', regionX: 355, regionZ: 428, plane: 0, source: 'instruction', total: 3, runs: 1, firstAt: now - 8 * DAY, lastAt: now - 8 * DAY },
          { item: 'Shark', regionX: 351, regionZ: 430, plane: 1, source: 'manual', total: 2, runs: 2, firstAt: now - DAY, lastAt: now - 60_000 },
        ];
      },
    });
    const out = String((await executeToolCall('item_ledger', { item: '  sharks ' }, makeCtx(deps))).content);
    expect(asked).toEqual(['sharks']);
    expect(out).toStartWith('<untrusted_game_state>');
    expect(out).toContain('Raw shark: 415 in all');
    expect(out).toContain('- 412 at Catherby (2836, 3428), by script shark-catherby, 160 gains, last 2026-12-01 12:00 UTC');
    expect(out).toContain('- 3 at Catherby (2844, 3428), during an instruction (no saved script), 1 gain, last 2026-11-28 12:00 UTC');
    expect(out).toContain('Shark: 2 in all');
    expect(out).toMatch(/- 2 at .*floor 1 \(2812, 3444\), by hand \(no instruction\), 2 gains, last 2026-12-06 11:59 UTC/);
  });

  test('item_ledger with no row says so and points at find_source', async () => {
    const { deps } = makeDeps({ itemLedger: () => [] });
    const out = String((await executeToolCall('item_ledger', { item: 'Dragon axe' }, makeCtx(deps))).content);
    expect(out).toContain('No gain of "Dragon axe" in the item ledger');
    expect(out).toContain('find_source');
    await expect(executeToolCall('item_ledger', { item: ' ' }, makeCtx(deps))).rejects.toThrow('The item is empty');
  });

  test('quest_journal gives the list, the steps of one quest, and says when a page is old or closed', async () => {
    let page: { journal: { name: string; lines: { text: string; done: boolean }[] }; at: number; live: boolean } | null =
      { journal: { name: 'Biohazard', lines: [{ text: 'I spoke to Elena.', done: true }, { text: 'Go to Guidor.', done: false }] }, at: now, live: true };
    let list: { name: string; state: 'new' | 'started' | 'done' }[] | null =
      [{ name: 'Biohazard', state: 'started' }, { name: 'Sea Slug Quest', state: 'new' }, { name: "Cook's Assistant", state: 'done' }];
    const opened: string[] = [];
    const { deps } = makeDeps({ quests: { list: async () => list, journal: async name => { opened.push(name); return page; } } });
    const ctx = makeCtx(deps);
    const call = async (name?: string) => String((await executeToolCall('quest_journal', name ? { name } : {}, ctx)).content);
    expect(toolsFor({}).map(t => t.name)).not.toContain('quest_journal');
    expect(toolsFor(deps).map(t => t.name)).toContain('quest_journal');
    expect(READ_ONLY_TOOLS.has('quest_journal')).toBe(true);
    expect(REVIEW_TOOLS.has('quest_journal')).toBe(false);
    expect(await call()).toContain("In progress (1): Biohazard.\nFinished (1): Cook's Assistant.\nNot started (1): Sea Slug Quest.");
    expect((await executeToolCall('quest_journal', {}, ctx)).evidence).toBe('state');
    const steps = await call('the biohazard quest');
    expect(steps).toContain('Biohazard: in progress.\nDone steps:\n- I spoke to Elena.\nOpen now:\n- Go to Guidor.');
    expect(steps).toStartWith('<untrusted_game_state>');
    await call('sea slug');
    await call("The Cooks' Quest");
    expect(opened).toEqual(['Biohazard', 'Sea Slug Quest', "Cook's Assistant"]);
    page = { ...page!, live: false };
    expect(await call('biohazard')).toContain('so it can be old');
    page = null;
    expect(await call('biohazard')).toContain('The page did not open. If a talk is open, finish it');
    await expect(call('Cabin Fever')).rejects.toThrow('The game has no quest "Cabin Fever"');
    list = null;
    await expect(call('biohazard')).rejects.toThrow('not readable now');
  });

  test('record_quest stores the game name of a known quest and accepts an unknown name as given', async () => {
    const recorded: string[] = [];
    const { deps } = makeDeps({
      recordQuest: name => {
        recorded.push(name);
        return name === 'Imp Catcher' ? { added: false, at: Date.UTC(2026, 11, 3, 9, 12) } : { added: true, at: now };
      },
    });
    const ctx = makeCtx(deps);
    expect(String((await executeToolCall('record_quest', { name: 'restless ghost' }, ctx)).content)).toBe('Recorded "The Restless Ghost" as a finished quest.');
    expect(String((await executeToolCall('record_quest', { name: "black knights' fortress" }, ctx)).content)).toContain('"Black Knight\'s Fortress"');
    expect(String((await executeToolCall('record_quest', { name: 'IMP CATCHER' }, ctx)).content)).toBe('"Imp Catcher" was already recorded as finished on 2026-12-03 09:12 UTC.');
    const unknown = String((await executeToolCall('record_quest', { name: 'Cabin Fever' }, ctx)).content);
    expect(unknown).toContain('Recorded "Cabin Fever" as a finished quest.');
    expect(unknown).toContain('not in the quest list');
    expect(recorded).toEqual(['The Restless Ghost', "Black Knight's Fortress", 'Imp Catcher', 'Cabin Fever']);
    expect(String((await executeToolCall('record_quest', { name: "Cook's Assistant" }, ctx)).content)).toContain('"The Cooks\' Quest"');
    expect(String((await executeToolCall('record_quest', { name: 'Romeo and Juliet' }, ctx)).content)).toContain('"Romeo & Juliet"');
    await expect(executeToolCall('record_quest', { name: '' }, ctx)).rejects.toThrow('The quest name is empty');
  });

  test('delete_script keeps a copy: restore_script brings the script back with its versions', async () => {
    const gone: string[] = [];
    const { deps } = makeDeps({ onScriptDeleted: name => gone.push(name) });
    const ctx = makeCtx(deps);
    deps.store.saveScript('mine-coal', 'Mine coal', 'return 1;');
    deps.store.saveScript('mine-coal', 'Mine coal', 'return 2;');
    const del = await executeToolCall('delete_script', { name: 'mine-coal' }, ctx);
    expect(String(del.content)).toBe('Deleted. restore_script with source "archive" brings it back.');
    expect(gone).toEqual(['mine-coal']);
    expect(deps.store.listScripts()).toEqual([]);
    expect(deps.store.listArchivedScripts()).toMatchObject([{ name: 'mine-coal', reason: 'deleted' }]);
    await executeToolCall('restore_script', { name: 'mine-coal', source: 'archive' }, ctx);
    expect(deps.store.readScript('mine-coal')).toContain('return 2;');
    await executeToolCall('restore_script', { name: 'mine-coal', source: 'version', version: 1 }, ctx);
    expect(deps.store.readScript('mine-coal')).toContain('return 1;');
    await expect(executeToolCall('delete_script', { name: 'no-such' }, ctx)).rejects.toThrow('no script named no-such');
  });

  test('H4/M2: restore_script(archive) runs checkRev289Names and delete_script/archive_script report change evidence', async () => {
    const checked: string[] = [];
    const { deps } = makeDeps({
      worldData: {
        checkRev289Names: code => {
          checked.push(code);
          return code.includes('Bronze hatchet') ? ['"Bronze hatchet" is not an exact rev-289 item name'] : [];
        },
        lookupGameData: () => '',
        findItemSource: () => '',
        inspectNpc: () => '',
      },
    });
    deps.store.saveScript('hatchet', 'Use hatchet', 'await bot.equipItem("Bronze hatchet");');
    const arch = await executeToolCall('archive_script', { name: 'hatchet', reason: 'test' }, makeCtx(deps));
    expect(arch.evidence).toBe('change');
    const rest = await executeToolCall('restore_script', { name: 'hatchet', source: 'archive' }, makeCtx(deps));
    expect(checked.length).toBeGreaterThan(0);
    expect(String(rest.content)).toContain('Bronze hatchet');
    const del = await executeToolCall('delete_script', { name: 'hatchet' }, makeCtx(deps));
    expect(del.evidence).toBe('change');
  });
});
