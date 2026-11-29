// The local interface of the gamelink process: HTTP and JSON on a Unix socket (docs/design.md 5.2).
// Every request must carry `authorization: Bearer <token>`. The token comes from a file that only
// the gamelink user and the bot user can read. Routes, per guild name:
//   GET  /guilds/:name/status         tab, tab reason, proxy, in game, frames, actions in flight, proxy port, boot token
//   GET  /guilds/:name/state          newest raw state and its age in ms
//   GET  /guilds/:name/frame          PNG: newest fresh frame or a new capture (?stored=1: stored only)
//   GET  /guilds/:name/portrait       PNG: the game view around the player at 2x; 204 out of the game
//   POST /guilds/:name/frames/start   POST /guilds/:name/frames/stop
//   POST /guilds/:name/job            {"active": boolean}: the job flag of the proxy
//   POST /guilds/:name/card           {"kind", "data"}: PNG of a drawn card
//   POST /guilds/:name/idle           {"timeoutMs": number}: {"idle": boolean} when no action is in flight (max 30 s)
//   POST /guilds/:name/logout
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CARD_FRAME_MAX_BYTES, CardDataError, isCardFrame, isCardKind, type CardDataMap, type CardKind } from '../cards/templates';
import { browserCompanions, readTreesPss } from '../measure/proc';
import type { GameLink, GuildLink } from './link';
import { WAIT_IDLE_CAP_MS } from './proxy';

export interface HealthDeps {
  browserConnected?: () => boolean | null;
  browserPid?: () => number | null;
  startedAtMs?: number;
  now?: () => number;
  readProcStats?: (pid: number) => { processCount: number; pssMb: number } | null;
  readShmUsage?: () => { totalBytes: number; freeBytes: number; usedBytes: number } | null;
}

export interface ServiceOptions {
  link: GameLink;
  socketPath: string;
  token: string;
  log?: (line: string) => void;
  // Default 0o660: the owner and the shared group.
  socketMode?: number;
  idleTimeoutS?: number;
  health?: HealthDeps;
}

// Bun closes a request that sends no byte for idleTimeout seconds (default 10). POST idle waits up
// to 30 s, and a card or a frame capture can take more than 10 s. The client has its own time
// limits. Bun allows at most 255.
export const SERVICE_IDLE_TIMEOUT_S = 30;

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
}

const MAX_BODY_BYTES = 1024 * 1024;

export class LockError extends Error {}

export interface LockDeps {
  pid: number;
  // True when a process with this pid runs.
  alive(pid: number): boolean;
  // Creates the file only when it does not exist; throws an error with code EEXIST otherwise.
  create(path: string, text: string): void;
  read(path: string): string;
  remove(path: string): void;
  // Serializes stale-lock inspection and removal across competing processes.
  reclaim?(path: string, fn: () => void): void;
}

const RECLAIM_STALE_MS = 5_000;

export interface DefaultLockRuntime {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: 0) => void;
  readCmdline?: (path: string) => string;
}

export const defaultLockDeps = (rt: DefaultLockRuntime = {}): LockDeps => {
  const platform = rt.platform ?? process.platform;
  const kill = rt.kill ?? ((pid: number, signal: 0) => { process.kill(pid, signal); });
  const readCmdline = rt.readCmdline ?? ((path: string) => readFileSync(path, 'utf8'));
  return {
    pid: process.pid,
    alive(pid) {
      try {
        kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') {
          // On Linux gamelink runs under its own dedicated UID, so EPERM means a different UID's process.
          return platform !== 'linux';
        }
        return false;
      }
      if (platform === 'linux') {
        try {
          const cmd = readCmdline(`/proc/${pid}/cmdline`);
          return cmd.includes('gamelink') || cmd.includes('bun');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          return true;
        }
      }
      return true;
    },
    create(path, text) {
      // Write to a unique sibling temp file and hardlink into place so there is no 0-byte window.
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      try {
        linkSync(tmp, path);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP') {
          writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
        } else {
          throw err;
        }
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    read: path => readFileSync(path, 'utf8'),
    remove: path => rmSync(path, { force: true }),
    reclaim(path, fn) {
      const dir = `${path}.reclaim`;
      for (let i = 0; i < 2; i++) {
        try {
          mkdirSync(dir, { mode: 0o700 });
          try { fn(); } finally { rmSync(dir, { recursive: true, force: true }); }
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          try {
            if (Date.now() - lstatSync(dir).mtimeMs > RECLAIM_STALE_MS) {
              const trash = `${dir}.old.${process.pid}.${randomBytes(4).toString('hex')}`;
              renameSync(dir, trash);
              rmSync(trash, { recursive: true, force: true });
              continue;
            }
          } catch { continue; }
          throw new LockError(`another gamelink is taking the lock ${path}`);
        }
      }
      throw new LockError(`the lock ${path} cannot be taken`);
    },
  };
};

/** The lock file of gamelink, beside its socket. */
export const lockPathFor = (socketPath: string) => join(dirname(socketPath), 'gamelink.lock');

/** Takes the lock file, so that a second gamelink refuses to start. A lock whose pid does not run
 *  is stale and is taken over. Returns the release function. */
export function acquireLock(path: string, deps: LockDeps = defaultLockDeps()): () => void {
  const tryReclaim = () => {
    let text = '';
    try { text = deps.read(path).trim(); } catch { return; /* removed meanwhile */ }
    const pid = /^\d+$/.test(text) ? Number(text) : NaN;
    if (Number.isInteger(pid) && pid > 0 && pid !== deps.pid && deps.alive(pid)) {
      throw new LockError(`another gamelink runs (pid ${pid}, lock ${path})`);
    }
    deps.remove(path);
  };
  for (let i = 0; i < 2; i++) {
    try {
      deps.create(path, `${deps.pid}\n`);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { if (deps.read(path).trim() === String(deps.pid)) deps.remove(path); } catch { /* already gone */ }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (deps.reclaim) deps.reclaim(path, tryReclaim);
    else tryReclaim();
  }
  throw new LockError(`the lock ${path} cannot be taken`);
}
const digest = (s: string) => createHash('sha256').update(s).digest();

export function checkAuth(header: string | null, tokenDigest: Buffer): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  return timingSafeEqual(digest(header.slice(7)), tokenDigest);
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const png = (bytes: Uint8Array) => new Response(bytes as unknown as BodyInit, { headers: { 'content-type': 'image/png' } });
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function statusBody(g: GuildLink): StatusBody {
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
    stateAt: g.state()?.at ?? null,
  };
}

interface GuildCounters {
  framesServed: number;
  cardsDrawn: number;
  cardErrors: number;
}

function defaultProcStats(pid: number): { processCount: number; pssMb: number } | null {
  if (process.platform !== 'linux') return null;
  try {
    const companions = browserCompanions(pid);
    const { pssMb, processes } = readTreesPss([pid, ...companions]);
    return { processCount: processes, pssMb };
  } catch {
    return null;
  }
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

interface RouteContext {
  link: GameLink;
  log: (line: string) => void;
  stateJsonCache: Map<string, { ref: unknown; json: string }>;
  counters: Map<string, GuildCounters>;
  health: HealthDeps;
  startedAtMs: number;
}

function guildCounter(counters: Map<string, GuildCounters>, name: string): GuildCounters {
  let c = counters.get(name);
  if (!c) {
    c = { framesServed: 0, cardsDrawn: 0, cardErrors: 0 };
    counters.set(name, c);
  }
  return c;
}

function healthBody(ctx: RouteContext) {
  const nowFn = ctx.health.now ?? Date.now;
  const connected = ctx.health.browserConnected ? ctx.health.browserConnected() : (ctx.link.browserConnected?.() ?? null);
  const pid = ctx.health.browserPid ? ctx.health.browserPid() : (ctx.link.browserPid?.() ?? null);
  const procStats = pid !== null ? (ctx.health.readProcStats ?? defaultProcStats)(pid) : null;
  const shm = (ctx.health.readShmUsage ?? defaultShmUsage)();
  const guilds: Record<string, unknown> = {};
  for (const [name, g] of ctx.link.guilds) {
    const p = g.proxyStatus();
    const c = guildCounter(ctx.counters, name);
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
    };
  }
  return {
    uptimeMs: Math.max(0, nowFn() - ctx.startedAtMs),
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
      return json({ ok: true });
    case 'POST frames/stop':
      g.stopFrames();
      return json({ ok: true });
    case 'POST job': {
      const body = await readJson(req) as { active?: unknown } | undefined;
      if (typeof body?.active !== 'boolean') return json({ error: 'active must be a boolean' }, 400);
      await g.setJobActive(body.active);
      return json({ ok: true, bootToken: g.bootToken });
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
        c.cardsDrawn++;
        return bytes ? png(bytes) : new Response(null, { status: 204 });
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
    case 'POST logout':
      return json({ ok: await g.logout() });
    default:
      return json({ error: 'not found' }, 404);
  }
}

export function serveGameLink(opts: ServiceOptions): ServiceHandle {
  const log = opts.log ?? (() => {});
  const tokenDigest = digest(opts.token);
  const health = opts.health ?? {};
  const startedAtMs = health.startedAtMs ?? (health.now ?? Date.now)();
  const ctx: RouteContext = {
    link: opts.link,
    log,
    stateJsonCache: new Map(),
    counters: new Map(),
    health,
    startedAtMs,
  };
  // A socket file left by an earlier run blocks the listen. Remove only a socket, never a file.
  if (existsSync(opts.socketPath) && lstatSync(opts.socketPath).isSocket()) rmSync(opts.socketPath);
  const server = Bun.serve({
    unix: opts.socketPath,
    maxRequestBodySize: MAX_BODY_BYTES,
    // The types of Bun.serve() have no idleTimeout for a Unix socket, but Bun applies it
    // (service.test.ts). server.timeout() per request did not stop the cut there.
    ...({ idleTimeout: opts.idleTimeoutS ?? SERVICE_IDLE_TIMEOUT_S } as object),
    async fetch(req) {
      if (!checkAuth(req.headers.get('authorization'), tokenDigest)) return json({ error: 'unauthorized' }, 401);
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
      void server.stop(true);
      throw err;
    }
  }
  return {
    async stop() {
      try {
        await server.stop(true);
      } finally {
        rmSync(opts.socketPath, { force: true });
      }
    },
  };
}
