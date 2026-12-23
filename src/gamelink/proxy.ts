import type { ServerWebSocket } from 'bun';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isPlainObject } from '../shared/runtime';
import { escapeRe } from '../shared/sanitize';
import { sanitizeAction, type ActionPolicy } from './policy';

export interface ProxyOptions {
  upstreamUrl: string;              // gateway WebSocket URL (the relay URL of deriveGatewayUrl)
  // The direct gateway URL to try first. Default: directGatewayUrl(upstreamUrl). null: relay only.
  directUpstreamUrl?: string | null;
  account: string;
  password: string;                 // real game password, used only upstream
  bootToken: string;                // the box sends this in the `password` field of sdk_connect
  listenPort: number;               // 0 picks a free port
  policy: ActionPolicy;
  // The state tap. receivedAtMs: now(), except for the first state message after each sdk_connected,
  // which keeps the gateway's stateReceivedAt when that is a time not after now(). After the handshake
  // that message is normally the gateway's replay of its last one. When no replay comes, it is a live
  // state message and takes the gateway clock, which can run behind this host; later ones take now().
  // No replay comes, for example, after the sdk_connected the gateway sends each time a game tab
  // connects (its first connect or a reconnect), after a handshake while the gateway holds no state
  // message for the account yet, or when the gateway skips the replay under network pressure.
  onState?: (state: unknown, receivedAtMs: number) => void;
  onRawState?: (rawStateJson: string, receivedAtMs: number) => void;
  onStatusChange?: () => void;
  reconnectDelayMs?: () => number;  // default: 11_000 + random 0..5_000
  now?: () => number;
  handshakeTimeoutMs?: number;      // default 5000: a box socket without a valid sdk_connect by then is closed
  // Default 30_000, as the SDK's connectTimeout: above the gateway's own worst case (15 s login-server
  // auth, then up to 1 s outdated-client lookup). A gateway socket without sdk_connected by then is closed.
  upstreamHandshakeTimeoutMs?: number;
  staleMs?: number;                 // default 60_000: a ready gateway socket with live state messages, then no message for this long, is closed
  // Default 30_000: a ready gateway socket with no live state messages (the Account is out of the
  // game, or no live tick came yet) gets a ping after this long without a message or a pong.
  pingMs?: number;
  // Default 15_000: such a socket with no pong and no message this long after its ping is closed.
  // Measured on now(), so a timer that fires early does not close a live socket.
  pongTimeoutMs?: number;
  maxReconnectDelayMs?: number;     // default 300_000: the cap of the backoff after a refused login
  directReprobeMs?: number;         // default 300_000: cooldown before re-probing direct gateway after fallback
  directReprobeReconnects?: number; // default 5: max relay reconnects before re-probing direct gateway
  log?: (line: string) => void;     // one line per event; never holds the password or a raw gateway message
  timers?: ProxyTimers;             // default: the global setTimeout and clearTimeout
  inFlightMaxAgeMs?: number;        // default 120_000: an action with no result after this long no longer counts
  auditLogCooldownMs?: number;      // default 5_000: rate-limit window per audit key
  // Tests only. Default MAX_BOX_CONNECTIONS: with this many box connections open, a new one gets
  // HTTP 429. Bun runs the close handler inside each close() of the proxy, so at most
  // MAX_UNAUTHED_CONNECTIONS + 1 are open at once and only a lower cap reaches the 429 in a test.
  maxBoxConnections?: number;
}

export interface ProxyTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface ProxyStatus {
  connected: boolean;
  lastError: string | null;         // the last gateway problem; null after a successful connect
  reconnects: number;               // count of gateway connect attempts after the first
  gateway: GatewayRoute;            // the route of the current or the next connect
}

export type GatewayRoute = 'direct' | 'relay';

export interface AuditStats {
  authFailures: number;
  policyDenials: Record<string, number>;
  // Box connections refused with HTTP 429, idle unauthenticated ones closed to make room for a
  // newer one, and ones closed for no valid sdk_connect within handshakeTimeoutMs. startProxy
  // always sets them; optional only for older AuditStats sources.
  connectionsRefused?: number;
  connectionsEvicted?: number;
  handshakeTimeouts?: number;
}

export interface ProxyHandle {
  port: number;
  /** On close, return the number of non-passive actions forwarded for this job. */
  setJobActive(active: boolean): number | void;
  rotateBootToken?(): string;
  upstreamConnected(): boolean;
  status(): ProxyStatus;
  auditStats?(): AuditStats;
  // Drops the gateway socket and connects again at once, the direct route first. For SIGUSR1.
  reconnect(): void;
  // Pauses the state-silence stale timer while the game tab is intentionally parked out of the game.
  noteTabOutOfGame?(): void;
  // Actions sent to the gateway whose sdk_action_result has not come yet.
  actionsInFlight(): number;
  // True when no action is in flight, at once or within timeoutMs (capped at WAIT_IDLE_CAP_MS).
  waitIdle(timeoutMs: number): Promise<boolean>;
  stop(): Promise<void>;
}

export const WAIT_IDLE_CAP_MS = 30_000;
const UPSTREAM_HANDSHAKE_TIMEOUT_MS = 30_000;
export const MAX_IN_FLIGHT = 256;
export const MAX_BOX_CONNECTIONS = 16;
export const MAX_UNAUTHED_CONNECTIONS = 4;
const MAX_BOX_MESSAGE_BYTES = 65_536;
export const BOX_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024;
const RELAYED_TYPES: ReadonlySet<string> = new Set(['sdk_state', 'sdk_action_result', 'sdk_info']);

interface BoxData { authed: boolean; handshakeTimer: unknown | null; evicted: boolean; }

// The direct gateway ports of the public servers: vendor/rs-sdk/sdk/index.ts DIRECT_GATEWAYS
// (preferDirectGateway). The direct port negotiates permessage-deflate and skips the relay on the
// tick thread of the game server, so state frames arrive about 6x smaller.
const DIRECT_GATEWAYS: Readonly<Record<string, string>> = {
  'wss://rs-sdk.maxbittker.com/gateway': 'wss://rs-sdk.maxbittker.com:7443',
};

/** The direct gateway URL for a relay URL, or null when the server has none. */
export function directGatewayUrl(relayUrl: string): string | null {
  return Object.hasOwn(DIRECT_GATEWAYS, relayUrl) ? DIRECT_GATEWAYS[relayUrl]! : null;
}

// The gateway tells a replaced controller this text (gateway.ts). The SDK stops its reconnects
// when it reads it, so the box would stay off after the proxy itself was replaced.
const PREEMPT_TEXT = 'another controller connected';
export const PREEMPT_RELAY_TEXT = 'Disconnected: the gateway connection of gamelink was replaced; it reconnects';

export const ACTION_TIMEOUT_MIN_MS = 1_000;
export const ACTION_TIMEOUT_MAX_MS = 60_000;
let nextSynthActionId = 0;

// A string actionId the gateway may log as is (gateway.ts logs it verbatim): the SDK's
// act-<ms>-<base36> form passes; control characters, spaces or above 128 characters do not.
const ACTION_ID_RE = /^[\w.:-]{1,128}$/;

// The fields of sdk_action that the gateway reads (gateway.ts, handler of sdk_action).
// Guarantees a non-empty string actionId so BotOverlay always echoes sdk_action_result and
// inFlight cannot stall waitIdle (any other string id is replaced); clamps finite
// actionTimeoutMs to 1_000..60_000.
export function rebuildAction(
  msg: Record<string, unknown>,
  synthesizeId: () => string = () => `proxy-${++nextSynthActionId}`,
): Record<string, unknown> {
  const rawId = msg.actionId;
  const actionId = typeof rawId === 'string' && ACTION_ID_RE.test(rawId)
    ? rawId
    : typeof rawId === 'number' && Number.isFinite(rawId)
      ? String(rawId)
      : synthesizeId();
  const out: Record<string, unknown> = { type: 'sdk_action', action: sanitizeAction(msg.action), actionId };
  if (typeof msg.actionTimeoutMs === 'number' && Number.isFinite(msg.actionTimeoutMs)) {
    out.actionTimeoutMs = Math.min(ACTION_TIMEOUT_MAX_MS, Math.max(ACTION_TIMEOUT_MIN_MS, Math.round(msg.actionTimeoutMs)));
  }
  return out;
}

/** After this many failed tries in a row the gateway is down: wait longer, and log one line for each try. */
const OUTAGE_AFTER_TRIES = 4;
/** The longest wait in an outage, as a multiple of the normal wait (about one minute). */
const OUTAGE_DELAY_FACTOR = 4;

export const defaultReconnectDelayMs = (random: () => number = Math.random) => 11_000 + Math.floor(random() * 5_001);

export const sha256Digest = (s: string): Buffer => createHash('sha256').update(s).digest();

export function tokenDigestEquals(given: string, expectedDigest: Buffer): boolean {
  return timingSafeEqual(sha256Digest(given), expectedDigest);
}

function tokenEquals(given: string, expected: string): boolean {
  return tokenDigestEquals(given, sha256Digest(expected));
}

/** Sends to the box. A droppable message (state) is dropped while the box has more than
 *  BOX_BUFFER_LIMIT_BYTES unsent. Returns false when the message was not queued. */
export function sendLimited(ws: { send(text: string): number; getBufferedAmount(): number }, text: string, droppable: boolean): boolean {
  try {
    if (droppable && ws.getBufferedAmount() > BOX_BUFFER_LIMIT_BYTES) return false;
    return ws.send(text) !== 0;
  } catch {
    return false;
  }
}

function errorText(v: unknown, password: string): string {
  let t = typeof v === 'string' ? v : 'unknown error';
  if (password.length >= 4) t = t.replace(new RegExp(escapeRe(password), 'gi'), '[redacted]');
  return t.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isPlainObject(v) ? v : null;
  } catch {
    return null;
  }
}

function skipWs(s: string, i: number): number {
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) i++;
    else break;
  }
  return i;
}

function scanJsonStringEnd(s: string, startQuote: number): { end: number; escaped: boolean } | null {
  let i = startQuote + 1;
  let escaped = false;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c < 0x20) return null;
    if (c === 92) { // '\\'
      if (i + 1 >= s.length) return null;
      escaped = true;
      i += 2;
      continue;
    }
    if (c === 34) return { end: i + 1, escaped };
    i++;
  }
  return null;
}

function scanJsonValueEnd(s: string, start: number): number | null {
  if (start >= s.length) return null;
  const first = s.charCodeAt(start);
  if (first === 34) return scanJsonStringEnd(s, start)?.end ?? null;
  if (first === 123 || first === 91) { // '{' or '['
    const stack: number[] = [first === 123 ? 125 : 93];
    let i = start + 1;
    while (i < s.length && stack.length > 0) {
      const c = s.charCodeAt(i);
      if (c === 34) {
        const str = scanJsonStringEnd(s, i);
        if (!str) return null;
        i = str.end;
        continue;
      }
      if (c === 123) stack.push(125);
      else if (c === 91) stack.push(93);
      else if (c === 125 || c === 93) {
        if (stack.pop() !== c) return null;
      }
      i++;
    }
    return stack.length === 0 ? i : null;
  }
  let i = start;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 44 || c === 125 || c === 32 || c === 9 || c === 10 || c === 13) break;
    i++;
  }
  if (i === start) return null;
  const lit = s.slice(start, i);
  if (lit === 'true' || lit === 'false' || lit === 'null' || JSON_NUMBER_RE.test(lit)) return i;
  return null;
}

/** Extracts the raw JSON value slice of `"state"` from a top-level `sdk_state` JSON object
 *  without recursively parsing or allocating nested state objects. */
export function extractRawSdkState(text: string): string | null {
  return scanSdkState(text)?.state ?? null;
}

// The raw `state` slice and the raw `stateReceivedAt` slice (null when absent) of a top-level
// `sdk_state` JSON object, or null when the text is not one.
function scanSdkState(text: string): { state: string; receivedAt: string | null } | null {
  let i = skipWs(text, 0);
  if (text.charCodeAt(i) !== 123) return null; // '{'
  i = skipWs(text, i + 1);
  if (text.charCodeAt(i) === 125) return null; // empty object
  let sawSdkState = false;
  let stateStart = -1;
  let stateEnd = -1;
  let receivedAt: string | null = null;
  let closed = false;
  while (i < text.length) {
    if (text.charCodeAt(i) !== 34) return null;
    const keyRes = scanJsonStringEnd(text, i);
    if (!keyRes) return null;
    let key: string;
    if (keyRes.escaped) {
      try {
        key = JSON.parse(text.slice(i, keyRes.end)) as string;
      } catch {
        return null;
      }
    } else {
      key = text.slice(i + 1, keyRes.end - 1);
    }
    i = skipWs(text, keyRes.end);
    if (text.charCodeAt(i) !== 58) return null; // ':'
    i = skipWs(text, i + 1);
    const valEnd = scanJsonValueEnd(text, i);
    if (valEnd === null) return null;
    if (key === 'type') {
      const rawType = text.slice(i, valEnd);
      if (rawType === '"sdk_state"') {
        sawSdkState = true;
      } else if (rawType.startsWith('"') && rawType.includes('\\')) {
        try {
          if (JSON.parse(rawType) !== 'sdk_state') return null;
          sawSdkState = true;
        } catch {
          return null;
        }
      } else {
        return null;
      }
    } else if (key === 'state') {
      stateStart = i;
      stateEnd = valEnd;
    } else if (key === 'stateReceivedAt') {
      receivedAt = text.slice(i, valEnd);
    }
    i = skipWs(text, valEnd);
    const sep = text.charCodeAt(i);
    if (sep === 44) { // ','
      i = skipWs(text, i + 1);
      continue;
    }
    if (sep === 125) { // '}'
      i = skipWs(text, i + 1);
      if (i !== text.length) return null;
      closed = true;
      break;
    }
    return null;
  }
  return closed && sawSdkState && stateStart !== -1 ? { state: text.slice(stateStart, stateEnd), receivedAt } : null;
}

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

// The time to tap the first state message after each sdk_connected with: the gateway's stateReceivedAt
// when it is a positive finite number not after nowMs, else nowMs. After the handshake that message is
// normally the gateway's replay of its last one, which can be minutes old (gateway.ts); it must not look
// just received. When no replay comes, it is a live state message dated by the gateway clock. That
// happens, for example, after the sdk_connected the gateway sends each time a game tab connects (its
// first connect or a reconnect), after a handshake while the gateway holds no state message for the
// account yet, or when the gateway skips the replay under network pressure.
function tapTimeMs(stateReceivedAt: unknown, nowMs: number): number {
  return typeof stateReceivedAt === 'number' && Number.isFinite(stateReceivedAt) && stateReceivedAt > 0 && stateReceivedAt <= nowMs
    ? stateReceivedAt
    : nowMs;
}

export function createAuditLimiter(
  cooldownMs: number,
  now: () => number,
  emit: (line: string) => void,
): (key: string, format: (suppressed: number) => string) => void {
  const seen = new Map<string, { lastAt: number; suppressed: number }>();
  return (key, format) => {
    const t = now();
    const cur = seen.get(key);
    if (!cur || t - cur.lastAt >= cooldownMs) {
      const sup = cur?.suppressed ?? 0;
      if (seen.size >= 64 && !cur) seen.clear();
      seen.set(key, { lastAt: t, suppressed: 0 });
      emit(format(sup));
    } else {
      cur.suppressed++;
    }
  };
}

export async function startProxy(opts: ProxyOptions): Promise<ProxyHandle> {
  const now = opts.now ?? Date.now;
  const reconnectDelayMs = opts.reconnectDelayMs ?? (() => defaultReconnectDelayMs());
  const directUrl = opts.directUpstreamUrl === undefined ? directGatewayUrl(opts.upstreamUrl) : opts.directUpstreamUrl;
  const directReprobeMs = opts.directReprobeMs ?? 300_000;
  const directReprobeReconnects = opts.directReprobeReconnects ?? 5;
  let useDirect = directUrl !== null;
  let directFailedAt = 0;
  let relayConnectsSinceFallback = 0;
  const route = (): GatewayRoute => (useDirect ? 'direct' : 'relay');
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 5_000;
  const upstreamHandshakeTimeoutMs = opts.upstreamHandshakeTimeoutMs ?? UPSTREAM_HANDSHAKE_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? 60_000;
  const pingMs = opts.pingMs ?? 30_000;
  const pongTimeoutMs = opts.pongTimeoutMs ?? 15_000;
  const maxReconnectDelayMs = opts.maxReconnectDelayMs ?? 300_000;
  const maxBoxConnections = opts.maxBoxConnections ?? MAX_BOX_CONNECTIONS;
  const log = (line: string) => { try { opts.log?.(`gamelink proxy: ${line}`); } catch { /* a failing log must not stop the proxy */ } };
  const notifyStatus = () => { try { opts.onStatusChange?.(); } catch { /* ignore listener errors */ } };
  const auditLog = createAuditLimiter(opts.auditLogCooldownMs ?? 5_000, now, log);
  const suffix = (sup: number) => (sup > 0 ? `, suppressed=${sup}` : ''); // of an audit line
  const timers: ProxyTimers = opts.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>) };

  let stopped = false;
  let jobActive = false;
  let jobActions = 0;
  const passive = new Set(['none', 'wait', 'scanNearbyLocs', 'scanGroundItems', 'searchGE']);
  let currentBootToken = opts.bootToken;
  let upstream: WebSocket | null = null;
  let upstreamReady = false;
  let pauseStaleWatch: (() => void) | null = null;
  let reconnectTimer: unknown = null;
  let upstreamTimer: unknown = null;         // the handshake timeout, then the ping or the stale timer
  let refusals = 0;                          // consecutive refused logins
  let failedTries = 0;                       // consecutive tries that ended before sdk_connected, refusals not counted
  const outage = () => failedTries >= OUTAGE_AFTER_TRIES;
  let lastError: string | null = null;
  let attempts = 0;
  let lastConnected: string | null = null;   // last upstream sdk_connected, as received
  let box: ServerWebSocket<BoxData> | null = null;
  let openBoxConnections = 0;
  let unauthedConnections = 0;               // upgraded and not yet authenticated, opened or not
  const unauthedSockets = new Set<ServerWebSocket<BoxData>>(); // the opened ones, oldest first
  let authFailures = 0;
  let connectionsRefused = 0;
  let connectionsEvicted = 0;
  let handshakeTimeouts = 0;
  const policyDenials: Record<string, number> = {};
  const inFlightMaxAgeMs = opts.inFlightMaxAgeMs ?? 120_000;
  const inFlight = new Map<string, number[]>(); // action key -> FIFO times sent
  const idleWaiters = new Set<() => void>();
  const hasActionId = (id: unknown): id is string | number =>
    (typeof id === 'string' && id.length > 0) || (typeof id === 'number' && id !== 0 && Number.isFinite(id));
  const actionKey = (id: string | number) => `${typeof id}:${id}`;
  const rawInFlightCount = () => {
    let total = 0;
    for (const list of inFlight.values()) total += list.length;
    return total;
  };
  const pruneInFlight = () => {
    const oldest = now() - inFlightMaxAgeMs;
    for (const [k, list] of inFlight) {
      while (list.length > 0 && list[0]! < oldest) list.shift();
      if (list.length === 0) inFlight.delete(k);
    }
  };
  const countInFlight = () => {
    pruneInFlight();
    return rawInFlightCount();
  };
  const clearInFlight = () => {
    inFlight.clear();
  };
  // The box client waits up to 60 s for each result. Tell it at once that none can come. The action can
  // have reached the game, so the message must not invite a blind retry.
  const failInFlight = () => {
    const keys = [...inFlight.keys()];
    clearInFlight();
    for (const key of keys) {
      const id = key.slice(key.indexOf(':') + 1);
      sendToBox(JSON.stringify({
        type: 'sdk_action_result',
        actionId: key.startsWith('number:') ? Number(id) : id,
        result: { success: false, message: 'The connection to the game was lost. The action may or may not have run: read the state before you try again.', reason: 'disconnected' },
      }));
    }
  };
  const notifyIdle = () => {
    if (countInFlight() > 0) return;
    for (const w of [...idleWaiters]) w();
  };
  const evictOldestInFlight = () => {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [k, list] of inFlight) {
      if (list.length > 0 && list[0]! < oldestAt) {
        oldestAt = list[0]!;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      const list = inFlight.get(oldestKey)!;
      list.shift();
      if (list.length === 0) inFlight.delete(oldestKey);
    }
  };
  const trackAction = (id: unknown) => {
    if (!hasActionId(id)) return;
    if (rawInFlightCount() >= MAX_IN_FLIGHT) pruneInFlight();
    while (rawInFlightCount() >= MAX_IN_FLIGHT) evictOldestInFlight();
    const key = actionKey(id);
    let list = inFlight.get(key);
    if (!list) {
      list = [];
      inFlight.set(key, list);
    }
    list.push(now());
  };
  const completeAction = (id: unknown): boolean => {
    if (!hasActionId(id)) return false;
    const key = actionKey(id);
    const list = inFlight.get(key);
    if (!list || list.length === 0) return false;
    list.shift();
    if (list.length === 0) inFlight.delete(key);
    return true;
  };

  let droppingState = false;
  const sendToBox = (text: string, droppable = false) => {
    if (!box || !box.data.authed) return;
    const sent = sendLimited(box, text, droppable);
    if (droppable && sent === droppingState) {
      droppingState = !sent;
      log(sent ? 'box buffer drained, state relay resumed' : `box has more than ${BOX_BUFFER_LIMIT_BYTES} bytes unsent, dropping state`);
    }
  };

  const clearUpstreamTimer = () => { if (upstreamTimer !== null) { timers.clearTimeout(upstreamTimer); upstreamTimer = null; } };
  const setUpstreamTimer = (ms: number, fn: () => void) => {
    clearUpstreamTimer();
    upstreamTimer = timers.setTimeout(() => { upstreamTimer = null; fn(); }, ms);
  };
  const armUpstreamTimer = (ws: WebSocket, ms: number, reason: string) => setUpstreamTimer(ms, () => dropUpstream(ws, reason, false));

  const scheduleReconnect = (refused: boolean) => {
    if (stopped || reconnectTimer !== null) return;
    refusals = refused ? refusals + 1 : 0;
    const base = reconnectDelayMs();
    const factor = refused ? 2 ** (refusals - 1) : Math.min(2 ** Math.max(0, failedTries - OUTAGE_AFTER_TRIES), OUTAGE_DELAY_FACTOR);
    const delay = factor === 1 ? base : Math.min(base * factor, maxReconnectDelayMs);
    log(outage() && !refused
      ? `no gateway after ${failedTries} tries (${lastError}): reconnect to the gateway in ${delay} ms`
      : `reconnect to the gateway in ${delay} ms`);
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      if (!useDirect && directUrl !== null && !refused) {
        relayConnectsSinceFallback++;
        if (now() - directFailedAt >= directReprobeMs || relayConnectsSinceFallback >= directReprobeReconnects) {
          useDirect = true;
          relayConnectsSinceFallback = 0;
          if (!outage()) log('re-probing direct gateway');
        }
      }
      connectUpstream();
    }, delay);
  };

  // Forgets the socket at once, so a half-open socket whose close never completes cannot block the reconnect.
  function dropUpstream(ws: WebSocket, reason: string, refused: boolean) {
    if (upstream !== ws) return;
    const wasReady = upstreamReady;
    upstream = null;
    upstreamReady = false;
    pauseStaleWatch = null;
    lastConnected = null;
    clearUpstreamTimer();
    lastError = reason;
    // No result comes for an action that was sent on this socket.
    failInFlight();
    notifyIdle();
    notifyStatus();
    const fallBack = useDirect && !wasReady && !refused && !stopped;
    // A try that falls back to the relay is not over yet.
    failedTries = wasReady || refused ? 0 : fallBack ? failedTries : failedTries + 1;
    if (!outage()) log(reason);
    try { ws.close(); } catch { /* already closed */ }
    if (fallBack) {
      // The direct port did not answer: fall back to the relay at once.
      useDirect = false;
      directFailedAt = now();
      relayConnectsSinceFallback = 0;
      if (!outage()) log('the direct gateway did not connect; using the relay gateway');
      connectUpstream();
      return;
    }
    scheduleReconnect(refused);
  }

  function connectUpstream() {
    if (stopped || upstream) return;
    if (attempts++ > 0 && !outage()) log('connecting to the gateway again');
    const ws = new WebSocket(useDirect && directUrl !== null ? directUrl : opts.upstreamUrl);
    upstream = ws;
    upstreamReady = false;
    let wsError: string | null = null;
    // The gateway has no heartbeat: it sends a state message only per game tick, so it is silent
    // while the account is out of the game. Right after the sdk_connected of a handshake it normally
    // replays the last state message once (only when it holds one). So staleMs applies only from the
    // second state message on this socket (by then live ticks flow, replay or not) until "Bot
    // disconnected". Until then the socket is pinged instead (the gateway, and the relay in front
    // of it, answer each ping), so a half-open socket is found in or out of the game.
    let stateMessages = 0;
    let staleWatch = false;
    let lastMessageAt = 0;
    let pingSentAt: number | null = null;      // the now() of the unanswered ping, or null
    // Whether the next state message is the first state message after an sdk_connected. Only that one
    // keeps the gateway's stateReceivedAt (tapTimeMs: when it is not after now()). After the handshake
    // it is normally the replay; when no replay comes (tapTimeMs names examples), it is a live state
    // message. The state messages after it take now(), so a gateway clock that runs behind this host
    // makes at most that one look stale.
    let replayNext = false;
    const stateTapTime = (stateReceivedAt: unknown): number => {
      const t = now();
      if (!replayNext) return t;
      replayNext = false;
      return tapTimeMs(stateReceivedAt, t);
    };
    const onStaleTimer = () => {
      if (upstream !== ws || !upstreamReady || !staleWatch) return;
      const t = now();
      const waited = t - lastMessageAt;
      if (waited >= staleMs) {
        dropUpstream(ws, `no message from the gateway for ${staleMs} ms`, false);
        return;
      }
      if (waited < 0) lastMessageAt = t;       // the clock went back: count from now
      setUpstreamTimer(waited < 0 ? staleMs : staleMs - waited, onStaleTimer);
    };
    const armStale = () => {
      lastMessageAt = now();
      setUpstreamTimer(staleMs, onStaleTimer);
    };
    const onPingTimer = () => {
      const t = now();
      if (pingSentAt === null) {
        // Bun's client WebSocket has ping(); the DOM type of the global WebSocket does not.
        try { (ws as unknown as Bun.WebSocket).ping(); } catch { dropUpstream(ws, 'the gateway connection closed before a ping', false); return; }
        pingSentAt = t;
        setUpstreamTimer(pongTimeoutMs, onPingTimer);
        return;
      }
      const waited = t - pingSentAt;
      if (waited >= pongTimeoutMs) {
        dropUpstream(ws, `no pong from the gateway within ${pongTimeoutMs} ms`, false);
        return;
      }
      if (waited < 0) pingSentAt = t;          // the clock went back: count from now
      setUpstreamTimer(waited < 0 ? pongTimeoutMs : pongTimeoutMs - waited, onPingTimer);
    };
    // The next ping waits pingMs.
    const armPing = () => {
      pingSentAt = null;
      setUpstreamTimer(pingMs, onPingTimer);
    };
    // A message records lastMessageAt for the lazy stale timer or restarts the ping wait; a pong or a ping only the ping wait,
    // so staleMs still closes a socket on which live state messages stopped.
    const noteMessage = () => {
      if (upstream !== ws || !upstreamReady) return;
      if (staleWatch) lastMessageAt = now();
      else armPing();
    };
    const noteControlFrame = () => {
      if (upstream === ws && upstreamReady && !staleWatch) armPing();
    };
    const noteStateMessage = () => {
      if (!upstreamReady || staleWatch || ++stateMessages < 2) return;
      staleWatch = true;
      pingSentAt = null;
      armStale();
    };
    pauseStaleWatch = () => {
      if (upstream !== ws || !upstreamReady) return;
      staleWatch = false;
      stateMessages = 0;
      armPing();
    };
    armUpstreamTimer(ws, upstreamHandshakeTimeoutMs, `no sdk_connected from the gateway within ${upstreamHandshakeTimeoutMs} ms`);

    ws.onopen = () => {
      if (upstream !== ws) return;
      try {
        ws.send(JSON.stringify({ type: 'sdk_connect', username: opts.account, password: opts.password, mode: 'control', clientId: 'gamelink-proxy' }));
      } catch {
        dropUpstream(ws, 'the gateway connection closed before sdk_connect', false);
      }
    };
    ws.addEventListener('pong', noteControlFrame);
    ws.addEventListener('ping', noteControlFrame);
    ws.onmessage = event => {
      if (upstream !== ws) return;
      noteMessage();
      if (typeof event.data !== 'string') return;
      const text = event.data;
      if (upstreamReady && !opts.onState && opts.onRawState && text.includes('"sdk_state"')) {
        const scanned = scanSdkState(text);
        if (scanned !== null) {
          noteStateMessage();
          const sentAt = scanned.receivedAt !== null && JSON_NUMBER_RE.test(scanned.receivedAt) ? Number(scanned.receivedAt) : null;
          const at = stateTapTime(sentAt);
          try { opts.onRawState(scanned.state, at); } catch { /* a failing tap must not stop the relay */ }
          sendToBox(text, true);
          return;
        }
      }
      const msg = parseObject(text);
      if (!msg) return;
      if (msg.type === 'sdk_connected') {
        if (!upstreamReady) {
          upstreamReady = true;
          refusals = 0;
          lastError = null;
          log(`connected to the gateway (${route()})${outage() ? ` after ${failedTries} failed tries` : ''}`);
          failedTries = 0;
          armPing();                           // ends the handshake timeout; staleMs waits for live state
          notifyStatus();
        } else {
          // A subsequent sdk_connected while already ready means the bot reconnected;
          // no sdk_action_result can arrive for actions sent before it.
          failInFlight();
          notifyIdle();
        }
        replayNext = true;
        lastConnected = text;
        sendToBox(text);
        return;
      }
      if (msg.type === 'sdk_error') {
        // An answer to the proxy's own sdk_connect is a refused login. It never reaches the box.
        if (upstreamReady) {
          const isPreempt = typeof msg.error === 'string' && msg.error.includes(PREEMPT_TEXT);
          const isBotDisconnected = typeof msg.error === 'string' && msg.error.includes('Bot disconnected');
          // The gateway also answers a refused action with sdk_error and its actionId
          // (gateway.ts: "Bot not connected"). That action is no longer in flight.
          // When the bot itself drops ("Bot disconnected"), no actionId is sent: clear all inFlight.
          const id = msg.actionId;
          if (isBotDisconnected) {
            failInFlight();
            notifyIdle();
            // No game tab feeds the gateway now: silence is normal until live state flows again,
            // and pings check the socket meanwhile.
            staleWatch = false;
            stateMessages = 0;
            armPing();
          } else if (hasActionId(id)) {
            if (completeAction(id)) notifyIdle();
          }
          if (isPreempt) {
            sendToBox(JSON.stringify({ ...msg, error: PREEMPT_RELAY_TEXT }));
          } else sendToBox(text);
        } else dropUpstream(ws, `the gateway refused the login: ${errorText(msg.error, opts.password)}`, true);
        return;
      }
      if (!upstreamReady || !RELAYED_TYPES.has(msg.type as string)) return;
      if (msg.type === 'sdk_action_result' && completeAction(msg.actionId)) notifyIdle();
      if (msg.type === 'sdk_state') {
        noteStateMessage();
        const at = stateTapTime(msg.stateReceivedAt);
        if (opts.onRawState) {
          const rawState = extractRawSdkState(text) ?? JSON.stringify(msg.state) ?? 'null';
          try { opts.onRawState(rawState, at); } catch { /* a failing tap must not stop the relay */ }
        }
        if (opts.onState) {
          try { opts.onState(msg.state, at); } catch { /* a failing tap must not stop the relay */ }
        }
      }
      sendToBox(text, msg.type === 'sdk_state');
    };
    ws.onerror = event => {
      if (upstream !== ws) return;
      const ev = event as { message?: unknown; error?: unknown };
      const raw = typeof ev.message === 'string' && ev.message.length > 0
        ? ev.message
        : ev.error instanceof Error
          ? ev.error.message
          : typeof ev.error === 'string' && ev.error.length > 0
            ? ev.error
            : null;
      if (raw !== null) {
        const redacted = errorText(raw, opts.password);
        wsError = redacted;
        lastError = redacted;
      }
    };
    ws.onclose = () => dropUpstream(ws, wsError ? `the gateway connection closed: ${wsError}` : 'the gateway connection closed', false);
  }

  const safeBoxSend = (ws: ServerWebSocket<BoxData>, text: string): boolean => {
    try {
      ws.send(text);
      return true;
    } catch {
      return false;
    }
  };

  const handleBoxMessage = (ws: ServerWebSocket<BoxData>, raw: string | Buffer) => {
    if (ws.data.evicted) return;
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_BOX_MESSAGE_BYTES) { try { ws.close(); } catch {} return; }
    const msg = parseObject(raw);
    if (!msg) { try { ws.close(); } catch {} return; }

    if (!ws.data.authed) {
      const ok = msg.type === 'sdk_connect'
        && typeof msg.password === 'string' && tokenEquals(msg.password, currentBootToken)
        && msg.username === opts.account;
      if (!ok) {
        authFailures++;
        auditLog('auth:unauthorized', sup => `audit: box auth failed (reason=unauthorized${suffix(sup)})`);
        safeBoxSend(ws, JSON.stringify({ type: 'sdk_error', error: 'unauthorized' }));
        try { ws.close(); } catch {}
        return;
      }
      clearHandshakeTimer(ws);
      ws.data.authed = true;
      unauthedSockets.delete(ws);
      unauthedConnections = Math.max(0, unauthedConnections - 1);
      const old = box;
      box = ws;
      droppingState = false;
      if (old && old !== ws) { try { old.close(); } catch {} }
      // While the gateway connection is not ready, the box waits: the SDK treats any sdk_error in
      // its handshake as final, but waits up to its connectTimeout (30 s) for sdk_connected. The
      // first sdk_connected from the gateway reaches the box through sendToBox.
      if (upstreamReady && lastConnected !== null && !safeBoxSend(ws, lastConnected)) { try { ws.close(); } catch {} }
      return;
    }

    if (ws !== box || msg.type !== 'sdk_action') return;
    // The gateway check comes first: the policy counts each chat action that it allows, and an
    // action that cannot go out must not use up the chat limit.
    if (!upstream || !upstreamReady || upstream.readyState !== WebSocket.OPEN) {
      safeBoxSend(ws, JSON.stringify({ type: 'sdk_action_result', actionId: msg.actionId, result: { success: false, message: 'upstream not connected' } }));
      return;
    }
    const verdict = opts.policy.check(msg.action, { jobActive, nowMs: now() });
    if (verdict.allow) {
      const rebuilt = rebuildAction(msg);
      try {
        upstream.send(JSON.stringify(rebuilt));
        if (!passive.has((rebuilt.action as { type: string }).type)) jobActions++;
        trackAction(rebuilt.actionId);
      } catch {
        safeBoxSend(ws, JSON.stringify({ type: 'sdk_action_result', actionId: msg.actionId, result: { success: false, message: 'upstream not connected' } }));
      }
      return;
    }
    policyDenials[verdict.reason] = (policyDenials[verdict.reason] ?? 0) + 1;
    const rawType = typeof (msg.action as { type?: unknown } | null)?.type === 'string'
      ? (msg.action as { type: string }).type
      : '';
    const safeType = /^[A-Za-z0-9_]{1,32}$/.test(rawType) ? rawType : 'unknown';
    auditLog(`policy:${verdict.reason}`, sup => `audit: action denied (reason=${verdict.reason}, type=${safeType}${sup > 0 ? `, suppressed=${sup}` : ''})`);
    safeBoxSend(ws, JSON.stringify({ type: 'sdk_action_result', actionId: msg.actionId, result: { success: false, message: `blocked by policy: ${verdict.reason}` } }));
  };

  const clearHandshakeTimer = (ws: ServerWebSocket<BoxData>) => {
    if (ws.data.handshakeTimer !== null) { timers.clearTimeout(ws.data.handshakeTimer); ws.data.handshakeTimer = null; }
  };

  // A box sends sdk_connect as soon as its socket opens, so at the unauthenticated cap a newcomer
  // closes the oldest idle socket instead of being refused: sockets held open without a token no
  // longer lock the box out. A peer that keeps opening sockets can still race the box between its
  // open and its sdk_connect (docs/security.md).
  const evictOldestUnauthed = () => {
    const oldest = unauthedSockets.values().next().value;
    if (oldest === undefined) return;
    unauthedSockets.delete(oldest);
    oldest.data.evicted = true;
    clearHandshakeTimer(oldest);
    unauthedConnections = Math.max(0, unauthedConnections - 1);
    connectionsEvicted++;
    auditLog('conn:evicted', sup => `audit: idle unauthenticated box connection evicted (reason=unauthed_cap${suffix(sup)})`);
    try { oldest.close(); } catch { /* already closed */ }
  };

  const server = Bun.serve<BoxData>({
    hostname: '127.0.0.1',
    port: opts.listenPort,
    fetch(req, srv) {
      if (req.headers.get('origin') !== null) return new Response('forbidden', { status: 403 });
      const unauthedFull = unauthedConnections >= MAX_UNAUTHED_CONNECTIONS;
      if (openBoxConnections >= maxBoxConnections || (unauthedFull && unauthedSockets.size === 0)) {
        connectionsRefused++;
        auditLog('conn:refused', sup => `audit: box connection refused (reason=too_many_connections${suffix(sup)})`);
        return new Response('too many connections', { status: 429 });
      }
      if (srv.upgrade(req, { data: { authed: false, handshakeTimer: null, evicted: false } })) {
        // Evicts only after a real upgrade, so a plain HTTP request cannot close an idle socket.
        if (unauthedFull) evictOldestUnauthed();
        openBoxConnections++;
        unauthedConnections++;
        return undefined;
      }
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_BOX_MESSAGE_BYTES,
      // A hard cap above the state drop limit: action results still pass the drop limit, but a box
      // that never reads is closed before its buffer grows without bound.
      backpressureLimit: 2 * BOX_BUFFER_LIMIT_BYTES,
      closeOnBackpressureLimit: true,
      open(ws) {
        unauthedSockets.add(ws);
        ws.data.handshakeTimer = timers.setTimeout(() => {
          ws.data.handshakeTimer = null;
          if (ws.data.authed || ws.data.evicted) return;
          handshakeTimeouts++;
          auditLog('conn:handshake_timeout', sup => `audit: box connection closed (reason=no_sdk_connect${suffix(sup)})`);
          try { ws.close(); } catch {}
        }, handshakeTimeoutMs);
      },
      message: handleBoxMessage,
      close(ws) {
        clearHandshakeTimer(ws);
        openBoxConnections = Math.max(0, openBoxConnections - 1);
        unauthedSockets.delete(ws);
        if (!ws.data.authed && !ws.data.evicted) unauthedConnections = Math.max(0, unauthedConnections - 1);
        // The job flag stays: the SDK in the box reconnects by itself during a job. The job runner
        // turns the flag off when the job ends.
        if (box === ws) { box = null; droppingState = false; }
      },
    },
  });

  connectUpstream();

  return {
    port: server.port as number,
    setJobActive(active) {
      if (jobActive !== active) {
        if (active) jobActions = 0;
        jobActive = active;
        notifyStatus();
      }
      // The client may retry a close when the reply was lost.
      if (!active) return jobActions;
    },
    rotateBootToken() {
      currentBootToken = randomBytes(24).toString('base64url');
      if (!jobActive && box) {
        const old = box;
        box = null;
        droppingState = false;
        try { old.close(); } catch { /* already closed */ }
      }
      return currentBootToken;
    },
    upstreamConnected: () => upstreamReady && upstream?.readyState === WebSocket.OPEN,
    actionsInFlight: countInFlight,
    waitIdle(timeoutMs) {
      if (countInFlight() === 0) return Promise.resolve(true);
      const ms = Math.min(Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0), WAIT_IDLE_CAP_MS);
      return new Promise<boolean>(resolve => {
        let timer: unknown = null;
        const done = (idle: boolean) => {
          idleWaiters.delete(waiter);
          if (timer !== null) timers.clearTimeout(timer);
          resolve(idle);
        };
        const waiter = () => done(true);
        idleWaiters.add(waiter);
        timer = timers.setTimeout(() => { timer = null; done(countInFlight() === 0); }, ms);
      });
    },
    status: () => ({ connected: upstreamReady && upstream?.readyState === WebSocket.OPEN, lastError, reconnects: Math.max(0, attempts - 1), gateway: route() }),
    auditStats: () => ({ authFailures, policyDenials: { ...policyDenials }, connectionsRefused, connectionsEvicted, handshakeTimeouts }),
    reconnect() {
      if (stopped) return;
      if (reconnectTimer !== null) { timers.clearTimeout(reconnectTimer); reconnectTimer = null; }
      useDirect = directUrl !== null;
      refusals = 0;
      failedTries = 0;
      lastConnected = null;
      const ws = upstream;
      if (ws) {
        const wasReady = upstreamReady;
        upstream = null;
        upstreamReady = false;
        pauseStaleWatch = null;
        clearUpstreamTimer();
        failInFlight();
        notifyIdle();
        if (wasReady) notifyStatus();
        try { ws.close(); } catch { /* already closed */ }
      }
      log('reconnect to the gateway requested');
      connectUpstream();
    },
    noteTabOutOfGame() {
      pauseStaleWatch?.();
    },
    async stop() {
      stopped = true;
      if (reconnectTimer !== null) { timers.clearTimeout(reconnectTimer); reconnectTimer = null; }
      clearUpstreamTimer();
      const ws = upstream;
      upstream = null;
      upstreamReady = false;
      try { ws?.close(); } catch { /* already closed */ }
      clearInFlight();
      notifyIdle();
      // Not awaited: on Bun 1.3.14 (Windows) the promise never settles after the server closed a
      // WebSocket itself. The listener and all connections close synchronously.
      void server.stop(true);
    },
  };
}
