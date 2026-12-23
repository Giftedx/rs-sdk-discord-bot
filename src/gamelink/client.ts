// The bot side of the gamelink socket (service.ts). It implements GuildLink, so guild.ts does not
// know which side runs the game parts. Status and state are polled and kept in a cache, so the
// sync getters of GuildLink answer at once.
import type { CardDataMap, CardKind } from '../cards/schema';
import { sleep } from '../shared/concurrency';
import { readOutfit } from '../shared/outfit';
import { readChathead } from '../shared/chathead';
import { readQuestJournal, readQuestLog } from '../shared/quest-log';
import { asBuffer, bounded, errText } from '../shared/runtime';
import type { StoredFrame } from './frame-store';
import { WAIT_IDLE_CAP_MS, type GameLink, type GamelinkHealthSnapshot, type GuildLink } from './link';
import type { ProxyStatus } from './proxy';
import { SSE_KEEPALIVE_MS, type StatusBody } from './service';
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
  sse?: boolean;              // default true: subscribe to GET /events, falling back to polling
  sseBackoffMs?: number;      // default 500
  sseIdleTimeoutMs?: number;  // default 3 * SSE_KEEPALIVE_MS
  onEvent?: (guild: string, kind: string) => void;
  signal?: AbortSignal;
  log?: (line: string) => void;
  monotonicNow?: () => number;
}

export class GameLinkError extends Error {}

// Bun says "Was there a typo in the url or port?" for a Unix socket that does not exist yet.
// That text sends the operator to the wrong place while gamelink starts, so name the cause.
export function gamelinkWaitReason(err: unknown, socketPath: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'FailedToOpenSocket' || code === 'ENOENT') return `no socket at ${socketPath} yet`;
  if (code === 'ConnectionRefused' || code === 'ECONNREFUSED') return `nothing listens on ${socketPath} yet`;
  return errText(err);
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

async function connectGuild(opts: ClientOptions, name: string, account: string, signal?: AbortSignal): Promise<{ link: GuildLink; refresh: () => Promise<void> }> {
  if (signal?.aborted) throw new GameLinkError('aborted');
  const errText = (err: unknown) => gamelinkWaitReason(err, opts.socketPath);
  const req = requester(opts);
  const log = (line: string) => opts.log?.(`[${name}] ${line}`);
  const base = `/guilds/${name}`;
  const pollMs = opts.pollMs ?? 2_000;
  const staleMs = opts.staleMs ?? 10_000;
  const closeTimeoutMs = opts.closeTimeoutMs ?? 3_000;
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());

  const first = await (await req('GET', `${base}/status`, undefined, undefined, signal)).json() as StatusBody;
  if (first.account !== account) throw new GameLinkError(`gamelink serves another account for guild ${name}`);
  // A bot that crashed during a job left the flag on in gamelink. No job runs at connect.
  const initJob = await (await req('POST', `${base}/job`, { active: false }, undefined, signal)).json().catch(() => null) as { bootToken?: unknown } | null;
  let pollSeq = 0;
  let bootTokenSetSeq = 0;
  if (typeof initJob?.bootToken === 'string' && initJob.bootToken.length > 0) {
    first.bootToken = initJob.bootToken;
    bootTokenSetSeq = pollSeq;
  }
  let status = first;
  let statusAt = monotonicNow();
  const UNPARSED = Symbol('unparsed');
  let rawStatePayload: { text: string; receivedAt: number } | null = null;
  let cachedState: { state: unknown; at: number } | null | typeof UNPARSED = null;
  let lastStateSeq: number | undefined = undefined;
  let lastStateAt: number | null | undefined = undefined;
  let stored: StoredFrame | null = null;
  // The local intent of the last start or stop call. The polled status replaces it once a status
  // newer than the call arrived, so a restart of gamelink (frames off) shows as off.
  let framesWanted = first.framesActive;
  let framesSetSeq = 0;
  let frameOpsInFlight = 0;
  let jobOpsInFlight = 0;
  let failing = false;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let pollCtrl: AbortController | null = null;
  const closeCtrl = new AbortController();
  let frameOps: Promise<void> = Promise.resolve();

  async function poll(externalSignal?: AbortSignal): Promise<void> {
    if (closed || externalSignal?.aborted) return;
    const ctrl = new AbortController();
    pollCtrl = ctrl;
    const reqSignal = externalSignal ? AbortSignal.any([ctrl.signal, externalSignal]) : ctrl.signal;
    try {
      const seq = ++pollSeq;
      const nextStatus = await (await req('GET', `${base}/status`, undefined, undefined, reqSignal)).json() as StatusBody;
      statusAt = monotonicNow();
      const keepBootToken = seq <= bootTokenSetSeq || jobOpsInFlight > 0;
      status = keepBootToken ? { ...nextStatus, bootToken: status.bootToken } : nextStatus;
      if (seq > framesSetSeq && frameOpsInFlight === 0) framesWanted = status.framesActive;
      const hasStateSeq = typeof status.stateSeq === 'number';
      if (status.stateAt === null) {
        rawStatePayload = null;
        cachedState = null;
        lastStateAt = null;
        if (hasStateSeq) lastStateSeq = status.stateSeq;
      } else if (hasStateSeq ? status.stateSeq !== lastStateSeq : (status.stateAt === undefined || status.stateAt !== lastStateAt)) {
        const text = await (await req('GET', `${base}/state`, undefined, undefined, reqSignal)).text();
        rawStatePayload = { text, receivedAt: Date.now() };
        cachedState = UNPARSED;
        if (hasStateSeq) lastStateSeq = status.stateSeq;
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
  let pendingRefresh = false;
  let queuedPoll: { promise: Promise<void>; resolve: () => void } | null = null;
  const runPoll = (resolveQueued?: () => void): Promise<void> => {
    busy = true;
    return poll().finally(() => {
      busy = false;
      resolveQueued?.();
      if (pendingRefresh && !closed) {
        pendingRefresh = false;
        const next = queuedPoll;
        queuedPoll = null;
        void runPoll(next?.resolve);
      } else if (queuedPoll) {
        const next = queuedPoll;
        queuedPoll = null;
        next.resolve();
      }
    });
  };
  const triggerPoll = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (busy) {
      pendingRefresh = true;
      if (!queuedPoll) {
        let resolve!: () => void;
        const promise = new Promise<void>(r => { resolve = r; });
        queuedPoll = { promise, resolve };
      }
      return queuedPoll.promise;
    }
    return runPoll();
  };
  const timer = setInterval(() => void triggerPoll(), pollMs);

  const stale = () => monotonicNow() - statusAt > staleMs;
  const post = (path: string, body?: unknown, timeoutOverrideMs?: number, reqSig?: AbortSignal) =>
    req('POST', `${base}/${path}`, body ?? {}, timeoutOverrideMs, reqSig);

  const link: GuildLink = {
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
      const ms = Math.min(Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0), WAIT_IDLE_CAP_MS);
      try {
        const r = await (await req('POST', `${base}/idle`, { timeoutMs: ms }, ms + 5_000, closeCtrl.signal)).json() as { idle?: unknown };
        return r.idle === true;
      } catch (err) {
        log(`idle wait failed: ${errText(err)}`);
        return false;
      }
    },
    proxyStatus: (): ProxyStatus => (stale() ? { connected: false, lastError: 'gamelink does not answer', reconnects: status.proxy.reconnects, gateway: status.proxy.gateway } : status.proxy),
    state: () => {
      if (cachedState !== UNPARSED) return cachedState;
      if (!rawStatePayload) {
        cachedState = null;
        return null;
      }
      try {
        const s = JSON.parse(rawStatePayload.text) as { state: unknown; ageMs: number | null };
        cachedState = s.state === null || s.ageMs === null ? null : { state: s.state, at: rawStatePayload.receivedAt - s.ageMs };
      } catch {
        cachedState = null;
      }
      return cachedState;
    },
    latestFrame: () => stored,
    async frame() {
      try {
        return await bytesOf(await req('GET', `${base}/frame`, undefined, undefined, closeCtrl.signal));
      } catch (err) {
        log(`frame failed: ${errText(err)}`);
        return null;
      }
    },
    async chathead() {
      const res = await req('GET', `${base}/chathead`, undefined, undefined, closeCtrl.signal);
      return readChathead((await res.json() as { head: unknown }).head);
    },
    async outfit() {
      const res = await req('GET', `${base}/outfit`, undefined, undefined, closeCtrl.signal);
      return readOutfit((await res.json() as { outfit: unknown }).outfit);
    },
    async quests() {
      const res = await req('GET', `${base}/quests`, undefined, undefined, closeCtrl.signal);
      return readQuestLog((await res.json() as { quests: unknown }).quests);
    },
    async journal(name) {
      const res = await req('POST', `${base}/journal`, { name }, undefined, closeCtrl.signal);
      return readQuestJournal((await res.json() as { journal: unknown }).journal);
    },
    async portrait() {
      try {
        return await bytesOf(await req('GET', `${base}/portrait`, undefined, undefined, closeCtrl.signal));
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
      framesSetSeq = pollSeq;
      frameOpsInFlight++;
      frameOps = frameOps.then(async () => {
        if (closed) return;
        await post('frames/start', {}, undefined, closeCtrl.signal).then(discard).catch(err => {
          if (!closed) log(`frames start failed: ${errText(err)}`);
        });
        framesSetSeq = pollSeq;
      }).finally(() => { frameOpsInFlight--; });
    },
    stopFrames() {
      if (closed) return;
      framesWanted = false;
      framesSetSeq = pollSeq;
      frameOpsInFlight++;
      frameOps = frameOps.then(async () => {
        if (closed) return;
        await post('frames/stop', {}, undefined, closeCtrl.signal).then(discard).catch(err => {
          if (!closed) log(`frames stop failed: ${errText(err)}`);
        });
        framesSetSeq = pollSeq;
      }).finally(() => { frameOpsInFlight--; });
    },
    // The job flag must turn off after a job. Try three times, 1 s apart; then the error goes to
    // the caller.
    async setJobActive(active) {
      if (closed) return;
      jobOpsInFlight++;
      try {
        let last: unknown;
        for (let i = 0; i < (active ? 1 : 3); i++) {
          if (i > 0) await sleep(1_000, closeCtrl.signal);
          if (closed) return;
          try {
            const res = await (await post('job', { active }, undefined, closeCtrl.signal)).json().catch(() => null) as { bootToken?: unknown; jobActions?: unknown } | null;
            if (typeof res?.bootToken === 'string' && res.bootToken.length > 0) {
              bootTokenSetSeq = pollSeq;
              status = { ...status, bootToken: res.bootToken };
              const n = res.jobActions;
              return { bootToken: res.bootToken, ...(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? { jobActions: n } : {}) };
            }
            return;
          } catch (err) {
            if (closed) return;
            last = err;
          }
        }
        throw last;
      } finally {
        jobOpsInFlight--;
      }
    },
    async drawCard<K extends CardKind>(kind: K, data: CardDataMap[K], frame?: Uint8Array | 'latest' | null) {
      const encodedFrame = frame === 'latest'
        ? 'latest'
        : frame
          ? asBuffer(frame).toString('base64')
          : undefined;
      return bytesOf(await post('card', { kind, data, ...(encodedFrame !== undefined ? { frame: encodedFrame } : {}) }, 45_000, closeCtrl.signal));
    },
    async logout() {
      const r = await (await post('logout', {}, 45_000, closeCtrl.signal)).json() as { ok?: unknown };
      return r.ok === true;
    },
    async login() {
      const r = await (await post('login', {}, undefined, closeCtrl.signal)).json() as { ok?: unknown };
      return r.ok === true;
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      clearInterval(timer);
      pollCtrl?.abort();
      closeCtrl.abort();
      closePromise = (async () => {
        await bounded(frameOps, closeTimeoutMs);
        await Promise.all([
          post('job', { active: false }, closeTimeoutMs).then(discard).catch(() => {}),
          post('frames/stop', {}, closeTimeoutMs).then(discard).catch(() => {}),
        ]);
      })();
      return closePromise;
    },
  };
  return { link, refresh: triggerPoll };
}

const MAX_SSE_BUFFER_CHARS = 65_536;

function readWithIdleTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  idleMs: number,
  onTimeout: () => void,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<T>['read']>>> {
  type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<T>['read']>>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<ReadResult>((resolve, reject) => {
    let settled = false;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      reject(new Error('SSE read idle timeout'));
    }, idleMs);
    reader.read().then(
      val => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function startSseLoop(
  opts: ClientOptions,
  refreshes: ReadonlyMap<string, () => Promise<void>>,
  sseCtrl: AbortController,
): Promise<void> {
  const baseBackoffMs = opts.sseBackoffMs ?? 500;
  const connectTimeoutMs = opts.requestTimeoutMs ?? 15_000;
  const idleTimeoutMs = opts.sseIdleTimeoutMs ?? 3 * SSE_KEEPALIVE_MS;
  return (async () => {
    let attempt = 0;
    let connectedBefore = false;
    while (!sseCtrl.signal.aborted) {
      const attemptCtrl = new AbortController();
      // For the connect only: the idle watchdog guards the open stream.
      const connectTimer = setTimeout(() => attemptCtrl.abort(), connectTimeoutMs);
      const reqSignal = AbortSignal.any([sseCtrl.signal, attemptCtrl.signal]);
      try {
        const res = await fetch('http://gamelink/events', {
          unix: opts.socketPath,
          headers: { authorization: `Bearer ${opts.token}` },
          signal: reqSignal,
        } as RequestInit);
        clearTimeout(connectTimer);
        if (res.status === 401 || res.status === 404 || res.status === 405) {
          await res.body?.cancel().catch(() => {});
          return;
        }
        const ct = res.headers.get('content-type') ?? '';
        if (!res.ok || !ct.includes('text/event-stream') || !res.body) {
          await res.body?.cancel().catch(() => {});
        } else {
          attempt = 0;
          // Events of the gap are lost: read the state once and tell the listener.
          if (connectedBefore) {
            for (const [guild, refresh] of refreshes) {
              void refresh().catch(() => {}).then(() => {
                if (sseCtrl.signal.aborted) return;
                for (const type of ['status', 'state']) try { opts.onEvent?.(guild, type); } catch { /* ignore listener error */ }
              });
            }
          }
          connectedBefore = true;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          try {
            while (!sseCtrl.signal.aborted) {
              const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs, () => {
                opts.log?.('gamelink SSE idle watchdog expired; reconnecting');
                attemptCtrl.abort();
              });
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              if (buffer.length > MAX_SSE_BUFFER_CHARS) {
                buffer = '';
                opts.log?.('gamelink SSE buffer exceeded 64 KB; reconnecting');
                break;
              }
              const frames = buffer.split(/\r?\n\r?\n/);
              buffer = frames.pop() ?? '';
              for (const frame of frames) {
                const dataLines: string[] = [];
                for (const line of frame.split(/\r?\n/)) {
                  if (!line.startsWith('data:')) continue;
                  const val = line.slice(5);
                  dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
                }
                if (dataLines.length === 0) continue;
                const raw = dataLines.join('\n').trim();
                if (!raw) continue;
                try {
                  const ev = JSON.parse(raw) as { guild?: unknown; type?: unknown };
                  if (typeof ev.guild === 'string' && typeof ev.type === 'string') {
                    const guild = ev.guild;
                    const type = ev.type;
                    const refresh = refreshes.get(guild);
                    const ready = refresh ? refresh().catch(() => {}) : Promise.resolve();
                    void ready.then(() => {
                      if (sseCtrl.signal.aborted) return;
                      try { opts.onEvent?.(guild, type); } catch { /* ignore listener error */ }
                    });
                  }
                } catch { /* ignore malformed SSE payload */ }
              }
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        }
      } catch {
        if (sseCtrl.signal.aborted) return;
      } finally {
        clearTimeout(connectTimer);
        attemptCtrl.abort();
      }
      if (sseCtrl.signal.aborted) return;
      const capped = Math.min(baseBackoffMs * 2 ** Math.min(attempt, 10), 15_000);
      const delayMs = Math.round(capped * (0.75 + Math.random() * 0.25));
      attempt++;
      await sleep(delayMs, sseCtrl.signal);
    }
  })();
}

export async function connectGameLink(opts: ClientOptions, signal?: AbortSignal): Promise<GameLink> {
  const sig = signal ?? opts.signal;
  if (sig?.aborted) throw new GameLinkError('aborted');
  const req = requester(opts);
  const guilds = new Map<string, GuildLink>();
  const refreshes = new Map<string, () => Promise<void>>();
  try {
    for (const g of opts.guilds) {
      const conn = await connectGuild(opts, g.name, g.account, sig);
      guilds.set(g.name, conn.link);
      refreshes.set(g.name, conn.refresh);
    }
  } catch (err) {
    await Promise.all([...guilds.values()].map(g => g.close()));
    throw err;
  }
  const sseCtrl = new AbortController();
  const sseTask = opts.sse === false ? Promise.resolve() : startSseLoop(opts, refreshes, sseCtrl);
  let closePromise: Promise<void> | null = null;
  return {
    guilds,
    async health() {
      if (sseCtrl.signal.aborted) return null;
      try {
        const res = await req('GET', '/health', undefined, 5_000, sseCtrl.signal);
        return (await res.json()) as GamelinkHealthSnapshot;
      } catch {
        return null;
      }
    },
    close() {
      return (closePromise ??= (() => {
        sseCtrl.abort();
        return Promise.all([
          sseTask.catch(() => {}),
          ...[...guilds.values()].map(g => g.close()),
        ]).then(() => {});
      })());
    },
  };
}
