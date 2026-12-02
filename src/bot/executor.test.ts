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
import { createGuildExecutor } from './executor';
import type { GuildContext } from './guild-context';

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
  const channel = { send: async () => ({ edit: async () => ({}) }) } as unknown as TextChannel;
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
    advLog: null,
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
  return { ctx, db, logs };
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
});
