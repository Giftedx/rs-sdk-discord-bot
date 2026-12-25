// Random lives of one channel. Players ask, vote, stop and press buttons. Meanwhile Discord refuses calls, the game
// goes out, the budget ends, and the bot restarts or crashes. At the end everything works again, and what the bot
// promised the players must hold: see brokenPromises(). A life that breaks a promise prints its story.
// Many lives: LIVES=500 bun test src/bot/lives.test.ts. One of them again: LIFE=17 bun test src/bot/lives.test.ts.
import { afterAll, beforeAll, mock, setSystemTime, spyOn, test } from 'bun:test';
import type Anthropic from '@anthropic-ai/sdk';
import { ChannelType, type Client, type TextChannel } from 'discord.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../agent/store';
import type { createJobRunner } from '../box/job-runner';
import { LOGGED_OUT_REASON, type GuildLink } from '../gamelink/link';
import { openDb, type InstructionRow } from '../orchestrator/db';
import { createWakeCoordinator } from '../orchestrator/wakes';
import { createKeyedLock } from '../shared/concurrency';
import { parseContinuation } from '../shared/continuation';
import { loadBotConfig } from './config';
import { startGuild, type Shared } from './guild';
import { ANSWER_BTN_PREFIX, CONTINUE_BTN_PREFIX, STOP_BTN_PREFIX } from './next-moves';
import { CONFIRM_INST_PREFIX, REFUSAL_REPLY_USER_MS, SKILLS_BTN_ID } from './router';
import { CALL_AFTER_MS, rowDisplayText } from './work-message';

const STEPS = 30;
const OPERATOR_ROLE = '333333333333333333';
interface Person { id: string; name: string; roles: string[] }
const PLAYERS: Person[] = ['Alice', 'Bob', 'Cara'].map((name, i) => ({ id: `10000000000000000${i + 1}`, name, roles: [] }));
const OLGA: Person = { id: '100000000000000009', name: 'Olga', roles: [OPERATOR_ROLE] };
const EVERYONE = [...PLAYERS, OLGA];
const BOT = '900000000000000001';
const nameOf = (id: string) => EVERYONE.find(p => p.id === id)?.name ?? 'BOT';

/** The same numbers for the same seed. */
function randomFrom(seed: number): () => number {
  let a = Math.imul(seed, 7_919);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// Only the clock that the bot reads moves on. No life waits.
const START = Date.now();
let clock = 0;
const passTime = (ms: number) => { clock += ms; setSystemTime(new Date(START + clock)); };
/** Lets everything end that waits for no timer. */
const settle = async (rounds = 2) => { for (let i = 0; i < rounds * 8; i++) await new Promise(resolve => setImmediate(resolve)); };

interface Button { custom_id?: string; label?: string }
interface Payload { content?: string; components?: unknown; reply?: { messageReference?: string }; allowedMentions?: { users?: string[]; repliedUser?: boolean } }
interface Msg {
  id: string; by: string; content: string; buttons: Button[]; at: number;
  replyTo?: string;
  /** The people that Discord notifies. */
  calls: string[];
  /** The one person who sees it. */
  only?: string;
  marks: string[]; deleted: boolean;
}
type Call = 'send' | 'edit' | 'delete' | 'fetch';

const buttonsOf = (rows: unknown): Button[] => ((rows ?? []) as { toJSON(): { components: Button[] } }[]).flatMap(r => r.toJSON().components);
/** The pinned status card. It is no part of a story. */
const isCard = (buttons: Button[]) => buttons.some(b => b.custom_id === SKILLS_BTN_ID);
const unknownMessage = () => Object.assign(new Error('Unknown Message'), { code: 10008 });

/** A channel that can refuse calls, with the game behind it. The processes of the bot use it one after the other. */
class Channel {
  readonly msgs = new Map<string, Msg>();
  readonly story: string[] = [];
  readonly dir = mkdtempSync(join(tmpdir(), 'rs-lives-'));
  /** Discord refuses all calls, a share of them, or the next ones of a kind. */
  down = false;
  flaky = 0;
  readonly refuse: Record<Call, number> = { send: 0, edit: 0, delete: 0, fetch: 0 };
  tab: { status: ReturnType<GuildLink['tabStatus']>; reason: string | null } = { status: 'in_game', reason: null };
  sharks = 10;
  private count = 0;
  private readonly began = Date.now();
  constructor(private readonly luck: () => number) {}

  tell(line: string) { this.story.push(`[+${Math.round((Date.now() - this.began) / 1_000)} s] ${line}`); }
  short(id: string | undefined) { return id ? `m${Number(id.slice(1))}` : 'no message'; }
  /** What everybody sees now. */
  shown() { return [...this.msgs.values()].filter(m => !m.deleted && !m.only && !isCard(m.buttons)); }
  answersTo(m: Msg) { return [...this.msgs.values()].filter(x => x.replyTo === m.id && x.by === BOT); }

  call(kind: Call, what: string) {
    if (!this.down && !(this.flaky > 0 && this.luck() < this.flaky) && this.refuse[kind] === 0) return;
    this.refuse[kind] = Math.max(0, this.refuse[kind] - 1);
    this.tell(`(Discord refuses to ${kind} ${what.split('\n')[0]!.slice(0, 60)})`);
    throw new Error('500 Internal Server Error');
  }
  private line(m: Msg) {
    return `${m.content.replaceAll('\n', ' | ')}${m.buttons.length ? ` [${m.buttons.map(b => b.label).join('] [')}]` : ''}`;
  }
  post(p: Payload, by = BOT, only?: string): Msg {
    const content = p.content ?? '';
    if (content.length > 2_000) throw new Error('Invalid Form Body: the message is too long');
    const target = this.msgs.get(p.reply?.messageReference ?? '');
    const replyTo = target && !target.deleted ? target : undefined;
    const calls = new Set((p.allowedMentions?.users ?? []).filter(id => content.includes(`<@${id}>`)));
    if (replyTo && p.allowedMentions?.repliedUser && replyTo.by !== BOT) calls.add(replyTo.by);
    const m: Msg = {
      id: `8${String(++this.count).padStart(17, '0')}`, by, content, buttons: buttonsOf(p.components), at: Date.now(),
      ...(replyTo ? { replyTo: replyTo.id } : {}), calls: [...calls], ...(only ? { only } : {}), marks: [], deleted: false,
    };
    this.msgs.set(m.id, m);
    if (!isCard(m.buttons)) {
      this.tell(`${nameOf(by)}${only ? ` (only ${nameOf(only)} sees it)` : ''} ${this.short(m.id)}${replyTo ? ` to ${this.short(replyTo.id)}` : ''}: ${this.line(m)}${calls.size ? ` *calls ${m.calls.map(nameOf).join(', ')}*` : ''}`);
    }
    return m;
  }
  change(id: string, p: Payload) {
    const m = this.msgs.get(id);
    if (!m || m.deleted) throw unknownMessage();
    const before = this.line(m);
    m.content = p.content ?? m.content;
    if (p.components !== undefined) m.buttons = buttonsOf(p.components);
    if (!isCard(m.buttons) && this.line(m) !== before) this.tell(`BOT edits ${this.short(id)}: ${this.line(m)}`);
  }
  mark(m: Msg, emoji: string) { m.marks.push(emoji); this.tell(`BOT reacts ${emoji} to ${this.short(m.id)}`); }
}

const GAME = {
  tick: 100, inGame: true,
  player: { name: 'hero42acct', combatLevel: 50, worldX: 3200, worldZ: 3200, level: 0, hp: 10, maxHp: 10, isDead: false, combat: { inCombat: false, targetIndex: -1 } },
  skills: [{ name: 'Attack', level: 5, baseLevel: 5, experience: 388 }],
  equipment: [], nearbyNpcs: [], nearbyPlayers: [], nearbyLocs: [], groundItems: [], gameMessages: [],
  dialog: { isOpen: false, options: [] }, shop: { isOpen: false, title: '', shopItems: [] }, bank: { isOpen: false, items: [] }, ge: null,
  trade: { isOpen: false, screen: null, partner: null, myOffer: [], theirOffer: [], myAccepted: false, partnerAccepted: false },
};

/** How the scripted AI ends a run. "autopilot" sets a goal and hands over to a script. */
const ENDS = ['done', 'more', 'more', 'more', 'blocked', 'unsuccessful', 'unverified', 'error', 'text'] as const;
type End = (typeof ENDS)[number] | 'autopilot';
interface Run { over: boolean; end(how: End, summary: string): void }
const SCRIPT = 'shark-combo';
let ports = 0;

/** One process of the bot on the channel. */
async function startBot(ch: Channel, dbPath: string) {
  const bot = {
    dead: false,
    /** What the small model says of the next message, and its answer to a question. */
    kind: 'instruction', answer: {} as { answer?: string; action?: string | null },
    /** The runs that wait for the AI, the scripts that run, and how often each row started. */
    runs: [] as Run[], scripts: [] as { over: boolean; end(ok: boolean): void }[], starts: new Map<number, number>(),
    log: [] as string[],
  };
  const cfg = loadBotConfig({
    RS_ACCOUNT: 'hero42acct', RS_PASSWORD: 'x', RS_SERVER_HOST: 'game.example.org', DISCORD_TOKEN: 'x', DISCORD_CHANNEL_ID: '123456789012345678',
    DISCORD_WELCOME: '0', DISCORD_CARDS: '0', DISCORD_ALLOW_EVERYONE: '1', DISCORD_OPERATOR_ROLE_ID: OPERATOR_ROLE,
    DISCORD_CONFIRM_DESTRUCTIVE: '1', BOT_ALLOW_UNSANDBOXED: '1', DATA_DIR: join(ch.dir, 'data'), AI_MONTHLY_CAP_USD: '100',
  }, ch.dir);
  const g = cfg.guilds[0]!;
  createStore(g.dataDir).saveScript(SCRIPT, 'fish and cook sharks', 'return 1;');
  const db = openDb(dbPath);
  // As the real start does.
  db.recoverAfterRestart();

  const call = async (kind: Call, what = '') => {
    await Promise.resolve();
    if (bot.dead) throw new Error('this process is dead');
    ch.call(kind, what);
  };
  const drop = async (id: string) => {
    await call('delete', ch.short(id));
    const m = ch.msgs.get(id);
    if (!m || m.deleted) throw unknownMessage();
    m.deleted = true;
    ch.tell(`BOT deletes ${ch.short(id)}`);
    guild.onMessageDelete(id);
  };
  const edit = async (id: string, p: Payload) => {
    if (!isCard(ch.msgs.get(id)?.buttons ?? [])) await call('edit', `${ch.short(id)}: ${p.content ?? ''}`);
    ch.change(id, p);
  };
  const handle = (m: Msg) => ({
    id: m.id, content: m.content, author: { id: m.by }, components: [{ components: m.buttons.map(b => ({ customId: b.custom_id })) }],
    edit: async (p: Payload) => { await edit(m.id, p); return {}; }, delete: () => drop(m.id), react: async () => {},
  });
  const send = async (p: Payload) => {
    if (!isCard(buttonsOf(p.components))) await call('send', p.content);
    return handle(ch.post(p));
  };
  const noThreads = { size: 0, values: () => [].values(), find: () => undefined, last: () => undefined };
  const channel = {
    id: g.channelId, guildId: 'guild-1', type: ChannelType.GuildText, client: { user: { id: BOT } }, send,
    guild: { members: { fetch: async ({ user }: { user: string }) => { const p = EVERYONE.find(x => x.id === user); return p ? memberOf(p) : null; } } },
    messages: {
      fetchPins: async () => ({ items: [], hasMore: false }), pin: async () => {}, edit, delete: drop,
      fetch: async (q: string | { message?: string }) => {
        const id = typeof q === 'string' ? q : q.message;
        if (!id) return new Map();
        await call('fetch', ch.short(id));
        const m = ch.msgs.get(id);
        if (!m || m.deleted) throw unknownMessage();
        return handle(m);
      },
    },
    threads: {
      fetchActive: async () => ({ threads: noThreads }), fetchArchived: async () => ({ threads: noThreads, hasMore: false }),
      create: async (o: { name: string }) => ({ id: `t-${o.name}`, send: async () => ({ id: 't-msg' }), messages: { edit: async () => {} } }),
    },
  } as unknown as TextChannel;

  const usage = { input_tokens: 1, output_tokens: 1 };
  const says = (name: string, input: unknown) => ({ content: [{ type: 'tool_use', id: `t-${Math.random()}`, name, input }], usage, stop_reason: 'tool_use', model: cfg.model });
  const text = (words: string) => ({ content: [{ type: 'text', text: words }], usage, stop_reason: 'end_turn', model: cfg.model });
  const anthropic = {
    messages: {
      create: async (p: { system?: unknown }) => text(JSON.stringify(String(p.system).includes('<bot_guide>') ? bot.answer : { to_bot: true, kind: bot.kind, card: null })),
    },
    beta: { messages: { create: async (p: { messages: unknown[] }, o?: { signal?: AbortSignal }) => {
      if (p.messages.length === 1) {
        const row = guild.currentInstruction();
        if (row !== null) bot.starts.set(row, (bot.starts.get(row) ?? 0) + 1);
        return says('run_code', { code: 'await doStep()' });
      }
      if (JSON.stringify(p.messages.at(-2)).includes('set_goal')) return says('finish', { status: 'done', summary: 'The autopilot goes on from here.' });
      return new Promise((resolve, reject) => {
        const run: Run = {
          over: false,
          end(how, summary) {
            run.over = true;
            if (how === 'error') reject(new Error('the model call broke'));
            else if (how === 'text') resolve(text(summary));
            else if (how === 'autopilot') resolve(says('set_goal', { text: 'sharks', metric: 'item_count', key: 'Shark', target: 100_000, autopilot: { script: SCRIPT } }));
            else resolve(says('finish', { status: how, summary }));
          },
        };
        bot.runs.push(run);
        o?.signal?.addEventListener('abort', () => { run.over = true; reject(new Error('aborted')); }, { once: true });
      });
    } } },
  } as unknown as Anthropic;

  /** A job of the AI ends at once. The script of the autopilot runs until the life ends it. */
  const createRunner = (() => {
    const result = { exitCode: 0, output: 'Step observed.', timedOut: false, aborted: false, durationMs: 60_000 };
    let running = false;
    return {
      run: async (_code: string, _ms: number, signal: AbortSignal, options?: { scriptName?: string }) => {
        if (options?.scriptName !== SCRIPT) return result;
        running = true;
        return new Promise(resolve => {
          const finish = (r: object) => { if (script.over) return; script.over = true; running = false; resolve({ ...result, ...r }); };
          const script = { over: false, end: (ok: boolean) => finish(ok ? {} : { exitCode: 1, output: 'Error: boom' }) };
          bot.scripts.push(script);
          signal.addEventListener('abort', () => finish({ exitCode: -1, aborted: true, output: 'stopped' }), { once: true });
        });
      },
      isRunning: () => running, currentJobId: () => null, killAll: async () => {}, stop: async () => {}, isLockedOut: () => false, lockoutReason: () => null,
    };
  }) as unknown as typeof createJobRunner;

  let seenAt = Date.now();
  const link = {
    name: g.name, account: 'hero42acct', proxyPort: ++ports, bootToken: 'boot-token-1234',
    tabStatus: () => ch.tab.status, tabReason: () => ch.tab.reason,
    proxyStatus: () => ({ connected: true, gateway: 'direct', lastError: null, reconnects: 0 }),
    state: () => {
      if (ch.tab.status === 'in_game') seenAt = Date.now();
      return { at: seenAt, state: { ...GAME, inventory: [{ slot: 0, id: 385, name: 'Shark', count: ch.sharks }] } };
    },
    latestFrame: () => null, frame: async () => null, portrait: async () => null, framesActive: () => false, startFrames: () => {}, stopFrames: () => {},
    setJobActive: async () => {}, actionsInFlight: () => 0, waitIdle: async () => true, drawCard: async () => null, close: async () => {},
    login: async () => { ch.tell('(the bot asks for a login)'); ch.tab = { status: 'starting', reason: null }; return true; },
    logout: async () => { ch.tell('(the account rests)'); ch.tab = { status: 'out_of_game', reason: LOGGED_OUT_REASON }; return true; },
  };
  const guild = await startGuild({
    cfg, root: ch.dir, link: { guilds: new Map([[g.name, link]]), close: async () => {} } as unknown as Shared['link'], anthropic, db, cgroup: null,
    knowledge: [], apiReference: '', secrets: [], accounts: ['hero42acct'], log: line => { bot.log.push(line); }, withLock: createKeyedLock(),
    wakes: createWakeCoordinator({ watchdogMs: cfg.watchdogMs, notesReviewHourUtc: null }), stopWaitMs: 50, createRunner,
  }, g);
  await guild.attach({ channels: { fetch: async () => channel }, user: { id: BOT } } as unknown as Client, why => { throw new Error(why); });
  return Object.assign(bot, { ch, guild, db, name: g.name });
}
type Bot = Awaited<ReturnType<typeof startBot>>;

const memberOf = (who: Person) => ({ displayName: who.name, roles: who.roles });

/** A person types something. `kind` is what the small model makes of it. */
async function type(bot: Bot, who: Person, words: string, o: { kind?: string; to?: Msg } = {}): Promise<Msg> {
  const { ch } = bot;
  const before = ch.shown().slice(-12).map(m => ({ id: m.id, author: nameOf(m.by), isBot: m.by === BOT, text: m.content }));
  const m = ch.post({ content: words, ...(o.to ? { reply: { messageReference: o.to.id } } : {}) }, who.id);
  bot.kind = o.kind ?? 'instruction';
  await bot.guild.onMessage({
    id: m.id, createdTimestamp: Date.now(), channel: {}, author: { id: who.id, username: who.name }, member: memberOf(who),
    ...(o.to ? { reference: { messageId: o.to.id } } : {}),
    react: async (emoji: string) => ch.mark(m, emoji),
    reply: async (p: Payload) => { ch.call('send', p.content ?? ''); return ch.post({ ...p, reply: { messageReference: m.id } }); },
  } as never, words, true, async () => before, 'rs-bot');
  return m;
}

/** What Discord shows to the person who pressed a button or used a command. */
function interaction(bot: Bot, who: Person, on?: Msg) {
  const said: string[] = [];
  const got = { said, answered: false, form: null as string | null };
  const tell = (p: Payload) => { got.answered = true; said.push(p.content ?? ''); return bot.ch.post({ content: p.content || '(a picture)', components: p.components }, BOT, who.id); };
  return { got, i: {
    user: { id: who.id, username: who.name }, member: memberOf(who), channelId: 'c', isButton: () => true, isFromMessage: () => false,
    message: on && { id: on.id, content: on.content, flags: { has: () => Boolean(on.only) } }, webhook: { editMessage: async () => ({}) },
    reply: async (p: Payload) => tell(p), editReply: async (p: Payload) => tell(p), deferReply: async () => { got.answered = true; },
    update: async (p: Payload) => { got.answered = true; if (on) bot.ch.change(on.id, p); },
    showModal: async (form: { toJSON(): { custom_id: string } }) => { got.answered = true; got.form = form.toJSON().custom_id; },
  } };
}
async function press(bot: Bot, who: Person, on: Msg, button: Button) {
  const { got, i } = interaction(bot, who, on);
  bot.ch.tell(`${who.name} presses [${button.label}] on ${bot.ch.short(on.id)}`);
  await bot.guild.onButton({ ...i, customId: button.custom_id } as never);
  return got;
}
async function fillIn(bot: Bot, who: Person, form: string, words: string) {
  const { got, i } = interaction(bot, who);
  bot.ch.tell(`${who.name} sends the form: ${words}`);
  await bot.guild.onModal({ ...i, customId: form, isButton: () => false, fields: { getTextInputValue: () => words } } as never);
  return got;
}
async function command(bot: Bot, who: Person, name: string, options: Record<string, unknown> = {}) {
  const { got, i } = interaction(bot, who);
  bot.ch.tell(`${who.name} uses /${name} ${JSON.stringify(options)}`);
  const get = (key: string) => options[key] ?? null;
  await bot.guild.onCommand({ ...i, commandName: name, options: { getString: get, getInteger: get, getBoolean: get } } as never);
  return got;
}

/** The process ends at once. What it still does reaches neither Discord nor the database of the next one. */
let copies = 0;
function crash(bot: Bot): string {
  bot.ch.tell('(the bot crashes)');
  const next = join(bot.ch.dir, `after-crash-${++copies}.sqlite`);
  bot.db.raw.exec(`VACUUM INTO '${next}'`);
  bot.dead = true;
  void bot.guild.stop().catch(() => {});
  return next;
}

const RESULT = /^\*\*(Done|Stopped|Failed|Continuing|Needs your input|Unfinished|Unsuccessful|Unverified|Reply|Not started)\*\* \(/;
const heading = (m: Msg) => m.content.split('\n', 1)[0]!;
/** The request that a row works for. */
const rootOf = (r: InstructionRow) => (r.wake === 'continue' ? parseContinuation(r.text)?.rootId ?? null : r.wake === 'instruction' ? r.id : null);

/** What people and restarts did to the rows, by the id of the row. */
interface Past {
  /** Who ended a request. */
  stoppedBy: Map<number, Set<string>>;
  /** How often a restart cut a row, and how often the row started. */
  cuts: Map<number, number>;
  starts: Map<number, number>;
  /** How often a call to the AI broke. */
  errors: number;
  log: string[];
  /** What people typed to the bot. Null when Discord refused calls: then the bot can miss an answer. */
  typed: Msg[] | null;
}

/** What must hold for the players at the end of a life. Returns what does not. */
function brokenPromises(bot: Bot, past: Past): string[] {
  const { ch, db, name } = bot;
  const broken: string[] = [];
  const rows = (db.raw.query('SELECT id FROM instructions ORDER BY id').all() as { id: number }[]).map(r => db.getInstruction(r.id)!);
  const own = ch.shown().filter(m => m.by === BOT);
  const results = own.filter(m => RESULT.test(m.content));
  const short = (m: Msg) => `${ch.short(m.id)} "${heading(m)}"`;

  // The queue runs empty.
  for (const r of db.listQueue(name)) broken.push(`"${rowDisplayText(r)}" is stuck (${r.status})`);

  // No message promises work that is over, or work that never came.
  for (const m of own) {
    if (/^\*\*(Working on|Restarting)\*\*|I go on with step/.test(m.content) || m.buttons.some(b => b.custom_id?.startsWith(STOP_BTN_PREFIX))) {
      broken.push(`${short(m)} promises work that is over`);
    }
    if (/I go on with this request below|goes on when an operator resumes me/.test(m.content)) {
      const work = heading(m).replace(/^\*\*[^*]+\*\* /, '');
      if (!own.some(x => x.id > m.id && (heading(x).endsWith(work) || (work.startsWith('(Autopilot)') && x.content.startsWith('**Autopilot**'))))) {
        broken.push(`${short(m)} goes on below, and nothing is below`);
      }
    }
  }

  // Everybody sees one result of each request that ran, and of each step of it. There is no second one.
  const taken = new Set<string>();
  for (const r of rows) {
    if (rootOf(r) === null || db.requestOutcome(r.id) === null) continue;
    const m = results.find(x => x.id === db.receiptOf(r.id));
    if (!m) broken.push(`nobody sees the result of "${rowDisplayText(r)}" (${db.requestOutcome(r.id)})`);
    else if (taken.has(m.id)) broken.push(`${short(m)} is the result of two rows`);
    else taken.add(m.id);
  }
  for (const title of new Set(rows.map(rowDisplayText))) {
    const ran = rows.filter(r => rowDisplayText(r) === title).length;
    const seen = results.filter(m => heading(m).endsWith(`: ${title}`));
    if (seen.length > ran) broken.push(`"${title}" ran ${ran} times and has ${seen.length} results: ${seen.map(short).join(', ')}`);
  }

  // Only a request that its own player took back ends without a result.
  for (const r of rows) {
    if (r.wake !== 'instruction' || r.status !== 'stopped' || db.requestOutcome(r.id) !== null) continue;
    if (!past.log.some(l => l.includes(`instruction ${r.id} cancelled by its player`))) broken.push(`"${rowDisplayText(r)}" ended without a result (${r.summary})`);
  }

  // A request fails only when a call to the AI broke, and not by a restart.
  const failed = results.filter(m => m.content.startsWith('**Failed**'));
  if (failed.length > past.errors) broken.push(`${failed.map(short).join(' and ')}, with ${past.errors} errors of the AI`);

  // Nothing runs twice, except after a restart that cut it.
  for (const [id, n] of past.starts) {
    const cuts = past.cuts.get(id) ?? 0;
    if (n > 1 + cuts) broken.push(`"${rowDisplayText(db.getInstruction(id)!)}" started ${n} times, and a restart cut it ${cuts} times`);
  }

  // The bot calls a player at most once for a request, and at least once when it took long.
  for (const m of ch.msgs.values()) {
    if (m.calls.length && /^\*\*(Continuing\*\*|[^*]+\*\* \((Scheduled check|Auto-check|Autopilot))/.test(m.content)) broken.push(`${short(m)} calls a player for nothing`);
  }
  for (const r of rows.filter(x => x.wake === 'instruction')) {
    const title = rowDisplayText(r), same = rows.filter(x => x.wake === 'instruction' && x.userId === r.userId && rowDisplayText(x) === title);
    const calls = [...ch.msgs.values()].filter(m => m.calls.includes(r.userId ?? '') && heading(m).replace(/ \(step \d+\)$/, '').endsWith(`: ${title}`));
    if (r === same[0] && calls.length > same.length) broken.push(`${r.user} is called ${calls.length} times for "${title}"`);
    if (same.length > 1 || !past.typed) continue;
    const chain = rows.filter(x => rootOf(x) === r.id);
    const tookLong = Math.max(...chain.map(x => x.endedAt ?? 0)) - r.createdAt >= CALL_AFTER_MS;
    if (tookLong && !calls.length && db.requestOutcome(chain.at(-1)!.id) !== null && !past.stoppedBy.get(r.id)?.has(r.user)) broken.push(`${r.user} is not called for "${title}"`);
  }

  // A result has a button that takes the request further when that works, and only then. One request goes on from one place.
  for (const r of rows) {
    const m = own.find(x => x.id === db.receiptOf(r.id));
    const button = m?.buttons.some(b => b.custom_id?.startsWith(CONTINUE_BTN_PREFIX) || b.custom_id?.startsWith(ANSWER_BTN_PREFIX));
    const open = db.resumeTarget(name, r.id) !== null;
    if (m && button !== open) broken.push(`${short(m)} ${open ? 'has no button to go on' : 'has a button that does nothing'}`);
    const next = db.raw.query('SELECT resumed_by AS row FROM request_results WHERE instruction_id = ?').get(r.id) as { row: number | null } | null;
    if (open && next?.row) broken.push(`"${rowDisplayText(r)}" went on, and can go on from the same place again`);
  }

  // Everybody who talks to the bot gets a mark or an answer at once. An answer can quote an earlier message of theirs,
  // and the bot refuses one person aloud only once in each window.
  for (const m of past.typed ?? []) {
    const answer = [...ch.msgs.values()].some(x => x.by === BOT && x.at - m.at < 1_000 && m.at - x.at <= REFUSAL_REPLY_USER_MS && ch.msgs.get(x.replyTo ?? '')?.by === m.by);
    if (!m.marks.length && !answer) broken.push(`${nameOf(m.by)} got no answer to ${short(m)}`);
  }
  return broken;
}

async function live(life: number): Promise<{ broken: string[]; story: string[] }> {
  const random = randomFrom(life);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const maybe = (chance: number) => random() < chance;
  /** In an odd life Discord takes every call. Then the bot has to keep more promises. */
  const discordFails = life % 2 === 0;
  const past: Past = { stoppedBy: new Map(), cuts: new Map(), starts: new Map(), errors: 0, log: [], typed: discordFails ? null : [] };
  const broken: string[] = [];
  passTime(0);
  const ch = new Channel(randomFrom(-life));
  let bot = await startBot(ch, join(ch.dir, 'bot.sqlite'));
  const bots = [bot];
  let works = 100;
  const newWork = () => `do job ${++works}`;
  const queue = () => bot.db.listQueue(bot.name);

  const endRun = async (how: End) => {
    const run = bot.runs.find(r => !r.over);
    if (!run) return;
    if (how === 'error') past.errors++;
    run.end(how, `Report ${++works}.`);
    await settle(4);
  };
  const endScript = async (ok: boolean) => { if (ok) ch.sharks += 5; bot.scripts.find(s => !s.over)?.end(ok); await settle(4); };
  const say = async (who: Person, words: string, o: Parameters<typeof type>[3] = {}) => { const m = await type(bot, who, words, o); past.typed?.push(m); return m; };
  const answers = (m: Msg) => ch.answersTo(m).map(x => x.content);
  const answered = (got: { answered: boolean; said: string[] }, what: string) => { if (!got.answered) broken.push(`no answer to ${what}`); return got.said; };
  const react = (who: Person, on: Msg, emoji: string) => {
    ch.tell(`${who.name} reacts ${emoji} to ${ch.short(on.id)}`);
    return bot.guild.onReaction({ messageId: on.id, userId: who.id, userIsBot: false, emoji });
  };
  /** A stop or a cancel. When it ends the work of somebody else, the answer says whose. */
  const stopping = async (who: Person, act: () => Promise<string[]>) => {
    const before = queue(), current = bot.guild.currentInstruction(), run = bot.runs.find(r => !r.over);
    const said = (await act()).join('\n');
    const left = new Set(queue().map(r => r.id));
    for (const r of before) {
      const root = rootOf(r);
      if (root === null || (r.status === 'waiting' ? left.has(r.id) : !(r.id === current && run?.over))) continue;
      past.stoppedBy.set(root, (past.stoppedBy.get(root) ?? new Set()).add(who.name));
      if (!discordFails && r.userId !== who.id && !said.includes(r.user)) broken.push(`${who.name} ended "${rowDisplayText(r)}" of ${r.user}, and the answer does not say so: ${said}`);
    }
  };
  const budget = (used: number) => {
    bot.db.raw.exec('DELETE FROM spend');
    bot.db.recordSpend({ guild: bot.name, instructionId: null, model: 'm', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: used });
  };
  let broke = false;
  const endProcess = () => {
    for (const [row, n] of bot.starts) past.starts.set(row, (past.starts.get(row) ?? 0) + n);
    past.log.push(...bot.log);
  };
  const restart = async (gently: boolean) => {
    const row = bot.guild.currentInstruction(), cut = !gently || bot.runs.some(r => !r.over);
    let path = bot.db.raw.filename;
    if (gently) {
      ch.tell('(the operator restarts the bot)');
      await bot.guild.stop();
      bot.db.close();
      bot.dead = true;
    } else {
      path = crash(bot);
    }
    endProcess();
    if (row !== null && cut) past.cuts.set(row, (past.cuts.get(row) ?? 0) + 1);
    passTime(20_000);
    ch.tell('(the bot starts again)');
    bots.push(bot = await startBot(ch, path));
  };

  const steps: [weight: number, step: () => unknown][] = [
    // The AI and its scripts.
    [9, () => endRun(pick(ENDS))],
    [2, () => endRun('autopilot')],
    [4, () => endScript(maybe(0.85))],
    [0.7, () => { bot.db.addTimer(bot.name, Date.now() - 1, `Look at furnace ${++works}`); }],
    [0.7, () => { bot.db.enqueueInstruction(bot.name, 'auto', `Our backpack is full (${++works}). I make room.\nBank it.`, 'trigger'); }],
    // The players ask.
    [6, () => say(pick(PLAYERS), newWork())],
    [3, async () => { answered(await command(bot, pick(PLAYERS), 'queue', { request: newWork() }), '/queue'); }],
    [3, async () => {
      const who = pick(PLAYERS);
      bot.answer = { answer: 'I have an idea.', action: maybe(0.8) ? newWork() : null };
      const question = await say(who, 'any idea what we do next?', { kind: 'question' });
      passTime(6_000);
      const offer = ch.answersTo(question).find(m => m.buttons.length);
      if (offer && maybe(0.5)) answered(await press(bot, who, offer, offer.buttons[0]!), 'an offer');
      else await say(who, 'yes');
    }],
    [1.5, async () => {
      const who = pick(PLAYERS);
      const m = await say(who, `drop the junk ${++works}`);
      const check = ch.answersTo(m).find(x => x.buttons.some(b => b.custom_id?.startsWith(CONFIRM_INST_PREFIX)));
      passTime(5_000);
      if (check && maybe(0.8)) answered(await press(bot, who, check, check.buttons[maybe(0.8) ? 0 : 1]!), 'a confirmation');
    }],
    [2, () => { const to = pick(ch.shown().filter(m => RESULT.test(m.content))); return say(pick(PLAYERS), pick(['continue', 'try again', 'go on']), to && maybe(0.4) ? { to } : {}); }],
    [6, async () => {
      const on = pick(ch.shown().filter(m => m.buttons.some(b => b.custom_id)));
      if (!on) return;
      const who = pick(PLAYERS), button = pick(on.buttons.filter(b => b.custom_id));
      await stopping(who, async () => {
        const got = await press(bot, who, on, button);
        if (got.form) answered(await fillIn(bot, who, got.form, `use gate ${++works}`), 'a form');
        return answered(got, `[${button.label}]`);
      });
    }],
    // They change their mind.
    [2, () => { const who = pick(EVERYONE); return stopping(who, async () => answers(await say(who, pick(['stop', 'cancel', 'cancel my request', 'stop my request']), { kind: 'stop' }))); }],
    [2, async () => { const who = pick(PLAYERS), to = pick(ch.shown()); if (to) await stopping(who, async () => answers(await say(who, pick(['stop', 'cancel']), { kind: 'stop', to }))); }],
    [2, () => { const who = pick(EVERYONE); return stopping(who, async () => answered(await command(bot, who, pick(['stop', 'cancel'])), '/stop')); }],
    [2, async () => { const who = pick(EVERYONE), r = pick(queue()); if (r) await stopping(who, async () => answered(await command(bot, who, 'cancel', { id: r.id }), '/cancel')); }],
    [3, async () => { const on = pick(ch.shown()); if (on) await react(pick(EVERYONE), on, maybe(0.7) ? '👍' : '❌'); }],
    [3, async () => {
      const m = pick(ch.shown().filter(x => x.by !== BOT && x.content.includes(' job ')));
      if (!m) return;
      if (maybe(0.3)) {
        m.deleted = true;
        ch.tell(`${nameOf(m.by)} deletes ${ch.short(m.id)}`);
        bot.guild.onMessageDelete(m.id);
        return;
      }
      m.content = maybe(0.3) ? 'cancel' : newWork();
      ch.tell(`${nameOf(m.by)} edits ${ch.short(m.id)}: ${m.content}`);
      await bot.guild.onMessageEdit({
        id: m.id, react: async (emoji: string) => ch.mark(m, emoji), reply: async (p: Payload) => ch.post({ ...p, reply: { messageReference: m.id } }),
      } as never, m.content);
    }],
    [1, async () => { answered(await command(bot, OLGA, 'pause', { paused: !bot.guild.isPaused() }), '/pause'); }],
    // The world around them.
    [2, () => restart(maybe(0.5))],
    [2, () => {
      const f = random();
      ch.tab = ch.tab.status !== 'in_game' || f < 0.3 ? { status: 'in_game', reason: null }
        : f < 0.6 ? { status: 'out_of_game', reason: LOGGED_OUT_REASON } : f < 0.9 ? { status: 'out_of_game', reason: 'server down' } : { status: 'login_refused', reason: 'bad password' };
      ch.tell(`(the game: ${ch.tab.status}${ch.tab.reason ? `, ${ch.tab.reason}` : ''})`);
    }],
    [0.5, () => passTime(16 * 60_000)],
    [0.9, () => { broke = maybe(0.3); ch.tell(`(the monthly budget is ${broke ? 'used up' : 'fine'})`); budget(broke ? 200 : 0.0001); }],
    ...(discordFails ? [[5, () => {
      const f = random();
      if (f < 0.3) ch.flaky = ch.flaky ? 0 : 0.3;
      else if (f < 0.5) ch.down = !ch.down;
      else ch.refuse[pick(['send', 'edit', 'edit', 'fetch', 'delete'] as const)]++;
      ch.tell(`(Discord ${ch.down ? 'is down' : ch.flaky ? 'fails now and then' : 'works, or refuses one call'})`);
    }] as [number, () => unknown]] : []),
  ];
  const total = steps.reduce((sum, [weight]) => sum + weight, 0);
  try {
    for (let i = 0; i < STEPS; i++) {
      let x = random() * total;
      await steps.find(([weight]) => (x -= weight) < 0)![1]();
      await settle();
      passTime(maybe(0.15) ? 130_000 : 3_000 + Math.floor(random() * 40_000));
      if (ch.tab.status === 'starting' && maybe(0.7)) { ch.tab = { status: 'in_game', reason: null }; ch.tell('(the account is in the game)'); }
      bot.guild.tick();
      await settle();
      if (discordFails) continue;
      const current = bot.guild.currentInstruction();
      for (const m of ch.shown().filter(x => x.by === BOT && x.content.startsWith('**Working on**'))) {
        if (m.buttons[0]?.custom_id !== STOP_BTN_PREFIX + current) broken.push(`${ch.short(m.id)} "${heading(m)}" does not run (row ${current} runs)`);
      }
      if (current === null && queue().length && !bot.guild.isPaused() && ch.tab.status === 'in_game' && !broke) broken.push(`"${rowDisplayText(queue()[0]!)}" waits, and nothing runs`);
    }

    ch.tell('--- from here on everything works ---');
    Object.assign(ch, { down: false, flaky: 0 });
    Object.assign(ch.refuse, { send: 0, edit: 0, delete: 0, fetch: 0 });
    budget(0.0001);
    if (bot.guild.isPaused()) bot.guild.setPaused(false);
    for (let i = 0; i < 40 && (i < 8 || queue().length || bot.runs.some(r => !r.over)); i++) {
      ch.tab = { status: 'in_game', reason: null };
      bot.guild.tick();
      await settle();
      await endRun('done');
      await endScript(false);
      passTime(31_000);
    }
    for (let i = 0; i < 2; i++) { passTime(61_000); bot.guild.tick(); await settle(3); }
    endProcess();
    broken.push(...brokenPromises(bot, past));
  } finally {
    await bot.guild.stop().catch(() => {});
    for (const b of bots) try { b.db.close(); } catch { /* closed */ }
    // On Windows, a crashed bot can still hold its files.
    try { rmSync(ch.dir, { recursive: true, force: true }); } catch { /* the test preload removes them */ }
  }
  return { broken, story: ch.story };
}

const one = Number(process.env.LIFE);
const lives = one ? [one] : Array.from({ length: Number(process.env.LIVES ?? 40) }, (_, i) => i + 1);
// The calls to the AI break on purpose.
beforeAll(() => { spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => { mock.restore(); setSystemTime(); });

test.each(lives)('the bot keeps its promises in random life %i', async life => {
  const { broken, story } = await live(life);
  if (broken.length > 0) throw new Error(`life ${life} breaks a promise\n- ${broken.join('\n- ')}\n\n${story.join('\n')}`);
}, 30_000);
