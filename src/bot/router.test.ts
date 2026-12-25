import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, MessageFlags, PermissionFlagsBits,
  type ButtonInteraction, type ModalBuilder, type ModalSubmitInteraction, type ChatInputCommandInteraction, type Message, type TextChannel,
} from 'discord.js';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import { createStore } from '../agent/store';
import { createBudget } from '../orchestrator/budget';
import { openDb, type InstructionRow } from '../orchestrator/db';
import { createWakeCoordinator } from '../orchestrator/wakes';
import { createKeyedLock, createSemaphore } from '../shared/concurrency';
import { continuationText, parseContinuation } from '../shared/continuation';
import { createDeedsWatcher } from './deeds';
import { loadBotConfig } from './config';
import { bankSeen, geSeen, INFO_KINDS, shopSeen, tradeSeen } from './info-cards';
import { createQuestBook } from './quests';
import type { GuildContext } from './guild-context';
import { keepWorkMessage, rowDisplayText } from './work-message';
import { ANSWER_BTN_PREFIX, ANSWER_MODAL_PREFIX, BOARD_BTN_ID, STOP_BTN_PREFIX } from './next-moves';
import { refreshResult } from './next-steps';
import { createItemIdBook } from './receipt';
import { drawInspection, inspectionArt, nearbyPoints } from './inspection-art';
import { validateCardData } from '../cards/schema';
import { sanitizeDiscordText } from '../shared/sanitize';
import { linkLeaks } from '../testing/link-leaks';
import { EMBED_LIMITS, embedLength, type HelpEmbed } from './help-text';
import {
  ADMIT_TEXT, BANK_BTN_ID, CHECK_BANK_BTN_ID, CHECK_BANK_INSTRUCTION, CONFIRM_INST_PREFIX, createGuildRouter, DEFAULT_MAX_QUEUED_PER_USER, HELP_BTN_ID, MORE_BTN_ID, OFFER_BTN_ID, PAUSE_BTN_ID, RESUME_BTN_ID, SORT_FAILED_NOTICE,
} from './router';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeWorldState(skills: { name: string; level: number; baseLevel: number; experience: number }[]): BotWorldState {
  return {
    tick: 42,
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
    skills,
    inventory: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 1 }],
    equipment: [],
    nearbyNpcs: [],
    nearbyPlayers: [],
    nearbyLocs: [],
    groundItems: [],
    gameMessages: [],
    recentEvents: [],
    combatEvents: [],
  } as unknown as BotWorldState;
}

function makeRouterFixture(opts: {
  welcome?: boolean;
  confirmDestructive?: boolean;
  readAll?: boolean;
  dedicatedChannel?: boolean;
  allowedRoleId?: string;
  operatorRoleId?: string;
  anthropicCreate?: (params: unknown) => Promise<unknown>;
  state?: BotWorldState | null;
  /** No view of now: the last stored frame has this time. */
  oldFrameAt?: number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rs-router-test-'));
  dirs.push(root);
  const cfg = loadBotConfig({
    DISCORD_TOKEN: 'x',
    DISCORD_WELCOME: opts.welcome ? '1' : '0',
    DISCORD_CHANNEL_ID: '123456789012345678',
    ...(opts.allowedRoleId ? { DISCORD_ALLOWED_ROLE_ID: opts.allowedRoleId } : { DISCORD_ALLOW_EVERYONE: '1' }),
    ...(opts.operatorRoleId ? { DISCORD_OPERATOR_ROLE_ID: opts.operatorRoleId } : {}),
    ...(opts.readAll !== undefined ? { DISCORD_READ_ALL: opts.readAll ? '1' : '0' } : {}),
    ...(opts.dedicatedChannel !== undefined ? { DISCORD_DEDICATED_CHANNEL: opts.dedicatedChannel ? '1' : '0' } : {}),
    ...(opts.confirmDestructive !== undefined ? { DISCORD_CONFIRM_DESTRUCTIVE: opts.confirmDestructive ? '1' : '0' } : {}),
    RS_ACCOUNT: 'mybot1',
    RS_SERVER_HOST: 'game.example.org',
    GAMELINK_SOCKET: join(root, 'gamelink.sock'),
    GAMELINK_TOKEN_FILE: join(root, 'gamelink.token'),
    BOT_ALLOW_UNSANDBOXED: '1',
    DATA_DIR: join(root, 'data'),
  }, root);
  const guildCfg = cfg.guilds[0]!;
  const db = openDb(':memory:');
  const channelSent: { id: string; content: string }[] = [];
  const drawnCards: string[] = [];
  const logs: string[] = [];
  let frameCalls = 0;
  let state: BotWorldState | null = opts.state !== undefined ? opts.state : makeWorldState([
    { name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 },
    { name: 'Attack', level: 1, baseLevel: 1, experience: 0 },
    { name: 'Woodcutting', level: 1, baseLevel: 1, experience: 0 },
    { name: 'Fishing', level: 1, baseLevel: 1, experience: 0 },
  ]);

  const store = createStore(join(root, 'store'));
  let nextPubId = 1;
  const ctx = {
    cfg,
    guildCfg,
    splitMode: false,
    db,
    budget: createBudget(db, 30, { guild: guildCfg.name }),
    runner: { isRunning: () => false, currentJobId: () => null, run: async () => { throw new Error('unused'); } },
    link: {
      tabStatus: () => 'in_game',
      tabReason: () => null,
      startFrames: () => {},
      stopFrames: () => {},
      framesActive: () => false,
      frame: async () => { frameCalls++; return opts.oldFrameAt === undefined ? PNG : null; },
      latestFrame: () => (opts.oldFrameAt === undefined ? null : { at: opts.oldFrameAt, png: PNG }),
      drawCard: async (kind: string) => { drawnCards.push(kind); return PNG; },
    },
    anthropic: {
      messages: {
        create: opts.anthropicCreate ?? (async () => ({
          content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: cfg.smallModel,
        })),
      },
    } as unknown as Anthropic,
    store,
    knowledge: [],
    apiReference: '',
    wakes: createWakeCoordinator({ watchdogMs: cfg.watchdogMs }),
    withLock: createKeyedLock(),
    cardSemaphore: createSemaphore(1),
    itemIds: createItemIdBook(),
    getHealthSummary: () => 'Gateway connection: ws://127.0.0.1:8080 (connected)',
    stopping: false,
    channel: {
      guild: {
        members: {
          fetch: async () => ({ roles: [] }),
        },
      },
      send: async (p: { content: string }) => {
        const id = `pub-${nextPubId++}`;
        channelSent.push({ id, content: p.content });
        return { id, edit: async () => ({}) };
      },
    } as unknown as TextChannel,
    card: { update: async () => {}, picture: async () => null, instructionStarted: async () => {}, instructionEnded: async () => {}, messageDeleted: () => {} } as unknown as GuildContext['card'],
    advLog: null,
    gallery: null,
    posts: null,
    goal: 'Train skills',
    step: null,
    script: null,
    lastReceipt: null,
    initialFrame: null,
    logThreadInfo: null,
    galleryThreadInfo: null,
    recentFrames: [],
    pendingAlerts: [],
    current: null,
    instructionHistory: new Map(),
    clean: (t: string) => t,
    cleanUntrusted: (t: string) => sanitizeDiscordText(t, [], [], 'my character', undefined, true, true),
    log: (line: string) => { logs.push(line); },
    freshState: () => state,
    restingState: () => state,
    gameState: () => '# World State\nGateway: ws://127.0.0.1:8080\nCoins 500',
    getGoal: () => ctx.goal,
    setGoal: (g: string) => { ctx.goal = g; },
    pushAlert: () => {},
    emit: () => {},
    draw: async () => PNG,
    prevEvents: () => null,
    rememberSeen: () => {},
    deeds: createDeedsWatcher(),
    ideaFacts: () => ({ state: null, quests: { active: [], notStarted: [] }, slayer: null, goal: null }),
    infoCard: () => null,
    runTick: () => {},
    endEarly: (row: InstructionRow, why: string) => db.cancelWaiting(row.id, why),
    runNext: () => {},
  } as unknown as GuildContext;
  ctx.quests = createQuestBook(ctx);

  const router = createGuildRouter(ctx);
  ctx.infoCard = router.infoCard;
  return {
    root,
    ctx,
    db,
    store,
    router,
    channelSent,
    drawnCards,
    logs,
    getFrameCalls: () => frameCalls,
    setState: (s: BotWorldState | null) => { state = s; },
  };
}

describe('createGuildRouter', () => {
  test('Nearby draws only the matching request trail, with no line to stale positions', () => {
    const end = { x: 2791, z: 3182, level: 0 };
    const route = { instruction: 5, points: [{ ...end, x: 2790 }, end] };
    expect(nearbyPoints(end, 5, route)).toEqual(route.points);
    expect(nearbyPoints(end, 6, route)).toEqual([end]);
    expect(nearbyPoints({ ...end, level: 1 }, 5, route)).toHaveLength(1);
    expect(nearbyPoints({ ...end, z: 3200 }, 5, route)).toHaveLength(1);
    const { ctx, db } = makeRouterFixture();
    const art = inspectionArt(ctx);
    expect(art.nearby({ ...end, x: Infinity })).toBeUndefined();
    ctx.cfg.gameBanner = false;
    expect(art.nearby(end)).toBeUndefined();
    db.close();
  });

  test('Nearby attaches landmarks to their map only and shares the picture between clicks', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/maps/m43_49.jm2', import.meta.url))) return;
    const state = makeWorldState([]);
    Object.assign(state.player!, { worldX: 2797, worldZ: 3155 });
    const { ctx, db } = makeRouterFixture({ state });
    try {
      ctx.cfg.gameBanner = true;
      const info = ctx.infoCard('nearby')!;
      const calls: unknown[] = [];
      ctx.link.drawCard = async (kind, data, frame) => {
        calls.push([kind, validateCardData('nearby', data), !!frame]);
        return PNG;
      };
      const first = info.art!();
      expect(ctx.infoCard('nearby')!.art!()).toBe(first);
      await first;
      await drawInspection(ctx, info);
      expect(calls[0]).toEqual(['nearby', expect.objectContaining({
        area: 'Brimhaven', landmarks: expect.arrayContaining([{ icon: 31, distance: 3, bearing: 270 }]),
      }), true]);
      expect(info.req.data).not.toHaveProperty('landmarks');
      expect(info.facts).not.toContain('2797');
      await drawInspection(ctx, { ...info, art: async () => ({ png: new Uint8Array(), landmarks: [{ icon: 31, distance: 0 }] }) });
      expect(calls[1]).toEqual(['nearby', info.req.data, false]);
    } finally { db.close(); }
  }, 15_000);

  test('Dialogue replies privately with speech only and gives an empty state before the first conversation', async () => {
    const state = makeWorldState([]);
    const { ctx, db, router, drawnCards } = makeRouterFixture({ state });
    try {
      expect(ctx.infoCard('dialogue')).toBeNull();
      state.recentDialogs = [{ tick: 41, text: ['Guide', 'Hello!'], interfaceId: 4882 }];
      const replies: { flags?: number; files?: { name: string }[] }[] = [];
      await router.onButton({ customId: 'dialogue', member: { roles: [] }, user: { id: 'reader' },
        reply: async (p: typeof replies[number]) => { replies.push(p); },
      } as unknown as ButtonInteraction);
      expect(replies[0].flags).toBe(MessageFlags.Ephemeral);
      expect(replies[0].files?.[0].name).toBe('dialogue.png');
      expect(drawnCards).toEqual(['dialogue']);
    } finally { db.close(); }
  });

  test('a card that needs the game says why it is empty', async () => {
    const { ctx, db, router } = makeRouterFixture({ state: null });
    const press = async (customId: string) => {
      const replies: { content: string }[] = [];
      await router.onButton({ customId, member: { roles: [] }, user: { id: `reader-${customId}` },
        reply: async (p: typeof replies[number]) => { replies.push(p); },
      } as unknown as ButtonInteraction);
      return replies[0]!.content;
    };
    ctx.link.tabStatus = () => 'login_refused';
    for (const card of ['skills', 'prayer', 'nearby']) expect(await press(card)).toBe('The game refused my login. An operator needs to check the account.');
    ctx.link.tabStatus = () => 'in_game';
    expect(await press('skills')).toBe("I'm still connecting to the game. Try again in a moment.");
    // The sort takes "check the GE" for a question about this card, so the text gives words that start a walk.
    expect(await press('ge')).toContain('go to the Grand Exchange and open it');
    db.close();
  });

  test('equipment checks the whole visible outfit and shares renders across repeated requests', async () => {
    const { ctx, db } = makeRouterFixture();
    const outfit = { gender: 0, parts: [0,0,0,0,274,0,282,292,263,290,298,268],
      colours: [6798,12,25238,4626,4574,10275], ready: 808 };
    ctx.link.outfit = async () => outfit;
    const art = inspectionArt(ctx);
    try {
      expect(await art.equipment([{ slot: 4, id: 75 }])).toBeUndefined();
      outfit.parts[3] = 2914;
      expect(await art.equipment([])).toBeUndefined();
      outfit.parts[3] = 0;
      if (await Bun.file(new URL('../../vendor/rs-sdk/server/content/pack/idk.pack', import.meta.url)).exists()) {
        const [first, second] = await Promise.all([art.equipment([]), art.equipment([{ slot: 13, id: 882 }])]);
        expect(first?.length).toBeGreaterThan(1000);
        expect(second).toBe(first);
        outfit.colours[0] = 54193;
        expect(await art.equipment([])).not.toEqual(first);
      }
      ctx.cfg.gameAvatar = false;
      let read = false;
      ctx.link.outfit = async () => { read = true; return outfit; };
      expect(await art.equipment([])).toBeUndefined();
      expect(read).toBeFalse();
    } finally { db.close(); }
  }, 15_000);

  test('equipment omits a mismatched helmet and art failures still return the requested card', async () => {
    const { ctx, db, drawnCards } = makeRouterFixture();
    let reads = 0;
    ctx.link.chathead = async () => {
      reads++;
      return { gender: 0, hat: 586, cape: 0, hair: 0, jaw: 271, hairColour: 5, skinColour: 6 };
    };
    const info = ctx.infoCard('equipment')!;
    expect(await info.art!()).toBeUndefined();
    ctx.cfg.gameAvatar = false;
    expect(await inspectionArt(ctx).equipment([{ slot: 0, id: 74 }])).toBeUndefined();
    expect(reads).toBe(1);
    expect(await drawInspection(ctx, { ...info, art: async () => { throw new Error('missing sprite'); } })).toEqual(PNG);
    expect(drawnCards).toEqual(['equipment']);
    db.close();
  });

  test('every info card has words for its picture description and for an answer, never the raw data', () => {
    const { ctx, db } = makeRouterFixture();
    const s = ctx.freshState()!;
    Object.assign(s, {
      prayers: { prayerPoints: 3, prayerLevel: 5, activePrayers: [true] },
      equipment: [{ slot: 3, id: 1353, name: 'Steel axe', count: 1 }],
      nearbyNpcs: [{ index: 1, name: 'Banker', combatLevel: 0, healthPercent: null, distance: 1, options: ['Bank'] }],
      recentDialogs: [{ tick: 41, text: ['Guide', 'Hello!'], interfaceId: 4882 }],
      bank: { isOpen: true, items: [{ slot: 0, id: 1521, name: 'Oak logs', count: 40 }] },
      ge: { isOpen: true, offers: [{ item: 1521, name: 'Oak logs', side: 'sell', quantity: 40, price: 30, filled: 12, state: 'open' }] },
      shop: { isOpen: true, title: 'Bob\'s Axes', shopItems: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 10, buyPrice: 16 }] },
      trade: { isOpen: true, screen: 'offer', partner: 'Sam', myOffer: [], theirOffer: [], myAccepted: false, partnerAccepted: false },
    });
    for (const [kind, value] of [['bank', bankSeen(s)], ['ge', geSeen(s)], ['shop', shopSeen(s)], ['trade', tradeSeen(s)]] as const) {
      expect(value).toBeTruthy();
      db.setSeen(ctx.guildCfg.name, kind, value, Date.now());
    }
    const now = Date.now();
    db.addSnapshot(ctx.guildCfg.name, { skills: { Mining: { level: 2, xp: 50 } } }, now - 3_600_000);
    db.addSnapshot(ctx.guildCfg.name, { skills: { Mining: { level: 2, xp: 900 } } }, now - 60_000);
    for (const kind of INFO_KINDS) {
      if (kind === 'frame') continue;
      const facts = ctx.infoCard(kind)?.facts;
      expect([kind, typeof facts]).toEqual([kind, 'string']);
      expect([kind, facts!.match(/[{}"\[\]]|undefined|null|NaN/)]).toEqual([kind, null]);
      expect(facts!.length).toBeGreaterThan(10);
    }
    db.close();
  });

  test('Status answers in private with the picture of the pinned card and its description', async () => {
    const { ctx, db, router } = makeRouterFixture();
    const edits: { content?: string; files?: { attachment: unknown; name: string; description: string }[]; components?: unknown[] }[] = [];
    let flags: number | undefined;
    const press = () => router.onButton({
      customId: 'status', member: { roles: [] }, user: { id: `u${edits.length}` },
      deferReply: async (p: { flags?: number }) => { flags = p.flags; },
      editReply: async (p: typeof edits[number]) => { edits.push(p); return { id: 'r' }; },
      reply: async (p: typeof edits[number]) => { edits.push(p); return { id: 'r' }; },
    } as unknown as ButtonInteraction);
    ctx.card = { picture: async () => ({ png: PNG, alt: 'Status card. Ready for your next request.' }) } as unknown as GuildContext['card'];
    await press();
    expect(flags).toBe(MessageFlags.Ephemeral);
    expect(edits[0]!.files).toEqual([expect.objectContaining({ name: 'status.png', description: 'Status card. Ready for your next request.' })]);
    // The picture shows that nothing runs and nothing waits, so the text does not say it too.
    expect(edits[0]!.content).toBe('');
    const done = db.enqueueInstruction(ctx.guildCfg.name, 'Sam', 'chop 2 logs', 'instruction', { userId: 'u9' });
    db.startInstruction(done);
    db.finishInstruction(done, 'done', 'I chopped 2 logs.', 0);
    db.enqueueInstruction(ctx.guildCfg.name, 'Alex', 'fish shrimps', 'instruction', { userId: 'u8' });
    await press();
    expect(edits.pop()!.content!.split('\n')).toEqual(['**Last request** (from Sam): "chop 2 logs" → I chopped 2 logs.', '**Queue:** 1. #2: fish shrimps — by Alex']);
    db.cancelWaiting(2);
    // Without a picture the words still arrive.
    ctx.card = { picture: async () => null } as unknown as GuildContext['card'];
    await press();
    expect(edits[1]!.files ?? []).toEqual([]);
    expect(edits[1]!.content).toContain('**Queue:** empty');
    db.close();
  });

  test('a member can look at four cards in a row, and then hears to wait', async () => {
    const { db, router } = makeRouterFixture();
    const answers: string[] = [];
    const press = (id: string) => router.onButton({
      customId: 'skills', member: { roles: [] }, user: { id },
      deferReply: async () => {}, editReply: async () => { answers.push('card'); },
      reply: async (p: { content: string; flags?: number }) => { answers.push(`${p.flags === MessageFlags.Ephemeral ? '' : 'PUBLIC '}${p.content}`); },
    } as unknown as ButtonInteraction);
    for (let i = 0; i < 5; i++) await press('u1');
    await press('u2');
    expect(answers).toEqual(['card', 'card', 'card', 'card', 'Wait a few seconds, then press again.', 'card']);
    db.close();
  });

  test.each(['retired', 'answer_form:1', 'toString', 'x'.repeat(100)])('a button that this version does not know gets an answer: %s', async customId => {
    const { db, router } = makeRouterFixture();
    const answers: { content: string; flags?: number }[] = [];
    await router.onButton({ customId, member: { roles: [] }, user: { id: 'u1' }, reply: async (p: typeof answers[number]) => { answers.push(p); } } as unknown as ButtonInteraction);
    expect(answers).toEqual([expect.objectContaining({ content: expect.stringContaining('This button no longer works.'), flags: MessageFlags.Ephemeral })]);
    db.close();
  });

  test('More… shows the other cards in private, and only the threads to a member without the role', async () => {
    const { ctx, db, router } = makeRouterFixture({ allowedRoleId: '223456789012345678' });
    type Reply = { content: string; flags?: number; components: { components: { data: { label: string } }[] }[] };
    const press = async (roles: string[]): Promise<Reply> => {
      let out: Reply | null = null;
      await router.onButton({ customId: MORE_BTN_ID, member: { roles }, user: { id: 'u1' }, reply: async (p: Reply) => { out = p; } } as unknown as ButtonInteraction);
      return out!;
    };
    const labels = (r: Reply) => r.components.map(row => row.components.map(b => b.data.label));
    const refused = await press([]);
    expect(refused).toMatchObject({ content: 'You need the <@&223456789012345678> role to see that.', flags: MessageFlags.Ephemeral, components: [] });
    ctx.logThreadInfo = { id: '2', url: 'https://discord.com/channels/1/2' };
    expect(labels(await press([]))).toEqual([['Adventure Log']]);
    expect(labels(await press(['223456789012345678']))).toEqual([['Equipment', 'Nearby', 'Prayer', 'Dialogue', 'Market (GE)'], ['Adventure Log']]);
    db.close();
  });

  test('/help and How to Play button return beginner guide with dynamic level-based starter ideas', async () => {
    const fx = makeRouterFixture({ readAll: true });
    const replies: { embeds: HelpEmbed[]; flags?: number }[] = [];
    const cmd = {
      commandName: 'help',
      user: { id: 'u1', username: 'sam' },
      member: { displayName: 'Sam', roles: [] },
      reply: async (p: { embeds: HelpEmbed[]; flags?: number }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction;
    const text = (e: HelpEmbed) => [e.title, e.description, ...e.fields.flatMap(f => [f.name, f.value])].join('\n');

    await fx.router.onCommand(cmd);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.flags).toBe(MessageFlags.Ephemeral);
    const help = replies[0]!.embeds[0]!;
    expect(help.description).toContain('One channel, **one adventurer**');
    expect(help.fields.map(f => f.name)).toEqual(['💬 Try saying', '💡 Your own idea', '✅ When I finish', '🤝 One adventurer for all of us', '👀 Look around', '🚫 What I will not do']);
    expect(text(help)).toContain('Kill chickens in Lumbridge');
    expect(text(help)).toContain('I go on by myself');
    expect(embedLength(help)).toBeLessThanOrEqual(EMBED_LIMITS.total);
    for (const f of help.fields) expect(f.value.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldValue);

    // Level up skills -> starter ideas adapt to higher levels cleanly.
    fx.setState(makeWorldState([
      { name: 'Hitpoints', level: 25, baseLevel: 25, experience: 8_000 },
      { name: 'Attack', level: 20, baseLevel: 20, experience: 4_500 },
      { name: 'Woodcutting', level: 35, baseLevel: 35, experience: 23_000 },
      { name: 'Fishing', level: 25, baseLevel: 25, experience: 8_000 },
    ]));
    await fx.router.onButton({
      customId: HELP_BTN_ID,
      user: { id: 'u1', username: 'sam' },
      member: { displayName: 'Sam', roles: [] },
      reply: async (p: { embeds: HelpEmbed[]; flags?: number }) => { replies.push(p); },
    } as unknown as ButtonInteraction);
    expect(replies).toHaveLength(2);
    expect(replies[1]!.flags).toBe(MessageFlags.Ephemeral);
    expect(text(replies[1]!.embeds[0]!)).toContain('willow');

    fx.db.close();
  });

  test('question fallback uses pickInfoCard when classifier returns card:null, attaches frame/xp_chart PNGs, and leaves wiki questions card-free', async () => {
    const seenPrompts: { system?: unknown; messages?: unknown }[] = [];
    const fx = makeRouterFixture({
      anthropicCreate: async params => {
        const p = params as { system?: string };
        seenPrompts.push(params as { system?: unknown; messages?: unknown });
        if (p.system?.includes('You sort messages')) {
          return {
            content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
            model: 'claude-haiku-5-5',
          };
        }
        return {
          content: [{ type: 'text', text: 'Here you go!' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });

    // Seed two snapshots so xp_chart has a 24h series.
    const now = Date.now();
    fx.db.addSnapshot(fx.ctx.guildCfg.name, { hp: 10, maxHp: 10, x: 3222, z: 3218, plane: 0, inCombat: false, skills: { Woodcutting: { level: 1, xp: 0 } }, inventory: {} }, now - 60_000);
    fx.db.addSnapshot(fx.ctx.guildCfg.name, { hp: 10, maxHp: 10, x: 3222, z: 3218, plane: 0, inCombat: false, skills: { Woodcutting: { level: 2, xp: 150 } }, inventory: {} }, now);

    const replies: { content: string; files?: { name: string }[] }[] = [];
    const mkMsg = (id: string) => ({
      id,
      channel: {},
      author: { id: `u-${id}`, username: `u-${id}` },
      member: { displayName: `u-${id}`, roles: [] },
      react: async () => {},
      reply: async (p: { content: string; files?: { name: string }[] }) => { replies.push(p); },
    }) as unknown as Message;

    // 1. "where are you?" with card:null -> attaches live frame.png.
    await fx.router.onMessage(mkMsg('q1'), 'where are you?', true, async () => [], 'bot');
    expect(fx.getFrameCalls()).toBe(1);
    expect(replies.at(-1)?.files?.map(f => f.name)).toEqual(['frame.png']);

    // 2. "xp today?" with card:null -> attaches xp_chart.png.
    await fx.router.onMessage(mkMsg('q2'), 'how much xp today?', true, async () => [], 'bot');
    expect(fx.drawnCards).toContain('xp_chart');
    expect(replies.at(-1)?.files?.map(f => f.name)).toEqual(['xp_chart.png']);

    // 3. General wiki question -> card:null stays null (no image attached), and personality + <bot_guide> reach answer model.
    writeFileSync(join(fx.root, 'store', 'personality.md'), 'Friendly Lumbridge adventurer.');
    await fx.router.onMessage(mkMsg('q3'), 'how do quests work?', true, async () => [], 'bot');
    expect(replies.at(-1)?.files ?? []).toEqual([]);
    const answerSys = String(seenPrompts.at(-1)?.system ?? '');
    expect(answerSys).toContain('<bot_guide>');
    expect(answerSys).toContain('Friendly Lumbridge adventurer.');

    fx.db.close();
  });

  test('narrowed DESTRUCTIVE_RE allows safe phrases while confirming true destructive actions, and unseen Bank shows friendly copy', async () => {
    const fx = makeRouterFixture({
      confirmDestructive: true,
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });

    const replies: { content: string; components?: unknown[] }[] = [];
    const mkMsg = (id: string, uid: string) => ({
      id,
      channel: {},
      author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async () => {},
      reply: async (p: { content: string; components?: unknown[] }) => { replies.push(p); },
    }) as unknown as Message;

    await fx.router.onMessage(mkMsg('m1', 'u1'), 'pick up drops around cows', true, async () => [], 'bot');
    expect(replies).toHaveLength(0);
    await fx.router.onMessage(mkMsg('m2', 'u2'), 'clear out cows in Lumbridge', true, async () => [], 'bot');
    expect(replies).toHaveLength(0);
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(2);

    // True destructive action still prompts confirmation.
    await fx.router.onMessage(mkMsg('m3', 'u3'), 'clear my inventory', true, async () => [], 'bot');
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content).toContain('This can cost us items or progress');
    expect(replies[0]!.components?.length).toBeGreaterThan(0);

    // Unseen Bank button reply uses beginner-friendly copy.
    const btnReplies: { content: string; flags?: number; components?: { components: { data: { custom_id?: string } }[] }[] }[] = [];
    await fx.router.onButton({
      customId: BANK_BTN_ID,
      user: { id: 'u1', username: 'u1' },
      member: { displayName: 'u1', roles: [] },
      reply: async (p: (typeof btnReplies)[number]) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(btnReplies[0]!.flags).toBe(MessageFlags.Ephemeral);
    expect(btnReplies[0]!.content).toContain("I haven't opened the bank yet");
    expect(btnReplies[0]!.components?.[0]?.components.map(c => c.data.custom_id)).toEqual([CHECK_BANK_BTN_ID]);

    fx.db.close();
  });

  test('operator report uses the available space, keeps complete lines and closes the code block', () => {
    const { ctx, router, db } = makeRouterFixture();
    const lines = Array.from({ length: 160 }, (_, i) => 'Fishing ' + i + ' 🐟 (3,287,875 xp)');
    ctx.gameState = () => lines.join('\n');
    const status = router.statusText(true);
    expect(status.length).toBeLessThanOrEqual(2000);
    expect(status.endsWith('\n```\n[... cut ...]')).toBe(true);
    const report = status.split('```')[1]!.trim();
    expect(report.length).toBeGreaterThan(900);
    expect(report.split('\n')).toEqual(lines.slice(0, report.split('\n').length));
    ctx.gameState = () => 'x'.repeat(3000);
    expect(router.statusText(true)).not.toContain('```');
    db.close();
  });

  test('operator clicks update both private panels, retain cancel buttons and never invert stale actions', async () => {
    const role = '323456789012345678';
    const { router, db, ctx } = makeRouterFixture({ operatorRoleId: role });
    let stops = 0;
    ctx.stopAutopilot = () => { stops++; return true; };
    db.addTimer(ctx.guildCfg.name, Date.now() + 60_000, 'check');
    type Panel = { content: string; components: { components: { data: { label: string; custom_id: string } }[] }[] };
    const visible = new Map<string, Panel>();
    const click = async (id: string, customId: string) => {
      await router.onButton({
        customId, user: { id }, member: { roles: [role] },
        message: { id, flags: { has: (flag: number) => flag === MessageFlags.Ephemeral } },
        deferReply: async () => {},
        editReply: async (p: Panel) => { visible.set(id, p); return { id }; },
        update: async (p: Panel) => { visible.set(id, p); },
        webhook: { editMessage: async (key: string, p: Panel) => { visible.set(key, p); } },
      } as unknown as ButtonInteraction);
    };
    const check = (paused: boolean) => {
      expect(db.isPaused(ctx.guildCfg.name)).toBe(paused);
      expect(visible.size).toBe(2);
      for (const panel of visible.values()) {
        expect(panel.content.includes('[PAUSED]')).toBe(paused);
        expect(panel.components[0]!.components[0]!.data).toMatchObject({
          label: paused ? 'Resume' : 'Pause', custom_id: paused ? RESUME_BTN_ID : PAUSE_BTN_ID,
        });
        expect(panel.components[1]!.components[0]!.data.label).toStartWith('Cancel timer');
      }
    };
    await click('one', 'status');
    await click('two', 'status');
    check(false);
    await click('one', PAUSE_BTN_ID);
    check(true);
    await click('two', PAUSE_BTN_ID);
    check(true);
    expect(stops).toBe(1);
    await click('two', RESUME_BTN_ID);
    check(false);
    await click('one', 'pause_toggle');
    check(false);
    db.close();
  });

  test('statusText hides raw SDK/gateway/script telemetry from players while keeping it for operators, and /queue posts votable public notice', async () => {
    const OP_ROLE = '323456789012345678';
    const fx = makeRouterFixture({ operatorRoleId: OP_ROLE });
    fx.db.recordScriptRun(fx.ctx.guildCfg.name, 'chop-oaks', { ok: true, durationMs: 12_000, xpGained: 250 });

    const playerStatus = fx.router.statusText(false);
    expect(playerStatus).toContain('**Location:** Lumbridge (3222, 3218)');
    expect(playerStatus).not.toContain('# World State');
    expect(playerStatus).not.toContain('Gateway connection');
    expect(playerStatus).not.toContain('**Scripts:**');

    const opStatus = fx.router.statusText(true);
    expect(opStatus).toContain('# World State');
    expect(opStatus).toContain('Gateway connection');
    expect(opStatus).toContain('**Scripts:** chop-oaks (1/1)');

    // Seed an earlier item so /queue item #2 can be voted up by 👍.
    fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Bob', 'chop logs', 'instruction', { userId: 'u0' });

    // /queue instruction:... posts a public channel notice, saves its messageId, and supports 👍 votes + /queue listing.
    const cmdReplies: { content: string; flags?: number }[] = [];
    await fx.router.onCommand({
      commandName: 'queue',
      user: { id: 'u1', username: 'sam' },
      member: { displayName: 'Sam', roles: [] },
      options: { getString: (k: string) => (k === 'instruction' ? 'mine copper' : null) },
      reply: async (p: { content: string; flags?: number }) => { cmdReplies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(fx.channelSent).toHaveLength(1);
    expect(fx.channelSent[0]!.content).toContain('Queued (#2) by Sam: mine copper');
    expect(fx.channelSent[0]!.content).toContain('React 👍');
    expect(cmdReplies.at(-1)?.content).toBe('Queued (#2): mine copper');

    // Another user votes 👍 on the public /queue notice -> vote is recorded and reflected in /queue list & statusText.
    const pubId = fx.channelSent[0]!.id;
    await fx.router.onReaction({
      messageId: pubId,
      userId: 'u2',
      userIsBot: false,
      emoji: '👍',
    });
    expect(fx.db.countQueueVotes(2)).toBe(1);

    await fx.router.onCommand({
      commandName: 'queue',
      user: { id: 'u2', username: 'alex' },
      member: { displayName: 'Alex', roles: [] },
      options: { getString: () => null },
      reply: async (p: { content: string; flags?: number }) => { cmdReplies.push(p); },
    } as unknown as ChatInputCommandInteraction);
    expect(cmdReplies.at(-1)?.content).toContain('#2: mine copper — by Sam (👍 1)');

    // Operator /status receives includeOperatorInfo=true via PermissionFlagsBits.ManageGuild.
    await fx.router.onCommand({
      commandName: 'status',
      user: { id: 'op1', username: 'mod' },
      member: { displayName: 'Mod', roles: [OP_ROLE], permissions: PermissionFlagsBits.ManageGuild },
      reply: async (p: { content: string; flags?: number }) => { cmdReplies.push(p); },
    } as unknown as ChatInputCommandInteraction);
    expect(cmdReplies.at(-1)?.content).toContain('# World State');

    fx.db.close();
  });

  test('"Go check the bank" queues the bank instruction once, with the queue limits of a typed request', async () => {
    const fx = makeRouterFixture();
    const replies: { content: string; flags?: number }[] = [];
    const press = (uid: string) => fx.router.onButton({
      customId: CHECK_BANK_BTN_ID,
      user: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      reply: async (p: { content: string; flags?: number }) => { replies.push(p); },
    } as unknown as ButtonInteraction);

    await press('u1');
    const queued = fx.db.listQueue(fx.ctx.guildCfg.name);
    expect(queued.map(r => [r.text, r.userId, r.user])).toEqual([[CHECK_BANK_INSTRUCTION, 'u1', 'u1']]);
    expect(replies[0]!.flags).toBe(MessageFlags.Ephemeral);
    expect(replies[0]!.content).toContain(`Queued (#${queued[0]!.id}): ${CHECK_BANK_INSTRUCTION}`);
    expect(fx.channelSent[0]!.content).toContain(`Queued (#${queued[0]!.id}) by u1: ${CHECK_BANK_INSTRUCTION}`);

    // A second press, by anyone, does not queue the same trip twice.
    await press('u2');
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(1);
    expect(replies[1]!.content).toBe('Already on it: u1 asked for the same.');
    await press('u1');
    expect(replies[2]!.content).toBe('Already on it: you asked for the same.');
    fx.db.close();
  });

  describe('the buttons under a result', () => {
    type Sent = { content?: string; components?: { components: { data: { custom_id?: string } }[] }[]; files?: unknown[]; flags?: number };
    function presser(fx: ReturnType<typeof makeRouterFixture>) {
      const sent: Sent[] = [], updates: Sent[] = [], modals: { data: { custom_id?: string } }[] = [];
      const base = (uid: string, customId: string) => ({
        customId, user: { id: uid, username: uid }, member: { displayName: uid, roles: [] },
        isButton: () => true, isFromMessage: () => true,
        reply: async (p: Sent) => { sent.push(p); }, update: async (p: Sent) => { updates.push(p); },
        deferReply: async () => {}, editReply: async (p: Sent) => { sent.push(p); },
        // toJSON checks the form against the limits of Discord.
        showModal: async (m: ModalBuilder) => { modals.push({ data: m.toJSON() }); },
      });
      return {
        sent, updates, modals,
        press: (uid: string, customId: string) => fx.router.onButton(base(uid, customId) as unknown as ButtonInteraction),
        answer: (uid: string, customId: string, text: string) => fx.router.onModal({ ...base(uid, customId), isButton: () => false, fields: { getTextInputValue: () => text } } as unknown as ModalSubmitInteraction),
      };
    }
    function result(fx: ReturnType<typeof makeRouterFixture>, request: string, outcome: string, status: 'done' | 'stopped' = 'done', uid = 'u1') {
      const g = fx.ctx.guildCfg.name;
      const id = fx.db.enqueueInstruction(g, uid, request, 'instruction', { userId: uid });
      fx.db.startInstruction(id);
      fx.db.finishInstruction(id, status, 'Which gate?', 0);
      fx.db.saveRequestOutcome(id, id, outcome);
      return id;
    }

    test('Continue works once, for any player, with the request as it was', async () => {
      const fx = makeRouterFixture();
      const p = presser(fx);
      for (const [outcome, status] of [['unverified', 'done'], ['stopped', 'stopped'], ['failed', 'done'], ['unsuccessful', 'done'], ['incomplete', 'done']] as const) {
        const id = result(fx, 'Chop 20 oak logs ' + outcome, outcome, status);
        await p.press('u2' + outcome, 'next:' + id);
        const [row] = fx.db.listQueue(fx.ctx.guildCfg.name);
        expect([row!.text, row!.userId]).toEqual(['Chop 20 oak logs ' + outcome, 'u2' + outcome]);
        expect(p.updates.at(-1)!.components).toEqual([]);
        expect(fx.channelSent.at(-1)!.content).toContain(`by u2${outcome}: Chop 20 oak logs ${outcome}`);
        fx.db.startInstruction(row!.id);
        fx.db.finishInstruction(row!.id, 'done', '', 0);
        await p.press('u3' + outcome, 'next:' + id);
        expect(p.sent.at(-1)!.content).toContain('already picked up');
        expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
      }
      fx.db.close();
    });

    test('a button refuses a finished, foreign, old or invented result', async () => {
      const fx = makeRouterFixture();
      const p = presser(fx);
      const done = result(fx, 'Dance', 'done');
      const old = result(fx, 'Fish', 'unverified');
      fx.db.raw.query('UPDATE instructions SET ended_at = ended_at - 86500000 WHERE id = ?').run(old);
      const foreign = fx.db.enqueueInstruction('other', 'x', 'secret', 'instruction', { userId: 'x' });
      fx.db.startInstruction(foreign);
      fx.db.finishInstruction(foreign, 'done', '', 0);
      fx.db.saveRequestOutcome(foreign, foreign, 'unverified');
      for (const id of [done, old, foreign, 99_999, 'abc', '1e3', '-1', '']) await p.press('u' + id, 'next:' + id);
      expect(p.sent).toHaveLength(8);
      for (const s of p.sent) expect(s.content).toContain('That result is done');
      await p.press('u9', 'idea:__proto__');
      expect(p.sent.at(-1)!.content).toContain('no longer fits');
      expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
      fx.db.close();
    });

    test('Answer opens a form, and the answer goes with the original request', async () => {
      const fx = makeRouterFixture();
      const p = presser(fx);
      const id = result(fx, 'Find a way inside. Keep the key.', 'blocked');
      await p.press('u2', 'next:' + id);
      expect(p.sent.at(-1)!.content).toContain('I need your answer first');
      await p.press('u2', 'answer:' + id);
      expect(p.modals[0]!.data.custom_id).toBe('answer_form:' + id);
      await p.answer('u2', 'answer_form:' + id, '  \n ');
      expect(p.sent.at(-1)!.content).toContain('empty');
      await p.answer('u2', 'answer_form:' + id, 'the west\ngate');
      expect(fx.db.listQueue(fx.ctx.guildCfg.name).map(r => r.text)).toEqual(['Find a way inside. Keep the key.\nPlayer clarification: the west gate']);
      expect(fx.channelSent.at(-1)!.content).toContain('Find a way inside. Keep the key. (answer: the west gate)');
      await p.press('u3', 'answer:' + id);
      expect(p.modals).toHaveLength(1);
      expect(p.sent.at(-1)!.content).toContain('already answered');
      // The request and the answer share the limit of one request.
      const long = result(fx, 'x'.repeat(900), 'blocked');
      await p.press('u4', 'answer:' + long);
      expect(p.modals).toHaveLength(2);
      const max = Number(/"max_length":(\d+)/.exec(JSON.stringify(p.modals[1]))![1]);
      await p.answer('u4', 'answer_form:' + long, 'y'.repeat(max));
      expect(fx.db.listQueue(fx.ctx.guildCfg.name).at(-1)!.text).toEndWith('y'.repeat(max));
      await p.press('u4', 'answer:' + result(fx, 'x'.repeat(970), 'blocked'));
      expect(p.sent.at(-1)!.content).toContain('too long for an answer');
      fx.db.close();
    });

    test('a dangerous request asks again before it goes on', async () => {
      const fx = makeRouterFixture({ confirmDestructive: true });
      const p = presser(fx);
      const id = result(fx, 'Drop everything', 'stopped', 'stopped');
      await p.press('u2', 'next:' + id);
      expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
      const confirm = p.sent.at(-1)!.components!.flatMap(r => r.components).map(c => c.data.custom_id!).find(c => c.startsWith(CONFIRM_INST_PREFIX))!;
      expect(confirm).toBeDefined();
      await p.press('u2', confirm);
      expect(fx.db.listQueue(fx.ctx.guildCfg.name).map(r => r.text)).toEqual(['Drop everything']);
      expect(fx.db.resumeTarget(fx.ctx.guildCfg.name, id)).toBeNull();
      fx.db.close();
    });

    test('the notice board offers ideas, and a press sends the words of now', async () => {
      const fx = makeRouterFixture();
      fx.ctx.ideaFacts = () => ({ state: fx.ctx.freshState(), quests: { active: [], notStarted: [] }, slayer: { name: 'Banshees', left: 3 }, goal: null });
      const p = presser(fx);
      await p.press('u1', 'board');
      const ids = p.sent[0]!.components!.flatMap(r => r.components).map(c => c.data.custom_id!);
      expect(ids[0]).toBe('idea:slayer');
      expect(ids).toHaveLength(5);
      expect(p.sent[0]!.files).toHaveLength(1);
      expect(fx.drawnCards).toEqual(['board']);
      await p.press('u1', 'idea:slayer');
      expect(fx.db.listQueue(fx.ctx.guildCfg.name).map(r => r.text)).toEqual(['Finish our Slayer task']);
      fx.db.close();
    });

    test('a member without the player role gets no board, form or request', async () => {
      const fx = makeRouterFixture({ allowedRoleId: '523456789012345678' });
      const p = presser(fx);
      const id = result(fx, 'Find a way inside', 'blocked');
      for (const b of ['board', 'answer:' + id, 'next:' + id, 'idea:try:1']) await p.press('u2', b);
      await p.answer('u2', 'answer_form:' + id, 'the west gate');
      expect(p.sent).toHaveLength(5);
      for (const s of p.sent) expect(s.content).toStartWith('You need the <@&523456789012345678> role to send requests.');
      expect(p.modals).toEqual([]);
      expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
      fx.db.close();
    });
  });

  test('"Go check the bank" refuses a member without the player role and a full queue', async () => {
    const ROLE = '523456789012345678';
    const fx = makeRouterFixture({ allowedRoleId: ROLE });
    const replies: { content: string }[] = [];
    await fx.router.onButton({
      customId: CHECK_BANK_BTN_ID,
      user: { id: 'u1', username: 'u1' },
      member: { displayName: 'u1', roles: [] },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);
    expect(replies[0]!.content).toStartWith(`You need the <@&${ROLE}> role to send requests.`);
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);

    for (let i = 0; i < fx.ctx.cfg.queueMax; i++) fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'x', `chop ${i}`, 'instruction', { userId: `x${i}` });
    await fx.router.onButton({
      customId: CHECK_BANK_BTN_ID,
      user: { id: 'u2', username: 'u2' },
      member: { displayName: 'u2', roles: [ROLE] },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);
    expect(replies[1]!.content).toBe('The queue is full. Try again later.');
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(fx.ctx.cfg.queueMax);
    fx.db.close();
  });

  test('a member gets one welcome on their first message to the bot, and chat between people gets none', async () => {
    const fx = makeRouterFixture({
      welcome: true,
      anthropicCreate: async (params: unknown) => ({
        content: [{ type: 'text', text: JSON.stringify(params).includes('hey bot') ? '{"to_bot":true,"kind":"question","card":null}' : '{"to_bot":false}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    const replies: { uid: string; content: string }[] = [];
    const mkMsg = (id: string, uid: string) => ({
      id,
      channel: {},
      author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push({ uid, content: p.content }); },
    }) as unknown as Message;
    const welcomes = () => replies.filter(r => r.content.includes('👋 Welcome!'));

    // Chat that is not for the bot gets no welcome.
    await fx.router.onMessage(mkMsg('m0', 'new1'), 'hello everyone', false, async () => [], 'bot');
    expect(welcomes()).toHaveLength(0);
    await fx.router.onMessage(mkMsg('m1', 'new1'), 'hey bot what are you doing', false, async () => [], 'bot');
    await fx.router.onMessage(mkMsg('m2', 'new1'), 'hey bot again', false, async () => [], 'bot');
    expect(welcomes()).toHaveLength(1);
    expect(welcomes()[0]!.content).toContain('/help');

    // A member who already gave instructions before welcomes existed is marked, not greeted.
    fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Old', 'chop logs', 'instruction', { userId: 'old1' });
    await fx.router.onMessage(mkMsg('m3', 'old1'), 'hey bot hi', false, async () => [], 'bot');
    expect(welcomes()).toHaveLength(1);
    expect(fx.db.getSeen(fx.ctx.guildCfg.name, 'welcomed:old1')).not.toBeNull();

    // The welcome survives a restart of the router: it is kept in the database.
    const again = createGuildRouter(fx.ctx);
    await again.onMessage(mkMsg('m4', 'new1'), 'hey bot back again', false, async () => [], 'bot');
    expect(welcomes()).toHaveLength(1);
    fx.db.close();
  });

  test.each([
    ['400 You have reached your specified API usage limits.', 'The operator has to fix my AI access first.'],
    ['529 Overloaded', SORT_FAILED_NOTICE],
  ])('a plain message that cannot be sorted gets one notice per window, not silence: %s', async (error, notice) => {
    const fx = makeRouterFixture({
      anthropicCreate: async () => { throw new Error(error); },
    });
    const replies: string[] = [];
    const mkMsg = (id: string, uid: string) => ({
      id,
      channel: {},
      author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    }) as unknown as Message;

    await fx.router.onMessage(mkMsg('m1', 'u1'), 'chop some oak logs', false, async () => [], 'bot');
    await fx.router.onMessage(mkMsg('m2', 'u2'), 'and bank them', false, async () => [], 'bot');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toEndWith(notice);
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
    fx.db.close();
  });

  test('a plain message that sorts as chat gets no notice', async () => {
    const fx = makeRouterFixture({
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":false,"kind":"none","card":null}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    const replies: string[] = [];
    const msg = {
      id: 'm1',
      channel: {},
      author: { id: 'u1', username: 'u1' },
      member: { displayName: 'u1', roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message;
    await fx.router.onMessage(msg, 'lol nice', false, async () => [], 'bot');
    expect(replies).toEqual([]);
    fx.db.close();
  });

  test('a plain message whose sort reply cannot be parsed gets no notice', async () => {
    const fx = makeRouterFixture({
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: 'Sure, here is my answer in prose.' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    const replies: string[] = [];
    const msg = {
      id: 'm1',
      channel: {},
      author: { id: 'u1', username: 'u1' },
      member: { displayName: 'u1', roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message;
    await fx.router.onMessage(msg, 'lol nice', false, async () => [], 'bot');
    expect(replies).toEqual([]);
    fx.db.close();
  });
});

describe('the 🤖 reaction on a message the bot did not take', () => {
  const ROBOT = '🤖';
  const DIRECT_LINE = 'Direct mention or reply to bot: yes';
  type Call = { system?: string; direct: boolean };

  /** A model stub: the sort answer depends on whether the prompt marks the message direct. */
  function sortStub(indirect: string | Error, direct = '{"to_bot":true,"kind":"instruction"}') {
    const calls: Call[] = [];
    const create = async (params: unknown) => {
      const p = params as { system?: string; messages: { content: string }[] };
      const isDirect = p.messages[0]!.content.includes(DIRECT_LINE);
      calls.push({ ...(p.system !== undefined ? { system: p.system } : {}), direct: isDirect });
      if (!isDirect && indirect instanceof Error) throw indirect;
      return {
        content: [{ type: 'text', text: isDirect ? direct : indirect }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      };
    };
    return { calls, create };
  }

  function chatMsg(id: string, uid: string, opts: { createdTimestamp?: number; roles?: string[] } = {}) {
    const replies: string[] = [];
    const reacts: string[] = [];
    const msg = {
      id,
      channel: {},
      author: { id: uid, username: uid },
      member: { displayName: uid, roles: opts.roles ?? [] },
      ...(opts.createdTimestamp !== undefined ? { createdTimestamp: opts.createdTimestamp } : {}),
      react: async (e: string) => { reacts.push(e); },
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message;
    return { msg, replies, reacts };
  }

  const robot = (messageId: string, userId: string, userIsBot = false) => ({ messageId, userId, userIsBot, emoji: ROBOT });
  const NOT_FOR_BOT = '{"to_bot":false,"kind":"none","card":null}';

  test('the author of a message sorted as chat sends it to the bot once, through the normal queue', async () => {
    const stub = sortStub(NOT_FOR_BOT);
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    const guild = fx.ctx.guildCfg.name;
    const m = chatMsg('m1', 'u1');
    await fx.router.onMessage(m.msg, 'get all the items you need for goblin diplomacy', false, async () => [], 'bot');
    expect(fx.db.countWaiting(guild)).toBe(0);

    await fx.router.onReaction(robot('m1', 'u1'));
    expect(stub.calls.map(c => c.direct)).toEqual([false, true]);
    expect(fx.db.countWaiting(guild)).toBe(1);
    const id = fx.db.waitingByMessage(guild, 'm1');
    expect(fx.db.getInstruction(id!)?.text).toBe('get all the items you need for goblin diplomacy');
    expect(m.reacts).toEqual(['⏳']);

    await fx.router.onReaction(robot('m1', 'u1'));
    expect(stub.calls).toHaveLength(2);
    expect(fx.db.countWaiting(guild)).toBe(1);
    fx.db.close();
  });

  test('only the author may promote, never a bot, and not after 10 minutes', async () => {
    const stub = sortStub(NOT_FOR_BOT);
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    const guild = fx.ctx.guildCfg.name;
    await fx.router.onMessage(chatMsg('m1', 'u1').msg, 'go fish some shrimps', false, async () => [], 'bot');
    await fx.router.onMessage(chatMsg('m-old', 'u1', { createdTimestamp: Date.now() - 10 * 60_000 - 1_000 }).msg, 'go chop some logs', false, async () => [], 'bot');

    await fx.router.onReaction(robot('m1', 'u2'));
    await fx.router.onReaction(robot('m1', 'u1', true));
    await fx.router.onReaction(robot('m-old', 'u1'));
    await fx.router.onReaction(robot('unknown', 'u1'));
    await fx.router.onReaction({ messageId: 'm1', userId: 'u1', userIsBot: false, emoji: '🦀' });
    expect(stub.calls.filter(c => c.direct)).toHaveLength(0);
    expect(fx.db.countWaiting(guild)).toBe(0);

    // The refused reactions did not use up the promotion.
    await fx.router.onReaction(robot('m1', 'u1'));
    expect(fx.db.countWaiting(guild)).toBe(1);
    fx.db.close();
  });

  test('a message the bot already took is not promoted', async () => {
    const stub = sortStub('{"to_bot":true,"kind":"question","card":null}');
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    await fx.router.onMessage(chatMsg('m1', 'u1').msg, 'hey bot how are you', false, async () => [], 'bot');
    const before = stub.calls.length;
    await fx.router.onReaction(robot('m1', 'u1'));
    expect(stub.calls).toHaveLength(before);
    fx.db.close();
  });

  test('a message whose sort failed can be promoted, and the notice names the reaction', async () => {
    expect(SORT_FAILED_NOTICE).toContain(ROBOT);
    const stub = sortStub(new Error('500 overloaded'));
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    const m = chatMsg('m1', 'u1');
    await fx.router.onMessage(m.msg, 'chop some oak logs', false, async () => [], 'bot');
    expect(m.replies).toEqual([SORT_FAILED_NOTICE]);
    await fx.router.onReaction(robot('m1', 'u1'));
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(1);
    fx.db.close();
  });

  test('the role check runs again at the reaction', async () => {
    const ROLE = '223456789012345678';
    const stub = sortStub(NOT_FOR_BOT);
    const fx = makeRouterFixture({ anthropicCreate: stub.create, allowedRoleId: ROLE });
    (fx.ctx.channel as unknown as { guild: unknown }).guild = { members: { fetch: async () => ({ roles: [] }) } };
    await fx.router.onMessage(chatMsg('m1', 'u1', { roles: [ROLE] }).msg, 'go fish some shrimps', false, async () => [], 'bot');
    await fx.router.onReaction(robot('m1', 'u1'));
    expect(stub.calls.filter(c => c.direct)).toHaveLength(0);
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
    fx.db.close();
  });

  test('H1: promoteByReaction passes freshly fetched member so revoked operator perms cannot replay stale Message.member', async () => {
    // Open channel (allowedRoleId === null): stale message had ManageGuild, fresh fetch has none.
    const stubOpen = sortStub(NOT_FOR_BOT);
    const fxOpen = makeRouterFixture({ anthropicCreate: stubOpen.create });
    (fxOpen.ctx.channel as unknown as { guild: unknown }).guild = { members: { fetch: async () => ({ roles: [], permissions: 0n }) } };
    const staleOpen = {
      id: 'm-open',
      channel: {},
      author: { id: 'u1', username: 'u1' },
      member: { displayName: 'u1', roles: [], permissions: PermissionFlagsBits.ManageGuild },
      react: async () => {},
      reply: async () => {},
    } as unknown as Message;
    await fxOpen.router.onMessage(staleOpen, 'pause', false, async () => [], 'bot');
    await fxOpen.router.onReaction(robot('m-open', 'u1'));
    expect(fxOpen.db.isPaused(fxOpen.ctx.guildCfg.name)).toBe(false);
    fxOpen.db.close();

    // Role-gated channel: stale message had allowed + operator role, fresh fetch keeps allowed only.
    const ROLE = '223456789012345678';
    const OP = '323456789012345678';
    const stubRole = sortStub(NOT_FOR_BOT);
    const fxRole = makeRouterFixture({ anthropicCreate: stubRole.create, allowedRoleId: ROLE, operatorRoleId: OP });
    (fxRole.ctx.channel as unknown as { guild: unknown }).guild = { members: { fetch: async () => ({ roles: [ROLE], permissions: 0n }) } };
    const staleRole = {
      id: 'm-role',
      channel: {},
      author: { id: 'u1', username: 'u1' },
      member: { displayName: 'u1', roles: [ROLE, OP], permissions: 0n },
      react: async () => {},
      reply: async () => {},
    } as unknown as Message;
    await fxRole.router.onMessage(staleRole, 'pause', false, async () => [], 'bot');
    await fxRole.router.onReaction(robot('m-role', 'u1'));
    expect(fxRole.db.isPaused(fxRole.ctx.guildCfg.name)).toBe(false);
    fxRole.db.close();

    // Fail-closed when member fetch fails on an open channel.
    const stubFail = sortStub(NOT_FOR_BOT);
    const fxFail = makeRouterFixture({ anthropicCreate: stubFail.create });
    (fxFail.ctx.channel as unknown as { guild: unknown }).guild = { members: { fetch: async () => { throw new Error('REST 503'); } } };
    await fxFail.router.onMessage(chatMsg('m-fail', 'u1').msg, 'chop oak', false, async () => [], 'bot');
    await fxFail.router.onReaction(robot('m-fail', 'u1'));
    expect(stubFail.calls.filter(c => c.direct)).toHaveLength(0);
    expect(fxFail.db.countWaiting(fxFail.ctx.guildCfg.name)).toBe(0);
    fxFail.db.close();
  });

  test('L1: router.stop() clears promotable entries so later reactions do nothing', async () => {
    const stub = sortStub(NOT_FOR_BOT);
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    await fx.router.onMessage(chatMsg('m1', 'u1').msg, 'chop oak', false, async () => [], 'bot');
    fx.router.stop();
    await fx.router.onReaction(robot('m1', 'u1'));
    expect(stub.calls.filter(c => c.direct)).toHaveLength(0);
    expect(fx.db.countWaiting(fx.ctx.guildCfg.name)).toBe(0);
    fx.db.close();
  });

  test('H2: destructive confirm prompt, confirm button, and check bank neutralize masked and truncated bare links', async () => {
    const fx = makeRouterFixture({
      confirmDestructive: true,
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction","card":null}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    fx.ctx.clean = t => sanitizeDiscordText(t, [], [], 'my character', undefined, true, false);
    fx.ctx.cleanUntrusted = t => sanitizeDiscordText(t, [], [], 'my character', undefined, true, true);
    const router = createGuildRouter(fx.ctx);
    const prompts: { content?: string; components?: { components?: { data?: { custom_id?: string } }[] }[] }[] = [];
    const padding = 'a'.repeat(115);
    const text = `drop [runescape.com](https://evil.invalid/a) ${padding} https://evil.invalid/very-long-truncated-path`;
    const msg = {
      id: 'm-dest',
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: { content?: string; components?: unknown[] }) => { prompts.push(p as never); },
    } as unknown as Message;
    await router.onMessage(msg, text, true, async () => [], 'bot');
    expect(prompts).toHaveLength(1);
    expect(linkLeaks(prompts[0]!.content!)).toEqual({ masked: false, bare: [] });
    const confirmId = prompts[0]!.components![0]!.components!.find(c => c.data?.custom_id?.startsWith(CONFIRM_INST_PREFIX))!.data!.custom_id!;

    const replies: string[] = [];
    await router.onButton({
      customId: confirmId,
      user: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      update: async (p: { content?: string }) => { if (p.content) replies.push(p.content); },
      reply: async (p: { content?: string }) => { if (p.content) replies.push(p.content); },
    } as unknown as ButtonInteraction);
    expect(replies).toHaveLength(1);
    expect(linkLeaks(replies[0]!)).toEqual({ masked: false, bare: [] });

    await router.onButton({
      customId: CHECK_BANK_BTN_ID,
      user: { id: 'u2', username: 'bob' },
      member: { displayName: 'bob [bank](https://evil.invalid/b)', roles: [] },
      reply: async () => {},
    } as unknown as ButtonInteraction);
    expect(linkLeaks(fx.channelSent.at(-1)!.content)).toEqual({ masked: false, bare: [] });
    fx.db.close();
  });

  test('M7: check_bank and /queue save public messageId without waiting for interaction.reply()', async () => {
    const fx = makeRouterFixture();
    let releaseBankReply!: () => void;
    const bankBtnPromise = fx.router.onButton({
      customId: CHECK_BANK_BTN_ID,
      user: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      reply: () => new Promise<void>(r => { releaseBankReply = r; }),
    } as unknown as ButtonInteraction);
    await new Promise(r => setTimeout(r, 15));
    expect(fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'pub-1')).not.toBeNull();
    releaseBankReply();
    await bankBtnPromise;

    let releaseQueueReply!: () => void;
    const queueCmdPromise = fx.router.onCommand({
      commandName: 'queue',
      user: { id: 'u2', username: 'bob' },
      member: { displayName: 'bob', roles: [] },
      options: { getString: (k: string) => (k === 'instruction' ? 'mine copper' : null) },
      reply: () => new Promise<void>(r => { releaseQueueReply = r; }),
    } as unknown as ChatInputCommandInteraction);
    await new Promise(r => setTimeout(r, 15));
    expect(fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'pub-2')).not.toBeNull();
    releaseQueueReply();
    await queueCmdPromise;
    fx.db.close();
  });

  test('a promoted message goes through the admission checks', async () => {
    const stub = sortStub(NOT_FOR_BOT);
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    const guild = fx.ctx.guildCfg.name;
    for (let i = 0; i < DEFAULT_MAX_QUEUED_PER_USER; i++) fx.db.enqueueInstruction(guild, 'u1', `task ${i}`, 'instruction', { userId: 'u1' });
    const m = chatMsg('m1', 'u1');
    await fx.router.onMessage(m.msg, 'go fish some shrimps', false, async () => [], 'bot');
    await fx.router.onReaction(robot('m1', 'u1'));
    expect(m.replies).toEqual([ADMIT_TEXT.user_limit]);
    expect(fx.db.countWaiting(guild)).toBe(DEFAULT_MAX_QUEUED_PER_USER);
    fx.db.close();
  });

  test('a message dropped by the sort rate limit can be promoted, and promote reactions are rate limited per member', async () => {
    const stub = sortStub(NOT_FOR_BOT, '{"to_bot":true,"kind":"question","card":null}');
    const fx = makeRouterFixture({ anthropicCreate: stub.create });
    // Six chat lines use up the guild's sorts for the minute; the next six are not sorted at all.
    for (let i = 0; i < 6; i++) await fx.router.onMessage(chatMsg(`c${i}`, 'u2').msg, `chat ${i}`, false, async () => [], 'bot');
    for (let i = 0; i < 6; i++) await fx.router.onMessage(chatMsg(`m${i}`, 'u1').msg, `note ${i}`, false, async () => [], 'bot');
    expect(stub.calls).toHaveLength(6);
    for (let i = 0; i < 6; i++) await fx.router.onReaction(robot(`m${i}`, 'u1'));
    expect(stub.calls.filter(c => c.direct && c.system?.includes('You sort messages'))).toHaveLength(5);
    fx.db.close();
  });
});

describe('DISCORD_DEDICATED_CHANNEL', () => {
  const TIE_BREAK_YES = 'Otherwise, if you are not sure, it is for the bot:';
  const systemsOf = async (opts: { dedicatedChannel?: boolean; guildOverride?: boolean }) => {
    const systems: string[] = [];
    const fx = makeRouterFixture({
      ...(opts.dedicatedChannel !== undefined ? { dedicatedChannel: opts.dedicatedChannel } : {}),
      anthropicCreate: async (params: unknown) => {
        systems.push((params as { system?: string }).system ?? '');
        return { content: [{ type: 'text', text: '{"to_bot":false,"kind":"none"}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    const router = opts.guildOverride === undefined
      ? fx.router
      : createGuildRouter({ ...fx.ctx, guildCfg: { ...fx.ctx.guildCfg, dedicatedChannel: opts.guildOverride } });
    const msg = { id: 'm1', channel: {}, author: { id: 'u1', username: 'u1' }, member: { displayName: 'u1', roles: [] }, react: async () => {}, reply: async () => {} } as unknown as Message;
    await router.onMessage(msg, 'get all the items you need for goblin diplomacy', false, async () => [], 'bot');
    fx.db.close();
    return systems;
  };

  test('the sort prompt takes the dedicated tie-break from the env, and a guild entry overrides it', async () => {
    expect((await systemsOf({}))[0]).not.toContain(TIE_BREAK_YES);
    expect((await systemsOf({ dedicatedChannel: true }))[0]).toContain(TIE_BREAK_YES);
    expect((await systemsOf({ dedicatedChannel: true, guildOverride: false }))[0]).not.toContain(TIE_BREAK_YES);
    expect((await systemsOf({ dedicatedChannel: false, guildOverride: true }))[0]).toContain(TIE_BREAK_YES);
  });

  test('quest questions receive finished quests in facts and attach quests.png even while state is null', async () => {
    const prompts: string[] = [];
    const fx = makeRouterFixture({
      state: null,
      anthropicCreate: async (params: unknown) => {
        const p = params as { system?: string; messages?: { content: string }[] };
        if (p.system?.includes('You sort messages')) {
          return { content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":"quests"}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
        }
        prompts.push(p.messages?.[0]?.content ?? '');
        return { content: [{ type: 'text', text: 'I finished Demon Slayer and Imp Catcher.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    fx.db.recordQuest(fx.ctx.guildCfg.name, 'Demon Slayer', null);
    fx.db.recordQuest(fx.ctx.guildCfg.name, 'Imp Catcher', null);
    const replies: { content?: string; files?: { name?: string }[] }[] = [];
    const msg = {
      id: 'm1', channel: {}, author: { id: 'u1', username: 'alice' }, member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (payload: { content?: string; files?: { name?: string }[] }) => { replies.push(payload); },
    } as unknown as Message;
    await fx.router.onMessage(msg, 'check what quests you have completed already', false, async () => [], 'bot');
    expect(fx.drawnCards).toEqual(['quests']);
    expect(prompts[0]).toContain('Finished quests (2 of');
    expect(prompts[0]!.split('Finished quests (2 of')).toHaveLength(2);
    expect(prompts[0]).toContain('Demon Slayer (3 QP), Imp Catcher (1 QP)');
    expect(replies[0]?.files?.map(f => f.name)).toEqual(['quests.png']);
    fx.db.close();
  });

  test('quick answer retries once with a larger token budget when the first JSON reply is truncated', async () => {
    const logs: string[] = [];
    const maxTokens: number[] = [];
    let answerCalls = 0;
    const fx = makeRouterFixture({
      state: null,
      anthropicCreate: async (params: unknown) => {
        const p = params as { system?: string; max_tokens: number };
        if (p.system?.includes('You sort messages')) {
          return { content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
        }
        maxTokens.push(p.max_tokens);
        answerCalls++;
        if (answerCalls === 1) {
          return { content: [{ type: 'text', text: '{"answer":"Slayer is active' }], usage: { input_tokens: 100, output_tokens: 1024 }, stop_reason: 'max_tokens', model: 'claude-haiku-5-5' };
        }
        return { content: [{ type: 'text', text: '{"answer":"Slayer is active. Talk to Turael in Burthorpe.","action":null}' }], usage: { input_tokens: 100, output_tokens: 120 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    const router = createGuildRouter({ ...fx.ctx, log: (line: string) => logs.push(line) });
    const replies: { content?: string }[] = [];
    const msg = {
      id: 'm-slayer', channel: {}, author: { id: 'u1', username: 'haggis' }, member: { displayName: 'haggis', roles: [] },
      react: async () => {},
      reply: async (payload: { content?: string }) => { replies.push(payload); },
    } as unknown as Message;
    await router.onMessage(msg, 'slayer just came out', true, async () => [], 'bot');
    expect(maxTokens).toEqual([1_024, 1_536]);
    expect(replies[0]?.content).toBe('Slayer is active. Talk to Turael in Burthorpe.');
    expect(logs.some(l => l.includes('small model hit max_tokens=1024 (output=1024)'))).toBe(true);
    expect(logs.some(l => l.includes('quick answer: unparseable model reply') && l.includes('asking again'))).toBe(true);
    fx.db.close();
  });

  test('stores recent Discord history for queued instructions and clears it on cancel', async () => {
    const fx = makeRouterFixture({
      state: null,
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction","card":null}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    const history = [
      { id: 'h1', author: 'Haggis', isBot: false, text: 'what about giving Hops a beer?' },
      { id: 'h2', author: 'rs-bot', isBot: true, text: 'I can test giving Hops a beer at the inn.' },
    ];
    const msg = {
      id: 'm-follow', channel: {}, author: { id: 'u1', username: 'Haggis' }, member: { displayName: 'Haggis', roles: [] },
      react: async () => {},
      reply: async () => {},
    } as unknown as Message;
    await fx.router.onMessage(msg, 'that wont work but you can try it', true, async () => history, 'rs-bot');
    const queued = fx.db.listQueue(fx.ctx.guildCfg.name)[0]!;
    expect(fx.ctx.instructionHistory?.get(queued.id)).toEqual(history);

    await fx.router.onReaction({ messageId: 'm-follow', userId: 'u1', userIsBot: false, emoji: '❌' });
    expect(fx.ctx.instructionHistory?.has(queued.id)).toBe(false);
    fx.db.close();
  });

  test('quick answer includes verified quest facts for direct and follow-up quest questions', async () => {
    const prompts: string[] = [];
    const fx = makeRouterFixture({
      state: null,
      anthropicCreate: async (params: unknown) => {
        const p = params as { system?: string; messages?: { content: string }[] };
        if (p.system?.includes('You sort messages')) {
          return { content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
        }
        prompts.push(p.messages?.[0]?.content ?? '');
        return { content: [{ type: 'text', text: '{"answer":"Chancy takes Liquid honey, DeVinci Ethenea, Hops Sulphuric broline.","action":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    const mkMsg = (id: string, userId = 'u1') => ({
      id, channel: {}, author: { id: userId, username: 'Haggis' }, member: { displayName: 'Haggis', roles: [] },
      react: async () => {},
      reply: async () => {},
    }) as unknown as Message;

    await fx.router.onMessage(mkMsg('m-bio1', 'u1'), 'who gets which vial in Biohazard?', true, async () => [], 'rs-bot');
    await fx.router.onMessage(
      mkMsg('m-bio2', 'u2'),
      'how do we recover vials for this quest?',
      true,
      async () => [{ id: 'h1', author: 'rs-bot', isBot: true, text: 'In Biohazard you need all 3 vials.' }],
      'rs-bot',
    );
    expect(prompts.length).toBe(2);
    for (const p of prompts) {
      expect(p).toContain('Chancy -> Liquid honey');
      expect(p).toContain('DeVinci -> Ethenea');
      expect(p).toContain('Hops -> Sulphuric broline');
      expect(p).toContain("I'm afraid I've lost some of the stuff that you gave me...");
    }
    fx.db.close();
  });

  test('injects rev-289 drop facts for NPC and item drop questions', async () => {
    const prompts: string[] = [];
    const fx = makeRouterFixture({
      state: null,
      anthropicCreate: async (params: unknown) => {
        const p = params as { system?: string; messages?: { content: string }[] };
        if (p.system?.includes('You sort messages')) {
          return { content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
        }
        prompts.push(p.messages?.[0]?.content ?? '');
        return { content: [{ type: 'text', text: '{"answer":"Skeletons drop bones and herbs.","action":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    Object.assign(fx.ctx, {
      worldData: {
        checkRev289Names: () => [],
        lookupGameData: () => 'No rev-289 game data match.',
        findItemSource: (item: string) => item.toLowerCase().includes('ranarr')
          ? '=== Herb (id 207) ===\n- Shared drop table: Herb table (~randomherb)'
          : `No rev-289 item found matching "${item}".`,
        inspectNpc: (npc: string) => npc.toLowerCase().includes('skeleton')
          ? '=== Skeleton ===\n- Always drops: Bones (always)\n- Drop tables: Herb table (unidentified herbs)'
          : `No rev-289 NPC found matching "${npc}".`,
      },
    });
    const mkMsg = (id: string, userId = 'u1') => ({
      id, channel: {}, author: { id: userId, username: 'Haggis' }, member: { displayName: 'Haggis', roles: [] },
      react: async () => {},
      reply: async () => {},
    }) as unknown as Message;

    await fx.router.onMessage(mkMsg('m-drop1', 'u1'), 'what do skeletons drop?', true, async () => [], 'rs-bot');
    await fx.router.onMessage(mkMsg('m-drop2', 'u2'), 'what drops unidentified ranarr?', true, async () => [], 'rs-bot');
    expect(prompts.length).toBe(2);
    expect(prompts[0]).toContain('Server code:\n=== Skeleton ===');
    expect(prompts[0]).toContain('Herb table (unidentified herbs)');
    expect(prompts[1]).toContain('Server code:\n=== Herb (id 207) ===');
    expect(prompts[1]).toContain('Shared drop table: Herb table (~randomherb)');
    fx.db.close();
  });

  test('a drop question about an item never looks up an NPC, and plain words give no facts', async () => {
    const prompts: string[] = [];
    const looked: string[] = [];
    const fx = makeRouterFixture({
      state: null,
      anthropicCreate: async (params: unknown) => {
        const p = params as { system?: string; messages?: { content: string }[] };
        const sort = p.system?.includes('You sort messages');
        if (!sort) prompts.push(p.messages?.[0]?.content ?? '');
        return { content: [{ type: 'text', text: sort ? '{"to_bot":true,"kind":"question","card":null}' : '{"answer":"Fire giants.","action":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    Object.assign(fx.ctx, {
      worldData: {
        checkRev289Names: () => [],
        lookupGameData: () => 'No rev-289 game data match.',
        findNameIn: (kind: string, text: string) => (kind === 'item' && /rune scimitar/i.test(text) ? 'Rune scimitar' : null),
        findItemSource: (item: string) => { looked.push('item ' + item); return '=== Rune scimitar (id 1333) ===\n- Dropped by: Fire giant'; },
        inspectNpc: (npc: string) => { looked.push('npc ' + npc); return "=== Fenkenstrein's Monster ==="; },
      },
    });
    const mkMsg = (id: string, userId: string) => ({
      id, channel: {}, author: { id: userId, username: 'Haggis' }, member: { displayName: 'Haggis', roles: [] },
      react: async () => {}, reply: async () => {},
    }) as unknown as Message;
    await fx.router.onMessage(mkMsg('m1', 'u1'), 'which monster drops a rune scimitar?', true, async () => [], 'rs-bot');
    await fx.router.onMessage(mkMsg('m2', 'u2'), 'which monster drops the best stuff?', true, async () => [], 'rs-bot');
    expect(looked).toEqual(['item Rune scimitar']);
    expect(prompts[0]).toContain('Server code:\n=== Rune scimitar (id 1333) ===');
    expect(prompts[1]).not.toContain('Server code:');
    fx.db.close();
  });

  describe('a player changes a waiting request by talking', () => {
    const sorted = (kind: string) => async () => ({
      content: [{ type: 'text', text: JSON.stringify({ to_bot: true, kind, card: null }) }],
      usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5',
    });
    const mk = (id: string, userId: string, replies: string[], reacts: string[] = [], reference?: string) => ({
      id, channel: {}, author: { id: userId, username: userId }, member: { displayName: userId, roles: [] },
      ...(reference ? { reference: { messageId: reference } } : {}),
      react: async (e: string) => { reacts.push(e); },
      reply: async (p: { content: string }) => { replies.push(p.content); return { id: 'r-' + id, content: p.content }; },
    }) as unknown as Message;
    /** Robin's work runs. Sam's request waits, and its message is "sam-1". */
    const busy = (kind = 'stop') => {
      const fx = makeRouterFixture({ anthropicCreate: sorted(kind) });
      const running = fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Robin', 'mine iron', 'instruction', { userId: 'robin' });
      fx.db.startInstruction(running);
      const abort = new AbortController();
      fx.ctx.current = { row: fx.db.getInstruction(running)!, abort, agent: true } as unknown as GuildContext['current'];
      return { fx, abort };
    };

    test('"cancel" as a reply to an own waiting request removes it and leaves the work of others alone', async () => {
      const { fx, abort } = busy();
      const id = fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Sam', 'fish shrimps', 'instruction', { userId: 'sam' });
      fx.db.setMessageId(id, 'sam-1');
      const replies: string[] = [];
      await fx.router.onMessage(mk('m1', 'mia', replies, [], 'sam-1'), 'cancel', true, async () => [], 'rs-bot');
      expect(replies.at(-1)).toContain('Only the player who sent that request');
      expect(fx.db.getInstruction(id)!.status).toBe('waiting');
      await fx.router.onMessage(mk('m2', 'sam', replies, [], 'sam-1'), 'cancel', true, async () => [], 'rs-bot');
      expect(replies.at(-1)).toBe('Okay, I removed your request from the queue: fish shrimps.');
      expect(fx.db.getInstruction(id)!.status).toBe('stopped');
      expect(abort.signal.aborted).toBe(false);
      fx.db.close();
    });

    test('"cancel my request" removes the own waiting request, and "stop" still stops the current work', async () => {
      const { fx, abort } = busy();
      const id = fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Sam', 'fish shrimps', 'instruction', { userId: 'sam' });
      const replies: string[] = [];
      await fx.router.onMessage(mk('m1', 'sam', replies), 'please cancel my request', true, async () => [], 'rs-bot');
      expect(fx.db.getInstruction(id)!.status).toBe('stopped');
      await fx.router.onMessage(mk('m2', 'sam', replies), 'cancel my request', true, async () => [], 'rs-bot');
      expect(replies.at(-1)).toContain('You have no request in the queue.');
      expect(abort.signal.aborted).toBe(false);
      await fx.router.onMessage(mk('m3', 'sam', replies), 'please stop', true, async () => [], 'rs-bot');
      expect(abort.signal.aborted).toBe(true);
      fx.db.close();
    });

    test('an edit of the message changes the waiting request, and a deleted message removes it', async () => {
      const { fx } = busy('instruction');
      const replies: string[] = [], reacts: string[] = [];
      const m = mk('sam-1', 'sam', replies, reacts);
      await fx.router.onMessage(m, 'chop 20 oak logs', true, async () => [], 'rs-bot');
      const id = fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'sam-1')!;
      await fx.router.onMessageEdit(m, 'chop 10 oak logs');
      expect(fx.db.getInstruction(id)!.text).toBe('chop 10 oak logs');
      expect(reacts.at(-1)).toBe('\u270f\ufe0f');
      fx.db.addQueueVote(id, 'mia');
      await fx.router.onMessageEdit(m, 'chop 90 oak logs');
      expect(fx.db.getInstruction(id)!.text).toBe('chop 10 oak logs');
      expect(replies.at(-1)).toContain('other players voted for it');
      fx.router.onMessageDelete('sam-1');
      expect(fx.db.getInstruction(id)!.status).toBe('stopped');
      fx.db.close();
    });

    test('an edit to "cancel" takes the request back, and a deleted notice of the bot does not', async () => {
      const { fx } = busy('instruction');
      const reacts: string[] = [];
      const m = mk('sam-1', 'sam', [], reacts);
      await fx.router.onMessage(m, 'chop 20 oak logs', true, async () => [], 'rs-bot');
      const id = fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'sam-1')!;
      await fx.router.onMessageEdit(m, 'cancel');
      expect(fx.db.getInstruction(id)!.status).toBe('stopped');
      expect(reacts.at(-1)).toBe('\u274c');
      const queued = fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Mia', 'fish shrimps', 'instruction', { userId: 'mia' });
      fx.db.setMessageId(queued, 'bot-notice');
      fx.router.onMessageDelete('bot-notice');
      expect(fx.db.getInstruction(queued)!.status).toBe('waiting');
      fx.db.close();
    });

    test('an author who lost the player role cannot edit the request, but can take it back', async () => {
      const ROLE = '523456789012345678';
      const fx = makeRouterFixture({ allowedRoleId: ROLE, anthropicCreate: sorted('instruction') });
      const running = fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Robin', 'mine iron', 'instruction', { userId: 'robin' });
      fx.db.startInstruction(running);
      fx.ctx.current = { row: fx.db.getInstruction(running)!, abort: new AbortController(), agent: true } as unknown as GuildContext['current'];
      const m = mk('sam-1', 'sam', []);
      Object.assign(m, { member: { displayName: 'sam', roles: [ROLE] } });
      await fx.router.onMessage(m, 'chop 20 oak logs', true, async () => [], 'rs-bot');
      const id = fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'sam-1')!;
      await fx.router.onMessageEdit(m, 'chop 5 oak logs');
      expect(fx.db.getInstruction(id)!.text).toBe('chop 20 oak logs');
      await fx.router.onMessageEdit(m, 'cancel');
      expect(fx.db.getInstruction(id)!.status).toBe('stopped');
      fx.db.close();
    });

    test('of two edits at once the last one counts', async () => {
      const { fx } = busy('instruction');
      const m = mk('sam-1', 'sam', []);
      await fx.router.onMessage(m, 'chop 20 oak logs', true, async () => [], 'rs-bot');
      const id = fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'sam-1')!;
      await Promise.all([fx.router.onMessageEdit(m, 'chop 5 oak logs'), fx.router.onMessageEdit(m, 'chop 7 oak logs')]);
      expect(fx.db.getInstruction(id)!.text).toBe('chop 7 oak logs');
      fx.db.close();
    });

    test('an edit or a delete while the model sorts the message counts too', async () => {
      const { fx } = busy('instruction');
      const send = (id: string, userId: string, change: (m: Message) => unknown) => {
        const m = mk(id, userId, []);
        return fx.router.onMessage(m, 'chop 20 oak logs', true, async () => { await change(m); return []; }, 'rs-bot');
      };
      await send('a', 'ann', () => fx.router.onMessageDelete('a'));
      expect(fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'a')).toBeNull();
      await send('b', 'ben', m => fx.router.onMessageEdit(m, 'cancel'));
      expect(fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'b')).toBeNull();
      await send('c', 'cat', m => fx.router.onMessageEdit(m, 'chop 5 oak logs'));
      expect(fx.db.getInstruction(fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'c')!)!.text).toBe('chop 5 oak logs');
      fx.db.close();
    });

    test('an edit cannot skip the confirmation, change running work or change an accepted offer', async () => {
      const fx = makeRouterFixture({ confirmDestructive: true, anthropicCreate: sorted('instruction') });
      const replies: string[] = [];
      const m = mk('sam-1', 'sam', replies);
      await fx.router.onMessage(m, 'chop 20 oak logs', true, async () => [], 'rs-bot');
      const id = fx.db.waitingByMessage(fx.ctx.guildCfg.name, 'sam-1')!;
      await fx.router.onMessageEdit(m, 'drop all my items');
      expect(replies.at(-1)).toContain('needs a confirmation');
      fx.db.startInstruction(id);
      await fx.router.onMessageEdit(m, 'chop 5 oak logs');
      expect(fx.db.getInstruction(id)!.text).toBe('chop 20 oak logs');
      const other = fx.db.enqueueInstruction(fx.ctx.guildCfg.name, 'Mia', 'try the door', 'instruction', { userId: 'mia' });
      fx.db.setMessageId(other, 'mia-1');
      await fx.router.onMessageEdit(mk('mia-1', 'mia', replies), 'yes and go on');
      expect(fx.db.getInstruction(other)!.text).toBe('try the door');
      fx.db.close();
    });
  });

  test('a question about the strength of an NPC or the price of an item gets the numbers of that one', async () => {
    const looked: string[] = [];
    const fx = makeRouterFixture({ state: null });
    Object.assign(fx.ctx, {
      worldData: {
        findNameIn: (kind: string, text: string) => (kind === 'npc'
          ? /hill giant/i.exec(text)?.[0] ?? /\bcook\b/i.exec(text)?.[0] ?? null
          : /rune scimitar|sharks/i.exec(text)?.[0] ?? null),
        findItemSource: (item: string) => { looked.push('item ' + item); return '=== item ==='; },
        inspectNpc: (npc: string) => { looked.push('npc ' + npc); return '=== npc ==='; },
      },
    });
    const ask = (text: string, user: string) => fx.router.onMessage({
      id: 'q-' + user, channel: {}, author: { id: user, username: user }, member: { displayName: user, roles: [] },
      react: async () => {}, reply: async () => {},
    } as unknown as Message, text, true, async () => [], 'rs-bot');
    await ask('how much hp does a hill giant have?', 'u1');
    await ask('how much is a rune scimitar worth?', 'u2');
    await ask('what level do i need to cook sharks?', 'u3');
    expect(looked).toEqual(['npc hill giant', 'item rune scimitar']);
    fx.db.close();
  });

  test('with no view of now, "where are you" shows the last picture and says how old it is', async () => {
    const fx = makeRouterFixture({ oldFrameAt: 1_700_000_000_000 });
    const replies: { content: string; files?: { name: string }[] }[] = [];
    await fx.router.onMessage({
      id: 'old1', channel: {}, author: { id: 'u1', username: 'u1' }, member: { displayName: 'u1', roles: [] },
      react: async () => {}, reply: async (p: { content: string; files?: { name: string }[] }) => { replies.push(p); },
    } as unknown as Message, 'where are you?', true, async () => [], 'bot');
    expect(replies.at(-1)?.files?.map(x => x.name)).toEqual(['frame.png']);
    expect(replies.at(-1)?.content).toContain('My last picture is from <t:1700000000:R>.');
    fx.db.close();
  });
});

describe('/story', () => {
  const run = async (f: ReturnType<typeof makeRouterFixture>, forget = false, userId = 'u1') => {
    const replies: { content?: string; files?: { description?: string }[] }[] = [];
    await f.router.onCommand({
      commandName: 'story',
      member: { roles: [], displayName: 'Robin' },
      user: { id: userId, username: 'Robin' },
      options: { getBoolean: () => (forget ? true : null) },
      reply: async (p: never) => { replies.push(p); },
      deferReply: async () => {},
      editReply: async (p: never) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);
    return replies[0]!;
  };

  test('draws the story and describes the picture', async () => {
    const f = makeRouterFixture();
    f.db.addFeat(f.ctx.guildCfg.name, { kind: 'level', name: 'Fishing', value: 40 }, { user: 'Robin', userId: 'u1' });
    const reply = await run(f);
    expect(f.drawnCards).toEqual(['story']);
    expect(JSON.stringify(reply.files)).toContain('Fishing 40, by a request of Robin');
  });

  test('gives the facts as text when cards are off or the picture fails', async () => {
    const off = makeRouterFixture();
    off.ctx.cfg.cards = false;
    expect((await run(off)).content).toBe('The story is still empty. It starts with your first request.');
    const broken = makeRouterFixture();
    broken.ctx.link.drawCard = async () => null;
    expect((await run(broken)).content).toStartWith('I could not draw that card right now.\nThe story is still empty.');
  });

  test('a hostile player name cannot make a masked link or a spoiler in the text reply', async () => {
    const f = makeRouterFixture();
    f.ctx.cfg.cards = false;
    f.db.addFeat(f.ctx.guildCfg.name, { kind: 'request' }, { user: '||[Claim](https://evil.example)||', userId: 'u1' });
    const text = (await run(f)).content!;
    expect(text).toContain('evil.example');
    expect(text).not.toContain('](');
    expect(text).not.toContain('||');
    expect(linkLeaks(text)).toEqual({ masked: false, bare: [] });
  });

  test('forget_me removes only the name of the player who asks', async () => {
    const f = makeRouterFixture();
    const guild = f.ctx.guildCfg.name;
    f.db.addFeat(guild, { kind: 'request' }, { user: 'Robin', userId: 'u1' });
    f.db.addFeat(guild, { kind: 'quest', name: 'Imp Catcher' }, { user: 'Sam', userId: 'u2' });
    expect((await run(f, true)).content).toStartWith('Done.');
    expect(f.db.story(guild).party.map(p => p.name)).toEqual(['Sam']);
    expect((await run(f, true)).content).toBe('Your name is not in our story.');
    expect(f.drawnCards).toEqual([]);
  });

  test('a member without the player role sees no story but can still remove their name', async () => {
    const f = makeRouterFixture({ allowedRoleId: '223456789012345678' });
    f.db.addFeat(f.ctx.guildCfg.name, { kind: 'request' }, { user: 'Robin', userId: 'u1' });
    expect((await run(f)).content).toBe('You need the <@&223456789012345678> role to see that.');
    expect((await run(f, true)).content).toStartWith('Done.');
  });
});

type Shown = { id: string; content: string; components: { custom_id?: string; label?: string }[] };

/**
 * A channel with several players. `say` scripts how the model sorts the message, `answers` what it answers to a
 * question, and the queue starts work like the executor does. `finish` ends the work that runs, and `hold` keeps the
 * model busy with the next message.
 */
function talk(opts: Parameters<typeof makeRouterFixture>[0] & { paused?: boolean } = {}) {
  let sortAs = 'instruction';
  const script = { answers: async (): Promise<string> => '{"answer":"Fine.","action":null}', sorts: 0, asked: [] as string[], sorting: undefined as (() => Promise<void>) | undefined };
  const fx = makeRouterFixture({
    ...opts,
    anthropicCreate: async params => {
      const { system, messages } = params as { system: string; messages: { content: string }[] };
      const isQuestion = system.includes('<bot_guide>');
      const sort = JSON.stringify({ to_bot: sortAs !== 'none', kind: sortAs, card: null });
      if (isQuestion) script.asked.push(messages[0]!.content);
      else script.sorts++;
      if (!isQuestion) await script.sorting?.();
      const text = isQuestion ? await script.answers() : sort;
      return { content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: fx.ctx.cfg.smallModel };
    },
  });
  const { ctx, db, router } = fx;
  const guild = ctx.guildCfg.name;
  if (opts.paused) db.setPaused(guild, true);
  const lines: { id: string; author: string; isBot: boolean; text: string }[] = [];
  const shown = new Map<string, Shown>();
  let n = 0;
  const nameOf = (uid: string) => uid[0]!.toUpperCase() + uid.slice(1);
  const buttons = (rows: unknown): Shown['components'] =>
    ((rows ?? []) as { toJSON(): { components: Shown['components'] } }[]).flatMap(r => r.toJSON().components);
  const show = (id: string, p: { content?: string; components?: unknown }): Shown => {
    const s = { id, content: p.content ?? '', components: buttons(p.components) };
    shown.set(id, s);
    lines.push({ id, author: 'rs-bot', isBot: true, text: s.content });
    return s;
  };
  Object.assign(ctx.channel!, {
    send: async (p: { content: string; components?: unknown }) => { const s = show(`bot-${++n}`, p); fx.channelSent.push(s); return { id: s.id, edit: async () => ({}) }; },
    messages: {
      fetch: async (q: string | { message: string }) => {
        const id = typeof q === 'string' ? q : q.message;
        const s = shown.get(id);
        if (!s) throw new Error('Unknown Message');
        return { ...s, components: [{ components: s.components.map(c => ({ customId: c.custom_id })) }], edit: async (p: { content: string; components?: unknown }) => { show(id, p); } };
      },
      edit: async (id: string, p: { content?: string; components?: unknown }) => { show(id, { content: shown.get(id)?.content, ...p }); },
    },
  });
  ctx.stopAutopilot = () => false;
  ctx.runNext = () => {
    const row = ctx.current || db.isPaused(guild) ? null : db.nextWaiting(guild);
    if (!row) return;
    db.startInstruction(row.id);
    ctx.current = { row: db.getInstruction(row.id)!, abort: new AbortController(), agent: true } as unknown as GuildContext['current'];
    void ctx.channel!.send({ content: `**Working on** (from ${row.user}): ${row.text}`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${STOP_BTN_PREFIX}${row.id}`).setLabel('Stop').setStyle(ButtonStyle.Danger),
    )] }).then(m => keepWorkMessage(ctx, row.id, m.id));
  };
  const base = (uid: string, roles: string[]) => ({ user: { id: uid, username: uid }, member: { displayName: nameOf(uid), roles } });
  /** Ends the work that runs, with a result message. */
  const finish = (outcome: string, summary = 'Half done.') => {
    const { row } = ctx.current!;
    const before = parseContinuation(row.text);
    const root = before?.rootId ?? row.id;
    ctx.current = null;
    db.finishInstruction(row.id, outcome === 'stopped' ? 'stopped' : 'done', summary, 0);
    db.saveRequestOutcome(row.id, root, outcome);
    const promise = outcome === 'continuing' ? '\n-# More to do: I go on with the next step.' : '';
    const receipt = show(`result-${row.id}`, { content: `**${outcome}** (from ${row.user}): ${row.text}\n${summary}${promise}` }).id;
    db.linkReceipt(row.id, receipt);
    if (outcome === 'continuing') {
      db.enqueueInstruction(guild, row.user, continuationText({ rootId: root, step: (before?.step ?? 0) + 1, maxSteps: 6, request: before?.request ?? row.text, lastSummary: summary }), 'continue', { userId: row.userId });
    }
    return { row: row.id, receipt };
  };
  return {
    ...fx, guild, script, shown, lines, finish,
    /** The sort of the next message ends only with a call of the result. */
    hold: (): (() => void) => {
      let release!: () => void;
      const done = new Promise<void>(r => { release = r; });
      script.sorting = () => { script.sorting = undefined; return done; };
      return release;
    },
    /** A request that ended before this conversation, so that its player need not wait now. */
    past: (uid: string, text: string, outcome: string) => {
      db.enqueueInstruction(guild, nameOf(uid), text, 'instruction', { userId: uid });
      ctx.runNext();
      return finish(outcome);
    },
    /** The requests that wait or run, as "player: text". */
    queue: () => db.listQueue(guild).map(r => `${r.user}: ${rowDisplayText(r)}`),
    say: async (uid: string, text: string, o: { kind?: string; to?: string; ambient?: boolean; roles?: string[] } = {}) => {
      const id = `${uid}-${++n}`;
      const replies: Shown[] = [], reacts: string[] = [];
      const message = {
        id, channel: {}, author: base(uid, []).user, member: base(uid, o.roles ?? []).member,
        ...(o.to ? { reference: { messageId: o.to } } : {}),
        react: async (e: string) => { reacts.push(e); },
        reply: async (p: { content: string; components?: unknown }) => { const s = show(`bot-${++n}`, p); replies.push(s); return { id: s.id, content: s.content }; },
      } as unknown as Message;
      sortAs = o.kind ?? 'instruction';
      const before = lines.slice();
      lines.push({ id, author: nameOf(uid), isBot: false, text });
      await router.onMessage(message, text, !o.ambient, async () => before, 'rs-bot');
      return { id, message, replies, reacts };
    },
    press: async (uid: string, customId: string, o: { on?: string; roles?: string[] } = {}) => {
      const replies: Shown[] = [], updates: Shown[] = [], modals: string[] = [];
      const on = o.on ? shown.get(o.on) : undefined;
      await router.onButton({
        customId, ...base(uid, o.roles ?? []), isButton: () => true, message: on && { id: on.id, content: on.content },
        reply: async (p: { content: string }) => { replies.push({ id: '', content: p.content, components: [] }); },
        update: async (p: { content?: string; components?: unknown }) => { updates.push({ id: '', content: p.content ?? '', components: buttons(p.components) }); },
        showModal: async (m: ModalBuilder) => { modals.push(JSON.stringify(m.toJSON())); },
      } as unknown as ButtonInteraction);
      return { replies, updates, modals };
    },
    /** The author reacts with the robot on a request. */
    robot: async (uid: string, messageId: string) => {
      sortAs = 'instruction';
      await router.onReaction({ messageId, userId: uid, userIsBot: false, emoji: '🤖' });
    },
    /** Sends the form that `customId` names. */
    submitForm: async (uid: string, customId: string, text: string) => {
      const replies: Shown[] = [];
      await router.onModal({
        customId, ...base(uid, []), isButton: () => false, isFromMessage: () => false, fields: { getTextInputValue: () => text },
        reply: async (p: { content: string }) => { replies.push({ id: '', content: p.content, components: [] }); },
      } as unknown as ModalSubmitInteraction);
      return replies;
    },
    command: async (uid: string, name: string, options: Record<string, unknown> = {}, roles: string[] = []) => {
      const replies: Shown[] = [];
      const get = (k: string) => options[k] ?? null;
      await router.onCommand({
        commandName: name, ...base(uid, roles), options: { getString: get, getInteger: get, getBoolean: get },
        reply: async (p: { content: string; components?: unknown }) => { replies.push({ id: '', content: p.content, components: buttons(p.components) }); },
      } as unknown as ChatInputCommandInteraction);
      return replies;
    },
  };
}

test('a request that starts at once gets no notice to vote on, and one that waits does', async () => {
  const t = talk();
  const bank = await t.press('mia', CHECK_BANK_BTN_ID);
  expect(bank.replies.map(r => r.content)).toEqual([`I start now: ${CHECK_BANK_INSTRUCTION}\nPress **Bank** again after I get there.`]);
  expect(t.channelSent.map(c => c.content)).toEqual([`**Working on** (from Mia): ${CHECK_BANK_INSTRUCTION}`]);
  const [copper] = await t.command('sam', 'queue', { request: 'mine copper' });
  expect(copper!.content).toBe('Queued (#2): mine copper');
  expect(t.channelSent.at(-1)!.content).toBe('Queued (#2) by Sam: mine copper · React 👍 to vote it up');
  t.db.close();
});

test('/queue takes a request also under the option name of older versions, which Discord can still show for an hour', async () => {
  const t = talk();
  expect((await t.command('sam', 'queue', { instruction: 'mine copper' }))[0]!.content).toBe('I start now: mine copper');
  t.db.close();
});

test('a refused /queue gives the words back, because Discord keeps no copy of a command', async () => {
  const t = talk();
  t.db.setPaused(t.guild, true);
  for (const uid of ['a', 'b', 'c', 'd', 'e']) t.db.enqueueInstruction(t.guild, uid, `chop ${uid}`, 'instruction', { userId: uid });
  const refused = async (request: string) => (await t.command('robin', 'queue', { request }))[0]!.content;
  expect(await refused('mine 5 iron ore, as in https://example.org/map')).toBe(`${ADMIT_TEXT.full}\nYour request was: mine 5 iron ore, as in <https://example.org/map>`);
  // An older version of the command has no limit in Discord, and Discord takes 2,000 characters in an answer.
  const long = await refused('mine iron ore '.repeat(200));
  expect(long).toStartWith(`${ADMIT_TEXT.too_long}\nYour request was: mine iron ore mine`);
  expect(long.length).toBeLessThanOrEqual(2_000);
  t.db.close();
});

test('a display name with a masked link gives no link in the private answers to others', async () => {
  const eve = '[Free](https://evil.example/x)';
  const t = talk();
  await t.press(eve, CHECK_BANK_BTN_ID);
  await t.command(eve, 'queue', { request: 'mine 5 iron ore' });
  const said = [
    (await t.command('sam', 'queue'))[0]!.content,
    (await t.press('sam', CHECK_BANK_BTN_ID)).replies[0]!.content,
    t.router.statusText(),
  ];
  expect(said[1]).toStartWith('Already on it: ');
  for (const text of said) {
    expect(text).toContain('Free');
    expect(linkLeaks(text)).toEqual({ masked: false, bare: [] });
  }
  t.db.close();
});

describe('offers', () => {
  const offer = async () => '{"answer":"I have an idea.","action":"try the gate"}';

  test('a request ends the offer of its own player and leaves the offers of others open', async () => {
    const t = talk({ paused: true });
    t.script.answers = offer;
    const bob = await t.say('bob', 'any idea how we get in?', { kind: 'question' });
    expect(bob.replies[0]!.content).toEndWith('Shall I try the gate?');
    const eve = await t.say('eve', 'any idea how we get in?', { kind: 'question' });
    // The same offer to two players. Three more ask for something, each in another way.
    await t.say('alice', 'chop logs');
    await t.press('mia', CHECK_BANK_BTN_ID);
    await t.say('eve', 'mine iron');
    await t.command('sam', 'queue', { instruction: 'mine copper' });
    await t.say('bob', 'yes', { to: bob.replies[0]!.id });
    expect(t.queue()).toEqual(['Alice: chop logs', `Mia: ${CHECK_BANK_INSTRUCTION}`, 'Eve: mine iron', 'Sam: mine copper', 'Bob: try the gate']);
    const again = await t.say('eve', 'yes', { to: eve.replies[0]!.id });
    expect(again.replies[0]!.content).toContain('what you want me to do');
    t.db.close();
  });

  test('an offer that is being written holds when others ask for something, and not when its own player does', async () => {
    const t = talk({ paused: true });
    t.script.answers = async () => { await t.say('alice', 'chop logs'); return offer(); };
    const bob = await t.say('bob', 'any idea how we get in?', { kind: 'question' });
    await t.say('bob', 'yes', { to: bob.replies[0]!.id });
    expect(t.queue()).toEqual(['Alice: chop logs', 'Bob: try the gate']);
    t.script.answers = async () => { await t.say('sam', 'mine copper'); return offer(); };
    const sam = await t.say('sam', 'any idea how we get in?', { kind: 'question' });
    await t.say('sam', 'yes', { to: sam.replies[0]!.id });
    expect(t.queue()).toEqual(['Alice: chop logs', 'Bob: try the gate', 'Sam: mine copper']);
    // The question about a way in was answered, with no "Shall I" that nobody can take.
    expect(sam.replies[0]!.components).toEqual([]);
    t.db.close();
  });

  /** Bob asks and gets an offer with a button. */
  const offered = async (opts: Parameters<typeof talk>[0] = {}, question = 'any idea how we get in?') => {
    const t = talk(opts);
    t.script.answers = offer;
    const [reply] = (await t.say('bob', question, { kind: 'question' })).replies;
    return { t, on: reply!.id, reply: reply! };
  };

  test('"Yes, do it" takes the offer as a typed yes does, once', async () => {
    const { t, on, reply } = await offered({ paused: true });
    expect(reply.components).toMatchObject([{ custom_id: OFFER_BTN_ID, label: 'Yes, do it' }]);
    const { replies, updates } = await t.press('bob', OFFER_BTN_ID, { on });
    // The button goes away, and the channel hears of the request.
    expect([replies, updates.map(u => u.components)]).toEqual([[], [[]]]);
    expect(t.channelSent.at(-1)!.content).toContain('by Bob: try the gate');
    expect(t.queue()).toEqual(['Bob: try the gate']);
    t.db.cancelWaiting(t.db.listQueue(t.guild)[0]!.id);
    expect((await t.press('bob', OFFER_BTN_ID, { on })).replies[0]!.content).toBe('That offer has ended. You can still ask for it. Send me: “try the gate”.');
    await t.say('bob', 'yes', { to: on });
    expect(t.queue()).toEqual([]);
    t.db.close();
  });

  test('an answer without an offer has no button', async () => {
    const t = talk();
    expect((await t.say('bob', 'how is it going?', { kind: 'question' })).replies[0]!.components).toEqual([]);
    t.db.close();
  });

  test('another player learns whose offer it is and how to ask, and the offer stays open', async () => {
    const { t, on } = await offered();
    expect((await t.press('sam', OFFER_BTN_ID, { on })).replies[0]!.content).toBe('Only Bob can take that offer. You can still ask for it. Send me: “try the gate”.');
    expect(t.queue()).toEqual([]);
    await t.press('bob', OFFER_BTN_ID, { on });
    expect(t.queue()).toEqual(['Bob: try the gate']);
    t.db.close();
  });

  test('an offer ends after two minutes, with a stop, and with a restart of the bot', async () => {
    const ended = async (t: ReturnType<typeof talk>, on: string) => {
      const { replies, updates } = await t.press('bob', OFFER_BTN_ID, { on });
      expect([replies[0]?.content, updates, t.queue()]).toEqual(['That offer has ended. You can still ask for it. Send me: “try the gate”.', [], []]);
      t.db.close();
    };
    const late = await offered();
    try {
      setSystemTime(new Date(Date.now() + 119_000));
      expect((await late.t.press('sam', OFFER_BTN_ID, { on: late.on })).replies[0]!.content).toStartWith('Only Bob');
      setSystemTime(new Date(Date.now() + 2_000));
      await ended(late.t, late.on);
    } finally {
      setSystemTime();
    }
    const stopped = await offered();
    await stopped.t.say('mia', 'stop');
    await ended(stopped.t, stopped.on);
    const before = await offered();
    const after = talk();
    after.shown.set(before.on, before.reply);
    before.t.db.close();
    await ended(after, before.on);
  });

  test('a refused press keeps the offer open', async () => {
    const { t, on } = await offered();
    t.ctx.budget.overCap = () => true;
    expect((await t.press('bob', OFFER_BTN_ID, { on })).replies[0]!.content).toContain('My budget is used up');
    t.ctx.budget.overCap = () => false;
    await t.press('bob', OFFER_BTN_ID, { on });
    expect(t.queue()).toEqual(['Bob: try the gate']);
    t.db.close();
  });

  test('an offer under an old picture can be accepted', async () => {
    const { t, reply } = await offered({ oldFrameAt: 1_700_000_000_000 }, 'where are you?');
    expect(reply.content).toBe('My last picture is from <t:1700000000:R>.\nI have an idea.\nShall I try the gate?');
    await t.say('bob', 'yes', { to: reply.id });
    expect(t.queue()).toEqual(['Bob: try the gate']);
    t.db.close();
  });
});

describe('stop and cancel', () => {
  /** Robin's long request waits for its next step, and Sam's request runs. */
  const twoRequests = async (opts: Parameters<typeof talk>[0] = {}) => {
    const t = talk(opts);
    const robin = await t.say('robin', 'train fletching to 40');
    const sam = await t.say('sam', 'kill 20 cows');
    const { receipt } = t.finish('continuing');
    t.ctx.runNext();
    expect(t.queue()).toEqual(['Sam: kill 20 cows', 'Robin: train fletching to 40 (step 2)']);
    return { t, robin, sam, receipt, abort: t.ctx.current!.abort.signal };
  };
  const workMessage = (t: ReturnType<typeof talk>) => t.lines.findLast(l => l.text.startsWith('**Working on**'))!.id;

  test('a reply to a Continuing result ends that request and no other work', async () => {
    for (const word of ['stop', 'cancel']) {
      const { t, receipt, abort } = await twoRequests();
      const { replies } = await t.say('robin', word, { to: receipt });
      expect(replies.map(r => r.content)).toEqual(['Okay, I ended the next step of your request: train fletching to 40. You can say continue.']);
      expect(t.queue()).toEqual(['Sam: kill 20 cows']);
      expect(abort.aborted).toBe(false);
      await Bun.sleep(0);
      expect(t.shown.get(receipt)!.content).toBe('**Stopped** (from Robin): train fletching to 40\nHalf done.\n-# Stopped by Robin.');
      t.db.close();
    }
  });

  test('a reply to the message of the running request or to the work message stops it, and other requests go on', async () => {
    const own = await twoRequests();
    expect((await own.t.say('sam', 'cancel', { to: own.sam.id })).replies[0]!.content).toBe('Okay, I am stopping what I was doing.');
    expect(own.abort.aborted).toBe(true);
    expect(own.t.queue()).toContain('Robin: train fletching to 40 (step 2)');
    own.t.db.close();
    const other = await twoRequests();
    expect((await other.t.say('mia', 'stop', { to: workMessage(other.t) })).replies[0]!.content).toBe("Okay, I am stopping Sam's request: kill 20 cows.");
    expect(other.t.ctx.current!.stoppedBy).toBe('Mia');
    expect(other.t.queue()).toContain('Robin: train fletching to 40 (step 2)');
    other.t.db.close();
  });

  test('a cancelled press of Continue gives the older result its button back', async () => {
    const t = talk();
    await t.say('robin', 'chop 100 logs');
    const { row, receipt } = t.finish('incomplete');
    await t.say('sam', 'kill 20 cows');
    try {
      setSystemTime(new Date(Date.now() + 31_000));
      await t.press('robin', `next:${row}`, { on: receipt });
    } finally {
      setSystemTime();
    }
    expect(t.queue()).toEqual(['Sam: kill 20 cows', 'Robin: chop 100 logs']);
    await t.say('robin', 'cancel');
    expect(t.queue()).toEqual(['Sam: kill 20 cows']);
    await Bun.sleep(0);
    expect(t.shown.get(receipt)!.components.map(c => c.custom_id)).toEqual([`next:${row}`]);
    t.db.close();
  });

  test('a reply to an older message of a request that players took further means the request that goes on', async () => {
    for (const word of ['stop', 'cancel']) {
      const t = talk();
      const first = t.past('robin', 'fish 500 trout', 'incomplete');
      await t.press('robin', `next:${first.row}`, { on: first.receipt });
      const second = t.finish('incomplete');
      await t.say('sam', 'chop logs');
      await t.press('mia', `next:${second.row}`, { on: second.receipt });
      expect((await t.say('mia', word, { to: first.receipt })).replies[0]!.content).toBe('Okay, I removed your request from the queue: fish 500 trout.');
      expect(t.queue()).toEqual(['Sam: chop logs']);
      expect(t.ctx.current!.abort.signal.aborted).toBe(false);
      t.finish('done');
      // Mia's row never ran, so the second result is open again.
      await t.press('alice', `next:${second.row}`, { on: second.receipt });
      expect((await t.say('robin', word, { to: first.receipt })).replies[0]!.content).toBe("Okay, I am stopping Alice's request: fish 500 trout.");
      expect(t.ctx.current!.abort.signal.aborted).toBe(true);
      t.db.close();
    }
  });

  test('a stop while nothing runs yet takes back the own request that waits, or says whose request waits', async () => {
    const byText = (t: ReturnType<typeof talk>) => async (uid: string) => (await t.say(uid, 'stop')).replies[0]!.content;
    const byCommand = (t: ReturnType<typeof talk>) => async (uid: string) => (await t.command(uid, 'stop'))[0]!.content;
    for (const way of [byText, byCommand]) {
      // A pause holds the queue back, like a login or an outage.
      const t = talk({ paused: true });
      const stop = way(t);
      await t.say('robin', 'fish trout');
      await t.say('sam', 'chop logs');
      expect(await stop('robin')).toBe('Okay, I removed your request from the queue: fish trout.');
      expect(t.queue()).toEqual(['Sam: chop logs']);
      expect(await stop('robin')).toBe("Nothing runs yet. Sam's request waits: chop logs. Only Sam or an operator can take it out.");
      t.db.enqueueInstruction(t.guild, 'Sam', 'burn them', 'instruction', { userId: 'sam' });
      expect(await stop('sam')).toBe('Okay, I removed your request from the queue: burn them. Your other request still waits: chop logs.');
      expect(await stop('sam')).toBe('Okay, I removed your request from the queue: chop logs.');
      expect(await stop('sam')).toBe('I am not doing anything right now.');
      t.db.close();
    }
  });

  test('a reply "stop" or "cancel" to a request that has ended stops nothing, and says how to end the work that runs', async () => {
    const t = talk();
    const robin = await t.say('robin', 'fish trout');
    const { receipt } = t.finish('done');
    expect((await t.say('robin', 'stop', { to: receipt })).replies[0]!.content).toBe('That request already ended.');
    await t.say('sam', 'chop logs');
    for (const word of ['stop', 'cancel']) {
      for (const to of [robin.id, receipt]) {
        expect((await t.say('robin', word, { to })).replies[0]!.content).toBe('That request already ended. To end the work that runs now, press **Stop** on my message about it, or use /stop.');
      }
    }
    expect(t.ctx.current!.abort.signal.aborted).toBe(false);
    expect((await t.say('robin', 'stop')).replies[0]!.content).toBe("Okay, I am stopping Sam's request: chop logs.");
    expect(t.ctx.current!.abort.signal.aborted).toBe(true);
    t.db.close();
  });

  test('a reply "stop" to an older run of the autopilot is a plain stop', async () => {
    const t = talk();
    const run = t.db.enqueueInstruction(t.guild, 'autopilot', 'Autopilot run', 'autopilot');
    t.ctx.runNext();
    const { receipt } = t.finish('done');
    expect(t.db.rowByMessage(t.guild, receipt)!.id).toBe(run);
    await t.say('sam', 'chop logs');
    expect((await t.say('robin', 'stop', { to: receipt })).replies[0]!.content).toBe("Okay, I am stopping Sam's request: chop logs.");
    t.db.close();
  });

  test('"cancel" takes back the own waiting request, and the work of somebody else goes on', async () => {
    const t = talk();
    await t.say('robin', 'kill the dragon');
    await t.say('sam', 'walk to Varrock');
    const { replies } = await t.say('sam', 'cancel');
    expect(replies[0]!.content).toBe("Okay, I removed your request from the queue: walk to Varrock. Robin's request goes on. Say stop to end it.");
    expect(t.queue()).toEqual(['Robin: kill the dragon']);
    expect(t.ctx.current!.abort.signal.aborted).toBe(false);
    // Nothing of Sam waits now, so "cancel" is a stop again.
    expect((await t.say('sam', 'cancel')).replies[0]!.content).toBe("Okay, I am stopping Robin's request: kill the dragon.");
    expect(t.ctx.current!.abort.signal.aborted).toBe(true);
    t.db.close();
  });

  test('"cancel" leaves an autopilot run alone while an own request waits, and stops the own work first', async () => {
    const t = talk();
    t.db.enqueueInstruction(t.guild, 'autopilot', 'Autopilot run', 'autopilot');
    t.ctx.runNext();
    await t.say('sam', 'walk to Varrock');
    expect((await t.say('sam', 'cancel')).replies[0]!.content).toBe('Okay, I removed your request from the queue: walk to Varrock. The autopilot goes on. Say stop to end it.');
    t.finish('stopped');
    await t.say('robin', 'fish trout');
    t.db.enqueueInstruction(t.guild, 'Robin', 'chop logs', 'instruction', { userId: 'robin' });
    await t.say('robin', 'cancel');
    expect(t.ctx.current!.abort.signal.aborted).toBe(true);
    expect(t.queue()).toEqual(['Robin: fish trout', 'Robin: chop logs']);
    t.db.close();
  });

  test('of two own requests "cancel" means the one that waits, and "stop" the one that runs', async () => {
    const run = async (text: string) => {
      const t = talk();
      await t.say('alice', 'fish 100 trout');
      t.db.enqueueInstruction(t.guild, 'Alice', 'drop everything', 'instruction', { userId: 'alice' });
      const { replies } = await t.say('alice', text, { kind: 'stop' });
      const left = { reply: replies[0]!.content, waits: t.queue().includes('Alice: drop everything'), runs: !t.ctx.current!.abort.signal.aborted };
      t.db.close();
      return left;
    };
    for (const text of ['cancel my waiting request', 'remove my last request', 'stop my last request']) {
      expect(await run(text)).toEqual({ reply: 'Okay, I removed your request from the queue: drop everything. Your other request goes on. Say stop to end it.', waits: false, runs: true });
    }
    expect(await run('stop my request')).toEqual({ reply: 'Okay, I am stopping what I was doing.', waits: true, runs: false });
  });

  test('a stop of an own request means the one of the moment that it was sent, also when the queue moves on', async () => {
    const late = async (text: string, runs: string) => {
      const t = talk();
      await t.say(runs, 'fish trout');
      t.db.enqueueInstruction(t.guild, 'Robin', 'chop logs', 'instruction', { userId: 'robin' });
      const release = t.hold();
      const stop = t.say('robin', text, { kind: 'stop' });
      t.finish('done');
      t.ctx.runNext();
      release();
      const [reply] = (await stop).replies;
      expect(t.queue()).toEqual(['Robin: chop logs']);
      const left = { reply: reply!.content, goesOn: !t.ctx.current!.abort.signal.aborted };
      t.db.close();
      return left;
    };
    expect(await late('please stop my own request', 'robin')).toEqual({ reply: 'That request already ended.', goesOn: true });
    // This one waited then, and runs now.
    for (const runs of ['robin', 'sam']) {
      expect(await late('cancel my request', runs)).toEqual({ reply: 'Okay, I am stopping what I was doing.', goesOn: false });
    }
  });

  test('a stop or cancel takes back what its player sent just before, while the model still sorts it', async () => {
    const NOT_STARTED = 'Okay, I will not start what you just sent me.';
    const run = async (word: string, o: { busy?: boolean; reply?: boolean; command?: boolean } = {}) => {
      const t = talk();
      if (o.busy) await t.say('sam', 'kill 20 cows');
      const release = t.hold();
      const first = t.say('robin', 'sell all my runes');
      await Bun.sleep(0);
      const sent = t.lines.findLast(l => l.text === 'sell all my runes')!.id;
      const { replies } = o.command ? { replies: await t.command('robin', word) } : await t.say('robin', word, { ...(o.reply ? { to: sent } : {}) });
      release();
      expect((await first).reacts).toEqual(['\u274c']);
      const left = { reply: replies[0]!.content, queue: t.queue(), stopped: t.ctx.current?.abort.signal.aborted };
      t.db.close();
      return left;
    };
    for (const word of ['stop', 'cancel']) {
      expect([word, await run(word)]).toEqual([word, { reply: NOT_STARTED, queue: [], stopped: undefined }]);
      expect([word, await run(word, { command: true })]).toEqual([word, { reply: NOT_STARTED, queue: [], stopped: undefined }]);
    }
    const goesOn = { reply: `${NOT_STARTED} Sam's request goes on. Say stop to end it.`, queue: ['Sam: kill 20 cows'], stopped: false };
    expect(await run('cancel', { busy: true })).toEqual(goesOn);
    expect(await run('cancel', { busy: true, command: true })).toEqual(goesOn);
    // The last word counts for all of it. The cross on the message says enough, so the answer is as short as ever.
    expect(await run('stop', { busy: true })).toEqual({ reply: "Okay, I am stopping Sam's request: kill 20 cows.", queue: ['Sam: kill 20 cows'], stopped: true });
    // A reply means the message above it and no other work.
    for (const word of ['stop', 'cancel']) {
      expect([word, await run(word, { busy: true, reply: true })]).toEqual([word, { reply: NOT_STARTED, queue: ['Sam: kill 20 cows'], stopped: false }]);
    }
  });

  test('a stop that needs the model still ends the request that its player sent just before', async () => {
    for (const busy of [false, true]) {
      const t = talk();
      if (busy) await t.say('sam', 'kill 20 cows');
      const releaseFirst = t.hold();
      const first = t.say('robin', 'sell all my runes');
      await Bun.sleep(0);
      const releaseStop = t.hold();
      const stop = t.say('robin', 'no wait, stop', { kind: 'stop' });
      await Bun.sleep(0);
      releaseFirst();
      await first;
      expect(t.queue()).toContain('Robin: sell all my runes');
      releaseStop();
      expect((await stop).replies[0]!.content).toBe(busy
        ? "Okay, I am stopping Sam's request: kill 20 cows. I removed your request from the queue: sell all my runes."
        : 'Okay, I am stopping what I was doing.');
      expect(t.ctx.current!.abort.signal.aborted).toBe(true);
      if (busy) expect(t.queue()).toEqual(['Sam: kill 20 cows']);
      t.db.close();
    }
  });

  test('a stop leaves what others sent, and a question of the same player still gets its answer', async () => {
    const t = talk();
    const releaseSam = t.hold();
    const sam = t.say('sam', 'kill cows');
    await Bun.sleep(0);
    expect((await t.say('robin', 'stop')).replies[0]!.content).toBe('I am not doing anything right now.');
    releaseSam();
    await sam;
    expect(t.queue()).toEqual(['Sam: kill cows']);
    const release = t.hold();
    const question = t.say('robin', 'what is a whip?', { kind: 'question' });
    await Bun.sleep(0);
    await t.say('robin', 'stop');
    release();
    expect((await question).replies.map(r => r.content)).toEqual(['Fine.']);
    t.db.close();
  });

  test('"cancel" while the bot writes an answer means the request that waits', async () => {
    const t = talk();
    await t.say('sam', 'kill 20 cows');
    await t.say('robin', 'chop logs');
    let write!: () => void;
    t.script.answers = () => new Promise(r => { write = () => r('{"answer":"Level 40.","action":null}'); });
    const question = t.say('robin', 'what is my level?', { kind: 'question' });
    while (!t.script.asked.length) await Bun.sleep(1);
    expect((await t.say('robin', 'cancel')).replies[0]!.content).toBe("Okay, I removed your request from the queue: chop logs. Sam's request goes on. Say stop to end it.");
    write();
    expect((await question).replies[0]!.content).toBe('Level 40.');
    t.db.close();
  });

  test('"cancel" takes back the own request that waits for Confirm, and the work of somebody else goes on', async () => {
    const goesOn = "Okay, I took back your request: drop all my logs. Sam's request goes on. Say stop to end it.";
    for (const how of ['typed', 'reply', '/cancel', 'cancel my request']) {
      const t = talk({ confirmDestructive: true });
      await t.say('sam', 'kill 20 cows');
      const prompt = (await t.say('robin', 'drop all my logs')).replies[0]!;
      const { replies } = how === '/cancel' ? { replies: await t.command('robin', 'cancel') }
        : await t.say('robin', how === 'cancel my request' ? how : 'cancel', { kind: 'stop', ...(how === 'reply' ? { to: prompt.id } : {}) });
      expect([how, replies[0]!.content]).toEqual([how, goesOn]);
      expect(t.ctx.current!.abort.signal.aborted).toBe(false);
      expect((await t.press('robin', prompt.components[0]!.custom_id!)).replies[0]!.content).toBe('That confirmation expired. Send the request again.');
      expect(t.queue()).toEqual(['Sam: kill 20 cows']);
      t.db.close();
    }
  });

  test('a plain stop names the players whose next step it ended', async () => {
    const { t, receipt } = await twoRequests();
    const { replies } = await t.say('sam', 'stop');
    expect(replies[0]!.content).toBe('Okay, I am stopping what I was doing. I also ended the next step of Robin: train fletching to 40. Robin can say continue.');
    await Bun.sleep(0);
    expect(t.shown.get(receipt)!.content).toEndWith('-# Stopped by Sam.');
    t.finish('stopped');
    for (const [i, name] of ['Sam', 'Alice', 'Bob', 'Cat', 'Dan'].entries()) {
      t.db.enqueueInstruction(t.guild, name, continuationText({ rootId: 100 + i, step: 1, maxSteps: 6, request: `fish ${i} trout.`, lastSummary: 'Half.' }), 'continue', { userId: name.toLowerCase() });
    }
    expect((await t.command('sam', 'stop'))[0]!.content)
      .toBe('Okay, I ended the next steps of Alice (fish 1 trout), Bob (fish 2 trout) and 3 more. Each player can say continue.');
    expect(t.queue()).toEqual([]);
    t.db.close();
  });

  test('a name without a visible character leaves no hole in a sentence', async () => {
    const t = talk({ operatorRoleId: '222222222222222222' });
    const ghost = (text: string) => t.db.enqueueInstruction(t.guild, '\u2060', text, 'instruction', { userId: 'ghost' });
    ghost('fish trout');
    t.ctx.runNext();
    const waits = ghost('chop logs');
    await t.say('sam', 'walk to Varrock');
    expect((await t.command('sam', 'queue'))[0]!.content).toContain('chop logs — by a player\n');
    expect((await t.say('sam', 'cancel')).replies[0]!.content).toContain("walk to Varrock. a player's request goes on.");
    expect((await t.command('olga', 'cancel', { id: waits }, ['222222222222222222']))[0]!.content).toBe("Okay, I removed a player's request from the queue: chop logs.");
    expect((await t.command('sam', 'stop'))[0]!.content).toBe("Okay, I am stopping a player's request: fish trout.");
    t.finish('continuing');
    expect((await t.command('sam', 'stop'))[0]!.content).toBe('Okay, I ended the next step of a player: fish trout. a player can say continue.');
    ghost(CHECK_BANK_INSTRUCTION);
    expect((await t.press('sam', CHECK_BANK_BTN_ID)).replies[0]!.content).toBe('Already on it: a player asked for the same.');
    await t.command('\u2060', 'queue', { instruction: 'mine copper' });
    expect(t.channelSent.at(-1)!.content).toContain(') by a player: mine copper');
    t.db.close();
  });

  test('whoever takes a request or a step out of the queue is not named in its row or in the journal', async () => {
    const { t } = await twoRequests();
    await t.say('mia', 'walk to Varrock');
    await t.command('mia', 'cancel');
    await t.command('mia', 'stop');
    const ended = t.db.raw.query("SELECT summary FROM instructions WHERE status = 'stopped' ORDER BY id").values().flat();
    expect(ended).toEqual(['Stopped by a player.', 'Removed from the queue.']);
    const journal = t.logs.filter(l => l.startsWith('instruction ') || l.startsWith('Stopped '));
    expect(journal).toEqual(['instruction 4 cancelled by its player', 'Stopped by a player. Waiting next step of request 1 cancelled']);
    t.db.close();
  });

  test('the requester stops their work without a mention, past the limit of the channel and without the model', async () => {
    const t = talk({ readAll: true });
    await t.say('robin', 'sell all my runes');
    for (const uid of ['a1', 'b1', 'c1', 'd1', 'e1', 'f1']) await t.say(uid, 'nice hat', { kind: 'none', ambient: true });
    const { sorts } = t.script;
    expect((await t.say('sam', 'stop', { ambient: true })).replies).toEqual([]);
    expect(t.ctx.current!.abort.signal.aborted).toBe(false);
    expect((await t.say('robin', 'stop', { ambient: true })).replies[0]!.content).toBe('Okay, I am stopping what I was doing.');
    expect(t.ctx.current!.abort.signal.aborted).toBe(true);
    expect(t.script.sorts).toBe(sorts);
    t.db.close();
  });

  test('/cancel, the Status panel and "cancel my request" reach the own next step', async () => {
    const ended = 'Okay, I ended the next step of your request: train fletching to 40. You can say continue.';
    const slash = await twoRequests();
    expect((await slash.t.command('robin', 'cancel'))[0]!.content).toBe(`${ended} Sam's request goes on. Say stop to end it.`);
    expect(slash.t.queue()).toEqual(['Sam: kill 20 cows']);
    expect((await slash.t.command('robin', 'cancel'))[0]!.content).toBe('You have no request in the queue. Say stop to end the work that runs now.');
    slash.t.db.close();
    const typed = await twoRequests();
    expect((await typed.t.say('robin', 'cancel my request', { kind: 'stop' })).replies[0]!.content).toBe(`${ended} Sam's request goes on. Say stop to end it.`);
    typed.t.db.close();
    const panel = await twoRequests();
    const [status] = await panel.t.command('robin', 'status');
    const button = status!.components.find(c => c.label?.startsWith('Cancel: train fletching to 40'))!;
    expect((await panel.t.press('robin', button.custom_id!)).replies[0]!.content).toBe('Removed from the queue.');
    expect(panel.t.queue()).toEqual(['Sam: kill 20 cows']);
    expect((await panel.t.command('mia', 'status'))[0]!.components).toEqual([]);
    panel.t.db.close();
  });

  test('each way to stop work leaves the name of the member for the result', async () => {
    const ways: Record<string, (t: ReturnType<typeof talk>) => Promise<unknown>> = {
      message: t => t.say('mia', 'please stop now'),
      sorted: t => t.say('mia', 'stop with the cows', { kind: 'stop' }),
      '/stop': t => t.command('mia', 'stop'),
      button: t => t.press('mia', `${STOP_BTN_PREFIX}${t.ctx.current!.row.id}`),
      reply: t => t.say('mia', 'stop', { to: workMessage(t) }),
    };
    for (const [way, stop] of Object.entries(ways)) {
      const { t, abort } = await twoRequests();
      await stop(t);
      expect([way, t.ctx.current!.stoppedBy, abort.reason]).toEqual([way, 'Mia', 'user']);
      // A second stop does not take the first name away.
      await t.command('bob', 'stop');
      expect(t.ctx.current!.stoppedBy).toBe('Mia');
      t.db.close();
    }
    const t = talk();
    t.db.enqueueInstruction(t.guild, 'autopilot', 'Autopilot run', 'autopilot');
    t.ctx.runNext();
    await t.command('mia', 'goal', { clear: true });
    expect(t.ctx.current!.stoppedBy).toBe('Mia');
    t.db.close();
  });

  test('the old Stop button of a request that waits again works for its player only', async () => {
    const t = talk({ paused: true });
    const { id } = await t.say('robin', 'chop logs');
    const button = `${STOP_BTN_PREFIX}${t.db.rowByMessage(t.guild, id)!.id}`;
    expect((await t.press('mia', button)).replies[0]!.content).toContain('Only the player who sent that request');
    expect((await t.press('robin', button)).replies[0]!.content).toBe('Okay, I removed your request from the queue: chop logs.');
    expect((await t.press('robin', button)).replies[0]!.content).toBe('That request already ended.');
    t.db.close();
  });
});

describe('a question of the bot, and "continue"', () => {
  /** The bot asks Robin something, 12 seconds after the request. */
  const asked = async (summary = 'The north door is locked. Should I use the west gate?') => {
    const t = talk();
    await t.say('robin', 'get inside the castle without fighting');
    return { t, ...t.finish('blocked', summary) };
  };
  const REQUEST = 'Robin: get inside the castle without fighting';

  test('a reply of the player is the answer, at once and with the first request', async () => {
    for (const [text, kind, answer] of [
      ['yes', 'question', 'yes'], ['the west gate', 'instruction', 'the west gate'], ['yes, but wait for the guard', 'instruction', 'yes, but wait for the guard'],
      ['yes, continue', 'question', 'yes, continue'], ['continue with the west gate', 'question', 'the west gate'],
    ] as const) {
      const { t, receipt } = await asked();
      const { replies, reacts } = await t.say('robin', text, { to: receipt, kind });
      expect([replies, reacts]).toEqual([[], ['\u2705']]);
      expect(t.queue()).toEqual([`${REQUEST} (answer: ${answer})`]);
      expect(t.db.resumeTarget(t.guild, t.db.newestResult(t.guild, { target: receipt })!.id)).toBeNull();
      t.db.close();
    }
  });

  test('an answer that comes too late says so, and never loses the first request', async () => {
    const LATE = 'Somebody already took that further, or it is older than 24 hours. To ask again, send me the whole request with its limits in a new message.';
    for (const late of ['answered', 'old']) {
      for (const [text, kind] of [['the west gate', 'instruction'], ['yes', 'question'], ['continue with the west gate', 'instruction'], ['try again', 'instruction']] as const) {
        const { t, row, receipt } = await asked();
        if (late === 'old') t.db.raw.query('UPDATE instructions SET ended_at = ended_at - 86400001 WHERE id = ?').run(row);
        else t.db.markResumed(row, 999);
        const { replies } = await t.say('robin', text, { to: receipt, kind });
        expect([late, text, replies.map(r => r.content), t.queue()]).toEqual([late, text, [LATE], []]);
        t.db.close();
      }
    }
  });

  test('a question about the question gets an answer, and "continue" alone asks for the choice', async () => {
    for (const text of ['Why is it locked?', 'ok, why is it locked?', 'yes but how do I know which one?']) {
      const { t, receipt } = await asked();
      expect([text, (await t.say('robin', text, { to: receipt, kind: 'question' })).replies[0]!.content]).toEqual([text, 'Fine.']);
      expect((await t.say('robin', 'try again', { to: receipt })).replies[0]!.content)
        .toBe('I need your answer first. Press **Answer** under the result, or reply to it with your choice.');
      expect(t.queue()).toEqual([]);
      t.db.close();
    }
  });

  test('"yes" without a reply answers the question just before it, for the player who was asked', async () => {
    const { t } = await asked();
    expect((await t.say('sam', 'yes')).replies[0]!.content).toContain('what you want me to do');
    expect((await t.say('robin', 'yes')).replies[0]!.content).toContain('what you want me to do');
    expect(t.queue()).toEqual([]);
    t.db.close();
    const next = await asked();
    await next.t.say('robin', 'yes');
    expect(next.t.queue()).toEqual([`${REQUEST} (answer: yes)`]);
    next.t.db.close();
  });

  test('an answer that does not fit behind the request says so', async () => {
    const { t, receipt } = await asked();
    expect((await t.say('robin', 'x'.repeat(980), { to: receipt })).replies[0]!.content).toContain('too long for an answer');
    expect(t.queue()).toEqual([]);
    t.db.close();
  });

  test('each way to say "continue" keeps the words of the request', async () => {
    for (const [text, kind] of [['try again', 'instruction'], ['continue please', 'question'], ['go on', 'instruction'], ['yes, continue', 'question']] as const) {
      const t = talk();
      const { row, receipt } = t.past('robin', 'Kill 5 cows and bank the cowhides', 'unsuccessful');
      const { replies } = await t.say('robin', text, { kind });
      expect([text, replies, t.queue()]).toEqual([text, [], ['Robin: Kill 5 cows and bank the cowhides']]);
      expect(t.db.resumeTarget(t.guild, row)).toBeNull();
      // The result is taken, so a second "continue" has nothing left.
      expect((await t.say('sam', text, { kind, to: receipt })).replies[0]!.content).toContain('Which request?');
      t.db.close();
    }
  });

  test('a result that a typed "continue" takes further loses its button at once, also under a newer result', async () => {
    const t = talk();
    const gate = t.past('robin', 'open the gate', 'unsuccessful');
    const door = t.past('sam', 'open the door', 'unsuccessful');
    await Promise.all([gate, door].map(r => refreshResult(t.ctx, r.row)));
    const buttons = () => [gate, door].map(r => t.shown.get(r.receipt)!.components.map(c => c.custom_id));
    expect(buttons()).toEqual([[`next:${gate.row}`], [`next:${door.row}`]]);
    t.db.setPaused(t.guild, true);
    await t.say('robin', 'continue');
    expect(t.queue()).toEqual(['Robin: open the gate']);
    expect(buttons()).toEqual([[], [`next:${door.row}`]]);
    t.db.close();
  });

  test('"continue" after a request that is done offers ideas', async () => {
    const t = talk();
    await t.say('robin', 'Kill 5 cows.');
    const { receipt } = t.finish('done');
    const [own] = (await t.say('robin', 'continue')).replies;
    expect(own!.content).toBe('Your last request is done: Kill 5 cows. Tell me what to do next, or pick an idea.');
    expect(own!.components.map(c => c.custom_id)).toEqual([BOARD_BTN_ID]);
    expect((await t.say('sam', 'go on', { to: receipt })).replies[0]!.content).toBe('That request is done: Kill 5 cows. Tell me what to do next, or pick an idea.');
    expect((await t.say('mia', 'continue')).replies[0]!.content).toContain('Which request?');
    expect(t.queue()).toEqual([]);
    t.db.close();
  });

  test('"continue" to work that goes on says that it goes on', async () => {
    const t = talk();
    await t.say('robin', 'fish 100 trout');
    expect((await t.say('robin', 'continue')).replies[0]!.content).toBe('I am still working on your request: fish 100 trout.');
    const { receipt } = t.finish('continuing');
    expect((await t.say('sam', 'continue', { to: receipt })).replies[0]!.content).toBe('I go on with that request by myself: fish 100 trout.');
    expect(t.queue()).toEqual(['Robin: fish 100 trout (step 2)']);
    t.db.close();
  });

  test('right after an offer, "yes" and "go on" take the offer and not the last result', async () => {
    for (const text of ['yes', 'go on', 'yes, continue']) {
      const t = talk();
      t.past('robin', 'kill 5 cows', 'unsuccessful');
      t.script.answers = async () => '{"answer":"It is locked.","action":"try the gate"}';
      await t.say('robin', 'can we get in?', { kind: 'question' });
      await t.say('robin', text);
      expect([text, t.queue()]).toEqual([text, ['Robin: try the gate']]);
      t.db.close();
    }
  });

  test('"continue" after a stop means the request that the stop ended, not one that was done before it', async () => {
    const t = talk();
    for (const text of ['fish 100 trout', 'chop logs']) t.db.enqueueInstruction(t.guild, 'Robin', text, 'instruction', { userId: 'robin' });
    t.ctx.runNext();
    t.finish('continuing');
    t.ctx.runNext();
    t.finish('done');
    expect((await t.say('sam', 'stop')).replies[0]!.content).toBe('Okay, I ended the next step of Robin: fish 100 trout. Robin can say continue.');
    await t.say('robin', 'continue');
    expect(t.queue()).toEqual(['Robin: fish 100 trout']);
    t.db.close();
  });

  test('"go on" after words of the bot asks for more of them', async () => {
    const t = talk();
    await t.say('robin', 'tell us about that castle');
    const { receipt } = t.finish('reply', 'It is an old castle.');
    const { replies: [answer] } = await t.say('sam', 'who built it?', { kind: 'question' });
    for (const [uid, to] of [['robin', receipt], ['mia', answer!.id], ['ann', undefined]] as const) {
      expect([uid, (await t.say(uid, 'go on', { to, kind: 'question' })).replies.map(r => r.content)]).toEqual([uid, ['Fine.']]);
    }
    // Sorted as a request, the bot has to know which one.
    expect((await t.say('robin', 'continue', { to: receipt })).replies[0]!.content).toStartWith('Which request?');
    expect(t.queue()).toEqual([]);
    t.db.close();
  });

  test('"no, thanks" turns an offer down', async () => {
    for (const no of ['no', 'no, thanks', 'No thank you.', 'Nah.']) {
      const t = talk();
      t.script.answers = async () => '{"answer":"It is locked.","action":"try the gate"}';
      const { replies: [offer] } = await t.say('robin', 'can we get in?', { kind: 'question' });
      expect((await t.say('robin', no, { kind: 'question' })).replies).toEqual([]);
      expect((await t.press('robin', OFFER_BTN_ID, { on: offer!.id })).replies[0]!.content).toStartWith('That offer has ended.');
      t.db.close();
    }
  });

  test('/queue takes "continue" as a typed one', async () => {
    const t = talk();
    const { row } = t.past('robin', 'kill 5 cows', 'unsuccessful');
    expect((await t.command('sam', 'queue', { instruction: 'try again' }))[0]!.content).toContain('Which request?');
    expect((await t.command('robin', 'queue', { instruction: 'try again' }))[0]!.content).toBe('I start now: kill 5 cows');
    expect(t.db.resumeTarget(t.guild, row)).toBeNull();
    t.db.close();
  });

  test('the Answer form shows the whole question, and opens only when the queue takes an answer', async () => {
    const question = 'I walked around the castle and looked at both sides of the wall. The north door is locked and guarded.\nShould I use the west gate?';
    const { t, row } = await asked(question);
    const button = `${ANSWER_BTN_PREFIX}${row}`;
    const { modals } = await t.press('robin', button);
    const form = JSON.parse(modals[0]!) as { components: { type: number; content?: string; component?: { placeholder: string } }[] };
    expect(form.components[0]).toEqual({ type: ComponentType.TextDisplay, content: question });
    expect(form.components[1]!.component!.placeholder).toBe('Should I use the west gate?');

    const refused = async () => {
      const { replies, modals: none } = await t.press('robin', button);
      expect(none).toEqual([]);
      return replies[0]!.content;
    };
    t.db.setPaused(t.guild, true);
    for (const text of ['chop', 'fish']) t.db.enqueueInstruction(t.guild, 'Robin', text, 'instruction', { userId: 'robin' });
    expect(await refused()).toContain('You already have 2 requests waiting');
    for (const text of ['a', 'b', 'c']) t.db.enqueueInstruction(t.guild, 'Sam', text, 'instruction', { userId: text });
    expect(await refused()).toBe(ADMIT_TEXT.full);
    t.ctx.budget.overCap = () => true;
    expect(await refused()).toContain('My budget is used up');
    t.db.close();
  });

  test('an answer needs no wait, and a refusal gives the typed words back', async () => {
    const { t, row } = await asked();
    const form = `${ANSWER_MODAL_PREFIX}${row}`;
    expect((await t.submitForm('robin', form, ' \u2060 '))[0]!.content).toBe('Your answer was empty.');
    t.db.setPaused(t.guild, true);
    for (const uid of ['a', 'b', 'c', 'd', 'e']) t.db.enqueueInstruction(t.guild, uid, `chop ${uid}`, 'instruction', { userId: uid });
    const [full] = await t.submitForm('robin', form, 'Use the west gate, as in https://example.org/map');
    expect(full!.content).toBe(`${ADMIT_TEXT.full}\nYour answer was: Use the west gate, as in <https://example.org/map>`);
    t.db.cancelWaiting(t.db.listQueue(t.guild)[0]!.id);
    await t.submitForm('robin', form, 'the west gate');
    expect(t.queue()).toContain(`${REQUEST} (answer: the west gate)`);
    const [late] = await t.submitForm('sam', form, 'the north gate');
    expect(late!.content).toContain('already picked up');
    expect(late!.content).toEndWith('Your answer was: the north gate');
    t.db.close();
  });
});

describe('nobody talks to a wall', () => {
  const ROBOT = '\u{1f916}', STOPWATCH = '\u23f1\ufe0f';

  test('a plain message over the limit gets a robot to press, in a dedicated channel only', async () => {
    for (const dedicatedChannel of [true, false]) {
      const t = talk({ dedicatedChannel, paused: true });
      for (let i = 0; i < 6; i++) expect((await t.say(`p${i}`, 'nice weather', { ambient: true, kind: 'none' })).reacts).toEqual([]);
      const missed = await t.say('sam', 'chop some logs', { ambient: true });
      expect([missed.replies, missed.reacts]).toEqual([[], dedicatedChannel ? [ROBOT] : []]);
      expect(t.script.sorts).toBe(6);
      // The author presses it, here and in a channel where only the guide names it.
      await t.robot('sam', missed.id);
      expect(t.queue()).toEqual(['Sam: chop some logs']);
      t.db.close();
    }
  });

  test('a plain message over the limit of its player, of the sort or of questions gets the robot too', async () => {
    const t = talk({ dedicatedChannel: true });
    for (let i = 0; i < 10; i++) await t.say('sam', 'hm', { kind: 'question' });
    expect((await t.say('sam', 'chop some logs', { ambient: true })).reacts).toEqual([ROBOT]);
    await t.say('mia', 'what is a gnome?', { ambient: true, kind: 'question' });
    const second = await t.say('mia', 'and what is an ogre?', { ambient: true, kind: 'question' });
    expect([second.replies, second.reacts]).toEqual([[], [ROBOT]]);
    t.db.close();
    // One sort runs, four wait, and the sixth message finds no room.
    let release = () => {};
    const busy = talk({ dedicatedChannel: true });
    busy.ctx.anthropic.messages.create = (() => new Promise((_, reject) => { release = () => reject(new Error('late')); })) as never;
    const all = Array.from({ length: 6 }, (_, i) => busy.say(`p${i}`, 'chop some logs', { ambient: true }));
    expect((await all[5]!).reacts).toEqual([ROBOT]);
    busy.ctx.stopping = true;
    for (let i = 0; i < 5; i++) { release(); await all[i]; }
    busy.db.close();
  });

  test('a plan in three messages: the text says what to do, the stopwatch says "not yet", and the robot sends each later', async () => {
    const t = talk({ paused: true });
    const now = Date.now();
    try {
      await t.say('robin', 'chop 20 oak logs');
      t.db.cancelWaiting(1);
      const second = await t.say('robin', 'then walk to Falador');
      expect(second.replies[0]!.content).toMatch(/^Please wait \d+s before sending another request\. Then react 🤖 to your message, and I take it\.$/);
      const third = await t.say('robin', 'and buy a pickaxe there');
      expect([third.replies, third.reacts]).toEqual([[], [STOPWATCH]]);
      expect(t.queue()).toEqual([]);
      setSystemTime(new Date(now + 31_000));
      await t.robot('robin', second.id);
      setSystemTime(new Date(now + 62_000));
      await t.robot('robin', third.id);
      expect(t.queue()).toEqual(['Robin: then walk to Falador', 'Robin: and buy a pickaxe there']);
      expect(third.reacts).toEqual([STOPWATCH, '⏸️']);
    } finally {
      setSystemTime();
    }
    t.db.close();
  });

  test('"try again" after a message that the bot turned down means that message, not an older result', async () => {
    const t = talk();
    const model = t.ctx.anthropic.messages.create;
    const now = Date.now();
    const at = (s: number) => setSystemTime(new Date(now + s * 1_000));
    try {
      t.past('mia', 'chop 100 oak logs', 'unverified');
      at(60);
      t.ctx.anthropic.messages.create = (async () => { throw new Error('500 overloaded'); }) as never;
      const lost = await t.say('mia', 'cook my fish');
      expect(lost.replies[0]!.content).toEndWith('Try again in a minute.');
      // These words can get lost in the same way.
      await t.say('mia', 'try again');
      t.ctx.anthropic.messages.create = model;
      at(120);
      const again = await t.say('mia', 'try again');
      expect([t.queue(), lost.reacts, again.reacts]).toEqual([['Mia: cook my fish'], ['\u2705'], ['\u2705']]);

      // A result that came after the message is newer.
      const early = await t.say('mia', 'buy a net');
      expect(early.replies[0]!.content).toStartWith('Please wait ');
      at(160);
      t.finish('unsuccessful');
      await t.say('mia', 'try again');
      expect(t.queue()).toEqual(['Mia: cook my fish']);
      t.finish('unsuccessful');

      // A reply to the notice means the message too. A deleted message is taken back.
      at(170);
      const notice = (await t.say('mia', 'buy a net')).replies[0]!;
      t.router.onMessageDelete((await t.say('mia', 'buy a rod')).id);
      at(200);
      await t.say('mia', 'try again', { to: notice.id });
      expect(t.queue()).toEqual(['Mia: buy a net']);
    } finally {
      setSystemTime();
    }
    t.db.close();
  });

  test('only a player whose request still waits is told to edit it', async () => {
    const t = talk({ paused: true });
    await t.say('robin', 'chop 20 oak logs');
    expect((await t.say('robin', 'then walk to Falador')).replies[0]!.content).toMatch(/^Please wait \d+s before sending another request, or edit your waiting request\.$/);
    t.db.close();
  });

  test('a question that comes too soon, and a sort that fails, leave a sign as well', async () => {
    const t = talk();
    await t.say('sam', 'what is a gnome?', { kind: 'question' });
    expect((await t.say('sam', 'what is an ogre?', { kind: 'question' })).replies[0]!.content).toBe('Wait a few seconds before asking another question.');
    const third = await t.say('sam', 'what is an imp?', { kind: 'question' });
    expect([third.replies, third.reacts]).toEqual([[], [STOPWATCH]]);
    t.ctx.anthropic.messages.create = (async () => { throw new Error('500 overloaded'); }) as never;
    expect((await t.say('mia', 'chop logs')).replies[0]!.content).toContain('Try again in a minute.');
    expect((await t.say('mia', 'chop logs')).reacts).toEqual([STOPWATCH]);
    t.db.close();
  });

  test('a "yes" or "continue" that the bot cannot use leaves a sign each time', async () => {
    const t = talk();
    const ok = await t.say('sam', 'ok', { ambient: true, kind: 'question' });
    await t.robot('sam', ok.id);
    expect([ok.replies.map(r => r.content), ok.reacts]).toEqual([['Please tell me what you want me to do in the game, including any limits.'], []]);
    for (const text of ['yes please', 'continue']) {
      const uid = text === 'continue' ? 'mia' : 'robin';
      expect((await t.say(uid, text)).replies).toHaveLength(1);
      const again = await t.say(uid, text);
      expect([text, again.replies, again.reacts]).toEqual([text, [], [STOPWATCH]]);
    }
    t.db.close();
  });

  test('a plain message that the model could not sort gets the robot, in a dedicated channel only', async () => {
    for (const dedicatedChannel of [true, false]) {
      const t = talk({ dedicatedChannel });
      const { create } = t.ctx.anthropic.messages;
      t.ctx.anthropic.messages.create = (async () => { throw new Error('500 overloaded'); }) as never;
      const first = await t.say('sam', 'chop some logs', { ambient: true });
      const second = await t.say('mia', 'fish some trout', { ambient: true });
      expect([first.replies.map(r => r.content), second.replies]).toEqual([[SORT_FAILED_NOTICE], []]);
      expect([first.reacts, second.reacts]).toEqual(dedicatedChannel ? [[ROBOT], [ROBOT]] : [[], []]);
      t.ctx.anthropic.messages.create = create;
      await t.robot('mia', second.id);
      expect(t.queue()).toEqual(['Mia: fish some trout']);
      t.db.close();
    }
  });

  test('the robot sends the words of a missed message as they stand now', async () => {
    const t = talk({ paused: true });
    const m = await t.say('sam', 'chop 20 oak logs', { ambient: true, kind: 'none' });
    await t.router.onMessageEdit(m.message, 'chop 20 willow logs');
    await t.robot('sam', m.id);
    expect(t.queue()).toEqual(['Sam: chop 20 willow logs']);
    t.db.close();
  });

  test('an edit of a request that runs gets one reply, and none when the words stay', async () => {
    const t = talk();
    const m = await t.say('robin', 'Chop 20 oak logs');
    // Discord reports an edit when it adds the preview of a link.
    for (const same of ['Chop 20 oak logs', ' chop 20 OAK logs\n']) await t.router.onMessageEdit(m.message, same);
    expect(m.replies).toEqual([]);
    for (const text of ['Chop 20 willow logs', 'Chop 30 willow logs']) await t.router.onMessageEdit(m.message, text);
    expect(m.replies.map(r => r.content)).toEqual(['I already started with the old text. To change it, press **Stop** on my **Working on** message and send the new request.']);
    expect(t.queue()).toEqual(['Robin: Chop 20 oak logs']);
    t.db.close();
  });

  test('an edit between two steps gets that reply too, and an edit after the end gets none', async () => {
    const t = talk();
    const m = await t.say('robin', 'train fletching to 40');
    t.finish('continuing');
    await t.router.onMessageEdit(m.message, 'train fletching to 30');
    expect(m.replies.map(r => r.content)).toEqual([expect.stringContaining('already started with the old text')]);
    const ended = await t.say('sam', 'fish trout');
    t.db.finishInstruction(t.db.rowByMessage(t.guild, ended.id)!.id, 'done', 'Done.', 0);
    await t.router.onMessageEdit(ended.message, 'fish salmon');
    expect(ended.replies).toEqual([]);
    t.db.close();
  });

  test('an edit of a message that is not the whole request changes nothing, and says so once', async () => {
    const said = async (first: string) => {
      const t = talk();
      t.past('robin', 'get inside the castle', 'blocked');
      t.db.enqueueInstruction(t.guild, 'Sam', 'kill 20 cows', 'instruction', { userId: 'sam' });
      t.ctx.runNext();
      if (first !== 'yes') return { t, m: await t.say('robin', first, { to: 'result-1' }) };
      t.script.answers = async () => '{"answer":"It is locked.","action":"try the gate"}';
      await t.say('robin', 'can we get in?', { kind: 'question' });
      return { t, m: await t.say('robin', first) };
    };
    for (const [first, text] of [['the west gate', 'get inside the castle (answer: the west gate)'], ['yes', 'try the gate']] as const) {
      const { t, m } = await said(first);
      expect(t.queue()).toEqual(['Sam: kill 20 cows', `Robin: ${text}`]);
      for (const words of [`${first}\n`, 'the north gate', 'the south gate']) await t.router.onMessageEdit(m.message, words);
      expect(m.replies.map(r => r.content)).toEqual(['I kept the original text of your request, because your message is not the whole request. To change it, cancel it and send a new one.']);
      expect(t.queue()).toEqual(['Sam: kill 20 cows', `Robin: ${text}`]);
      await t.router.onMessageEdit(m.message, 'cancel');
      expect([m.reacts.at(-1), t.queue()]).toEqual(['\u274c', ['Sam: kill 20 cows']]);
      t.db.close();
    }
    // Under way, it is the same as for every request.
    const { t, m } = await said('the west gate');
    t.finish('done');
    t.ctx.runNext();
    for (const words of ['The west gate', 'the north gate']) await t.router.onMessageEdit(m.message, words);
    expect(m.replies.map(r => r.content)).toEqual([expect.stringContaining('already started with the old text')]);
    t.db.close();
  });

  test('new words while the model sorts the message count for an answer, an offer and a question too', async () => {
    const t = talk();
    t.past('robin', 'get inside the castle', 'blocked');
    const edited = async (...[uid, from, to, opts]: [string, string, string, Parameters<typeof t.say>[2]?]) => {
      const release = t.hold();
      const m = t.say(uid, from, opts);
      await Bun.sleep(0);
      await t.router.onMessageEdit({ id: t.lines.at(-1)!.id } as Message, to);
      release();
      return m;
    };
    await edited('robin', 'the west gate', 'the north gate', { to: 'result-1' });
    expect(t.queue()).toEqual(['Robin: get inside the castle (answer: the north gate)']);
    t.script.answers = async () => '{"answer":"It is locked.","action":"try the gate"}';
    await edited('sam', 'can we go in', 'can we climb over?', { kind: 'question' });
    expect(t.script.asked.at(-1)).toContain('can we climb over?');
    await edited('sam', 'yes', 'no');
    expect(t.queue()).toHaveLength(1);
    expect((await edited('mia', 'chop logs', '')).replies.map(r => r.content)).toEqual([ADMIT_TEXT.empty]);
    t.db.close();
  });

  test('an edit counts from the moment that the request waits', async () => {
    const t = talk({ paused: true });
    let seen = '';
    const message = {
      id: 'sam-1', channel: {}, author: { id: 'sam', username: 'sam' }, member: { displayName: 'Sam', roles: [] },
      // The edit arrives while Discord still takes the reaction.
      react: async (e: string) => { if (e === '⏸️') await t.router.onMessageEdit(message, 'chop 10 oak logs'); else seen += e; },
      reply: async () => ({}),
    } as unknown as Message;
    await t.router.onMessage(message, 'chop 20 oak logs', true, async () => [], 'rs-bot');
    expect(t.queue()).toEqual(['Sam: chop 10 oak logs']);
    expect(seen).toBe('\u270f\ufe0f');
    t.db.close();
  });

  test('while the bot is paused, each "Queued" says why nothing starts', async () => {
    const PAUSED = 'The bot is paused. Requests start when an operator resumes it.';
    const t = talk({ paused: true, confirmDestructive: true });
    const [own] = await t.command('sam', 'queue', { instruction: 'mine copper' });
    expect(own!.content).toBe(`Queued (#1): mine copper\n${PAUSED}`);
    expect(t.channelSent.at(-1)!.content).toBe(`Queued (#1) by Sam: mine copper · React 👍 to vote it up\n${PAUSED}`);
    expect((await t.press('mia', CHECK_BANK_BTN_ID)).replies[0]!.content).toEndWith(`\n${PAUSED}`);
    const [prompt] = await t.command('ann', 'queue', { instruction: 'drop the logs' });
    expect((await t.press('ann', prompt!.components[0]!.custom_id!)).updates[0]!.content).toBe(`Confirmed and queued: drop the logs\n${PAUSED}`);
    const [list] = await t.command('joe', 'queue');
    expect(list!.content).toStartWith(`${PAUSED}\n1. #1: mine copper — by Sam\n`);
    t.db.setPaused(t.guild, false);
    expect((await t.command('joe', 'queue'))[0]!.content).toStartWith('1. #1: mine copper — by Sam');
    t.db.close();
  });

  test('/queue names the work that runs when nothing waits', async () => {
    const t = talk();
    expect((await t.command('joe', 'queue'))[0]!.content).toBe('Queue is empty.');
    await t.say('robin', 'fish 100 trout.');
    expect((await t.command('joe', 'queue'))[0]!.content).toBe('Nothing is waiting. I am working on: fish 100 trout — by Robin');
    t.db.close();
  });

  test('a typed "yes" to a confirmation names the button that sends the request', async () => {
    const t = talk({ confirmDestructive: true });
    expect((await t.say('sam', 'drop the logs')).replies[0]!.content).toStartWith('This can cost us items or progress');
    expect((await t.say('mia', 'yes')).replies[0]!.content).toStartWith('Please tell me what you want');
    expect((await t.say('sam', 'yes')).replies[0]!.content).toBe('Press **Confirm** under my question to send that request.');
    expect(t.queue()).toEqual([]);
    t.db.close();
  });

  test('a confirmation that expired says what to do', async () => {
    const t = talk();
    expect((await t.press('sam', `${CONFIRM_INST_PREFIX}7`)).replies[0]!.content).toBe('That confirmation expired. Send the request again.');
    t.db.close();
  });

  test('a refusal names the role that is missing, and pings nobody', async () => {
    const ROLE = '523456789012345678';
    const t = talk({ allowedRoleId: ROLE });
    // The filter of the bot texts breaks mentions, so this text may not go through it.
    t.ctx.clean = text => sanitizeDiscordText(text, [], [], 'my character', undefined, true, false);
    const sent: { content: string; allowedMentions?: unknown }[] = [];
    const reply = async (p: { content: string }) => { sent.push(p); };
    const who = { id: 'out', username: 'out' }, member = { displayName: 'Out', roles: [] };
    await createGuildRouter(t.ctx).onMessage({ id: 'm1', channel: {}, author: who, member, reply, react: async () => {} } as unknown as Message, 'chop logs', true, async () => [], 'rs-bot');
    for (const customId of [BANK_BTN_ID, BOARD_BTN_ID, CHECK_BANK_BTN_ID, `${STOP_BTN_PREFIX}1`]) {
      await t.router.onButton({ customId, user: who, member, reply } as unknown as ButtonInteraction);
    }
    for (const commandName of ['queue', 'stop', 'goal', 'cancel']) {
      await t.router.onCommand({ commandName, user: who, member, reply } as unknown as ChatInputCommandInteraction);
    }
    const requests = `You need the <@&${ROLE}> role to send requests. You can watch the status card, the Adventure Log and the Gallery.`;
    expect(sent.map(s => s.content)).toEqual([
      requests, `You need the <@&${ROLE}> role to see that.`, requests, requests, `You need the <@&${ROLE}> role to stop that.`,
      requests, `You need the <@&${ROLE}> role to stop me.`, `You need the <@&${ROLE}> role to see or stop the goal.`, `You need the <@&${ROLE}> role to cancel requests.`,
    ]);
    for (const s of sent) expect(s.allowedMentions).toMatchObject({ parse: [] });
    t.db.close();
  });
});

describe('texts that a person can read', () => {
  test('the queue and Status show the words and the name of a player for each step', async () => {
    const t = talk();
    await t.say('robin', 'train fletching to 40');
    await t.say('sam', 'kill 20 cows');
    t.finish('continuing', 'I cut 40 bows.');
    t.ctx.runNext();
    expect((await t.command('mia', 'queue'))[0]!.content).toBe('1. #3: train fletching to 40 (step 2) — by Robin');
    const status = async () => {
      const [reply] = await t.command('mia', 'status');
      expect(reply!.content).not.toMatch(/Continue request|Last step|instruction/i);
      return reply!.content.split('\n');
    };
    expect(await status()).toContain('**Queue:** 1. #3: train fletching to 40 (step 2) — by Robin');
    expect((await status())[0]).toStartWith('**Now:** kill 20 cows — by Sam');
    expect(await status()).toContain('**Last request** (from Robin): "train fletching to 40" → Continuing: I cut 40 bows.');
    t.finish('done');
    t.ctx.runNext();
    expect((await status())[0]).toStartWith('**Now:** train fletching to 40 (step 2) — by Robin');
    t.db.close();
  });

  test('the answer to a pause speaks of requests, and of the autopilot when it was on', async () => {
    const t = talk({ operatorRoleId: '223456789012345678' });
    const pause = async () => (await t.command('op', 'pause', { paused: true }, ['223456789012345678']))[0]!.content;
    expect(await pause()).toBe('Bot paused. New requests wait until an operator resumes me.');
    t.ctx.stopAutopilot = () => true;
    expect(await pause()).toBe('Bot paused. New requests wait until an operator resumes me. The autopilot is off.');
    t.db.close();
  });

  test('"where can I find flax?" gets the field first, and then who drops it', async () => {
    const t = talk();
    Object.assign(t.ctx, { worldData: {
      findNameIn: (kind: string) => (kind === 'item' ? 'flax' : null),
      findItemSource: () => '=== Flax (id 1779) ===\n- Dropped by: Kurask',
    } });
    await t.say('sam', 'where can I find flax?', { kind: 'question' });
    const [prompt] = t.script.asked;
    expect(prompt).toContain('- Dropped by: Kurask');
    expect(prompt!.indexOf('Flax is at (')).toBeGreaterThan(0);
    expect(prompt!.indexOf('Flax is at (')).toBeLessThan(prompt!.indexOf('Dropped by: Kurask'));
    t.db.close();
  });
});
