import { afterEach, describe, expect, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import type { TextChannel } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { createStore } from '../agent/store';
import { createBudget } from '../orchestrator/budget';
import { openDb } from '../orchestrator/db';
import type { WakeInput } from '../orchestrator/wakes';
import { createKeyedLock, createSemaphore } from '../shared/concurrency';
import { loadBotConfig } from './config';
import type { GuildContext } from './guild-context';
import { createGuildPoller } from './poller';
import { createItemIdBook } from './receipt';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeWorldState(over: Partial<BotWorldState> = {}): BotWorldState {
  return {
    tick: 10,
    inGame: true,
    player: {
      name: 'hero',
      worldX: 3222,
      worldZ: 3218,
      level: 0,
      combatLevel: 3,
      hp: 10,
      maxHp: 10,
      runEnergy: 100,
      weight: 0,
      isDead: false,
      combat: { inCombat: false, targetIndex: -1, lastAttackTick: 0 },
    },
    skills: [{ name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 }],
    inventory: [],
    equipment: [],
    nearbyNpcs: [],
    nearbyPlayers: [],
    nearbyLocs: [],
    groundItems: [],
    gameMessages: [],
    recentEvents: [],
    combatEvents: [],
    ...over,
  } as unknown as BotWorldState;
}

function makePollerFixture() {
  const root = mkdtempSync(join(tmpdir(), 'rs-poller-test-'));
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
  const wakeTicks: WakeInput[] = [];
  let tab: string = 'starting';
  let latest: { at: number; png: Uint8Array } | null = null;
  let state: BotWorldState | null = null;
  let cardUpdates = 0;
  let frameCalls = 0;
  let nextFrame: Uint8Array | null = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  const ctx = {
    cfg,
    guildCfg,
    splitMode: false,
    db,
    budget: createBudget(db, 100, { guild: guildCfg.name }),
    runner: {
      isRunning: () => false,
      currentJobId: () => null,
      run: async () => { throw new Error('unused'); },
    },
    link: {
      tabStatus: () => tab,
      tabReason: () => null,
      startFrames: () => {},
      stopFrames: () => {},
      framesActive: () => false,
      frame: async () => { frameCalls++; return nextFrame; },
      latestFrame: () => latest,
      drawCard: async () => null,
    },
    anthropic: {} as Anthropic,
    store: createStore(join(root, 'store')),
    knowledge: [],
    apiReference: '',
    wakes: {
      tick: (input: WakeInput) => {
        wakeTicks.push(input);
        return [];
      },
      resetSession: () => {},
    },
    withLock: createKeyedLock(),
    cardSemaphore: createSemaphore(1),
    itemIds: createItemIdBook(),
    stopping: false,
    channel: {} as TextChannel,
    card: {
      update: async () => { cardUpdates++; },
      instructionStarted: async () => {},
      instructionEnded: async () => {},
    } as unknown as GuildContext['card'],
    advLog: null,
    gallery: null,
    posts: null,
    goal: null,
    step: null,
    script: null,
    lastReceipt: null,
    initialFrame: null,
    logThreadInfo: null,
    galleryThreadInfo: null,
    recentFrames: [],
    pendingAlerts: [],
    current: null,
    clean: (t: string) => t,
    cleanUntrusted: (t: string) => t,
    log: () => {},
    freshState: () => state,
    gameState: () => 'No game state.',
    getGoal: () => null,
    setGoal: () => {},
    getGoalSpec: () => null,
    saveGoalSpec: () => {},
    goalProgress: () => null,
    stopAutopilot: () => false,
    pushAlert: () => {},
    emit: () => {},
    draw: async () => null,
    prevEvents: () => null,
    rememberSeen: () => {},
    infoCard: () => null,
    runTick: () => {},
    runNext: () => {},
  } as unknown as GuildContext;

  return {
    ctx,
    db,
    poller: createGuildPoller(ctx),
    wakeTicks,
    setTab: (t: string) => { tab = t; },
    setLatest: (f: { at: number; png: Uint8Array } | null) => { latest = f; },
    setState: (s: BotWorldState | null) => { state = s; },
    setNextFrame: (png: Uint8Array | null) => { nextFrame = png; },
    getFrameCalls: () => frameCalls,
    getCardUpdates: () => cardUpdates,
  };
}

describe('createGuildPoller', () => {
  test('captures one initial frame on transition to in_game and clears it when latestFrame arrives or tab drops out', async () => {
    const fx = makePollerFixture();
    fx.poller.tick();
    expect(fx.getFrameCalls()).toBe(0);
    expect(fx.ctx.initialFrame).toBeNull();

    // Transition to in_game -> captures initial frame once and triggers a card update.
    fx.setTab('in_game');
    fx.setState(makeWorldState());
    fx.poller.tick();
    fx.poller.tick();
    await Bun.sleep(10);

    expect(fx.getFrameCalls()).toBe(1);
    expect(fx.ctx.initialFrame).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(fx.getCardUpdates()).toBeGreaterThanOrEqual(2);

    // Once latestFrame() starts returning frames, initialFrame clears cleanly.
    fx.setLatest({ at: 100, png: new Uint8Array([1, 2, 3]) });
    fx.poller.tick();
    expect(fx.ctx.initialFrame).toBeNull();

    // Dropping out of game and re-entering re-enables initial frame capture when latestFrame() is null again.
    fx.setLatest(null);
    fx.setTab('out_of_game');
    fx.poller.tick();
    fx.setTab('in_game');
    fx.poller.tick();
    await Bun.sleep(10);
    expect(fx.getFrameCalls()).toBe(2);
    expect(fx.ctx.initialFrame).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    fx.db.close();
  });

  test('passes hasFood and activityKey accurately into wakes.tick', () => {
    const fx = makePollerFixture();
    fx.setTab('in_game');

    // Empty inventory -> hasFood: false.
    fx.setState(makeWorldState({ inventory: [] }));
    fx.poller.tick();
    expect(fx.wakeTicks.at(-1)?.hasFood).toBe(false);
    const keyEmpty = fx.wakeTicks.at(-1)?.activityKey;
    expect(typeof keyEmpty).toBe('string');

    // Inventory with Eat option -> hasFood: true.
    fx.setState(makeWorldState({
      inventory: [{
        slot: 0,
        id: 315,
        name: 'Shrimps',
        count: 1,
        optionsWithIndex: [{ text: 'Eat', opIndex: 1 }],
      }],
    }));
    fx.poller.tick();
    expect(fx.wakeTicks.at(-1)?.hasFood).toBe(true);

    // Inventory with optionsWithIndex but no Eat option -> hasFood: false.
    fx.setState(makeWorldState({
      inventory: [{
        slot: 0,
        id: 1351,
        name: 'Bronze axe',
        count: 1,
        optionsWithIndex: [{ text: 'Wield', opIndex: 2 }],
      }],
    }));
    fx.poller.tick();
    expect(fx.wakeTicks.at(-1)?.hasFood).toBe(false);

    // Inventory lacking optionsWithIndex metadata -> hasFood omitted (undefined).
    fx.setState(makeWorldState({
      inventory: [{ slot: 0, id: 995, name: 'Coins', count: 50 }],
    } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    expect(fx.wakeTicks.at(-1)?.hasFood).toBeUndefined();

    // activityKey changes when bank opens, equipment changes, or combat/hits update.
    fx.setState(makeWorldState({
      bank: { isOpen: true, items: [] },
      equipment: [{ slot: 3, id: 1351, name: 'Bronze axe', count: 1 }],
      player: {
        ...makeWorldState().player!,
        combat: { inCombat: true, targetIndex: 5, lastAttackTick: 11 },
      },
      combatEvents: [{ tick: 12, damage: 2 }],
    } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    const keyActive = fx.wakeTicks.at(-1)?.activityKey;
    expect(keyActive).toBeDefined();
    expect(keyActive).not.toBe(keyEmpty);
    expect(keyActive).toContain('b1|');
    expect(keyActive).toContain('c1|');
    expect(keyActive).toContain('h12:1|');

    fx.db.close();
  });
});

describe('item gains and quest completions for the item ledger and the finished quests', () => {
  const questMessage = (tick: number) => ({ type: 0, text: 'Congratulations! Quest complete!', sender: '', tick, fromSelf: false });

  test('an item gain goes to emit with the position of the state that produced it', () => {
    const fx = makePollerFixture();
    const emitted: unknown[][] = [];
    fx.ctx.emit = (...args: unknown[]) => { emitted.push(args); };
    fx.setTab('in_game');
    fx.setState(makeWorldState());
    fx.poller.tick();
    fx.setState(makeWorldState({
      player: { ...makeWorldState().player!, worldX: 2837, worldZ: 3431, level: 0 },
      inventory: [{ slot: 0, id: 383, name: 'Raw shark', count: 1 }],
    } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    const gain = emitted.find(a => (a[0] as { kind: string }).kind === 'item_gain');
    expect(gain?.[0]).toEqual({ kind: 'item_gain', items: [{ name: 'Raw shark', count: 1 }] });
    expect(gain?.[4]).toEqual({ x: 2837, z: 3431, plane: 0 });
    fx.db.close();
  });

  test('a quest completion during an instruction asks the AI to call record_quest; none without an AI run', () => {
    const fx = makePollerFixture();
    const alerts: string[] = [];
    fx.ctx.pushAlert = a => { alerts.push(a); };
    fx.setTab('in_game');
    fx.setState(makeWorldState({ gameMessages: [] }));
    fx.poller.tick();

    // No instruction runs: the event is posted, but no alert waits for an AI.
    fx.setState(makeWorldState({ gameMessages: [questMessage(20)] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    expect(alerts).toEqual([]);

    // An autopilot run has no AI to read the alert.
    fx.ctx.current = { agent: false, row: { id: 3 } } as unknown as GuildContext['current'];
    fx.setState(makeWorldState({ gameMessages: [questMessage(20), questMessage(30)] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    expect(alerts).toEqual([]);

    fx.ctx.current = { agent: true, row: { id: 4 } } as unknown as GuildContext['current'];
    fx.setState(makeWorldState({ gameMessages: [questMessage(30), questMessage(40)] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Quest complete!');
    expect(alerts[0]).toContain('record_quest');
    fx.db.close();
  });
});
