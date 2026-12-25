// End-to-end local-stack canary suite (M-03 / E5): integrates real orchestrator, guild router,
// executor, poller, Discord cards/posts/gallery, gamelink Unix socket + SSE + /health, proxy +
// action policy, job code validation, and box protections with fake Discord/gateway endpoints.
import { afterEach, describe, expect, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import {
  ChannelType, Events, MessageFlags,
  type ButtonInteraction, type ChatInputCommandInteraction, type Client, type TextChannel,
} from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { startProtections, type ProtectionBot, type ProtectionSdk, type ProtectionState } from '../box/protections';
import { validateJobCode } from '../box/preflight';
import { wrapJobCode } from '../box/job-runner';
import { MainPosts, xpGains } from '../discord/posts';
import { connectGameLink } from '../gamelink/client';
import type { GameLink, GuildLink } from '../gamelink/link';
import { createActionPolicy, LOGOUT_COMPONENT } from '../gamelink/policy';
import { startProxy } from '../gamelink/proxy';
import { serveGameLink } from '../gamelink/service';
import { openDb } from '../orchestrator/db';
import { createWakeCoordinator } from '../orchestrator/wakes';
import { startFakeGateway } from '../testing/fake-gateway';
import { createKeyedLock } from '../shared/concurrency';
import { loadBotConfig } from './config';
import { STOP_BTN_PREFIX } from './next-moves';
import { startGuild, type Shared } from './guild';
import { runBot } from './main';
import { RESUME_BTN_ID } from './router';

const REPO_ROOT = resolve(dirname(import.meta.path), '..', '..');
const PNG_1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1, 1]);
const PNG_2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 2, 2]);
const PNG_3 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3, 3, 3]);

const tmpDirs: string[] = [];
function makeTmpDir(prefix = 'rs-canary-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    try {
      rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch { /* best-effort cleanup */ }
  }
});

function baseWorldState(overrides: Record<string, unknown> = {}) {
  return {
    tick: 100,
    inGame: true,
    player: {
      name: 'canaryacct',
      combatLevel: 12,
      worldX: 3222,
      worldZ: 3218,
      level: 0,
      hp: 10,
      maxHp: 10,
      isDead: false,
      combat: { inCombat: false, targetIndex: -1 },
    },
    skills: [
      { name: 'Attack', level: 5, baseLevel: 5, experience: 388 },
      { name: 'Woodcutting', level: 10, baseLevel: 10, experience: 1154 },
    ],
    inventory: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 1 }],
    equipment: [{ slot: 3, id: 1351, name: 'Bronze axe', count: 1 }],
    nearbyNpcs: [],
    nearbyPlayers: [],
    nearbyLocs: [],
    groundItems: [],
    gameMessages: [],
    dialog: { isOpen: false, options: [] },
    shop: { isOpen: false, title: '', shopItems: [] },
    bank: { isOpen: false, items: [] },
    ge: null,
    trade: { isOpen: false, screen: null, partner: null, myOffer: [], theirOffer: [], myAccepted: false, partnerAccepted: false },
    ...overrides,
  };
}

function makeCanaryHarness(opts: {
  root?: string;
  db?: ReturnType<typeof openDb>;
  allowedRoleId?: string;
  operatorRoleId?: string;
  cards?: boolean;
  betaCreate?: (params: Record<string, unknown>, reqOpts?: { signal?: AbortSignal }) => Promise<unknown>;
} = {}) {
  const root = opts.root ?? makeTmpDir();
  const dataDir = join(root, 'data');
  const cfg = loadBotConfig({
    RS_ACCOUNT: 'canaryacct',
    RS_PASSWORD: 'canarypassword123',
    RS_SERVER_HOST: 'game.example.org',
    DISCORD_TOKEN: 'discord-canary-token',
    DISCORD_WELCOME: '0',
    DISCORD_CHANNEL_ID: '123456789012345678',
    BOT_ALLOW_UNSANDBOXED: '1',
    ...(opts.allowedRoleId ? { DISCORD_ALLOWED_ROLE_ID: opts.allowedRoleId } : { DISCORD_ALLOW_EVERYONE: '1' }),
    ...(opts.operatorRoleId ? { DISCORD_OPERATOR_ROLE_ID: opts.operatorRoleId } : {}),
    DATA_DIR: dataDir,
    DISCORD_CARDS: opts.cards === false ? '0' : '1',
    DISCORD_GALLERY_THREAD: 'gallery',
    DISCORD_LOG_THREAD: 'adventure-log',
  }, root);
  const gCfg = cfg.guilds[0]!;
  const db = opts.db ?? openDb(join(root, 'bot.sqlite'));

  let tabStatusVal: 'in_game' | 'out_of_game' | 'reloading' | 'login_refused' = 'in_game';
  let tabReasonVal: string | null = null;
  let stateSnap: { state: unknown; at: number } | null = { state: baseWorldState(), at: Date.now() };
  let framesList: Uint8Array[] = [PNG_1];
  // Like the frame store: the newest Frame keeps its capture time until a new Frame is captured.
  let framesAt = Date.now();
  let framesOn = false;

  const channelSent: { id: string; content: string; components?: unknown[] }[] = [];
  const channelEdits: { id: string; content: string; components?: unknown[] }[] = [];
  const drawnCards: { kind: string; data: Record<string, unknown> }[] = [];
  const gallerySent: { content: string; files?: { attachment: Uint8Array; name: string }[] }[] = [];
  const logSent: { content: string }[] = [];
  const membersMap = new Map<string, { roles: string[]; permissions?: bigint }>();
  const logs: string[] = [];

  const guildLink: GuildLink = {
    name: gCfg.name,
    account: 'canaryacct',
    proxyPort: 0,
    bootToken: 'canary-boot-token',
    tabStatus: () => tabStatusVal,
    tabReason: () => tabReasonVal,
    proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
    latestFrame: () => (framesList.length > 0 ? { at: framesAt, png: framesList.at(-1)! } : null),
    frame: async () => framesList.at(-1) ?? null,
    portrait: async () => PNG_1,
    framesActive: () => framesOn,
    startFrames: () => { framesOn = true; },
    stopFrames: () => { framesOn = false; },
    setJobActive: async () => {},
    actionsInFlight: () => 0,
    waitIdle: async () => true,
    drawCard: async (kind: string, data: unknown) => {
      drawnCards.push({ kind, data: data as Record<string, unknown> });
      return PNG_1;
    },
    logout: async () => true, login: async () => true,
    close: async () => {},
    state: () => stateSnap,
  } as unknown as GuildLink;

  const link: GameLink = {
    guilds: new Map([[gCfg.name, guildLink]]),
    close: async () => {},
  };

  const anthropic = {
    messages: {
      create: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"question"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: cfg.smallModel,
      }),
    },
    beta: {
      messages: {
        create: opts.betaCreate ?? (async () => ({
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: cfg.model,
        })),
      },
    },
  } as unknown as Anthropic;

  const sh: Shared = {
    cfg,
    root,
    link,
    anthropic,
    db,
    cgroup: null,
    knowledge: [],
    apiReference: '',
    secrets: ['canarypassword123', 'discord-canary-token'],
    accounts: ['canaryacct'],
    log: l => logs.push(l),
    wakes: createWakeCoordinator({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: null }),
    withLock: createKeyedLock(),
    stopWaitMs: 50,
  };

  let msgSeq = 0;
  // Threads honour the discord.js Collection contract: find() and values() see the same threads.
  const threadFake = (id: string, name: string) => ({
    id,
    name,
    parentId: gCfg.channelId,
    locked: false,
    url: `https://discord.com/channels/guild-canary-1/${id}`,
    send: async (p: { content: string; files?: { attachment: Uint8Array; name: string }[] }) => {
      if (name === 'gallery') gallerySent.push({ content: p.content, ...(p.files ? { files: p.files } : {}) });
      else logSent.push({ content: p.content });
      return { id: 't-msg-1' };
    },
    messages: { edit: async () => {} },
  });

  const channel = {
    id: gCfg.channelId,
    guildId: 'guild-canary-1',
    type: ChannelType.GuildText,
    client: { user: { id: 'bot-canary-1' } },
    guild: {
      members: {
        fetch: async (q: string | { user: string }) => {
          const uid = typeof q === 'string' ? q : q.user;
          return membersMap.get(uid) ?? null;
        },
      },
    },
    messages: {
      fetchPins: async () => ({ items: [], hasMore: false }),
      // The newest messages as a discord.js Collection (a Map by id): none, so the card lookup finds no earlier card.
      fetch: async () => new Map(),
      edit: async (id: string, payload: { content?: string; components?: unknown[] }) => {
        channelEdits.push({ id, content: payload.content ?? '', ...(payload.components !== undefined ? { components: payload.components } : {}) });
      },
      pin: async () => {},
    },
    threads: {
      fetchActive: async () => {
        const list = [threadFake('t-log-1', 'adventure-log'), threadFake('t-gal-1', 'gallery')];
        return { threads: { values: () => list.values(), find: (fn: (t: unknown) => boolean) => list.find(fn) } };
      },
      fetchArchived: async () => {
        const list: ReturnType<typeof threadFake>[] = [];
        return { threads: { size: list.length, find: (fn: (t: unknown) => boolean) => list.find(fn), last: () => list.at(-1) }, hasMore: false };
      },
      create: async (opt: { name: string }) => threadFake(`t-${opt.name}`, opt.name),
    },
    send: async (payload: { content?: string; components?: unknown[] }) => {
      const id = `msg-${++msgSeq}`;
      channelSent.push({ id, content: payload.content ?? '', ...(payload.components !== undefined ? { components: payload.components } : {}) });
      return {
        id,
        edit: async (p: { content?: string; components?: unknown[] }) => {
          channelEdits.push({ id, content: p.content ?? '', ...(p.components !== undefined ? { components: p.components } : {}) });
        },
      };
    },
  } as unknown as TextChannel;

  const discord = {
    channels: { fetch: async () => channel },
  } as unknown as Client;

  return {
    root, sh, gCfg, db, discord, channelSent, channelEdits, drawnCards, gallerySent, logSent, membersMap, logs,
    setTab: (tab: typeof tabStatusVal, reason: string | null = null) => { tabStatusVal = tab; tabReasonVal = reason; },
    setState: (state: unknown) => { stateSnap = state ? { state, at: Date.now() } : null; },
    setFrames: (frames: Uint8Array[]) => { framesList = frames; framesAt = Date.now(); },
  };
}

describe('E5 local-stack multi-feature canary', () => {
  test('queue votes, 2-row StatusCard, persisted goal across restart, slash commands, operatorRoleId, and [Stop] button', async () => {
    const root = makeTmpDir();
    const roleAllowed = '223456789012345678';
    const roleOp = '323456789012345678';
    let releaseRun!: () => void;
    let turn = 0;

    const h1 = makeCanaryHarness({
      root,
      allowedRoleId: roleAllowed,
      operatorRoleId: roleOp,
      betaCreate: async () => {
        turn++;
        if (turn === 1) {
          return {
            content: [{ type: 'tool_use', id: 'g1', name: 'set_goal', input: { text: 'Reach 40 Woodcutting' } }],
            usage: { input_tokens: 10, output_tokens: 5 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        await new Promise<void>(r => { releaseRun = r; });
        return {
          content: [{ type: 'text', text: 'Stopped on operator request.' }],
          usage: { input_tokens: 5, output_tokens: 5 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    h1.membersMap.set('u1', { roles: [roleAllowed] });
    h1.membersMap.set('u2', { roles: [roleAllowed] });
    h1.membersMap.set('op1', { roles: [roleAllowed, roleOp] });

    const g1 = await startGuild(h1.sh, h1.gCfg);
    await g1.attach(h1.discord, () => {});

    // Verify both button rows.
    const cardMsg = h1.channelSent.find(m => m.content.includes('Adventurer Status'));
    expect(cardMsg).toBeDefined();
    const rows = (cardMsg!.components ?? []) as { components: { data: { label?: string; custom_id?: string } }[] }[];
    expect(rows.map(r => r.components.map(c => c.data.label))).toEqual([
      ['What next?', 'Status', 'Our Story', 'How to Play'],
      ['Skills', 'Inventory', 'Bank', 'Quests', 'More…'],
    ]);

    // The card lookup read the pinned and the newest messages without a failure, found no earlier card and sent this one.
    expect(h1.channelSent.filter(m => m.content.includes('Adventurer Status'))).toHaveLength(1);
    expect(h1.logs.filter(l => l.includes('status card: cannot read'))).toEqual([]);

    // Queue an active instruction via /queue -> starts running and sets persisted goal.
    const cmdReplies: { content?: string; flags?: number; components?: unknown[] }[] = [];
    const mkCmd = (
      commandName: string,
      member: unknown,
      userId: string,
      options: { str?: string | null; bool?: boolean | null; int?: number | null } = {},
    ) => ({
      commandName,
      member,
      user: { id: userId, username: userId },
      options: {
        getString: () => options.str ?? null,
        getBoolean: () => options.bool ?? null,
        getInteger: () => options.int ?? null,
      },
      reply: async (p: { content?: string; flags?: number; components?: unknown[] }) => { cmdReplies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    await g1.onCommand(mkCmd('queue', { roles: [roleAllowed] }, 'u1', { str: 'chop oak logs' }));
    await new Promise(r => setTimeout(r, 25));
    expect(h1.db.getGoal(h1.gCfg.name)).toBe('Reach 40 Woodcutting');

    // Verify Working on message has [Stop] Danger button.
    const workMsg = h1.channelSent.find(m => m.content.startsWith('**Working on**'));
    expect(workMsg).toBeDefined();
    const workRows = (workMsg!.components ?? []) as { components: { data: { custom_id?: string; label?: string } }[] }[];
    expect(workRows[0]?.components[0]?.data.custom_id).toStartWith(STOP_BTN_PREFIX);
    expect(workRows[0]?.components[0]?.data.label).toBe('Stop');

    // Enqueue two waiting instructions and upvote the second one via 👍 reaction.
    const idA = h1.db.enqueueInstruction(h1.gCfg.name, 'u1', 'first queued task', 'instruction', { userId: 'u1' });
    h1.db.setMessageId(idA, 'm-q1');
    const idB = h1.db.enqueueInstruction(h1.gCfg.name, 'u2', 'second queued task', 'instruction', { userId: 'u2' });
    h1.db.setMessageId(idB, 'm-q2');

    await g1.onReaction({
      messageId: 'm-q2',
      emoji: '👍',
      userId: 'u1',
      userIsBot: false,
    });
    expect(h1.db.waitingOrder(h1.gCfg.name)).toEqual([idB, idA]);
    expect(h1.db.getQueueVotes(idB)).toEqual(['u1']);

    // Check StatusCard refresh renders vote count in live_status card payload and edits the pinned card.
    g1.refreshCard();
    await new Promise(r => setTimeout(r, 20));
    expect(h1.drawnCards.some(c =>
      c.kind === 'live_status'
      && Array.isArray(c.data.queue)
      && c.data.queue.some((q: { text?: string; votes?: number }) => q.text === 'second queued task' && q.votes === 1),
    )).toBe(true);
    expect(h1.channelEdits.some(e => e.content.startsWith('🧭 **Adventurer Status**'))).toBe(true);

    // Non-operator fails /pause; operator succeeds via /pause and /status includes Pause/Resume button.
    await g1.onCommand(mkCmd('pause', { roles: [roleAllowed] }, 'u1', { bool: true }));
    expect(g1.isPaused()).toBe(false);
    expect(cmdReplies.at(-1)!.flags).toBe(MessageFlags.Ephemeral);

    await g1.onCommand(mkCmd('pause', { roles: [roleAllowed, roleOp] }, 'op1', { bool: true }));
    expect(g1.isPaused()).toBe(true);

    await g1.onCommand(mkCmd('status', { roles: [roleAllowed, roleOp] }, 'op1'));
    const statusComponents = (cmdReplies.at(-1)!.components ?? []) as { components: { data: { custom_id?: string; label?: string } }[] }[];
    expect(statusComponents[0]?.components.some(b => b.data.custom_id === RESUME_BTN_ID && b.data.label === 'Resume')).toBe(true);

    // Non-operator cannot cancel u2's row via /cancel; operator can cancel u2's row; u1 can cancel own row.
    await g1.onCommand(mkCmd('cancel', { roles: [roleAllowed] }, 'u1', { int: idB }));
    expect(h1.db.getInstruction(idB)?.status).toBe('waiting');

    await g1.onCommand(mkCmd('cancel', { roles: [roleAllowed, roleOp] }, 'op1', { int: idB }));
    expect(h1.db.getInstruction(idB)?.status).toBe('stopped');

    await g1.onCommand(mkCmd('cancel', { roles: [roleAllowed] }, 'u1', { int: idA }));
    expect(h1.db.getInstruction(idA)?.status).toBe('stopped');

    // Click [Stop] button as requester u1 (or /stop) and verify Working on clears components on Done.
    const stopReplies: { content?: string; flags?: number }[] = [];
    const runningRowId = h1.db.listQueue(h1.gCfg.name).find(r => r.status === 'running')!.id;
    await g1.onButton({
      customId: `${STOP_BTN_PREFIX}${runningRowId}`,
      member: { roles: [roleAllowed] },
      user: { id: 'u1' },
      reply: async (p: { content?: string; flags?: number }) => { stopReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(stopReplies.at(-1)!.content).toBe('Stopping what I was doing.');

    releaseRun();
    await new Promise(r => setTimeout(r, 30));
    expect(h1.channelEdits.some(e => e.id === workMsg!.id && Array.isArray(e.components) && e.components.length === 0)).toBe(true);

    // Also exercise /stop and /pause(false) cleanly.
    await g1.onCommand(mkCmd('stop', { roles: [roleAllowed] }, 'u1'));
    expect(cmdReplies.at(-1)!.content).toBe('I am not doing anything right now.');
    await g1.onCommand(mkCmd('pause', { roles: [roleAllowed, roleOp] }, 'op1', { bool: false }));
    expect(g1.isPaused()).toBe(false);

    await g1.stop();
    h1.db.close();

    // Restart with the same SQLite DB and verify persisted goal survives and renders on /status.
    const db2 = openDb(join(root, 'bot.sqlite'));
    const h2 = makeCanaryHarness({ root, db: db2, allowedRoleId: roleAllowed, operatorRoleId: roleOp });
    const g2 = await startGuild(h2.sh, h2.gCfg);
    await g2.attach(h2.discord, () => {});
    expect(db2.getGoal(h2.gCfg.name)).toBe('Reach 40 Woodcutting');
    const statusReplies2: { content?: string; files?: unknown[] }[] = [];
    await g2.onCommand({
      commandName: 'status',
      member: { roles: [roleAllowed] },
      user: { id: 'u1', username: 'u1' },
      options: { getString: () => null, getBoolean: () => null, getInteger: () => null },
      reply: async (p: { content?: string; files?: unknown[] }) => { statusReplies2.push(p); },
    } as unknown as ChatInputCommandInteraction);
    // The picture of the reply shows the goal, so the text under it does not repeat it.
    expect(statusReplies2.at(-1)?.files).toHaveLength(1);
    expect(statusReplies2.at(-1)?.content).not.toContain('Reach 40 Woodcutting');
    expect(JSON.stringify(h2.drawnCards.findLast(c => c.kind === 'live_status')?.data)).toContain('Reach 40 Woodcutting');
    await g2.stop();
    db2.close();
  });

  test('daily recap + XP chart posts on XP-only days even with DISCORD_POSTS_PER_HOUR=0', async () => {
    const db = openDb(':memory:');
    const baseTime = Date.UTC(2026, 10, 29, 18, 0, 0);
    // Seed 2 XP-only snapshots across different hours with ZERO events in db.events.
    db.addSnapshot('canary', {
      skills: { Woodcutting: { level: 10, xp: 1200 }, Fishing: { level: 5, xp: 400 } },
    }, baseTime - 3 * 3_600_000);
    db.addSnapshot('canary', {
      skills: { Woodcutting: { level: 11, xp: 1850 }, Fishing: { level: 5, xp: 400 } },
    }, baseTime - 1 * 3_600_000);

    const sent: { content: string; alt?: string; png?: Uint8Array; extra?: Uint8Array[] }[] = [];
    const chartsDrawn: { title: string; labels: string[]; series: { name: string; values: number[] }[] }[] = [];
    const skillSamples = (since: number) =>
      db.snapshotsSince<{ skills: Record<string, { level: number; xp: number }> }>('canary', since)
        .map(s => ({ time: s.time, skills: s.state.skills }));

    const posts = new MainPosts({
      channel: {
        send: async (content, png, opts) => {
          sent.push({ content, ...(opts?.alt ? { alt: opts.alt } : {}), ...(png ? { png } : {}), ...(opts?.extra ? { extra: opts.extra } : {}) });
        },
      },
      secrets: [],
      timers: { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, now: () => baseTime },
      log: () => {},
      maxPerHour: 0, // DISCORD_POSTS_PER_HOUR=0 disables milestone/death bursts, NOT daily recap
      recapHourUtc: 18,
      eventsSince: since => db.eventsSince('canary', since),
      xpGainedSince: since => xpGains(skillSamples(since)),
      xpSamplesSince: skillSamples,
      draw: async () => PNG_1,
      drawChart: async chart => {
        chartsDrawn.push(chart);
        return PNG_2;
      },
    });

    const posted = await posts.postRecap();
    expect(posted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain('650 XP');
    expect(sent[0]!.alt).toContain('XP: Woodcutting +650');
    expect(sent[0]!.png).toEqual(PNG_1);
    expect(sent[0]!.extra).toEqual([PNG_2]);
    expect(chartsDrawn).toHaveLength(1);
    expect(chartsDrawn[0]!.labels.length).toBeGreaterThan(0);

    posts.stop();
    db.close();
  });

  test('gallery 3-frame death strip + death enrichment across mid-tick death and logout', async () => {
    let modelStartedResolve!: () => void;
    const modelStarted = new Promise<void>(r => { modelStartedResolve = r; });
    let releaseModel!: () => void;
    const h = makeCanaryHarness({
      cards: true,
      betaCreate: async () => {
        await new Promise<void>(r => { releaseModel = r; modelStartedResolve(); });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(h.sh, h.gCfg);
    await guild.attach(h.discord, () => {});

    // The strip Frames are the recent Frames the poller reads through latestFrame() during an instruction.
    h.db.enqueueInstruction(h.gCfg.name, 'alice', 'fight the dark wizard', 'instruction', { userId: 'u1' });
    guild.tick();
    await modelStarted;
    for (const frames of [[PNG_1], [PNG_1, PNG_2], [PNG_1, PNG_2, PNG_3]]) {
      h.setFrames(frames);
      guild.tick();
    }

    // Tick 1: alive in Lumbridge with Dark wizard attacking nearby.
    h.setState(baseWorldState({
      tick: 200,
      player: {
        name: 'canaryacct', combatLevel: 5, worldX: 3228, worldZ: 3225, level: 0,
        hp: 4, maxHp: 10, isDead: false, combat: { inCombat: true, targetType: 'npc', targetIndex: 1 },
      },
      nearbyNpcs: [{ index: 1, name: 'Dark wizard', combatLevel: 7, distance: 1, inCombat: true, targetIndex: 0 }],
    }));
    guild.tick();

    // Tick 2: player dies mid-tick (hp 0, isDead true).
    h.setState(baseWorldState({
      tick: 201,
      player: {
        name: 'canaryacct', combatLevel: 5, worldX: 3228, worldZ: 3225, level: 0,
        hp: 0, maxHp: 10, isDead: true, combat: { inCombat: true, targetType: 'npc', targetIndex: 1 },
      },
      nearbyNpcs: [{ index: 1, name: 'Dark wizard', combatLevel: 7, distance: 1, inCombat: true, targetIndex: 0 }],
    }));
    guild.tick();

    // Tick 3: tab leaves game (logout) -> flushes pending enriched death with 3-frame strip.
    h.setTab('out_of_game');
    guild.tick();
    await new Promise(r => setTimeout(r, 30));

    expect(h.gallerySent).toHaveLength(1);
    expect(h.gallerySent[0]!.content).toBe("💀 Oh dear, I'm dead! Looks like Dark wizard got me.");
    expect(h.gallerySent[0]!.files).toHaveLength(3);
    expect(h.gallerySent[0]!.files!.map(f => f.attachment)).toEqual([PNG_3, PNG_1, PNG_2]);
    const deathEvent = h.db.recentEvents(5, h.gCfg.name).find(e => e.type === 'death');
    expect(deathEvent?.data).toMatchObject({ kind: 'death', killer: 'Dark wizard' });

    releaseModel();
    await guild.stop();
    h.db.close();
  });

  test('login_refused and /health alerts deduplicate over real gamelink Unix socket + SSE', async () => {
    const dir = makeTmpDir('rs-canary-sock-');
    const socketPath = join(dir, 'gamelink.sock');
    const token = 't'.repeat(40);
    let tabStatusVal: 'in_game' | 'login_refused' = 'in_game';
    let proxyConn = true;
    let cardErrors = 0;

    const fakeLink = {
      guilds: new Map([['main', {
        name: 'main',
        account: 'canaryacct',
        proxyPort: 7790,
        bootToken: 'sock-boot-token',
        tabStatus: () => tabStatusVal,
        tabReason: () => (tabStatusVal === 'login_refused' ? 'Invalid username or password' : null),
        actionsInFlight: () => 0,
        waitIdle: async () => true,
        proxyStatus: () => ({ connected: proxyConn, lastError: proxyConn ? null : 'socket closed', reconnects: 0, gateway: 'direct' as const }),
        state: () => null,
        rawState: () => null,
        stateSeq: () => 0,
        latestFrame: () => null,
        frame: async () => null,
        portrait: async () => null,
        framesActive: () => false,
        startFrames: () => {},
        stopFrames: () => {},
        setJobActive: async () => {},
        drawCard: async () => {
          cardErrors++;
          throw new Error('card draw err');
        },
        logout: async () => true, login: async () => true,
        close: async () => {},
      }]]),
      browserConnected: () => true,
      browserPid: () => process.pid,
      close: async () => {},
    };

    const srv = serveGameLink({
      link: fakeLink,
      socketPath,
      token,
      health: {
        browserConnected: () => true,
        browserPid: () => process.pid,
        readProcStats: () => ({ processCount: 3, pssMb: 2_300 }),
        readShmUsage: () => ({ totalBytes: 1_000, freeBytes: 100, usedBytes: 900 }),
      },
    });

    const alertMessages: string[] = [];
    let nowMs = 5_000_000;
    const h = makeCanaryHarness({ root: dir });
    const bot = await runBot({
      env: {
        RS_ACCOUNT: 'canaryacct',
        RS_SERVER_HOST: 'game.example.org',
        DISCORD_TOKEN: 'discord-canary-token',
        DISCORD_CHANNEL_ID: h.gCfg.channelId,
        DISCORD_ALLOW_EVERYONE: '1',
        BOT_ALLOW_UNSANDBOXED: '1',
        GAMELINK_SOCKET: socketPath,
        GAMELINK_TOKEN_FILE: join(dir, 'token'),
        ALERT_CHANNEL_ID: '999999999999999999',
        DATA_DIR: join(dir, 'data'),
        DISCORD_REGISTER_SLASH_COMMANDS: '0',
      },
      root: REPO_ROOT,
      now: () => nowMs,
      healthPollMs: 1_000,
      readTokenFile: () => token,
      openDb: () => openDb(':memory:'),
      connectGameLink: async o => connectGameLink(o),
      createClient: () => {
        const listeners = new Map<string, ((...a: unknown[]) => void)[]>();
        const onceListeners = new Map<string, ((...a: unknown[]) => void)[]>();
        const fakeClient = {
          user: { id: 'bot-canary-1', tag: 'canary#0001' },
          channels: {
            cache: new Map(),
            fetch: async (id: string) => (id === '999999999999999999'
              ? { send: async (p: { content: string }) => { alertMessages.push(p.content); } }
              : null),
          },
          on(ev: string, fn: (...a: unknown[]) => void) {
            const list = listeners.get(ev) ?? [];
            list.push(fn);
            listeners.set(ev, list);
          },
          once(ev: string, fn: (...a: unknown[]) => void) {
            const list = onceListeners.get(ev) ?? [];
            list.push(fn);
            onceListeners.set(ev, list);
          },
          login: async () => {
            for (const fn of listeners.get(Events.ClientReady) ?? []) fn(fakeClient);
            for (const fn of onceListeners.get(Events.ClientReady) ?? []) fn(fakeClient);
            onceListeners.delete(Events.ClientReady);
            return 'ok';
          },
          destroy: async () => {},
        };
        return fakeClient as unknown as Client;
      },
      startGuild: async (_sh, g) => ({
        name: g.name,
        channelId: g.channelId,
        account: g.game.account.name,
        currentInstruction: () => null,
        tabStatus: () => tabStatusVal,
        tabReason: () => (tabStatusVal === 'login_refused' ? 'Invalid username or password' : null),
        proxyStatus: () => ({ connected: proxyConn, lastError: proxyConn ? null : 'socket closed', reconnects: 0, gateway: 'direct' }),
        attach: async () => {},
        tick: () => {},
        allowed: () => true,
        onMessage: async () => {},
        onMessageEdit: async () => {}, onMessageDelete: () => {}, onReaction: async () => {},
        onButton: async () => {},
        onModal: async () => {},
        onCommand: async () => {},
        setPaused: () => {},
        isPaused: () => false,
        refreshCard: () => {},
        stop: async () => {},
      }),
      notify: () => true,
      exit: () => {},
      startWatchdog: () => null,
      registerSignals: () => () => {},
    });

    // Trigger login_refused + disconnect >5m + high shm/PSS.
    tabStatusVal = 'login_refused';
    proxyConn = false;
    bot.tick();
    nowMs += 6 * 60_000;
    bot.tick();
    // The /dev/shm and PSS alerts need an answer of /health on the Unix socket first.
    const wanted = ['Game login refused', 'Gateway disconnected for >5 minutes', '/dev/shm', 'PSS'];
    for (const end = Date.now() + 5_000; Date.now() < end && !wanted.every(w => alertMessages.some(m => m.includes(w)));) {
      await new Promise(r => setTimeout(r, 10));
    }

    expect(alertMessages.some(m => m.includes('Game login refused'))).toBe(true);
    expect(alertMessages.some(m => m.includes('Gateway disconnected for >5 minutes'))).toBe(true);
    expect(alertMessages.some(m => m.includes('/dev/shm'))).toBe(true);
    expect(alertMessages.some(m => m.includes('PSS'))).toBe(true);

    // Deduplicated within cooldown.
    const countAfterFirst = alertMessages.length;
    nowMs += 15_000;
    bot.tick();
    await new Promise(r => setTimeout(r, 40));
    expect(alertMessages.length).toBe(countAfterFirst);

    await bot.shutdown(0);
    await srv.stop();
  });

  test('eat/flee protections + validateJobCode + proxy/policy integration over fake gateway', async () => {
    // 1. validateJobCode rejects unsafe code and accepts valid wrapped code.
    expect(() => validateJobCode('await bot.attackPlayer("p1");')).toThrow(/Blocked PvP/);
    expect(() => validateJobCode('await sdk?.sendSay("::bank");')).toThrow(/client commands/);
    expect(() => validateJobCode('while (true) { await bot.waitForTicks(1); }')).toThrow(/Infinite loop/);
    expect(() => validateJobCode('} console.log(1); {')).toThrow(/Invalid job code/);

    const safeWrapped = wrapJobCode('return "ok";', 'vendor/rs-sdk/sdk/runner.ts', 10_000);
    expect(safeWrapped).toContain('runScript');

    // 2. Real startProxy + createActionPolicy + startFakeGateway enforcement & bootToken rotation.
    const gw = await startFakeGateway();
    const policy = createActionPolicy();
    const proxy = await startProxy({
      upstreamUrl: gw.url,
      directUpstreamUrl: null,
      account: 'canaryacct',
      password: 'canarypassword123',
      bootToken: 'boot-1',
      listenPort: 0,
      policy,
    });
    const waitUntil = async (fn: () => boolean) => {
      const end = Date.now() + 5_000;
      while (!fn() && Date.now() < end) await new Promise(r => setTimeout(r, 15));
      expect(fn()).toBe(true);
    };
    await waitUntil(() => proxy.upstreamConnected());

    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}`);
    const boxMsgs: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'sdk_connect', username: 'canaryacct', password: 'boot-1' }));
      };
      ws.onmessage = ev => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        boxMsgs.push(msg);
        if (msg.type === 'sdk_connected') resolve();
      };
      ws.onerror = () => reject(new Error('box ws error'));
    });

    // Job flag off -> no_job refusal.
    ws.send(JSON.stringify({ type: 'sdk_action', actionId: 'a1', action: { type: 'wait', ticks: 2 } }));
    await waitUntil(() => boxMsgs.some(m => m.actionId === 'a1'));
    expect(boxMsgs.find(m => m.actionId === 'a1')?.result).toMatchObject({ success: false });

    // Job flag on -> blocks logout interface 2458 and out-of-range ticks, allows valid action & clamps actionTimeoutMs.
    proxy.setJobActive(true);
    ws.send(JSON.stringify({ type: 'sdk_action', actionId: 'a2', action: { type: 'useInventoryItem', slot: 0, optionIndex: 1, interfaceId: LOGOUT_COMPONENT } }));
    await waitUntil(() => boxMsgs.some(m => m.actionId === 'a2'));
    expect(boxMsgs.find(m => m.actionId === 'a2')?.result).toMatchObject({ success: false });

    ws.send(JSON.stringify({ type: 'sdk_action', actionId: 'a3', action: { type: 'wait', ticks: 101 } }));
    await waitUntil(() => boxMsgs.some(m => m.actionId === 'a3'));
    expect(boxMsgs.find(m => m.actionId === 'a3')?.result).toMatchObject({ success: false });

    ws.send(JSON.stringify({ type: 'sdk_action', actionId: 'a4', action: { type: 'wait', ticks: 2 }, actionTimeoutMs: 500_000 }));
    await waitUntil(() => gw.received.some(m => m.actionId === 'a4'));
    expect(gw.received.find(m => m.actionId === 'a4')?.actionTimeoutMs).toBe(60_000);

    // bootToken rotates cleanly.
    const nextTok = proxy.rotateBootToken!();
    expect(nextTok).not.toBe('boot-1');
    ws.close();
    await proxy.stop();
    await gw.stop();

    // 3. Real startProtections eats best food at <=40% HP and flees attacker at <=25% HP with no food.
    const eaten: string[] = [];
    const walks: { x: number; z: number }[] = [];
    let protState: ProtectionState = {
      tick: 10,
      player: {
        name: 'canaryacct', combatLevel: 10, worldX: 3200, worldZ: 3200, level: 0,
        hp: 4, maxHp: 10, runEnergy: 100,
        combat: { inCombat: true, targetType: 'npc', targetIndex: 7, lastDamageTick: 9 },
      } as unknown as ProtectionState['player'],
    };
    let inv = [
      { id: 2309, name: 'Bread', count: 1, slot: 0, optionsWithIndex: [{ text: 'Eat', opIndex: 1 }] },
      { id: 379, name: 'Lobster', count: 1, slot: 1, optionsWithIndex: [{ text: 'Eat', opIndex: 1 }] },
    ];
    const pBot: ProtectionBot = {
      eatFood: async target => {
        const name = typeof target === 'object' && target && 'name' in target ? target.name : String(target);
        eaten.push(name);
        inv = [];
        return { success: true, hpGained: 12, message: 'ate' };
      },
    };
    const pSdk: ProtectionSdk = {
      getState: () => protState,
      getInventory: () => inv as never,
      getNearbyNpc: () => ({ index: 7, name: 'Highwayman', x: 3201, z: 3200, distance: 1 } as never),
      getNearbyNpcs: () => [{ index: 7, name: 'Highwayman', x: 3201, z: 3200, distance: 1, targetIndex: 0 } as never],
      sendWalk: async (x, z) => {
        walks.push({ x, z });
        return { success: true };
      },
    };
    const prot = startProtections(pBot, pSdk, { intervalMs: 60_000 });
    await prot.tick();
    expect(eaten).toEqual(['Lobster']);

    protState = {
      ...protState,
      player: { ...protState.player!, hp: 2, maxHp: 10 } as unknown as ProtectionState['player'],
    };
    await prot.tick();
    expect(walks.length).toBe(1);
    expect(Math.hypot(walks[0]!.x - 3200, walks[0]!.z - 3200)).toBeGreaterThanOrEqual(5);
    expect(prot.status()).toEqual({ enabled: true, eats: 1, flees: 1 });
    prot.stop();
  });
});
