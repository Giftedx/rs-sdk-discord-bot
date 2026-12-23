// The local interface of the gamelink process: HTTP and JSON on a Unix socket (docs/design.md 5.2).
// Every request must carry `authorization: Bearer <token>`. The token comes from a file that only
// the gamelink user and the bot user can read. Routes, per guild name:
//   GET  /guilds/:name/status         tab, tab reason, proxy, in game, frames, actions in flight, proxy port, boot token
//   GET  /guilds/:name/state          newest raw state and its age in ms
//   GET  /guilds/:name/outfit         Visible parts, colours, gender and standing pose or null
//   GET  /guilds/:name/chathead       Seven appearance numbers or null
//   GET  /guilds/:name/quests         {"quests"}: every quest with new, started or done, or null
//   POST /guilds/:name/journal        {"name"}: {"journal"}: the steps of one quest, or null
//   GET  /guilds/:name/frame          PNG: newest fresh frame or a new capture (?stored=1: stored only)
//   GET  /guilds/:name/portrait       PNG: the game view around the player at 2x; 204 out of the game
//   POST /guilds/:name/frames/start   POST /guilds/:name/frames/stop
//   POST /guilds/:name/job            {"active": boolean}: the job flag of the proxy
//   POST /guilds/:name/card           {"kind", "data"}: PNG or animated dialogue GIF
//   POST /guilds/:name/idle           {"timeoutMs": number}: {"idle": boolean} when no action is in flight (max 30 s)
//   POST /guilds/:name/logout         {"ok": boolean}: the tab leaves the game and stays out until login
//   POST /guilds/:name/login          {"ok": boolean}: after a logout, the tab logs in again (relogin delay first)
import { chmodSync, existsSync, lstatSync, rmSync, statfsSync } from 'node:fs';
import { CARD_FRAME_MAX_BYTES, CardDataError, isCardFrame, isCardGif, isCardKind, type CardDataMap, type CardKind } from '../cards/schema';
import { browserCompanions, readTreesPss } from '../measure/proc';
import {
  acquireLock as acquireSharedLock, defaultLockDeps as defaultSharedLockDeps, LockError, type DefaultLockRuntime, type LockDeps,
} from '../shared/pid-lock';
import { errText } from '../shared/runtime';
import { WAIT_IDLE_CAP_MS, type GameLinkEvent, type GuildLink, type ServedGameLink, type ServedGuildLink } from './link';
import { createAuditLimiter, sha256Digest, tokenDigestEquals } from './proxy';

export interface HealthDeps {
  browserConnected?: () => boolean | null;
  browserPid?: () => number | null;
  startedAtMs?: number;
  now?: () => number;
  readProcStats?: (pid: number) => { processCount: number; pssMb: number } | null;
  readShmUsage?: () => { totalBytes: number; freeBytes: number; usedBytes: number } | null;
}

export interface ServiceOptions {
  link: ServedGameLink;
  socketPath: string;
  token: string;
  log?: (line: string) => void;
  // Default 0o660: the owner and the shared group.
  socketMode?: number;
  idleTimeoutS?: number;
  sseKeepaliveMs?: number;
  auditLogCooldownMs?: number;
  health?: HealthDeps;
}

// Bun closes a request that sends no byte for idleTimeout seconds (default 10). POST idle waits up
// to 30 s, and a card or a frame capture can take more than 10 s. The client has its own time
// limits. Bun allows at most 255.
export const SERVICE_IDLE_TIMEOUT_S = 60;
export const PROC_STATS_TTL_MS = 3_000;
export const COMPANIONS_TTL_MS = 60_000;
export const SSE_KEEPALIVE_MS = 15_000;

export interface ServiceHandle {
  stop(): Promise<void>;
}

export interface StatusBody {
  account: string;
  serverHost?: string;
  proxyPort: number;
  bootToken: string;
  tab: ReturnType<GuildLink['tabStatus']>;
  tabReason: string | null;
  actionsInFlight: number;
  proxy: ReturnType<GuildLink['proxyStatus']>;
  inGame: boolean;
  framesActive: boolean;
  frameAt: number | null;
  stateAt: number | null;
  stateSeq: number;
}

const MAX_BODY_BYTES = 1024 * 1024;

export { LockError, type DefaultLockRuntime, type LockDeps };

// The pid lock lives in src/shared/pid-lock.ts, which the bot shares. These bind its errors to
// gamelink ("another gamelink runs ...").
export const defaultLockDeps = (rt: DefaultLockRuntime = {}): LockDeps => defaultSharedLockDeps(rt, 'gamelink');

/** The lock file of gamelink, derived from its socket path. */
export const lockPathFor = (socketPath: string) =>
  socketPath.endsWith('.sock') ? `${socketPath.slice(0, -5)}.lock` : `${socketPath}.lock`;

/** Takes the lock file, so that a second gamelink refuses to start. A lock whose pid does not run
 *  is stale and is taken over. Returns the release function. */
export function acquireLock(path: string, deps: LockDeps = defaultLockDeps()): () => void {
  return acquireSharedLock(path, deps, 'gamelink');
}

export function checkAuth(header: string | null, tokenDigest: Buffer): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  return tokenDigestEquals(header.slice(7), tokenDigest);
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const png = (bytes: Uint8Array) => new Response(bytes as unknown as BodyInit, { headers: { 'content-type': 'image/png' } });

// stateSeq comes only from the link: openLocalGameLink counts each state message of the state tap.
// The client fetches /state again only when it changes, so a served link must count its states
// (ServedGuildLink requires stateSeq).
export function statusBody(g: ServedGuildLink): StatusBody {
  const tab = g.tabStatus();
  return {
    account: g.account,
    ...(g.serverHost !== undefined ? { serverHost: g.serverHost } : {}),
    proxyPort: g.proxyPort,
    bootToken: g.bootToken,
    tab,
    tabReason: g.tabReason(),
    actionsInFlight: g.actionsInFlight(),
    proxy: g.proxyStatus(),
    inGame: tab === 'in_game',
    framesActive: g.framesActive(),
    frameAt: g.latestFrame()?.at ?? null,
    stateAt: g.rawState()?.at ?? g.state()?.at ?? null,
    stateSeq: g.stateSeq(),
  };
}

interface GuildCounters {
  framesServed: number;
  cardsDrawn: number;
  cardErrors: number;
}

export function createDefaultProcStats(
  deps: {
    platform?: NodeJS.Platform;
    now?: () => number;
    companions?: (pid: number) => number[];
    readPss?: (pids: number[]) => { pssMb: number; processes: number };
  } = {},
): (pid: number) => { processCount: number; pssMb: number } | null {
  const platform = deps.platform ?? process.platform;
  const nowFn = deps.now ?? Date.now;
  const getCompanions = deps.companions ?? browserCompanions;
  const readPss = deps.readPss ?? readTreesPss;
  let cachedCompanions: { pid: number; at: number; companions: number[] } | null = null;
  return (pid: number) => {
    if (platform !== 'linux') return null;
    try {
      const nowMs = nowFn();
      const companions = cachedCompanions && cachedCompanions.pid === pid
        && cachedCompanions.companions.length > 0
        && nowMs - cachedCompanions.at < COMPANIONS_TTL_MS
        ? cachedCompanions.companions
        : (cachedCompanions = { pid, at: nowMs, companions: getCompanions(pid) }).companions;
      const { pssMb, processes } = readPss([pid, ...companions]);
      return { processCount: processes, pssMb };
    } catch {
      return null;
    }
  };
}

function defaultShmUsage(): { totalBytes: number; freeBytes: number; usedBytes: number } | null {
  if (process.platform !== 'linux') return null;
  try {
    const st = statfsSync('/dev/shm');
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
  } catch {
    return null;
  }
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

interface SseClient {
  push(ev: GameLinkEvent, encoded?: Uint8Array): void;
  close(): void;
}

interface RouteContext {
  link: ServedGameLink;
  log: (line: string) => void;
  stateJsonCache: Map<string, { ref: unknown; json: string }>;
  counters: Map<string, GuildCounters>;
  health: HealthDeps;
  defaultProcStats: (pid: number) => { processCount: number; pssMb: number } | null;
  startedAtMs: number;
  authFailures: number;
  healthStatsCache: {
    pid: number | null;
    at: number;
    procStats: { processCount: number; pssMb: number } | null;
    shm: { totalBytes: number; freeBytes: number; usedBytes: number } | null;
  } | null;
  sseClients: Set<SseClient>;
  sseKeepaliveMs: number;
  auditLog: (key: string, format: (suppressed: number) => string) => void;
}

export const MAX_SSE_CLIENTS = 16;
export const MAX_SSE_BACKPRESSURE_DROPS = 32;
export const MAX_SKIPPED_SSE_KEEPALIVES = 4;
const textEncoder = new TextEncoder();
const SSE_CONNECTED_BYTES = textEncoder.encode(': connected\n\n');
const SSE_KEEPALIVE_BYTES = textEncoder.encode(': keepalive\n\n');

function guildCounter(counters: Map<string, GuildCounters>, name: string): GuildCounters {
  let c = counters.get(name);
  if (!c) {
    c = { framesServed: 0, cardsDrawn: 0, cardErrors: 0 };
    counters.set(name, c);
  }
  return c;
}

function broadcastSse(ctx: RouteContext, ev: GameLinkEvent): void {
  if (ctx.sseClients.size === 0) return;
  const encoded = textEncoder.encode(`data: ${JSON.stringify(ev)}\n\n`);
  for (const client of [...ctx.sseClients]) client.push(ev, encoded);
}

export interface SseController {
  readonly desiredSize: number | null;
  enqueue(chunk: Uint8Array): void;
  close(): void;
}

export function createSseClient(
  controller: SseController,
  onCleanup: () => void,
): SseClient {
  let closed = false;
  let backpressureDrops = 0;
  let backpressureControl = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    onCleanup();
    try { controller.close(); } catch { /* already closed */ }
  };
  return {
    push(ev, encoded) {
      if (closed) return;
      if ((controller.desiredSize ?? 1) <= 0) {
        if (ev.type === 'state') {
          backpressureDrops++;
          if (backpressureDrops > MAX_SSE_BACKPRESSURE_DROPS) close();
          return;
        }
        backpressureControl++;
        if (backpressureControl > MAX_SSE_BACKPRESSURE_DROPS) {
          close();
          return;
        }
      } else {
        backpressureDrops = 0;
        backpressureControl = 0;
      }
      try {
        controller.enqueue(encoded ?? textEncoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      } catch {
        close();
      }
    },
    close,
  };
}

export function openSseStream(ctx: Pick<RouteContext, 'sseClients' | 'sseKeepaliveMs'>, req: Request): Response {
  if (ctx.sseClients.size >= MAX_SSE_CLIENTS) return json({ error: 'too many event streams' }, 429);
  let client: SseClient | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let timer: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (timer) { clearInterval(timer); timer = null; }
        if (client) ctx.sseClients.delete(client);
        req.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => client?.close();
      client = createSseClient(controller, cleanup);
      if (req.signal?.aborted) {
        client.close();
        return;
      }
      ctx.sseClients.add(client);
      req.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        controller.enqueue(SSE_CONNECTED_BYTES);
      } catch {
        client.close();
        return;
      }
      if (req.signal?.aborted) {
        client.close();
        return;
      }
      let skippedKeepalives = 0;
      timer = setInterval(() => {
        if ((controller.desiredSize ?? 1) <= 0) {
          skippedKeepalives++;
          if (skippedKeepalives >= MAX_SKIPPED_SSE_KEEPALIVES) client?.close();
          return;
        }
        skippedKeepalives = 0;
        try {
          controller.enqueue(SSE_KEEPALIVE_BYTES);
        } catch {
          client?.close();
        }
      }, ctx.sseKeepaliveMs);
      timer.unref?.();
    },
    cancel() {
      client?.close();
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  });
}

function healthBody(ctx: RouteContext) {
  const nowFn = ctx.health.now ?? Date.now;
  const nowMs = nowFn();
  const connected = ctx.health.browserConnected ? ctx.health.browserConnected() : (ctx.link.browserConnected?.() ?? null);
  const pid = ctx.health.browserPid ? ctx.health.browserPid() : (ctx.link.browserPid?.() ?? null);
  let procStats: { processCount: number; pssMb: number } | null = null;
  let shm: { totalBytes: number; freeBytes: number; usedBytes: number } | null = null;
  if (ctx.healthStatsCache && ctx.healthStatsCache.pid === pid && nowMs - ctx.healthStatsCache.at < PROC_STATS_TTL_MS) {
    procStats = ctx.healthStatsCache.procStats;
    shm = ctx.healthStatsCache.shm;
  } else {
    procStats = pid !== null ? (ctx.health.readProcStats ?? ctx.defaultProcStats)(pid) : null;
    shm = (ctx.health.readShmUsage ?? defaultShmUsage)();
    ctx.healthStatsCache = { pid, at: nowMs, procStats, shm };
  }
  const guilds: Record<string, unknown> = {};
  for (const [name, g] of ctx.link.guilds) {
    const p = g.proxyStatus();
    const c = guildCounter(ctx.counters, name);
    const audit = g.auditStats?.();
    guilds[name] = {
      tab: g.tabStatus(),
      proxyConnected: p.connected,
      proxyGateway: p.gateway,
      proxyReconnects: p.reconnects,
      actionsInFlight: g.actionsInFlight(),
      framesActive: g.framesActive(),
      frameAt: g.latestFrame()?.at ?? null,
      framesServed: c.framesServed,
      cardsDrawn: c.cardsDrawn,
      cardErrors: c.cardErrors,
      proxyAuthFailures: audit?.authFailures ?? 0,
      policyDenials: audit?.policyDenials ?? {},
      proxyConnectionsRefused: audit?.connectionsRefused ?? 0,
      proxyConnectionsEvicted: audit?.connectionsEvicted ?? 0,
      proxyHandshakeTimeouts: audit?.handshakeTimeouts ?? 0,
    };
  }
  return {
    uptimeMs: Math.max(0, nowMs - ctx.startedAtMs),
    authFailures: ctx.authFailures,
    browser: {
      connected,
      pid,
      processCount: procStats?.processCount ?? null,
      pssMb: procStats?.pssMb ?? null,
    },
    shm,
    guilds,
  };
}

async function route(ctx: RouteContext, req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(healthBody(ctx));
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    return openSseStream(ctx, req);
  }
  const m = /^\/guilds\/([a-z0-9_-]{1,32})\/([a-z/]+)$/.exec(url.pathname);
  if (!m) return json({ error: 'not found' }, 404);
  const g = ctx.link.guilds.get(m[1]!);
  if (!g) return json({ error: 'unknown guild' }, 404);
  const c = guildCounter(ctx.counters, g.name);
  const what = `${req.method} ${m[2]}`;
  switch (what) {
    case 'GET status':
      return json(statusBody(g));
    case 'GET state': {
      const raw = g.rawState();
      if (raw) {
        return new Response(`{"state":${raw.json},"ageMs":${Math.max(0, Date.now() - raw.at)}}`, {
          headers: { 'content-type': 'application/json' },
        });
      }
      const s = g.state();
      if (!s) return new Response('{"state":null,"ageMs":null}', { headers: { 'content-type': 'application/json' } });
      let cached = ctx.stateJsonCache.get(g.name);
      if (!cached || cached.ref !== s.state) {
        cached = { ref: s.state, json: JSON.stringify(s.state) ?? 'null' };
        ctx.stateJsonCache.set(g.name, cached);
      }
      return new Response(`{"state":${cached.json},"ageMs":${Math.max(0, Date.now() - s.at)}}`, {
        headers: { 'content-type': 'application/json' },
      });
    }
    case 'GET outfit':
      return json({ outfit: await g.outfit?.() ?? null });
    case 'GET quests':
      return json({ quests: await g.quests?.() ?? null });
    case 'POST journal': {
      const body = await readJson(req) as { name?: unknown } | undefined;
      if (typeof body?.name !== 'string' || body.name.length === 0 || body.name.length > 100) return json({ error: 'name must be a quest name' }, 400);
      return json({ journal: await g.journal?.(body.name) ?? null });
    }
    case 'GET chathead':
      return json({ head: await g.chathead?.() ?? null });
    case 'GET frame': {
      const bytes = url.searchParams.get('stored') === '1' ? g.latestFrame()?.png ?? null : await g.frame();
      if (bytes) {
        c.framesServed++;
        return png(bytes);
      }
      return new Response(null, { status: 204 });
    }
    case 'GET portrait': {
      const bytes = await g.portrait();
      if (bytes) {
        c.framesServed++;
        return png(bytes);
      }
      return new Response(null, { status: 204 });
    }
    case 'POST frames/start':
      g.startFrames();
      if (!ctx.link.subscribe) broadcastSse(ctx, { type: 'status', guild: g.name, at: (ctx.health.now ?? Date.now)() });
      return json({ ok: true });
    case 'POST frames/stop':
      g.stopFrames();
      if (!ctx.link.subscribe) broadcastSse(ctx, { type: 'status', guild: g.name, at: (ctx.health.now ?? Date.now)() });
      return json({ ok: true });
    case 'POST job': {
      const body = await readJson(req) as { active?: unknown } | undefined;
      if (typeof body?.active !== 'boolean') return json({ error: 'active must be a boolean' }, 400);
      const res = await g.setJobActive(body.active);
      if (!ctx.link.subscribe) broadcastSse(ctx, { type: 'status', guild: g.name, at: (ctx.health.now ?? Date.now)() });
      const bootToken = res && typeof res === 'object' && typeof res.bootToken === 'string' ? res.bootToken : g.bootToken;
      return json({ ok: true, bootToken, jobActions: res?.jobActions });
    }
    case 'POST card': {
      const body = await readJson(req) as { kind?: unknown; data?: unknown; frame?: unknown } | undefined;
      if (!isCardKind(body?.kind)) return json({ error: 'unknown card kind' }, 400);
      let frame: Uint8Array | null = null;
      if (body.frame === 'latest') {
        const latest = g.latestFrame()?.png ?? null;
        frame = latest && isCardFrame(latest) ? latest : null;
      } else if (body.frame !== undefined) {
        if (typeof body.frame === 'string') {
          const decoded = Buffer.from(body.frame, 'base64');
          frame = new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
        }
        if (!frame || !isCardFrame(frame)) return json({ error: 'frame must be a base64 PNG of at most ' + CARD_FRAME_MAX_BYTES + ' bytes' }, 400);
      }
      try {
        const bytes = await g.drawCard(body.kind as CardKind, body.data as CardDataMap[CardKind], frame);
        if (bytes !== null) {
          c.cardsDrawn++;
          if (body.kind === 'dialogue' && isCardGif(bytes)) {
            return new Response(bytes as unknown as BodyInit, { headers: { 'content-type': 'image/gif' } });
          }
          return png(bytes);
        }
        return new Response(null, { status: 204 });
      } catch (err) {
        c.cardErrors++;
        if (err instanceof CardDataError) return json({ error: err.message }, 400);
        ctx.log(`[${g.name}] card not drawn: ${errText(err)}`);
        return json({ error: 'card not drawn' }, 500);
      }
    }
    case 'POST idle': {
      const body = await readJson(req) as { timeoutMs?: unknown } | undefined;
      const ms = body?.timeoutMs;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return json({ error: 'timeoutMs must be a number of 0 or more' }, 400);
      return json({ idle: await g.waitIdle(Math.min(ms, WAIT_IDLE_CAP_MS)) });
    }
    case 'POST logout': {
      const ok = await g.logout();
      if (!ctx.link.subscribe) broadcastSse(ctx, { type: 'status', guild: g.name, at: (ctx.health.now ?? Date.now)() });
      return json({ ok });
    }
    case 'POST login': {
      const ok = await g.login();
      if (!ctx.link.subscribe) broadcastSse(ctx, { type: 'status', guild: g.name, at: (ctx.health.now ?? Date.now)() });
      return json({ ok });
    }
    default:
      return json({ error: 'not found' }, 404);
  }
}

export function serveGameLink(opts: ServiceOptions): ServiceHandle {
  const log = opts.log ?? (() => {});
  const tokenDigest = sha256Digest(opts.token);
  const health = opts.health ?? {};
  const nowFn = health.now ?? Date.now;
  const startedAtMs = health.startedAtMs ?? nowFn();
  const ctx: RouteContext = {
    link: opts.link,
    log,
    stateJsonCache: new Map(),
    counters: new Map(),
    health,
    defaultProcStats: createDefaultProcStats({ now: nowFn }),
    startedAtMs,
    authFailures: 0,
    healthStatsCache: null,
    sseClients: new Set(),
    sseKeepaliveMs: opts.sseKeepaliveMs ?? SSE_KEEPALIVE_MS,
    auditLog: createAuditLimiter(opts.auditLogCooldownMs ?? 5_000, nowFn, log),
  };
  const unsubscribe = opts.link.subscribe?.(ev => broadcastSse(ctx, ev)) ?? (() => {});
  // A socket file left by an earlier run blocks the listen. Remove only a socket, never a file.
  if (existsSync(opts.socketPath) && lstatSync(opts.socketPath).isSocket()) rmSync(opts.socketPath);
  const server = Bun.serve({
    unix: opts.socketPath,
    maxRequestBodySize: MAX_BODY_BYTES,
    // The types of Bun.serve() have no idleTimeout for a Unix socket, but Bun applies it
    // (service.test.ts). server.timeout() per request did not stop the cut there.
    ...({ idleTimeout: opts.idleTimeoutS ?? SERVICE_IDLE_TIMEOUT_S } as object),
    async fetch(req) {
      if (!checkAuth(req.headers.get('authorization'), tokenDigest)) {
        ctx.authFailures++;
        const safePath = new URL(req.url).pathname.slice(0, 64).replace(/[^\w/.-]/g, '?');
        ctx.auditLog('socket:auth', sup => `audit: socket auth failed (${req.method} ${safePath}${sup > 0 ? `, suppressed=${sup}` : ''})`);
        return json({ error: 'unauthorized' }, 401);
      }
      try {
        return await route(ctx, req);
      } catch (err) {
        log(`request failed: ${errText(err)}`);
        return json({ error: 'internal error' }, 500);
      }
    },
  });
  try {
    chmodSync(opts.socketPath, opts.socketMode ?? 0o660);
  } catch (err) {
    // Windows has no Unix modes on a socket file. On Linux a failed chmod is fatal.
    if (process.platform !== 'win32') {
      unsubscribe();
      void server.stop(true);
      throw err;
    }
  }
  return {
    async stop() {
      unsubscribe();
      for (const client of [...ctx.sseClients]) client.close();
      try {
        await server.stop(true);
      } finally {
        rmSync(opts.socketPath, { force: true });
      }
    },
  };
}
