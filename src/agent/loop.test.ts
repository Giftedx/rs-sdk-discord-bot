import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobWentWell, parseMaxJobMin, pruneOldToolResults, REVIEW_TEXT, runInstruction, type AgentDeps } from './loop';
import { createStore } from './store';
import { createSpendTracker } from './spend';

type Block = { type: string; [k: string]: unknown };

function reply(content: Block[], stop = 'tool_use') {
  return { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop,
    usage: { input_tokens: 1000, output_tokens: 100 } } as never;
}

function deps(replies: unknown[], over: Partial<AgentDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-'));
  const calls: unknown[] = [];
  const jobs: string[] = [];
  const d: AgentDeps = {
    model: 'claude-opus-5-5',
    effort: 'medium',
    callModel: async params => { calls.push(structuredClone(params)); return replies.shift() as never; },
    runJob: async code => { jobs.push(code); return { exitCode: 0, output: 'chopped', timedOut: false, aborted: false, durationMs: 1000 }; },
    store: createStore(dir),
    knowledge: [],
    apiReference: 'API',
    gameState: () => 'HP 10/10',
    frame: async () => new Uint8Array([1, 2, 3]),
    spend: createSpendTracker(join(dir, 'spend.json'), 100),
    maxTurns: 10,
    maxInstructionUsd: 5,
    onProgress: () => {},
    ...over,
  };
  return { d, calls, jobs };
}

describe('runInstruction', () => {
  test('runs code, then finishes with a summary', async () => {
    const { d, calls, jobs } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'run_code', input: { code: 'await bot.chopTree();' } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'finish', input: { summary: 'Chopped a tree.' } }]),
    ]);
    const r = await runInstruction(d, 'chop a tree', 'alice', new AbortController().signal);
    expect(r.stopReason).toBe('finished');
    expect(r.summary).toBe('Chopped a tree.');
    expect(jobs).toEqual(['await bot.chopTree();']);
    const second = calls[1] as { messages: { role: string; content: unknown }[] };
    const last = second.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(JSON.stringify(last.content)).toContain('chopped');
    expect(r.usd).toBeGreaterThan(0);
  });

  test('a reply cut off at max_tokens does not run its last tool call', async () => {
    const { d, calls, jobs } = deps([
      reply([
        { type: 'tool_use', id: 't1', name: 'game_state', input: {} },
        { type: 'tool_use', id: 't2', name: 'save_script', input: { name: 'fish', description: 'd', code: 'await bot.fi' } },
      ], 'max_tokens'),
      reply([{ type: 'tool_use', id: 't3', name: 'finish', input: { summary: 's' } }]),
    ]);
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.stopReason).toBe('finished');
    expect(jobs).toEqual([]);
    expect(d.store.listScripts()).toEqual([]);
    const results = (calls[1] as { messages: { content: { tool_use_id: string; is_error?: boolean; content: unknown }[] }[] }).messages.at(-1)!.content;
    expect(results.find(x => x.tool_use_id === 't1')!.is_error).toBeUndefined();
    const cut = results.find(x => x.tool_use_id === 't2')!;
    expect(cut.is_error).toBe(true);
    expect(String(cut.content)).toContain('cut off');
  });

  test('a tool error goes back as is_error and the loop goes on', async () => {
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'read_script', input: { name: 'missing' } }]),
      reply([{ type: 'text', text: 'ok' }], 'end_turn'),
    ]);
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.stopReason).toBe('no_tools');
    expect(JSON.stringify((calls[1] as { messages: unknown[] }).messages.at(-1))).toContain('"is_error":true');
  });

  test('stops at the turn cap', async () => {
    const many = Array.from({ length: 5 }, (_, i) => reply([{ type: 'tool_use', id: `t${i}`, name: 'game_state', input: {} }]));
    const { d } = deps(many, { maxTurns: 3 });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.stopReason).toBe('turn_cap');
    expect(r.turns).toBe(3);
  });

  test('stops at the per-instruction spend cap', async () => {
    const many = Array.from({ length: 5 }, (_, i) => reply([{ type: 'tool_use', id: `t${i}`, name: 'game_state', input: {} }]));
    const { d } = deps(many, { maxInstructionUsd: 0.000001 });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.stopReason).toBe('spend_cap');
    expect(r.turns).toBe(1);
  });

  test('an aborted signal stops before the first call', async () => {
    const { d, calls } = deps([]);
    const ac = new AbortController();
    ac.abort();
    const r = await runInstruction(d, 'x', 'bob', ac.signal);
    expect(r.stopReason).toBe('aborted');
    expect(calls.length).toBe(0);
  });

  test('the abort reason picks the summary: user, time limit or restart', async () => {
    const run = async (reason: string) => {
      const ac = new AbortController();
      ac.abort(reason);
      return runInstruction(deps([]).d, 'x', 'bob', ac.signal);
    };
    expect((await run('user')).summary).toBe('Stopped by a user.');
    const t = await run('time_cap');
    expect(t.stopReason).toBe('time_cap');
    expect(t.summary).toMatch(/time limit/);
    expect((await run('shutdown')).summary).toMatch(/restarting/);
  });

  test('look returns an image and keeps the frame', async () => {
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'look', input: {} }]),
      reply([{ type: 'tool_use', id: 't2', name: 'finish', input: { summary: 's' } }]),
    ]);
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.lastFrame).not.toBeNull();
    expect(JSON.stringify((calls[1] as { messages: unknown[] }).messages.at(-1))).toContain('"type":"image"');
  });
});

describe('optional tools and wake kinds', () => {
  const names = (c: unknown) => (c as { tools: { name: string }[] }).tools.map(t => t.name);

  test('optional tools are offered only when deps support them', async () => {
    const plain = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')]);
    await runInstruction(plain.d, 'x', 'bob', new AbortController().signal);
    expect(names(plain.calls[0])).not.toContain('set_timer');
    expect(names(plain.calls[0])).not.toContain('escalate');

    const full = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { setTimer: () => {}, post: () => {}, setGoal: () => {}, escalationModel: 'claude-fable-5-2' });
    await runInstruction(full.d, 'x', 'bob', new AbortController().signal);
    expect(names(full.calls[0])).toEqual(expect.arrayContaining(['set_timer', 'post', 'set_goal', 'escalate']));
  });

  test('set_timer, post and set_goal call their callbacks; bad minutes is an error', async () => {
    const timers: [number, string][] = [];
    const posts: string[] = [];
    const goals: string[] = [];
    const { d, calls } = deps([
      reply([
        { type: 'tool_use', id: 't1', name: 'set_timer', input: { minutes: 30, note: 'check the fishing job' } },
        { type: 'tool_use', id: 't2', name: 'set_timer', input: { minutes: 5000, note: 'too far' } },
        { type: 'tool_use', id: 't3', name: 'post', input: { text: 'Level 10 fishing!' } },
        { type: 'tool_use', id: 't4', name: 'set_goal', input: { text: 'Train fishing to 20' } },
      ]),
      reply([{ type: 'tool_use', id: 't5', name: 'finish', input: { summary: 's' } }]),
    ], { setTimer: (m, n) => { timers.push([m, n]); }, post: t => { posts.push(t); }, setGoal: t => { goals.push(t); } });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.stopReason).toBe('finished');
    expect(timers).toEqual([[30, 'check the fishing job']]);
    expect(posts).toEqual(['Level 10 fishing!']);
    expect(goals).toEqual(['Train fishing to 20']);
    const results = (calls[1] as { messages: { content: { tool_use_id: string; is_error?: boolean }[] }[] }).messages.at(-1)!.content;
    expect(results.find(x => x.tool_use_id === 't2')!.is_error).toBe(true);
    expect(results.find(x => x.tool_use_id === 't1')!.is_error).toBeUndefined();
  });

  test('escalate switches the model once', async () => {
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'escalate', input: { reason: 'stuck' } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'escalate', input: { reason: 'again' } }]),
      reply([{ type: 'tool_use', id: 't3', name: 'finish', input: { summary: 's' } }]),
    ], { escalationModel: 'claude-fable-5-2' });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    const models = calls.map(c => (c as { model: string }).model);
    expect(models).toEqual(['claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-2']);
    expect(r.escalated).toBe(true);
    expect(r.model).toBe('claude-fable-5-2');
    expect(JSON.stringify((calls[2] as { messages: unknown[] }).messages.at(-1))).toContain('already escalated');
  });

  test('a timer wake says so in the first message', async () => {
    const { d, calls } = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')]);
    await runInstruction(d, 'check the job', 'timer', new AbortController().signal, 'timer');
    const first = (calls[0] as { messages: { content: string }[] }).messages[0]!.content;
    expect(first).toContain('A timer that you set fired');
    expect(first).toContain('check the job');
  });

  test('a job stopped by the orchestrator shows the reason', async () => {
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'run_code', input: { code: 'x' } }]),
      reply([{ type: 'text', text: 'ok' }], 'end_turn'),
    ], { runJob: async () => ({ exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: 1, stopReason: 'no progress' }) as never });
    await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(JSON.stringify((calls[1] as { messages: unknown[] }).messages.at(-1))).toContain('Job stopped by the orchestrator: no progress.');
  });
});

describe('context, diary, time cap and escalation from the start', () => {
  const first = (c: unknown) => (c as { messages: { content: string }[] }).messages[0]!.content;

  test('the first message has the personality, the last 10 diary lines and the wake context', async () => {
    const { d, calls } = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { wakeContext: () => 'Queue: 2 waiting. HP 10/10.' });
    for (let i = 0; i < 12; i++) d.store.appendDiary(`day ${i}`);
    await runInstruction(d, 'chop', 'alice', new AbortController().signal);
    const m = first(calls[0]);
    expect(m).toContain('Your personality (fixed):');
    expect(m).toContain('day 11');
    expect(m).toContain('day 2');
    expect(m).not.toContain('day 1\n');
    expect(m).toContain('Context now:\nQueue: 2 waiting. HP 10/10.');
    expect(m.indexOf('Context now')).toBeLessThan(m.indexOf('Instruction from Discord user'));
  });

  test('an instruction gets a knowledge search in its first message; a wake does not', async () => {
    const knowledge = [{ source: 'knowledge/axes.md', text: '## Axes\nNo axe needs a Woodcutting level.' }];
    const a = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { knowledge });
    await runInstruction(a.d, 'check which axe you can use', 'alice', new AbortController().signal);
    const m = first(a.calls[0]);
    expect(m).toContain('Game knowledge: a search of the knowledge pack for this instruction');
    expect(m).toContain('[knowledge/axes.md]\n## Axes\nNo axe needs a Woodcutting level.');
    expect(m.indexOf('Game knowledge')).toBeLessThan(m.indexOf('Instruction from Discord user'));
    const none = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { knowledge });
    await runInstruction(none.d, 'zzz qqq', 'alice', new AbortController().signal);
    expect(first(none.calls[0])).not.toContain('Game knowledge');
    const timer = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { knowledge });
    await runInstruction(timer.d, 'check the axe', 'timer', new AbortController().signal, 'timer');
    expect(first(timer.calls[0])).not.toContain('Game knowledge');
  });

  test('a failing wakeContext does not stop the instruction', async () => {
    const { d, calls } = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { wakeContext: () => { throw new Error('no link'); } });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(r.stopReason).toBe('no_tools');
    expect(first(calls[0])).toContain('The context is not available: no link');
  });

  test('diary_append and notes_search work as tools', async () => {
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'diary_append', input: { text: 'Fished at Draynor' } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'notes_search', input: { query: 'draynor' } }]),
      reply([{ type: 'tool_use', id: 't3', name: 'finish', input: { summary: 's' } }]),
    ]);
    await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(d.store.diaryTail(1)[0]).toEndWith('Fished at Draynor');
    expect(JSON.stringify((calls[2] as { messages: unknown[] }).messages.at(-1))).toContain('[diary.md:1]');
  });

  test('stops at the time cap, and a job never runs past it', async () => {
    let t = 0;
    const timeouts: number[] = [];
    const { d } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'run_code', input: { code: 'x', timeout_s: 900 } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'game_state', input: {} }]),
    ], {
      now: () => t,
      maxInstructionMs: 120_000,
      runJob: async (_c, ms) => { timeouts.push(ms); t += 130_000; return { exitCode: 0, output: '', timedOut: false, aborted: false, durationMs: 1 }; },
    });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal);
    expect(timeouts).toEqual([120_000]);
    expect(r.stopReason).toBe('time_cap');
    expect(r.turns).toBe(1);
    expect(r.summary).toBe('This instruction used its time limit (2 min). I stopped.');
  });

  test('no maxInstructionMs means no time cap', async () => {
    let t = 0;
    const { d } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'game_state', input: {} }]),
      reply([{ type: 'tool_use', id: 't2', name: 'finish', input: { summary: 's' } }]),
    ], { now: () => (t += 10 ** 9) });
    expect((await runInstruction(d, 'x', 'bob', new AbortController().signal)).stopReason).toBe('finished');
  });

  test('escalateFromStart starts on the escalation model and hides escalate', async () => {
    const { d, calls } = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')], { escalationModel: 'claude-fable-5-2' });
    const r = await runInstruction(d, 'x', 'watchdog', new AbortController().signal, 'trigger', { escalateFromStart: true });
    expect((calls[0] as { model: string }).model).toBe('claude-fable-5-2');
    expect((calls[0] as { tools: { name: string }[] }).tools.map(t => t.name)).not.toContain('escalate');
    expect(r.escalated).toBe(true);
    expect(r.model).toBe('claude-fable-5-2');
  });

  test('escalateFromStart without an escalation model keeps the normal model', async () => {
    const { d, calls } = deps([reply([{ type: 'text', text: 'ok' }], 'end_turn')]);
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal, 'trigger', { escalateFromStart: true });
    expect((calls[0] as { model: string }).model).toBe('claude-opus-5-5');
    expect(r.escalated).toBe(false);
  });
});

describe('known-good scripts', () => {
  const job = (over: object = {}) => ({ exitCode: 0, output: 'ok', timedOut: false, aborted: false, durationMs: 1, ...over });
  test('jobWentWell needs exit code 0, no stop and no Error', () => {
    expect(jobWentWell(job())).toBe(true);
    expect(jobWentWell(job({ exitCode: 1 }))).toBe(false);
    expect(jobWentWell(job({ output: 'Error: no tree' }))).toBe(false);
    expect(jobWentWell(job({ output: 'TypeError: x' }))).toBe(false);
    expect(jobWentWell(job({ output: 'no errors here' }))).toBe(true);
    expect(jobWentWell(job({ timedOut: true }))).toBe(false);
    expect(jobWentWell(job({ stopReason: 'watchdog' }))).toBe(false);
  });

  test('run_script marks the script; list_scripts shows the mark; a failure clears it; a stop keeps it', async () => {
    const results = [job(), job({ stopReason: 'low HP' }), job({ output: 'Error: stuck' })];
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'run_script', input: { name: 'fish' } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'list_scripts', input: {} }]),
      reply([{ type: 'tool_use', id: 't3', name: 'run_script', input: { name: 'fish' } }]),
      reply([{ type: 'tool_use', id: 't4', name: 'list_scripts', input: {} }]),
      reply([{ type: 'tool_use', id: 't5', name: 'run_script', input: { name: 'fish' } }]),
      reply([{ type: 'tool_use', id: 't6', name: 'list_scripts', input: {} }]),
      reply([{ type: 'text', text: 'done' }], 'end_turn'),
    ], { runJob: async () => results.shift()! });
    d.store.saveScript('fish', 'Fish', 'return 1;');
    await runInstruction(d, 'fish', 'bob', new AbortController().signal);
    const last = (i: number) => JSON.stringify((calls[i] as { messages: unknown[] }).messages.at(-1));
    expect(last(2)).toMatch(/fish: Fish \[known good \d{4}-\d\d-\d\d \d\d:\d\d UTC\]/);
    expect(last(4)).toContain('known good');
    expect(last(6)).not.toContain('known good');
  });
});

describe('job time limit', () => {
  test('parseMaxJobMin: default 15, 1..60', () => {
    expect(parseMaxJobMin(undefined)).toBe(15);
    expect(parseMaxJobMin('60')).toBe(60);
    expect(() => parseMaxJobMin('61')).toThrow(/AI_MAX_JOB_MIN/);
    expect(() => parseMaxJobMin('0')).toThrow(/AI_MAX_JOB_MIN/);
  });

  test('a job may run up to maxJobMin; the tool text says so', async () => {
    const timeouts: number[] = [];
    const run = async (maxJobMin?: number) => {
      const { d, calls } = deps([
        reply([{ type: 'tool_use', id: 't1', name: 'run_code', input: { code: 'x', timeout_s: 9_999 } }]),
        reply([{ type: 'text', text: 'done' }], 'end_turn'),
      ], { maxJobMin, runJob: async (_c, ms) => { timeouts.push(ms); return { exitCode: 0, output: '', timedOut: false, aborted: false, durationMs: 1 }; } });
      await runInstruction(d, 'x', 'bob', new AbortController().signal);
      return JSON.stringify((calls[0] as { tools: unknown[] }).tools[0]);
    };
    expect(await run()).toContain('10 to 900');
    expect(await run(60)).toContain('10 to 3600');
    expect(timeouts).toEqual([900_000, 3_600_000]);
  });
});

describe('review wake', () => {
  test('starts on the escalation model, has no game tools, and refuses a game tool', async () => {
    const jobs: string[] = [];
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'run_code', input: { code: 'x' } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'finish', input: { summary: 'tidied' } }]),
    ], { escalationModel: 'claude-fable-5-2', runJob: async c => { jobs.push(c); return { exitCode: 0, output: '', timedOut: false, aborted: false, durationMs: 1 }; } });
    const r = await runInstruction(d, REVIEW_TEXT, 'review', new AbortController().signal, 'review');
    const c0 = calls[0] as { model: string; tools: { name: string }[]; messages: { content: string }[] };
    expect(c0.model).toBe('claude-fable-5-2');
    const names = c0.tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(['notes_read', 'notes_write', 'diary_append', 'finish']));
    for (const n of ['run_code', 'run_script', 'look', 'escalate']) expect(names).not.toContain(n);
    expect(c0.messages[0]!.content).toContain('daily review');
    expect(jobs).toEqual([]);
    expect(JSON.stringify((calls[1] as { messages: unknown[] }).messages.at(-1))).toContain('not available in this wake');
    expect(r.escalated).toBe(true);
    expect(r.summary).toBe('tidied');
  });
});

describe('screenshot pruning', () => {
  test('keeps only the 2 newest look images across turns', async () => {
    let n = 0;
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'look', input: {} }]),
      reply([{ type: 'tool_use', id: 't2', name: 'look', input: {} }]),
      reply([{ type: 'tool_use', id: 't3', name: 'look', input: {} }]),
      reply([{ type: 'tool_use', id: 't4', name: 'finish', input: { summary: 'done' } }]),
    ], { frame: async () => new Uint8Array([++n]) });
    const r = await runInstruction(d, 'look around', 'alice', new AbortController().signal);
    expect(r.stopReason).toBe('finished');
    const lastMessages = (calls[3] as { messages: { role: string; content: unknown }[] }).messages;
    const serialized = JSON.stringify(lastMessages);
    expect((serialized.match(/"type":"image"/g) ?? []).length).toBe(2);
    expect(serialized).toContain('(older screenshot omitted)');
    // Oldest image (byte 1 -> base64 "AQ==") was replaced; newer ones (Ag==, Aw==) remain.
    expect(serialized).not.toContain('"data":"AQ=="');
    expect(serialized).toContain('"data":"Ag=="');
    expect(serialized).toContain('"data":"Aw=="');
  });

  test('stops on max_tokens with zero tools as error, stops queued tools on abort, and refuses new job past deadline', async () => {
    const { d: dMax } = deps([reply([{ type: 'text', text: 'partial...' }], 'max_tokens')]);
    const rMax = await runInstruction(dMax, 'x', 'alice', new AbortController().signal);
    expect(rMax.stopReason).toBe('error');

    const ac = new AbortController();
    let jobs = 0;
    const { d: dAbort } = deps([
      reply([
        { type: 'tool_use', id: 't1', name: 'save_script', input: { name: 'a', description: 'a', code: 'return 1;' } },
        { type: 'tool_use', id: 't2', name: 'run_code', input: { code: 'x' } },
      ]),
    ], {
      onProgress: () => ac.abort('user'),
      runJob: async () => { jobs++; return { exitCode: 0, output: '', timedOut: false, aborted: false, durationMs: 1 }; },
    });
    const rAbort = await runInstruction(dAbort, 'x', 'alice', ac.signal);
    expect(rAbort.stopReason).toBe('aborted');
    expect(jobs).toBe(0);

    let t = 0;
    let deadlineJobs = 0;
    const { d: dTime } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'notes_read', input: {} }, { type: 'tool_use', id: 't2', name: 'run_code', input: { code: 'x' } }]),
      reply([{ type: 'tool_use', id: 't3', name: 'finish', input: { summary: 'done' } }]),
    ], {
      maxInstructionMs: 1_000,
      now: () => { t += 600; return t; },
      runJob: async () => { deadlineJobs++; return { exitCode: 0, output: '', timedOut: false, aborted: false, durationMs: 1 }; },
    });
    const rTime = await runInstruction(dTime, 'x', 'alice', new AbortController().signal);
    expect(rTime.stopReason).toBe('time_cap');
    expect(deadlineJobs).toBe(0);

    expect(jobWentWell({ exitCode: 0, output: 'Player said Error fixed!', timedOut: false, aborted: false, durationMs: 1 })).toBe(true);
  });

  test('spend.add failure returns error stopReason preserving accumulated state', async () => {
    let calls = 0;
    const { d } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'look', input: {} }]),
      reply([{ type: 'tool_use', id: 't2', name: 'finish', input: { summary: 'done' } }]),
    ], {
      escalationModel: 'claude-fable-5-2',
      spend: {
        add: () => {
          calls++;
          if (calls === 2) throw new Error('disk full');
          return 0.25;
        },
        spentUsd: () => 0.25,
        capUsd: 100,
        overCap: () => false,
      },
    });
    const r = await runInstruction(d, 'x', 'bob', new AbortController().signal, 'trigger', { escalateFromStart: true });
    expect(r.stopReason).toBe('error');
    expect(r.summary).toBe('Failed to save spend: disk full');
    expect(r.turns).toBe(2);
    expect(r.usd).toBe(0.25);
    expect(r.model).toBe('claude-fable-5-2');
    expect(r.escalated).toBe(true);
    expect(r.lastFrame).toEqual(new Uint8Array([1, 2, 3]));
  });

  test('pruneOldToolResults preserves tool results <= 60k chars and prunes older turns past 60k chars', () => {
    const small: { role: 'user' | 'assistant'; content: unknown }[] = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x'.repeat(10_000) }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'y'.repeat(5_000) }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'z'.repeat(5_000) }] },
    ];
    pruneOldToolResults(small as never);
    expect(((small[0]!.content as { content: string }[])[0]!).content.length).toBe(10_000);

    const large: { role: 'user' | 'assistant'; content: unknown }[] = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x'.repeat(55_000) }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'y'.repeat(4_000) }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'z'.repeat(4_000) }] },
    ];
    pruneOldToolResults(large as never);
    const trimmed = ((large[0]!.content as { content: string }[])[0]!).content;
    expect(trimmed).toContain('characters trimmed from earlier turn');
    expect(trimmed.length).toBeLessThan(3_000);

    // Many medium (<= 4,000-char) tool results across > keepTurns turns still stay under 60k chars.
    const totalChars = (msgs: { content: unknown }[]) => msgs.reduce((sum, m) => {
      const blocks = m.content as { content: string | { type: string; text: string }[] }[];
      return sum + blocks.reduce((bSum, b) => bSum + (typeof b.content === 'string'
        ? b.content.length
        : b.content.reduce((pSum, p) => pSum + p.text.length, 0)), 0);
    }, 0);
    const medium: { role: 'user' | 'assistant'; content: unknown }[] = Array.from({ length: 32 }, (_, i) => ({
      role: 'user' as const,
      content: [{
        type: 'tool_result',
        tool_use_id: `m${i}`,
        content: i % 2 === 0 ? `${i}:`.padEnd(3_000, 'a') : [{ type: 'text', text: `${i}:`.padEnd(3_000, 'b') }],
      }],
    }));
    pruneOldToolResults(medium as never);
    expect(totalChars(medium)).toBeLessThanOrEqual(60_000);
    expect(((medium[30]!.content as { content: string }[])[0]!).content.length).toBe(3_000);
    expect(((medium[31]!.content as { content: { text: string }[] }[])[0]!).content[0]!.text.length).toBe(3_000);

    // Even hundreds of small turns fall under 60k via omitted backstop while newest keepTurns remain intact.
    const manySmall: { role: 'user' | 'assistant'; content: unknown }[] = Array.from({ length: 250 }, (_, i) => ({
      role: 'user' as const,
      content: [{ type: 'tool_result', tool_use_id: `s${i}`, content: `${i}:`.padEnd(350, 'c') }],
    }));
    pruneOldToolResults(manySmall as never);
    expect(totalChars(manySmall)).toBeLessThanOrEqual(60_000);
    expect(((manySmall[248]!.content as { content: string }[])[0]!).content.length).toBe(350);
    expect(((manySmall[249]!.content as { content: string }[])[0]!).content.length).toBe(350);
  });

  test('tools after finish in the same turn are rejected and finish wins over post-finish abort', async () => {
    let jobs = 0;
    let liveMessages: { role: string; content: unknown }[] = [];
    let reads = 0;
    const postFinishAbort = {
      get aborted() { return ++reads > 2; },
      reason: 'user',
    } as unknown as AbortSignal;
    const base = deps([
      reply([
        { type: 'tool_use', id: 't1', name: 'finish', input: { summary: 'all done' } },
        { type: 'tool_use', id: 't2', name: 'run_code', input: { code: 'await bot.chopTree();' } },
      ]),
    ], {
      runJob: async () => { jobs++; return { exitCode: 0, output: '', timedOut: false, aborted: false, durationMs: 1 }; },
    });
    const origCall = base.d.callModel;
    base.d.callModel = async (p, s) => {
      liveMessages = p.messages as { role: string; content: unknown }[];
      return origCall(p, s);
    };
    const r = await runInstruction(base.d, 'x', 'bob', postFinishAbort);
    expect(r.stopReason).toBe('finished');
    expect(r.summary).toBe('all done');
    expect(jobs).toBe(0);
    const results = liveMessages.at(-1)!.content as { tool_use_id: string; is_error?: boolean; content: string }[];
    expect(results.find(x => x.tool_use_id === 't1')!.is_error).toBeUndefined();
    expect(results.find(x => x.tool_use_id === 't2')).toMatchObject({ is_error: true, content: 'Already finished in this turn.' });
  });

  test('truncations in loop produce well-formed strings without lone surrogates', async () => {
    const prefix = 'a'.repeat(3_999);
    const { d, calls } = deps([
      reply([{ type: 'tool_use', id: 't1', name: 'escalate', input: { reason: `${'b'.repeat(199)}😀` } }]),
      reply([{ type: 'tool_use', id: 't2', name: 'finish', input: { summary: 'ok' } }]),
    ], {
      escalationModel: 'claude-fable-5-2',
      wakeContext: () => `${prefix}😀`,
    });
    await runInstruction(d, `${'c'.repeat(999)}😀`, 'alice', new AbortController().signal);
    const firstMsg = (calls[0] as { messages: { content: string }[] }).messages[0]!.content;
    expect(firstMsg.isWellFormed()).toBe(true);
  });
});
