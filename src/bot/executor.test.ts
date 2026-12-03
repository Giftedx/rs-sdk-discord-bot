import { afterEach, describe, expect, test } from 'bun:test';
import Anthropic, { APIUserAbortError } from '@anthropic-ai/sdk';
import type { TextChannel } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_TURN_TIMEOUT_RETRIES } from '../agent/api-errors';
import { createStore } from '../agent/store';
import { createBudget } from '../orchestrator/budget';
import { openDb } from '../orchestrator/db';
import { createKeyedLock, createSemaphore } from '../shared/concurrency';
import { loadBotConfig } from './config';
import { createGuildExecutor, wakeContextText } from './executor';
import type { GuildContext } from './guild-context';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A guild context with only what the executor reads; the model call is `create`. */
function makeContext(create: (params: unknown, opts: { signal?: AbortSignal; maxRetries?: number }) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'rs-executor-test-'));
  dirs.push(root);
  const cfg = loadBotConfig({
    DISCORD_TOKEN: 'x',
    DISCORD_CHANNEL_ID: '123456789012345678',
    DISCORD_ALLOW_EVERYONE: '1',
    RS_ACCOUNT: 'mybot1',
    RS_SERVER_HOST: 'game.example.org',
    GAMELINK_SOCKET: join(root, 'gamelink.sock'),
    GAMELINK_TOKEN_FILE: join(root, 'gamelink.token'),
    BOT_ALLOW_UNSANDBOXED: '1',
    DISCORD_CARDS: '0',
    DATA_DIR: join(root, 'data'),
  }, root);
  const guildCfg = cfg.guilds[0]!;
  const db = openDb(':memory:');
  const logs: string[] = [];
  const channelMessages: string[] = [];
  const advLogLines: string[] = [];
  const channel = {
    send: async (p: { content: string }) => {
      channelMessages.push(p.content);
      return { edit: async (ep: { content: string }) => { channelMessages.push(ep.content); return {}; } };
    },
  } as unknown as TextChannel;
  const ctx = {
    cfg,
    guildCfg,
    splitMode: true,
    db,
    budget: createBudget(db, 100, { guild: guildCfg.name }),
    runner: { run: async () => { throw new Error('this test runs no jobs'); } },
    link: {
      tabStatus: () => 'out_of_game',
      tabReason: () => null,
      startFrames: () => {},
      stopFrames: () => {},
      framesActive: () => false,
      frame: async () => null,
      latestFrame: () => null,
      drawCard: async () => null,
    },
    anthropic: { beta: { messages: { create } } } as unknown as Anthropic,
    store: createStore(join(root, 'store')),
    knowledge: [],
    apiReference: 'API',
    withLock: createKeyedLock(),
    cardSemaphore: createSemaphore(1),
    stopping: false,
    channel,
    card: null,
    advLog: { add: (line: string) => { advLogLines.push(line); } },
    gallery: null,
    posts: null,
    goal: null,
    step: null,
    script: null,
    lastReceipt: null,
    recentFrames: [],
    pendingAlerts: [],
    current: null,
    clean: (t: string) => t,
    cleanUntrusted: (t: string) => t,
    log: (line: string) => { logs.push(line); },
    freshState: () => null,
    gameState: () => 'No game state.',
    getGoal: () => null,
    setGoal: () => {},
    emit: () => {},
    draw: async () => null,
    rememberSeen: () => {},
    infoCard: () => null,
    runTick: () => {},
    runNext: () => {},
  } as unknown as GuildContext;
  return { ctx, db, logs, channelMessages, advLogLines };
}

async function until(done: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await Bun.sleep(5);
}

describe('createGuildExecutor', () => {
  test('a model call past the per-turn time limit is aborted and the instruction ends as a turn timeout', async () => {
    const calls: { signal?: AbortSignal; maxRetries?: number }[] = [];
    // Like the SDK, the request settles only when its signal aborts, and then fails with APIUserAbortError.
    const { ctx, db } = makeContext((_params, opts) => {
      calls.push(opts);
      return new Promise((_resolve, reject) => {
        const fail = () => reject(new APIUserAbortError());
        if (opts.signal?.aborted) fail(); else opts.signal?.addEventListener('abort', fail, { once: true });
      });
    });
    const executor = createGuildExecutor(ctx, { turnTimeoutMs: 20 });
    const id = db.enqueueInstruction(ctx.guildCfg.name, 'alice', 'chop a tree');
    try {
      executor.runNext();
      await until(() => db.getInstruction(id)?.status === 'done' && ctx.current === null, 3_000);
      const row = db.getInstruction(id)!;
      expect(row.status).toBe('done');
      expect(row.summary).toBe('The AI request timed out. Please try again.');
      // The first call and its one timeout retry each ran until the per-turn limit aborted them.
      expect(calls.length).toBe(1 + MAX_TURN_TIMEOUT_RETRIES);
      for (const call of calls) {
        expect(call.maxRetries).toBe(0);
        expect(call.signal?.aborted).toBe(true);
      }
    } finally {
      await executor.stopRunning();
    }
  });

  test('review wakes post quietly to advLog without main-channel Working on or Done spam', async () => {
    const { ctx, db, channelMessages, advLogLines } = makeContext(async () => ({
      content: [{ type: 'text', text: 'Tidied notes.' }],
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: 'end_turn',
      model: 'claude-sonnet-5-5',
    }));
    const executor = createGuildExecutor(ctx);
    const id = db.enqueueInstruction(ctx.guildCfg.name, 'review', 'Daily review. Read your notes...', 'review');
    try {
      executor.runNext();
      await until(() => db.getInstruction(id)?.status === 'done' && ctx.current === null, 3_000);
      expect(channelMessages).toEqual([]);
      expect(advLogLines.some(l => l.includes('Daily notes tidy') && l.includes('Tidied notes.'))).toBe(true);
    } finally {
      await executor.stopRunning();
    }
  });

  test('trigger wakes use humanized Auto-check label and bank-aware receipts include gainedItems', async () => {
    const stateStart = {
      tick: 10, inGame: true,
      player: { name: 'hero', worldX: 3208, worldZ: 3220, level: 2, combatLevel: 3, hp: 10, maxHp: 10, runEnergy: 100, weight: 0, isDead: false, inCombat: false },
      skills: [{ name: 'Woodcutting', level: 1, baseLevel: 1, experience: 0 }],
      inventory: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 1 }],
      equipment: [],
    } as unknown as BotWorldState;
    const stateEnd = { ...stateStart, tick: 20 };

    let step = 0;
    const { ctx, db, channelMessages } = makeContext(async () => {
      step++;
      if (step === 1) {
        if (ctx.current) {
          ctx.current.gainedItems = { 'Oak logs': 12 };
        }
      }
      return {
        content: [{ type: 'text', text: 'Banked oak logs.' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      };
    });
    let reads = 0;
    ctx.freshState = () => (reads++ === 0 ? stateStart : stateEnd);
    const executor = createGuildExecutor(ctx);
    const id = db.enqueueInstruction(ctx.guildCfg.name, 'trigger', 'Bank oak logs', 'trigger');
    try {
      executor.runNext();
      await until(() => db.getInstruction(id)?.status === 'done' && ctx.current === null, 3_000);
      expect(channelMessages.some(m => m.startsWith('**Working on** (Auto-check):'))).toBe(true);
      expect(channelMessages.some(m => m.startsWith('**Done** (Auto-check):'))).toBe(true);
      expect(ctx.lastReceipt?.by).toBe('Auto-check');
      expect(ctx.lastReceipt?.inventory).toEqual([{ name: 'Oak logs', before: 0, after: 12 }]);
    } finally {
      await executor.stopRunning();
    }
  });

  test('appends State summary on timed-out run_script, uses jobWentWell for telemetry, and exposes wakeContext', async () => {
    const sampleState = {
      tick: 5, inGame: true,
      player: {
        name: 'hero', worldX: 3222, worldZ: 3218, level: 0, combatLevel: 3, hp: 9, maxHp: 10,
        runEnergy: 95, weight: 1, isDead: false,
        combat: { inCombat: false, targetIndex: -1, lastAttackTick: 0 },
      },
      skills: [{ name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 }],
      inventory: [{ slot: 0, id: 1511, name: 'Logs', count: 1 }],
      equipment: [],
      nearbyNpcs: [],
      nearbyPlayers: [],
      nearbyLocs: [],
      groundItems: [],
      gameMessages: [],
      recentEvents: [],
      combatEvents: [],
    } as unknown as BotWorldState;

    let turn = 0;
    let sawWakeContext = '';
    const { ctx, db } = makeContext(async (params) => {
      const p = params as { messages?: { content?: unknown }[] };
      if (turn === 0) sawWakeContext = JSON.stringify(p.messages ?? []);
      turn++;
      if (turn === 1) {
        return {
          content: [{ type: 'tool_use', id: 'tu-1', name: 'run_script', input: { name: 'bank-oaks', timeout_s: 15 } }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'tool_use',
          model: 'claude-sonnet-5-5',
        };
      }
      if (turn === 2) {
        // Check that the tool_result returned to the model contains the appended State block.
        const msgStr = JSON.stringify(p.messages ?? []);
        expect(msgStr).toContain('── State ──');
        expect(msgStr).toContain('Place: Lumbridge');
      }
      return {
        content: [{ type: 'text', text: 'Stopped on timeout.' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      };
    });
    ctx.store.saveScript('bank-oaks', 'Chop and bank oak logs', 'async function main() {}');
    ctx.freshState = () => sampleState;
    // Exit code 0 + soft FAIL: + timedOut: true -> jobWentWell must treat this run as ok: false.
    (ctx as { runner: GuildContext['runner'] }).runner = {
      isRunning: () => false,
      currentJobId: () => null,
      isLockedOut: () => false,
      lockoutReason: () => null,
      prewarm: async () => true,
      run: async () => ({ exitCode: 0, output: 'FAIL: bank closed', timedOut: true, aborted: false, durationMs: 420 }),
    };

    const executor = createGuildExecutor(ctx);
    const id = db.enqueueInstruction(ctx.guildCfg.name, 'timer', 'check wake', 'timer');
    try {
      executor.runNext();
      await until(() => db.getInstruction(id)?.status === 'done' && ctx.current === null, 3_000);
      expect(sawWakeContext).toContain('Place: Lumbridge (3222, 3218)');
      expect(sawWakeContext).toContain('Nearest bank: Draynor');
      expect(sawWakeContext).toContain('<untrusted_scripts>');
      expect(sawWakeContext).toContain('bank-oaks');
      const stats = db.listScriptStats(ctx.guildCfg.name);
      expect(stats).toHaveLength(1);
      expect(stats[0]?.name).toBe('bank-oaks');
      expect(stats[0]?.runs).toBe(1);
      expect(stats[0]?.successes).toBe(0);
    } finally {
      await executor.stopRunning();
    }

    const wc = wakeContextText({
      goal: 'Train wc',
      queue: [],
      tab: 'in_game',
      hp: { hp: 10, maxHp: 10 },
      position: { x: 3222, z: 3218, plane: 0 },
      place: 'Lumbridge (3222, 3218)',
      nearestBank: { name: 'Lumbridge Castle (top floor)', x: 3208, z: 3220, plane: 2, distance: 15 },
      inventoryUsed: 1,
      routineOnly: false,
      scriptsIndex: 'Saved scripts:\n<untrusted_scripts>\nbank-oaks\n</untrusted_scripts>',
    });
    expect(wc).toContain('Place: Lumbridge (3222, 3218).');
    expect(wc).toContain('Nearest bank: Lumbridge Castle (top floor) (3208, 3220, floor 2, ~15 tiles).');
    expect(wc).toContain('<untrusted_scripts>');
  });
});
