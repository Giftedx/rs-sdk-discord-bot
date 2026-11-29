// The bot side of the gamelink socket (service.ts). It implements GuildLink, so guild.ts does not
// know which side runs the game parts. Status and state are polled and kept in a cache, so the
// sync getters of GuildLink answer at once.
import type { CardDataMap, CardKind } from '../cards/templates';
import type { StoredFrame } from './frame-store';
import type { GameLink, GuildLink } from './link';
import { WAIT_IDLE_CAP_MS, type ProxyStatus } from './proxy';
import type { StatusBody } from './service';
import type { TabStatus } from './supervisor';

export interface ClientOptions {
  socketPath: string;
  token: string;
  // The guild names and the account that the bot expects for each.
  guilds: { name: string; account: string }[];
  pollMs?: number;            // default 2000
  // After this long with no answer, the link reports the tab as out of the game.
  staleMs?: number;           // default 10_000
  requestTimeoutMs?: number;  // default 15_000
  closeTimeoutMs?: number;    // default 3_000
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export class GameLinkError extends Error {}

// Bun says "Was there a typo in the url or port?" for a Unix socket that does not exist yet.
// That text sends the operator to the wrong place while gamelink starts, so name the cause.
export function gamelinkWaitReason(err: unknown, socketPath: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'FailedToOpenSocket' || code === 'ENOENT') return `no socket at ${socketPath} yet`;
  if (code === 'ConnectionRefused' || code === 'ECONNREFUSED') return `nothing listens on ${socketPath} yet`;
  return err instanceof Error ? err.message : String(err);
}

function requester(opts: ClientOptions) {
  const timeoutMs = opts.requestTimeoutMs ?? 15_000;
  return async (method: 'GET' | 'POST', path: string, body?: unknown, timeoutOverrideMs?: number, signal?: AbortSignal): Promise<Response> => {
    const timeoutSignal = AbortSignal.timeout(timeoutOverrideMs ?? timeoutMs);
    const reqSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const res = await fetch(`http://gamelink${path}`, {
      method,
      unix: opts.socketPath,
      headers: { authorization: `Bearer ${opts.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: reqSignal,
    } as RequestInit);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      throw new GameLinkError('gamelink refused the token');
    }
    if (res.status >= 400) {
      const text = await res.text().catch(async () => {
        await res.body?.cancel().catch(() => {});
        return '';
      });
      throw new GameLinkError(`gamelink ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    return res;
  };
}

const discard = async (res: Response): Promise<void> => {
  await res.body?.cancel().catch(() => {});
};

const bytesOf = async (res: Response): Promise<Uint8Array | null> => {
  if (res.status === 204) {
    await discard(res);
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
};

async function connectGuild(opts: ClientOptions, name: string, account: string, signal?: AbortSignal): Promise<GuildLink> {
  if (signal?.aborted) throw new GameLinkError('aborted');
  const errText = (err: unknown) => gamelinkWaitReason(err, opts.socketPath);
  const req = requester(opts);
  const log = (line: string) => opts.log?.(`[${name}] ${line}`);
  const base = `/guilds/${name}`;
  const pollMs = opts.pollMs ?? 2_000;
  const staleMs = opts.staleMs ?? 10_000;
  const closeTimeoutMs = opts.closeTimeoutMs ?? 3_000;

  const first = await (await req('GET', `${base}/status`, undefined, undefined, signal)).json() as StatusBody;
  if (first.account !== account) throw new GameLinkError(`gamelink serves another account for guild ${name}`);
  // A bot that crashed during a job left the flag on in gamelink. No job runs at connect.
  const initJob = await (await req('POST', `${base}/job`, { active: false }, undefined, signal)).json().catch(() => null) as { bootToken?: unknown } | null;
  if (typeof initJob?.bootToken === 'string' && initJob.bootToken.length > 0) {
    first.bootToken = initJob.bootToken;
  }
  let status = first;
  let statusAt = Date.now();
  let state: { state: unknown; at: number } | null = null;
  let lastStateAt: number | null | undefined = undefined;
  let stored: StoredFrame | null = null;
  // The local intent of the last start or stop call. The polled status replaces it once a status
  // newer than the call arrived, so a restart of gamelink (frames off) shows as off.
  let framesWanted = first.framesActive;
  let framesSetAt = 0;
  let frameOpsInFlight = 0;
  let failing = false;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let pollCtrl: AbortController | null = null;
  let frameOps: Promise<void> = Promise.resolve();

  async function poll(externalSignal?: AbortSignal): Promise<void> {
    if (closed || externalSignal?.aborted) return;
    const ctrl = new AbortController();
    pollCtrl = ctrl;
    const reqSignal = externalSignal ? AbortSignal.any([ctrl.signal, externalSignal]) : ctrl.signal;
    try {
      const asked = Date.now();
      status = await (await req('GET', `${base}/status`, undefined, undefined, reqSignal)).json() as StatusBody;
      statusAt = Date.now();
      if (asked > framesSetAt && frameOpsInFlight === 0) framesWanted = status.framesActive;
      if (status.stateAt === null) {
        state = null;
        lastStateAt = null;
      } else if (status.stateAt === undefined || status.stateAt !== lastStateAt) {
        const s = await (await req('GET', `${base}/state`, undefined, undefined, reqSignal)).json() as { state: unknown; ageMs: number | null };
        state = s.state === null || s.ageMs === null ? null : { state: s.state, at: Date.now() - s.ageMs };
        if (typeof status.stateAt === 'number') lastStateAt = status.stateAt;
      }
      if (status.frameAt === null) {
        stored = null;
      } else if (status.frameAt !== stored?.at) {
        const png = await bytesOf(await req('GET', `${base}/frame?stored=1`, undefined, undefined, reqSignal));
        stored = png ? { at: status.frameAt, png } : null;
      }
      if (failing) log('gamelink answers again');
      failing = false;
    } catch (err) {
      if (closed || ctrl.signal.aborted || externalSignal?.aborted) {
        if (externalSignal?.aborted) throw err;
        return;
      }
      if (!failing) log(`gamelink poll failed: ${errText(err)}`);
      failing = true;
    } finally {
      if (pollCtrl === ctrl) pollCtrl = null;
    }
  }
  await poll(signal);
  let busy = false;
  const timer = setInterval(() => {
    if (busy || closed) return;
    busy = true;
    void poll().finally(() => { busy = false; });
  }, pollMs);

  const stale = () => Date.now() - statusAt > staleMs;
  const post = (path: string, body?: unknown, timeoutOverrideMs?: number) => req('POST', `${base}/${path}`, body ?? {}, timeoutOverrideMs);

  return {
    name,
    account,
    get serverHost() { return status.serverHost; },
    // From the newest status: a restart of gamelink makes a new boot token.
    get proxyPort() { return status.proxyPort; },
    get bootToken() { return status.bootToken; },
    tabStatus: (): TabStatus => (stale() ? 'out_of_game' : status.tab),
    tabReason: () => (stale() ? 'gamelink does not answer' : status.tabReason ?? null),
    // From the cache: a stale status counts as idle, since no answer of gamelink can come.
    actionsInFlight: () => (stale() ? 0 : status.actionsInFlight ?? 0),
    async waitIdle(timeoutMs) {
      const ms = Math.min(Math.max(0, timeoutMs), WAIT_IDLE_CAP_MS);
      try {
        const r = await (await req('POST', `${base}/idle`, { timeoutMs: ms }, ms + 5_000)).json() as { idle?: unknown };
        return r.idle === true;
      } catch (err) {
        log(`idle wait failed: ${errText(err)}`);
        return false;
      }
    },
    proxyStatus: (): ProxyStatus => (stale() ? { connected: false, lastError: 'gamelink does not answer', reconnects: status.proxy.reconnects, gateway: status.proxy.gateway } : status.proxy),
    state: () => state,
    latestFrame: () => stored,
    async frame() {
      try {
        return await bytesOf(await req('GET', `${base}/frame`));
      } catch (err) {
        log(`frame failed: ${errText(err)}`);
        return stored?.png ?? null;
      }
    },
    async portrait() {
      try {
        return await bytesOf(await req('GET', `${base}/portrait`));
      } catch (err) {
        log(`portrait failed: ${errText(err)}`);
        return null;
      }
    },
    // A stale status cannot tell: keep the local intent.
    framesActive: () => framesWanted,
    startFrames() {
      if (closed) return;
      framesWanted = true;
      framesSetAt = Date.now();
      frameOpsInFlight++;
      frameOps = frameOps.then(async () => {
        if (closed) return;
        await post('frames/start').then(discard).catch(err => log(`frames start failed: ${errText(err)}`));
        framesSetAt = Date.now();
      }).finally(() => { frameOpsInFlight--; });
    },
    stopFrames() {
      if (closed) return;
      framesWanted = false;
      framesSetAt = Date.now();
      frameOpsInFlight++;
      frameOps = frameOps.then(async () => {
        if (closed) return;
        await post('frames/stop').then(discard).catch(err => log(`frames stop failed: ${errText(err)}`));
        framesSetAt = Date.now();
      }).finally(() => { frameOpsInFlight--; });
    },
    // The job flag must turn off after a job. Try three times, 1 s apart; then the error goes to
    // the caller.
    async setJobActive(active) {
      let last: unknown;
      for (let i = 0; i < (active ? 1 : 3); i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 1_000));
        try {
          const res = await (await post('job', { active })).json().catch(() => null) as { bootToken?: unknown } | null;
          if (typeof res?.bootToken === 'string' && res.bootToken.length > 0) {
            status = { ...status, bootToken: res.bootToken };
          }
          return;
        } catch (err) {
          last = err;
        }
      }
      throw last;
    },
    async drawCard<K extends CardKind>(kind: K, data: CardDataMap[K], frame?: Uint8Array | 'latest' | null) {
      const encodedFrame = frame === 'latest'
        ? 'latest'
        : frame
          ? Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString('base64')
          : undefined;
      return bytesOf(await post('card', { kind, data, ...(encodedFrame !== undefined ? { frame: encodedFrame } : {}) }, 45_000));
    },
    async logout() {
      const r = await (await post('logout', {}, 45_000)).json() as { ok?: unknown };
      return r.ok === true;
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      clearInterval(timer);
      pollCtrl?.abort();
      closePromise = (async () => {
        await frameOps.catch(() => {});
        await Promise.all([
          post('job', { active: false }, closeTimeoutMs).then(discard).catch(() => {}),
          post('frames/stop', {}, closeTimeoutMs).then(discard).catch(() => {}),
        ]);
      })();
      return closePromise;
    },
  };
}

export async function connectGameLink(opts: ClientOptions, signal?: AbortSignal): Promise<GameLink> {
  const sig = signal ?? opts.signal;
  if (sig?.aborted) throw new GameLinkError('aborted');
  const guilds = new Map<string, GuildLink>();
  try {
    for (const g of opts.guilds) guilds.set(g.name, await connectGuild(opts, g.name, g.account, sig));
  } catch (err) {
    await Promise.all([...guilds.values()].map(g => g.close()));
    throw err;
  }
  let closePromise: Promise<void> | null = null;
  return {
    guilds,
    close() {
      return (closePromise ??= Promise.all([...guilds.values()].map(g => g.close())).then(() => {}));
    },
  };
}
