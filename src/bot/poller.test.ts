import { afterEach, describe, expect, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import type { TextChannel } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { createStore } from '../agent/store';
import { LOGGED_OUT_REASON } from '../gamelink/link';
import { createBudget } from '../orchestrator/budget';
import { openDb } from '../orchestrator/db';
import { createWakeCoordinator, type WakeInput } from '../orchestrator/wakes';
import { createKeyedLock, createSemaphore } from '../shared/concurrency';
import type { GoalSpec } from '../shared/goal';
import { createDeedsWatcher } from './deeds';
import { loadBotConfig } from './config';
import { createQuestBook } from './quests';
import type { GuildContext } from './guild-context';
import { xpChartData } from '../cards/xp-chart';
import { xpGains } from '../discord/posts';
import { currentSkill, XP_RATE_WINDOW_MS } from '../discord/status-card';
import type { CompactState } from '../events/compact';
import { skillSamplesOf } from './guild';
import { createGuildPoller, SNAPSHOT_HEARTBEAT_MS, SNAPSHOT_MIN_GAP_MS } from './poller';
import { createItemIdBook } from './receipt';
import { rowDisplayText } from './work-message';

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
  let clock = 1_000_000_000;

  const ctx = {
    now: () => clock,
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
    deeds: createDeedsWatcher(),
    ideaFacts: () => ({ state: null, quests: { active: [], notStarted: [] }, slayer: null, goal: null }),
    infoCard: () => null,
    runTick: () => {},
    endEarly: () => false,
    runNext: () => {},
  } as unknown as GuildContext;
  ctx.quests = createQuestBook(ctx);

  return {
    ctx,
    db,
    poller: createGuildPoller(ctx),
    wakeTicks,
    setTab: (t: string) => { tab = t; },
    setLatest: (f: { at: number; png: Uint8Array } | null) => { latest = f; },
    setState: (s: BotWorldState | null) => { state = s; },
    setNextFrame: (png: Uint8Array | null) => { nextFrame = png; },
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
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
    fx.setState(makeWorldState({ inventory: [], combatEvents: [{
      tick: 21789, type: 'damage_taken', damage: 19, sourceType: 'other_player', sourceIndex: -1,
      targetType: 'npc', targetIndex: 6055,
    }] }));
    fx.poller.tick();
    expect(fx.wakeTicks.at(-1)?.activityKey).toBe(keyEmpty);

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

    // Nightshade, a rock cake and a poorly cooked karambwan have the option "Eat" too, but they hurt.
    fx.setState(makeWorldState({
      inventory: [[2398, 'Nightshade'], [2379, 'Rock cake'], [3146, 'Cooked karambwan']].map(([id, name], slot) =>
        ({ slot, id: id as number, name: name as string, count: 1, optionsWithIndex: [{ text: 'Eat', opIndex: 1 }] })),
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

  test('a request keeps the tile where an item came in', () => {
    const fx = makePollerFixture();
    fx.ctx.emit = () => {};
    fx.setTab('in_game');
    fx.ctx.current = { agent: true, row: { id: 4 } } as unknown as GuildContext['current'];
    const look = (worldX: number, ...names: string[]) => {
      fx.setState(makeWorldState({
        player: { ...makeWorldState().player!, worldX, worldZ: 3431, level: 0 },
        inventory: names.map((name, slot) => ({ slot, id: slot + 1, name, count: 1 })),
      } as unknown as Partial<BotWorldState>));
      fx.poller.tick();
    };
    look(2800, 'Coins');
    look(2820, 'Coins', 'Pot');
    look(2840, 'Coins', 'Pot');
    expect(fx.ctx.current!.deeds!.trail).toEqual([{ x: 2800, z: 3431, plane: 0 }, { x: 2820, z: 3431, plane: 0, got: true }, { x: 2840, z: 3431, plane: 0 }]);
    fx.db.close();
  });

  test('a Slayer task is saved, noted on the instruction and told to the AI when it ends', () => {
    const fx = makePollerFixture();
    const alerts: string[] = [];
    const lines: string[] = [];
    fx.ctx.pushAlert = a => { alerts.push(a); };
    fx.ctx.advLog = { add: (l: string) => { lines.push(l); } } as unknown as GuildContext['advLog'];
    const saved = () => fx.db.getSeen(fx.ctx.guildCfg.name, 'slayer')?.value;
    const speech = { interfaceId: 4887, tick: 20, text: ['Turael', 'Your new task is to kill 20 Bats.'] };
    const done = { type: 0, text: "You've completed your task, return to a Slayer Master.", sender: '', tick: 30, fromSelf: false };
    fx.setTab('in_game');
    fx.setState(makeWorldState({ gameMessages: [], recentDialogs: [] }));
    fx.poller.tick();
    fx.ctx.current = { agent: true, row: { id: 4 } } as unknown as GuildContext['current'];
    fx.setState(makeWorldState({ gameMessages: [], recentDialogs: [speech] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    expect(saved()).toEqual({ name: 'Bats', left: 20 });
    expect(alerts).toEqual([]);
    fx.setState(makeWorldState({ gameMessages: [done], recentDialogs: [speech] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    fx.poller.tick();
    expect(saved()).toEqual({ name: 'Bats', left: 0 });
    expect(fx.ctx.current?.slayer).toEqual(['assigned', 'done']);
    expect(alerts).toHaveLength(1);
    expect(lines).toEqual(['🗡️ New Slayer task: Bats, 20 to kill.', '🗡️ Slayer task complete: Bats.']);
    fx.db.close();
  });

  test('the adventure log tells players that a job was stopped and that our health is low, without the words for the AI', () => {
    const fx = makePollerFixture();
    const lines: string[] = [];
    fx.ctx.advLog = { add: (l: string) => { lines.push(l); } } as unknown as GuildContext['advLog'];
    fx.ctx.wakes.tick = createWakeCoordinator().tick;
    (fx.ctx.runner as { isRunning: () => boolean }).isRunning = () => true;
    fx.setTab('in_game');
    const at = (x: number, hp: number) => makeWorldState({ player: { ...makeWorldState().player!, worldX: x, hp, maxHp: 10 } } as unknown as Partial<BotWorldState>);
    // A job walks between two places for three minutes.
    for (let i = 0; i < 45; i++) {
      fx.setState(at(3200 + (i % 2) * 6, 10));
      fx.advance(4_000);
      fx.poller.tick();
    }
    expect(lines.length).toBeGreaterThan(0);
    expect(new Set(lines)).toEqual(new Set(['🔁 I got nowhere with that, so I stopped it.']));
    lines.length = 0;
    (fx.ctx.runner as { isRunning: () => boolean }).isRunning = () => false;
    fx.db.setPaused(fx.ctx.guildCfg.name, true);
    fx.setState(at(3200, 1));
    fx.advance(2_000);
    fx.poller.tick();
    expect(lines).toEqual(['❤️ Our health is low.']);
    fx.db.close();
  });

  test('a quest completion during an instruction asks the AI to call record_quest; none without an AI run', async () => {
    const fx = makePollerFixture();
    const alerts: string[] = [];
    fx.ctx.pushAlert = a => { alerts.push(a); };
    fx.setTab('in_game');
    fx.setState(makeWorldState({ gameMessages: [] }));
    fx.poller.tick();

    // No instruction runs: the event is posted, but no alert waits for an AI.
    fx.setState(makeWorldState({ gameMessages: [questMessage(20)] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    await Bun.sleep(2);
    expect(alerts).toEqual([]);

    // An autopilot run has no AI to read the alert.
    fx.ctx.current = { agent: false, row: { id: 3 } } as unknown as GuildContext['current'];
    fx.setState(makeWorldState({ gameMessages: [questMessage(20), questMessage(30)] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    await Bun.sleep(2);
    expect(alerts).toEqual([]);

    fx.ctx.current = { agent: true, row: { id: 4 } } as unknown as GuildContext['current'];
    fx.setState(makeWorldState({ gameMessages: [questMessage(30), questMessage(40)] } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    await Bun.sleep(2);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Quest complete!');
    expect(alerts[0]).toContain('record_quest');
    expect(fx.ctx.current?.unrecordedQuests).toBe(1);
    fx.poller.tick();
    expect(fx.ctx.current?.unrecordedQuests).toBe(1);
    fx.db.close();
  });

  test('the poller reads the quest list after the login until the game gives it, and names a finished quest', async () => {
    const fx = makePollerFixture();
    const alerts: string[] = [];
    const events: unknown[] = [];
    let reads = 0;
    let biohazard: 'started' | 'done' = 'started';
    fx.ctx.pushAlert = a => { alerts.push(a); };
    fx.ctx.emit = e => { events.push(e); };
    Object.assign(fx.ctx.link, { quests: async () => (++reads < 3 ? null : [{ name: 'Biohazard', state: biohazard }]) });
    fx.setTab('in_game');
    fx.setState(makeWorldState({ gameMessages: [] }));
    let now = Date.now();
    Object.assign(fx.ctx, { now: () => now });
    const poller = createGuildPoller(fx.ctx);
    for (let i = 0; i < 12; i++) { now += 1_000; poller.tick(); await Bun.sleep(2); }
    expect(reads).toBe(3);
    expect(fx.ctx.quests.state('Biohazard')).toBe('started');

    fx.ctx.current = { agent: true, startedAt: 0, row: fx.db.getInstruction(fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'alice', 'finish biohazard')) } as unknown as GuildContext['current'];
    biohazard = 'done';
    fx.setState(makeWorldState({ gameMessages: [questMessage(20)] } as unknown as Partial<BotWorldState>));
    poller.tick();
    await Bun.sleep(5);
    expect(events).toContainEqual({ kind: 'quest', name: 'Biohazard' });
    expect(alerts).toEqual(['Quest complete: Biohazard. The bot recorded it from the quest list of the game.']);
    expect(fx.ctx.current).toMatchObject({ unrecordedQuests: 0, questCompletions: ['Biohazard'] });
    fx.db.close();
  });
});

describe('an idle logout in the poller', () => {
  test('a logout and a later login with a changed state emit no event, and reset the session once', () => {
    const fx = makePollerFixture();
    const emitted: string[] = [];
    let resets = 0;
    fx.ctx.emit = e => { emitted.push(e.kind); };
    (fx.ctx.wakes as unknown as { resetSession: () => void }).resetSession = () => { resets++; };
    fx.setTab('in_game');
    fx.setState(makeWorldState());
    fx.poller.tick();
    fx.poller.tick();
    expect(emitted).toEqual([]);
    // The idle logout: gamelink reports the tab out of the game, and the state goes stale.
    fx.setTab('out_of_game');
    fx.setState(null);
    fx.poller.tick();
    expect(resets).toBeGreaterThanOrEqual(1);
    fx.advance(3 * 3_600_000);
    fx.poller.tick();
    // The login: less HP, another place, more XP and new items. None of it is an event of this session.
    fx.setTab('in_game');
    fx.setState(makeWorldState({
      player: { ...makeWorldState().player!, hp: 3, worldX: 3400, worldZ: 3400 },
      skills: [{ name: 'Hitpoints', level: 11, baseLevel: 11, experience: 1400 }],
      inventory: [{ slot: 0, id: 1511, name: 'Logs', count: 5 }],
    } as unknown as Partial<BotWorldState>));
    fx.poller.tick();
    fx.poller.tick();
    expect(emitted).toEqual([]);
    fx.db.close();
  });

  test('a death that a logout sends out still has the place of the last state', () => {
    const fx = makePollerFixture();
    const places: (string | null)[] = [];
    fx.ctx.emit = e => { if (e.kind === 'death') { const s = fx.poller.prevEvents(); places.push(s ? s.x + ',' + s.z : null); } };
    fx.setTab('in_game');
    fx.setState(makeWorldState());
    fx.poller.tick();
    fx.setState(makeWorldState({ tick: 12, player: { ...makeWorldState().player!, hp: 0 } } as Partial<BotWorldState>));
    fx.poller.tick();
    expect(places).toEqual([]);
    fx.setTab('out_of_game');
    fx.setState(null);
    fx.poller.tick();
    expect(places).toEqual(['3222,3218']);
    expect(fx.poller.prevEvents()).toBeNull();
    fx.db.close();
  });

  test('the autopilot waits while the tab starts, and runs in the game or after an idle logout', () => {
    const fx = makePollerFixture();
    fx.ctx.getGoalSpec = () => ({
      metric: 'item_count', key: 'Shark', target: 30, baseline: 0, startedAt: 0,
      autopilot: { script: 's', timeoutS: 60, maxHours: 1, startedAt: 0, runs: 0, failures: 0 },
    });
    const next = (tab: string, reason: string | null) => {
      fx.setTab(tab);
      fx.ctx.link.tabReason = () => reason;
      fx.poller.tick();
      return fx.wakeTicks.at(-1)!.autopilot != null;
    };
    expect(next('starting', null)).toBe(false);
    fx.setState(makeWorldState());
    expect(next('in_game', null)).toBe(true);
    fx.setState(null);
    expect(next('out_of_game', 'reloading')).toBe(false);
    expect(next('out_of_game', LOGGED_OUT_REASON)).toBe(true);
    fx.db.close();
  });

  test('an autopilot row names our goal on the line for the players, and the script after it', () => {
    const fx = makePollerFixture();
    const spec: GoalSpec = {
      metric: 'item_count', key: 'Shark', target: 500, baseline: 0, startedAt: 0,
      autopilot: { script: 'shark-combo', timeoutS: 60, maxHours: 1, startedAt: 0, runs: 0, failures: 0 },
    };
    fx.ctx.getGoalSpec = () => spec;
    fx.ctx.goalProgress = () => ({ spec, progress: null });
    fx.setTab('in_game');
    fx.setState(makeWorldState());
    const line = () => {
      fx.poller.tick();
      return rowDisplayText({ wake: 'autopilot', text: fx.wakeTicks.at(-1)!.autopilot! });
    };
    expect(line()).toBe('Our goal: 500 Shark');
    fx.ctx.getGoal = () => 'fish 500 sharks\nfor the party';
    expect(line()).toBe('Our goal: fish 500 sharks for the party');
    expect(fx.wakeTicks.at(-1)!.autopilot).toContain('Autopilot run of shark-combo');
    fx.db.close();
  });

  test('skips redundant flushSession calls while staying out of the game', () => {
    const fx = makePollerFixture();
    let resets = 0;
    (fx.ctx.wakes as unknown as { resetSession: () => void }).resetSession = () => { resets++; };
    fx.setTab('out_of_game');
    fx.setState(null);
    fx.poller.tick();
    expect(resets).toBe(1);
    fx.poller.tick();
    fx.poller.tick();
    fx.setTab('loading');
    fx.poller.tick();
    expect(resets).toBe(1);
    fx.setTab('in_game');
    fx.setState(makeWorldState());
    fx.poller.tick();
    fx.setTab('out_of_game');
    fx.setState(null);
    fx.poller.tick();
    expect(resets).toBe(2);
    fx.db.close();
  });
});

describe('snapshots on change', () => {
  const woodcutting = (xp: number, x = 3222) => makeWorldState({
    skills: [{ name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 }, { name: 'Woodcutting', level: 1, baseLevel: 1, experience: xp }],
    player: { ...makeWorldState().player!, worldX: x },
  } as unknown as Partial<BotWorldState>);
  const rows = (fx: ReturnType<typeof makePollerFixture>) =>
    fx.db.snapshotsSince<{ skills: Record<string, { xp: number }>; x: number }>(fx.ctx.guildCfg.name, 0)
      .map(r => ({ time: r.time, xp: r.state.skills.Woodcutting!.xp, x: r.state.x }));

  test('writes a changed state at most every 30 s, an unchanged one every 10 minutes, and none out of the game', () => {
    expect(SNAPSHOT_MIN_GAP_MS).toBe(30_000);
    expect(SNAPSHOT_HEARTBEAT_MS).toBe(10 * 60_000);
    const fx = makePollerFixture();
    const t0 = fx.now();
    fx.setTab('in_game');
    fx.setState(woodcutting(0));
    fx.poller.tick();
    expect(rows(fx)).toEqual([{ time: t0, xp: 0, x: 3222 }]);

    // The same state: no row until the heartbeat.
    for (let i = 0; i < 19; i++) { fx.advance(30_000); fx.poller.tick(); }
    expect(rows(fx)).toHaveLength(1);

    // A change waits for the 30 s gap after the last row, and the newest state then goes in.
    fx.advance(25_000);
    fx.setState(woodcutting(25));
    fx.poller.tick();
    expect(rows(fx)).toHaveLength(2);
    expect(rows(fx)[1]).toEqual({ time: t0 + 19 * 30_000 + 25_000, xp: 25, x: 3222 });
    fx.advance(10_000);
    fx.setState(woodcutting(50));
    fx.poller.tick();
    expect(rows(fx)).toHaveLength(2);
    fx.advance(20_000);
    fx.setState(woodcutting(50, 3223));
    fx.poller.tick();
    expect(rows(fx)).toHaveLength(3);
    expect(rows(fx)[2]!.xp).toBe(50);

    // Unchanged for 10 minutes: one heartbeat row.
    const last = rows(fx)[2]!.time;
    while (fx.now() < last + SNAPSHOT_HEARTBEAT_MS - 5_000) { fx.advance(5_000); fx.poller.tick(); }
    expect(rows(fx)).toHaveLength(3);
    fx.advance(5_000);
    fx.poller.tick();
    expect(rows(fx)).toHaveLength(4);
    expect(rows(fx)[3]!.time).toBe(last + SNAPSHOT_HEARTBEAT_MS);

    // Out of the game: no rows. Back in the game with the same state: a row at once.
    fx.setTab('out_of_game');
    for (let i = 0; i < 30; i++) { fx.advance(60_000); fx.poller.tick(); }
    expect(rows(fx)).toHaveLength(4);
    fx.setTab('in_game');
    fx.poller.tick();
    expect(rows(fx)).toHaveLength(5);
    expect(rows(fx)[4]!.time).toBe(fx.now());
    fx.db.close();
  });
  // The readers once had a row every 30 s. They must give the same XP from on-change rows with gaps.
  test('the XP readers give the same results from on-change rows as from 30 s rows', () => {
    const fx = makePollerFixture();
    const dense = openDb(':memory:');
    const guild = fx.ctx.guildCfg.name;
    const t0 = fx.now();
    const HOUR = 3_600_000;
    // Idle for 50 min, chop for 20 min (+25 XP every 10 s), idle for about 2 h, chop for 15 min, idle.
    // The second burst starts between two heartbeat rows.
    const xpAt = (t: number): number => {
      const burst = (from: number, to: number) => Math.max(0, Math.floor((Math.min(t, to) - from) / 10_000)) * 25;
      return burst(t0 + 50 * 60_000, t0 + 70 * 60_000) + burst(t0 + 194.5 * 60_000, t0 + 209.5 * 60_000);
    };
    fx.setTab('in_game');
    const end = t0 + 5 * HOUR;
    for (let t = t0; t <= end; t += 5_000) {
      while (fx.now() < t) fx.advance(5_000);
      fx.setState(woodcutting(xpAt(t)));
      fx.poller.tick();
      if ((t - t0) % 30_000 === 0) {
        dense.addSnapshot(guild, { skills: { Woodcutting: { level: 1, xp: xpAt(t) } } }, t);
      }
    }
    const sparseCount = fx.db.snapshotsSince(guild, 0).length;
    expect(sparseCount).toBeLessThan(dense.snapshotsSince(guild, 0).length / 3);
    // As read at `now`: the rows after it do not exist yet.
    const samples = (db: typeof dense, since: number, now: number = end) =>
      skillSamplesOf(db.snapshotsSince<CompactState>(guild, since).filter(r => r.time <= now), now);
    // Window starts in idle stretches, also just before a burst (the gap before it is up to 10 minutes long).
    for (const since of [t0 - HOUR, t0 + 49 * 60_000, t0 + 75 * 60_000, t0 + 192 * 60_000]) {
      for (const now of [t0 + 80 * 60_000, t0 + 3 * HOUR, end]) {
        if (now <= since) continue;
        const want = xpAt(now) - xpAt(Math.max(since, t0));
        expect(xpGains(samples(fx.db, since, now)).Woodcutting ?? 0).toBe(want);
        expect(xpGains(samples(dense, since, now)).Woodcutting ?? 0).toBe(want);
      }
    }
    // The XP chart of the last 24 hours, by hour.
    expect(xpChartData(samples(fx.db, end - 24 * HOUR), end)).toEqual(xpChartData(samples(dense, end - 24 * HOUR), end));
    // The current skill of the status card: during a burst, just after it, and long after it.
    for (const now of [t0 + 60 * 60_000, t0 + 72 * 60_000, t0 + 80 * 60_000, t0 + 100 * 60_000, t0 + 200 * 60_000, t0 + 212 * 60_000]) {
      const got = currentSkill(samples(fx.db, now - XP_RATE_WINDOW_MS, now));
      const old = currentSkill(samples(dense, now - XP_RATE_WINDOW_MS, now));
      expect(got?.name).toBe(old?.name);
      // A changed state can wait up to 30 s for its row: at most 30 s of XP (75) over the 15 minute window.
      if (old) expect(Math.abs(got!.xpPerHour - old.xpPerHour)).toBeLessThanOrEqual(75 * 3_600_000 / XP_RATE_WINDOW_MS);
    }
    dense.close();
    fx.db.close();
  });
});
