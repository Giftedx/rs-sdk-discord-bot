import { afterEach, describe, expect, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import { ChannelType, type ButtonInteraction, type Client, type TextChannel } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATUS_ID } from '../discord/status-card';
import type { GameLink, GuildLink } from '../gamelink/link';
import { openDb } from '../orchestrator/db';
import { createWakeScheduler } from '../orchestrator/wakes';
import { sanitizeDiscordText } from '../shared/sanitize';
import { loadBotConfig } from './config';
import { startGuild, type Shared } from './guild';
import { createKeyedLock } from './helpers';

const dirs: string[] = [];
const makeTmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'rs-guild-test-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeFixture(opts: {
  secrets?: string[];
  account?: string;
  stateSnapshot?: { state: unknown; at: number } | null;
  onWorkSend?: (payload: { content: string }) => Promise<{ id: string; edit: (p: { content: string }) => Promise<unknown> }>;
  anthropicCreate?: () => Promise<unknown>;
}) {
  const root = makeTmp();
  const dataDir = join(root, 'data');
  const account = opts.account ?? 'hero42acct';
  const secrets = opts.secrets ?? ['sk-secret-boundary-token'];
  const accounts = [account];
  const cfg = loadBotConfig({
    RS_ACCOUNT: account,
    RS_PASSWORD: 'pwsecretlong123',
    RS_SERVER_HOST: 'game.example.org',
    DISCORD_TOKEN: 'tok-secret-value',
    DISCORD_CHANNEL_ID: '123456789012345678',
    BOT_ALLOW_UNSANDBOXED: '1',
    DISCORD_ALLOW_EVERYONE: '1',
    DATA_DIR: dataDir,
    CARDS: '0',
  }, root);
  const gCfg = cfg.guilds[0]!;
  const db = openDb(':memory:');
  const clean = (t: string) => sanitizeDiscordText(t, secrets, accounts, 'my character', undefined, true);

  const guildLink: GuildLink = {
    name: gCfg.name,
    account,
    proxyPort: 0,
    bootToken: 'boot-token-1234',
    tabStatus: () => 'in_game',
    tabReason: () => null,
    proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
    latestFrame: () => null,
    frame: async () => null,
    portrait: async () => null,
    framesActive: () => false,
    startFrames: () => {},
    stopFrames: () => {},
    setJobActive: async () => {},
    actionsInFlight: () => 0,
    waitIdle: async () => true,
    drawCard: async () => null,
    logout: async () => true,
    close: async () => {},
    state: () => opts.stateSnapshot ?? null,
  };
  const link: GameLink = {
    guilds: new Map([[gCfg.name, guildLink]]),
    close: async () => {},
  };

  const anthropic = {
    messages: {
      create: opts.anthropicCreate ?? (async () => ({
        content: [{ type: 'text', text: '{"toBot":true,"kind":"stop"}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: 'end_turn',
        model: cfg.smallModel,
      })),
    },
    beta: {
      messages: {
        create: async () => ({
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
          model: cfg.model,
        }),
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
    secrets,
    accounts,
    clean,
    log: () => {},
    wakes: createWakeScheduler({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: null }),
    withLock: createKeyedLock(),
  };

  const sentCardIds: string[] = [];
  const channel = {
    id: gCfg.channelId,
    type: ChannelType.GuildText,
    client: { user: { id: 'bot-1' } },
    messages: {
      fetchPins: async () => ({ items: [], hasMore: false }),
      edit: async () => {},
    },
    threads: {
      fetchActive: async () => ({ threads: new Map() }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
      create: async () => ({ send: async () => ({ id: 't-1' }), messages: { edit: async () => {} } }),
    },
    send: async (payload: { content?: string }) => {
      if (payload.content?.startsWith('**Working on**') && opts.onWorkSend) {
        return opts.onWorkSend({ content: payload.content });
      }
      const id = `msg-${sentCardIds.length + 1}`;
      sentCardIds.push(id);
      return { id, edit: async () => {} };
    },
  } as unknown as TextChannel;

  const discord = {
    channels: {
      fetch: async () => channel,
    },
  } as unknown as Client;

  return { sh, gCfg, db, discord };
}

describe('guild statusText and runOne', () => {
  test('statusText cleans secrets and account names before slicing at cap boundaries', async () => {
    const secret = 'sk-secret-boundary-token';
    const account = 'hero42acct';
    const gameMessages = Array.from({ length: 12 }, (_, i) => ({
      text: `msg${i}: ${'x'.repeat(70)}`,
      tick: i + 1,
    }));
    // Put a secret + account name across the 900-char gameState boundary.
    gameMessages.push({
      text: `boundary-${secret}-${account}-tail`,
      tick: 99,
    });
    const stateSnapshot = {
      at: Date.now(),
      state: {
        tick: 100,
        inGame: true,
        player: { name: account, combatLevel: 50, worldX: 3200, worldZ: 3200, level: 0, hp: 10, maxHp: 10, isDead: false, combat: { inCombat: false, targetIndex: -1 } },
        skills: [{ name: 'Attack', level: 1, baseLevel: 1, experience: 0 }],
        inventory: [],
        equipment: [],
        nearbyNpcs: [],
        nearbyPlayers: [{ name: account, combatLevel: 50, distance: 1 }],
        nearbyLocs: [],
        groundItems: [],
        gameMessages,
        dialog: { isOpen: false, options: [] },
        shop: { isOpen: false, title: '', shopItems: [] },
        bank: { isOpen: false, items: [] },
        ge: null,
        trade: { isOpen: false, screen: null, partner: null, myOffer: [], theirOffer: [], myAccepted: false, partnerAccepted: false },
      },
    };

    const { sh, gCfg, db, discord } = makeFixture({ secrets: [secret], account, stateSnapshot });
    const guild = await startGuild(sh, gCfg);
    await guild.attach(discord, () => {});

    // Queue items and timers whose secrets straddle 350 and 250 char slice limits.
    db.enqueueInstruction(gCfg.name, 'alice', `${'q'.repeat(340)}${secret}`);
    db.enqueueInstruction(gCfg.name, 'bob', `second ${account}`);
    db.addTimer(gCfg.name, Date.now() + 60_000, `${'t'.repeat(230)}${secret}`);

    const replies: { content: string }[] = [];
    const interaction = {
      customId: STATUS_ID,
      member: { roles: [] },
      reply: async (payload: { content: string }) => { replies.push(payload); },
    } as unknown as ButtonInteraction;

    await guild.onButton(interaction);
    expect(replies).toHaveLength(1);
    const out = replies[0]!.content;
    expect(out).not.toContain('sk-secret');
    expect(out).not.toContain('hero42');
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

    // User sends "stop" while ch.send("**Working on**...") is still awaiting Discord.
    const userMessage = {
      author: { id: 'u1', username: 'alice' },
      member: { displayName: 'alice', roles: [] },
      reply: async () => {},
    } as unknown as Parameters<typeof guild.onMessage>[0];
    await guild.onMessage(userMessage, 'stop', true, async () => [], 'bot');

    releaseSend();
    // Let runOne's continuation finish editing the message and releasing the queue.
    await new Promise(r => setTimeout(r, 20));

    expect(edits).toHaveLength(1);
    expect(edits[0]!.content).toBe('**Stopped** (from alice): chop oak trees\nStopped before start.');

    const row = db.listQueue(gCfg.name).find(r => r.id === rowId);
    expect(row).toBeUndefined(); // finished rows are no longer waiting/running
    const finished = db.getInstruction(rowId);
    expect(finished?.status).toBe('stopped');
    expect(finished?.summary).toBe('Stopped before start.');

    await guild.stop();
    db.close();
  });

  test('runOne requeues without editing Working on message on shutdown abort during ch.send', async () => {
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
    const row = db.listQueue(gCfg.name).find(r => r.id === rowId);
    expect(row?.status).toBe('waiting');

    db.close();
  });
});
