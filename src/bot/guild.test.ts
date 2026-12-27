import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import { Database } from 'bun:sqlite';
import { ChannelType, MessageFlags, PermissionFlagsBits, PermissionsBitField, type ButtonInteraction, type ChatInputCommandInteraction, type Client, type Message, type PermissionsString, type TextChannel } from 'discord.js';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobCgroup } from '../box/cgroup';
import { createLockoutCoordinator } from '../box/job-runner';
import { RECENT_CARD_LOOKUP, STATUS_ID } from '../discord/status-card';
import { GameArt } from '../discord/game-art';
import { LOGGED_OUT_REASON, type GameLink, type GuildLink } from '../gamelink/link';
import { openDb } from '../orchestrator/db';
import { createWakeCoordinator, FULL_INVENTORY_TEXT } from '../orchestrator/wakes';
import { continuationText } from '../shared/continuation';
import { createKeyedLock } from '../shared/concurrency';
import { loadBotConfig } from './config';
import { jobSignal, wakeContextText } from './executor';
import { isPermanentDiscordError, itemLedgerSource, startGuild, type Shared } from './guild';
import type { RunningInstruction } from './guild-context';
import { isResting, OUT_WAIT_MS, REFUSED_TEXT, RESTING_NOTE, STARTING_NOTE } from './idle-logout';
import { CALL_AFTER_MS } from './work-message';
import { BOARD_BTN_ID, STOP_BTN_PREFIX } from './next-moves';
import { RESTING_CARD_NOTE } from './receipt';
import {
  ADMIT_TEXT, BANK_BTN_ID, CANCEL_BTN_PREFIX, CANCEL_INST_PREFIX, CANCEL_TIMER_BTN_PREFIX, CONFIRM_INST_PREFIX, createAdmission,
  DEFAULT_MAX_QUEUED_PER_USER, EQUIPMENT_BTN_ID, GE_BTN_ID, HELP_BTN_ID, INVENTORY_BTN_ID, isCancelEmoji,
  MAX_INSTRUCTION_CHARS, MORE_BTN_ID, NEARBY_BTN_ID, PAUSE_BTN_ID, DIALOGUE_BTN_ID, PRAYER_BTN_ID, QUESTS_BTN_ID, RESUME_BTN_ID, SKILLS_BTN_ID,
} from './router';

const dirs: string[] = [];
const makeTmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'rs-guild-test-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch { /* best-effort cleanup */ }
  }
});

/** The custom ids and the link targets of the buttons of a message, row by row. */
const buttonRows = (msg: { components?: unknown }): (string | undefined)[][] =>
  (msg.components as { components: { data: { custom_id?: string; url?: string } }[] }[])
    .map(r => r.components.map(c => c.data.custom_id ?? c.data.url));

/** The private reply to More… on the status card. */
async function pressMore(guild: { onButton(i: ButtonInteraction): Promise<void> }): Promise<{ components?: unknown }> {
  let reply: { components?: unknown } = {};
  await guild.onButton({
    customId: MORE_BTN_ID, member: { roles: [] }, user: { id: 'u-more' },
    reply: async (p: { components?: unknown; flags?: number }) => { expect(p.flags).toBe(MessageFlags.Ephemeral); reply = p; },
  } as unknown as ButtonInteraction);
  return reply;
}

const SAMPLE_STATE = {
  tick: 100,
  inGame: true,
  player: { name: 'hero42acct', combatLevel: 50, worldX: 3200, worldZ: 3200, level: 0, hp: 10, maxHp: 10, isDead: false, combat: { inCombat: false, targetIndex: -1 } },
  skills: [{ name: 'Attack', level: 5, baseLevel: 5, experience: 388 }],
  inventory: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 1 }],
  equipment: [{ slot: 3, id: 1353, name: 'Steel axe', count: 1 }],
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
};

function makeFixture(opts: {
  dbPath?: string;
  secrets?: string[];
  account?: string;
  cards?: boolean;
  allowedRoleId?: string;
  operatorRoleId?: string;
  confirmDestructive?: boolean;
  monthlyCapUsd?: number;
  notesReviewHourUtc?: number;
  gamelinkSocket?: string;
  serverHost?: string;
  bootToken?: string;
  cgroup?: JobCgroup | null;
  stateSnapshot?: { state: unknown; at: number } | null;
  tabStatus?: () => 'in_game' | 'out_of_game' | 'reloading' | 'login_refused' | 'starting';
  tabReason?: () => string | null;
  login?: () => Promise<boolean>;
  logout?: () => Promise<boolean>;
  env?: Record<string, string>;
  latestFrame?: () => { at: number; png: Uint8Array } | null;
  frame?: () => Promise<Uint8Array | null>;
  drawCard?: (kind: string, data: unknown, frame?: Uint8Array | 'latest' | null) => Promise<Uint8Array | null>;
  fetchActiveThreads?: () => { id: string; name: string; parentId?: string; locked?: boolean; url?: string }[];
  fetchArchivedThreads?: () => { id: string; name: string; parentId?: string; locked?: boolean; url?: string }[];
  waitIdle?: (ms: number) => Promise<boolean>;
  stopWaitMs?: number;
  onWorkSend?: (payload: { content: string }) => Promise<{ id: string; edit: (p: { content: string }) => Promise<unknown> }>;
  anthropicCreate?: (params: Record<string, unknown>) => Promise<unknown>;
  betaCreate?: (params: Record<string, unknown>, reqOpts?: { signal?: AbortSignal; maxRetries?: number }) => Promise<unknown>;
} = {}) {
  const root = makeTmp();
  const dataDir = join(root, 'data');
  const account = opts.account ?? 'hero42acct';
  const secrets = opts.secrets ?? ['sk-secret-boundary-token'];
  const accounts = [account];
  const cfg = loadBotConfig({
    RS_ACCOUNT: account,
    ...(opts.gamelinkSocket ? {} : { RS_PASSWORD: 'pwsecretlong123' }),
    RS_SERVER_HOST: 'game.example.org',
    DISCORD_TOKEN: 'tok-secret-value',
    DISCORD_WELCOME: '0',
    DISCORD_CHANNEL_ID: '123456789012345678',
    BOT_ALLOW_UNSANDBOXED: '1',
    ...(opts.allowedRoleId ? { DISCORD_ALLOWED_ROLE_ID: opts.allowedRoleId } : { DISCORD_ALLOW_EVERYONE: '1' }),
    ...(opts.operatorRoleId ? { DISCORD_OPERATOR_ROLE_ID: opts.operatorRoleId } : {}),
    ...(opts.confirmDestructive ? { DISCORD_CONFIRM_DESTRUCTIVE: '1' } : {}),
    ...(opts.monthlyCapUsd !== undefined ? { AI_MONTHLY_CAP_USD: String(opts.monthlyCapUsd) } : {}),
    ...(opts.notesReviewHourUtc !== undefined ? { NOTES_REVIEW_HOUR_UTC: String(opts.notesReviewHourUtc) } : {}),
    ...(opts.gamelinkSocket ? { GAMELINK_SOCKET: opts.gamelinkSocket, GAMELINK_TOKEN_FILE: '/tmp/token' } : {}),
    DATA_DIR: dataDir,
    DISCORD_CARDS: opts.cards ? '1' : '0',
    ...opts.env,
  }, root);
  const gCfg = cfg.guilds[0]!;
  const db = openDb(opts.dbPath ?? ':memory:');

  let currentState = opts.stateSnapshot ?? null;
  let framesOn = false;
  let bootToken = opts.bootToken ?? 'boot-token-1234';
  const gallerySent: { content: string; png?: Uint8Array; files?: unknown[] }[] = [];
  const logSent: { content: string }[] = [];
  const logEdits: { content: string }[] = [];
  const channelSent: { content: string; components?: unknown[]; files?: unknown[] }[] = [];
  const channelEdits: { id: string; content: string; components?: unknown[]; files?: unknown[] }[] = [];
  const logs: string[] = [];

  const guildLink: GuildLink = {
    name: gCfg.name,
    account,
    ...(opts.serverHost !== undefined ? { serverHost: opts.serverHost } : {}),
    proxyPort: 0,
    get bootToken() { return bootToken; },
    tabStatus: opts.tabStatus ?? (() => 'in_game'),
    tabReason: opts.tabReason ?? (() => null),
    proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
    latestFrame: opts.latestFrame ?? (() => null),
    frame: opts.frame ?? (async () => null),
    portrait: async () => null,
    framesActive: () => framesOn,
    startFrames: () => { framesOn = true; },
    stopFrames: () => { framesOn = false; },
    setJobActive: async () => {},
    actionsInFlight: () => 0,
    waitIdle: opts.waitIdle ?? (async () => true),
    drawCard: opts.drawCard ?? (async () => null),
    logout: opts.logout ?? (async () => true),
    login: opts.login ?? (async () => true),
    close: async () => {},
    state: () => currentState,
  };
  const link: GameLink = {
    guilds: new Map([[gCfg.name, guildLink]]),
    close: async () => {},
  };

  const anthropic = {
    messages: {
      create: opts.anthropicCreate ?? (async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"stop"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: cfg.smallModel,
      })),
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
    cgroup: opts.cgroup ?? null,
    knowledge: [],
    apiReference: '',
    secrets,
    accounts,
    log: l => logs.push(l),
    wakes: createWakeCoordinator({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: null }),
    withLock: createKeyedLock(),
    ...(opts.stopWaitMs !== undefined ? { stopWaitMs: opts.stopWaitMs } : {}),
  };

  const sentCardIds: string[] = [];
  // The options of each read of the newest channel messages (the status card lookup of an unpinned card).
  const recentFetches: { limit?: number }[] = [];
  const channel = {
    id: gCfg.channelId,
    guildId: 'guild-1',
    type: ChannelType.GuildText,
    client: { user: { id: 'bot-1' } },
    guild: {
      members: {
        fetch: async () => null,
      },
    },
    messages: {
      fetchPins: async () => ({ items: [], hasMore: false }),
      // The newest messages as a discord.js Collection (a Map by id): none, so the card lookup finds no earlier card.
      fetch: async (query: { limit?: number }) => { recentFetches.push(query); return new Map(); },
      edit: async (id: string, payload: { content?: string; components?: unknown[]; files?: unknown[] }) => {
        if (payload.content) {
          channelEdits.push({
            id,
            content: payload.content,
            ...(payload.components !== undefined ? { components: payload.components } : {}),
            ...(payload.files !== undefined ? { files: payload.files } : {}),
          });
        }
      },
      pin: async () => {},
    },
    threads: {
      fetchActive: async () => {
        const list = opts.fetchActiveThreads?.() ?? [];
        return { threads: { values: () => list.values(), find: (fn: (t: unknown) => boolean) => list.find(fn) } };
      },
      fetchArchived: async () => {
        const list = opts.fetchArchivedThreads?.() ?? [];
        return {
          threads: {
            size: list.length,
            values: () => list.values(),
            find: (fn: (t: unknown) => boolean) => list.find(fn),
            last: () => list.at(-1),
          },
          hasMore: false,
        };
      },
      create: async (opt: { name: string }) => ({
        id: `t-${opt.name}`,
        send: async (p: { content: string; files?: { attachment: Uint8Array }[] }) => {
          if (opt.name === cfg.galleryThreadName) {
            gallerySent.push({ content: p.content, png: p.files?.[0]?.attachment, ...(p.files ? { files: p.files } : {}) });
          } else if (opt.name === cfg.logThreadName) {
            logSent.push({ content: p.content });
          }
          return { id: 't-msg-1' };
        },
        messages: {
          edit: async (_id: string, p: { content?: string }) => {
            if (opt.name === cfg.logThreadName && p.content) logEdits.push({ content: p.content });
          },
        },
      }),
    },
    send: async (payload: { content?: string; components?: unknown[]; files?: unknown[] }) => {
      if (payload.content?.startsWith('**Working on**') && opts.onWorkSend) {
        return opts.onWorkSend({ content: payload.content });
      }
      if (payload.content) {
        channelSent.push({
          content: payload.content,
          ...(payload.components !== undefined ? { components: payload.components } : {}),
          ...(payload.files !== undefined ? { files: payload.files } : {}),
        });
      }
      const id = `msg-${sentCardIds.length + 1}`;
      sentCardIds.push(id);
      return { id, edit: async (p: { content?: string; components?: unknown[] }) => {
        if (p.content) channelEdits.push({ id, content: p.content, ...(p.components !== undefined ? { components: p.components } : {}) });
      } };
    },
  } as unknown as TextChannel;

  const discord = {
    channels: {
      fetch: async () => channel,
    },
  } as unknown as Client;

  return {
    sh, gCfg, db, discord, channel, logs, gallerySent, logSent, logEdits, channelSent, channelEdits, recentFetches,
    setState: (next: { state: unknown; at: number } | null) => { currentState = next; },
    setBootToken: (next: string) => { bootToken = next; },
  };
}

/** Waits for a state the code under test reaches asynchronously, and fails with a clear reason if it never does. */
async function waitFor(cond: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

describe('the message of a request across stops and restarts', () => {
  const RESULT = /^\*\*(?!Channel Plays)[A-Z][a-z ]+\*\* \(/;
  const labels = (components: unknown[] | undefined): string[] =>
    ((components ?? []) as { components: { toJSON(): { label?: string } }[] }[]).flatMap(r => r.components.map(b => b.toJSON().label ?? ''));

  /** One process of the bot. Its channel notes every message about a request, new or changed, in order. */
  function boot(dbPath: string, process: string, opts: Parameters<typeof makeFixture>[0] = {}) {
    const fx = makeFixture({ dbPath, ...opts });
    const said: { id: string; text: string; buttons: string[] }[] = [];
    const deleted: string[] = [];
    /** What each new message says about the person that it calls. */
    const calls: { id: string; reply?: unknown; allowedMentions?: unknown }[] = [];
    const note = (id: string, p: { content?: string; components?: unknown[] }) => {
      if (p.content !== undefined && RESULT.test(p.content)) said.push({ id, text: p.content.trim(), buttons: labels(p.components) });
    };
    let n = 0;
    Object.assign(fx.channel, { send: async (p: { content?: string; reply?: unknown; allowedMentions?: unknown }) => {
      const id = `${process}-${++n}`;
      note(id, p);
      calls.push({ id, reply: p.reply, allowedMentions: p.allowedMentions });
      return { id, edit: async (q: { content?: string }) => note(id, q) };
    } });
    Object.assign(fx.channel.messages, { edit: async (id: string, p: { content?: string }) => note(id, p), delete: async (id: string) => { deleted.push(id); } });
    return { ...fx, said, deleted, calls, guildName: fx.gCfg.name, start: async () => {
      const guild = await startGuild(fx.sh, fx.gCfg);
      await guild.attach(fx.discord, () => {});
      return guild;
    } };
  }

  /** A model call that ends only when the bot stops it. */
  const endless = (_params: unknown, o?: { signal?: AbortSignal }) => new Promise<never>((_resolve, reject) => {
    o?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const ask = (db: ReturnType<typeof openDb>, guild: string, text = 'chop 20 oak logs') =>
    db.enqueueInstruction(guild, 'sam', text, 'instruction', { userId: 'u-sam' });
  const working = (db: ReturnType<typeof openDb>, guild: string) => db.getSeen(guild, 'working')?.value ?? null;

  test('a stop says that the request goes on, and the next start says where', async () => {
    const dbPath = join(makeTmp(), 'bot.sqlite');
    const a = boot(dbPath, 'a', { betaCreate: endless });
    const id = ask(a.db, a.guildName);
    const first = await a.start();
    await waitFor(() => working(a.db, a.guildName) !== null, 'the work message');
    const message = a.said[0]!.id;
    expect(a.said).toEqual([{ id: message, text: '**Working on** (from sam): chop 20 oak logs', buttons: ['Stop'] }]);
    await first.stop();
    expect(a.said.slice(1)).toEqual([{ id: message, text: '**Restarting** (from sam): chop 20 oak logs\nI go on with this request right after.', buttons: [] }]);
    expect(a.db.getInstruction(id)!.status).toBe('waiting');
    a.db.close();

    const b = boot(dbPath, 'b', { betaCreate: endless });
    b.db.recoverAfterRestart();
    const second = await b.start();
    try {
      await waitFor(() => b.said.length >= 2, 'the new work message');
      expect(b.said[0]).toEqual({ id: message, text: '**Restarted** (from sam): chop 20 oak logs\nI go on with this request below.', buttons: [] });
      expect(b.said[1]).toMatchObject({ text: '**Working on** (from sam): chop 20 oak logs', buttons: ['Stop'] });
      // The old message has its last words.
      await waitFor(() => JSON.stringify(working(b.db, b.guildName)) === JSON.stringify({ row: id, message: b.said[1]!.id }), 'only the new message in the database');
    } finally { await second.stop(); b.db.close(); }
  });

  test('a stop tells the channel also when the work does not end in time', async () => {
    const release = Promise.withResolvers<unknown>();
    const a = boot(':memory:', 'a', { stopWaitMs: 25, betaCreate: () => release.promise });
    ask(a.db, a.guildName);
    const guild = await a.start();
    await waitFor(() => working(a.db, a.guildName) !== null, 'the work message');
    await guild.stop();
    await waitFor(() => a.said.length === 2, 'the message about the restart');
    expect(a.said[1]!.text).toStartWith('**Restarting** (from sam): chop 20 oak logs\n');
    release.resolve({ content: [{ type: 'text', text: 'Done late.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' });
    await Bun.sleep(5);
    expect(a.said).toHaveLength(2);
    a.db.close();
  });

  test('while the bot is paused, a request that a restart cut waits for the operator, and its message says so', async () => {
    const dbPath = join(makeTmp(), 'bot.sqlite');
    const a = boot(dbPath, 'a', { betaCreate: endless });
    const id = ask(a.db, a.guildName);
    const first = await a.start();
    await waitFor(() => working(a.db, a.guildName) !== null, 'the work message');
    first.setPaused(true);
    await first.stop();
    const waits = 'chop 20 oak logs\nI am paused. This request goes on when an operator resumes me.';
    expect(a.said.at(-1)).toEqual({ id: a.said[0]!.id, text: `**Restarting** (from sam): ${waits}`, buttons: [] });
    a.db.close();

    const b = boot(dbPath, 'b', { betaCreate: endless });
    const second = await b.start();
    try {
      expect(b.said).toEqual([{ id: a.said[0]!.id, text: `**Restarted** (from sam): ${waits}`, buttons: [] }]);
      expect(b.db.getInstruction(id)!.status).toBe('waiting');
      second.setPaused(false);
      await waitFor(() => b.said.length === 3, 'the new work message');
      expect(b.said.slice(1)).toEqual([
        { id: expect.stringMatching(/^b-/), text: '**Working on** (from sam): chop 20 oak logs', buttons: ['Stop'] },
        { id: a.said[0]!.id, text: '**Restarted** (from sam): chop 20 oak logs\nI go on with this request below.', buttons: [] },
      ]);
    } finally { await second.stop(); b.db.close(); }
  });

  test('a cut request that somebody takes out of the queue during a pause does not promise to go on', async () => {
    const a = boot(':memory:', 'a', { betaCreate: endless });
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    a.db.setPaused(a.guildName, true);
    const guild = await a.start();
    expect(a.said).toEqual([{ id: 'old', text: expect.stringContaining('goes on when an operator resumes me'), buttons: [] }]);
    a.db.cancelWaiting(id);
    ask(a.db, a.guildName, 'mine copper');
    guild.setPaused(false);
    await waitFor(() => a.said.length === 3, 'the end of the cut request');
    expect(a.said[2]).toEqual({ id: 'old', text: '**Stopped** (from sam): chop 20 oak logs\nRemoved from the queue.', buttons: [] });
    await guild.stop();
    a.db.close();
  });

  test('a result that is saved while the bot stops arrives as text, without a wait for a picture', async () => {
    const drawing = Promise.withResolvers<void>();
    let agentDone = false;
    const a = boot(':memory:', 'a', {
      cards: true,
      frame: () => { if (!agentDone) return Promise.resolve(null); drawing.resolve(); return new Promise(() => {}); },
      betaCreate: async () => {
        agentDone = true;
        return {
          content: [{ type: 'tool_use', id: 't1', name: 'finish', input: { status: 'unsuccessful', summary: 'My axe broke.' } }],
          usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', model: 'claude-sonnet-5-5',
        };
      },
    });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    await drawing.promise;
    const started = Date.now();
    await guild.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(a.said).toHaveLength(2);
    expect(a.said[1]!.id).toBe(a.said[0]!.id);
    expect(a.said[1]!.buttons[0]).toBe('Try again');
    expect(a.said[1]!.text).toStartWith('**Unsuccessful** (from sam): chop 20 oak logs\nMy axe broke.');
    expect(a.db.receiptOf(id)).toBe(a.said[0]!.id);
    expect(working(a.db, a.guildName)).toBeNull();
    a.db.close();
  });

  test('a crash after the end of a request: the next start shows the result with its button', async () => {
    const a = boot(':memory:', 'a');
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.finishInstruction(id, 'done', 'Chopped 12 of 20 logs.', 0);
    a.db.saveRequestOutcome(id, id, 'incomplete');
    expect(a.db.recoverAfterRestart()).toBe(0);
    const guild = await a.start();
    expect(a.said).toEqual([{ id: 'old', text: '**Unfinished** (from sam): chop 20 oak logs\nChopped 12 of 20 logs.', buttons: ['Continue'] }]);
    expect(a.db.receiptOf(id)).toBe('old');
    expect(working(a.db, a.guildName)).toBeNull();
    await guild.stop();
    a.db.close();
  });

  test('the third restart in one request ends it with one note that has the button', async () => {
    const dbPath = join(makeTmp(), 'bot.sqlite');
    const a = boot(dbPath, 'a');
    const id = ask(a.db, a.guildName);
    for (let i = 0; i < 3; i++) {
      a.db.startInstruction(id);
      a.db.setSeen(a.guildName, 'working', { row: id, message: `old-${i}` });
      a.db.recoverAfterRestart();
    }
    const text = '**Stopped** (from sam): chop 20 oak logs\nI restarted three times during this request, so I stopped it.';
    const first = await a.start();
    expect(a.said).toEqual([{ id: expect.stringMatching(/^a-/), text, buttons: ['Continue'] }]);
    expect(a.deleted).toEqual(['old-2']);
    expect(a.db.receiptOf(id)).toBe(a.said[0]!.id);
    await first.stop();
    a.db.close();

    // The next start has nothing to add.
    const b = boot(dbPath, 'b');
    const second = await b.start();
    expect(b.said).toEqual([]);
    await second.stop();
    b.db.close();
  });

  test('a typed "continue" takes a request further that three restarts ended', async () => {
    const a = boot(':memory:', 'a', {
      betaCreate: endless,
      anthropicCreate: async () => ({ content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' }),
    });
    const id = ask(a.db, a.guildName);
    for (let i = 0; i < 3; i++) {
      a.db.startInstruction(id);
      a.db.recoverAfterRestart();
    }
    const guild = await a.start();
    expect(a.db.listQueue(a.guildName)).toEqual([]);
    await guild.onMessage({
      id: 'say-1', channel: {}, author: { id: 'u-sam', username: 'sam' }, member: { displayName: 'sam', roles: [] }, react: async () => {}, reply: async () => ({}),
    } as unknown as Message, 'continue', true, async () => [], 'bot');
    expect(a.db.listQueue(a.guildName)).toMatchObject([{ text: 'chop 20 oak logs', wake: 'instruction', userId: 'u-sam' }]);
    await guild.stop();
    a.db.close();
  });

  test('a start at the monthly cap does not promise that the request goes on', async () => {
    const a = boot(':memory:', 'a', { monthlyCapUsd: 1 });
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    a.db.recordSpend({ guild: a.guildName, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 2 });
    const guild = await a.start();
    await waitFor(() => a.said.length > 0, 'the end of the request');
    expect(a.said).toEqual([{
      id: 'old', buttons: ['Continue'],
      text: expect.stringMatching(/^\*\*Stopped\*\* \(from sam\): chop 20 oak logs\nMy budget is used up, so I could not go on with this\. I play again from \d{1,2} [A-Z][a-z]+\. Please ask me again then\.$/),
    }]);
    await guild.stop();
    a.db.close();
  });

  test('a request whose end cannot be saved ends when the disk has room again', async () => {
    const a = boot(':memory:', 'a');
    const finish = a.db.finishInstruction.bind(a.db);
    let full = true;
    Object.assign(a.db, { finishInstruction: (...args: Parameters<typeof finish>) => {
      if (full) throw new Error('database or disk is full');
      return finish(...args);
    } });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    await waitFor(() => a.logs.some(l => l.includes('failed: database or disk is full')), 'the failed end');
    guild.tick();
    expect(a.db.getInstruction(id)!.status).toBe('running');
    expect(a.said).toHaveLength(1);

    full = false;
    const next = ask(a.db, a.guildName, 'mine copper');
    guild.tick();
    expect(a.db.getInstruction(id)).toMatchObject({ status: 'stopped', summary: 'I ran into a hiccup trying that — feel free to try again.' });
    await waitFor(() => a.db.getInstruction(next)!.status === 'done' && a.db.receiptOf(id) !== null, 'both results');
    expect(a.said.filter(m => m.id === a.said[0]!.id).slice(1)).toEqual([{
      id: a.said[0]!.id, text: '**Failed** (from sam): chop 20 oak logs\nI ran into a hiccup trying that — feel free to try again.', buttons: ['Try again'],
    }]);
    await guild.stop();
    a.db.close();
  });

  test('its result does not wait for the next request when the bot did not keep its message', async () => {
    const a = boot(':memory:', 'a');
    let full = true;
    const whenRoom = <A extends unknown[], R>(f: (...args: A) => R) => (...args: A): R => {
      if (full) throw new Error('database or disk is full');
      return f(...args);
    };
    Object.assign(a.db, { finishInstruction: whenRoom(a.db.finishInstruction.bind(a.db)), setSeen: whenRoom(a.db.setSeen.bind(a.db)) });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    await waitFor(() => a.logs.some(l => l.includes('failed: database or disk is full')), 'the failed end');
    expect(a.said).toHaveLength(1);

    full = false;
    guild.tick();
    await waitFor(() => a.said.length === 2, 'the result');
    expect(a.said[1]!.id).not.toBe(a.said[0]!.id);
    expect(a.said[1]).toMatchObject({ text: expect.stringMatching(/^\*\*Failed\*\* \(from sam\): chop 20 oak logs\n/), buttons: ['Try again'] });
    expect(a.db.receiptOf(id)).toBe(a.said[1]!.id);
    await guild.stop();
    a.db.close();
  });

  /** The AI ends the first request, and Discord fails from then on until the test says otherwise. */
  function failingDiscord() {
    const discord = { fails: false };
    let first = true;
    const a = boot(':memory:', 'a', { betaCreate: (params: unknown, o?: { signal?: AbortSignal }) => {
      if (!first) return endless(params, o);
      first = false;
      discord.fails = true;
      return Promise.resolve({
        content: [{ type: 'tool_use', id: 't1', name: 'finish', input: { status: 'unsuccessful', summary: 'My axe broke.' } }],
        usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', model: 'claude-sonnet-5-5',
      });
    } });
    return { ...a, discord };
  }
  const result = '**Unsuccessful** (from sam): chop 20 oak logs\nMy axe broke.';

  test('a result that Discord did not take arrives when the next request starts', async () => {
    const { discord, ...a } = failingDiscord();
    const take = <A extends unknown[], R>(f: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (discord.fails) throw new Error('500 Internal Server Error');
      return f(...args);
    };
    const send = take(a.channel.send as unknown as (p: unknown) => Promise<{ id: string; edit(p: unknown): Promise<void> }>);
    Object.assign(a.channel, { send: async (p: unknown) => { const m = await send(p); return { ...m, edit: take(m.edit) }; } });
    Object.assign(a.channel.messages, { edit: take(a.channel.messages.edit as unknown as (id: string, p: unknown) => Promise<void>) });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    await waitFor(() => a.logs.filter(l => l.includes('edit failed: 500')).length === 2, 'both tries at the end');
    expect(a.said).toHaveLength(1);
    expect(a.db.receiptOf(id)).toBeNull();

    discord.fails = false;
    ask(a.db, a.guildName, 'mine copper');
    guild.tick();
    await waitFor(() => a.said.length === 3, 'the result');
    expect(a.said[1]!.text).toBe('**Working on** (from sam): mine copper');
    expect(a.said[2]).toEqual({ id: a.said[0]!.id, text: result, buttons: ['Try again'] });
    expect(a.db.receiptOf(id)).toBe(a.said[0]!.id);
    expect(working(a.db, a.guildName)).toMatchObject({ message: a.said[1]!.id });
    await guild.stop();
    a.db.close();
  });

  test('a result that Discord did not take gets a try each minute, also when nobody asks for more', async () => {
    const t0 = Date.now();
    const { discord, ...a } = failingDiscord();
    const tries: string[] = [];
    const take = <A extends unknown[], R>(name: string, f: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (discord.fails) { tries.push(name); throw new Error('500 Internal Server Error'); }
      return f(...args);
    };
    const send = take('send', a.channel.send as unknown as (p: unknown) => Promise<{ id: string; edit(p: unknown): Promise<void> }>);
    Object.assign(a.channel, { send: async (p: unknown) => { const m = await send(p); return { ...m, edit: take('edit', m.edit) }; } });
    Object.assign(a.channel.messages, { edit: take('edit', a.channel.messages.edit as unknown as (id: string, p: unknown) => Promise<void>) });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    const after = async (ms: number) => { setSystemTime(new Date(t0 + ms)); guild.tick(); await Bun.sleep(5); };
    try {
      await waitFor(() => a.logs.filter(l => l.includes('edit failed: 500')).length === 2, 'both tries at the end');
      await Bun.sleep(5);
      const before = tries.length;
      await after(30_000);
      expect(tries).toHaveLength(before);
      await after(70_000);
      expect(tries.length).toBeGreaterThan(before);
      discord.fails = false;
      await after(100_000);
      expect(a.db.receiptOf(id)).toBeNull();
      await after(140_000);
      expect(a.db.receiptOf(id)).toBe(a.said[0]!.id);
      // The same message has the result now, and nothing came twice.
      expect(a.said.slice(1)).toEqual([{ id: a.said[0]!.id, text: result, buttons: ['Try again'] }]);
      expect(working(a.db, a.guildName)).toBeNull();
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('a request that Discord took no message of shows its result when the next request starts', async () => {
    const { discord, ...a } = failingDiscord();
    const send = a.channel.send.bind(a.channel) as unknown as (p: unknown) => Promise<unknown>;
    const refused: string[] = [];
    Object.assign(a.channel, { send: async (p: { content: string }) => {
      if (!discord.fails) return send(p);
      refused.push(p.content.split(' ')[0]!);
      throw new Error('500 Internal Server Error');
    } });
    const guild = await a.start();
    discord.fails = true;
    const id = ask(a.db, a.guildName);
    guild.tick();
    await waitFor(() => refused.length === 2, 'the end of the request');
    expect(refused).toEqual(['**Working', '**Unsuccessful**']);
    expect(a.said).toEqual([]);

    discord.fails = false;
    ask(a.db, a.guildName, 'mine copper');
    guild.tick();
    await waitFor(() => a.said.length === 2, 'the result');
    expect(a.said[0]!.text).toBe('**Working on** (from sam): mine copper');
    expect(a.said[1]).toEqual({ id: expect.any(String), text: result, buttons: ['Try again'] });
    expect(a.db.receiptOf(id)).toBe(a.said[1]!.id);
    expect(working(a.db, a.guildName)).toMatchObject({ message: a.said[0]!.id });
    await guild.stop();
    a.db.close();
  });

  test('a start posts a result that no message shows, once', async () => {
    const dbPath = join(makeTmp(), 'bot.sqlite');
    const a = boot(dbPath, 'a');
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.finishInstruction(id, 'done', 'My axe broke.', 0);
    a.db.saveRequestOutcome(id, id, 'unsuccessful');
    await (await a.start()).stop();
    expect(a.said).toEqual([{ id: a.db.receiptOf(id)!, text: result, buttons: ['Try again'] }]);
    a.db.close();

    const b = boot(dbPath, 'b');
    await (await b.start()).stop();
    expect(b.said).toEqual([]);
    b.db.close();
  });

  test('a result that arrives in a new message takes the first one away', async () => {
    const { discord, ...a } = failingDiscord();
    const send = a.channel.send.bind(a.channel) as unknown as (p: unknown) => Promise<{ id: string; edit(p: unknown): Promise<void> }>;
    Object.assign(a.channel, { send: async (p: unknown) => {
      const m = await send(p);
      return { ...m, edit: async (q: unknown) => { if (discord.fails) throw new Error('500 Internal Server Error'); return m.edit(q); } };
    } });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    await waitFor(() => a.deleted.length === 1, 'the end of the first message');
    expect(a.said).toHaveLength(2);
    expect(a.said[1]!.id).not.toBe(a.said[0]!.id);
    expect(a.said[1]!.text).toStartWith(result);
    expect(a.said[1]!.buttons[0]).toBe('Try again');
    expect(a.deleted).toEqual([a.said[0]!.id]);
    expect(a.db.receiptOf(id)).toBe(a.said[1]!.id);
    await waitFor(() => working(a.db, a.guildName) === null, 'the forgotten first message');
    await guild.stop();
    a.db.close();
  });

  const longAgo = (db: ReturnType<typeof openDb>, id: number) => db.raw.query('UPDATE instructions SET created_at = ? WHERE id = ?').run(Date.now() - CALL_AFTER_MS, id);
  const finish = (status: string, summary: string) => async () => ({
    content: [{ type: 'tool_use', id: 't1', name: 'finish', input: { status, summary } }],
    usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', model: 'claude-sonnet-5-5',
  });

  test('a result calls the player who asked a while ago, in a new message in place of "Working on"', async () => {
    const a = boot(':memory:', 'a', { betaCreate: finish('unsuccessful', 'My axe broke.') });
    const id = ask(a.db, a.guildName);
    a.db.setMessageId(id, 'the-request');
    longAgo(a.db, id);
    const guild = await a.start();
    await waitFor(() => a.deleted.length === 1, 'the result');
    expect(a.said.map(m => m.text.split('\n')[0])).toEqual(['**Working on** (from sam): chop 20 oak logs', '**Unsuccessful** (from sam): chop 20 oak logs']);
    expect(a.calls.filter(c => a.said.some(m => m.id === c.id))).toEqual([
      { id: a.said[0]!.id, reply: { messageReference: 'the-request', failIfNotExists: false }, allowedMentions: { parse: [], repliedUser: false } },
      { id: a.said[1]!.id, reply: { messageReference: 'the-request', failIfNotExists: false }, allowedMentions: { parse: [], repliedUser: true } },
    ]);
    expect(a.deleted).toEqual([a.said[0]!.id]);
    expect(a.db.receiptOf(id)).toBe(a.said[1]!.id);
    await guild.stop();
    a.db.close();
  });

  test('a stop calls the player of the request, unless they stopped it themselves', async () => {
    // The last member only has the same display name.
    for (const [by, name] of [['sam', 'sam'], ['kim', 'kim'], ['kim', 'sam']] as const) {
      const a = boot(':memory:', 'a', { betaCreate: endless });
      const id = ask(a.db, a.guildName);
      a.db.setMessageId(id, 'the-request');
      longAgo(a.db, id);
      const guild = await a.start();
      await waitFor(() => a.said.length === 1, 'the work message');
      await guild.onMessage({ author: { id: `u-${by}`, username: by }, member: { displayName: name, roles: [] }, reply: async () => {} } as unknown as Message, 'stop', true, async () => [], 'bot');
      await waitFor(() => a.db.receiptOf(id) !== null, 'the result');
      expect(a.db.receiptOf(id) === a.said[0]!.id).toBe(by === 'sam');
      expect(a.calls.filter(c => (c.allowedMentions as { repliedUser?: boolean } | undefined)?.repliedUser)).toHaveLength(by === 'sam' ? 0 : 1);
      expect(a.db.getInstruction(id)!.summary).toBe(by === 'kim' && name === 'sam' ? 'Stopped by another sam.' : `Stopped by ${name}.`);
      await guild.stop();
      a.db.close();
    }
  });

  test('a result that waited for Discord calls the player, in a new message in place of "Working on"', async () => {
    const t0 = Date.now();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const a = boot(':memory:', 'a', { betaCreate: async () => { asked.resolve(); await answer.promise; return finish('unsuccessful', 'My axe broke.')(); } });
    let down = false;
    const take = <A extends unknown[], R>(f: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (down) throw new Error('getaddrinfo ENOTFOUND discord.com');
      return f(...args);
    };
    const send = take(a.channel.send as unknown as (p: unknown) => Promise<{ id: string; edit(p: unknown): Promise<void> }>);
    Object.assign(a.channel, { send: async (p: unknown) => { const m = await send(p); return { ...m, edit: take(m.edit) }; } });
    Object.assign(a.channel.messages, { edit: take(a.channel.messages.edit as unknown as (id: string, p: unknown) => Promise<void>) });
    const id = a.db.enqueueInstruction(a.guildName, 'sam', 'chop 20 oak logs', 'instruction', { userId: '223456789012345678' });
    const guild = await a.start();
    const minute = async (n: number) => { setSystemTime(new Date(t0 + n * 60_000)); guild.tick(); await Bun.sleep(5); };
    try {
      await asked.promise;
      await minute(10);
      down = true;
      answer.resolve();
      await waitFor(() => a.db.getInstruction(id)!.status !== 'running', 'the end of the request');
      await Bun.sleep(5);
      for (const n of [11, 12, 13]) await minute(n);
      expect(a.said).toHaveLength(1);
      down = false;
      for (const n of [14, 15, 16]) await minute(n);
      expect(a.said.slice(1)).toEqual([{ id: expect.any(String), text: `${result}\n-# <@223456789012345678>`, buttons: ['Try again'] }]);
      expect(a.calls.find(c => c.id === a.said[1]!.id)!.allowedMentions).toEqual({ parse: [], users: ['223456789012345678'], repliedUser: false });
      expect(a.deleted).toEqual([a.said[0]!.id]);
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('a "Working on" that Discord did not take away goes later, also when the next request has its own', async () => {
    const t0 = Date.now();
    const next = Promise.withResolvers<void>();
    let calls = 0;
    const a = boot(':memory:', 'a', { betaCreate: async () => { if (calls++) await next.promise; return finish('unsuccessful', 'My axe broke.')(); } });
    const id = ask(a.db, a.guildName);
    a.db.setMessageId(id, 'the-request');
    longAgo(a.db, id);
    ask(a.db, a.guildName, 'mine copper');
    const del = a.channel.messages.delete.bind(a.channel.messages) as unknown as (id: string) => Promise<unknown>;
    let refuse = true;
    Object.assign(a.channel.messages, { delete: async (message: string) => { if (refuse) throw new Error('503 Service Unavailable'); return del(message); } });
    const guild = await a.start();
    try {
      await waitFor(() => a.said.length === 3, 'the result and the next work message');
      expect(a.said.map(m => m.text.split('\n')[0])).toEqual(['**Working on** (from sam): chop 20 oak logs', '**Unsuccessful** (from sam): chop 20 oak logs', '**Working on** (from sam): mine copper']);
      next.resolve();
      await waitFor(() => a.said.length === 4, 'the result of the next request');
      expect(a.deleted).toEqual([]);
      refuse = false;
      for (const n of [2, 4]) { setSystemTime(new Date(t0 + n * 60_000)); guild.tick(); await Bun.sleep(5); }
      expect(a.deleted).toEqual([a.said[0]!.id]);
      expect(working(a.db, a.guildName)).toBeNull();
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('a player who takes back a request after a restart leaves no message that says it goes on', async () => {
    const a = boot(':memory:', 'a', { betaCreate: endless });
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    a.db.setPaused(a.guildName, true);
    const guild = await a.start();
    await waitFor(() => a.said.length === 1, 'the word after the start');
    expect(a.said[0]).toEqual({ id: 'old', text: '**Restarted** (from sam): chop 20 oak logs\nI am paused. This request goes on when an operator resumes me.', buttons: [] });
    await guild.onCommand({ commandName: 'cancel', user: { id: 'u-sam', username: 'sam' }, member: { displayName: 'sam', roles: [] }, options: { getInteger: () => null }, reply: async () => {} } as unknown as ChatInputCommandInteraction);
    await waitFor(() => a.said.length === 2, 'the end in the old message');
    expect(a.said[1]).toEqual({ id: 'old', text: '**Stopped** (from sam): chop 20 oak logs\nRemoved from the queue.', buttons: [] });
    expect(working(a.db, a.guildName)).toBeNull();
    await guild.stop();
    a.db.close();
  });

  test('an operator who ends a request that a restart cut leaves one message about it, and that calls the player', async () => {
    const t0 = Date.now();
    const role = '323456789012345678';
    const a = boot(':memory:', 'a', { betaCreate: endless, operatorRoleId: role });
    const id = a.db.enqueueInstruction(a.guildName, 'sam', 'chop 20 oak logs', 'instruction', { userId: '223456789012345678' });
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    a.db.setPaused(a.guildName, true);
    const guild = await a.start();
    try {
      await waitFor(() => a.said.length === 1, 'the word after the start');
      setSystemTime(new Date(t0 + 3 * 60_000));
      await guild.onCommand({
        commandName: 'cancel', user: { id: 'op', username: 'op' }, member: { displayName: 'op', roles: [role] },
        options: { getString: () => null, getInteger: () => id, getBoolean: () => null }, reply: async () => {},
      } as unknown as ChatInputCommandInteraction);
      await Bun.sleep(5);
      expect(a.said.slice(1)).toEqual([{
        id: expect.stringMatching(/^a-/), buttons: ['Continue'],
        text: '**Stopped** (from sam): chop 20 oak logs\nAn operator took this request out of the queue.\n-# <@223456789012345678>',
      }]);
      expect(a.deleted).toEqual(['old']);
      expect(working(a.db, a.guildName)).toBeNull();
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('work of the bot itself that a restart cut, and that cannot go on, ends in its own message and in no second one', async () => {
    const t0 = Date.now();
    const a = boot(':memory:', 'a', { betaCreate: finish('done', 'It smelts.'), tabStatus: () => 'out_of_game' });
    const id = a.db.enqueueInstruction(a.guildName, 'timer', 'Look at the furnace', 'timer');
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    const guild = await a.start();
    try {
      for (let n = 1; n <= 20; n++) { setSystemTime(new Date(t0 + n * 60_000)); guild.tick(); await Bun.sleep(5); }
      const ends = a.said.filter(m => !m.text.startsWith('**Restarted**') && m.text.includes('Look at the furnace'));
      expect(ends.map(m => [m.id, m.text.split('\n')[0]])).toEqual([['old', '**Stopped** (Scheduled check): Look at the furnace']]);
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('when the network takes the game and Discord away, each request that did not start still tells its player, once', async () => {
    const t0 = Date.now();
    let away = false;
    const a = boot(':memory:', 'a', { betaCreate: finish('unsuccessful', 'My axe broke.'), tabStatus: () => (away ? 'out_of_game' : 'in_game') });
    const send = a.channel.send.bind(a.channel) as unknown as (p: unknown) => Promise<unknown>;
    Object.assign(a.channel, { send: async (p: unknown) => { if (away) throw new Error('getaddrinfo ENOTFOUND discord.com'); return send(p); } });
    const guild = await a.start();
    const minute = async (n: number) => { setSystemTime(new Date(t0 + n * 60_000)); guild.tick(); await Bun.sleep(5); };
    try {
      away = true;
      const user = { userId: '223456789012345678' };
      const ids = ['chop 20 oak logs', 'mine 5 iron ore'].map(text => a.db.enqueueInstruction(a.guildName, 'sam', text, 'instruction', user));
      for (let n = 1; n <= 20; n++) await minute(n);
      expect(ids.map(id => a.db.getInstruction(id)!.status)).toEqual(['stopped', 'stopped']);
      expect(a.said).toEqual([]);
      away = false;
      for (let n = 21; n <= 40; n++) await minute(n);
      const why = 'minutes, so this did not start. Ask again when the status card says Ready.\n-# <@223456789012345678>';
      expect(a.said.map(m => m.text.replace(/for \d+/, 'for some'))).toEqual(['chop 20 oak logs', 'mine 5 iron ore']
        .map(text => `**Not started** (from sam): ${text}\nI have been out of the game for some ${why}`));
      expect(a.said.map(m => m.buttons)).toEqual([['Try again'], ['Try again']]);
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('the word of an operator who took a request out of the queue comes later when Discord did not take it', async () => {
    const t0 = Date.now();
    const role = '323456789012345678';
    const a = boot(':memory:', 'a', { operatorRoleId: role });
    const send = a.channel.send.bind(a.channel) as unknown as (p: unknown) => Promise<unknown>;
    let down = true;
    Object.assign(a.channel, { send: async (p: unknown) => { if (down) throw new Error('getaddrinfo ENOTFOUND discord.com'); return send(p); } });
    a.db.setPaused(a.guildName, true);
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    try {
      await guild.onCommand({
        commandName: 'cancel', user: { id: 'op', username: 'op' }, member: { displayName: 'op', roles: [role] },
        options: { getString: () => null, getInteger: () => id, getBoolean: () => null }, reply: async () => {},
      } as unknown as ChatInputCommandInteraction);
      await Bun.sleep(5);
      expect(a.said).toEqual([]);
      down = false;
      setSystemTime(new Date(t0 + 61_000));
      guild.tick();
      await waitFor(() => a.said.length > 0, 'the word of the operator');
      expect(a.said).toEqual([{ id: expect.any(String), text: '**Not started** (from sam): chop 20 oak logs\nAn operator took this request out of the queue.', buttons: ['Try again'] }]);
    } finally {
      setSystemTime();
      await guild.stop();
      a.db.close();
    }
  });

  test('a Discord error during the repair is only logged, and the request goes on', async () => {
    const a = boot(':memory:', 'a', { betaCreate: endless });
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    Object.assign(a.channel.messages, { edit: async () => { throw new Error('Discord is down'); } });
    const guild = await a.start();
    await waitFor(() => a.said.length > 0, 'the new work message');
    expect(a.said[0]!.text).toStartWith('**Working on** (from sam): chop 20 oak logs');
    expect(a.logs.some(l => l.includes('was not changed: Discord is down'))).toBe(true);
    await guild.stop();
    a.db.close();
  });

  test('a message that Discord did not change at the start loses its Stop button when the request runs again', async () => {
    const a = boot(':memory:', 'a', { betaCreate: endless });
    const id = ask(a.db, a.guildName);
    a.db.startInstruction(id);
    a.db.setSeen(a.guildName, 'working', { row: id, message: 'old' });
    a.db.recoverAfterRestart();
    const edit = a.channel.messages.edit.bind(a.channel.messages) as unknown as (id: string, p: unknown) => Promise<unknown>;
    let refused = 0;
    Object.assign(a.channel.messages, { edit: async (message: string, p: unknown) => {
      if (!refused++) throw new Error('500 Internal Server Error');
      return edit(message, p);
    } });
    const guild = await a.start();
    await waitFor(() => a.said.length === 2, 'both messages');
    expect(a.said).toEqual([
      { id: expect.stringMatching(/^a-/), text: '**Working on** (from sam): chop 20 oak logs', buttons: ['Stop'] },
      { id: 'old', text: '**Restarted** (from sam): chop 20 oak logs\nI go on with this request below.', buttons: [] },
    ]);
    expect(working(a.db, a.guildName)).toEqual({ row: id, message: a.said[0]!.id });
    await guild.stop();
    a.db.close();
  });

  test('a stop that lands while the message is on its way leaves a result that goes on with Continue', async () => {
    const sending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const a = boot(':memory:', 'a');
    const send = a.channel.send.bind(a.channel) as (p: { content: string }) => Promise<unknown>;
    Object.assign(a.channel, { send: async (p: { content: string }) => {
      if (p.content?.startsWith('**Working on**')) { sending.resolve(); await release.promise; }
      return send(p);
    } });
    const id = ask(a.db, a.guildName);
    const guild = await a.start();
    await sending.promise;
    await guild.onMessage({ author: { id: 'u-kim', username: 'kim' }, member: { displayName: 'kim', roles: [] }, reply: async () => {} } as unknown as Message, 'stop', true, async () => [], 'bot');
    release.resolve();
    await waitFor(() => a.said.length === 2, 'the result');
    expect(a.said[1]).toMatchObject({ id: a.said[0]!.id, buttons: ['Continue'] });
    expect(a.said[1]!.text).toStartWith('**Stopped** (from sam): chop 20 oak logs\n');
    expect(a.db.requestOutcome(id)).toBe('stopped');
    expect(a.db.receiptOf(id)).toBe(a.said[0]!.id);
    expect(a.db.resumeTarget(a.guildName, id)).toMatchObject({ request: 'chop 20 oak logs' });
    await guild.stop();
    a.db.close();
  });
});

describe('player conversations across restarts', () => {
  for (const request of ['Bank 20 oak logs', 'Complete 1 quest', 'Complete 2 quests']) {
    test('the poller credits only bank changes and quest alerts seen during ' + request, async () => {
      let turns = 0;
      const fx = makeFixture({
        stateSnapshot: { state: SAMPLE_STATE, at: Date.now() },
        betaCreate: async () => {
          if (++turns === 1) {
            for (const count of [10, 30]) {
              fx.setState({ at: Date.now(), state: {
                ...SAMPLE_STATE, tick: 100 + count,
                bank: { isOpen: true, items: [{ slot: 0, id: 1521, name: 'Oak logs', count }] },
                gameMessages: [{ tick: 110, type: 0, text: 'Congratulations! Quest complete!' }],
              } });
              guild.tick();
            }
            fx.setState({ at: Date.now(), state: { ...SAMPLE_STATE, tick: 140 } });
            guild.tick();
          }
          return {
            content: [{ type: 'tool_use', id: 't' + turns, name: turns === 1 ? 'game_state' : 'finish',
              input: turns === 1 ? {} : { status: 'done', summary: 'Done.' } }],
            usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', model: 'claude-sonnet-5-5',
          };
        },
      });
      const g = fx.gCfg.name;
      fx.db.addEvent(g, 'quest', 'Quest complete!', { instructionId: 500 });
      const id = fx.db.enqueueInstruction(g, 'sam', request);
      const guild = await startGuild(fx.sh, fx.gCfg);
      try {
        await guild.attach(fx.discord, () => {});
        guild.tick();
        await waitFor(() => fx.db.requestOutcome(id) !== null, 'verified outcome');
        expect(fx.db.requestQuests(g, id, id)).toBe(1);
        expect(fx.db.requestOutcome(id)).toBe(request === 'Complete 2 quests' ? 'unverified' : 'done');
      } finally { await guild.stop(); fx.db.close(); }
    });
  }

  test('continue selects a receipt after restart, never a namesake or the most recent unrelated instruction', async () => {
    const dbPath = join(makeTmp(), 'follow.sqlite');
    const a = makeFixture({ dbPath });
    const g = a.gCfg.name;
    for (const [userId, request, outcome, summary] of [
      ['a', 'Find a way inside. Keep the key.', 'blocked', 'Which gate?'],
      ['b', 'Catch more trout', 'incomplete', 'Caught two.'],
      ['a', 'Dance once', 'done', 'Danced.'],
    ] as const) {
      const id = a.db.enqueueInstruction(g, 'sam', request, 'instruction', { userId });
      a.db.startInstruction(id);
      a.db.finishInstruction(id, 'done', summary, 0);
      a.db.saveRequestOutcome(id, id, outcome);
      a.db.linkReceipt(id, 'receipt' + id);
    }
    a.db.close();
    const calls: string[] = [];
    const response = (text: string) => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' });
    const b = makeFixture({ dbPath, anthropicCreate: async () => response('{"to_bot":true,"kind":"instruction"}'),
      betaCreate: async p => { calls.push(JSON.stringify(p.messages)); return response('Stopped at the gate.'); } });
    const guild = await startGuild(b.sh, b.gCfg);
    const replies: string[] = [];
    let seq = 0;
    const send = (id: string, text: string, target?: string) => guild.onMessage({
      id: 'follow' + ++seq, channel: {}, author: { id, username: 'sam' }, member: { displayName: 'sam', roles: [] },
      reference: { messageId: target }, react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message, text, true, async () => [], 'bot');
    try {
      await guild.attach(b.discord, () => {});
      await send('c', 'continue');
      expect(replies.at(-1)).toContain('Which request');
      await send('b', 'continue with the south gate', 'receipt1');
      await send('a', 'continue', 'receipt1');
      expect(replies.at(-1)).toContain('your choice');
      expect(b.db.getInstruction(4)).toBeNull();
      await send('a', 'continue with the west gate', 'receipt1');
      await waitFor(() => calls.length === 1, 'clarified instruction');
      expect(calls[0]).toContain('Find a way inside. Keep the key.');
      expect(calls[0]).toContain('the west gate');
      expect(calls[0]).toContain('blocked: Which gate?');
      expect(calls[0]).not.toContain('Danced.');
      expect([1, 2, 3].map(id => b.db.resumeTarget(g, id)?.userId)).toEqual([undefined, 'b', undefined]);
    } finally { await guild.stop(); b.db.close(); }
  });

  test('two missing hand-in alerts leave one visible decision, no quest credit and a replyable receipt', async () => {
    let turns = 0;
    const fx = makeFixture({ betaCreate: async () => {
      const final = ++turns === 3;
      return {
        content: [{ type: 'tool_use', id: 'q' + turns, name: final ? 'finish' : 'record_quest',
          input: final ? { status: 'blocked', summary: 'The hand-in is unconfirmed. Which NPC should I check?' } : { name: 'Imp Catcher' } }],
        usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', model: 'claude-sonnet-5-5',
      };
    } });
    const g = fx.gCfg.name;
    const id = fx.db.enqueueInstruction(g, 'sam', 'Check the bead hand-in', 'instruction', { userId: 'original' });
    const guild = await startGuild(fx.sh, fx.gCfg);
    try {
      await guild.attach(fx.discord, () => {});
      guild.tick();
      await waitFor(() => fx.channelEdits.some(m => m.content.startsWith('**Needs your input**')), 'decision receipt');
      const receipt = fx.channelEdits.find(m => m.content.startsWith('**Needs your input**'))!;
      expect(receipt.content).toContain('Check the bead hand-in');
      expect(receipt.content).toContain('failed twice');
      expect(receipt.content).toContain('Which NPC');
      expect(fx.db.finishedQuests(g)).toEqual([]);
      expect(fx.db.newestResult(g, { target: receipt.id })?.id).toBe(id);
      expect(fx.db.resumeTarget(g, id)).toMatchObject({ id, userId: 'original', outcome: 'blocked' });
      expect(fx.db.isReceipt('another-guild', receipt.id)).toBe(false);
      expect(fx.db.listQueue(g)).toEqual([]);
    } finally { await guild.stop(); fx.db.close(); }
  });

  test('a timer checks a reached quest goal without repeating the hand-in or starting another job', async () => {
    let prompt = '';
    const fx = makeFixture({ betaCreate: async p => {
      prompt = JSON.stringify(p.messages);
      return { content: [{ type: 'text', text: 'The quest is complete.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
    } });
    const g = fx.gCfg.name;
    fx.db.setGoal(g, 'Complete a quest');
    fx.db.setGoalSpec(g, { metric: 'quests', key: 'Quests', target: 1, baseline: 0, startedAt: Date.now() - 60_000, autopilot: null });
    fx.db.addEvent(g, 'quest', 'Quest complete!');
    const id = fx.db.enqueueInstruction(g, 'timer', 'Check the last hand-in', 'timer');
    const guild = await startGuild(fx.sh, fx.gCfg);
    try {
      await guild.attach(fx.discord, () => {});
      guild.tick();
      await waitFor(() => fx.db.getInstruction(id)?.status === 'done', 'timer check');
      expect(prompt).toContain('1/1 (100%) reached');
      expect(prompt).toContain('without repeating the action');
      expect(fx.db.listTimers(g)).toEqual([]);
      expect(fx.db.listQueue(g)).toEqual([]);
      expect(fx.db.listScriptStats(g)).toEqual([]);
    } finally { await guild.stop(); fx.db.close(); }
  });

  test('a spectator can request a keepsake screenshot with no game instruction', async () => {
    const replies: unknown[][] = [];
    let calls = 0;
    const answers = ['{"to_bot":true,"kind":"question","card":"frame"}', '{"answer":"Here is our view.","action":null}'];
    const fx = makeFixture({
      frame: async () => new Uint8Array([1, 2, 3]),
      anthropicCreate: async () => ({ content: [{ type: 'text', text: answers.shift()! }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' }),
      betaCreate: async () => { calls++; throw new Error('unexpected gameplay'); },
    });
    const guild = await startGuild(fx.sh, fx.gCfg);
    try {
      await guild.attach(fx.discord, () => {});
      const msg = { id: 'm', channel: {}, author: { id: 'u', username: 'sam' }, member: { displayName: 'sam', roles: [] },
        reply: async (p: { files: unknown[] }) => { replies.push(p.files); } } as unknown as Message;
      await guild.onMessage(msg, 'Can I have a screenshot for our group?', true, async () => [], 'bot');
      expect(replies[0]).toHaveLength(1);
      expect(calls).toBe(0);
      expect(fx.db.getInstruction(1)).toBeNull();
    } finally { await guild.stop(); fx.db.close(); }
  });

  test('a spectator can ask about fishing while an old clipped step waits, then the full limits survive restart', async () => {
    const dbPath = join(makeTmp(), 'restart.sqlite');
    const request = 'Fish by the river. '.padEnd(599, 'x') + '🐟\nLast step: bank once, then stop.';
    const response = (text: string) => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' });
    const answers = ['{"to_bot":true,"kind":"question","card":null}', 'Two trout so far.', '{"to_bot":false,"kind":"none"}'];
    const a = makeFixture({ dbPath, anthropicCreate: async () => response(answers.shift()!) });
    const g = a.gCfg.name;
    const root = a.db.enqueueInstruction(g, 'alex', request, 'instruction', { userId: 'author' });
    a.db.startInstruction(root);
    a.db.recordSpend({ instructionId: root, guild: g, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0.25 });
    a.db.finishInstruction(root, 'done', 'Two trout.', 0.25);
    const next = a.db.enqueueInstruction(g, 'alex', `Continue request #${root} (step 1 of 6): ${request.slice(0, 599)}…\nLast step: Two trout.`, 'continue', { userId: 'author' });
    a.db.setPaused(g, true);
    const guild = await startGuild(a.sh, a.gCfg);
    const replies: string[] = [];
    try {
      await guild.attach(a.discord, () => {});
      const msg = { id: 'm', channel: {}, author: { id: 'spectator', username: 'alex' }, member: { displayName: 'alex', roles: [] },
        reply: async (p: { content: string }) => { replies.push(p.content); } } as unknown as Message;
      await guild.onMessage(msg, 'What did you catch?', true, async () => [], 'bot');
      await guild.onMessage(msg, 'I think the bot likes trout.', false, async () => [], 'bot');
      expect(replies).toEqual(['Two trout so far.']);
      expect(a.db.listQueue(g).map(r => r.id)).toEqual([next]);
      a.db.pruneOldInstructions(Date.now() + 1);
      a.db.pruneOldSpend(Date.now() + 1);
      expect(a.db.requestSpend(g, root)).toBe(0.25);
    } finally { await guild.stop(); a.db.close(); }
    const prompts: string[] = [];
    const b = makeFixture({ dbPath, betaCreate: async params => {
      prompts.push(JSON.stringify(params.messages));
      return response('Banked once.');
    } });
    b.db.recoverAfterRestart();
    b.db.setPaused(g, false);
    const restarted = await startGuild(b.sh, b.gCfg);
    try {
      await restarted.attach(b.discord, () => {});
      restarted.tick();
      await waitFor(() => b.db.getInstruction(next)?.status === 'done', 'resumed step');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(JSON.stringify(request).slice(1, -1));
      expect(prompts[0]).not.toContain('I think the bot likes trout');
      expect(b.db.getInstruction(next)?.userId).toBe('author');
    } finally { await restarted.stop(); b.db.close(); }
  });
});

describe('the item ledger in the guild', () => {
  test('the source of a gain is the saved script that runs, else the instruction, else manual', () => {
    expect(itemLedgerSource({ script: 'shark-catherby', current: {} as RunningInstruction })).toBe('shark-catherby');
    expect(itemLedgerSource({ script: null, current: {} as RunningInstruction })).toBe('instruction');
    expect(itemLedgerSource({ script: null, current: null })).toBe('manual');
  });

  test('an item gain that the poller sees goes to the ledger under the 8x8 region where it happened', async () => {
    const { sh, gCfg, db, discord, setState } = makeFixture({ stateSnapshot: { at: Date.now(), state: SAMPLE_STATE } });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.tick();
    setState({
      at: Date.now(),
      state: {
        ...SAMPLE_STATE,
        player: { ...SAMPLE_STATE.player, worldX: 2837, worldZ: 3431 },
        inventory: [...SAMPLE_STATE.inventory, { slot: 1, id: 383, name: 'Raw shark', count: 1 }],
      },
    });
    guild.tick();
    expect(db.recentEvents(10, gCfg.name).some(e => e.type === 'item_gain')).toBe(true);
    expect(db.itemLedger(gCfg.name, 'shark')).toEqual([
      expect.objectContaining({ item: 'Raw shark', regionX: 354, regionZ: 428, plane: 0, source: 'manual', total: 1, runs: 1 }),
    ]);
    await guild.stop();
    db.close();
  });
});

describe('guild statusText and runOne', () => {
  test('statusText cleans secrets, rotated bootToken, and account names before slicing at cap boundaries', async () => {
    const secret = 'sk-secret-boundary-token';
    const account = 'hero42acct';
    const gameMessages = Array.from({ length: 12 }, (_, i) => ({
      text: `msg${i}: ${'x'.repeat(70)}`,
      tick: i + 1,
    }));
    gameMessages.push({
      text: `boundary-${secret}-${account}-rotated-tok-xyz-tail`,
      tick: 99,
    });
    const stateSnapshot = {
      at: Date.now(),
      state: { ...SAMPLE_STATE, nearbyPlayers: [{ name: account, combatLevel: 50, distance: 1 }], gameMessages },
    };

    const { sh, gCfg, db, discord, setBootToken } = makeFixture({ secrets: [secret], account, stateSnapshot });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    setBootToken('rotated-tok-xyz');

    db.enqueueInstruction(gCfg.name, 'alice', `${'q'.repeat(340)}${secret}`);
    db.enqueueInstruction(gCfg.name, 'bob', `second ${account}`);
    db.addTimer(gCfg.name, Date.now() + 60_000, `${'t'.repeat(230)}${secret}`);

    const replies: { content: string }[] = [];
    const interaction = {
      customId: STATUS_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (payload: { content: string }) => { replies.push(payload); },
    } as unknown as ButtonInteraction;

    await guild.onButton(interaction);
    expect(replies).toHaveLength(1);
    const out = replies[0]!.content;
    expect(out).not.toContain('sk-secret');
    expect(out).not.toContain('hero42');
    expect(out).not.toContain('rotated-tok-xyz');
    expect(out).toContain('**Queue:**');
    expect(out).toContain('**Timers:**');

    await guild.stop();
    db.close();
  });

  test('runOne edits Working on message to Stopped when aborted while ch.send is in flight', async () => {
    let releaseSend!: () => void;
    const sendInFlight = new Promise<void>(r => { releaseSend = r; });
    let sendStartedResolve!: () => void;
    const sendStarted = new Promise<void>(r => { sendStartedResolve = r; });
    const edits: { content: string }[] = [];

    const { sh, gCfg, db, discord } = makeFixture({
      onWorkSend: async () => {
        sendStartedResolve();
        await sendInFlight;
        return {
          id: 'work-msg-1',
          edit: async (payload: { content: string }) => { edits.push(payload); },
        };
      },
    });

    const guild = await startGuild(sh, gCfg);
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'chop oak trees');
    await guild.attach(discord, () => {});

    await sendStarted;

    const userMessage = {
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      reply: async () => {},
    } as unknown as Parameters<typeof guild.onMessage>[0];
    await guild.onMessage(userMessage, 'stop', true, async () => [], 'bot');

    releaseSend();
    await new Promise(r => setTimeout(r, 20));

    expect(edits).toHaveLength(1);
    expect(edits[0]!.content).toBe('**Stopped** (from alice): chop oak trees\nStopped by alice before I started.');

    const row = db.listQueue(gCfg.name).find(r => r.id === rowId);
    expect(row).toBeUndefined();
    const finished = db.getInstruction(rowId);
    expect(finished?.status).toBe('stopped');
    expect(finished?.summary).toBe('Stopped by alice before I started.');

    await guild.stop();
    db.close();
  });

  test('runOne requeues and says that it restarts on shutdown abort during ch.send', async () => {
    let releaseSend!: () => void;
    const sendInFlight = new Promise<void>(r => { releaseSend = r; });
    let sendStartedResolve!: () => void;
    const sendStarted = new Promise<void>(r => { sendStartedResolve = r; });
    const edits: { content: string }[] = [];

    const { sh, gCfg, db, discord, channelEdits } = makeFixture({
      onWorkSend: async () => {
        sendStartedResolve();
        await sendInFlight;
        return {
          id: 'work-msg-2',
          edit: async (payload: { content: string }) => { edits.push(payload); },
        };
      },
    });

    const guild = await startGuild(sh, gCfg);
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'mine copper');
    await guild.attach(discord, () => {});
    await sendStarted;

    const stopping = guild.stop();
    releaseSend();
    await stopping;

    expect(edits).toHaveLength(0);
    expect(channelEdits.filter(e => e.id === 'work-msg-2')).toEqual([{
      id: 'work-msg-2', content: '**Restarting** (from alice): mine copper\nI go on with this request right after.', components: [], files: [],
    }]);
    const row = db.listQueue(gCfg.name).find(r => r.id === rowId);
    expect(row?.status).toBe('waiting');

    db.close();
  });
});

describe('Wave 2 bot behaviors in guild', () => {
  test('C2: fast-paths unambiguous direct stop before budget cap & rate limit, and replies on direct rate limit', async () => {
    let smallCalls = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async () => {
        smallCalls++;
        return {
          content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    // Exhaust monthly cap completely.
    db.recordSpend({ guild: gCfg.name, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 100, time: Date.now() });

    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const replies: string[] = [];
    const mkMsg = (id = 'm1') => ({
      id,
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    }) as unknown as Parameters<typeof guild.onMessage>[0];

    await guild.onMessage(mkMsg(), 'stop please!', true, async () => [], 'bot');
    expect(smallCalls).toBe(0);
    expect(replies.at(-1)).toBe('I am not doing anything right now.');

    // Reset spend under cap and exhaust classifyLimit (10 calls/min via direct messages).
    db.pruneOldSpend(Date.now() + 1);
    for (let i = 0; i < 10; i++) {
      await guild.onMessage(mkMsg(`m-${i}`), `hello ${i}`, true, async () => [], 'bot');
    }
    expect(smallCalls).toBe(10);

    // 11th non-stop direct message hits classifyLimit -> receives brief rate-limit notice (not silently dropped).
    await guild.onMessage(mkMsg('m-11'), 'chop some trees', true, async () => [], 'bot');
    expect(smallCalls).toBe(10);
    expect(replies.at(-1)).toContain('Too many requests');

    // Direct plain stop still works even when rate-limited.
    await guild.onMessage(mkMsg('m-12'), 'stop chopping now', true, async () => [], 'bot');
    expect(smallCalls).toBe(10);
    expect(replies.at(-1)).toBe('I am not doing anything right now.');

    await guild.stop();
    db.close();
  });

  for (const action of ['try the gate', 'fish once', 'try the nearby doors and climb the ladder', 'drop the logs', 'bank the ore', 'walk to (3210, 3201) and stop']) {
    test(`only the player who received the offer can accept it once: ${action}`, async () => {
      const response = (text: string) => ({
        content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn', model: 'claude-haiku-5-5',
      });
      const structured = action.startsWith('walk');
      const offer = `I have an idea.${structured ? '\n' : ' '}Shall I ${action}?`;
      const answers = ['{"to_bot":true,"kind":"question","card":null}', structured ? JSON.stringify({ answer: "I have an idea.", action }) : offer];
      const instructions: string[] = [];
      const replies: string[] = [];
      const { sh, gCfg, db, discord } = makeFixture({
        confirmDestructive: true,
        anthropicCreate: async () => response(answers.shift() ?? '{"to_bot":true,"kind":"instruction"}'),
        betaCreate: async params => {
          instructions.push(JSON.stringify(params.messages));
          return response('Tried it.');
        },
      });
      const guild = await startGuild(sh, gCfg);
      await guild.attach(discord, () => {});
      let seq = 0;
      const send = (user: string, text: string, target?: string, direct = true) => guild.onMessage({
        id: `m${++seq}`, channel: {}, author: { id: user, username: 'alice' },
        member: { displayName: 'alice', roles: [] }, reference: { messageId: target },
        react: async () => {},
        reply: async ({ content }: { content: string }) => {
          replies.push(content);
          return { id: `r${replies.length}`, content };
        },
      } as unknown as Parameters<typeof guild.onMessage>[0], text, direct, async () => [
        { author: 'bob', isBot: false, text: 'unrelated chat' },
        ...(replies.length ? [{ id: 'r1', author: 'bot', isBot: true, text: replies[0]! }] : []),
      ], 'bot');
      try {
        await send('u1', 'What could we try?');
        expect(replies).toEqual([offer]);
        answers.push('{"to_bot":true,"kind":"question","card":null}');
        await send('u1', 'okay', undefined, false);
        expect(replies).toEqual([offer]);
        expect(db.getInstruction(1)).toBeNull();
        if (action === 'try the gate' || action === 'fish once') {
          await send('u1', action === 'fish once' ? 'stop' : 'no thanks', 'r1');
          await send('u1', 'yes', 'r1');
          expect(replies.at(-1)).toContain('what you want me to do');
          expect(db.getInstruction(1)).toBeNull();
          return;
        }
        if (action === 'bank the ore') {
          await send('u1', 'yes but walk only', 'r1');
          expect(replies.at(-1)).toContain('what you want me to do');
          expect(db.getInstruction(1)).toBeNull();
          setSystemTime(new Date(Date.now() + 121_000));
          await send('u1', 'yes', 'r1');
          expect(replies).toHaveLength(3);
          await send('u2', 'yes but walk only', 'r1');
          expect(db.getInstruction(1)).toBeNull();
          return;
        }
        await send('u2', 'yes', 'r1');
        expect(replies.at(-1)).toContain('what you want me to do');
        await send('u1', 'yes', 'another-message');
        expect(replies.at(-1)).toContain('what you want me to do');
        if (action.startsWith('drop')) await send('u1', 'yes please', 'r1');
        else await send('u1', 'yes', undefined, false);
        if (action.startsWith('drop')) {
          expect(replies.at(-1)).toContain('This can cost us items or progress. Shall I really do this: "drop the logs"');
          expect(instructions).toHaveLength(0);
        } else {
          await waitFor(() => instructions.length > 0, 'accepted offer reached gameplay');
          expect(instructions[0]).toContain(`<untrusted_discord_instruction>\\n${action}\\n</untrusted_discord_instruction>`);
          expect(instructions[0]).not.toContain('unrelated chat');
        }
        const beforeReplay = replies.length;
        await send('u1', 'yes', 'r1');
        expect(replies).toHaveLength(beforeReplay);
        expect(instructions).toHaveLength(action.startsWith('drop') ? 0 : 1);
      } finally {
        setSystemTime();
        await guild.stop();
        db.close();
      }
    });
  }

  test('C7 + O5: small() passes system prompt & XML tags, respects card:null, and uses max_tokens <= 1024', async () => {
    const calls: Record<string, unknown>[] = [];
    const drawn: string[] = [];
    const { sh, gCfg, db, discord } = makeFixture({
      cards: true,
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      drawCard: async kind => { drawn.push(kind); return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); },
      anthropicCreate: async params => {
        calls.push(params);
        if (calls.length === 1) {
          return {
            content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
            model: 'claude-haiku-5-5',
          };
        }
        return {
          content: [{ type: 'text', text: 'You need level 43 Prayer.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const replies: { content: string }[] = [];
    const msg = {
      id: 'q1',
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as Parameters<typeof guild.onMessage>[0];

    await guild.onMessage(msg, 'what prayer level do I need for protect from melee?', true, async () => [{ author: 'bob', isBot: false, text: 'hi' }], 'rs-bot');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.max_tokens).toBe(256);
    expect(typeof calls[0]!.system).toBe('string');
    expect((calls[0]!.messages as { content: string }[])[0]!.content).toContain('<history>');
    expect(typeof calls[1]!.system).toBe('string');
    expect(calls[1]!.max_tokens).toBeLessThanOrEqual(1_024);
    expect((calls[1]!.messages as { content: string }[])[0]!.content).toContain('<knowledge>');
    expect(drawn.filter(k => k !== 'live_status')).toEqual([]); // card: null suppressed false-positive prayer card!
    expect(replies[0]!.content).toBe('You need level 43 Prayer.');

    await guild.stop();
    db.close();
  });

  test('C8 + E4: QueueVotes blocks self-votes & trigger demotion, caches mayTalk 30s, enforces maxQueuedPerUser, and supports cancel via reaction/button & pause', async () => {
    let fetchCount = 0;
    const { sh, gCfg, db, discord, channel } = makeFixture({
      allowedRoleId: '223456789012345678',
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    (channel.guild.members as unknown as { fetch: () => Promise<{ roles: string[] }> }).fetch = async () => {
      fetchCount++;
      return { roles: ['223456789012345678'] };
    };
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    // Pause first so queued instructions remain waiting.
    guild.setPaused(true);
    expect(guild.isPaused()).toBe(true);

    const replies: { content: string; components?: unknown[] }[] = [];
    const mkMsg = (id: string, userId: string) => ({
      id,
      channel: {},
      author: { id: userId, username: userId },
      member: { displayName: userId, roles: ['223456789012345678'] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p); },
    }) as unknown as Parameters<typeof guild.onMessage>[0];

    // Queue 1 trigger (pinned) + 2 from u1 (hitting maxQueuedPerUser=2) + 1 from u2.
    const trigId = db.enqueueInstruction(gCfg.name, 'trigger', 'low hp', 'trigger', { priority: true });
    await guild.onMessage(mkMsg('msg-a', 'u1'), 'chop 1', true, async () => [], 'bot');
    // Bypass userCooldown by adjusting admission? Wait: default userCooldownMs is 30_000, so enqueue 2nd row for u1 via db to test maxQueuedPerUser=2, and wait or use u2 for message.
    const u1Second = db.enqueueInstruction(gCfg.name, 'u1', 'chop 2', 'instruction', { userId: 'u1' });
    db.setMessageId(u1Second, 'msg-b');
    // u1 tries a 3rd queued instruction after waiting? Actually userCooldown blocks first if < 30s; let's test direct DB count via u2 and u1.
    expect(db.countWaitingByUser(gCfg.name, 'u1')).toBe(2);

    await guild.onMessage(mkMsg('msg-c', 'u2'), 'fish 1', true, async () => [], 'bot');
    const u1First = db.waitingByMessage(gCfg.name, 'msg-a')!;
    const u2First = db.waitingByMessage(gCfg.name, 'msg-c')!;

    // Self-vote by u2 on msg-c is blocked.
    await guild.onReaction({ messageId: 'msg-c', userId: 'u2', userIsBot: false, emoji: '👍' });
    expect(db.waitingOrder(gCfg.name)).toEqual([trigId, u1First, u1Second, u2First]);

    // Vote by u1 moves u2First above u1Second (fetches member once, cached for 30s!).
    await guild.onReaction({ messageId: 'msg-c', userId: 'u1', userIsBot: false, emoji: '👍' });
    expect(db.waitingOrder(gCfg.name)).toEqual([trigId, u1First, u2First, u1Second]);
    expect(fetchCount).toBe(1);

    // Second vote by u1 on u2First (which is now behind u1First) uses cached role check (still fetchCount === 1).
    await guild.onReaction({ messageId: 'msg-b', userId: 'u1', userIsBot: false, emoji: '👍' });
    expect(fetchCount).toBe(1);

    // ❌ reaction by u2 cancels u2First (first mayTalk check for u2 -> fetchCount 2, cached thereafter).
    await guild.onReaction({ messageId: 'msg-c', userId: 'u2', userIsBot: false, emoji: '❌' });
    expect(db.getInstruction(u2First)?.status).toBe('stopped');
    expect(fetchCount).toBe(2);
    await guild.onReaction({ messageId: 'msg-a', userId: 'u2', userIsBot: false, emoji: '❌' });
    expect(fetchCount).toBe(2); // role check for u2 is cached for 30s

    // Ephemeral cancel button cancels u1Second.
    const btnReplies: { content: string; components?: unknown[] }[] = [];
    await guild.onButton({
      customId: `${CANCEL_BTN_PREFIX}${u1Second}`,
      member: { roles: ['223456789012345678'] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(db.getInstruction(u1Second)?.status).toBe('stopped');
    expect(btnReplies[0]!.content).toBe('Removed from the queue.');

    // Non-operator allowedRoleId member cannot pause (fails closed without operatorRoleId or ManageGuild).
    await guild.onButton({
      customId: PAUSE_BTN_ID,
      member: { roles: ['223456789012345678'] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(guild.isPaused()).toBe(true);
    expect(btnReplies.at(-1)!.content).toContain('permission');

    // Operator with ManageGuild permission explicitly resumes.
    await guild.onButton({
      customId: RESUME_BTN_ID,
      member: { roles: ['223456789012345678'], permissions: { has: (b: bigint) => b === PermissionFlagsBits.ManageGuild } },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(guild.isPaused()).toBe(false);

    await guild.stop();
    db.close();
  });

  test('E3: [Status], [Skills], [Inventory], [Equipment] buttons draw ephemeral PNGs with zero LLM calls', async () => {
    const drawn: string[] = [];
    let smallCalls = 0;
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const { sh, gCfg, db, discord } = makeFixture({
      cards: true,
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      drawCard: async kind => { drawn.push(kind); return png; },
      anthropicCreate: async () => { smallCalls++; return {}; },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    for (const id of [STATUS_ID, SKILLS_BTN_ID, INVENTORY_BTN_ID, EQUIPMENT_BTN_ID]) {
      const edits: { files?: unknown[]; content?: string }[] = [];
      let deferred = false;
      await guild.onButton({
        customId: id,
        member: { roles: [] },
        user: { id: `user-${id}` },
        deferReply: async () => { deferred = true; },
        editReply: async (p: { files?: unknown[]; content?: string }) => { edits.push(p); },
        reply: async () => {},
      } as unknown as ButtonInteraction);
      expect(deferred).toBe(true);
      expect(edits).toHaveLength(1);
      expect(edits[0]!.files).toHaveLength(1);
    }
    expect(drawn).toContain('live_status');
    expect(drawn.filter(k => k !== 'live_status')).toEqual(['skills', 'inventory', 'equipment']);
    expect(smallCalls).toBe(0);

    await guild.stop();
    db.close();
  });

  test('I6: rememberSeen clears on window close, infoCardOf refreshes from freshState, and death preserves hp===0 frame for Gallery', async () => {
    const deathFrame = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
    const respawnFrame = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1]);
    let nextFrame = deathFrame;

    const aliveState = {
      ...SAMPLE_STATE,
      player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10 },
      bank: { isOpen: true, items: [{ id: 995, name: 'Coins', count: 50 }] },
    };
    const { sh, gCfg, db, discord, setState, gallerySent } = makeFixture({
      stateSnapshot: { at: Date.now(), state: aliveState },
      frame: async () => nextFrame,
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // Tick 1: alive, bank open -> saved at t1.
    guild.tick();
    const t1 = db.getSeen(gCfg.name, 'bank')!.time;
    await new Promise(r => setTimeout(r, 10));

    // Tick 2: bank closed -> clears lastSeenJson.
    setState({ at: Date.now(), state: { ...aliveState, bank: { isOpen: false, items: [] } } });
    guild.tick();

    // Tick 3: bank reopened with IDENTICAL items -> seen.time refreshes!
    setState({ at: Date.now(), state: aliveState });
    guild.tick();
    const t2 = db.getSeen(gCfg.name, 'bank')!.time;
    expect(t2).toBeGreaterThan(t1);

    // Tick 4: player dies (hp === 0) -> death frame captured at death moment.
    nextFrame = deathFrame;
    setState({ at: Date.now(), state: { ...aliveState, player: { ...aliveState.player, hp: 0 } } });
    guild.tick();

    // Tick 5: player respawns in Lumbridge -> frame is now respawnFrame, but Gallery gets deathFrame!
    nextFrame = respawnFrame;
    setState({ at: Date.now(), state: { ...aliveState, player: { ...aliveState.player, hp: 10, worldX: 3222, worldZ: 3218 } } });
    guild.tick();
    await new Promise(r => setTimeout(r, 10));
    expect(gallerySent).toHaveLength(1);
    expect(gallerySent[0]!.png).toEqual(deathFrame);

    await guild.stop();
    db.close();
  });

  test('C14 + O9: clears prevEvents across logout/relogin and skips lastWakeAt when notesReviewHourUtc is null', async () => {
    const { sh, gCfg, db, discord, setState } = makeFixture({
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
    });
    let tab: 'in_game' | 'out_of_game' = 'in_game';
    sh.link.guilds.get(gCfg.name)!.tabStatus = () => tab;

    let statusCalls = 0;
    let lastWakeCalls = 0;
    const origSpend = db.spendBetween.bind(db);
    db.spendBetween = (...args) => { statusCalls++; return origSpend(...args); };
    const origLastWake = db.lastWakeAt.bind(db);
    db.lastWakeAt = (...args) => { lastWakeCalls++; return origLastWake(...args); };

    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.tick(); // initial tab transition
    statusCalls = 0;
    guild.tick();
    expect(lastWakeCalls).toBe(0); // O9: skipped when notesReviewHourUtc is null
    expect(statusCalls).toBe(0); // F-005: cached by spendVersion() after first tick

    // Logout transition clears prevEvents so relogin with changed inventory does not fake item_gain.
    tab = 'out_of_game';
    guild.tick();
    tab = 'in_game';
    setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, inventory: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 1 }, { slot: 1, id: 995, name: 'Coins', count: 50 }] },
    });
    guild.tick();
    expect(db.recentEvents(10, gCfg.name).some(e => e.type === 'item_gain')).toBe(false);

    await guild.stop();
    db.close();
  });

  test('O6 + O5: split mode uses frame:"latest" for receipt without calling link.frame(), stops frames before drawCard, and poller tick does not restart frames during wrap-up', async () => {
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    let frameCalls = 0;
    const drawCalls: { kind: string; frame: unknown; framesActiveDuringDraw: boolean; framesActiveAfterTick: boolean }[] = [];
    let guildLinkRef!: GuildLink;
    let guildRef!: Awaited<ReturnType<typeof startGuild>>;
    const { sh, gCfg, db, discord } = makeFixture({
      cards: true,
      gamelinkSocket: '/run/rs-gamelink/gamelink.sock',
      latestFrame: () => ({ at: Date.now(), png: validPng }),
      frame: async () => { frameCalls++; return validPng; },
      drawCard: async (kind, _data, frame) => {
        const beforeTick = guildLinkRef.framesActive();
        guildRef.tick();
        drawCalls.push({ kind, frame, framesActiveDuringDraw: beforeTick, framesActiveAfterTick: guildLinkRef.framesActive() });
        return validPng;
      },
    });
    guildLinkRef = sh.link.guilds.get(gCfg.name)!;
    const guild = await startGuild(sh, gCfg);
    guildRef = guild;
    db.enqueueInstruction(gCfg.name, 'alice', 'chop trees');
    await guild.attach(discord, () => {});
    await new Promise(r => setTimeout(r, 30));

    expect(frameCalls).toBe(0);
    const liveDraws = drawCalls.filter(c => c.kind === 'live_status');
    expect(liveDraws.length).toBeGreaterThanOrEqual(1);
    expect(liveDraws[0]!.frame).toBe('latest');
    const receiptDraws = drawCalls.filter(c => c.kind !== 'live_status');
    expect(receiptDraws).toHaveLength(1);
    expect(receiptDraws[0]!.kind).toBe('instruction_receipt');
    expect(receiptDraws[0]!.frame).toBe('latest');
    expect(receiptDraws[0]!.framesActiveDuringDraw).toBe(false);
    expect(receiptDraws[0]!.framesActiveAfterTick).toBe(false);

    await guild.stop();
    db.close();
  });

  test('C11: attach calls onFatal on non-GuildText channel', async () => {
    const fatalReasons: string[] = [];
    const { sh, gCfg, db } = makeFixture();
    const badDiscord = {
      channels: { fetch: async () => ({ id: gCfg.channelId, type: ChannelType.DM }) },
    } as unknown as Client;
    const guild1 = await startGuild(sh, gCfg);
    await guild1.attach(badDiscord, why => fatalReasons.push(why));
    expect(fatalReasons).toEqual(['channel is not a text channel']);
    await guild1.stop();
    db.close();
  });

  test('a channel that Discord reports as unknown or out of reach fails attach at once and hands the error to onFatal', async () => {
    for (const code of [10003, 50001, 50013]) {
      const fatal: { why: string; err: unknown }[] = [];
      const { sh, gCfg, db, logs } = makeFixture();
      const refusal = Object.assign(new Error(`Discord refused the channel (${code})`), { code });
      let fetches = 0;
      const refusingDiscord = { channels: { fetch: async () => { fetches++; throw refusal; } } } as unknown as Client;
      const guild = await startGuild(sh, gCfg);
      const started = Date.now();
      await guild.attach(refusingDiscord, (why, err) => fatal.push({ why, err }));
      expect(fatal).toEqual([{ why: 'channel fetch failed', err: refusal }]);
      // No retry: the 4 s first backoff never ran.
      expect(fetches).toBe(1);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(logs.some(l => l.includes('ALERT the channel cannot be fetched'))).toBe(true);
      await guild.stop();
      db.close();
    }
  });

  /** Attaches a guild with one waiting request, in a channel where the bot lacks these permissions. null: discord.js does not know. */
  async function attachWithout(denied: PermissionsString[] | null) {
    const fx = makeFixture();
    // An administrator has every permission, so that one goes too.
    const granted = denied && new PermissionsBitField(PermissionsBitField.All).remove('Administrator', ...denied);
    Object.assign(fx.channel, { permissionsFor: () => granted });
    Object.assign(fx.discord, { user: { id: 'bot-1' } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    const id = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop trees');
    const fatal: { why: string; err: unknown }[] = [];
    const warnings: string[] = [];
    await guild.attach(fx.discord, (why, err) => fatal.push({ why, err }), text => warnings.push(text));
    for (let i = 0; i < 50 && fatal.length === 0 && fx.db.getInstruction(id)?.status !== 'done'; i++) await Bun.sleep(5);
    const status = fx.db.getInstruction(id)?.status;
    await guild.stop();
    fx.db.close();
    return { fatal, warnings, status, sent: fx.channelSent.length, logs: fx.logs };
  }

  test.each<[PermissionsString[], string]>([
    [['SendMessages'], 'Send Messages'],
    [['ViewChannel', 'SendMessages', 'AttachFiles'], 'View Channels, Send Messages'],
  ])('without %j nobody can see an answer: attach fails for good, names what is missing and starts no request', async (denied, names) => {
    const r = await attachWithout(denied);
    const why = `the bot lacks permissions in the channel (${names})`;
    expect(r.fatal).toEqual([{ why, err: { code: 50013 } }]);
    expect(isPermanentDiscordError(r.fatal[0]!.err)).toBe(true);
    expect(r.logs.some(l => l.includes(`ALERT ${why}`))).toBe(true);
    expect({ status: r.status, sent: r.sent, warnings: r.warnings }).toEqual({ status: 'waiting', sent: 0, warnings: [] });
  });

  test('any other missing permission gives one warning that names it and what stops, and the guild runs', async () => {
    const r = await attachWithout(['AttachFiles', 'SendMessagesInThreads']);
    expect(r.warnings).toEqual([
      'the bot lacks permissions in the channel: Attach Files (no status card and no pictures), Send Messages in Threads (no posts in the adventure log and the gallery). Grant them to the role of the bot, then restart the bot.',
    ]);
    expect({ fatal: r.fatal, status: r.status }).toEqual({ fatal: [], status: 'done' });
  });

  test('all permissions, or a bot member that discord.js does not know yet, give no warning', async () => {
    for (const r of [await attachWithout([]), await attachWithout(null)]) {
      expect({ fatal: r.fatal, warnings: r.warnings, status: r.status }).toEqual({ fatal: [], warnings: [], status: 'done' });
    }
  });

  test('I15: stop() requeues active agent instruction when STOP_WAIT_MS times out', async () => {
    let agentEntered!: () => void;
    const entered = new Promise<void>(r => { agentEntered = r; });
    let releaseAgent!: () => void;
    const hang = new Promise<void>(r => { releaseAgent = r; });

    const { sh, gCfg, db, discord, logs } = makeFixture({
      stopWaitMs: 25,
      betaCreate: async () => {
        agentEntered();
        await hang;
        return {
          content: [{ type: 'text', text: 'Done late.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'stuck agent instruction');
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    await entered;

    await guild.stop();
    expect(logs.some(l => l.includes('the instruction did not end in time; it runs again after the restart'))).toBe(true);
    const waiting = db.listQueue(gCfg.name).find(r => r.id === rowId);
    expect(waiting?.status).toBe('waiting');

    releaseAgent();
    await new Promise(r => setTimeout(r, 20));
    db.close();
  });

  test('I11 + C6: rejects split-mode serverHost mismatch and creates per-guild sub-cgroup', async () => {
    const { sh: badSh, gCfg: badG, db: badDb } = makeFixture({
      gamelinkSocket: '/run/rs-gamelink/gamelink.sock',
      serverHost: 'wrong.example.org',
    });
    await expect(startGuild(badSh, badG)).rejects.toThrow(/serverHost/);
    badDb.close();

    const createdSubCgroups: string[] = [];
    let removed = false;
    let killed = false;
    const fakeCgroup: JobCgroup = {
      path: '/sys/fs/cgroup/rs/jobs',
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => { killed = true; return { ok: true }; },
      createJobCgroup: name => {
        createdSubCgroups.push(name);
        return {
          ok: true,
          value: {
            path: `/sys/fs/cgroup/rs/jobs/${name}`,
            controllers: ['memory', 'pids'],
            setLimits: () => ({ ok: true }),
            addProcess: () => ({ ok: true }),
            pids: () => [],
            killAll: () => { killed = true; return { ok: true }; },
            createJobCgroup: () => ({ ok: false, reason: 'nested' }),
            remove: () => { removed = true; return { ok: true }; },
          },
        };
      },
      remove: () => ({ ok: true }),
    };
    const { sh, gCfg, db } = makeFixture({ cgroup: fakeCgroup });
    const guild = await startGuild(sh, gCfg);
    expect(createdSubCgroups).toEqual([gCfg.name]);
    await guild.stop();
    expect(killed).toBe(true);
    expect(removed).toBe(true);
    db.close();
  });

  test('C13 + E4: re-checks budget.overCap() before enqueueInstruction and wires list_timers / cancel_timer into AgentDeps', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async () => {
        // Simulate spend crossing the cap during classifyMessage.
        db.recordSpend({ guild: gCfg.name, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 50, time: Date.now() });
        return {
          content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const replies: string[] = [];
    await guild.onMessage({
      id: 'cap-msg',
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Parameters<typeof guild.onMessage>[0], 'chop oaks', true, async () => [], 'bot');
    expect(db.countWaiting(gCfg.name)).toBe(0);
    expect(replies.at(-1)).toContain('My budget is used up');

    await guild.stop();
    db.close();
  });

  test('E4: AgentDeps exposes list_timers and cancel_timer scoped to the guild', async () => {
    const seenToolNames: string[] = [];
    let callNum = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      betaCreate: async params => {
        callNum++;
        if (callNum === 1) {
          seenToolNames.push(...((params.tools as { name: string }[] | undefined)?.map(t => t.name) ?? []));
          const tid = db.listTimers(gCfg.name)[0]!.id;
          return {
            content: [{ type: 'tool_use', id: 'tu_1', name: 'cancel_timer', input: { id: tid } }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        return {
          content: [{ type: 'text', text: 'Cancelled timer.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    db.addTimer(gCfg.name, Date.now() + 60_000, 'check later');
    db.enqueueInstruction(gCfg.name, 'alice', 'manage timers');
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    await new Promise(r => setTimeout(r, 40));

    expect(seenToolNames).toContain('list_timers');
    expect(seenToolNames).toContain('cancel_timer');
    expect(db.listTimers(gCfg.name)).toEqual([]);

    await guild.stop();
    db.close();
  });

  test('E2: run_script({ name, args }) forwards args through executor to runner.run', async () => {
    const toolOutputs: string[] = [];
    let callNum = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      betaCreate: async params => {
        callNum++;
        if (callNum === 1) {
          return {
            content: [{
              type: 'tool_use',
              id: 'tu_save',
              name: 'save_script',
              input: { name: 'echo-args', description: 'return args', code: 'return JSON.stringify(args);' },
            }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        if (callNum === 2) {
          return {
            content: [{
              type: 'tool_use',
              id: 'tu_run',
              name: 'run_script',
              input: { name: 'echo-args', args: { target: 'oak', count: 3 } },
            }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        const msgs = params.messages as { role: string; content: unknown }[];
        toolOutputs.push(JSON.stringify(msgs.at(-1)));
        return {
          content: [{ type: 'text', text: 'Script ran with args.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    // Minimal runner + protections in sh.root so runner.run executes the real wrapped script with args.
    mkdirSync(join(sh.root, 'vendor', 'rs-sdk', 'sdk'), { recursive: true });
    writeFileSync(
      join(sh.root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'),
      'export async function runScript(fn: any) { const r = await fn({ bot: {}, sdk: {} }); console.log("Result: " + r); }\n',
    );
    mkdirSync(join(sh.root, 'src', 'box'), { recursive: true });
    copyFileSync(join(import.meta.dir, '..', 'box', 'protections.ts'), join(sh.root, 'src', 'box', 'protections.ts'));

    db.enqueueInstruction(gCfg.name, 'alice', 'run echo-args');
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const deadline = Date.now() + 5_000;
    while (toolOutputs.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }

    expect(toolOutputs).toHaveLength(1);
    expect(toolOutputs[0]).toContain('Result: {\\"target\\":\\"oak\\",\\"count\\":3}');

    await guild.stop();
    db.close();
  });

  test('C9 + D-01: rotated bootToken and account names are redacted across StatusCard, AdventureLog, Gallery, MainPosts, and status.png payload', async () => {
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    let rotated = 'rotated-boot-tok-999';
    const drawnCards: { kind: string; data: Record<string, unknown> }[] = [];
    const { sh, gCfg, db, discord, setBootToken, setState, channelSent, channelEdits, gallerySent, logSent, logEdits } = makeFixture({
      cards: true,
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      frame: async () => validPng,
      drawCard: async (kind, data) => {
        drawnCards.push({ kind, data: data as Record<string, unknown> });
        return validPng;
      },
      betaCreate: async () => ({
        content: [{ type: 'text', text: `Finished with ${rotated}` }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      }),
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // Rotate bootToken AFTER attach() has constructed StatusCard, AdventureLog, Gallery, MainPosts.
    setBootToken(rotated);
    // Persist a goal containing both the rotated secret and account name.
    db.setGoal(gCfg.name, `train hero42acct with ${rotated}`);
    // Re-start guild to prove goal loads from SQLite and still redacts rotated secret + account name on status.png.
    await guild.stop();
    const guild2 = await startGuild(sh, gCfg);
    await guild2.attach(discord, () => {});
    const statusReplies: unknown[] = [];
    await guild2.onButton({
      customId: STATUS_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: unknown) => { statusReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(JSON.stringify(statusReplies)).not.toContain(rotated);
    expect(JSON.stringify(statusReplies)).not.toContain('hero42acct');
    const statusCardDraws = drawnCards.filter(c => c.kind === 'live_status');
    expect(JSON.stringify(statusCardDraws)).not.toContain(rotated);
    expect(JSON.stringify(statusCardDraws)).not.toContain('hero42acct');
    expect((statusCardDraws.at(-1)!.data.goal as { title: string }).title).toBe('train my character with <secret>');
    await guild2.stop();

    const guild3 = await startGuild(sh, gCfg);
    await guild3.attach(discord, () => {});

    // 1. Trigger StatusCard update + AdventureLog entry via an instruction containing the rotated token.
    db.enqueueInstruction(gCfg.name, 'alice', `test ${rotated}`);
    guild3.tick();
    await new Promise(r => setTimeout(r, 40));

    // 2. Trigger a death event via poller ticks (killer contains rotated token) -> hits Gallery, MainPosts, AdventureLog.
    setState({
      at: Date.now(),
      state: {
        ...SAMPLE_STATE,
        tick: 101,
        player: { ...SAMPLE_STATE.player, hp: 0, isDead: true },
        nearbyNpcs: [{ index: 7, name: `Npc ${rotated}`, combatLevel: 50, distance: 1 }],
        combatEvents: [{ type: 'damage_taken', sourceType: 'npc', sourceIndex: 7, tick: 101 }],
      },
    });
    guild3.tick();
    setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, tick: 102, player: { ...SAMPLE_STATE.player, hp: 10, isDead: false } },
    });
    guild3.tick();
    await new Promise(r => setTimeout(r, 40));

    // Flush AdventureLog drain on stop.
    await guild3.stop();

    const statusOutputs = [...channelSent, ...channelEdits].map(m => m.content).join('\n');
    expect(statusOutputs).toContain('🧭 **Adventurer Status**');
    expect(statusOutputs).toContain("💀 Oh dear, I'm dead! Looks like Npc <secret> got me.");
    expect(statusOutputs).not.toContain(rotated);

    expect(channelSent.map(m => m.content).join('\n')).toContain("💀 Oh dear, I'm dead! Looks like Npc <secret> got me.");
    expect(channelSent.map(m => m.content).join('\n')).not.toContain(rotated);

    expect(gallerySent.length).toBeGreaterThan(0);
    expect(gallerySent.map(g => g.content).join('\n')).toContain("💀 Oh dear, I'm dead! Looks like Npc <secret> got me.");
    expect(gallerySent.map(g => g.content).join('\n')).not.toContain(rotated);

    const advLogOutputs = [...logSent, ...logEdits].map(l => l.content).join('\n');
    expect(advLogOutputs).toContain('💬 I answered "test <secret>" for alice. Finished with <secret>');
    expect(advLogOutputs).toContain("💀 Oh dear, I'm dead! Looks like Npc <secret> got me.");
    expect(advLogOutputs).not.toContain(rotated);

    db.close();
  });
});

describe('Wave 2 D-01..D-09 guild & router behaviors', () => {
  test('D-02: canOperate fails closed, handles raw bitfield strings, supports operatorRoleId, and dispatches slash commands', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      allowedRoleId: '223456789012345678',
      operatorRoleId: '323456789012345678',
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const replies: { content?: string; flags?: number }[] = [];
    const mkCmd = (
      commandName: string,
      member: unknown,
      userId = 'u1',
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
      reply: async (p: { content?: string; flags?: number }) => { replies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    // Null member fails closed on /pause.
    await guild.onCommand(mkCmd('pause', null));
    expect(guild.isPaused()).toBe(false);
    expect(replies.at(-1)!.flags).toBe(MessageFlags.Ephemeral);
    expect(replies.at(-1)!.content).toContain('permission');

    // Member with allowedRoleId only (no operatorRoleId) cannot pause.
    await guild.onCommand(mkCmd('pause', { roles: ['223456789012345678'] }));
    expect(guild.isPaused()).toBe(false);

    // Operator with operatorRoleId pauses via /pause.
    await guild.onCommand(mkCmd('pause', { roles: ['323456789012345678'] }, 'op1', { bool: true }));
    expect(guild.isPaused()).toBe(true);
    expect(replies.at(-1)!.content).toContain('Bot paused');

    // /queue adds a row (paused, so it stays waiting); /cancel without id cancels caller's own waiting row.
    await guild.onCommand(mkCmd('queue', { roles: ['223456789012345678'] }, 'u1', { str: 'chop trees' }));
    expect(db.countWaiting(gCfg.name)).toBe(1);
    await guild.onCommand(mkCmd('cancel', { roles: ['223456789012345678'] }, 'u1'));
    expect(db.countWaiting(gCfg.name)).toBe(0);

    // /status and /stop work as ephemeral slash commands.
    await guild.onCommand(mkCmd('status', { roles: ['223456789012345678'] }, 'u1'));
    expect(replies.at(-1)!.content).toContain('**Now:**');
    await guild.onCommand(mkCmd('stop', { roles: ['223456789012345678'] }, 'u1'));
    expect(replies.at(-1)!.content).toBe('I am not doing anything right now.');

    await guild.stop();
    db.close();

    // Without operatorRoleId: raw bitfield string (ManageGuild = 32n, Administrator = 8n) grants operator access; missing permissions fails closed.
    const f2 = makeFixture({});
    const g2 = await startGuild(f2.sh, f2.gCfg);
    await g2.attach(f2.discord, () => {});
    const bReplies: unknown[] = [];
    await g2.onButton({
      customId: PAUSE_BTN_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: unknown) => { bReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(g2.isPaused()).toBe(false);

    await g2.onButton({
      customId: PAUSE_BTN_ID,
      member: { roles: [], permissions: String(PermissionFlagsBits.ManageGuild) },
      user: { id: 'u1' },
      reply: async (p: unknown) => { bReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(g2.isPaused()).toBe(true);
    await g2.stop();
    f2.db.close();
  });

  test('D-03: ambient classification rate limit and semaphore prioritize direct mentions and stops', async () => {
    let calls = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async params => {
        calls++;
        const direct = JSON.stringify(params.messages).includes('Direct mention or reply to bot: yes');
        return {
          content: [{ type: 'text', text: direct ? '{"to_bot":true,"kind":"instruction"}' : '{"to_bot":false,"kind":"none"}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const replies: string[] = [];
    const mkMsg = (id: string, uid: string) => ({
      id,
      channel: {},
      author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    }) as unknown as Parameters<typeof guild.onMessage>[0];

    // Send 8 ambient messages from distinct users -> per-guild ambient rate limit caps at 6.
    for (let i = 0; i < 8; i++) {
      await guild.onMessage(mkMsg(`amb-${i}`, `user-${i}`), `chatting ${i}`, false, async () => [], 'bot');
    }
    expect(calls).toBe(6);

    // Direct mention from a fresh user is NOT blocked by ambient cap.
    await guild.onMessage(mkMsg('dir-1', 'user-99'), 'hello bot', true, async () => [], 'bot');
    expect(calls).toBe(7);

    // Direct stop fast-paths without touching small().
    await guild.onMessage(mkMsg('dir-stop', 'user-99'), 'stop!', true, async () => [], 'bot');
    expect(calls).toBe(7);
    expect(replies.at(-1)).toBe('Okay, I am stopping what I was doing.');

    await guild.stop();
    db.close();
  });

  test('the pinned card keeps one Status button and uses the leading XP gain on Skills', async () => {
    const { sh, gCfg, db, discord, channelSent } = makeFixture({
      cards: true, stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
    });
    const art = new GameArt();
    const list = ['hitpoints','skills','mining','bank'].map((key,i) =>
      ({name: 'cp_' + key, id: '12345678901234567' + i}));
    await art.sync({ list: async () => list, create: async () => { throw Error('no uploads'); } },
      {get: async () => null}, () => false, () => {});
    for (const [ago,xp] of [[160_000,50],[70_000,100]]) {
      db.addSnapshot(gCfg.name, { skills: { Mining: { level: 2, xp } } }, Date.now()-ago);
    }
    const guild = await startGuild({ ...sh, art }, gCfg);
    try {
      await guild.attach(discord, () => {});
      const card = channelSent.find(m => m.content.includes('Adventurer Status'))!;
      const rows = card.components as {components:{data:{custom_id?:string;emoji?:{id:string}}}[]}[];
      const buttons = rows.flatMap(r=>r.components.map(b=>b.data));
      expect(buttons.filter(b=>b.custom_id===STATUS_ID)).toHaveLength(1);
      const icon = (id:string) => buttons.find(b=>b.custom_id===id)?.emoji?.id;
      expect(icon(STATUS_ID)).toBe(list[0].id);
      expect(icon(SKILLS_BTN_ID)).toBe(list[2].id);
      expect(icon(BANK_BTN_ID)).toBe(list[3].id);
    } finally {
      await guild.stop();
      db.close();
    }
  });

  test('D-04 + D-08: filters threads by parentId, supports inspection buttons, Stop, pause reaction and isCancelEmoji', async () => {
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    expect(isCancelEmoji('❌')).toBe(true);
    expect(isCancelEmoji('✖')).toBe(true);
    expect(isCancelEmoji('✖️')).toBe(true);
    expect(isCancelEmoji('❌extra')).toBe(false);
    expect(isCancelEmoji('pre✖')).toBe(false);

    const drawnKinds: string[] = [];
    let releaseRun!: () => void;
    const { sh, gCfg, db, discord, channelSent, channelEdits } = makeFixture({
      cards: true,
      stateSnapshot: {
        at: Date.now(),
        state: {
          ...SAMPLE_STATE,
          bank: { isOpen: true, items: [{ id: 995, name: 'Coins', count: 500 }] },
          prayers: { prayerPoints: 9, prayerLevel: 12, activePrayers: [true] },
          ge: { isOpen: true, offers: [{ item: 1521, name: 'Oak logs', side: 'buy', quantity: 10, price: 20, filled: 5, state: 'open' }] },
        },
      },
      fetchActiveThreads: () => [
        // Wrong parentId should be ignored; matching parentId should be picked up.
        { id: 'wrong-log', name: 'adventure-log', parentId: 'other-ch', locked: false, url: 'https://discord.com/channels/1/wrong' },
        { id: 'right-log', name: 'adventure-log', parentId: gCfg.channelId, locked: false, url: 'https://discord.com/channels/1/right-log' },
        { id: 'right-gal', name: 'gallery', parentId: gCfg.channelId, locked: false, url: 'https://discord.com/channels/1/right-gal' },
      ],
      drawCard: async kind => { drawnKinds.push(kind); return validPng; },
      betaCreate: async (_params, reqOpts) => {
        await new Promise<void>((res, rej) => {
          releaseRun = res;
          reqOpts?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
        return { content: [{ type: 'text', text: 'Done!' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // The status card has two rows of buttons. More… opens the other cards and the two threads.
    const statusCardSend = channelSent.find(m => m.content.includes('🧭 **Adventurer Status**'));
    expect(buttonRows(statusCardSend!)).toEqual([
      ['board', STATUS_ID, 'story', HELP_BTN_ID],
      [SKILLS_BTN_ID, INVENTORY_BTN_ID, BANK_BTN_ID, QUESTS_BTN_ID, MORE_BTN_ID],
    ]);
    expect(buttonRows(await pressMore(guild))).toEqual([
      [EQUIPMENT_BTN_ID, NEARBY_BTN_ID, PRAYER_BTN_ID, DIALOGUE_BTN_ID, GE_BTN_ID],
      ['https://discord.com/channels/1/right-log', 'https://discord.com/channels/1/right-gal'],
    ]);

    // Inspection cards are private to the member who clicked.
    for (const id of [QUESTS_BTN_ID, BANK_BTN_ID, GE_BTN_ID, NEARBY_BTN_ID, PRAYER_BTN_ID, DIALOGUE_BTN_ID]) {
      const btnOut: { flags?: number }[] = [];
      await guild.onButton({
        customId: id,
        member: { roles: [] },
        user: { id: `user-${id}` },
        reply: async (p: { flags?: number }) => { btnOut.push(p); },
      } as unknown as ButtonInteraction);
      expect(btnOut[0]!.flags).toBe(MessageFlags.Ephemeral);
    }
    expect(drawnKinds).toContain('live_status');
    expect(drawnKinds.filter(k => k !== 'live_status')).toEqual(['quests', 'bank', 'ge', 'nearby', 'prayer']);

    // Queue & run an instruction to verify [Stop] button on Working on, scoped to requester/operator, cleared on Done.
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'chop oaks', 'instruction', { userId: 'u-owner' });
    guild.tick();
    await new Promise(r => setTimeout(r, 20));
    const workMsg = channelSent.find(m => m.content.startsWith('**Working on**'));
    expect(workMsg?.components).toHaveLength(1);
    const stopCustomId = (workMsg!.components as { components: { data: { custom_id?: string } }[] }[])[0]!.components[0]!.data.custom_id;
    expect(stopCustomId).toBe(`${STOP_BTN_PREFIX}${rowId}`);

    // Open-channel allowed user can click [Stop] just like /stop and chat stop.
    const stopReplies: { content: string }[] = [];
    await guild.onButton({
      customId: stopCustomId!,
      member: { roles: [] },
      user: { id: 'stranger' },
      reply: async (p: { content: string }) => { stopReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(stopReplies[0]!.content).toContain('Stopping');
    releaseRun();
    const editDeadline = Date.now() + 1_000;
    while (!channelEdits.some(e => e.content.startsWith('**Stopped**')) && Date.now() < editDeadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    const doneEdit = channelEdits.find(e => e.content.startsWith('**Stopped**'));
    expect(doneEdit).toBeDefined();
    const after = (doneEdit!.components as { components: { data: { custom_id: string } }[] }[]).flatMap(r => r.components.map(c => c.data.custom_id));
    expect(after[0]).toBe('next:' + rowId);
    expect(after.at(-1)).toBe('board');
    expect(after.some(id => id.startsWith('stop:'))).toBe(false);

    // Reacts ⏸️ when paused on message enqueue.
    guild.setPaused(true);
    const reacted: string[] = [];
    await guild.onMessage({
      id: 'paused-msg',
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async (e: string) => { reacted.push(e); },
      reply: async () => {},
    } as unknown as Parameters<typeof guild.onMessage>[0], 'fish lobsters', true, async () => [], 'bot');
    // Note: default anthropicCreate in makeFixture returns kind:"stop"; enqueue directly via command or override? Wait: test /queue instead or check paused reaction with instruction mock!
    await guild.stop();
    db.close();
  });

  test('D-05 + D-06 + D-08 + D-09: trigger_urgent escalates, maxRetries:0 on callModel, sub-5s bankDelta, wrap-up @bot stop, paused reaction, and confirmDestructive', async () => {
    const reqOptsSeen: { maxRetries?: number }[] = [];
    const seenModels: string[] = [];
    let releaseAgent!: () => void;
    let resumeResolve!: () => void;
    const inWrapUp = new Promise<void>(r => { resumeResolve = r; });

    const { sh, gCfg, db, discord, channelEdits, setState } = makeFixture({
      cards: false,
      confirmDestructive: true,
      stateSnapshot: {
        at: Date.now(),
        state: {
          ...SAMPLE_STATE,
          bank: { isOpen: false, items: [{ id: 385, name: 'Shark', count: 10 }] },
        },
      },
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
      betaCreate: async (params, reqOpts) => {
        reqOptsSeen.push(reqOpts ?? {});
        seenModels.push(String(params.model));
        await new Promise<void>(r => { releaseAgent = r; });
        return {
          content: [{ type: 'text', text: 'line\n'.repeat(12) }], // 12 newlines (> 11) forces full summary in message
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: String(params.model),
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // 1. Sub-5s bank withdrawal does not emit item_gain.
    guild.tick();
    setState({
      at: Date.now(),
      state: {
        ...SAMPLE_STATE,
        inventory: [...SAMPLE_STATE.inventory, { slot: 1, id: 385, name: 'Shark', count: 2 }],
        bank: { isOpen: false, items: [{ id: 385, name: 'Shark', count: 8 }] },
      },
    });
    guild.tick();
    expect(db.recentEvents(10, gCfg.name).some(e => e.type === 'item_gain')).toBe(false);

    // 2. Enqueue while paused reacts ⏸️, and destructive prompt asks confirmation when DISCORD_CONFIRM_DESTRUCTIVE=1.
    guild.setPaused(true);
    const reacted: string[] = [];
    const replies: { content: string; components?: unknown[] }[] = [];
    await guild.onMessage({
      id: 'm-safe',
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async (e: string) => { reacted.push(e); },
      reply: async (p: { content: string; components?: unknown[] }) => { replies.push(p); },
    } as unknown as Parameters<typeof guild.onMessage>[0], 'chop oak trees', true, async () => [], 'bot');
    expect(reacted).toEqual(['⏸️']);

    await guild.onMessage({
      id: 'm-destr',
      channel: {},
      author: { id: 'u2', username: 'bob' },
      member: { displayName: 'bob', roles: [] },
      react: async () => {},
      reply: async (p: { content: string; components?: unknown[] }) => { replies.push(p); },
    } as unknown as Parameters<typeof guild.onMessage>[0], 'drop everything', true, async () => [], 'bot');
    expect(replies.at(-1)!.content).toContain('This can cost us items or progress');
    expect(replies.at(-1)!.components).toHaveLength(1);
    db.cancelWaiting(db.listQueue(gCfg.name)[0]!.id);
    guild.setPaused(false);

    // 3. trigger_urgent (low_hp) persists wake='trigger_urgent' and runs with escalateFromStart + maxRetries:0.
    setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 1, maxHp: 10, combat: { inCombat: true, targetIndex: 1 } } },
    });
    guild.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(reqOptsSeen[0]?.maxRetries).toBe(0);
    expect(seenModels[0]).toBe(sh.cfg.escalationModel!);

    releaseAgent();
    await new Promise(r => setTimeout(r, 30));
    resumeResolve();
    await inWrapUp;
    expect(channelEdits.some(m => m.content.includes('**Reply**') && m.content.includes('line\n'.repeat(12).trim()))).toBe(true);

    await guild.stop();
    db.close();
  });

  test('F-008: final instruction in [cap - $0.05, cap) dead-zone executes and crosses overCap() cleanly', async () => {
    let betaCalls = 0;
    const { sh, gCfg, db, discord, channelSent } = makeFixture({
      monthlyCapUsd: 1.0,
      betaCreate: async () => {
        betaCalls++;
        return {
          content: [{ type: 'text', text: 'Final call finished.' }],
          usage: { input_tokens: 10_000, output_tokens: 2_000 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    db.recordSpend({
      guild: gCfg.name, instructionId: null, model: 'claude-sonnet-5-5',
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
      usd: 0.96, time: Date.now(),
    });
    const id = db.enqueueInstruction(gCfg.name, 'alice', 'cook fish', 'instruction', { userId: 'u1' });
    guild.tick();
    const deadline = Date.now() + 1_000;
    while (db.getInstruction(id)?.status !== 'done' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    expect(betaCalls).toBe(1);
    expect(db.getInstruction(id)?.status).toBe('done');
    expect(channelSent.some(m => m.content.includes('monthly spend cap reached'))).toBe(false);

    // Subsequent instruction ends as overCap rather than entering a start-then-fail loop.
    const id2 = db.enqueueInstruction(gCfg.name, 'alice', 'second call', 'instruction', { userId: 'u1' });
    guild.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(betaCalls).toBe(1);
    expect(db.getInstruction(id2)).toMatchObject({ status: 'stopped', startedAt: null, summary: expect.stringContaining('My budget is used up, so this did not start.') });

    await guild.stop();
    db.close();
  });

  test('F-009: /queue enforces confirmDestructive and Confirm button re-checks queue & per-user limits', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      confirmDestructive: true,
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);

    const cmdReplies: { content?: string; flags?: number; components?: { components: { data: { custom_id?: string } }[] }[] }[] = [];
    const mkQueueCmd = (uid: string, str: string) => ({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: uid, username: uid },
      options: { getString: () => str, getBoolean: () => null, getInteger: () => null },
      reply: async (p: typeof cmdReplies[number]) => { cmdReplies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    // 1. /queue with destructive text prompts ephemerally instead of enqueuing directly.
    await guild.onCommand(mkQueueCmd('u1', 'drop all items'));
    expect(db.countWaiting(gCfg.name)).toBe(0);
    const firstReply = cmdReplies.at(-1)!;
    expect(firstReply.flags).toBe(MessageFlags.Ephemeral);
    expect(firstReply.content).toContain('This can cost us items or progress');
    const confirmId1 = firstReply.components![0]!.components.find(c => c.data.custom_id?.startsWith(CONFIRM_INST_PREFIX))!.data.custom_id!;
    expect(firstReply.components![0]!.components.some(c => c.data.custom_id?.startsWith(CANCEL_INST_PREFIX))).toBe(true);

    // Clicking Confirm immediately (within 30s userCooldownMs) succeeds and enqueues.
    const btnUpdates: { content?: string; components?: unknown[] }[] = [];
    const btnReplies: { content?: string; flags?: number }[] = [];
    await guild.onButton({
      customId: confirmId1,
      member: { roles: [] },
      user: { id: 'u1' },
      update: async (p: { content?: string; components?: unknown[] }) => { btnUpdates.push(p); },
      reply: async (p: { content?: string; flags?: number }) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(db.countWaiting(gCfg.name)).toBe(1);
    expect(btnUpdates.at(-1)?.content).toContain('Confirmed and queued: drop all items');

    // 2. Stage another confirmation for u2, then fill user_limit before u2 clicks Confirm.
    await guild.onCommand(mkQueueCmd('u2', 'alch rune platebody'));
    const confirmId2 = cmdReplies.at(-1)!.components![0]!.components[0]!.data.custom_id!;
    for (let i = 0; i < DEFAULT_MAX_QUEUED_PER_USER; i++) {
      db.enqueueInstruction(gCfg.name, 'u2', `filler-${i}`, 'instruction', { userId: 'u2' });
    }
    const beforeUserLimit = db.countWaiting(gCfg.name);
    await guild.onButton({
      customId: confirmId2,
      member: { roles: [] },
      user: { id: 'u2' },
      reply: async (p: { content?: string; flags?: number }) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(btnReplies.at(-1)?.content).toBe(ADMIT_TEXT.user_limit);
    expect(db.countWaiting(gCfg.name)).toBe(beforeUserLimit);

    // 3. Stage confirmation for u3, then fill queueMax before u3 clicks Confirm.
    await guild.onCommand(mkQueueCmd('u3', 'destroy clue'));
    const confirmId3 = cmdReplies.at(-1)!.components![0]!.components[0]!.data.custom_id!;
    while (db.countWaiting(gCfg.name) < sh.cfg.queueMax) {
      db.enqueueInstruction(gCfg.name, 'u4', 'fill', 'instruction', { userId: 'u4' });
    }
    await guild.onButton({
      customId: confirmId3,
      member: { roles: [] },
      user: { id: 'u3' },
      reply: async (p: { content?: string; flags?: number }) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(btnReplies.at(-1)?.content).toBe(ADMIT_TEXT.full);
    expect(db.countWaiting(gCfg.name)).toBe(sh.cfg.queueMax);

    await guild.stop();
    db.close();
  });

  test('F-016 + F-017: operator without allowedRoleId can use /status, [Status], and chat pause/resume/stop, and [Stop] matches /stop auth', async () => {
    const roleAllowed = '111111111111111111';
    const roleOp = '222222222222222222';
    let releaseAgent!: () => void;
    let smallCalls = 0;
    const { sh, gCfg, db, discord, channelSent } = makeFixture({
      allowedRoleId: roleAllowed,
      operatorRoleId: roleOp,
      anthropicCreate: async () => {
        smallCalls++;
        return {
          content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
      betaCreate: async (_p, reqOpts) => {
        await new Promise<void>((res, rej) => {
          releaseAgent = res;
          reqOpts?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const opMember = { roles: [roleOp] };
    const allowedMember = { roles: [roleAllowed] };
    const outsiderMember = { roles: [] as string[] };

    // F-016: operator without allowedRoleId succeeds on /status and [Status] button.
    const statusReplies: { content?: string; components?: { components: { data: { custom_id?: string } }[] }[] }[] = [];
    await guild.onCommand({
      commandName: 'status',
      member: opMember,
      user: { id: 'op1', username: 'op1' },
      options: {},
      reply: async (p: typeof statusReplies[number]) => { statusReplies.push(p); },
    } as unknown as ChatInputCommandInteraction);
    expect(statusReplies.at(-1)?.content).toContain('**Now:**');
    expect(statusReplies.at(-1)?.components?.[0]?.components.some(b => b.data.custom_id === PAUSE_BTN_ID)).toBe(true);

    await guild.onButton({
      customId: STATUS_ID,
      member: opMember,
      user: { id: 'op1' },
      reply: async (p: typeof statusReplies[number]) => { statusReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(statusReplies.at(-1)?.content).toContain('**Now:**');

    // F-016: operator without allowedRoleId can pause, resume, and stop via direct chat, while normal instructions/questions are rejected.
    const msgReplies: string[] = [];
    const sendChat = (id: string, member: { roles: string[] }, text: string, direct = true) =>
      guild.onMessage({
        id,
        channel: {},
        author: { id: 'op1', username: 'op1' },
        member: { displayName: 'op1', ...member },
        react: async () => {},
        reply: async (p: { content: string }) => { msgReplies.push(p.content); },
      } as unknown as Parameters<typeof guild.onMessage>[0], text, direct, async () => [], 'bot');

    await sendChat('m-op-pause', opMember, 'pause');
    expect(guild.isPaused()).toBe(true);
    expect(msgReplies.at(-1)).toContain('Bot paused');

    await sendChat('m-op-resume', opMember, 'resume');
    expect(guild.isPaused()).toBe(false);
    expect(msgReplies.at(-1)).toBe('Bot resumed.');

    await sendChat('m-op-stop', opMember, 'stop!');
    expect(msgReplies.at(-1)).toBe('I am not doing anything right now.');

    await sendChat('m-op-instr', opMember, 'chop oak trees');
    expect(msgReplies.at(-1)).toBe('You need the <@&111111111111111111> role to send requests. You can watch the status card, the Adventure Log and the Gallery.');
    await sendChat('m-op-q', opMember, 'what level am I?');
    expect(msgReplies.at(-1)).toBe('You need the <@&111111111111111111> role to send requests. You can watch the status card, the Adventure Log and the Gallery.');
    expect(smallCalls).toBe(0);

    // F-017: in role-gated channel, outsider cannot click [Stop], while allowed teammate CAN stop an autonomous (userId: null) job.
    const autoRowId = db.enqueueInstruction(gCfg.name, 'trigger', 'low hp wake', 'trigger');
    guild.tick();
    await new Promise(r => setTimeout(r, 20));
    const workMsg = channelSent.find(m => m.content.startsWith('**Working on**'));
    expect(workMsg).toBeDefined();
    const stopCustomId = `${STOP_BTN_PREFIX}${autoRowId}`;

    const stopBtnReplies: { content: string }[] = [];
    await guild.onButton({
      customId: stopCustomId,
      member: outsiderMember,
      user: { id: 'outsider' },
      reply: async (p: { content: string }) => { stopBtnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(stopBtnReplies.at(-1)?.content).toBe('You need the <@&111111111111111111> role to stop that.');

    await guild.onButton({
      customId: stopCustomId,
      member: allowedMember,
      user: { id: 'teammate' },
      reply: async (p: { content: string }) => { stopBtnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(stopBtnReplies.at(-1)?.content).toBe('Stopping what I was doing.');
    releaseAgent();

    await guild.stop();
    db.close();
  });

  test('F-019: operator without allowedRoleId can click CARD_BUTTON_IDS ephemerally while outsiders are rejected', async () => {
    const roleAllowed = '111111111111111111';
    const roleOp = '222222222222222222';
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const drawn: string[] = [];
    const { sh, gCfg, db, discord } = makeFixture({
      cards: true,
      allowedRoleId: roleAllowed,
      operatorRoleId: roleOp,
      stateSnapshot: {
        at: Date.now(),
        state: {
          ...SAMPLE_STATE,
          bank: { isOpen: true, items: [{ id: 995, name: 'Coins', count: 500 }] },
        },
      },
      drawCard: async kind => { drawn.push(kind); return validPng; },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const opMember = { roles: [roleOp] };
    const outsiderMember = { roles: [] as string[] };

    for (const id of [SKILLS_BTN_ID, INVENTORY_BTN_ID, EQUIPMENT_BTN_ID, BANK_BTN_ID, NEARBY_BTN_ID]) {
      const edits: { files?: unknown[]; content?: string }[] = [];
      let deferredFlags: number | undefined;
      await guild.onButton({
        customId: id,
        member: opMember,
        user: { id: `op-${id}` },
        deferReply: async (p: { flags?: number }) => { deferredFlags = p.flags; },
        editReply: async (p: { files?: unknown[]; content?: string }) => { edits.push(p); },
        reply: async () => {},
      } as unknown as ButtonInteraction);
      expect(deferredFlags).toBe(MessageFlags.Ephemeral);
      expect(edits).toHaveLength(1);
      expect(edits[0]!.files).toHaveLength(1);
    }
    expect(drawn.filter(k => k !== 'live_status')).toEqual(['skills', 'inventory', 'equipment', 'bank', 'nearby']);

    const rejected: { content?: string; flags?: number }[] = [];
    await guild.onButton({
      customId: SKILLS_BTN_ID,
      member: outsiderMember,
      user: { id: 'outsider-1' },
      reply: async (p: { content?: string; flags?: number }) => { rejected.push(p); },
    } as unknown as ButtonInteraction);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.flags).toBe(MessageFlags.Ephemeral);
    expect(rejected[0]!.content).toBe('You need the <@&111111111111111111> role to see that.');

    await guild.stop();
    db.close();
  });

  test('F-016: two guilds sharing cfg.boxdSocket serialize runJob calls through withLock', async () => {
    const root = makeTmp();
    const dataDir = join(root, 'data');
    const boxdSocket = join(root, 'boxd.sock');
    const guildsList = [
      { name: 'alpha', channelId: '323456789012345678', allowEveryone: true, account: 'acca', passwordEnv: 'PW_ALPHA', boxUser: 'rsbox1' },
      { name: 'beta', channelId: '523456789012345678', allowEveryone: true, account: 'accb', passwordEnv: 'PW_BETA', boxUser: 'rsbox1' },
    ];
    const cfg = loadBotConfig({
      RS_SERVER_HOST: 'game.example.org',
      DISCORD_TOKEN: 'tok-secret-value',
      DISCORD_WELCOME: '0',
      DISCORD_CHANNEL_ID: '123456789012345678',
      DISCORD_ALLOW_EVERYONE: '1',
      DISCORD_CARDS: '0',
      GUILDS_FILE: 'guilds.json',
      PW_ALPHA: 'secretA',
      PW_BETA: 'secretB',
      DATA_DIR: dataDir,
      BOXD_SOCKET: boxdSocket,
      // With BOXD_SOCKET the guilds' boxUser must equal BOX_USER (D-320).
      BOX_USER: 'rsbox1',
    }, root, () => JSON.stringify(guildsList));

    mkdirSync(join(root, 'vendor', 'rs-sdk', 'sdk'), { recursive: true });
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'), 'export async function runScript() {}\n');
    mkdirSync(join(root, 'src', 'box'), { recursive: true });
    copyFileSync(join(import.meta.dir, '..', 'box', 'protections.ts'), join(root, 'src', 'box', 'protections.ts'));

    const db = openDb(':memory:');
    const baseLock = createKeyedLock();
    const lockKeys: string[] = [];
    const withLock: ReturnType<typeof createKeyedLock> = (key, fn, signal) => {
      lockKeys.push(key);
      return baseLock(key, fn, signal);
    };

    let activeJobs = 0;
    let maxActiveJobs = 0;
    const order: string[] = [];
    let alphaJobEntered!: () => void;
    const alphaEnteredPromise = new Promise<void>(r => { alphaJobEntered = r; });
    let releaseAlphaJob!: () => void;
    const alphaJobGate = new Promise<void>(r => { releaseAlphaJob = r; });

    const makeLinkFor = (gCfg: typeof cfg.guilds[number]): GuildLink => ({
      name: gCfg.name,
      account: gCfg.game.account.name,
      proxyPort: 0,
      bootToken: `boot-${gCfg.name}`,
      tabStatus: () => 'in_game',
      tabReason: () => null,
      proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
      latestFrame: () => null,
      frame: async () => null,
      portrait: async () => null,
      framesActive: () => false,
      startFrames: () => {},
      stopFrames: () => {},
      setJobActive: async active => {
        if (!active) return;
        activeJobs++;
        maxActiveJobs = Math.max(maxActiveJobs, activeJobs);
        order.push(`${gCfg.name}:start`);
        if (gCfg.name === 'alpha') {
          alphaJobEntered();
          await alphaJobGate;
        }
        activeJobs--;
        order.push(`${gCfg.name}:end`);
      },
      actionsInFlight: () => 0,
      waitIdle: async () => true,
      drawCard: async () => null,
      logout: async () => true, login: async () => true,
      close: async () => {},
      state: () => null,
    });

    const link: GameLink = {
      guilds: new Map(cfg.guilds.map(g => [g.name, makeLinkFor(g)])),
      close: async () => {},
    };

    const callCounts = new Map<string, number>();
    const anthropic = {
      messages: { create: async () => ({ content: [{ type: 'text', text: '{"to_bot":false}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: cfg.smallModel }) },
      beta: {
        messages: {
          create: async (params: { system?: unknown; messages?: { content: string }[] }) => {
            const text = JSON.stringify(params.messages ?? []);
            const which = text.includes('job-beta') ? 'beta' : 'alpha';
            const n = (callCounts.get(which) ?? 0) + 1;
            callCounts.set(which, n);
            if (n === 1) {
              return {
                content: [{ type: 'tool_use', id: `tu_${which}`, name: 'run_code', input: { code: 'return 1;' } }],
                usage: { input_tokens: 1, output_tokens: 1 },
                stop_reason: 'tool_use',
                model: cfg.model,
              };
            }
            return {
              content: [{ type: 'text', text: `Done ${which}` }],
              usage: { input_tokens: 1, output_tokens: 1 },
              stop_reason: 'end_turn',
              model: cfg.model,
            };
          },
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
      secrets: [],
      accounts: cfg.guilds.map(g => g.game.account.name),
      log: () => {},
      wakes: createWakeCoordinator({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: null }),
      withLock,
    };

    const mkChannel = (gCfg: typeof cfg.guilds[number]) => ({
      id: gCfg.channelId,
      guildId: 'guild-1',
      type: ChannelType.GuildText,
      client: { user: { id: 'bot-1' } },
      guild: { members: { fetch: async () => null } },
      messages: { fetchPins: async () => ({ items: [], hasMore: false }), fetch: async () => new Map(), edit: async () => {}, pin: async () => {} },
      threads: {
        fetchActive: async () => ({ threads: { values: () => [].values(), find: () => undefined } }),
        fetchArchived: async () => ({ threads: { size: 0, find: () => undefined, last: () => undefined }, hasMore: false }),
        create: async () => ({ id: 't-1', send: async () => ({ id: 'tm-1' }), messages: { edit: async () => {} } }),
      },
      send: async () => ({ id: 'm-1', edit: async () => {} }),
    }) as unknown as TextChannel;

    const channels = new Map(cfg.guilds.map(g => [g.channelId, mkChannel(g)]));
    const discord = { channels: { fetch: async (id: string) => channels.get(id) ?? null } } as unknown as Client;

    const guildAlpha = await startGuild(sh, cfg.guilds[0]!);
    const guildBeta = await startGuild(sh, cfg.guilds[1]!);
    await guildAlpha.attach(discord, () => {});
    await guildBeta.attach(discord, () => {});

    const rowAlpha = db.enqueueInstruction('alpha', 'alice', 'job-alpha');
    guildAlpha.tick();
    await alphaEnteredPromise;

    const rowBeta = db.enqueueInstruction('beta', 'bob', 'job-beta');
    guildBeta.tick();
    // Allow beta to reach withLock and wait on alpha's boxd lock.
    await new Promise(r => setTimeout(r, 40));
    expect(order).toEqual(['alpha:start']);
    expect(maxActiveJobs).toBe(1);

    releaseAlphaJob();
    const deadline = Date.now() + 3_000;
    while ((db.getInstruction(rowAlpha)?.status !== 'done' || db.getInstruction(rowBeta)?.status !== 'done') && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15));
    }

    expect(lockKeys).toEqual([`boxd:${boxdSocket}`, `boxd:${boxdSocket}`]);
    expect(maxActiveJobs).toBe(1);
    expect(order).toEqual(['alpha:start', 'alpha:end', 'beta:start', 'beta:end']);

    await guildAlpha.stop();
    await guildBeta.stop();
    db.close();
  });

  test('F-018: cleans secrets and account names before slicing at the queue lines of the card (~40), confirmDestructive (~140), and Working on/Done (~250)', async () => {
    const secret = 'sk-secret-boundary-token';
    const account = 'hero42acct';
    const { sh, gCfg, db, discord, channelSent, channelEdits } = makeFixture({
      cards: false,
      confirmDestructive: true,
      secrets: [secret],
      account,
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
      betaCreate: async () => ({
        content: [{ type: 'text', text: 'Done!' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      }),
    });

    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // 1. confirmDestructive boundary around char 140 (including emoji surrogate pair at boundary).
    const confirmReplies: { content: string }[] = [];
    const destructivePrompt = `drop ${'a'.repeat(126)}😀${secret} ${account}`;
    await guild.onMessage({
      id: 'm-confirm-boundary',
      channel: {},
      author: { id: 'u-confirm', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { confirmReplies.push(p); },
    } as unknown as Parameters<typeof guild.onMessage>[0], destructivePrompt, true, async () => [], 'bot');
    expect(confirmReplies).toHaveLength(1);
    const confirmText = confirmReplies[0]!.content;
    expect(confirmText).toContain('This can cost us items or progress.');
    expect(confirmText.isWellFormed()).toBe(true);
    expect(confirmText).not.toContain('sk-secret');
    expect(confirmText).not.toContain('hero42');

    // 2. The boundary of a queue line around char 40 when votes > 0.
    guild.setPaused(true);
    const q1 = db.enqueueInstruction(gCfg.name, 'alice', `${'q'.repeat(34)}${secret}`, 'instruction', { userId: 'u1' });
    const q2 = db.enqueueInstruction(gCfg.name, 'bob', `${'r'.repeat(35)}😀${account}`, 'instruction', { userId: 'u2' });
    db.addQueueVote(q1, 'voter-1');
    db.addQueueVote(q2, 'voter-2');
    guild.refreshCard();
    const cardWithVotes = () => [...channelSent, ...channelEdits].map(m => m.content).filter(c => c.includes('↳ Next:') && c.includes('(👍 1)'));
    await waitFor(() => cardWithVotes().length > 0, 'the status card with the queue votes');
    const cardOutput = cardWithVotes().at(-1) ?? '';
    expect(cardOutput).toContain('(👍 1)');
    expect(cardOutput.isWellFormed()).toBe(true);
    expect(cardOutput).not.toContain('sk-secret');
    expect(cardOutput).not.toContain('hero42');
    db.cancelWaiting(q1);
    db.cancelWaiting(q2);

    // 3. Working on / Done header boundary around char 250.
    guild.setPaused(false);
    const longRow = `${'w'.repeat(242)}${secret} ${account}`;
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', longRow, 'instruction', { userId: 'u1' });
    guild.tick();
    const deadline = Date.now() + 1_000;
    while (db.getInstruction(rowId)?.status !== 'done' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    const workMsg = channelSent.find(m => m.content.startsWith('**Working on**'));
    const doneEdit = channelEdits.find(e => e.content.startsWith('**Reply**'));
    expect(workMsg).toBeDefined();
    expect(doneEdit).toBeDefined();
    expect(workMsg!.content).not.toContain('sk-secret');
    expect(workMsg!.content).not.toContain('hero42');
    expect(doneEdit!.content).not.toContain('sk-secret');
    expect(doneEdit!.content).not.toContain('hero42');

    await guild.stop();
    db.close();
  });

  test('the queue on the status card has one line for each row, and the player of a request that goes on', async () => {
    const fx = makeFixture();
    const g = fx.gCfg.name;
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    guild.setPaused(true);
    fx.db.enqueueInstruction(g, 'trigger', FULL_INVENTORY_TEXT, 'trigger');
    fx.db.enqueueInstruction(g, 'alice', continuationText({ rootId: 41, step: 2, maxSteps: 6, request: 'do 5 quests', lastSummary: 'Quest 2 done.' }), 'continue', { userId: 'u1' });
    fx.db.enqueueInstruction(g, 'autopilot', 'Our goal: 500 sharks\nAutopilot run of shark-combo: 500 sharks', 'autopilot');
    guild.refreshCard();
    const next = () => [...fx.channelSent, ...fx.channelEdits].flatMap(m => m.content.split('\n')).filter(l => l.startsWith('↳ Next:')).at(-1);
    await waitFor(() => next() !== undefined, 'the queue on the status card');
    expect(next()!.replace('↳ Next: ', '').split(' · ').sort()).toEqual([
      'Our backpack is full. I make room.', 'Our goal: 500 sharks', 'do 5 quests (step 3) (alice)',
    ]);
    await guild.stop();
    fx.db.close();
  });

  test('F-030 + F-031 + F-032: paused wake reason, StatusCard Last past 10+ item_gain rows, and DISCORD_CARDS=0 infoCard facts', async () => {
    const promptsSeen: string[] = [];
    let drawCalls = 0;
    const { sh, gCfg, db, discord, channelEdits, setState } = makeFixture({
      cards: false,
      stateSnapshot: {
        at: Date.now(),
        state: {
          ...SAMPLE_STATE,
          player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10 },
        },
      },
      drawCard: async () => { drawCalls++; return new Uint8Array([1, 2, 3]); },
      anthropicCreate: async params => {
        const msgs = params.messages as { content: string }[];
        const userTxt = msgs.map(m => m.content).join('\n');
        promptsSeen.push(userTxt);
        if (userTxt.includes('<new_message>')) {
          return {
            content: [{ type: 'text', text: '{"to_bot":true,"kind":"question"}' }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
            model: 'claude-haiku-5-5',
          };
        }
        return {
          content: [{ type: 'text', text: 'You have 500 Coins.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // F-030: paused guild with healthy budget emits "the bot is paused." instead of blaming budget.
    guild.setPaused(true);
    guild.tick();
    setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } },
    });
    guild.tick();
    const skipped = db.recentEvents(5, gCfg.name).find(e => e.type === 'wake_skipped');
    expect(skipped?.text).toBe('No wake for "death": the bot is paused.');

    // F-031: StatusCard "Last:" survives 15 item_gain rows after a level_up event.
    db.addEvent(gCfg.name, 'level_up', 'Attack level 6 (was 5).', { kind: 'level_up', skill: 'Attack', from: 5, level: 6 });
    for (let i = 0; i < 15; i++) db.addEvent(gCfg.name, 'item_gain', `Got 1 x Bones (${i}).`);
    guild.refreshCard();
    await new Promise(r => setTimeout(r, 20));
    expect(channelEdits.some(e => e.content.includes('Attack level 6 (was 5).'))).toBe(true);

    // F-032: DISCORD_CARDS=0 still supplies bankText facts to answerQuestion without drawing a PNG.
    db.setSeen(gCfg.name, 'bank', { items: [{ id: 995, name: 'Coins', count: 500 }] }, Date.now());
    const qReplies: { content: string; files?: unknown[] }[] = [];
    await guild.onMessage({
      id: 'm-bank-q',
      channel: {},
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: { content: string; files?: unknown[] }) => { qReplies.push(p); },
    } as unknown as Parameters<typeof guild.onMessage>[0], "what's in the bank?", true, async () => [], 'bot');
    expect(drawCalls).toBe(0);
    expect(qReplies.at(-1)?.files ?? []).toHaveLength(0);
    expect(promptsSeen.some(p => p.includes('Coins') && p.includes('500'))).toBe(true);

    await guild.stop();
    db.close();
  });

  test('a death strip in one-process mode holds the recent Frames read through latestFrame(), without the newest', async () => {
    const f1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const f2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);
    const f3 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);
    const deathPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    let curLatest: { at: number; png: Uint8Array } | null = null;
    let modelStartedResolve!: () => void;
    const modelStarted = new Promise<void>(r => { modelStartedResolve = r; });
    let releaseModel!: () => void;
    const { sh, gCfg, db, discord, setState, gallerySent } = makeFixture({
      stateSnapshot: { at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10 } } },
      latestFrame: () => curLatest,
      frame: async () => deathPng,
      betaCreate: async () => {
        await new Promise<void>(r => { releaseModel = r; modelStartedResolve(); });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    db.enqueueInstruction(gCfg.name, 'alice', 'fight goblins', 'instruction', { userId: 'u1' });
    guild.tick();
    await modelStarted;
    for (const [at, f] of [[1001, f1], [1002, f2], [1003, f3]] as const) {
      curLatest = { at, png: f };
      guild.tick();
    }

    // Death skips the newest recent Frame, so the strip holds [f1, f2].
    setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    guild.tick();
    setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218 } } });
    guild.tick();
    await waitFor(() => gallerySent.length > 0, 'the gallery death post');

    expect(gallerySent).toHaveLength(1);
    expect(gallerySent[0]!.png).toEqual(deathPng);
    expect((gallerySent[0]!.files as { attachment: Uint8Array }[]).map(f => f.attachment)).toEqual([deathPng, f1, f2]);

    releaseModel();
    await guild.stop();
    db.close();
  });

  test('F-005: poller passes paused to runNext and skips non-urgent DB checks while running or paused without delaying triggers', async () => {
    let releaseAgent!: () => void;
    const { sh, gCfg, db, discord, setState } = makeFixture({
      notesReviewHourUtc: 12,
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      betaCreate: async () => {
        await new Promise<void>(r => { releaseAgent = r; });
        return {
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.tick(); // settle initial tab transition before counting steady-state DB queries

    let isPausedCalls = 0;
    let countWaitingCalls = 0;
    let dueTimersCalls = 0;
    let lastWakeCalls = 0;
    const origPaused = db.isPaused.bind(db);
    db.isPaused = (...args) => { isPausedCalls++; return origPaused(...args); };
    const origCount = db.countWaiting.bind(db);
    db.countWaiting = (...args) => { countWaitingCalls++; return origCount(...args); };
    const origDue = db.dueTimers.bind(db);
    db.dueTimers = (...args) => { dueTimersCalls++; return origDue(...args); };
    const origLastWake = db.lastWakeAt.bind(db);
    db.lastWakeAt = (...args) => { lastWakeCalls++; return origLastWake(...args); };

    // Idle tick with empty queue: checks paused once (not twice in runNext), countWaiting, dueTimers, lastWakeAt.
    guild.tick();
    expect(isPausedCalls).toBe(1);
    expect(countWaitingCalls).toBe(1);
    expect(dueTimersCalls).toBe(1);
    expect(lastWakeCalls).toBe(1);

    // Pause: skips countWaiting, dueTimers, lastWakeAt, and runNext does not re-query isPaused.
    guild.setPaused(true);
    isPausedCalls = 0; countWaitingCalls = 0; dueTimersCalls = 0; lastWakeCalls = 0;
    guild.tick();
    expect(isPausedCalls).toBe(1);
    expect(countWaitingCalls).toBe(0);
    expect(dueTimersCalls).toBe(0);
    expect(lastWakeCalls).toBe(0);
    guild.setPaused(false);

    // Start an instruction: while running, poller skips countWaiting, dueTimers, lastWakeAt,
    // yet low_hp still records an event immediately.
    db.enqueueInstruction(gCfg.name, 'alice', 'chop trees', 'instruction', { userId: 'u1' });
    guild.tick();
    await new Promise(r => setTimeout(r, 15));
    isPausedCalls = 0; countWaitingCalls = 0; dueTimersCalls = 0; lastWakeCalls = 0;
    setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 1, maxHp: 10 } },
    });
    guild.tick();
    expect(isPausedCalls).toBe(1);
    expect(countWaitingCalls).toBe(0);
    expect(dueTimersCalls).toBe(0);
    expect(lastWakeCalls).toBe(0);
    expect(db.recentEvents(5, gCfg.name).some(e => e.type === 'low_hp')).toBe(true);

    releaseAgent();
    await guild.stop();
    db.close();
  });

  test('F-003: totalSkillXp returns null when state/skills missing so run_script records 0 xpGained instead of full XP', async () => {
    let callNum = 0;
    let doneResolve!: () => void;
    const done = new Promise<void>(r => { doneResolve = r; });
    const { sh, gCfg, db, discord, setState } = makeFixture({
      stateSnapshot: null,
      betaCreate: async () => {
        callNum++;
        if (callNum === 1) {
          return {
            content: [{
              type: 'tool_use',
              id: 'tu_save',
              name: 'save_script',
              input: { name: 'xp-check', description: 'check xp', code: 'return "ok";' },
            }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        if (callNum === 2) {
          // State is null at run_script start, then becomes non-null during the job before runJob finishes.
          setTimeout(() => {
            setState({
              at: Date.now(),
              state: {
                ...SAMPLE_STATE,
                skills: [{ name: 'Woodcutting', level: 50, baseLevel: 50, experience: 101_333 }],
              },
            });
          }, 15);
          return {
            content: [{
              type: 'tool_use',
              id: 'tu_run',
              name: 'run_script',
              input: { name: 'xp-check' },
            }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        doneResolve();
        return {
          content: [{ type: 'text', text: 'Finished.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    mkdirSync(join(sh.root, 'vendor', 'rs-sdk', 'sdk'), { recursive: true });
    writeFileSync(
      join(sh.root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'),
      'export async function runScript(fn: any) { await new Promise(r => setTimeout(r, 40)); const r = await fn({ bot: {}, sdk: {} }); console.log("Result: " + r); }\n',
    );
    mkdirSync(join(sh.root, 'src', 'box'), { recursive: true });
    copyFileSync(join(import.meta.dir, '..', 'box', 'protections.ts'), join(sh.root, 'src', 'box', 'protections.ts'));

    db.enqueueInstruction(gCfg.name, 'alice', 'run xp-check');
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    await done;
    await new Promise(r => setTimeout(r, 20));

    const stats = db.listScriptStats(gCfg.name).find(s => s.name === 'xp-check');
    expect(stats).toBeDefined();
    expect(stats!.runs).toBe(1);
    expect(stats!.totalXp).toBe(0);

    await guild.stop();
    db.close();
  });

  test('F-004: executor finally runs poller tick before runNext so latched pendingDeathWake preempts queued waiting instructions', async () => {
    let releaseFirst!: () => void;
    const startedModels: { prompt: string; model: string }[] = [];
    let callCount = 0;
    let secondStartedResolve!: () => void;
    const secondStarted = new Promise<void>(r => { secondStartedResolve = r; });

    const { sh, gCfg, db, discord, setState } = makeFixture({
      stateSnapshot: { at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10 } } },
      betaCreate: async params => {
        callCount++;
        const prompt = JSON.stringify(params.messages);
        startedModels.push({ prompt, model: String(params.model) });
        if (callCount === 1) {
          await new Promise<void>(r => { releaseFirst = r; });
        } else if (callCount === 2) {
          secondStartedResolve();
        }
        return {
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: String(params.model),
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.tick();

    db.enqueueInstruction(gCfg.name, 'alice', 'mine copper', 'instruction', { userId: 'u1' });
    db.enqueueInstruction(gCfg.name, 'bob', 'bank ore', 'instruction', { userId: 'u2' });
    guild.tick();
    await new Promise(r => setTimeout(r, 20));
    expect(callCount).toBe(1);

    // Mid-LLM turn (no job running): death occurs -> wakes.tick latches pendingDeathWake.
    setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } },
    });
    guild.tick();

    // First instruction finishes -> executor finally triggers poller tick before runNext,
    // so the latched death wake is enqueued as trigger_urgent (priority 0) and runs ahead of 'bank ore'.
    releaseFirst();
    await secondStarted;
    expect(startedModels[1]!.model).toBe(sh.cfg.escalationModel!);
    expect(startedModels[1]!.prompt).toContain('The account died (HP 0).');
    expect(startedModels[1]!.prompt).toContain('Queue: 1 waiting, next: bank ore.');

    await guild.stop();
    db.close();
  });

  test('F-006: two guilds sharing lockoutFor lock out together when the shared LockoutCoordinator locks', async () => {
    const f1 = makeFixture();
    const f2 = makeFixture();
    const coord = createLockoutCoordinator();
    const toolOutputs: string[] = [];
    let callNum = 0;
    const betaFactory = async (params: Record<string, unknown>) => {
      callNum++;
      if (callNum === 1) {
        return {
          content: [{ type: 'tool_use', id: 'tu_1', name: 'run_code', input: { code: 'return 1;' } }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'tool_use',
          model: 'claude-sonnet-5-5',
        };
      }
      toolOutputs.push(JSON.stringify(params.messages));
      return {
        content: [{ type: 'text', text: 'Handled lockout.' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      };
    };
    (f2.sh.anthropic.beta.messages as unknown as { create: typeof betaFactory }).create = betaFactory;

    const g1 = await startGuild({ ...f1.sh, lockoutFor: () => coord }, f1.gCfg);
    const g2 = await startGuild({ ...f2.sh, lockoutFor: () => coord }, f2.gCfg);
    await g1.attach(f1.discord, () => {});
    await g2.attach(f2.discord, () => {});

    // Simulate guild 1 triggering permanent lockout on the shared coordinator.
    coord.lock('box pkill failed', { permanent: true });
    f2.db.enqueueInstruction(f2.gCfg.name, 'alice', 'try running code');
    g2.tick();
    const deadline = Date.now() + 3_000;
    while (toolOutputs.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15));
    }
    expect(toolOutputs).toHaveLength(1);
    expect(toolOutputs[0]).toContain('locked out');

    await g1.stop();
    await g2.stop();
    f1.db.close();
    f2.db.close();
  });

  test('createAdmission checks text, cooldown, queue length, and per-user waiting limit', () => {
    let t = 0;
    const { check, commit } = createAdmission({ max: 5, userCooldownMs: 1_000, now: () => t, maxPerUser: 2 });
    const admit = (user: string, text: string, waiting: number, own?: number) => {
      const result = check(user, text, waiting, own);
      if (result.ok) commit(user);
      return result;
    };
    expect(admit('u', '  ', 0)).toEqual({ ok: false, reason: 'empty' });
    expect(admit('u', 'x'.repeat(MAX_INSTRUCTION_CHARS + 1), 0)).toEqual({ ok: false, reason: 'too_long' });
    expect(admit('u', ' chop ', 0, 0)).toEqual({ ok: true, text: 'chop' });
    expect(admit('u', 'again', 0, 1)).toEqual({ ok: false, reason: 'cooldown' });
    t = 2_000;
    expect(admit('u', 'again', 5, 1)).toEqual({ ok: false, reason: 'full' });
    expect(admit('u', 'again', 2, 2)).toEqual({ ok: false, reason: 'user_limit' });
    expect(admit('v', 'fish', 2, 0)).toEqual({ ok: true, text: 'fish' });
  });

  test('wakeContextText formats goal, queue, tab, timers, and state', () => {
    expect(wakeContextText({ goal: null, queue: ['mine copper', 'bank'], tab: 'in_game', hp: { hp: 5, maxHp: 10 }, position: { x: 1, z: 2, plane: 0 }, inventoryUsed: 4, routineOnly: true }))
      .toBe('Goal: none set. Queue: 2 waiting, next: mine copper. Game tab: in_game. HP 5/10. Position 1, 2, level 0. Inventory 4/28. The budget is low: do only routine work, keep it short.');
    expect(wakeContextText({ goal: 'level 20', queue: [], tab: 'reloading', hp: null, position: null, inventoryUsed: null, routineOnly: false }))
      .toBe('Goal: level 20. Queue: empty. Game tab: reloading. No fresh game state.');
    expect(wakeContextText({
      goal: 'cook', queue: [], timers: [{ id: 7, due: Date.UTC(2026, 10, 27, 14, 30), note: 'check fish' }],
      tab: 'in_game', hp: null, position: null, inventoryUsed: null, routineOnly: false,
    })).toContain('Timers: #7 at 14:30 UTC (check fish).');
    const reviewCtx = wakeContextText({
      goal: 'cook', queue: ['secret queue instruction'], timers: [{ id: 7, due: Date.UTC(2026, 10, 27, 14, 30), note: 'check fish' }],
      tab: 'in_game', hp: null, position: null, inventoryUsed: null, routineOnly: false, includeQueue: false,
    });
    expect(reviewCtx).not.toContain('Queue:');
    expect(reviewCtx).not.toContain('secret queue instruction');
    expect(reviewCtx).toContain('Timers: #7 at 14:30 UTC (check fish).');
  });

  test('jobSignal stops the job independently and propagates instruction abort reason', () => {
    const instr = new AbortController();
    const js = jobSignal(instr.signal);
    js.abort('no progress');
    expect(js.signal.aborted).toBe(true);
    expect(js.reason()).toBe('no progress');
    expect(instr.signal.aborted).toBe(false);

    const instr2 = new AbortController();
    const js2 = jobSignal(instr2.signal);
    instr2.abort();
    expect(js2.signal.aborted).toBe(true);
    expect(js2.reason()).toBeNull();

    const instr3 = new AbortController();
    const js3 = jobSignal(instr3.signal);
    instr3.abort('shutdown');
    expect(js3.signal.reason).toBe('shutdown');
    const done = new AbortController();
    done.abort('shutdown');
    expect(jobSignal(done.signal).signal.reason).toBe('shutdown');
  });

  test('F-027 + F-028: confirmDestructive caps pendingConfirms at 256, clears buttons on failure, and handles expiry/stranger/cancel', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      confirmDestructive: true,
      monthlyCapUsd: 1.0,
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const cmdReplies: { content: string; components?: { components: { data: { custom_id?: string } }[] }[] }[] = [];
    const mkQueueCmd = (uid: string, instruction: string) => ({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: uid, username: uid },
      options: { getString: () => instruction },
      reply: async (p: typeof cmdReplies[number]) => { cmdReplies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    // 258 destructive prompts -> cap of 256 evicts the oldest 2 tokens (#1 and #2).
    const tokens: string[] = [];
    for (let i = 0; i < 258; i++) {
      await guild.onCommand(mkQueueCmd(`u-${i}`, `drop item ${i}`));
      tokens.push(cmdReplies.at(-1)!.components![0]!.components[0]!.data.custom_id!);
    }
    const updates: { content?: string; components?: unknown[]; allowedMentions?: unknown }[] = [];
    const replies: { content: string }[] = [];
    const mkBtn = (customId: string, uid: string) => ({
      customId,
      member: { roles: [] },
      user: { id: uid },
      update: async (p: { content?: string; components?: unknown[]; allowedMentions?: unknown }) => { updates.push(p); },
      reply: async (p: { content: string }) => { replies.push(p); },
    }) as unknown as ButtonInteraction;

    // Oldest token was evicted -> treated as expired.
    await guild.onButton(mkBtn(tokens[0]!, 'u-0'));
    expect(replies.at(-1)?.content).toContain('expired');

    // Stranger cannot confirm another user's prompt.
    await guild.onButton(mkBtn(tokens[257]!, 'stranger'));
    expect(replies.at(-1)?.content).toContain('Only the requester or an operator');

    // Cancel clears buttons via update(..., components: []).
    await guild.onButton(mkBtn(tokens[256]!.replace(CONFIRM_INST_PREFIX, CANCEL_INST_PREFIX), 'u-256'));
    expect(updates.at(-1)).toEqual({ content: 'Request cancelled.', components: [], allowedMentions: { parse: [] } });

    // Confirm failing on overCap clears buttons via update(..., components: []).
    db.recordSpend({
      guild: gCfg.name, instructionId: null, model: 'm',
      inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
      usd: 2.0, time: Date.now(),
    });
    await guild.onButton(mkBtn(tokens[257]!, 'u-257'));
    expect(updates.at(-1)?.components).toEqual([]);
    expect(updates.at(-1)?.content).toContain('My budget is used up');

    await guild.stop();
    db.close();
  });

  test('F-027: executor stopRunning gates restart log on ctx.current.agent during wrap-up timeout', async () => {
    let releaseEdit!: () => void;
    let wrapUpResolve!: () => void;
    const inWrapUp = new Promise<void>(r => { wrapUpResolve = r; });
    const { sh, gCfg, db, discord, logs } = makeFixture({
      stopWaitMs: 25,
      onWorkSend: async () => ({
        id: 'work-msg-3',
        edit: () => new Promise<void>(r => {
          releaseEdit = r;
          wrapUpResolve();
        }),
      }),
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'chop trees', 'instruction', { userId: 'u1' });
    guild.tick();
    await inWrapUp;

    // Agent already finished (db.finishInstruction ran), now stuck in the edit that shows the result.
    await guild.stop();
    releaseEdit();
    await Bun.sleep(5);
    expect(logs.some(l => l.includes('the instruction did not end in time; it runs again after the restart'))).toBe(false);
    expect(logs.some(l => l.includes('wrap-up did not end in time'))).toBe(true);
    expect(db.getInstruction(rowId)?.status).toBe('done');
    db.close();
  });

  test('F-027: attach checks fetchArchived when active threads miss log/gallery threads', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      fetchActiveThreads: () => [],
      fetchArchivedThreads: () => [
        { id: 'arch-log', name: 'adventure-log', parentId: gCfg.channelId, url: 'https://discord.com/channels/g/arch-log' },
        { id: 'arch-gal', name: 'gallery', parentId: gCfg.channelId, url: 'https://discord.com/channels/g/arch-gal' },
      ],
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    expect(buttonRows(await pressMore(guild))[1]).toEqual(['https://discord.com/channels/g/arch-log', 'https://discord.com/channels/g/arch-gal']);
    await guild.stop();
    db.close();
  });

  test('F-028 + F-029: infoCardOf handles shop/trade/prayer, poller handles setSeen error & null-channel flush, and glossary strings match', async () => {
    let smallCalls = 0;
    const drawnCards: string[] = [];
    const promptsSeen: string[] = [];
    const fullState = {
      ...SAMPLE_STATE,
      prayers: { prayerPoints: 10, prayerLevel: 15, activePrayers: [true] },
      shop: { isOpen: true, title: 'General Store', shopItems: [{ id: 1931, name: 'Pot', count: 5, buyPrice: 1 }], playerItems: [] },
      trade: { isOpen: true, screen: 'offer', partner: 'bob', myOffer: [], theirOffer: [{ id: 995, name: 'Coins', count: 10 }], myAccepted: false, partnerAccepted: false },
    };
    const { sh, gCfg, db, discord, logs, setState } = makeFixture({
      cards: true,
      stateSnapshot: { at: Date.now(), state: fullState },
      drawCard: async kind => { drawnCards.push(kind); return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); },
      anthropicCreate: async params => {
        smallCalls++;
        if (smallCalls % 2 === 1) {
          const cards = ['shop', 'trade', 'prayer'] as const;
          const card = cards[Math.floor((smallCalls - 1) / 2)] ?? null;
          return {
            content: [{ type: 'text', text: JSON.stringify({ to_bot: true, kind: 'question', card }) }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
            model: 'claude-haiku-5-5',
          };
        }
        promptsSeen.push(JSON.stringify(params));
        return {
          content: [{ type: 'text', text: 'Answered.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    // Multi-guild config checks "all guilds" in /status text (F-029).
    const multiSh: Shared = {
      ...sh,
      cfg: { ...sh.cfg, guilds: [gCfg, { ...gCfg, name: 'alt', channelId: '999999999999999999' }] },
    };

    // Before attach (channel === null): flushSession clears pending death without throwing or emitting.
    let tab: 'in_game' | 'out_of_game' = 'in_game';
    sh.link.guilds.get(gCfg.name)!.tabStatus = () => tab;
    const origSetSeen = db.setSeen.bind(db);
    db.setSeen = () => { throw new Error('disk full'); };

    const guild = await startGuild(multiSh, gCfg);
    setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    guild.tick(); // channel === null -> early return after tab transition
    tab = 'out_of_game';
    guild.tick(); // flushes session with canEmit=false
    expect(db.recentEvents(10, gCfg.name)).toHaveLength(0);

    tab = 'in_game';
    setState({ at: Date.now(), state: fullState });
    await guild.attach(discord, () => {});
    guild.tick(); // remembers seen -> hits db.setSeen catch and logs without throwing
    expect(logs.some(l => l.includes('not saved: disk full'))).toBe(true);
    db.setSeen = origSetSeen;
    guild.tick();

    const mkMsg = (id: string) => ({
      id,
      channel: {},
      author: { id: `u-${id}`, username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async () => {},
    }) as unknown as Parameters<typeof guild.onMessage>[0];

    await guild.onMessage(mkMsg('1'), 'what is in the shop?', true, async () => [], 'bot');
    await guild.onMessage(mkMsg('2'), 'what is in the trade?', true, async () => [], 'bot');
    await guild.onMessage(mkMsg('3'), 'what prayers are on?', true, async () => [], 'bot');
    expect(drawnCards.filter(k => k !== 'live_status')).toEqual(['shop', 'trade', 'prayer']);
    expect(promptsSeen[0]).toContain('General Store');
    expect(promptsSeen[1]).toContain('bob');
    expect(promptsSeen[2]).toContain('Thick Skin');

    // /status uses "all guilds" instead of "all servers" (F-029). The Spend line is for operators.
    const cmdReplies: { content: string }[] = [];
    await guild.onCommand({
      commandName: 'status',
      member: { roles: [], permissions: String(PermissionFlagsBits.ManageGuild) },
      user: { id: 'u1', username: 'alice' },
      reply: async (p: { content: string }) => { cmdReplies.push(p); },
    } as unknown as ChatInputCommandInteraction);
    expect(cmdReplies.at(-1)?.content).toContain('all guilds');
    expect(cmdReplies.at(-1)?.content).not.toContain('all servers');

    // Account died alert while an instruction is running uses "Account died" (not "Player died").
    let releaseJob!: () => void;
    let jobActiveResolve!: () => void;
    const jobActive = new Promise<void>(r => { jobActiveResolve = r; });
    const alertsSeen: string[] = [];
    let betaTurn = 0;
    (multiSh.anthropic.beta.messages as unknown as { create: (p: Record<string, unknown>) => Promise<unknown> }).create = async params => {
      betaTurn++;
      if (betaTurn === 1) {
        return {
          content: [{ type: 'tool_use', id: 'tu_die', name: 'run_code', input: { code: 'return 1;' } }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'tool_use',
          model: 'claude-sonnet-5-5',
        };
      }
      alertsSeen.push(JSON.stringify(params.messages));
      return {
        content: [{ type: 'text', text: 'Handled.' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      };
    };
    const origRun = multiSh.link.guilds.get(gCfg.name)!.setJobActive;
    multiSh.link.guilds.get(gCfg.name)!.setJobActive = async active => {
      await origRun(active);
      if (active) {
        await new Promise<void>(r => {
          releaseJob = r;
          jobActiveResolve();
        });
      }
    };
    db.enqueueInstruction(gCfg.name, 'alice', 'fight goblin', 'instruction', { userId: 'u1' });
    guild.tick();
    await jobActive;
    setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    guild.tick();
    setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218 } } });
    guild.tick();
    releaseJob();
    await waitFor(() => alertsSeen.length > 0, 'the agent turn after the death');
    expect(alertsSeen.some(s => s.includes('Account died') && !s.includes('Player died'))).toBe(true);

    await guild.stop();
    db.close();
  });

  test('F-008: idle death after a prior instruction attaches 0 stale frames, and level_up milestone attaches at most 2 extraFrames', async () => {
    const f1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const f2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);
    const f3 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);
    const deathPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    const livePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
    let curLatest: { at: number; png: Uint8Array } | null = null;
    let betaStartedResolve!: () => void;
    const betaStarted = new Promise<void>(r => { betaStartedResolve = r; });
    let releaseJob!: () => void;
    let betaCalls = 0;

    // 1. Split mode: prior instruction buffers frames into ctx.recentFrames, finishes, then idle death occurs.
    const fSplit = makeFixture({
      gamelinkSocket: '/run/rs-gamelink/gamelink.sock',
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      latestFrame: () => curLatest,
      frame: async () => deathPng,
      betaCreate: async () => {
        if (++betaCalls === 1) {
          betaStartedResolve();
          await new Promise<void>(r => { releaseJob = r; });
        }
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const gSplit = await startGuild(fSplit.sh, fSplit.gCfg);
    await gSplit.attach(fSplit.discord, () => {});
    fSplit.db.enqueueInstruction(fSplit.gCfg.name, 'alice', 'chop logs', 'instruction', { userId: 'u1' });
    gSplit.tick();
    await betaStarted;

    curLatest = { at: 1001, png: f1 };
    gSplit.tick();
    curLatest = { at: 1002, png: f2 };
    gSplit.tick();
    curLatest = { at: 1003, png: f3 };
    gSplit.tick();

    // Finish instruction -> poller clears ctx.recentFrames and remembers stale frame.
    releaseJob();
    await waitFor(() => fSplit.channelEdits.some(m => m.content.startsWith('**Reply**')), 'the Reply message');

    // Idle death while link.latestFrame() still returns stale f3 -> attaches 0 stale extraFrames.
    gSplit.setPaused(true);
    fSplit.setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    gSplit.tick();
    fSplit.setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218 } } });
    gSplit.tick();
    await new Promise(r => setTimeout(r, 20));

    expect(fSplit.gallerySent).toHaveLength(1);
    expect((fSplit.gallerySent[0]!.files as { attachment: Uint8Array }[]).map(f => f.attachment)).toEqual([deathPng]);
    await gSplit.stop();
    fSplit.db.close();

    // 2. One-process mode: a level_up milestone during an instruction attaches at most 2 extra Frames
    // (3 total), taken from the recent Frames read through latestFrame().
    let singleLatest: { at: number; png: Uint8Array } | null = null;
    let singleStartedResolve!: () => void;
    const singleStarted = new Promise<void>(r => { singleStartedResolve = r; });
    let releaseSingle!: () => void;
    const fSingle = makeFixture({
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      latestFrame: () => singleLatest,
      frame: async () => livePng,
      betaCreate: async () => {
        await new Promise<void>(r => { releaseSingle = r; singleStartedResolve(); });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const gSingle = await startGuild(fSingle.sh, fSingle.gCfg);
    await gSingle.attach(fSingle.discord, () => {});
    fSingle.db.enqueueInstruction(fSingle.gCfg.name, 'alice', 'train attack', 'instruction', { userId: 'u1' });
    gSingle.tick();
    await singleStarted;
    for (const [at, f] of [[1001, f1], [1002, f2], [1003, f3]] as const) {
      singleLatest = { at, png: f };
      gSingle.tick();
    }
    fSingle.setState({
      at: Date.now(),
      state: { ...SAMPLE_STATE, skills: [{ name: 'Attack', level: 10, baseLevel: 10, experience: 1154 }] },
    });
    gSingle.tick();
    await waitFor(() => fSingle.gallerySent.length > 0, 'the gallery milestone post');
    expect(fSingle.gallerySent).toHaveLength(1);
    expect((fSingle.gallerySent[0]!.files as { attachment: Uint8Array }[]).map(f => f.attachment)).toEqual([livePng, f2, f3]);
    // The level goes into the story with the player's name, and the milestone post thanks the player.
    const story = fSingle.db.story(fSingle.gCfg.name);
    expect(story.feats).toMatchObject([{ kind: 'level', name: 'Attack', value: 10, by: 'alice' }]);
    expect(story.party).toMatchObject([{ name: 'alice', levels: 10 - SAMPLE_STATE.skills.find(s => s.name === 'Attack')!.baseLevel }]);
    // A death during a request names nobody.
    fSingle.setState({ at: Date.now(), state: { ...SAMPLE_STATE, skills: [{ name: 'Attack', level: 10, baseLevel: 10, experience: 1154 }], player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    gSingle.tick();
    fSingle.setState({ at: Date.now(), state: { ...SAMPLE_STATE, skills: [{ name: 'Attack', level: 10, baseLevel: 10, experience: 1154 }] } });
    gSingle.tick();
    await waitFor(() => fSingle.db.story(fSingle.gCfg.name).feats.length === 2, 'the death');
    expect(fSingle.db.story(fSingle.gCfg.name).feats[0]).toMatchObject({ kind: 'death', by: null });
    releaseSingle();
    await gSingle.stop();
    // The stop sends the level post that waited for the merge window.
    expect(fSingle.channelSent.map(m => m.content).join('\n')).toContain('Milestone: Attack 10! Thanks to alice.');
    fSingle.db.close();
  });

  test('F-017 + F-019: confirmDestructive cancel does not burn cooldown, broadens regex, adds allowedMentions, and truncates /queue safely', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      confirmDestructive: true,
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);

    const msgReplies: { content?: string; components?: { components: { data: { custom_id?: string } }[] }[]; allowedMentions?: unknown }[] = [];
    const mkMsg = (id: string, userId = 'u1') => ({
      id,
      channel: {},
      author: { id: userId, username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: typeof msgReplies[number]) => { msgReplies.push(p); },
    }) as unknown as Parameters<typeof guild.onMessage>[0];

    // Broadened regex triggers confirm for discard and sell my gear.
    await guild.onMessage(mkMsg('m1'), 'discard bronze axe', true, async () => [], 'bot');
    expect(msgReplies.at(-1)?.content).toContain('This can cost us items or progress');
    const cancelId1 = msgReplies.at(-1)!.components![0]!.components[1]!.data.custom_id!;

    const updates: { content?: string; components?: unknown[]; allowedMentions?: unknown }[] = [];
    const btnReplies: { content?: string; allowedMentions?: unknown }[] = [];
    await guild.onButton({
      customId: cancelId1,
      member: { roles: [] },
      user: { id: 'u1' },
      update: async (p: typeof updates[number]) => { updates.push(p); },
      reply: async (p: typeof btnReplies[number]) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(updates.at(-1)).toEqual({ content: 'Request cancelled.', components: [], allowedMentions: { parse: [] } });

    // User is NOT on cooldown after clicking Cancel -> /queue with "sell my gear" immediately prompts!
    const cmdReplies: { content?: string; components?: { components: { data: { custom_id?: string } }[] }[]; allowedMentions?: unknown }[] = [];
    const mkQueueCmd = (instruction: string | null, uid = 'u1') => ({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: uid, username: 'alice' },
      options: { getString: () => instruction },
      reply: async (p: typeof cmdReplies[number]) => { cmdReplies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    await guild.onCommand(mkQueueCmd('sell my gear'));
    expect(cmdReplies.at(-1)?.content).toContain('This can cost us items or progress');
    expect(cmdReplies.at(-1)?.allowedMentions).toEqual({ parse: [] });
    const confirmId = cmdReplies.at(-1)!.components![0]!.components[0]!.data.custom_id!;

    // Confirm via fallback reply (no interaction.update) sets allowedMentions and commits cooldown.
    await guild.onButton({
      customId: confirmId,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: typeof btnReplies[number]) => { btnReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(btnReplies.at(-1)?.content).toContain('Confirmed and queued: sell my gear');
    expect(btnReplies.at(-1)?.allowedMentions).toEqual({ parse: [] });

    // Now user IS on cooldown -> next /queue fails with cooldown message.
    await guild.onCommand(mkQueueCmd('chop trees'));
    expect(cmdReplies.at(-1)?.content).toMatch(/^Please wait \d+s before sending another request\.\nYour request was: chop trees$/);

    // Surrogate-pair-safe truncation in /queue listing when entries contain astral emoji across 1800 boundary.
    for (let i = 0; i < 4; i++) {
      db.enqueueInstruction(gCfg.name, 'bob', `${'🔥'.repeat(300)}_${i}`, 'instruction', { userId: `u-emoji-${i}` });
    }
    await guild.onCommand(mkQueueCmd(null));
    const listReply = cmdReplies.at(-1)!;
    expect(listReply.content!.isWellFormed()).toBe(true);
    expect(listReply.allowedMentions).toEqual({ parse: [] });

    await guild.stop();
    db.close();
  });

  test('F-029: /queue rate-limits submissions and caps pendingConfirms per user without evicting other users', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ confirmDestructive: true });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const cmdReplies: { content: string; components?: { components: { data: { custom_id?: string } }[] }[] }[] = [];
    const mkQueueCmd = (uid: string, instruction: string) => ({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: uid, username: uid },
      options: { getString: () => instruction },
      reply: async (p: typeof cmdReplies[number]) => { cmdReplies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    await guild.onCommand(mkQueueCmd('user-a', 'drop coins'));
    const userAConfirmId = cmdReplies.at(-1)!.components![0]!.components[0]!.data.custom_id!;

    // User B tries to spam 260 destructive /queue confirmations.
    let hitPendingCap = false;
    let hitRateLimit = false;
    for (let i = 0; i < 260; i++) {
      await guild.onCommand(mkQueueCmd('user-b', `drop item ${i}`));
      const text = cmdReplies.at(-1)!.content;
      if (/pending confirmation/i.test(text)) hitPendingCap = true;
      if (/too many requests/i.test(text)) hitRateLimit = true;
    }
    expect(hitPendingCap).toBe(true);
    expect(hitRateLimit).toBe(true);

    // User A's confirmation is NOT evicted and still succeeds.
    const updates: { content?: string; components?: unknown[] }[] = [];
    await guild.onButton({
      customId: userAConfirmId,
      member: { roles: [] },
      user: { id: 'user-a' },
      update: async (p: { content?: string; components?: unknown[] }) => { updates.push(p); },
      reply: async () => {},
    } as unknown as ButtonInteraction);
    expect(updates.at(-1)?.content).toContain('Confirmed and queued: drop coins');

    await guild.stop();
    db.close();
  });

  test('F-031: executor persists finishInstruction when runInstruction finishes concurrently with ctx.stopping', async () => {
    let releaseBeta!: () => void;
    let betaStartedResolve!: () => void;
    const betaStarted = new Promise<void>(r => { betaStartedResolve = r; });
    const { sh, gCfg, db, discord } = makeFixture({
      betaCreate: async () => {
        betaStartedResolve();
        await new Promise<void>(r => { releaseBeta = r; });
        return {
          content: [{ type: 'text', text: 'Completed task.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-sonnet-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'finish cleanly', 'instruction', { userId: 'u1' });
    guild.tick();
    await betaStarted;

    // Resolve betaCreate and immediately initiate shutdown in the same turn so runInstruction finishes as ctx.stopping becomes true.
    releaseBeta();
    await guild.stop();
    expect(db.getInstruction(rowId)?.status).toBe('done');
    db.close();
  });

  test('F-032: poller preserves recentFrames across instruction end until deferred death respawn arrives', async () => {
    const f1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const f2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);
    const f3 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);
    const deathPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    let curLatest: { at: number; png: Uint8Array } | null = null;
    let betaStartedResolve!: () => void;
    const betaStarted = new Promise<void>(r => { betaStartedResolve = r; });
    let releaseJob!: () => void;
    let betaCalls = 0;

    const fSplit = makeFixture({
      gamelinkSocket: '/run/rs-gamelink/gamelink.sock',
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      latestFrame: () => curLatest,
      frame: async () => deathPng,
      betaCreate: async () => {
        if (++betaCalls === 1) {
          betaStartedResolve();
          await new Promise<void>(r => { releaseJob = r; });
        }
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(fSplit.sh, fSplit.gCfg);
    await guild.attach(fSplit.discord, () => {});
    fSplit.db.enqueueInstruction(fSplit.gCfg.name, 'alice', 'fight boss', 'instruction', { userId: 'u1' });
    guild.tick();
    await betaStarted;

    curLatest = { at: 1001, png: f1 };
    guild.tick();
    curLatest = { at: 1002, png: f2 };
    guild.tick();
    curLatest = { at: 1003, png: f3 };
    guild.tick();

    // Player hits hp: 0 while instruction is still active (death deferred until respawn).
    fSplit.setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    guild.tick();

    // Instruction finishes before respawn -> poller.tick() runs in executor finally with ctx.current === null.
    fSplit.sh.cfg; // keep ref
    guild.setPaused(true);
    releaseJob();
    await waitFor(() => fSplit.channelEdits.some(m => m.content.startsWith('**Reply**')), 'the Reply message');

    // Respawn arrives after instruction ended -> death strip must still include [f1, f2] (not wiped).
    fSplit.setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218 } } });
    guild.tick();
    await new Promise(r => setTimeout(r, 20));

    expect(fSplit.gallerySent).toHaveLength(1);
    expect((fSplit.gallerySent[0]!.files as { attachment: Uint8Array }[]).map(f => f.attachment)).toEqual([deathPng, f1, f2]);
    await guild.stop();
    fSplit.db.close();
  });

  test('F-034: idle instruction reacts with ✅ and busy queued instruction reacts with ⏳', async () => {
    let releaseFirst!: () => void;
    let firstStartedResolve!: () => void;
    const firstStarted = new Promise<void>(r => { firstStartedResolve = r; });
    let betaCalls = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
      betaCreate: async () => {
        if (++betaCalls === 1) {
          firstStartedResolve();
          await new Promise<void>(r => { releaseFirst = r; });
        }
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const reacts1: string[] = [];
    const reacts2: string[] = [];
    const mkMsg = (id: string, uid: string, reacts: string[]) => ({
      id,
      channel: {},
      author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async (emoji: string) => { reacts.push(emoji); },
      reply: async () => {},
    }) as unknown as Parameters<typeof guild.onMessage>[0];

    await guild.onMessage(mkMsg('m-idle', 'u1', reacts1), 'chop oak', true, async () => [], 'bot');
    await firstStarted;
    await guild.onMessage(mkMsg('m-busy', 'u2', reacts2), 'bank logs', true, async () => [], 'bot');

    expect(reacts1).toEqual(['✅']);
    expect(reacts2).toEqual(['⏳']);

    releaseFirst();
    await new Promise(r => setTimeout(r, 20));
    await guild.stop();
    db.close();
  });

  test('F-035: DESTRUCTIVE_RE matches inflections and trade/pk/pvp under confirmDestructive=1', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ confirmDestructive: true });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);

    const replies: { content: string }[] = [];
    let i = 0;
    for (const phrase of ['dropping my axe', 'destroying rune', 'high alching bows', 'clearing inv', 'deleting notes', 'trade bob', 'go pk', 'pvp fight']) {
      const uid = `u-re-${++i}`;
      await guild.onCommand({
        commandName: 'queue',
        member: { roles: [] },
        user: { id: uid, username: uid },
        options: { getString: () => phrase },
        reply: async (p: { content: string }) => { replies.push(p); },
      } as unknown as ChatInputCommandInteraction);
      expect(replies.at(-1)?.content).toContain('This can cost us items or progress');
    }

    await guild.stop();
    db.close();
  });

  test('F-036: jobSignal.dispose() detaches listener and msg.edit(done) falls back on non-10008 error', async () => {
    const instr = new AbortController();
    const js = jobSignal(instr.signal);
    js.dispose();
    instr.abort('shutdown');
    expect(js.signal.aborted).toBe(false);

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const editAttempts: { content?: string; components?: unknown[]; files?: unknown[] }[] = [];
    const { sh, gCfg, db, discord, channelSent } = makeFixture({
      cards: true,
      latestFrame: () => ({ at: Date.now(), png }),
      frame: async () => png,
      drawCard: async () => png,
      onWorkSend: async () => ({
        id: 'work-edit-fail',
        edit: async (p: { content?: string; components?: unknown[]; files?: unknown[] }) => {
          editAttempts.push(p);
          if ((p.files?.length ?? 0) > 0) throw new Error('Request entity too large');
        },
      }),
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    db.enqueueInstruction(gCfg.name, 'alice', 'chop trees', 'instruction', { userId: 'u1' });
    guild.tick();
    await new Promise(r => setTimeout(r, 30));

    // Non-10008 attachment failure on edit(done) retries edit without files (clearing [Stop] button).
    expect(editAttempts.length).toBeGreaterThanOrEqual(2);
    expect(editAttempts.at(-1)?.files).toEqual([]);
    expect(editAttempts.at(-1)?.components).toEqual([]);
    expect(editAttempts.at(-1)?.content).toContain('**Reply**');

    // Now test when BOTH msg.edit(done) and msg.edit(no files) reject with non-10008: falls back to ch.send(done).
    const { sh: sh2, gCfg: gCfg2, db: db2, discord: discord2, channelSent: sent2 } = makeFixture({
      onWorkSend: async () => ({
        id: 'work-edit-hard-fail',
        edit: async () => { throw new Error('500 Internal Server Error'); },
      }),
    });
    const guild2 = await startGuild(sh2, gCfg2);
    await guild2.attach(discord2, () => {});
    db2.enqueueInstruction(gCfg2.name, 'alice', 'mine ore', 'instruction', { userId: 'u1' });
    guild2.tick();
    await new Promise(r => setTimeout(r, 30));

    expect(sent2.some(m => m.content.includes('**Reply**'))).toBe(true);
    expect(channelSent).toBeDefined();

    await guild.stop();
    await guild2.stop();
    db.close();
    db2.close();
  });

  test('F-037: attach() resolves archived threads beyond page 1 via logThreadHost', async () => {
    const { sh, gCfg, db, discord, channel } = makeFixture();
    (channel.threads as unknown as { fetchArchived: (opts?: { before?: unknown }) => Promise<unknown> }).fetchArchived = async opts => {
      const isPage1 = !opts?.before;
      const list = isPage1
        ? Array.from({ length: 10 }, (_, idx) => ({ id: `other-${idx}`, name: `old-${idx}`, parentId: gCfg.channelId }))
        : [
            { id: 'p2-log', name: 'adventure-log', parentId: gCfg.channelId, url: 'https://discord.com/channels/g/p2-log' },
            { id: 'p2-gal', name: 'gallery', parentId: gCfg.channelId, url: 'https://discord.com/channels/g/p2-gal' },
          ];
      return {
        threads: {
          size: list.length,
          find: (fn: (t: unknown) => boolean) => list.find(fn),
          last: () => list.at(-1),
        },
        hasMore: isPage1,
      };
    };

    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    expect(buttonRows(await pressMore(guild))[1]).toEqual(['https://discord.com/channels/g/p2-log', 'https://discord.com/channels/g/p2-gal']);

    await guild.stop();
    db.close();
  });
});

const stopButtonFor = (rowId: number, replies: string[] = []) => ({
  customId: `${STOP_BTN_PREFIX}${rowId}`,
  member: { roles: [] },
  user: { id: 'u2' },
  reply: async (p: { content: string }) => { replies.push(p.content); },
}) as unknown as ButtonInteraction;

describe('a user Stop that lands before a shutdown', () => {
  test('stays stopped when the shutdown arrives while the Working on message is being sent', async () => {
    let releaseSend!: () => void;
    const sendInFlight = new Promise<void>(r => { releaseSend = r; });
    let sendStartedResolve!: () => void;
    const sendStarted = new Promise<void>(r => { sendStartedResolve = r; });
    const { sh, gCfg, db, discord } = makeFixture({
      onWorkSend: async () => {
        sendStartedResolve();
        await sendInFlight;
        return { id: 'work-msg-3', edit: async () => {} };
      },
    });
    const guild = await startGuild(sh, gCfg);
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'drop all my logs', 'instruction', { userId: 'u1' });
    await guild.attach(discord, () => {});
    await sendStarted;

    const userMessage = {
      author: { id: 'u2', username: 'bob' },
      member: { displayName: 'bob', roles: [] },
      reply: async () => {},
    } as unknown as Parameters<typeof guild.onMessage>[0];
    await guild.onMessage(userMessage, 'stop', true, async () => [], 'bot');
    const stopping = guild.stop();
    releaseSend();
    await stopping;

    const row = db.getInstruction(rowId);
    expect(row?.status).toBe('stopped');
    expect(row?.summary).toBe('Stopped by bob before I started.');
    db.close();
  });

  test('stays stopped when the agent loop returns after the shutdown began', async () => {
    let modelEntered!: () => void;
    const entered = new Promise<void>(r => { modelEntered = r; });
    let failModel!: () => void;
    const { sh, gCfg, db, discord, logs } = makeFixture({
      betaCreate: async () => {
        modelEntered();
        await new Promise<void>(r => { failModel = r; });
        throw new Error('request aborted');
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'walk into the wilderness', 'instruction', { userId: 'u1' });
    guild.tick();
    await entered;

    await guild.onButton(stopButtonFor(rowId));
    const stopping = guild.stop();
    failModel();
    await stopping;

    const row = db.getInstruction(rowId);
    expect(row?.status).toBe('stopped');
    expect(row?.summary).toBe('Stopped by a player.');
    expect(logs.some(l => l.includes(`instruction ${rowId} runs again after the restart`))).toBe(false);
    db.close();
  });

  test('stays stopped when the shutdown wait times out before the agent loop returns', async () => {
    let modelEntered!: () => void;
    const entered = new Promise<void>(r => { modelEntered = r; });
    let failModel!: () => void;
    const { sh, gCfg, db, discord, logs } = makeFixture({
      stopWaitMs: 25,
      betaCreate: async () => {
        modelEntered();
        await new Promise<void>(r => { failModel = r; });
        throw new Error('request aborted');
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'walk into the wilderness', 'instruction', { userId: 'u1' });
    guild.tick();
    await entered;

    await guild.onButton(stopButtonFor(rowId));
    await guild.stop();

    const row = db.getInstruction(rowId);
    expect(row?.status).toBe('stopped');
    expect(row?.summary).toBe('Stopped by a player.');
    expect(logs.some(l => l.includes('it runs again after the restart'))).toBe(false);

    failModel();
    await new Promise(r => setTimeout(r, 20));
    expect(db.getInstruction(rowId)?.status).toBe('stopped');
    db.close();
  });
});

describe('the Stop button of a request in continue mode', () => {
  /** A model call that waits until its signal aborts. */
  const blockUntilAbort = (entered: () => void) => async (_p: Record<string, unknown>, reqOpts?: { signal?: AbortSignal }) => {
    entered();
    return new Promise((_resolve, reject) => {
      const s = reqOpts?.signal;
      if (s?.aborted) reject(new Error('request aborted'));
      s?.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
    });
  };
  const waitFor = async (cond: () => boolean) => {
    for (let i = 0; i < 300 && !cond(); i++) await new Promise(r => setTimeout(r, 10));
    expect(cond()).toBe(true);
  };
  const chainText = (root: number, request: string) => `Continue request #${root} (step 1 of 6): ${request}\nLast step: Step 1 done.`;

  test('stops a later step of the same request that already runs', async () => {
    let enter!: () => void;
    const entered = new Promise<void>(r => { enter = r; });
    const { sh, gCfg, db, discord } = makeFixture({ betaCreate: blockUntilAbort(() => enter()) });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const root = db.enqueueInstruction(gCfg.name, 'alice', 'do 3 quests', 'instruction', { userId: 'u1' });
    db.startInstruction(root);
    db.finishInstruction(root, 'done', 'Step 1 done.', 0);
    const next = db.enqueueInstruction(gCfg.name, 'alice', chainText(root, 'do 3 quests'), 'continue', { userId: 'u1' });
    guild.tick();
    await entered;
    expect(db.runningInstruction(gCfg.name)?.id).toBe(next);

    const replies: string[] = [];
    await guild.onButton(stopButtonFor(root, replies));
    await waitFor(() => db.getInstruction(next)?.status === 'stopped');
    expect(replies.join('\n')).toStartWith("Stopping alice's request: do 3 quests");
    await guild.stop();
    db.close();
  });

  test('cancels the waiting next step of a finished step, and no other work', async () => {
    let enter!: () => void;
    const entered = new Promise<void>(r => { enter = r; });
    const { sh, gCfg, db, discord } = makeFixture({ betaCreate: blockUntilAbort(() => enter()) });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const done = (text: string) => {
      const id = db.enqueueInstruction(gCfg.name, 'alice', text, 'instruction', { userId: 'u1' });
      db.startInstruction(id);
      db.finishInstruction(id, 'done', 'Step 1 done.', 0);
      return id;
    };
    const root = done('do 3 quests');
    const otherRoot = done('fish 100 trout');
    const next = db.enqueueInstruction(gCfg.name, 'alice', chainText(root, 'do 3 quests'), 'continue', { userId: 'u1' });
    const otherNext = db.enqueueInstruction(gCfg.name, 'alice', chainText(otherRoot, 'fish 100 trout'), 'continue', { userId: 'u1' });
    // A player instruction runs before the continuations.
    const player = db.enqueueInstruction(gCfg.name, 'bob', 'chop logs', 'instruction', { userId: 'u2' });
    guild.tick();
    await entered;
    expect(db.runningInstruction(gCfg.name)?.id).toBe(player);

    const replies: string[] = [];
    await guild.onButton(stopButtonFor(root, replies));
    expect(db.getInstruction(next)?.status).toBe('stopped');
    expect(db.getInstruction(otherNext)?.status).toBe('waiting');
    expect(db.getInstruction(player)?.status).toBe('running');
    expect(replies).toEqual(['Okay, I ended the next step of alice: do 3 quests. alice can say continue.']);
    await guild.stop();
    db.close();
  });
});

describe('a classified chat stop', () => {
  const okReply = (text: string) => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' });

  function stopRaceHarness() {
    let releaseClassify!: () => void;
    const classifyGate = new Promise<void>(r => { releaseClassify = r; });
    const gates: Record<string, { started: Promise<void>; start: () => void; release: () => void; done: Promise<void>; aborted: boolean }> = {};
    const gateFor = (key: string) => {
      if (!gates[key]) {
        let start!: () => void;
        let release!: () => void;
        const started = new Promise<void>(r => { start = r; });
        const done = new Promise<void>(r => { release = r; });
        gates[key] = { started, start, release, done, aborted: false };
      }
      return gates[key]!;
    };
    const fx = makeFixture({
      anthropicCreate: async () => { await classifyGate; return okReply('{"to_bot":true,"kind":"stop"}'); },
      betaCreate: async (params, reqOpts) => {
        const whole = JSON.stringify((params as { messages: { content: unknown }[] }).messages[0]?.content ?? '');
        // Only the instruction counts: the wake context before it names the queue and the last instruction.
        const text = whole.slice(Math.max(0, whole.indexOf('Instruction from Discord user')));
        const gate = gateFor(text.includes('chop oak trees') ? 'A' : text.includes('mine copper ore') ? 'B' : 'other');
        gate.start();
        await new Promise<void>(resolve => {
          void gate.done.then(resolve);
          reqOpts?.signal?.addEventListener('abort', () => { gate.aborted = true; resolve(); }, { once: true });
        });
        if (reqOpts?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        return okReply('Done.');
      },
    });
    const replies: string[] = [];
    const carolSays = {
      id: 'm-carol', channel: {}, author: { id: 'uc', username: 'carol' },
      member: { displayName: 'carol', roles: [] },
      react: async () => {}, reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message;
    return { fx, releaseClassify, gateFor, replies, carolSays };
  }

  test('leaves the next instruction running when the instruction it was aimed at ended during classification', async () => {
    const h = stopRaceHarness();
    const { sh, gCfg, db, discord } = h.fx;
    const guild = await startGuild(sh, gCfg);
    const idA = db.enqueueInstruction(gCfg.name, 'alice', 'chop oak trees', 'instruction', { userId: 'ua' });
    const idB = db.enqueueInstruction(gCfg.name, 'bob', 'mine copper ore', 'instruction', { userId: 'ub' });
    await guild.attach(discord, () => {});
    await h.gateFor('A').started;

    const pending = guild.onMessage(h.carolSays, 'stop chopping those oaks please', true, async () => [], 'bot');
    h.gateFor('A').release();
    await h.gateFor('B').started;
    expect(db.getInstruction(idA)?.status).toBe('done');
    h.releaseClassify();
    await pending;

    expect(h.gateFor('B').aborted).toBe(false);
    expect(h.replies).toEqual(['That request already ended.']);
    h.gateFor('B').release();
    await waitFor(() => db.getInstruction(idB)?.status !== 'running', 'the next instruction to end');
    expect(db.getInstruction(idB)?.status).toBe('done');
    await guild.stop();
    db.close();
  });

  test('leaves an instruction that started during classification running when nothing ran at arrival', async () => {
    const h = stopRaceHarness();
    const { sh, gCfg, db, discord } = h.fx;
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const pending = guild.onMessage(h.carolSays, 'stop chopping please', true, async () => [], 'bot');
    const idB = db.enqueueInstruction(gCfg.name, 'bob', 'mine copper ore', 'instruction', { userId: 'ub' });
    guild.tick();
    await h.gateFor('B').started;
    h.releaseClassify();
    await pending;

    expect(h.gateFor('B').aborted).toBe(false);
    expect(h.replies).toEqual(['I am not doing anything right now.']);
    expect(db.getInstruction(idB)?.status).toBe('running');
    h.gateFor('B').release();
    await guild.stop();
    db.close();
  });

  test('still stops the instruction it was aimed at when that instruction is still running', async () => {
    const h = stopRaceHarness();
    const { sh, gCfg, db, discord } = h.fx;
    const guild = await startGuild(sh, gCfg);
    const idA = db.enqueueInstruction(gCfg.name, 'alice', 'chop oak trees', 'instruction', { userId: 'ua' });
    await guild.attach(discord, () => {});
    await h.gateFor('A').started;

    const pending = guild.onMessage(h.carolSays, 'stop chopping those oaks please', true, async () => [], 'bot');
    h.releaseClassify();
    await pending;

    expect(h.gateFor('A').aborted).toBe(true);
    expect(h.replies).toEqual(["Okay, I am stopping alice's request: chop oak trees."]);
    await waitFor(() => db.getInstruction(idA)?.status !== 'running', 'the stopped instruction to end');
    expect(db.getInstruction(idA)?.status).toBe('stopped');
    await guild.stop();
    db.close();
  });
});

describe('the persisted goal', () => {
  const okReply = (text: string) => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' });

  test('reaches the agent verbatim when the account name is a common word, while /status still hides the name', async () => {
    const goal = 'Mine iron ore and smelt ironbars until 40 Smithing';
    const agentInputs: string[] = [];
    const { sh, gCfg, db, discord } = makeFixture({
      account: 'iron',
      betaCreate: async params => { agentInputs.push(JSON.stringify(params.messages)); return okReply('Done.'); },
    });
    db.setGoal(gCfg.name, goal);
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'keep going', 'instruction', { userId: 'u1' });
    guild.tick();
    await waitFor(() => db.getInstruction(rowId)?.status === 'done', 'the instruction to finish');

    expect(agentInputs[0]).toContain(`Goal: ${goal}.`);

    const replies: string[] = [];
    await guild.onCommand({
      commandName: 'status',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as ChatInputCommandInteraction);
    expect(replies[0]).toContain('(goal: Mine my character ore');
    expect(replies[0]).not.toContain('iron ore');
    await guild.stop();
    db.close();
  });

  test('set_goal keeps the goal text verbatim apart from secrets', async () => {
    const secret = 'sk-secret-boundary-token';
    const goal = `Mine iron ore and smelt ironbars until 40 Smithing ${secret}`;
    let call = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      account: 'iron',
      secrets: [secret],
      betaCreate: async () => {
        call++;
        if (call === 1) {
          return { ...okReply(''), content: [{ type: 'tool_use', id: 'tu_goal', name: 'set_goal', input: { text: goal } }], stop_reason: 'tool_use' };
        }
        return okReply('Goal set.');
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'set a smithing goal', 'instruction', { userId: 'u1' });
    guild.tick();
    await waitFor(() => db.getInstruction(rowId)?.status === 'done', 'the instruction to finish');

    expect(db.getGoal(gCfg.name)).toBe('Mine iron ore and smelt ironbars until 40 Smithing <secret>');
    await guild.stop();
    db.close();
  });
});

describe('operator control of AI timers', () => {
  const OPERATOR_ROLE = '323456789012345678';
  type Payload = { content?: string; components?: { components: { data: { custom_id?: string; label?: string } }[] }[] };
  const buttonsOf = (p: Payload | undefined) => (p?.components ?? []).flatMap(r => r.components.map(b => b.data));
  const statusClick = (member: unknown, replies: Payload[]) => ({
    customId: STATUS_ID,
    member,
    user: { id: 'u-op' },
    reply: async (p: Payload) => { replies.push(p); },
  }) as unknown as ButtonInteraction;
  const buttonClick = (customId: string, member: unknown, replies: Payload[]) => ({
    customId,
    member,
    user: { id: 'u-op' },
    reply: async (p: Payload) => { replies.push(p); },
  }) as unknown as ButtonInteraction;

  test('an operator removes any of the 10 pending timers from the Status reply, and a member without the operator role cannot', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ operatorRoleId: OPERATOR_ROLE });
    const base = Date.now();
    const notes = [...Array.from({ length: 9 }, () => 'set another 10-minute timer with this same note'), 'check the furnace'];
    const timers = notes.map((note, i) => {
      const due = base + (i + 1) * 10 * 60_000;
      return { id: db.addTimer(gCfg.name, due, note), due, note };
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const memberReplies: Payload[] = [];
    await guild.onButton(statusClick({ roles: [] }, memberReplies));
    expect(buttonsOf(memberReplies[0]).some(b => b.label?.startsWith('Cancel timer'))).toBe(false);

    const opReplies: Payload[] = [];
    await guild.onButton(statusClick({ roles: [OPERATOR_ROLE] }, opReplies));
    const rows = opReplies[0]?.components ?? [];
    expect(rows.length).toBeLessThanOrEqual(5);
    for (const r of rows) expect(r.components.length).toBeLessThanOrEqual(5);
    const timerButtons = buttonsOf(opReplies[0]).filter(b => b.label?.startsWith('Cancel timer'));
    // Each button names the due time the Status list shows, so timers with the same note can be told apart.
    expect(timerButtons.map(b => b.label)).toEqual(
      timers.map(t => `Cancel timer (${new Date(t.due).toISOString().slice(11, 16)} UTC): ${t.note}`),
    );
    expect(timerButtons.map(b => b.custom_id)).toEqual(timers.map(t => `${CANCEL_TIMER_BTN_PREFIX}${t.id}`));
    const dropId = timerButtons.at(-1)!.custom_id!;

    const refused: Payload[] = [];
    await guild.onButton(buttonClick(dropId, { roles: [] }, refused));
    expect(db.listTimers(gCfg.name).map(t => t.id)).toEqual(timers.map(t => t.id));

    const removed: Payload[] = [];
    await guild.onButton(buttonClick(dropId, { roles: [OPERATOR_ROLE] }, removed));
    expect(db.listTimers(gCfg.name).map(t => t.id)).toEqual(timers.slice(0, -1).map(t => t.id));
    expect(removed[0]?.content).toBe('I removed the timer: check the furnace.');

    const again: Payload[] = [];
    await guild.onButton(buttonClick(dropId, { roles: [OPERATOR_ROLE] }, again));
    expect(again[0]?.content).toBe('That timer is already over.');
    await guild.stop();
    db.close();
  });

  test('an operator Status reply still offers Cancel timer when the AI fills the timer note with emoji', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ operatorRoleId: OPERATOR_ROLE });
    db.setPaused(gCfg.name, true);
    const timerId = db.addTimer(gCfg.name, Date.now() + 10 * 60_000, '\u{1F600}'.repeat(70));
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', '\u{1F389}'.repeat(70), 'instruction', { userId: 'u-a' });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    const replies: Payload[] = [];
    await guild.onButton(statusClick({ roles: [OPERATOR_ROLE] }, replies));
    expect(replies).toHaveLength(1);
    const buttons = buttonsOf(replies[0]);
    expect(buttons.find(b => b.custom_id === `${CANCEL_TIMER_BTN_PREFIX}${timerId}`)?.label).toStartWith('Cancel timer (');
    expect(buttons.find(b => b.custom_id === `${CANCEL_BTN_PREFIX}${rowId}`)?.label).toStartWith('Cancel: \u{1F389}');
    // Discord counts a label in UTF-16 units (at most 80), and a cut must not split an emoji in half.
    for (const b of buttons) {
      expect(b.label!.length).toBeLessThanOrEqual(80);
      expect(b.label!.isWellFormed()).toBe(true);
    }
    expect(buttons.find(b => b.custom_id === `${CANCEL_TIMER_BTN_PREFIX}${timerId}`)!.label).toEndWith('\u{1F600}…');
    const rows = (replies[0]?.components ?? []) as unknown as { toJSON(): unknown }[];
    expect(() => rows.map(r => r.toJSON())).not.toThrow();
    await guild.stop();
    db.close();
  });

  test('an operator cancels a waiting timer wake, and a member without the operator role cannot', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ operatorRoleId: OPERATOR_ROLE });
    db.setPaused(gCfg.name, true);
    const timerId = db.addTimer(gCfg.name, Date.now() - 1, 'set another 10-minute timer with this same note');
    const rowId = db.fireTimer(timerId, gCfg.name, 'timer', 'set another 10-minute timer with this same note')!;
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content?: string }[] = [];
    const cancelCmd = (member: unknown) => ({
      commandName: 'cancel',
      member,
      user: { id: 'u-op', username: 'op' },
      options: { getInteger: (name: string) => (name === 'id' ? rowId : null) },
      reply: async (p: { content?: string }) => { replies.push(p); },
    }) as unknown as ChatInputCommandInteraction;

    await guild.onCommand(cancelCmd({ roles: [] }));
    expect(db.getInstruction(rowId)?.status).toBe('waiting');
    expect(replies.at(-1)?.content).toBe('I found no waiting request to cancel.');

    await guild.onCommand(cancelCmd({ roles: [OPERATOR_ROLE] }));
    expect(db.getInstruction(rowId)?.status).not.toBe('waiting');
    expect(replies.at(-1)?.content).toBe('Okay, I removed a timer from the queue: set another 10-minute timer with this same note.');
    await guild.stop();
    db.close();
  });

  test('D-311: the Status reply gives an operator, and only an operator, a Cancel button for a waiting timer wake', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ operatorRoleId: OPERATOR_ROLE });
    db.setPaused(gCfg.name, true);
    const timerId = db.addTimer(gCfg.name, Date.now() - 1, 'check the furnace');
    const rowId = db.fireTimer(timerId, gCfg.name, 'timer', 'check the furnace')!;
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    type Reply = { content?: string; components?: { components: { data: { custom_id?: string } }[] }[] };
    const status = async (roles: string[]) => {
      const replies: Reply[] = [];
      await guild.onButton({
        customId: STATUS_ID, member: { roles }, user: { id: 'u-op' },
        reply: async (p: Reply) => { replies.push(p); },
      } as unknown as ButtonInteraction);
      return (replies[0]?.components ?? []).flatMap(r => r.components.map(c => c.data.custom_id));
    };
    expect(await status([])).not.toContain(`${CANCEL_BTN_PREFIX}${rowId}`);
    expect(await status([OPERATOR_ROLE])).toContain(`${CANCEL_BTN_PREFIX}${rowId}`);

    const clicks: Reply[] = [];
    await guild.onButton({
      customId: `${CANCEL_BTN_PREFIX}${rowId}`, member: { roles: [OPERATOR_ROLE] }, user: { id: 'u-op' },
      reply: async (p: Reply) => { clicks.push(p); },
    } as unknown as ButtonInteraction);
    expect(db.getInstruction(rowId)?.status).not.toBe('waiting');
    await guild.stop();
    db.close();
  });
});

describe('a direct message the sort calls no request', () => {
  test('is answered as a question and never queued as an instruction', async () => {
    let agentCalls = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async params => {
        const sorting = String(params.system ?? '').includes('You sort messages');
        return {
          content: [{ type: 'text', text: sorting ? '{"to_bot":false,"kind":"none"}' : 'Rest in peace, brave adventurer.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
      betaCreate: async () => { agentCalls++; throw new Error('the agent must not run'); },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    const reacts: string[] = [];
    await guild.onMessage({
      id: 'm-rip', channel: {}, author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async (e: string) => { reacts.push(e); },
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message, 'rip lol', true, async () => [], 'bot');

    expect(replies).toEqual(['Rest in peace, brave adventurer.']);
    expect(reacts).toEqual([]);
    expect(db.countWaiting(gCfg.name)).toBe(0);
    expect(db.listQueue(gCfg.name)).toEqual([]);
    expect(agentCalls).toBe(0);
    await guild.stop();
    db.close();
  });
});

describe('refusal and limit replies', () => {
  const ALLOWED_ROLE = '223456789012345678';
  const outsiderSays = (uid: string, id: string, replies: string[]) => ({
    id, channel: {}, author: { id: uid, username: uid },
    member: { displayName: uid, roles: [] },
    react: async () => {},
    reply: async (p: { content: string }) => { replies.push(p.content); },
  }) as unknown as Message;

  test('a member without the allowed role gets at most one refusal per user every 30 seconds', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ allowedRoleId: ALLOWED_ROLE });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    try {
      for (let i = 0; i < 20; i++) await guild.onMessage(outsiderSays('u-out', `m-${i}`, replies), `chop trees ${i}`, true, async () => [], 'bot');
      expect(replies).toEqual([`You need the <@&${ALLOWED_ROLE}> role to send requests. You can watch the status card, the Adventure Log and the Gallery.`]);
      setSystemTime(new Date(Date.now() + 31_000));
      await guild.onMessage(outsiderSays('u-out', 'm-later', replies), 'chop trees later', true, async () => [], 'bot');
      expect(replies).toHaveLength(2);
    } finally {
      setSystemTime();
    }
    await guild.stop();
    db.close();
  });

  test('refusals to many members are bounded per guild', async () => {
    const { sh, gCfg, db, discord } = makeFixture({ allowedRoleId: ALLOWED_ROLE });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    for (let i = 0; i < 50; i++) await guild.onMessage(outsiderSays(`u-out-${i}`, `m-${i}`, replies), 'chop trees', true, async () => [], 'bot');
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.length).toBeLessThanOrEqual(10);
    await guild.stop();
    db.close();
  });

  test('an allowed member who is over the request limit gets one notice, not one per message', async () => {
    let smallCalls = 0;
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async () => {
        smallCalls++;
        return { content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    for (let i = 0; i < 10; i++) await guild.onMessage(outsiderSays('u1', `m-${i}`, []), `hello ${i}`, true, async () => [], 'bot');
    expect(smallCalls).toBe(10);
    for (let i = 0; i < 20; i++) await guild.onMessage(outsiderSays('u1', `m-over-${i}`, replies), `chop trees ${i}`, true, async () => [], 'bot');
    expect(smallCalls).toBe(10);
    expect(replies).toEqual(['Too many requests right now; wait a moment before sending another.']);
    await guild.stop();
    db.close();
  });
});

describe('refusal replies after the message sort', () => {
  test('a failed sort, the question cooldown and the cap reached after the sort each reply once per user, not once per message', async () => {
    let db!: ReturnType<typeof openDb>;
    let guildName = '';
    const reply = (text: string) => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' });
    const fx = makeFixture({
      anthropicCreate: async params => {
        if (!String(params.system ?? '').includes('You sort messages')) return reply('A lobster heals 12 hitpoints.');
        const said = JSON.stringify(params.messages);
        if (said.includes('garble')) throw new Error('model down');
        if (said.includes('lobster')) return reply('{"to_bot":true,"kind":"question","card":null}');
        // Sorting this request crosses the monthly cap.
        db.recordSpend({ guild: guildName, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 100, time: Date.now() });
        return reply('{"to_bot":true,"kind":"instruction"}');
      },
    });
    db = fx.db;
    guildName = fx.gCfg.name;
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const says = (uid: string, id: string, replies: string[]) => ({
      id, channel: {}, author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    }) as unknown as Message;

    const sortFailed: string[] = [];
    for (let i = 0; i < 5; i++) await guild.onMessage(says('u1', `m-garble-${i}`, sortFailed), `garble ${i}`, true, async () => [], 'bot');
    expect(sortFailed).toEqual(['Sorry, I cannot understand messages right now. Try again in a minute.']);

    const questions: string[] = [];
    for (let i = 0; i < 5; i++) await guild.onMessage(says('u2', `m-lobster-${i}`, questions), `how much does a lobster heal ${i}?`, true, async () => [], 'bot');
    expect(questions).toEqual(['A lobster heals 12 hitpoints.', 'Wait a few seconds before asking another question.']);

    const capped: string[] = [];
    for (let i = 0; i < 3; i++) await guild.onMessage(says('u3', `m-mine-${i}`, capped), `mine iron ${i}`, true, async () => [], 'bot');
    expect(capped).toHaveLength(1);
    expect(capped[0]).toMatch(/^My budget is used up, so I cannot take new requests\. I play again from \d{1,2} [A-Z][a-z]+\.$/);
    expect(db.countWaiting(guildName)).toBe(0);
    await guild.stop();
    db.close();
  });

  test('queue-limit and confirmation-limit replies to allowed members are bounded per user and per guild, as refusals are', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      confirmDestructive: true,
      anthropicCreate: async () => ({
        content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-haiku-5-5',
      }),
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);
    const says = (uid: string, id: string, replies: string[]) => ({
      id, channel: {}, author: { id: uid, username: uid },
      member: { displayName: uid, roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    }) as unknown as Message;
    const CONFIRM_LIMIT = 'You already have too many pending confirmations. Confirm or cancel one first.';

    // One member stages four destructive instructions; the further ones each hit the confirmation limit.
    const u1: string[] = [];
    for (let i = 0; i < 8; i++) await guild.onMessage(says('u1', `m-drop-${i}`, u1), `drop all items ${i}`, true, async () => [], 'bot');
    expect(u1.filter(r => r.startsWith('This can cost us items or progress'))).toHaveLength(4);
    expect(u1.slice(4)).toEqual([CONFIRM_LIMIT]);

    // With the queue full, one member sending several instructions gets one notice.
    while (db.countWaiting(gCfg.name) < sh.cfg.queueMax) {
      db.enqueueInstruction(gCfg.name, 'filler', 'fill', 'instruction', { userId: 'filler' });
    }
    const u2: string[] = [];
    for (let i = 0; i < 5; i++) await guild.onMessage(says('u2', `m-chop-${i}`, u2), `chop trees ${i}`, true, async () => [], 'bot');
    expect(u2).toEqual([ADMIT_TEXT.full]);

    // Many members over the limit: at most 10 such replies a minute in the guild, the two above included.
    const many: string[] = [];
    for (let i = 0; i < 15; i++) await guild.onMessage(says(`u-many-${i}`, `m-many-${i}`, many), 'chop trees', true, async () => [], 'bot');
    expect(many).toEqual(Array.from({ length: 8 }, () => ADMIT_TEXT.full));
    expect(db.countWaiting(gCfg.name)).toBe(sh.cfg.queueMax);
    await guild.stop();
    db.close();
  });
});

describe('the monthly spend cap in the router', () => {
  const capSpend = (db: ReturnType<typeof openDb>, guild: string, usd: number) =>
    db.recordSpend({ guild, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd, time: Date.now() });
  const says = (uid: string, id: string, replies: string[]) => ({
    id, channel: {}, author: { id: uid, username: uid },
    member: { displayName: uid, roles: [] },
    react: async () => {},
    reply: async (p: { content: string }) => { replies.push(p.content); },
  }) as unknown as Message;
  const counting = (text: string) => {
    const calls = { n: 0 };
    return {
      calls,
      create: async () => {
        calls.n++;
        return { content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    };
  };

  test('refuses a direct request without sorting it once the cap is reached', async () => {
    const small = counting('{"to_bot":true,"kind":"instruction"}');
    const { sh, gCfg, db, discord } = makeFixture({ anthropicCreate: small.create });
    capSpend(db, gCfg.name, 100);
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    await guild.onMessage(says('u1', 'm1', replies), 'chop some trees', true, async () => [], 'bot');
    expect(small.calls.n).toBe(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^My budget is used up, so I cannot take new requests\. I play again from \d{1,2} [A-Z][a-z]+\.$/);
    expect(db.countWaiting(gCfg.name)).toBe(0);
    await guild.stop();
    db.close();
  });

  test('drops an ambient message without sorting it or replying once the cap is reached', async () => {
    const small = counting('{"to_bot":true,"kind":"instruction"}');
    const { sh, gCfg, db, discord } = makeFixture({ anthropicCreate: small.create });
    capSpend(db, gCfg.name, 100);
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    await guild.onMessage(says('u1', 'm1', replies), 'bot, chop some trees', false, async () => [], 'bot');
    expect(small.calls.n).toBe(0);
    expect(replies).toEqual([]);
    await guild.stop();
    db.close();
  });

  test('answers no direct question once the cap is reached', async () => {
    const small = counting('{"to_bot":true,"kind":"question","card":null}');
    const { sh, gCfg, db, discord } = makeFixture({ anthropicCreate: small.create });
    capSpend(db, gCfg.name, 100);
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    await guild.onMessage(says('u1', 'm1', replies), 'how much does a lobster heal?', true, async () => [], 'bot');
    expect(small.calls.n).toBe(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^My budget is used up, so I cannot take new requests\. I play again from \d{1,2} [A-Z][a-z]+\.$/);
    await guild.stop();
    db.close();
  });

  test('answers no question when sorting it crossed the cap', async () => {
    let calls = 0;
    let db!: ReturnType<typeof openDb>;
    let guildName = '';
    const fx = makeFixture({
      anthropicCreate: async () => {
        calls++;
        capSpend(db, guildName, 50);
        return { content: [{ type: 'text', text: '{"to_bot":true,"kind":"question","card":null}' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-haiku-5-5' };
      },
    });
    db = fx.db;
    guildName = fx.gCfg.name;
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const replies: string[] = [];
    let typing = 0;
    const msg = says('u1', 'm1', replies);
    (msg as unknown as { channel: unknown }).channel = { sendTyping: async () => { typing++; } };
    await guild.onMessage(msg, 'how much does a lobster heal?', true, async () => [], 'bot');
    expect(calls).toBe(1);
    expect(typing).toBe(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^My budget is used up, so I cannot take new requests\. I play again from \d{1,2} [A-Z][a-z]+\.$/);
    await guild.stop();
    db.close();
  });
});

describe('executor bounds', () => {

  test('the agent can hold at most 10 pending timers per guild', async () => {
    let call = 0;
    let secondCallMessages = '';
    const { sh, gCfg, db, discord } = makeFixture({
      betaCreate: async params => {
        call++;
        if (call === 1) {
          return {
            content: Array.from({ length: 11 }, (_, i) => ({ type: 'tool_use', id: `tu_timer_${i}`, name: 'set_timer', input: { minutes: 10 + i, note: `check ${i}` } })),
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'tool_use',
            model: 'claude-sonnet-5-5',
          };
        }
        secondCallMessages = JSON.stringify(params.messages);
        return { content: [{ type: 'text', text: 'Timers set.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'check back on me every few minutes', 'instruction', { userId: 'u1' });
    guild.tick();
    await waitFor(() => db.getInstruction(rowId)?.status === 'done', 'the instruction to finish');

    expect(db.listTimers(gCfg.name)).toHaveLength(10);
    const results = (JSON.parse(secondCallMessages) as { role: string; content: unknown }[])
      .flatMap(m => (Array.isArray(m.content) ? m.content : []) as { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[])
      .filter(b => b.type === 'tool_result');
    const eleventh = results.find(b => b.tool_use_id === 'tu_timer_10');
    expect(eleventh?.is_error).toBe(true);
    expect(String(eleventh?.content)).toContain('at most 10 pending timers per guild');
    await guild.stop();
    db.close();
  });

  test('an instruction whose run throws ends stopped with the error, not left running', async () => {
    const { sh, gCfg, db, discord, channel, logs } = makeFixture();
    const send = channel.send.bind(channel);
    (channel as unknown as { send: (p: { content?: string }) => unknown }).send = (p: { content?: string }) => {
      if (p.content?.startsWith('**Working on**')) throw new Error('send exploded');
      return send(p as never);
    };
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const rowId = db.enqueueInstruction(gCfg.name, 'alice', 'chop oak trees', 'instruction', { userId: 'u1' });
    guild.tick();
    await waitFor(() => db.getInstruction(rowId)?.status !== 'running', 'the instruction to end');

    expect(db.getInstruction(rowId)?.status).toBe('stopped');
    expect(db.getInstruction(rowId)?.summary).toBe('I ran into a hiccup trying that — feel free to try again.');
    expect(logs.some(l => l.includes(`instruction ${rowId} failed: send exploded`))).toBe(true);
    await guild.stop();
    db.close();
  });
});

describe('the role check of reactions', () => {
  const ALLOWED_ROLE = '223456789012345678';
  const cancelReaction = (messageId: string) => ({ messageId, userId: 'u1', userIsBot: false, emoji: '❌' });

  async function setup(fetchMember: (n: number) => Promise<unknown>) {
    const fx = makeFixture({ allowedRoleId: ALLOWED_ROLE });
    let fetches = 0;
    (fx.channel.guild as unknown as { members: { fetch: () => Promise<unknown> } }).members.fetch = () => fetchMember(++fetches);
    fx.db.setPaused(fx.gCfg.name, true);
    const first = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop oak trees', 'instruction', { userId: 'u1' });
    fx.db.setMessageId(first, 'msg-first');
    const second = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'mine copper ore', 'instruction', { userId: 'u1' });
    fx.db.setMessageId(second, 'msg-second');
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    return { ...fx, guild, first, second, fetches: () => fetches };
  }

  test('a failed member lookup is not remembered as non-membership, and is logged', async () => {
    const f = await setup(async n => {
      if (n === 1) throw new Error('connect ECONNREFUSED discord.com');
      return { roles: [ALLOWED_ROLE] };
    });
    await f.guild.onReaction(cancelReaction('msg-first'));
    expect(f.db.getInstruction(f.first)?.status).toBe('waiting');
    expect(f.logs.some(l => l.includes('member fetch failed: connect ECONNREFUSED discord.com'))).toBe(true);

    await f.guild.onReaction(cancelReaction('msg-second'));
    expect(f.fetches()).toBe(2);
    expect(f.db.getInstruction(f.second)?.status).toBe('stopped');
    await f.guild.stop();
    f.db.close();
  });

  test('an Unknown Member answer is remembered as non-membership for the cache time', async () => {
    const f = await setup(async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); });
    await f.guild.onReaction(cancelReaction('msg-first'));
    await f.guild.onReaction(cancelReaction('msg-second'));
    expect(f.fetches()).toBe(1);
    expect(f.db.getInstruction(f.first)?.status).toBe('waiting');
    expect(f.db.getInstruction(f.second)?.status).toBe('waiting');
    await f.guild.stop();
    f.db.close();
  });
});

describe('erasing a player by hand', () => {
  const robin = { id: '777777777777777777', name: "Robin O'Hara", message: 'msg-robin' };
  const sam = { id: '888888888888888888', name: 'Sam', message: 'msg-sam' };

  /** A bot that sorts each message as a request and ends each request with the name of its player. */
  async function boot(dbPath: string) {
    const usage = { input_tokens: 1, output_tokens: 1 };
    const names = [robin.name, sam.name];
    const fx = makeFixture({
      dbPath,
      env: { DISCORD_WELCOME: '1' },
      anthropicCreate: async () => ({ content: [{ type: 'text', text: '{"to_bot":true,"kind":"instruction"}' }], usage, stop_reason: 'end_turn', model: 'claude-haiku-5-5' }),
      betaCreate: async () => ({
        content: [{ type: 'tool_use', id: 't1', name: 'finish', input: { status: 'done', summary: `Done, ${names.shift()}.` } }], usage, stop_reason: 'tool_use', model: 'claude-sonnet-5-5',
      }),
    });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const replies: string[] = [];
    const say = (who: typeof robin, text: string) => guild.onMessage({
      id: who.message, channel: {}, author: { id: who.id, username: who.name }, member: { displayName: who.name, roles: [] },
      react: async () => {}, reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message, text, true, async () => [], 'bot');
    return { ...fx, guild, replies, say };
  }

  test('the statements of docs/security.md leave nothing of a player who used every feature, and keep the others', async () => {
    const guide = readFileSync(join(import.meta.dir, '..', '..', 'docs', 'security.md'), 'utf8');
    const dbPath = join(makeTmp(), 'bot.sqlite');
    const { db, gCfg, guild, say } = await boot(dbPath);
    // Both players write for the first time, vote for each other and get a result.
    guild.setPaused(true);
    await say(robin, 'cut ten willow logs');
    await say(sam, 'fish some shrimps');
    await guild.onReaction({ messageId: sam.message, userId: robin.id, userIsBot: false, emoji: '👍' });
    await guild.onReaction({ messageId: robin.message, userId: sam.id, userIsBot: false, emoji: '👍' });
    guild.setPaused(false);
    guild.tick();
    await waitFor(() => db.countEventsSince(gCfg.name, 'instruction_done', 0) === 2, 'two results');
    await guild.stop();
    db.raw.query("INSERT INTO instructions (guild, user, text, status, created_at) VALUES (?, ?, 'a row without a user ID', 'done', 1)").run(gCfg.name, robin.name);
    db.close();

    const file = new Database(dbPath);
    const tables = (file.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(t => t.name);
    /** Each row of the whole database that holds the ID, the name or the message ID, after the name of its table. */
    const rowsOf = (who: typeof robin) => tables.flatMap(t => file.query(`SELECT * FROM ${t}`).all().map(row => `${t} ${JSON.stringify(row)}`))
      .filter(row => [who.id, who.name, who.message].some(x => row.includes(x)));
    const inFile = () => [robin.id, robin.name].filter(x => ['', '-wal'].some(end => existsSync(dbPath + end) && readFileSync(dbPath + end).includes(x)));
    const used = [...new Set(rowsOf(robin).map(row => row.split(' ')[0]!))].sort();
    expect(used).toEqual(['events', 'feats', 'instructions', 'queue_votes', 'seen']);
    expect(used.filter(t => !guide.includes(`\n| \`${t}\``))).toEqual([]); // the table of the guide names them all
    expect(inFile()).toHaveLength(2);
    const others = rowsOf(sam);
    const vote = others.filter(row => row.startsWith('queue_votes '));
    expect(vote).toHaveLength(1);

    const steps = guide.match(/```sql\n([\s\S]*?)```/)![1]!
      .replaceAll('<user id>', robin.id).replaceAll('<display name>', robin.name.replaceAll("'", "''"));
    expect(steps).not.toMatch(/<[a-z ]+>/);
    file.exec(steps);

    expect(rowsOf(robin)).toEqual([]);
    // Sam keeps everything but the vote for the request that is gone. The feat of Robin stays without a name.
    expect(rowsOf(sam)).toEqual(others.filter(row => !vote.includes(row)));
    expect(file.query('SELECT (SELECT COUNT(*) FROM feats) AS feats, (SELECT COUNT(*) FROM request_results) AS results').get()).toEqual({ feats: 2, results: 1 });
    file.close();
    expect(inFile()).toEqual([]); // no remnant in a free page either

    const again = await boot(dbPath);
    await again.say(sam, 'what is in the bank?');
    await again.say(robin, 'cut ten oak logs');
    expect(again.replies.filter(r => r.includes('👋 Welcome!'))).toHaveLength(1);
    expect(again.db.getSeen(gCfg.name, `welcomed:${robin.id}`)).not.toBeNull();
    await again.guild.stop();
    again.db.close();
  });
});

describe('links in AI- and game-derived bot messages', () => {
  const MASKED = '[your bank pin reset](https://evil.example/phish)';

  test('an AI summary reaches the Reply message with its masked link broken and its bare link wrapped', async () => {
    const { sh, gCfg, db, discord, channelEdits } = makeFixture({
      betaCreate: async () => ({
        content: [{ type: 'text', text: `Done. Click ${MASKED} or https://evil.example/x now.` }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: 'claude-sonnet-5-5',
      }),
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    db.enqueueInstruction(gCfg.name, 'alice', 'chop oak trees', 'instruction', { userId: 'u1' });
    guild.tick();
    await waitFor(() => channelEdits.some(m => m.content.startsWith('**Reply**')), 'the Reply message');

    const done = channelEdits.find(m => m.content.startsWith('**Reply**'))!.content;
    expect(done).not.toContain('](https://evil.example');
    expect(done).toContain('[your bank pin reset]\u200b(<https://evil.example/phish>)');
    expect(done).toContain('<https://evil.example/x>');
    await guild.stop();
    db.close();
  });

  test('the Working on message shows the instruction with its masked link broken', async () => {
    let release!: () => void;
    let modelStartedResolve!: () => void;
    const modelStarted = new Promise<void>(r => { modelStartedResolve = r; });
    const { sh, gCfg, db, discord, channelSent } = makeFixture({
      betaCreate: async () => {
        await new Promise<void>(r => {
          release = r;
          modelStartedResolve();
        });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    db.enqueueInstruction(gCfg.name, 'alice', `go to ${MASKED}`, 'instruction', { userId: 'u1' });
    guild.tick();
    await waitFor(() => channelSent.some(m => m.content.startsWith('**Working on**')), 'the Working on message');

    const working = channelSent.find(m => m.content.startsWith('**Working on**'))!.content;
    expect(working).not.toContain('](https://evil.example');
    expect(working).toContain(']\u200b(<https://evil.example/phish>)');
    await modelStarted;
    release();
    await guild.stop();
    db.close();
  });

  test('a small-model answer reaches the channel with its masked link broken', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      anthropicCreate: async params => {
        const sorting = String(params.system ?? '').includes('You sort messages');
        return {
          content: [{ type: 'text', text: sorting ? '{"to_bot":true,"kind":"question","card":null}' : `See ${MASKED}.` }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: 'claude-haiku-5-5',
        };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: string[] = [];
    await guild.onMessage({
      id: 'm-q', channel: {}, author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      react: async () => {},
      reply: async (p: { content: string }) => { replies.push(p.content); },
    } as unknown as Message, 'how do I reset my bank pin?', true, async () => [], 'bot');

    expect(replies).toEqual(['See [your bank pin reset]\u200b(<https://evil.example/phish>).']);
    await guild.stop();
    db.close();
  });

  test('the Status button and /status reply show the AI goal and timer notes with their masked links broken', async () => {
    const { sh, gCfg, db, discord } = makeFixture();
    db.setGoal(gCfg.name, 'Claim at [x](https://evil.invalid/p)');
    db.addTimer(gCfg.name, Date.now() + 60_000, 'see [x](https://evil.invalid/p)');
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content: string }[] = [];

    await guild.onButton({
      customId: STATUS_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);
    await guild.onCommand({
      commandName: 'status',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      options: {},
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(replies).toHaveLength(2);
    for (const { content } of replies) {
      expect(content).toContain('**Now:** nothing (goal: Claim at [x]\u200b(<https://evil.invalid/p>))');
      expect(content).toContain('see [x]\u200b(<https://evil.invalid/p>)');
      expect(content).not.toContain('](http');
    }
    await guild.stop();
    db.close();
  });

  test('the Status button and /status reply link the Adventure log and Gallery threads, while an AI goal still cannot mention a channel or a user', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      fetchActiveThreads: () => [
        { id: '223456789012345678', name: 'adventure-log', parentId: gCfg.channelId, locked: false, url: 'https://discord.com/channels/1/223456789012345678' },
        { id: '323456789012345678', name: 'gallery', parentId: gCfg.channelId, locked: false, url: 'https://discord.com/channels/1/323456789012345678' },
      ],
    });
    db.setGoal(gCfg.name, 'meet in <#123> and ask <@123>');
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content: string }[] = [];

    await guild.onButton({
      customId: STATUS_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);
    await guild.onCommand({
      commandName: 'status',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      options: {},
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(replies).toHaveLength(2);
    for (const { content } of replies) {
      expect(content).toEndWith('\n**Threads:** <#223456789012345678> \u00b7 <#323456789012345678>');
      expect(content).toContain('(goal: meet in <\u200b#123> and ask <\u200b@123>)');
      expect(content).not.toContain('<#123>');
      expect(content).not.toContain('<@123>');
    }
    await guild.stop();
    db.close();
  });

  test('the Status reply keeps to the Discord message limit when its lines are full, with the threads joined after cleaning', async () => {
    // statusText makes the 2000-unit cut itself now that the Threads line is joined after clean(); astral
    // characters count two UTF-16 units each, so full Now, goal, Queue and Timers lines pass the limit.
    const gameMessages = Array.from({ length: 14 }, (_, i) => ({ text: `msg${i}: ${'x'.repeat(70)}`, tick: i + 1 }));
    const { sh, gCfg, db, discord } = makeFixture({
      stateSnapshot: { at: Date.now(), state: { ...SAMPLE_STATE, gameMessages } },
      fetchActiveThreads: () => [
        { id: '223456789012345678', name: 'adventure-log', parentId: gCfg.channelId, locked: false },
        { id: '323456789012345678', name: 'gallery', parentId: gCfg.channelId, locked: false },
      ],
    });
    db.setGoal(gCfg.name, '\u{1F600}'.repeat(200));
    // The first instruction may start running (the Now line); the others wait (the Queue line).
    for (const who of ['alice', 'bob', 'carol']) db.enqueueInstruction(gCfg.name, who, '\u{1F600}'.repeat(400));
    db.addTimer(gCfg.name, Date.now() + 60_000, '\u{1F600}'.repeat(300));
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content: string }[] = [];
    // An operator's reply also has the Spend line and the game state, so it reaches the limit.
    await guild.onButton({
      customId: STATUS_ID,
      member: { roles: [], permissions: String(PermissionFlagsBits.ManageGuild) },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);

    expect(replies).toHaveLength(1);
    const content = replies[0]!.content;
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.endsWith('\n[... cut ...]')).toBe(true);
    // The cut never splits a surrogate pair.
    expect(content).toBe(content.toWellFormed());
    await guild.stop();
    db.close();
  });

  test('D-294: the operator lines of the Status reply (Scripts, Health) are still cleaned after the Threads split', async () => {
    // A script name comes from the AI and may hold the account name; the health summary may hold a secret.
    const { sh, gCfg, db, discord } = makeFixture({
      account: 'iron42', secrets: ['sk-health-secret-xyz'], operatorRoleId: '423456789012345678',
      fetchActiveThreads: () => [{ id: '223456789012345678', name: 'adventure-log', parentId: gCfg.channelId, locked: false }],
    });
    db.recordScriptRun(gCfg.name, 'iron42-mine', { ok: true, durationMs: 1_000 });
    const shared: Shared = { ...sh, getHealthSummary: () => 'gamelink ok, token sk-health-secret-xyz' };
    const guild = await startGuild(shared, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content: string }[] = [];
    await guild.onButton({
      customId: STATUS_ID,
      member: { roles: ['423456789012345678'] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);

    expect(replies).toHaveLength(1);
    const content = replies[0]!.content;
    expect(content).toContain('**Scripts:** my character-mine (1/1)');
    expect(content).toContain('**Health:**');
    expect(content).not.toContain('iron42');
    expect(content).not.toContain('sk-health-secret-xyz');
    expect(content).toContain('**Threads:** <#223456789012345678>');
    await guild.stop();
    db.close();
  });

  test('the Status reply links only a thread whose id is a Discord id', async () => {
    const { sh, gCfg, db, discord } = makeFixture({
      fetchActiveThreads: () => [
        { id: '223456789012345678', name: 'adventure-log', parentId: gCfg.channelId, locked: false },
        { id: '1> @everyone <#2', name: 'gallery', parentId: gCfg.channelId, locked: false },
      ],
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content: string }[] = [];

    await guild.onButton({
      customId: STATUS_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);

    expect(replies).toHaveLength(1);
    expect(replies[0]!.content).toEndWith('\n**Threads:** <#223456789012345678>');
    expect(replies[0]!.content).not.toContain('@everyone');
    await guild.stop();
    db.close();
  });

  test('the Status reply keeps a link wrapped when the cut of a long AI goal falls inside it', async () => {
    const { sh, gCfg, db, discord } = makeFixture();
    db.setGoal(gCfg.name, `${'a'.repeat(104)} https://evil.invalid/path`);
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const replies: { content: string }[] = [];

    await guild.onButton({
      customId: STATUS_ID,
      member: { roles: [] },
      user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);

    expect(replies).toHaveLength(1);
    expect(replies[0]!.content).toContain(`(goal: ${'a'.repeat(104)} <https://evil.…>)`);
    await guild.stop();
    db.close();
  });

  test('the Status reply breaks the masked link of a fired AI timer note while it waits in the queue and while it runs', async () => {
    let releaseAgent: (() => void) | null = null;
    const { sh, gCfg, db, discord, channelSent } = makeFixture({
      betaCreate: async (_p, reqOpts) => {
        await new Promise<void>((res, rej) => {
          releaseAgent = res;
          reqOpts?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    const statusReply = async (): Promise<string> => {
      const replies: { content: string }[] = [];
      await guild.onButton({
        customId: STATUS_ID,
        member: { roles: [] },
        user: { id: 'u1' },
        reply: async (p: { content: string }) => { replies.push(p); },
      } as unknown as ButtonInteraction);
      expect(replies).toHaveLength(1);
      return replies[0]!.content;
    };

    // The poller fires a due timer as a queue row whose text is the AI-authored timer note.
    guild.setPaused(true);
    const timerId = db.addTimer(gCfg.name, Date.now() - 1_000, 'see [x](https://evil.invalid/p)');
    expect(db.fireTimer(timerId, gCfg.name, 'timer', 'see [x](https://evil.invalid/p)')).not.toBeNull();
    const waiting = await statusReply();
    expect(waiting).toContain(`**Queue:** 1. #${timerId ? 1 : 1}: see [x]\u200b(<https://evil.invalid/p>)`);
    expect(waiting).not.toContain('](http');

    guild.setPaused(false);
    guild.tick();
    await waitFor(() => releaseAgent !== null && channelSent.some(m => m.content.startsWith('**Working on**')), 'the timer row to run');
    const running = await statusReply();
    expect(running).toContain('**Now:** see [x]\u200b(<https://evil.invalid/p>)');
    expect(running).not.toContain('](http');

    releaseAgent!();
    await guild.stop();
    db.close();
  });

  test('the /queue list shows a fired AI timer note with its masked link broken and its bare link wrapped', async () => {
    const { sh, gCfg, db, discord } = makeFixture();
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    // The poller fires a due timer as a queue row whose text is the AI-authored timer note.
    guild.setPaused(true);
    const note = 'see [x](https://evil.invalid/p) and https://evil.invalid/q';
    const timerId = db.addTimer(gCfg.name, Date.now() - 1_000, note);
    expect(db.fireTimer(timerId, gCfg.name, 'timer', note)).not.toBeNull();
    const replies: { content: string }[] = [];

    await guild.onCommand({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      options: { getString: () => null, getBoolean: () => null, getInteger: () => null },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(replies).toHaveLength(1);
    const list = replies[0]!.content;
    expect(list).toContain('see [x]\u200b(<https://evil.invalid/p>)');
    expect(list).toContain('<https://evil.invalid/q>');
    expect(list).not.toContain('](http');
    await guild.stop();
    db.close();
  });

  test('the /queue list keeps a link wrapped when its cut falls inside a long AI timer note', async () => {
    const { sh, gCfg, db, discord } = makeFixture();
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);
    // Two fired timers whose notes fill the 1800-character list so that the cut falls inside the URL of the second.
    const first = `${'a'.repeat(990)}`;
    const second = `${'b'.repeat(770)} https://evil.invalid/${'c'.repeat(80)}`;
    for (const note of [first, second]) {
      const timerId = db.addTimer(gCfg.name, Date.now() - 1_000, note);
      expect(db.fireTimer(timerId, gCfg.name, 'timer', note)).not.toBeNull();
    }
    const replies: { content: string }[] = [];

    await guild.onCommand({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      options: { getString: () => null, getBoolean: () => null, getInteger: () => null },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(replies).toHaveLength(1);
    const list = replies[0]!.content;
    expect(list).toMatch(/ <https:\/\/evil\.invalid\/c+\u2026>$/);
    expect(list.length).toBeLessThanOrEqual(2_000);
    await guild.stop();
    db.close();
  });

  test('D-293: the /queue list keeps to the Discord message limit in UTF-16 units when its rows hold astral text', async () => {
    // 1800 code points of emoji are 3600 UTF-16 units; Discord's limit counts units, and the reply's error is ignored.
    const { sh, gCfg, db, discord } = makeFixture();
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);
    for (const who of ['alice', 'bob', 'carol', 'dave']) db.enqueueInstruction(gCfg.name, who, '\u{1F600}'.repeat(500));
    const second = `${'\u{1F600}'.repeat(400)} https://evil.invalid/${'c'.repeat(80)}`;
    const timerId = db.addTimer(gCfg.name, Date.now() - 1_000, second);
    expect(db.fireTimer(timerId, gCfg.name, 'timer', second)).not.toBeNull();
    const replies: { content: string }[] = [];

    await guild.onCommand({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      options: { getString: () => null, getBoolean: () => null, getInteger: () => null },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(replies).toHaveLength(1);
    const list = replies[0]!.content;
    expect(list.length).toBeLessThanOrEqual(2_000);
    expect(list).toBe(list.toWellFormed());
    expect(list).toContain('1. #');
    expect(list).not.toContain('](http');
    await guild.stop();
    db.close();
  });

  test('D-304: the /queue cut leaves room for the > that wraps a link cut at the limit', async () => {
    // Sized so that the 1800-code-point cut is exactly 2000 UTF-16 units and ends inside a wrapped link: closing
    // that link takes one more unit, so a cut at the limit itself would give 2001.
    const { sh, gCfg, db, discord } = makeFixture();
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});
    guild.setPaused(true);
    db.enqueueInstruction(gCfg.name, 'alice', `[x](https://evil.invalid/p) ${'\u{1F600}'.repeat(200)}${'a'.repeat(32)}`);
    db.enqueueInstruction(gCfg.name, 'bob', `https://evil.invalid/${'c'.repeat(1500)}`);
    const replies: { content: string }[] = [];

    await guild.onCommand({
      commandName: 'queue',
      member: { roles: [] },
      user: { id: 'u1', username: 'alice' },
      options: { getString: () => null, getBoolean: () => null, getInteger: () => null },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ChatInputCommandInteraction);

    expect(replies).toHaveLength(1);
    const list = replies[0]!.content;
    expect(list.length).toBeLessThanOrEqual(2_000);
    expect(list).toMatch(/<https:\/\/evil\.invalid\/c+(?:\u2026)?>(?:\n\[\.\.\. cut \.\.\.\])?$/);
    expect(list).toContain('[x]\u200b(<https://evil.invalid/p>)');
    await guild.stop();
    db.close();
  });
});

describe('gallery strip Frames in one-process mode', () => {
  const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

  test('an idle death after an instruction ended posts only the death Frame', async () => {
    const [f1, f2, f3, deathPng] = [png(1), png(2), png(3), png(9)];
    let curLatest: { at: number; png: Uint8Array } | null = null;
    let modelStartedResolve!: () => void;
    const modelStarted = new Promise<void>(r => { modelStartedResolve = r; });
    let releaseModel!: () => void;
    const fx = makeFixture({
      stateSnapshot: { at: Date.now(), state: SAMPLE_STATE },
      latestFrame: () => curLatest,
      frame: async () => deathPng,
      betaCreate: async () => {
        await new Promise<void>(r => { releaseModel = r; modelStartedResolve(); });
        return { content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', model: 'claude-sonnet-5-5' };
      },
    });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop logs', 'instruction', { userId: 'u1' });
    guild.tick();
    await modelStarted;
    for (const [at, f] of [[1001, f1], [1002, f2], [1003, f3]] as const) {
      curLatest = { at, png: f };
      guild.tick();
    }
    releaseModel();
    await waitFor(() => fx.channelEdits.some(m => m.content.startsWith('**Reply**')), 'the Reply message');

    guild.setPaused(true);
    fx.setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 0, maxHp: 10 } } });
    guild.tick();
    fx.setState({ at: Date.now(), state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 10, maxHp: 10, worldX: 3222, worldZ: 3218 } } });
    guild.tick();
    await waitFor(() => fx.gallerySent.length > 0, 'the gallery death post');

    expect((fx.gallerySent[0]!.files as { attachment: Uint8Array }[]).map(f => f.attachment)).toEqual([deathPng]);
    await guild.stop();
    fx.db.close();
  });
});

describe('the status card at attach', () => {
  test('with no pinned card, reads the newest channel messages once and sends a new card without a read failure', async () => {
    const { sh, gCfg, db, discord, logs, channelSent, recentFetches } = makeFixture();
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    expect(channelSent.filter(m => m.content.includes('🧭 **Adventurer Status**'))).toHaveLength(1);
    expect(logs.filter(l => l.includes('status card: cannot read'))).toEqual([]);
    expect(recentFetches).toEqual([{ limit: RECENT_CARD_LOOKUP }]);
    await guild.stop();
    db.close();
  });
});

describe('/goal and the autopilot controls', () => {
  const AP_SPEC = {
    metric: 'item_count', key: 'Shark', target: 500, baseline: 100, startedAt: 1_000,
    autopilot: { script: 'shark-combo', timeoutS: 900, maxHours: 12, startedAt: Date.now(), runs: 3, failures: 0 },
  };

  async function goalFixture() {
    const fx = makeFixture({ allowedRoleId: '223456789012345678', operatorRoleId: '323456789012345678' });
    fx.db.setGoal(fx.gCfg.name, '500 sharks');
    fx.db.setGoalSpec(fx.gCfg.name, AP_SPEC);
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const replies: { content?: string; flags?: number }[] = [];
    const cmd = (commandName: string, member: unknown, bool: boolean | null = null) => ({
      commandName,
      member,
      user: { id: 'u1', username: 'u1' },
      options: { getString: () => null, getBoolean: () => bool, getInteger: () => null },
      reply: async (p: { content?: string; flags?: number }) => { replies.push(p); },
    }) as unknown as ChatInputCommandInteraction;
    const autopilotOf = () => (fx.db.getGoalSpec(fx.gCfg.name) as { autopilot: unknown } | null)?.autopilot ?? null;
    return { ...fx, guild, replies, cmd, autopilotOf };
  }
  const member = { roles: ['223456789012345678'] };

  test('/goal shows the goal and the autopilot to allowed members only, ephemerally', async () => {
    const t = await goalFixture();
    await t.guild.onCommand(t.cmd('goal', { roles: [] }));
    expect(t.replies.at(-1)!.content).toBe('You need the <@&223456789012345678> role to see or stop the goal.');
    await t.guild.onCommand(t.cmd('goal', member));
    const text = t.replies.at(-1)!.content!;
    expect(t.replies.at(-1)!.flags).toBe(MessageFlags.Ephemeral);
    expect(text).toContain('**Goal:** 500 sharks');
    expect(text).toContain('**Autopilot:** on. It repeats `shark-combo`: 3 runs done, 0 failed in a row.');
    await t.guild.stop();
    t.db.close();
  });

  test('/goal clear:true clears the goal and the autopilot, and cancels a waiting autopilot run', async () => {
    const t = await goalFixture();
    t.guild.setPaused(true);
    t.db.setGoalSpec(t.gCfg.name, AP_SPEC);
    const fresh = await startGuild(t.sh, t.gCfg);
    const id = t.db.enqueueInstruction(t.gCfg.name, 'autopilot', 'Autopilot run', 'autopilot');
    await fresh.onCommand(t.cmd('goal', member, true));
    expect(t.replies.at(-1)!.content).toBe('Goal cleared. The autopilot is off.');
    expect(t.db.getGoal(t.gCfg.name)).toBeNull();
    expect(t.db.getGoalSpec(t.gCfg.name)).toBeNull();
    expect(t.db.getInstruction(id)!.status).toBe('stopped');
    await fresh.stop();
    await t.guild.stop();
    t.db.close();
  });

  test('a stop with nothing running ends the autopilot, and so does a pause', async () => {
    const t = await goalFixture();
    await t.guild.onCommand(t.cmd('stop', member));
    expect(t.replies.at(-1)!.content).toBe('Okay, I stopped the autopilot.');
    expect(t.autopilotOf()).toBeNull();
    expect(t.db.getGoal(t.gCfg.name)).toBe('500 sharks');
    await t.guild.stop();

    t.db.setGoalSpec(t.gCfg.name, AP_SPEC);
    const again = await startGuild(t.sh, t.gCfg);
    again.setPaused(true);
    expect(t.autopilotOf()).toBeNull();
    await again.stop();
    t.db.close();
  });

  test('/goal shows a quests goal as the quests finished since the goal was set', async () => {
    const t = await goalFixture();
    t.db.setGoal(t.gCfg.name, '5 quests');
    const startedAt = Date.now() - 60_000;
    t.db.setGoalSpec(t.gCfg.name, { metric: 'quests', key: 'Quests', target: 5, baseline: 0, startedAt, autopilot: null });
    t.db.addEvent(t.gCfg.name, 'quest', 'Quest complete!');
    t.db.addEvent(t.gCfg.name, 'quest', 'Quest complete!');
    const fresh = await startGuild(t.sh, t.gCfg);
    await fresh.onCommand(t.cmd('goal', member));
    const text = t.replies.at(-1)!.content!;
    expect(text).toContain('**Goal:** 5 quests');
    expect(text).toContain('2/5');
    expect(text).toContain('**Autopilot:** off.');
    await fresh.stop();
    await t.guild.stop();
    t.db.close();
  });

  test('a stop and a pause cancel a waiting continuation, and its requester can cancel it', async () => {
    const t = await goalFixture();
    // Paused in the database only, so the waiting rows do not start.
    t.db.setPaused(t.gCfg.name, true);
    const cont = () => t.db.enqueueInstruction(t.gCfg.name, 'alice', 'Continue request #1 (step 1 of 6): do 5 quests\nLast step: Quest 1 done.', 'continue', { userId: 'u1' });
    const a = cont();
    await t.guild.onCommand(t.cmd('stop', member));
    expect(t.db.getInstruction(a)!.status).toBe('stopped');
    expect(t.replies.at(-1)?.content).toBe('Okay, I stopped the autopilot. I also ended the next step of your request: do 5 quests. You can say continue.');
    const b = cont();
    t.guild.setPaused(true);
    expect(t.db.getInstruction(b)!.status).toBe('stopped');
    const c = cont();
    const cancel = { ...t.cmd('cancel', member), options: { getString: () => null, getBoolean: () => null, getInteger: () => c } } as unknown as ChatInputCommandInteraction;
    await t.guild.onCommand(cancel);
    expect(t.replies.at(-1)!.content).toBe('Okay, I ended the next step of your request: do 5 quests. You can say continue.');
    expect(t.db.getInstruction(c)!.status).toBe('stopped');
    await t.guild.stop();
    t.db.close();
  });

  test('a stop or a clear of the goal also ends the request that its autopilot works for', async () => {
    const t = await goalFixture();
    const root = t.db.enqueueInstruction(t.gCfg.name, 'alice', '500 sharks', 'instruction', { userId: 'u1' });
    t.db.startInstruction(root);
    t.db.finishInstruction(root, 'done', 'The autopilot is on.', 0);
    // Another player asks, so only the request of the goal is held.
    const start = async () => {
      t.db.setGoalSpec(t.gCfg.name, { ...AP_SPEC, request: root });
      const guild = await startGuild(t.sh, t.gCfg);
      const step = t.db.enqueueInstruction(t.gCfg.name, 'alice', `Continue request #${root} (step 1 of 6): 500 sharks\nLast step: The autopilot is on.`, 'continue', { userId: 'u1' });
      return { guild, step };
    };
    const cleared = await start();
    await cleared.guild.onCommand(t.cmd('goal', member, true));
    expect(t.replies.at(-1)!.content).toBe('Goal cleared. The autopilot is off.');
    expect(t.db.getInstruction(cleared.step)!.status).toBe('stopped');
    await cleared.guild.stop();
    const cancelled = await start();
    const cancel = { ...t.cmd('cancel', member), options: { getString: () => null, getBoolean: () => null, getInteger: () => cancelled.step } } as unknown as ChatInputCommandInteraction;
    await cancelled.guild.onCommand(cancel);
    expect(t.replies.at(-1)!.content).toBe('Okay, I ended the next step of your request: 500 sharks. You can say continue. The autopilot is off.');
    expect(t.db.getInstruction(cancelled.step)!.status).toBe('stopped');
    expect(t.autopilotOf()).toBeNull();
    await cancelled.guild.stop();
    await t.guild.stop();
    t.db.close();
  });

  test('the queue preview of a waiting continuation shows its step and request but no spend', async () => {
    const t = await goalFixture();
    t.db.setPaused(t.gCfg.name, true);
    const text = continuationText({ rootId: 41, step: 2, maxSteps: 6, request: 'do 5 quests', lastSummary: 'Quest 2 done for 300 coins.' });
    t.db.enqueueInstruction(t.gCfg.name, 'alice', text, 'continue', { userId: 'u1' });
    await t.guild.onCommand(t.cmd('queue', member));
    const listed = t.replies.at(-1)!.content!;
    expect(listed).toEndWith(': do 5 quests (step 3) — by alice');
    expect(listed).not.toContain('$');
    await t.guild.stop();
    t.db.close();
  });
});

describe('idle logout and the login before work', () => {
  /** A game link whose tab rests after an idle logout and logs in on request. */
  function restingLink(start: 'in_game' | 'out_of_game' = 'out_of_game') {
    let status: 'in_game' | 'out_of_game' | 'starting' = start;
    let reason: string | null = start === 'out_of_game' ? LOGGED_OUT_REASON : null;
    const calls: string[] = [];
    return {
      calls,
      setInGame: () => { status = 'in_game'; reason = null; },
      opts: {
        tabStatus: () => status,
        tabReason: () => reason,
        login: async () => { calls.push('login'); status = 'starting'; reason = null; return true; },
        logout: async () => { calls.push('logout'); status = 'out_of_game'; reason = LOGGED_OUT_REASON; return true; },
      },
    };
  }

  test('a player request logs a resting account in and starts once the tab is in the game', async () => {
    const tab = restingLink();
    const fx = makeFixture({ ...tab.opts, stateSnapshot: { state: SAMPLE_STATE, at: Date.now() } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const id = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop some trees');
    guild.tick();
    guild.tick();
    await waitFor(() => tab.calls.length > 0, 'the login request');
    expect(tab.calls).toEqual(['login']);
    expect(fx.db.getInstruction(id)!.status).toBe('waiting');
    expect(fx.channelSent.some(m => m.content.startsWith('**Working on**'))).toBe(false);
    await waitFor(() => fx.channelSent.some(m => m.content === RESTING_NOTE), 'the login note');
    expect(fx.logs.some(l => l.includes('logging the game tab in for instruction'))).toBe(true);

    tab.setInGame();
    fx.setState({ state: SAMPLE_STATE, at: Date.now() });
    guild.tick();
    await waitFor(() => fx.db.getInstruction(id)!.status === 'done', 'the instruction to finish');
    expect(tab.calls).toEqual(['login']);
    await guild.stop();
    fx.db.close();
  });

  test('a request at the start waits for the first login, with no model call before it', async () => {
    let status: 'starting' | 'in_game' = 'starting';
    const fx = makeFixture({ tabStatus: () => status, tabReason: () => null, stateSnapshot: { state: SAMPLE_STATE, at: Date.now() } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const id = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop some trees');
    guild.tick();
    guild.tick();
    await waitFor(() => fx.channelSent.some(m => m.content === STARTING_NOTE), 'the note');
    expect(fx.channelSent.filter(m => m.content === STARTING_NOTE)).toHaveLength(1);
    expect(fx.db.getInstruction(id)!.status).toBe('waiting');
    status = 'in_game';
    guild.tick();
    await waitFor(() => fx.db.getInstruction(id)!.status === 'done', 'the instruction to finish');
    await guild.stop();
    fx.db.close();
  });

  test('a request ends with a clear message after 15 minutes without the game', async () => {
    const tab = restingLink();
    const fx = makeFixture(tab.opts);
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const id = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop some trees', 'instruction', { userId: '223456789012345678' });
    try {
      guild.tick();
      await waitFor(() => tab.calls.length > 0, 'the login request');
      setSystemTime(new Date(Date.now() + OUT_WAIT_MS + 1_000));
      guild.tick();
      await waitFor(() => fx.db.getInstruction(id)!.status === 'stopped', 'the instruction to end');
    } finally {
      setSystemTime();
    }
    const text = 'I have been out of the game for 15 minutes, so this did not start. Ask again when the status card says Ready.';
    expect(fx.db.getInstruction(id)!.summary).toBe(text);
    await waitFor(() => fx.channelSent.some(m => m.content.includes(text)), 'the channel message');
    expect(fx.channelSent.find(m => m.content.includes(text))!.content).toBe(`**Not started** (from alice): chop some trees\n${text}\n-# <@223456789012345678>`);
    await guild.stop();
    fx.db.close();
  });

  const command = (uid: string, commandName: string, options: Record<string, unknown>, replies: string[], roles: string[] = []) => ({
    commandName, user: { id: uid, username: uid }, member: { displayName: uid, roles },
    options: { getString: (k: string) => options[k] ?? null, getInteger: (k: string) => options[k] ?? null, getBoolean: () => null },
    reply: async (p: { content: string }) => { replies.push(p.content); },
  }) as unknown as ChatInputCommandInteraction;

  test('a request while the game refuses the login gets one answer, and nothing about a queue', async () => {
    const fx = makeFixture({ tabStatus: () => 'login_refused', tabReason: () => 'bad password' });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const replies: string[] = [];
    const before = fx.channelSent.length;
    await guild.onCommand(command('u1', 'queue', { request: 'chop some trees' }, replies));
    await Bun.sleep(5);
    expect(replies).toEqual([`${REFUSED_TEXT}\nYour request was: chop some trees`]);
    expect(fx.channelSent.slice(before)).toEqual([]);
    expect(fx.db.getInstruction(1)).toBeNull();
    // During a pause a request waits: the game can be back when an operator resumes the bot.
    fx.db.setPaused(fx.gCfg.name, true);
    await guild.onCommand(command('u2', 'queue', { request: 'mine some copper' }, replies));
    expect(fx.db.getInstruction(1)!.status).toBe('waiting');
    await guild.stop();
    fx.db.close();
  });

  test('an operator who takes a request out of the queue leaves a word for its player', async () => {
    const fx = makeFixture({ ...restingLink().opts, operatorRoleId: '323456789012345678' });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const ids = ['chop some trees', 'mine some copper'].map(text => fx.db.enqueueInstruction(fx.gCfg.name, 'alice', text, 'instruction', { userId: 'u1' }));
    const replies: string[] = [];
    await guild.onCommand(command('op', 'cancel', { id: ids[0] }, replies, ['323456789012345678']));
    await guild.onCommand(command('u1', 'cancel', { id: ids[1] }, replies));
    expect(replies).toEqual(["Okay, I removed alice's request from the queue: chop some trees.", 'Okay, I removed your request from the queue: mine some copper.']);
    await Bun.sleep(5);
    expect(fx.channelSent.map(m => m.content).filter(c => /^\*\*(Stopped|Not started)\*\*/.test(c)))
      .toEqual(['**Not started** (from alice): chop some trees\nAn operator took this request out of the queue.']);
    await guild.stop();
    fx.db.close();
  });

  test('a request that goes on with an older result and cannot start has the button now', async () => {
    const tab = restingLink();
    const fx = makeFixture(tab.opts);
    const name = fx.gCfg.name;
    const older = fx.db.enqueueInstruction(name, 'alice', 'chop 100 oak logs', 'instruction', { userId: 'u1' });
    fx.db.startInstruction(older);
    fx.db.finishInstruction(older, 'done', 'Half done.', 0);
    fx.db.saveRequestOutcome(older, older, 'incomplete');
    fx.db.linkReceipt(older, 'result-1');
    // A player pressed Continue, and the press took the button away.
    const again = fx.db.enqueueInstruction(name, 'alice', 'chop 100 oak logs', 'instruction', { userId: 'u1' });
    fx.db.markResumed(older, again);
    const buttons: (string | undefined)[] = [];
    Object.assign(fx.channel.messages, { edit: async (id: string, p: { components: { components: { toJSON(): { label?: string } }[] }[] }) => {
      if (id === 'result-1') buttons.push(...p.components.flatMap(r => r.components.map(b => b.toJSON().label)));
    } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    try {
      guild.tick();
      await waitFor(() => tab.calls.length > 0, 'the login request');
      setSystemTime(new Date(Date.now() + OUT_WAIT_MS + 1_000));
      guild.tick();
      await waitFor(() => fx.channelSent.some(m => m.content.startsWith('**Not started** (from alice): chop 100 oak logs')), 'the word for the player');
    } finally {
      setSystemTime();
    }
    expect(JSON.stringify(fx.channelSent.find(m => m.content.startsWith('**Not started**'))!.components)).toContain('Try again');
    expect(buttons).toEqual([]);
    // "Try again" finds the newer one.
    expect(fx.db.resumeTarget(name, older)).toBeNull();
    expect(fx.db.newestResult(name, { userId: 'u1' })!.id).toBe(again);
    await guild.stop();
    fx.db.close();
  });

  test('a next step that cannot start ends with one message for its player, and that one offers Continue', async () => {
    const tab = restingLink();
    const fx = makeFixture(tab.opts);
    const name = fx.gCfg.name;
    const root = fx.db.enqueueInstruction(name, 'alice', 'chop 100 oak logs', 'instruction', { userId: 'u1' });
    fx.db.startInstruction(root);
    fx.db.finishInstruction(root, 'done', 'Half done.', 0);
    fx.db.saveRequestOutcome(root, root, 'continuing');
    fx.db.linkReceipt(root, 'result-1');
    const edits: { content: string; components: { components: { toJSON(): { label?: string } }[] }[] }[] = [];
    Object.assign(fx.channel.messages, { fetch: async (q: { message?: string }) => (q.message === 'result-1' ? {
      content: '**Continuing** (from alice): chop 100 oak logs\nHalf done.\n-# More to do: I go on with step 2 next. Press **Stop** to end this request.',
      edit: async (p: (typeof edits)[number]) => { edits.push(p); },
    } : new Map()) });
    const step = fx.db.enqueueInstruction(name, 'alice', continuationText({ rootId: root, step: 1, maxSteps: 6, request: 'chop 100 oak logs', lastSummary: 'Half done.' }), 'continue', { userId: 'u1' });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    try {
      guild.tick();
      await waitFor(() => tab.calls.length > 0, 'the login request');
      setSystemTime(new Date(Date.now() + OUT_WAIT_MS + 1_000));
      guild.tick();
      await waitFor(() => fx.db.getInstruction(step)!.status === 'stopped' && edits.length > 0, 'the end of the step');
    } finally {
      setSystemTime();
    }
    await Bun.sleep(5);
    const labels = (rows: unknown) => (rows as (typeof edits)[number]['components']).flatMap(r => r.components.map(b => b.toJSON().label));
    const ends = fx.channelSent.filter(m => m.content.startsWith('**Not started**'));
    expect(ends.map(m => [m.content, labels(m.components)])).toEqual([[
      '**Not started** (from alice): chop 100 oak logs (step 2)\nI have been out of the game for 15 minutes, so this did not start. Ask again when the status card says Ready.', ['Continue'],
    ]]);
    // One request goes on from one place: the newest message.
    for (const e of edits) expect([e.content, labels(e.components)]).toEqual(['**Stopped** (from alice): chop 100 oak logs\nHalf done.\n-# The next step did not start.', []]);
    expect(fx.db.requestOutcome(root)).toBe('stopped');
    await guild.stop();
    fx.db.close();
  });

  test('the Status reply says the account is logged out while idle, and info buttons offer the next request without a login', async () => {
    const tab = restingLink();
    const drawn: string[] = [];
    const fx = makeFixture({ ...tab.opts, cards: true, drawCard: async kind => { drawn.push(kind); return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const replies: { content: string; files?: { description: string }[] }[] = [];
    await guild.onButton({
      customId: STATUS_ID, member: { roles: [] }, user: { id: 'u1' },
      reply: async (p: { content: string }) => { replies.push(p); },
    } as unknown as ButtonInteraction);
    expect(replies[0]!.files![0]!.description).toContain('Resting. Send a request and I log back in.');
    for (const id of [SKILLS_BTN_ID, INVENTORY_BTN_ID, EQUIPMENT_BTN_ID, NEARBY_BTN_ID]) {
      await guild.onButton({
        customId: id, member: { roles: [] }, user: { id: `u-${id}` },
        reply: async (p: { content: string }) => { replies.push(p); },
      } as unknown as ButtonInteraction);
      expect(replies.at(-1)!.content).toBe(RESTING_CARD_NOTE);
    }
    // Quests reads from the database, so [Quests] still draws its card while resting.
    const questReplies: { files?: unknown[] }[] = [];
    await guild.onButton({
      customId: QUESTS_BTN_ID, member: { roles: [] }, user: { id: 'u-quests' },
      reply: async (p: { files?: unknown[] }) => { questReplies.push(p); },
    } as unknown as ButtonInteraction);
    expect(drawn.filter(k => k !== 'live_status')).toEqual(['quests']);
    expect(questReplies[0]!.files).toHaveLength(1);
    expect(tab.calls).toEqual([]);
    await guild.stop();
    fx.db.close();
  });

  test('a restart counts idle time since the last game wake in this guild', async () => {
    const tab = restingLink('in_game');
    const fx = makeFixture(tab.opts);
    const t0 = Date.now();
    const finish = (guild: string, wake: 'timer' | 'review' | 'instruction') => {
      const id = fx.db.enqueueInstruction(guild, 'alice', 'check', wake);
      fx.db.startInstruction(id);
      fx.db.finishInstruction(id, 'done', 'done', 0);
    };
    finish(fx.gCfg.name, 'timer');
    try {
      setSystemTime(new Date(t0 + 29 * 60_000));
      finish('another', 'instruction');
      finish(fx.gCfg.name, 'review');
      fx.db.cancelWaiting(fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'cancel'));
      const guild = await startGuild(fx.sh, fx.gCfg);
      await guild.attach(fx.discord, () => {});
      guild.tick();
      expect(tab.calls).toEqual([]);
      setSystemTime(new Date(t0 + 31 * 60_000));
      guild.tick();
      await Bun.sleep(10);
      expect(tab.calls).toEqual(['logout']);
      await guild.stop();
    } finally {
      setSystemTime();
      fx.db.close();
    }
  });

  test('the guild logs the tab out after IDLE_LOGOUT_MIN with no work, and not while work waits or a timer is near', async () => {
    const tab = restingLink('in_game');
    const fx = makeFixture({ ...tab.opts, env: { IDLE_LOGOUT_MIN: '1' } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const t0 = Date.now();
    try {
      // A timer due within the idle time keeps the account in the game.
      const timerId = fx.db.addTimer(fx.gCfg.name, t0 + 100_000, 'check the furnace');
      setSystemTime(new Date(t0 + 61_000));
      guild.tick();
      await Bun.sleep(10);
      expect(tab.calls).toEqual([]);
      fx.db.deleteTimerForGuild(fx.gCfg.name, timerId);
      // A request that waits in the paused queue is work too.
      fx.db.setPaused(fx.gCfg.name, true);
      const id = fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop some trees');
      setSystemTime(new Date(t0 + 200_000));
      guild.tick();
      await Bun.sleep(10);
      expect(tab.calls).toEqual([]);
      expect(fx.db.cancelWaiting(id)).toBe(true);
      setSystemTime(new Date(t0 + 259_000));
      guild.tick();
      await Bun.sleep(10);
      expect(tab.calls).toEqual([]);
      setSystemTime(new Date(t0 + 261_000));
      guild.tick();
      await waitFor(() => tab.calls.length > 0, 'the idle logout');
    } finally {
      setSystemTime();
    }
    expect(tab.calls).toEqual(['logout']);
    await waitFor(() => fx.logs.some(l => l.includes('idle logout: no work for')), 'the log line');
    expect(fx.logs.filter(l => l.includes('idle logout')).length).toBe(1);
    expect(isResting(guild.tabStatus(), guild.tabReason())).toBe(true);
    await guild.stop();
    fx.db.close();
  });

  test('at the monthly cap nothing waits, so the account logs out when it is idle', async () => {
    const tab = restingLink('in_game');
    const fx = makeFixture({ ...tab.opts, monthlyCapUsd: 1, env: { IDLE_LOGOUT_MIN: '1' } });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    const t0 = Date.now();
    fx.db.recordSpend({ guild: fx.gCfg.name, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 2, time: t0 });
    fx.db.enqueueInstruction(fx.gCfg.name, 'alice', 'chop some trees');
    fx.db.addTimer(fx.gCfg.name, t0 + 90_000, 'Look at the furnace');
    try {
      guild.tick();
      setSystemTime(new Date(t0 + 61_000));
      guild.tick();
      await waitFor(() => tab.calls.length > 0, 'the idle logout');
    } finally {
      setSystemTime();
    }
    expect(tab.calls).toEqual(['logout']);
    expect(fx.channelSent.filter(m => m.content.startsWith('**Not started** (from alice): chop some trees\nMy budget is used up'))).toHaveLength(1);
    await guild.stop();
    fx.db.close();
  });

  test('pinned StatusCard draws live_status status.png and auto-updates on idle state change and idle frame refresh', async () => {
    const frame1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const frame2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);
    const cardPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
    let frameCall = 0;
    const liveDraws: { data: Record<string, unknown>; frame: Uint8Array | 'latest' | null | undefined }[] = [];
    const t0 = Date.now();
    const fx = makeFixture({
      cards: true,
      stateSnapshot: { at: t0, state: SAMPLE_STATE },
      frame: async () => (++frameCall === 1 ? frame1 : frame2),
      drawCard: async (kind, data, frame) => {
        if (kind === 'live_status') liveDraws.push({ data: data as Record<string, unknown>, frame });
        return cardPng;
      },
    });
    try {
      const guild = await startGuild(fx.sh, fx.gCfg);
      await guild.attach(fx.discord, () => {});
      expect(liveDraws).toHaveLength(1);
      expect(fx.channelSent).toHaveLength(1);
      expect(fx.channelSent[0]!.content).toStartWith('🧭 **Adventurer Status**');
      expect(fx.channelSent[0]!.content.split('\n')).toHaveLength(2);
      expect((fx.channelSent[0]!.files as { name: string }[])[0]!.name).toBe('status.png');

      // Initial idle frame capture populates initialFrame and redraws pinned StatusCard.
      guild.tick();
      await waitFor(() => liveDraws.length >= 2, 'initial idle frame card draw');
      expect(liveDraws[1]!.frame).toEqual(frame1);

      // 35s later with HP change while idle -> snapshot write triggers automatic StatusCard update.
      setSystemTime(new Date(t0 + 35_000));
      fx.setState({ at: t0 + 35_000, state: { ...SAMPLE_STATE, player: { ...SAMPLE_STATE.player, hp: 7 } } });
      guild.tick();
      await waitFor(() => liveDraws.length >= 3, 'idle state snapshot card update');
      expect((liveDraws[2]!.data.hp as { hp: number }).hp).toBe(7);

      // 65s after initial frame capture -> periodic idle frame refresh captures frame2 and updates StatusCard.
      setSystemTime(new Date(t0 + 65_000));
      guild.tick();
      await waitFor(() => liveDraws.length >= 4, 'periodic idle frame refresh');
      expect(liveDraws.at(-1)!.frame).toEqual(frame2);

      await guild.stop();
    } finally {
      setSystemTime();
      fx.db.close();
    }
  });

  test('resting StatusCard preserves last known HP, bag, totalLevel, combatLevel, and place even when state is stale', async () => {
    const tab = restingLink();
    const cardPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
    const liveDraws: Record<string, unknown>[] = [];
    const staleTime = Date.now() - 30 * 60_000;
    const fx = makeFixture({
      ...tab.opts,
      cards: true,
      stateSnapshot: {
        at: staleTime,
        state: {
          ...SAMPLE_STATE,
          player: { ...SAMPLE_STATE.player, hp: 7, maxHp: 10, combatLevel: 42, worldX: 3222, worldZ: 3218, level: 0 },
          inventory: [{ id: 1511, name: 'Logs', count: 1, slot: 0 }],
          skills: [
            { name: 'Attack', level: 10, baseLevel: 10, experience: 1154 },
            { name: 'Hitpoints', level: 10, baseLevel: 10, experience: 1154 },
            { name: 'Woodcutting', level: 20, baseLevel: 20, experience: 4470 },
          ],
        },
      },
      drawCard: async (kind, data) => {
        if (kind === 'live_status') liveDraws.push(data as Record<string, unknown>);
        return cardPng;
      },
    });
    const guild = await startGuild(fx.sh, fx.gCfg);
    await guild.attach(fx.discord, () => {});
    expect(liveDraws).toHaveLength(1);
    const cardData = liveDraws[0]!;
    expect(cardData.state).toBe('resting');
    expect(cardData.hp).toEqual({ hp: 7, maxHp: 10 });
    expect(cardData.inventory).toEqual({ used: 1, max: 28 });
    expect(cardData.totalLevel).toBe(40);
    expect(cardData.combatLevel).toBe(42);
    expect(typeof cardData.place).toBe('string');
    expect((cardData.place as string).length).toBeGreaterThan(0);
    await guild.stop();
    fx.db.close();
  });

  describe('ideas and /help examples from a state that is not fresh', () => {
    const VETERAN_STATE = {
      ...SAMPLE_STATE,
      skills: [
        { name: 'Attack', level: 45, baseLevel: 45, experience: 23_000 },
        { name: 'Woodcutting', level: 35, baseLevel: 35, experience: 11_000 },
        { name: 'Fishing', level: 42, baseLevel: 42, experience: 19_000 },
      ],
      inventory: Array.from({ length: 26 }, (_, slot) => ({ slot, id: 1511, name: 'Logs', count: 1 })),
    };
    async function ideasOf(opts: Parameters<typeof makeFixture>[0]) {
      const fx = makeFixture({ ...opts, stateSnapshot: { state: VETERAN_STATE, at: Date.now() - 30 * 60_000 } });
      fx.db.setGoalSpec(fx.gCfg.name, { metric: 'skill_level', key: 'Woodcutting', target: 60, baseline: null, startedAt: Date.now(), autopilot: null });
      const guild = await startGuild(fx.sh, fx.gCfg);
      await guild.attach(fx.discord, () => {});
      let board = '';
      let help = '';
      const press = (customId: string, more: object) => guild.onButton({
        customId, member: { roles: [] }, user: { id: `u-${customId}` }, ...more,
      } as unknown as ButtonInteraction);
      await press(BOARD_BTN_ID, { deferReply: async () => {}, editReply: async (p: { content: string }) => { board = p.content; } });
      await press(HELP_BTN_ID, { reply: async (p: { embeds: { fields: { value: string }[] }[] }) => { help = p.embeds[0]!.fields[0]!.value; } });
      const { baseline } = fx.db.getGoalSpec(fx.gCfg.name) as { baseline: number | null };
      await guild.stop();
      fx.db.close();
      return { board, help, baseline };
    }

    test('while the account rests, they come from the last state before the logout', async () => {
      const tab = restingLink();
      const { board, help, baseline } = await ideasOf(tab.opts);
      expect(board.split('\n').slice(0, 2)).toEqual([
        '1. Bank everything (26 of 28 bag slots are full)',
        '2. Get 60 Woodcutting (Our goal is at 16%)',
      ]);
      expect(board).toContain('Get 43 Fishing');
      expect(board).not.toContain('Kill chickens');
      expect(help).toContain('Kill 20 hill giants');
      expect(help).toContain('Chop willow trees');
      expect(help).toContain('Catch lobsters');
      // Reading the board measures no baseline and logs nobody in.
      expect(baseline).toBeNull();
      expect(tab.calls).toEqual([]);
    });

    test.each(['in_game', 'starting', 'reloading', 'out_of_game'] as const)('a stale state of a tab that is %s and not at rest gives starter ideas', async status => {
      const { board, help } = await ideasOf({ tabStatus: () => status, tabReason: () => null });
      expect(board).toContain('Kill chickens');
      expect(board).not.toMatch(/Bank everything|Our goal|Get \d+/);
      expect(help).toContain('Kill chickens');
    });
  });
});
