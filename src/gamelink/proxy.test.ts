import type { ServerWebSocket } from 'bun';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { connect as netConnect, createServer as netCreateServer, type AddressInfo, type Socket } from 'node:net';
import { startFakeGateway, type FakeGateway } from '../testing/fake-gateway';
import { createActionPolicy } from './policy';
import { BOX_BUFFER_LIMIT_BYTES, MAX_BOX_CONNECTIONS, MAX_IN_FLIGHT, MAX_UNAUTHED_CONNECTIONS, PREEMPT_RELAY_TEXT, defaultReconnectDelayMs, directGatewayUrl, extractRawSdkState, rebuildAction, sendLimited, startProxy, type ProxyHandle, type ProxyTimers } from './proxy';

const UPSTREAM_CONNECT = { type: 'sdk_connect', username: 'abc123', password: 'real-pw', mode: 'control', clientId: 'gamelink-proxy' };

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await Bun.sleep(5);
  }
}

interface SetupOptions {
  onState?: (s: unknown, t: number) => void;
  // Set alone (no onState), it selects the raw state fast path that link.ts uses in production.
  onRawState?: (json: string, t: number) => void;
  reconnectDelayMs?: () => number;
  handshakeTimeoutMs?: number;
  rejectPassword?: boolean;
  rejectError?: string;
  silent?: boolean;
  upstreamHandshakeTimeoutMs?: number;
  staleMs?: number;
  maxReconnectDelayMs?: number;
  directReprobeMs?: number;
  directReprobeReconnects?: number;
  now?: () => number;
  log?: (line: string) => void;
  onStatusChange?: () => void;
  timers?: ProxyTimers;
  maxBoxConnections?: number;
  // Called with the fake gateway URL: the relay and the direct URL of the proxy.
  urls?: (gwUrl: string) => { upstreamUrl: string; directUpstreamUrl: string | null };
}

async function setup(o: SetupOptions = {}): Promise<{ gw: FakeGateway; proxy: ProxyHandle }> {
  const gw = await startFakeGateway({ rejectPassword: o.rejectPassword, rejectError: o.rejectError, silent: o.silent });
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({
    ...(o.urls ? o.urls(gw.url) : { upstreamUrl: gw.url }), account: 'abc123', password: 'real-pw', bootToken: 'tok',
    listenPort: 0, policy: createActionPolicy(), onState: o.onState, onRawState: o.onRawState,
    reconnectDelayMs: o.reconnectDelayMs ?? (() => 20), handshakeTimeoutMs: o.handshakeTimeoutMs,
    upstreamHandshakeTimeoutMs: o.upstreamHandshakeTimeoutMs, staleMs: o.staleMs,
    maxReconnectDelayMs: o.maxReconnectDelayMs, directReprobeMs: o.directReprobeMs,
    directReprobeReconnects: o.directReprobeReconnects, now: o.now, log: o.log, onStatusChange: o.onStatusChange, timers: o.timers,
    maxBoxConnections: o.maxBoxConnections,
  });
  cleanups.push(() => proxy.stop());
  if (o.rejectPassword || o.silent) await waitFor(() => gw.connectCount >= 1);
  else await waitFor(() => proxy.upstreamConnected());
  return { gw, proxy };
}

interface Box { ws: WebSocket; msgs: any[]; closed: Promise<void>; isClosed: () => boolean; }

function openBox(port: number): Box {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const msgs: any[] = [];
  let done = false;
  ws.onmessage = e => msgs.push(JSON.parse(String(e.data)));
  const closed = new Promise<void>(r => { ws.onclose = () => { done = true; r(); }; });
  cleanups.push(() => { if (!done) ws.close(); });
  return { ws, msgs, closed, isClosed: () => done };
}

// Opens a box socket and sends its sdk_connect, without waiting for the answer.
async function sendBoxConnect(port: number, password = 'tok', username = 'abc123'): Promise<Box> {
  const box = openBox(port);
  await new Promise<void>((res, rej) => { box.ws.onopen = () => res(); box.ws.onerror = () => rej(new Error('box error')); });
  box.ws.send(JSON.stringify({ type: 'sdk_connect', username, password, clientId: 'box', mode: 'control' }));
  return box;
}

async function connectBox(port: number, password = 'tok', username = 'abc123'): Promise<Box> {
  const box = await sendBoxConnect(port, password, username);
  await waitFor(() => box.msgs.length > 0 || box.isClosed());
  return box;
}

const action = (type: string, actionId = 'a1') => ({
  type: 'sdk_action',
  username: 'abc123',
  actionId,
  action: type === 'walkTo' ? { type, x: 3200, z: 3200 } : { type },
  actionTimeoutMs: 1000,
});

test('sends the real password upstream exactly once', async () => {
  const { gw } = await setup();
  expect(gw.received[0]).toEqual(UPSTREAM_CONNECT);
  expect(gw.connectCount).toBe(1);
});

test('answers the box locally and never forwards its sdk_connect', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  expect(box.msgs[0]).toEqual({ type: 'sdk_connected', success: true, mode: 'control', otherControllers: 0, maxMessageLength: 80 });
  expect(gw.connectCount).toBe(1);
  expect(gw.received.length).toBe(1);
});

test('a box reconnect does not cause a second upstream connect', async () => {
  const { gw, proxy } = await setup();
  const first = await connectBox(proxy.port);
  first.ws.close();
  await first.closed;
  const second = await connectBox(proxy.port);
  expect(second.msgs[0].type).toBe('sdk_connected');
  expect(gw.connectCount).toBe(1);
});

test('a wrong token gets sdk_error and a closed socket', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port, 'wrong');
  await box.closed;
  expect(box.msgs).toEqual([{ type: 'sdk_error', error: 'unauthorized' }]);
  expect(gw.received.length).toBe(1);
});

test('a wrong account name gets sdk_error', async () => {
  const { proxy } = await setup();
  const box = await connectBox(proxy.port, 'tok', 'someone-else');
  await box.closed;
  expect(box.msgs).toEqual([{ type: 'sdk_error', error: 'unauthorized' }]);
});

test('an upgrade with an Origin header gets 403', async () => {
  const { proxy } = await setup();
  const response = await new Promise<string>((resolve, reject) => {
    const sock = netConnect(proxy.port, '127.0.0.1', () => {
      sock.write([
        'GET / HTTP/1.1', `Host: 127.0.0.1:${proxy.port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13',
        'Origin: https://rs-sdk.maxbittker.com', '', '',
      ].join('\r\n'));
    });
    let buf = '';
    sock.on('data', d => { buf += d.toString(); if (buf.includes('\r\n')) { sock.destroy(); resolve(buf); } });
    sock.on('error', reject);
  });
  expect(response.startsWith('HTTP/1.1 403')).toBe(true);
});

test('relays state to the box and to the tap', async () => {
  const taps: unknown[] = [];
  const { gw, proxy } = await setup({ onState: s => taps.push(s) });
  const box = await connectBox(proxy.port);
  gw.send({ type: 'sdk_state', state: { tick: 1 } });
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1]).toEqual({ type: 'sdk_state', state: { tick: 1 } });
  expect(taps).toEqual([{ tick: 1 }]);
});

test('forwards an allowed action unchanged while a job runs', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  const msg = { ...action('walkTo'), action: { type: 'walkTo', x: 3200, z: 3200 } };
  box.ws.send(JSON.stringify(msg));
  await waitFor(() => gw.received.length > 1);
  // Only the fields that the gateway reads: the action itself is unchanged.
  expect(gw.received[1]).toEqual({ type: 'sdk_action', actionId: 'a1', action: { type: 'walkTo', x: 3200, z: 3200 }, actionTimeoutMs: 1000 });
  box.ws.send(JSON.stringify(action('none', 'nothing')));
  await waitFor(() => gw.received.length === 3);
  expect(proxy.setJobActive(false)).toBe(1);
});

test('rebuildAction keeps type, action, valid actionId (including finite numbers) and clamped actionTimeoutMs only', () => {
  expect(rebuildAction({ type: 'sdk_action', username: 'other', actionId: 'act-1', action: { type: 'walkTo' }, actionTimeoutMs: 5, extra: { big: 1 } }))
    .toEqual({ type: 'sdk_action', actionId: 'act-1', action: { type: 'walkTo' }, actionTimeoutMs: 1_000 });
  expect(rebuildAction({ type: 'sdk_action', actionId: 'act-2', action: { type: 'walkTo' }, actionTimeoutMs: 120_000 }))
    .toEqual({ type: 'sdk_action', actionId: 'act-2', action: { type: 'walkTo' }, actionTimeoutMs: 60_000 });
  expect(rebuildAction({ type: 'sdk_action', actionId: 7, action: { type: 'say' }, actionTimeoutMs: 'bad' }, () => 'synth-1'))
    .toEqual({ type: 'sdk_action', actionId: '7', action: { type: 'say' } });
  expect(rebuildAction({ type: 'sdk_action', actionId: Number.NaN, action: { type: 'say' } }, () => 'synth-2'))
    .toEqual({ type: 'sdk_action', actionId: 'synth-2', action: { type: 'say' } });
  expect(rebuildAction({ type: 'sdk_action', actionId: '   ', action: { type: 'say' }, actionTimeoutMs: Number.NaN }, () => 'synth-3'))
    .toEqual({ type: 'sdk_action', actionId: 'synth-3', action: { type: 'say' } });
  expect(rebuildAction({ type: 'sdk_action', action: { type: 'say' }, actionTimeoutMs: Number.NaN }, () => 'synth-4'))
    .toEqual({ type: 'sdk_action', actionId: 'synth-4', action: { type: 'say' } });
});

test('an actionId with control characters or above 128 characters is replaced before the gateway; SDK ids pass unchanged', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  const sdkId = 'act-1733140000000-k3j9x2';      // the SDK's act-<ms>-<base36> form
  const bad = ['a\nb', 'act-1\r\n[Gateway] [abc123] SDK action: walkTo (forged)', 'x'.repeat(129), 'a b', 'a\u2028b'];
  for (const id of [sdkId, 'x'.repeat(128), ...bad]) box.ws.send(JSON.stringify(action('walkTo', id)));
  await waitFor(() => gw.received.length >= 1 + 2 + bad.length);
  const ids = gw.received.slice(1).map(m => m.actionId as string);
  expect(ids.slice(0, 2)).toEqual([sdkId, 'x'.repeat(128)]);
  for (const id of ids.slice(2)) expect(id).toMatch(/^proxy-\d+$/);
  // The result of the SDK action still matches and ends it in flight.
  gw.send({ type: 'sdk_action_result', actionId: sdkId, result: { success: true, message: 'ok' } });
  await waitFor(() => proxy.actionsInFlight() === 1 + bad.length);
  expect(rebuildAction({ actionId: 'a\nb', action: { type: 'wait' } }, () => 'synth-5').actionId).toBe('synth-5');
});

test('F-001: rebuildAction strips arbitrary nested keys and __proto__ from msg.action and reconstructs guard cleanly', () => {
  const parsed = JSON.parse('{"type":"sdk_action","actionId":"s1","action":{"type":"walkTo","x":3200,"z":3200,"running":true,"evil":{"nested":1},"componentId":2458,"__proto__":{"polluted":true}}}');
  const rebuilt = rebuildAction(parsed);
  expect(rebuilt).toEqual({
    type: 'sdk_action',
    actionId: 's1',
    action: { type: 'walkTo', x: 3200, z: 3200, running: true },
  });
  expect(Object.hasOwn(rebuilt.action as object, '__proto__')).toBe(false);
  expect(Object.hasOwn(rebuilt.action as object, 'evil')).toBe(false);
  expect(Object.hasOwn(rebuilt.action as object, 'componentId')).toBe(false);

  const dialog = JSON.parse('{"type":"sdk_action","actionId":"s2","action":{"type":"clickDialogOption","optionIndex":1,"guard":{"pageId":"p:1","componentId":4900,"extra":9,"__proto__":{"x":1}},"junk":"no"}}');
  const rebuiltDialog = rebuildAction(dialog);
  expect(rebuiltDialog).toEqual({
    type: 'sdk_action',
    actionId: 's2',
    action: { type: 'clickDialogOption', optionIndex: 1, guard: { pageId: 'p:1', componentId: 4900 } },
  });
  expect(Object.hasOwn((rebuiltDialog.action as { guard: object }).guard, 'extra')).toBe(false);
  expect(Object.hasOwn((rebuiltDialog.action as { guard: object }).guard, '__proto__')).toBe(false);
});

test('F-001: proxy denies malformed walkTo missing coordinates and strips extra fields on allowed actions', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify({ type: 'sdk_action', actionId: 'bad-walk', action: { type: 'walkTo' } }));
  await waitFor(() => box.msgs.some(m => m.actionId === 'bad-walk'));
  expect(box.msgs.find(m => m.actionId === 'bad-walk')).toEqual({
    type: 'sdk_action_result',
    actionId: 'bad-walk',
    result: { success: false, message: 'blocked by policy: malformed' },
  });

  box.ws.send(JSON.stringify({
    type: 'sdk_action',
    actionId: 'ok-walk',
    action: { type: 'walkTo', x: 3200, z: 3200, unexpectedNested: { a: 1 } },
  }));
  await waitFor(() => gw.received.some(m => m.actionId === 'ok-walk'));
  expect(gw.received.find(m => m.actionId === 'ok-walk')).toEqual({
    type: 'sdk_action',
    actionId: 'ok-walk',
    action: { type: 'walkTo', x: 3200, z: 3200 },
  });
});

test('maps the gateway pre-emption text, so the box SDK keeps its reconnects', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  gw.send({ type: 'sdk_error', error: 'Disconnected: another controller connected' });
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1]).toEqual({ type: 'sdk_error', error: PREEMPT_RELAY_TEXT });
  expect(PREEMPT_RELAY_TEXT.includes('another controller connected')).toBe(false);
});

test('the job flag stays on across a box reconnect, and only setJobActive turns it off', async () => {
  const { gw, proxy } = await setup();
  const first = await connectBox(proxy.port);
  proxy.setJobActive(true);
  first.ws.close();
  await first.closed;
  await Bun.sleep(20);
  // The SDK in the box reconnects by itself during a job: its actions still pass.
  const second = await connectBox(proxy.port);
  second.ws.send(JSON.stringify(action('walkTo', 'r1')));
  await waitFor(() => gw.received.some(m => m.type === 'sdk_action'));
  proxy.setJobActive(false);
  second.ws.send(JSON.stringify(action('walkTo', 'r2')));
  await waitFor(() => second.msgs.some(m => m.type === 'sdk_action_result'));
  expect(second.msgs.find(m => m.type === 'sdk_action_result').result.message).toStartWith('blocked by policy');
  expect(gw.received.filter(m => m.type === 'sdk_action')).toHaveLength(1);
});

test('the default reconnect delay is 11 to 16 s', () => {
  expect(defaultReconnectDelayMs(() => 0)).toBe(11_000);
  expect(defaultReconnectDelayMs(() => 0.999999)).toBe(16_000);
  for (let i = 0; i < 200; i++) {
    const d = defaultReconnectDelayMs();
    expect(d).toBeGreaterThanOrEqual(11_000);
    expect(d).toBeLessThanOrEqual(16_000);
  }
});

test('directGatewayUrl maps the demo relay URL to its direct port, and nothing else', () => {
  expect(directGatewayUrl('wss://rs-sdk.maxbittker.com/gateway')).toBe('wss://rs-sdk.maxbittker.com:7443');
  expect(directGatewayUrl('ws://localhost:7780')).toBeNull();
});

test('connects to the direct gateway first and reports it', async () => {
  const lines: string[] = [];
  const { gw, proxy } = await setup({ urls: u => ({ upstreamUrl: 'ws://127.0.0.1:1', directUpstreamUrl: u }), log: l => lines.push(l) });
  expect(proxy.status()).toMatchObject({ connected: true, gateway: 'direct' });
  expect(gw.connectCount).toBe(1);
  expect(lines).toContain('gamelink proxy: connected to the gateway (direct)');
});

test('falls back to the relay gateway after a failed direct connect', async () => {
  const lines: string[] = [];
  const { gw, proxy } = await setup({ urls: u => ({ upstreamUrl: u, directUpstreamUrl: 'ws://127.0.0.1:1' }), log: l => lines.push(l), reconnectDelayMs: () => 60_000 });
  expect(proxy.status()).toMatchObject({ connected: true, gateway: 'relay' });
  expect(gw.connectCount).toBe(1);
  expect(lines).toContain('gamelink proxy: the direct gateway did not connect; using the relay gateway');
  expect(lines).toContain('gamelink proxy: connected to the gateway (relay)');
});

test('reconnect() drops the gateway socket, notifies status change, and connects again at once', async () => {
  const states: boolean[] = [];
  let proxy!: ProxyHandle;
  const setupRes = await setup({ reconnectDelayMs: () => 60_000, onStatusChange: () => { if (proxy) states.push(proxy.status().connected); } });
  const gw = setupRes.gw;
  proxy = setupRes.proxy;
  const box = await connectBox(proxy.port);
  states.length = 0;
  proxy.reconnect();
  expect(states).toEqual([false]);
  await waitFor(() => gw.connectCount === 2 && proxy.upstreamConnected());
  expect(states).toEqual([false, true]);
  expect(proxy.status()).toMatchObject({ connected: true, reconnects: 1, gateway: 'relay' });
  expect(box.isClosed()).toBe(false);
});

test('blocks interactPlayer and answers the box', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify(action('interactPlayer', 'x9')));
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1]).toEqual({ type: 'sdk_action_result', actionId: 'x9', result: { success: false, message: 'blocked by policy: blocked_type' } });
  expect(gw.received.length).toBe(1);
});

test('blocks every action while no job runs', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  box.ws.send(JSON.stringify(action('walkTo')));
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1].result.success).toBe(false);
  expect(box.msgs[1].result.message.endsWith('no_job')).toBe(true);
  expect(gw.received.length).toBe(1);
});

test('drops sdk_screenshot_request', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify({ type: 'sdk_screenshot_request', username: 'abc123', screenshotId: 's1' }));
  // A later allowed action proves the proxy handled the screenshot request first and dropped it.
  box.ws.send(JSON.stringify(action('wait', 'a2')));
  await waitFor(() => gw.received.length > 1);
  expect(gw.received.slice(1).map(m => m.type)).toEqual(['sdk_action']);
  expect(box.msgs.length).toBe(1);
});

test('closes the box on invalid JSON and keeps upstream', async () => {
  const { proxy } = await setup();
  const box = await connectBox(proxy.port);
  box.ws.send('{not json');
  await box.closed;
  expect(proxy.upstreamConnected()).toBe(true);
});

test('closes the box on a message larger than 65536 bytes', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify({ ...action('say'), action: { type: 'say', message: 'x'.repeat(65_536) } }));
  await box.closed;
  expect(gw.received.length).toBe(1);
  expect(proxy.upstreamConnected()).toBe(true);
});

test('a second box replaces the first', async () => {
  const { gw, proxy } = await setup();
  const first = await connectBox(proxy.port);
  const second = await connectBox(proxy.port);
  await first.closed;
  expect(second.msgs[0].type).toBe('sdk_connected');
  expect(second.isClosed()).toBe(false);
  expect(gw.connectCount).toBe(1);
});

test('an action in flight ends at once as disconnected when the gateway drops, on reconnect() and when the game client leaves', async () => {
  for (const cut of ['drop', 'reconnect', 'client'] as const) {
    const { gw, proxy } = await setup();
    const box = await connectBox(proxy.port);
    proxy.setJobActive(true);
    box.ws.send(JSON.stringify(action('walkTo', 'walk-7')));
    await waitFor(() => proxy.actionsInFlight() === 1);
    if (cut === 'drop') gw.dropConnection();
    else if (cut === 'reconnect') proxy.reconnect();
    else gw.send({ type: 'sdk_error', error: 'Bot disconnected' });
    await waitFor(() => box.msgs.some(m => m.type === 'sdk_action_result'));
    const results = box.msgs.filter(m => m.type === 'sdk_action_result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ actionId: 'walk-7', result: { success: false, reason: 'disconnected' } });
    expect(results[0].result.message).toContain('may or may not have run');
    expect(proxy.actionsInFlight()).toBe(0);
  }
});

test('reconnects upstream after a drop and keeps the box open', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  gw.dropConnection();
  await waitFor(() => gw.received.length > 1);
  expect(gw.connectCount).toBe(2);
  expect(gw.received[1]).toEqual(UPSTREAM_CONNECT);
  expect(box.ws.readyState).toBe(WebSocket.OPEN);
});

test('the real password never reaches the box', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  gw.send({ type: 'sdk_info', message: 'hello', maxMessageLength: 80 });
  gw.send({ type: 'sdk_state', state: { tick: 2 } });
  box.ws.send(JSON.stringify(action('interactPlayer')));
  await waitFor(() => box.msgs.length >= 4);
  for (const m of box.msgs) expect(JSON.stringify(m)).not.toContain('real-pw');
});

test('relays a re-sent sdk_connected to the box and stores it', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  const resent = { type: 'sdk_connected', success: true, maxMessageLength: 120 };
  gw.send(resent);
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1]).toEqual(resent);
  box.ws.close();
  await box.closed;
  const next = await connectBox(proxy.port);
  expect(next.msgs[0]).toEqual(resent);
});

test('relays an upstream sdk_error after the handshake', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  const err = { type: 'sdk_error', actionId: 'a1', error: 'Bot not connected' };
  gw.send(err);
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1]).toEqual(err);
  expect(proxy.upstreamConnected()).toBe(true);
  expect(box.isClosed()).toBe(false);
});

test('answers an allowed action while upstream is down and does not queue it', async () => {
  const { gw, proxy } = await setup({ reconnectDelayMs: () => 150 });
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  gw.dropConnection();
  await waitFor(() => !proxy.upstreamConnected());
  box.ws.send(JSON.stringify(action('walkTo', 'd1')));
  await waitFor(() => box.msgs.length > 1);
  expect(box.msgs[1]).toEqual({ type: 'sdk_action_result', actionId: 'd1', result: { success: false, message: 'upstream not connected' } });
  await waitFor(() => proxy.upstreamConnected());
  await Bun.sleep(30);
  expect(gw.connectCount).toBe(2);
  expect(gw.received.filter(m => m.type === 'sdk_action')).toEqual([]);
});

test('a chat action refused while upstream is down does not use up the chat limit', async () => {
  const { gw, proxy } = await setup({ reconnectDelayMs: () => 150 });
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  gw.dropConnection();
  await waitFor(() => !proxy.upstreamConnected());
  const say = (id: string) => ({ type: 'sdk_action', username: 'abc123', actionId: id, action: { type: 'say', message: 'hi' }, actionTimeoutMs: 1000 });
  for (let i = 0; i < 6; i++) box.ws.send(JSON.stringify(say(`d${i}`)));
  await waitFor(() => box.msgs.length > 6);
  expect(box.msgs.slice(1).every(m => m.result.message === 'upstream not connected')).toBe(true);
  await waitFor(() => proxy.upstreamConnected());
  await Bun.sleep(30);
  box.ws.send(JSON.stringify(say('after')));
  await waitFor(() => gw.received.some(m => m.type === 'sdk_action' && m.actionId === 'after'));
});

test('closes a box socket that sends no sdk_connect within the handshake timeout', async () => {
  const { proxy } = await setup({ handshakeTimeoutMs: 30 });
  const box = openBox(proxy.port);
  await box.closed;
  expect(box.msgs).toEqual([]);
});

test('an authenticated box stays open past the handshake timeout', async () => {
  const { proxy } = await setup({ handshakeTimeoutMs: 30 });
  const box = await connectBox(proxy.port);
  await Bun.sleep(100);
  expect(box.ws.readyState).toBe(WebSocket.OPEN);
});

test('an upstream sdk_error on the handshake backs off and never reaches the box', async () => {
  const t0 = performance.now();
  const { gw, proxy } = await setup({ rejectPassword: true, reconnectDelayMs: () => 50 });
  // The delays double: 50, 100, 200 ms. So attempt n starts 50 * (2^(n-1) - 1) ms after the first
  // attempt or later. The limit follows the time that passed (plus 5 ms for timer precision),
  // because a sleep is longer with the test files in parallel. A tight loop would make hundreds.
  const mostAttempts = () => 1 + Math.floor(Math.log2((performance.now() - t0 + 5) / 50 + 1));
  expect(proxy.upstreamConnected()).toBe(false);
  await waitFor(() => gw.connectCount >= 1);
  await Bun.sleep(20);
  const early = gw.connectCount;
  expect(early).toBeLessThanOrEqual(mostAttempts());
  // The box authenticates and waits for the gateway: the refused login never reaches it.
  const box = await sendBoxConnect(proxy.port);
  await Bun.sleep(250);
  expect(box.msgs).toEqual([]);
  expect(box.isClosed()).toBe(false);
  // 3 or 4 attempts after ~300 ms on an idle machine.
  await waitFor(() => gw.connectCount >= 2);
  const late = gw.connectCount;
  expect(late).toBeLessThanOrEqual(mostAttempts());
  expect(proxy.upstreamConnected()).toBe(false);
});

const delaysIn = (lines: string[]) =>
  lines.map(l => /reconnect to the gateway in (\d+) ms/.exec(l)?.[1]).filter((d): d is string => d !== undefined).map(Number);

test('a refused login doubles the delay up to the cap, logs the error text, and a connect resets it', async () => {
  const lines: string[] = [];
  const { gw, proxy } = await setup({ rejectPassword: true, reconnectDelayMs: () => 10, maxReconnectDelayMs: 40, log: l => lines.push(l) });
  await waitFor(() => gw.connectCount >= 5);
  expect(delaysIn(lines).slice(0, 4)).toEqual([10, 20, 40, 40]);
  expect(lines).toContain('gamelink proxy: the gateway refused the login: Invalid credentials');
  expect(proxy.status()).toMatchObject({ connected: false, lastError: 'the gateway refused the login: Invalid credentials' });
  expect(proxy.status().reconnects).toBeGreaterThanOrEqual(4);

  gw.rejectPassword = false;
  await waitFor(() => proxy.upstreamConnected());
  expect(proxy.status().lastError).toBeNull();
  lines.length = 0;
  gw.dropConnection();
  await waitFor(() => delaysIn(lines).length > 0);
  expect(delaysIn(lines)[0]).toBe(10);
  for (const l of lines) expect(l).not.toContain('real-pw');
});

test('a gateway outage slows the retries, logs one line for each try, and a connect ends it', async () => {
  const lines: string[] = [];
  const gw = await startFakeGateway({ down: true });
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({
    upstreamUrl: gw.url, directUpstreamUrl: 'ws://127.0.0.1:1', account: 'abc123', password: 'real-pw', bootToken: 'tok',
    listenPort: 0, policy: createActionPolicy(), reconnectDelayMs: () => 20, log: l => lines.push(l),
  });
  cleanups.push(() => proxy.stop());
  await waitFor(() => delaysIn(lines).length >= 8, 5_000);
  // The fourth failed try starts the outage. The wait then doubles twice and stays there.
  expect(delaysIn(lines).slice(0, 8)).toEqual([20, 20, 20, 20, 40, 80, 80, 80]);
  const from = lines.findIndex(l => l.includes('no gateway after 4 tries ('));
  expect(from).toBeGreaterThan(0);
  expect(lines.slice(from).every(l => /no gateway after \d+ tries \(.+\): reconnect to the gateway in \d+ ms$/.test(l))).toBe(true);

  // An operator reconnect starts again at the normal wait.
  lines.length = 0;
  proxy.reconnect();
  await waitFor(() => delaysIn(lines).length >= 1);
  expect(delaysIn(lines)[0]).toBe(20);
  await waitFor(() => delaysIn(lines).length >= 5, 5_000);
  gw.down = false;
  await waitFor(() => proxy.upstreamConnected(), 5_000);
  expect(lines.at(-1)).toMatch(/connected to the gateway \(relay\) after \d+ failed tries$/);
  lines.length = 0;
  gw.dropConnection();
  await waitFor(() => delaysIn(lines).length >= 1);
  expect(delaysIn(lines)[0]).toBe(20);
});

test('the log redacts the password in a gateway error text', async () => {
  const lines: string[] = [];
  const { proxy } = await setup({ rejectPassword: true, rejectError: 'bad password real-pw\nline2', log: l => lines.push(l) });
  await waitFor(() => proxy.status().lastError !== null);
  expect(proxy.status().lastError).toBe('the gateway refused the login: bad password [redacted] line2');
  for (const l of lines) expect(l).not.toContain('real-pw');
});

test('passwords shorter than 4 chars do not mangle gateway error text', async () => {
  const gw = await startFakeGateway({ rejectPassword: true, rejectError: 'unexpected proxy error' });
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({
    upstreamUrl: gw.url, account: 'abc123', password: 'x', bootToken: 'tok',
    listenPort: 0, policy: createActionPolicy(), reconnectDelayMs: () => 60_000,
  });
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.status().lastError !== null);
  expect(proxy.status().lastError).toBe('the gateway refused the login: unexpected proxy error');
});

test('closes a gateway socket that gives no sdk_connected within the handshake timeout and reconnects', async () => {
  const { gw, proxy } = await setup({ silent: true, upstreamHandshakeTimeoutMs: 30, reconnectDelayMs: () => 20 });
  await waitFor(() => gw.connectCount >= 2);
  expect(proxy.status()).toMatchObject({ connected: false, lastError: 'no sdk_connected from the gateway within 30 ms' });
  expect(proxy.status().reconnects).toBeGreaterThanOrEqual(1);
  gw.silent = false;
  await waitFor(() => proxy.upstreamConnected());
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null });
});

function fakeTimers() {
  let next = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  const armed: number[] = [];
  const timers: ProxyTimers = {
    setTimeout(fn, ms) { const id = next++; pending.set(id, { fn, ms }); armed.push(ms); return id; },
    clearTimeout(id) { pending.delete(id as number); },
  };
  const fire = (ms: number) => {
    for (const [id, t] of [...pending]) if (t.ms === ms) { pending.delete(id); t.fn(); }
  };
  return { timers, armed, fire, has: (ms: number) => [...pending.values()].some(t => t.ms === ms) };
}

// Timers on a virtual clock: advance(ms) runs every timer due by then, in due order.
function fakeClock() {
  let t = 0;
  let next = 1;
  const pending = new Map<number, { fn: () => void; due: number }>();
  const timers: ProxyTimers = {
    setTimeout(fn, ms) { const id = next++; pending.set(id, { fn, due: t + ms }); return id; },
    clearTimeout(id) { pending.delete(id as number); },
  };
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      let first: [number, { fn: () => void; due: number }] | null = null;
      for (const e of pending) if (e[1].due <= end && (first === null || e[1].due < first[1].due)) first = e;
      if (first === null) break;
      pending.delete(first[0]);
      t = first[1].due;
      first[1].fn();
    }
    t = end;
  };
  // now: the virtual time, for opts.now. dues: the due times of the pending timers.
  return { timers, advance, now: () => t, dues: () => [...pending.values()].map(p => p.due) };
}

// A TCP relay in front of the fake gateway. blackhole() drops every byte, both ways, on the
// sockets open at the time, and sends no FIN: the network path of a half-open gateway socket.
async function startTcpRelay() {
  let targetPort = 0;
  const pairs = new Set<{ a: Socket; b: Socket; dead: boolean }>();
  const server = netCreateServer(a => {
    const b = netConnect(targetPort, '127.0.0.1');
    const pair = { a, b, dead: false };
    pairs.add(pair);
    a.on('data', d => { if (!pair.dead) b.write(d); });
    b.on('data', d => { if (!pair.dead) a.write(d); });
    const end = () => { pairs.delete(pair); a.destroy(); b.destroy(); };
    for (const s of [a, b]) { s.on('close', end); s.on('error', end); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => {
    for (const p of pairs) { p.a.destroy(); p.b.destroy(); }
    server.close();
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    // For SetupOptions.urls: the proxy dials the relay, which dials the fake gateway.
    urls: (gwUrl: string) => { targetPort = Number(new URL(gwUrl).port); return { upstreamUrl: url, directUpstreamUrl: null }; },
    blackhole() { for (const p of pairs) p.dead = true; },
  };
}

test('a gateway that answers sdk_connect after a slow but valid login connects on the default handshake timeout', async () => {
  const clock = fakeClock();
  const { gw, proxy } = await setup({ silent: true, timers: clock.timers });
  // The gateway bounds its own login-server auth at 15 s, then may look up an outdated client
  // for up to 1 s (gateway.ts authenticateSDK, lookupOutdatedClient).
  clock.advance(16_000);
  gw.send({ type: 'sdk_connected', success: true, mode: 'control', otherControllers: 0, maxMessageLength: 80 });
  await waitFor(() => proxy.upstreamConnected());
  expect(gw.connectCount).toBe(1);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 0 });
});

test('a ready gateway that replays the last state message and then stays silent keeps its connection', async () => {
  const clock = fakeClock();
  const taps: unknown[] = [];
  const { gw, proxy } = await setup({ timers: clock.timers, onState: s => taps.push(s) });
  // After the sdk_connected of a handshake the gateway replays the last state message once when it
  // holds one (gateway.ts). While the account is out of the game (after /logout, a refused login) no
  // game tick makes a new one.
  gw.send({ type: 'sdk_state', state: { tick: 4242, inGame: true } });
  await waitFor(() => taps.length === 1);
  clock.advance(3 * 60_000);                     // three times the default staleMs
  await Bun.sleep(50);
  expect(gw.connectCount).toBe(1);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 0 });
});

test('a ready gateway socket with no message for staleMs after live state messages is closed and reconnected', async () => {
  const clock = fakeClock();
  const { gw, proxy } = await setup({ timers: clock.timers, now: clock.now, reconnectDelayMs: () => 20 });
  expect(clock.dues()).toEqual([30_000]);        // no live state message yet: ping only
  gw.send({ type: 'sdk_state', state: { tick: 1 } });   // the replay of the last state message
  gw.send({ type: 'sdk_state', state: { tick: 2 } });   // a live game tick
  await waitFor(() => clock.dues().includes(60_000));   // the default staleMs
  clock.advance(20_000);
  gw.send({ type: 'sdk_state', state: { tick: 3 } });
  await Bun.sleep(10);
  // Lazy stale timer stays armed at 60_000 and re-arms for the remaining 20_000 ms (no per-tick churn).
  expect(clock.dues()).toEqual([60_000]);
  clock.advance(40_000);
  expect(proxy.upstreamConnected()).toBe(true);
  expect(clock.dues()).toEqual([80_000]);
  clock.advance(20_000);
  expect(proxy.status()).toMatchObject({ connected: false, lastError: 'no message from the gateway for 60000 ms' });
  clock.advance(20);
  await waitFor(() => proxy.upstreamConnected());
  expect(gw.connectCount).toBe(2);
  expect(proxy.status().reconnects).toBe(1);
});

// The gateway sends nothing while the Account is out of the game, so only a ping finds a socket
// whose network path died without a FIN in that time (staleMs needs live state messages).
test('a gateway socket that goes half-open while the Account is out of the game is closed after a missed pong and reconnected', async () => {
  const clock = fakeClock();
  const relay = await startTcpRelay();
  const taps: unknown[] = [];
  const { gw, proxy } = await setup({ timers: clock.timers, now: clock.now, reconnectDelayMs: () => 20, onState: s => taps.push(s), urls: relay.urls });
  gw.send({ type: 'sdk_state', state: { tick: 4242 } });   // the replay of the last state message; no game tick follows
  await waitFor(() => taps.length === 1);
  relay.blackhole();
  clock.advance(30_000);                                   // the default pingMs: a ping goes out and is lost
  clock.advance(15_000);                                   // the default pongTimeoutMs
  expect(proxy.status()).toMatchObject({ connected: false, lastError: 'no pong from the gateway within 15000 ms' });
  clock.advance(20);
  await waitFor(() => proxy.upstreamConnected());
  expect(gw.connectCount).toBe(2);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 1 });
});

test('an idle Account whose gateway answers each ping keeps its gateway connection while no state messages flow', async () => {
  const clock = fakeClock();
  const relay = await startTcpRelay();
  const taps: unknown[] = [];
  const { gw, proxy } = await setup({ timers: clock.timers, now: clock.now, onState: s => taps.push(s), urls: relay.urls });
  gw.send({ type: 'sdk_state', state: { tick: 4242 } });   // the replay of the last state message; no game tick follows
  await waitFor(() => taps.length === 1);
  for (let i = 0; i < 10; i++) {                           // five minutes, five times the default staleMs
    clock.advance(30_000);                                 // a ping goes out; its pong deadline is armed
    await waitFor(() => clock.dues().includes(clock.now() + 30_000));   // the pong came: the next ping is armed
  }
  expect(gw.connectCount).toBe(1);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 0 });
});

// The Gateway replays a state message after sdk_connected only when it holds one (gateway.ts): after a
// Gateway restart, before the game tab first connects, or under network pressure, no state message
// comes at all. sdk_connected must end the handshake timeout and start the pings by itself.
test('a ready gateway that sends no state message at all keeps its connection', async () => {
  const clock = fakeClock();
  const relay = await startTcpRelay();
  const { gw, proxy } = await setup({ timers: clock.timers, now: clock.now, urls: relay.urls });
  expect(clock.dues()).toEqual([30_000]);                 // the default pingMs: the first ping is armed
  for (let i = 0; i < 6; i++) {                            // three minutes, three times the default staleMs
    clock.advance(30_000);                                 // a ping goes out; its pong deadline is armed
    await waitFor(() => clock.dues().includes(clock.now() + 30_000) || !proxy.upstreamConnected());
    expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 0 });
  }
  expect(gw.connectCount).toBe(1);
});

test('a ready gateway that sends no state message at all and goes half-open is closed after a missed pong and reconnected', async () => {
  const clock = fakeClock();
  const relay = await startTcpRelay();
  const { gw, proxy } = await setup({ timers: clock.timers, now: clock.now, reconnectDelayMs: () => 20, urls: relay.urls });
  relay.blackhole();
  clock.advance(30_000);                                   // the default pingMs: a ping goes out and is lost
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null });
  clock.advance(15_000);                                   // the default pongTimeoutMs
  expect(proxy.status()).toMatchObject({ connected: false, lastError: 'no pong from the gateway within 15000 ms' });
  clock.advance(20);
  await waitFor(() => proxy.upstreamConnected());
  expect(gw.connectCount).toBe(2);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 1 });
});

// link.ts passes only onRawState, so live state takes the raw fast path, which must count state
// messages for staleMs exactly like the parse path above.
test('on the raw state fast path, a ready gateway that replays the last state message and then stays silent keeps its connection', async () => {
  const ft = fakeTimers();
  const rawTaps: string[] = [];
  const { gw, proxy } = await setup({ timers: ft.timers, onRawState: json => rawTaps.push(json) });
  gw.send({ type: 'sdk_state', state: { tick: 4242, inGame: true } });   // the replay of the last state message
  await waitFor(() => rawTaps.length === 1);
  expect(rawTaps[0]).toBe('{"tick":4242,"inGame":true}');   // the fast path tapped it
  expect(ft.has(60_000)).toBe(false);          // the replay alone does not start staleMs
  ft.fire(60_000);
  await Bun.sleep(50);
  expect(gw.connectCount).toBe(1);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 0 });
});

test('on the raw state fast path, a ready gateway socket with no message for staleMs after live state messages is closed and reconnected', async () => {
  const clock = fakeClock();
  const rawTaps: string[] = [];
  const { gw, proxy } = await setup({ timers: clock.timers, now: clock.now, reconnectDelayMs: () => 20, onRawState: json => rawTaps.push(json) });
  gw.send({ type: 'sdk_state', state: { tick: 1 } });   // the replay of the last state message
  await waitFor(() => rawTaps.length === 1);
  expect(clock.dues().includes(60_000)).toBe(false);
  gw.send({ type: 'sdk_state', state: { tick: 2 } });   // a live game tick
  await waitFor(() => rawTaps.length === 2);
  expect(clock.dues()).toEqual([60_000]);               // the default staleMs
  clock.advance(25_000);
  gw.send({ type: 'sdk_state', state: { tick: 3 } });
  await waitFor(() => rawTaps.length === 3);
  expect(clock.dues()).toEqual([60_000]);               // lazy timer: no churn on message
  clock.advance(35_000);
  expect(proxy.upstreamConnected()).toBe(true);
  expect(clock.dues()).toEqual([85_000]);               // re-armed for remaining staleMs
  clock.advance(25_000);
  expect(proxy.status()).toMatchObject({ connected: false, lastError: 'no message from the gateway for 60000 ms' });
  clock.advance(20);
  await waitFor(() => proxy.upstreamConnected());
  expect(gw.connectCount).toBe(2);
  expect(proxy.status().reconnects).toBe(1);
});

// After the sdk_connected of a handshake the gateway replays its last state message, when it holds
// one, with the time it got it (gateway.ts stateReceivedAt); after a /logout or a refused login that
// state can be minutes old.
test('the state tap dates a replayed state message by the gateway stateReceivedAt, on both tap paths', async () => {
  const NOW = 10_000_000;
  const OLD = NOW - 5 * 60_000;
  for (const path of ['raw', 'parse'] as const) {
    const taps: number[] = [];
    const onTap = (_: unknown, at: number) => { taps.push(at); };
    const { gw } = await setup({ now: () => NOW, ...(path === 'raw' ? { onRawState: onTap } : { onState: onTap }) });
    gw.send({ type: 'sdk_state', state: { tick: 4242 }, stateReceivedAt: OLD });           // the replay
    gw.send({ type: 'sdk_state', state: { tick: 4243 }, stateReceivedAt: NOW + 60_000 });  // a gateway clock ahead
    gw.send({ type: 'sdk_state', state: { tick: 4244 } });                                // no time given
    gw.send({ type: 'sdk_state', state: { tick: 4245 }, stateReceivedAt: 'soon' });
    await waitFor(() => taps.length === 4);
    expect({ path, taps }).toEqual({ path, taps: [OLD, NOW, NOW, NOW] });
  }
});

// Only the first state message after each sdk_connected (normally the replay, after the handshake)
// keeps its stateReceivedAt. The live ticks after it are dated by the gamelink host clock, so a
// Gateway clock behind it does not make every live State look stale.
test('the state tap dates live ticks by the host clock when the Gateway clock is behind, and the first state message after each sdk_connected by stateReceivedAt', async () => {
  const NOW = 10_000_000;
  const SKEW = 45_000;                           // the Gateway clock runs 45 s behind the gamelink host
  const OLD = NOW - SKEW - 5 * 60_000;
  for (const path of ['raw', 'parse'] as const) {
    const taps: number[] = [];
    const onTap = (_: unknown, at: number) => { taps.push(at); };
    const { gw } = await setup({ now: () => NOW, ...(path === 'raw' ? { onRawState: onTap } : { onState: onTap }) });
    gw.send({ type: 'sdk_state', state: { tick: 4242 }, stateReceivedAt: OLD });            // the replay
    gw.send({ type: 'sdk_state', state: { tick: 4243 }, stateReceivedAt: NOW - SKEW });     // live ticks
    gw.send({ type: 'sdk_state', state: { tick: 4244 }, stateReceivedAt: NOW - SKEW + 600 });
    await waitFor(() => taps.length === 3);
    // The game tab reconnects to the Gateway: sdk_connected again, then its first state message.
    // The real Gateway sends no replay after this re-sent sdk_connected (gateway.ts
    // completeBotConnection), so its first state message is live, with a stateReceivedAt near
    // NOW - SKEW. The stale OLD + 1_200 below is made up and the real Gateway never sends it here: it
    // only shows that the first state message after each sdk_connected keeps its stateReceivedAt.
    gw.send({ type: 'sdk_connected', success: true, maxMessageLength: 80 });
    gw.send({ type: 'sdk_state', state: { tick: 4245 }, stateReceivedAt: OLD + 1_200 });
    gw.send({ type: 'sdk_state', state: { tick: 4246 }, stateReceivedAt: NOW - SKEW + 1_800 });
    await waitFor(() => taps.length === 5);
    expect({ path, taps }).toEqual({ path, taps: [OLD, NOW, NOW, OLD + 1_200, NOW] });
  }
});

// A replay is dated by stateReceivedAt only when that is a past time: a Gateway clock ahead of the
// host would otherwise keep an old State looking fresh. Each case below is the first state message
// after an sdk_connected, the place of a replay; the last one, dated OLD, shows that place keeps a
// past stateReceivedAt.
test('the state tap dates a replayed state message by the host clock when its stateReceivedAt is in the future, missing or not a number, on both tap paths', async () => {
  const NOW = 10_000_000;
  const OLD = NOW - 5 * 60_000;
  const connected = { type: 'sdk_connected', success: true, maxMessageLength: 80 };
  for (const path of ['raw', 'parse'] as const) {
    const taps: number[] = [];
    const onTap = (_: unknown, at: number) => { taps.push(at); };
    const { gw } = await setup({ now: () => NOW, ...(path === 'raw' ? { onRawState: onTap } : { onState: onTap }) });
    gw.send({ type: 'sdk_state', state: { tick: 4242 }, stateReceivedAt: NOW + 60_000 });   // the replay after the first sdk_connected
    gw.send(connected);
    gw.send({ type: 'sdk_state', state: { tick: 4243 } });                                  // no time given
    gw.send(connected);
    gw.send({ type: 'sdk_state', state: { tick: 4244 }, stateReceivedAt: 'soon' });
    gw.send(connected);
    gw.send({ type: 'sdk_state', state: { tick: 4245 }, stateReceivedAt: OLD });
    await waitFor(() => taps.length === 4);
    expect({ path, taps }).toEqual({ path, taps: [NOW, NOW, NOW, OLD] });
  }
});

test('"Bot disconnected" stops the silence timer until live state messages flow again', async () => {
  const ft = fakeTimers();
  const { gw, proxy } = await setup({ timers: ft.timers, reconnectDelayMs: () => 20 });
  gw.send({ type: 'sdk_state', state: { tick: 1 } });
  gw.send({ type: 'sdk_state', state: { tick: 2 } });
  await waitFor(() => ft.has(60_000));
  // The game tab closed its gateway socket: no state message comes until it is back.
  gw.send({ type: 'sdk_error', error: 'Bot disconnected' });
  await waitFor(() => !ft.has(60_000));
  expect(ft.has(30_000)).toBe(true);           // the default pingMs: pings check the socket meanwhile
  ft.fire(60_000);
  expect(proxy.status()).toMatchObject({ connected: true, reconnects: 0 });
  // The game tab is back: the gateway sends sdk_connected again, then live ticks (no replay).
  gw.send({ type: 'sdk_connected', success: true, maxMessageLength: 80 });
  gw.send({ type: 'sdk_state', state: { tick: 3 } });
  gw.send({ type: 'sdk_state', state: { tick: 4 } });
  await waitFor(() => ft.has(60_000));
  expect(gw.connectCount).toBe(1);
});

function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length > 125) throw new Error('short frames only');
  const mask = Buffer.from([1, 2, 3, 4]);
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, body]);
}

test('a box that stops reading gets no more state, and the proxy does not buffer it', async () => {
  const lines: string[] = [];
  let burstDrained = false;
  const { gw, proxy } = await setup({
    log: l => lines.push(l),
    onState: s => {
      if ((s as { drained?: unknown } | null)?.drained === true) burstDrained = true;
    },
  });
  const sock = netConnect(proxy.port, '127.0.0.1');
  cleanups.push(() => { sock.destroy(); });
  await new Promise<void>(r => sock.once('connect', () => r()));
  sock.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  await new Promise<void>(r => sock.once('data', () => r()));
  sock.write(maskedTextFrame(JSON.stringify({ type: 'sdk_connect', username: 'abc123', password: 'tok' })));
  await Bun.sleep(50);
  sock.pause();
  const big = 'x'.repeat(60_000);
  for (let i = 0; i < 400 && !lines.some(l => l.includes('dropping state')); i++) {
    gw.send({ type: 'sdk_state', state: { pad: big, i } });
    if (i % 20 === 0) await Bun.sleep(5);
  }
  await waitFor(() => lines.some(l => l.includes('dropping state')), 5000);
  // Drain any burst sdk_state frames still in flight on gw -> proxy before connecting next.
  gw.send({ type: 'sdk_state', state: { drained: true } });
  await waitFor(() => burstDrained, 5000);
  expect(proxy.upstreamConnected()).toBe(true);
  // Replacing the stalled box resets droppingState so the new box does not inherit backpressure state.
  const next = await connectBox(proxy.port);
  gw.send({ type: 'sdk_state', state: { fresh: true } });
  await waitFor(() => next.msgs.length > 1);
  expect(next.msgs[1]).toEqual({ type: 'sdk_state', state: { fresh: true } });
  expect(lines.some(l => l.includes('state relay resumed'))).toBe(false);
}, 15_000);

test('resumes state relay and logs drain recovery once stalled box resumes reading', async () => {
  const lines: string[] = [];
  let burstDrained = false;
  const { gw, proxy } = await setup({
    log: l => lines.push(l),
    onState: s => {
      if ((s as { drained?: unknown } | null)?.drained === true) burstDrained = true;
    },
  });
  const sock = netConnect(proxy.port, '127.0.0.1');
  cleanups.push(() => { sock.destroy(); });
  await new Promise<void>(r => sock.once('connect', () => r()));
  sock.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  await new Promise<void>(r => sock.once('data', () => r()));
  sock.write(maskedTextFrame(JSON.stringify({ type: 'sdk_connect', username: 'abc123', password: 'tok' })));
  await Bun.sleep(50);
  sock.pause();
  const big = 'x'.repeat(60_000);
  for (let i = 0; i < 400 && !lines.some(l => l.includes('dropping state')); i++) {
    gw.send({ type: 'sdk_state', state: { pad: big, i } });
    if (i % 20 === 0) await Bun.sleep(5);
  }
  await waitFor(() => lines.some(l => l.includes('dropping state')), 5000);
  gw.send({ type: 'sdk_state', state: { drained: true } });
  await waitFor(() => burstDrained, 5000);

  let drainedText = '';
  sock.on('data', chunk => { drainedText += chunk.toString('utf8'); });
  sock.resume();
  for (let k = 0; k < 50 && !lines.some(l => l.includes('box buffer drained, state relay resumed')); k++) {
    await Bun.sleep(20);
    gw.send({ type: 'sdk_state', state: { recoveryProbe: k } });
  }
  expect(lines).toContain('gamelink proxy: box buffer drained, state relay resumed');
  gw.send({ type: 'sdk_state', state: { afterResume: true } });
  await waitFor(() => drainedText.includes('"afterResume":true'), 5000);
}, 15_000);

test('sendLimited drops state above the box buffer limit and still sends other messages', () => {
  let buffered = BOX_BUFFER_LIMIT_BYTES + 1;
  const sent: string[] = [];
  const ws = { send: (t: string) => { sent.push(t); return -1; }, getBufferedAmount: () => buffered };
  expect(sendLimited(ws, 'state', true)).toBe(false);
  expect(sendLimited(ws, 'result', false)).toBe(true);
  expect(sent).toEqual(['result']);
  buffered = 0;
  expect(sendLimited(ws, 'state2', true)).toBe(true);
  expect(sent).toEqual(['result', 'state2']);
  const full = { send: () => 0, getBufferedAmount: () => 0 };
  expect(sendLimited(full, 'x', false)).toBe(false);
});

test('counts actions in flight until their result; waitIdle resolves when the last result comes', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  expect(proxy.actionsInFlight()).toBe(0);
  expect(await proxy.waitIdle(1_000)).toBe(true);
  box.ws.send(JSON.stringify(action('walkTo', 'a1')));
  box.ws.send(JSON.stringify(action('walkTo', 'a2')));
  box.ws.send(JSON.stringify(action('interactPlayer', 'a3')));   // blocked: never in flight
  await waitFor(() => gw.received.length >= 3);
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(2);
  const idle = proxy.waitIdle(5_000);
  gw.send({ type: 'sdk_action_result', actionId: 'a1', result: { success: true, message: 'ok' } });
  await waitFor(() => proxy.actionsInFlight() === 1);
  gw.send({ type: 'sdk_action_result', actionId: 'a2', result: { success: true, message: 'ok' } });
  expect(await idle).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
  expect(proxy.setJobActive(false)).toBe(2);
  expect(proxy.setJobActive(false)).toBe(2); // retry after a lost reply
  proxy.setJobActive(true);
  expect(proxy.setJobActive(false)).toBe(0);
});

test('an sdk_error with the actionId ends that action in flight', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify(action('walkTo', 'e1')));
  await waitFor(() => gw.received.length >= 2);
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(1);
  gw.send({ type: 'sdk_error', actionId: 'e1', error: 'Bot not connected' });
  await waitFor(() => proxy.actionsInFlight() === 0);
  gw.send({ type: 'sdk_error', error: 'no id' });   // no actionId: changes nothing, does not throw
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('waitIdle gives false after its timeout, caps it at 30 s, and an upstream drop clears the count', async () => {
  const delays: number[] = [];
  const pending: (() => void)[] = [];
  const timers: ProxyTimers = {
    setTimeout: (fn, ms) => { delays.push(ms); pending.push(fn); return pending.length; },
    clearTimeout: () => {},
  };
  const gw = await startFakeGateway();
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({ upstreamUrl: gw.url, account: 'abc123', password: 'real-pw', bootToken: 'tok', listenPort: 0, policy: createActionPolicy(), timers, reconnectDelayMs: () => 20 });
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.upstreamConnected());
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify(action('walkTo', 'b1')));
  await waitFor(() => proxy.actionsInFlight() === 1);
  const n = delays.length;
  const idle = proxy.waitIdle(120_000);
  expect(delays[n]).toBe(30_000);
  pending[n]!();
  expect(await idle).toBe(false);
  const idle2 = proxy.waitIdle(10_000);
  gw.dropConnection();
  expect(await idle2).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('an action with no result stops counting after inFlightMaxAgeMs', async () => {
  let t = 0;
  const gw = await startFakeGateway();
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({ upstreamUrl: gw.url, account: 'abc123', password: 'real-pw', bootToken: 'tok', listenPort: 0, policy: createActionPolicy(), now: () => t, inFlightMaxAgeMs: 1_000 });
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.upstreamConnected());
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify(action('walkTo', 'c1')));
  await waitFor(() => proxy.actionsInFlight() === 1);
  t = 1_001;
  expect(proxy.actionsInFlight()).toBe(0);
});

test('synthesizes a non-empty string actionId when missing so waitIdle clears cleanly', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify({ type: 'sdk_action', username: 'abc123', action: { type: 'walkTo', x: 1, z: 2 } }));
  await waitFor(() => gw.received.length >= 2);
  const forwardedId = gw.received[1].actionId;
  expect(typeof forwardedId).toBe('string');
  expect(forwardedId.length).toBeGreaterThan(0);
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(1);
  const idle = proxy.waitIdle(5_000);
  gw.send({ type: 'sdk_action_result', actionId: forwardedId, result: { success: true, message: 'ok' } });
  expect(await idle).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('caps in-flight tracking at MAX_IN_FLIGHT by evicting oldest entries', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  for (let i = 0; i < MAX_IN_FLIGHT + 10; i++) {
    box.ws.send(JSON.stringify(action('walkTo', `k${i}`)));
  }
  await waitFor(() => gw.received.length >= 1 + MAX_IN_FLIGHT + 10);
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(MAX_IN_FLIGHT);
});

test('normalizes numeric actionId 0 to "0" and synthesizes non-empty string for "" so waitIdle clears cleanly', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify(action('walkTo', 0 as unknown as string)));
  box.ws.send(JSON.stringify(action('walkTo', '')));
  await waitFor(() => gw.received.length >= 3);
  const id1 = gw.received[1].actionId;
  const id2 = gw.received[2].actionId;
  expect(id1).toBe('0');
  expect(typeof id2).toBe('string');
  expect(id2.length).toBeGreaterThan(0);
  expect(id2).not.toBe(id1);
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(2);
  gw.send({ type: 'sdk_action_result', actionId: id1, result: { success: true, message: 'ok' } });
  gw.send({ type: 'sdk_action_result', actionId: id2, result: { success: true, message: 'ok' } });
  expect(await proxy.waitIdle(2_000)).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('directGatewayUrl uses Object.hasOwn so prototype keys return null', () => {
  expect(directGatewayUrl('toString')).toBeNull();
  expect(directGatewayUrl('constructor')).toBeNull();
});

test('duplicate actionIds are tracked FIFO and do not collapse prematurely', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify(action('walkTo', 'dup')));
  box.ws.send(JSON.stringify(action('walkTo', 'dup')));
  await waitFor(() => gw.received.length >= 3);
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(2);
  gw.send({ type: 'sdk_action_result', actionId: 'dup', result: { success: true, message: 'ok' } });
  await waitFor(() => proxy.actionsInFlight() === 1);
  expect(proxy.actionsInFlight()).toBe(1);
  gw.send({ type: 'sdk_action_result', actionId: 'dup', result: { success: true, message: 'ok' } });
  expect(await proxy.waitIdle(2_000)).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('sdk_error with synthesized actionId clears in-flight action while preempt text without id does not', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify({ type: 'sdk_action', username: 'abc123', action: { type: 'walkTo', x: 1, z: 2 } }));
  await waitFor(() => gw.received.length >= 2 && proxy.actionsInFlight() === 1);
  const forwardedId = gw.received[1].actionId;
  // Preemption error must not clear an in-flight action.
  gw.send({ type: 'sdk_error', error: 'Disconnected: another controller connected' });
  await Bun.sleep(20);
  expect(proxy.actionsInFlight()).toBe(1);
  // sdk_error carrying the synthesized actionId clears it and wakes waitIdle.
  const idle = proxy.waitIdle(2_000);
  gw.send({ type: 'sdk_error', actionId: forwardedId, error: 'Bot not connected' });
  expect(await idle).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('a box with the boot token that connects before the gateway is ready completes its handshake when it is', async () => {
  const { gw, proxy } = await setup({ silent: true, handshakeTimeoutMs: 30 });
  const box = await sendBoxConnect(proxy.port);
  await Bun.sleep(100);                          // past the box handshake timeout
  expect(box.msgs).toEqual([]);
  expect(box.isClosed()).toBe(false);
  // A wrong token is still refused at once.
  const wrong = await connectBox(proxy.port, 'wrong');
  await wrong.closed;
  expect(wrong.msgs).toEqual([{ type: 'sdk_error', error: 'unauthorized' }]);
  const connected = { type: 'sdk_connected', success: true, mode: 'control', otherControllers: 0, maxMessageLength: 80 };
  gw.send(connected);
  await waitFor(() => box.msgs.length > 0);
  expect(box.msgs).toEqual([connected]);
  expect(box.isClosed()).toBe(false);
  expect(gw.connectCount).toBe(1);
});

test('dropUpstream clears lastConnected, so a new box waits for the next sdk_connected instead of a stale one', async () => {
  const { gw, proxy } = await setup({ reconnectDelayMs: () => 500 });
  const first = await connectBox(proxy.port);
  expect(first.msgs[0].type).toBe('sdk_connected');
  gw.dropConnection();
  await waitFor(() => !proxy.upstreamConnected());
  const second = await sendBoxConnect(proxy.port);
  await Bun.sleep(100);
  expect(second.msgs).toEqual([]);
  expect(second.isClosed()).toBe(false);
  await waitFor(() => second.msgs.length > 0);   // the gateway connection is back after 500 ms
  expect(second.msgs[0].type).toBe('sdk_connected');
  expect(proxy.upstreamConnected()).toBe(true);
  expect(gw.connectCount).toBe(2);
});

test('caps unauthenticated box sockets at MAX_UNAUTHED_CONNECTIONS by evicting the oldest idle one', async () => {
  const { proxy } = await setup({ handshakeTimeoutMs: 5_000 });
  const opened = async () => {
    const b = openBox(proxy.port);
    await new Promise<void>((res, rej) => { b.ws.onopen = () => res(); b.ws.onerror = () => rej(new Error('open err')); });
    return b;
  };
  const unauthed: Box[] = [];
  for (let i = 0; i < MAX_UNAUTHED_CONNECTIONS; i++) unauthed.push(await opened());
  expect(MAX_BOX_CONNECTIONS).toBe(16);
  // Closing one unauthenticated socket frees a slot: the next socket evicts no one.
  unauthed[0]!.ws.close();
  await unauthed[0]!.closed;
  const late = await opened();
  await Bun.sleep(30);
  expect([unauthed[1], unauthed[2], unauthed[3], late].every(b => !b!.isClosed())).toBe(true);
  expect(proxy.auditStats?.().connectionsEvicted).toBe(0);
  // A socket above the cap evicts the oldest idle one, and only that one.
  const over = await opened();
  await unauthed[1]!.closed;
  await Bun.sleep(30);
  expect([unauthed[2], unauthed[3], late, over].every(b => !b!.isClosed())).toBe(true);
  // A plain HTTP request (no upgrade) at the cap gets 426 and evicts no one.
  const res = await fetch(`http://127.0.0.1:${proxy.port}`);
  expect(res.status).toBe(426);
  await Bun.sleep(30);
  expect([unauthed[2], unauthed[3], late, over].every(b => !b!.isClosed())).toBe(true);
  expect(proxy.auditStats?.()).toMatchObject({ connectionsEvicted: 1, connectionsRefused: 0 });
  // The close of the evicted socket frees no second slot: the cap still holds, so one more socket
  // evicts exactly the next oldest idle one.
  const next = await opened();
  expect(proxy.auditStats?.()).toMatchObject({ connectionsEvicted: 2, connectionsRefused: 0 });
  await unauthed[2]!.closed;
  await Bun.sleep(30);
  expect([unauthed[3], late, over, next].every(b => !b!.isClosed())).toBe(true);
});

// The status line of the answer to a WebSocket upgrade request.
async function upgradeStatusLine(port: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1', () => {
      sock.write([
        'GET / HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', '',
      ].join('\r\n'));
    });
    let buf = '';
    sock.on('data', d => {
      buf += d.toString();
      const end = buf.indexOf('\r\n');
      if (end !== -1) { sock.destroy(); resolve(buf.slice(0, end)); }
    });
    sock.on('error', reject);
  });
}

async function openedBox(port: number): Promise<Box> {
  const b = openBox(port);
  await new Promise<void>((res, rej) => { b.ws.onopen = () => res(); b.ws.onerror = () => rej(new Error('open err')); });
  return b;
}

// Each box socket that the proxy itself closes is gone at once, so at most MAX_UNAUTHED_CONNECTIONS
// idle sockets and the box are ever open: only a lower cap reaches the total connection cap.
test('a box connection above the total connection cap gets HTTP 429, and the refusal is counted and audited', async () => {
  const logs: string[] = [];
  const { proxy } = await setup({ maxBoxConnections: 2, handshakeTimeoutMs: 5_000, log: l => logs.push(l) });
  const box = await connectBox(proxy.port);
  expect(box.msgs[0].type).toBe('sdk_connected');
  const idle = await openedBox(proxy.port);
  expect(await upgradeStatusLine(proxy.port)).toBe('HTTP/1.1 429 Too Many Requests');
  expect(await upgradeStatusLine(proxy.port)).toBe('HTTP/1.1 429 Too Many Requests');
  await Bun.sleep(30);
  // The refusal closes no open connection: the box keeps its connection.
  expect([box, idle].every(b => !b.isClosed())).toBe(true);
  expect(proxy.auditStats?.()).toMatchObject({ connectionsRefused: 2, connectionsEvicted: 0, authFailures: 0 });
  // Rate-limited: two refusals within the cooldown give one audit line.
  expect(logs.filter(l => l.includes('audit: box connection refused (reason=too_many_connections)'))).toHaveLength(1);
  // A closed connection frees its slot.
  idle.ws.close();
  await idle.closed;
  await Bun.sleep(30);
  const next = await openedBox(proxy.port);
  await Bun.sleep(30);
  expect(next.isClosed()).toBe(false);
  expect(proxy.auditStats?.().connectionsRefused).toBe(2);
});

// Bun hands the proxy no frame of a box socket after the proxy closed it, so a frame from an evicted
// socket can reach the message handler only through a direct call. The proxy must ignore it: an
// evicted socket already gave up its unauthenticated slot.
test('a late sdk_connect from an evicted box socket is ignored, so the unauthenticated cap still holds', async () => {
  type Handler = (ws: ServerWebSocket<unknown>, message: string | Buffer) => void;
  interface CapturedOptions { websocket?: { open?: (ws: ServerWebSocket<unknown>) => void; message: Handler } }
  const gw = await startFakeGateway();
  cleanups.push(() => gw.stop());
  const serverSockets: ServerWebSocket<unknown>[] = [];
  let message: Handler | null = null;
  const serve = Bun.serve;
  const spy = spyOn(Bun, 'serve').mockImplementation(((o: CapturedOptions) => {
    const handlers = o.websocket!;
    const open = handlers.open!;
    handlers.open = ws => { serverSockets.push(ws); open(ws); };
    message = handlers.message;
    return serve(o as Parameters<typeof Bun.serve>[0]);
  }) as unknown as typeof Bun.serve);
  let proxy: ProxyHandle;
  try {
    proxy = await startProxy({ upstreamUrl: gw.url, directUpstreamUrl: null, account: 'abc123', password: 'real-pw', bootToken: 'tok', listenPort: 0, policy: createActionPolicy(), handshakeTimeoutMs: 5_000 });
  } finally {
    spy.mockRestore();
  }
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.upstreamConnected());
  const idle: Box[] = [];
  for (let i = 0; i < MAX_UNAUTHED_CONNECTIONS; i++) idle.push(await openedBox(proxy.port));
  const newer = await openedBox(proxy.port);     // above the cap: the oldest idle socket is evicted
  await idle[0]!.closed;
  expect(proxy.auditStats?.()).toMatchObject({ connectionsEvicted: 1, authFailures: 0 });
  // The evicted socket's sdk_connect comes late, with the boot token.
  message!(serverSockets[0]!, JSON.stringify({ type: 'sdk_connect', username: 'abc123', password: 'tok', clientId: 'box', mode: 'control' }));
  expect(proxy.auditStats?.()).toMatchObject({ connectionsEvicted: 1, authFailures: 0 });
  // The cap still holds: one more idle socket evicts the next oldest one.
  const next = await openedBox(proxy.port);
  expect(proxy.auditStats?.()).toMatchObject({ connectionsEvicted: 2, connectionsRefused: 0, authFailures: 0 });
  await idle[1]!.closed;
  await Bun.sleep(30);
  expect([idle[2], idle[3], newer, next].every(b => !b!.isClosed())).toBe(true);
});

test('counts and audits a box socket closed for no sdk_connect within the handshake timeout', async () => {
  const logs: string[] = [];
  const ft = fakeTimers();
  const { proxy } = await setup({ timers: ft.timers, handshakeTimeoutMs: 4_321, log: l => logs.push(l) });
  for (let i = 0; i < 2; i++) {
    const box = openBox(proxy.port);
    await waitFor(() => ft.has(4_321));
    ft.fire(4_321);
    await box.closed;
  }
  expect(proxy.auditStats?.().handshakeTimeouts).toBe(2);
  // Rate-limited: two closes within the cooldown give one audit line.
  expect(logs.filter(l => l.includes('audit: box connection closed (reason=no_sdk_connect'))).toHaveLength(1);
  // An authenticated box is not counted when its (cleared) handshake timer would have fired.
  const ok = await connectBox(proxy.port);
  expect(ok.msgs[0].type).toBe('sdk_connected');
  ft.fire(4_321);
  expect(proxy.auditStats?.().handshakeTimeouts).toBe(2);
});

test('a box with the boot token connects while idle unauthenticated sockets hold every slot, and the eviction is audited', async () => {
  const logs: string[] = [];
  const { proxy } = await setup({ handshakeTimeoutMs: 5_000, log: l => logs.push(l) });
  const idle: Box[] = [];
  for (let i = 0; i < MAX_UNAUTHED_CONNECTIONS; i++) {
    const b = openBox(proxy.port);
    await new Promise<void>((res, rej) => { b.ws.onopen = () => res(); b.ws.onerror = () => rej(new Error('open err')); });
    idle.push(b);
  }
  const box = await connectBox(proxy.port);
  expect(box.msgs[0]?.type).toBe('sdk_connected');
  await idle[0]!.closed;                         // the oldest idle socket made room
  await Bun.sleep(20);
  expect(idle.slice(1).every(b => !b.isClosed())).toBe(true);
  expect(proxy.auditStats?.()).toMatchObject({ connectionsEvicted: 1, connectionsRefused: 0 });
  expect(logs.filter(l => l.includes('audit: idle unauthenticated box connection evicted'))).toHaveLength(1);
});

test('handshakeTimer uses opts.timers and sendLimited swallows throwing ws.send', async () => {
  const ft = fakeTimers();
  const { proxy } = await setup({ timers: ft.timers, handshakeTimeoutMs: 4_321 });
  const box = openBox(proxy.port);
  await waitFor(() => ft.has(4_321));
  ft.fire(4_321);
  await box.closed;
  const throwingWs = {
    send: () => { throw new Error('socket closing'); },
    getBufferedAmount: () => 0,
  };
  expect(sendLimited(throwingWs, 'hello', false)).toBe(false);
});

test('re-probes direct gateway after directReprobeReconnects relay reconnects', async () => {
  const relayGw = await startFakeGateway();
  cleanups.push(() => relayGw.stop());
  const directGw = await startFakeGateway();
  cleanups.push(() => directGw.stop());
  const directPort = new URL(directGw.url).port;
  await directGw.stop();

  const proxy = await startProxy({
    upstreamUrl: relayGw.url,
    directUpstreamUrl: `ws://127.0.0.1:${directPort}`,
    account: 'abc123',
    password: 'real-pw',
    bootToken: 'tok',
    listenPort: 0,
    policy: createActionPolicy(),
    reconnectDelayMs: () => 15,
    directReprobeReconnects: 2,
    directReprobeMs: 600_000,
  });
  cleanups.push(() => proxy.stop());

  await waitFor(() => proxy.upstreamConnected());
  expect(proxy.status().gateway).toBe('relay');

  // 1st relay disconnect stays on relay (1 < 2).
  relayGw.dropConnection();
  await waitFor(() => relayGw.connectCount === 2 && proxy.upstreamConnected());
  expect(proxy.status().gateway).toBe('relay');

  // Re-open direct gateway (on a new port? No, test with a second server? Use directUpstreamUrl pointing to a proxy/gateway):
  // Since port may not rebind deterministically, test cooldown re-probe directly with a live server that rejects first then accepts.
  let rejectDirect = true;
  const switchableDirect = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      if (rejectDirect) return new Response('down', { status: 503 });
      if (srv.upgrade(req)) return undefined;
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      message(ws, data) {
        const msg = JSON.parse(String(data));
        if (msg.type === 'sdk_connect') {
          ws.send(JSON.stringify({ type: 'sdk_connected', success: true, mode: 'control', otherControllers: 0, maxMessageLength: 80 }));
        }
      },
    },
  });
  cleanups.push(() => { void switchableDirect.stop(true); });

  const proxy2 = await startProxy({
    upstreamUrl: relayGw.url,
    directUpstreamUrl: `ws://127.0.0.1:${switchableDirect.port}`,
    account: 'abc123',
    password: 'real-pw',
    bootToken: 'tok',
    listenPort: 0,
    policy: createActionPolicy(),
    reconnectDelayMs: () => 15,
    directReprobeReconnects: 2,
    directReprobeMs: 600_000,
  });
  cleanups.push(() => proxy2.stop());
  await waitFor(() => proxy2.upstreamConnected());
  expect(proxy2.status().gateway).toBe('relay');

  const beforeRelay = relayGw.connectCount;
  relayGw.dropConnection();
  await waitFor(() => relayGw.connectCount > beforeRelay && proxy2.upstreamConnected());
  expect(proxy2.status().gateway).toBe('relay');

  rejectDirect = false;
  relayGw.dropConnection();
  await waitFor(() => proxy2.upstreamConnected() && proxy2.status().gateway === 'direct');
});

test('rotateBootToken invalidates the previous token and accepts the new token', async () => {
  const { proxy } = await setup();
  const oldBox = await connectBox(proxy.port, 'tok');
  expect(oldBox.msgs[0].type).toBe('sdk_connected');
  const next = proxy.rotateBootToken!();
  expect(next).not.toBe('tok');
  await oldBox.closed;
  const rejected = await connectBox(proxy.port, 'tok');
  await rejected.closed;
  expect(rejected.msgs).toEqual([{ type: 'sdk_error', error: 'unauthorized' }]);
  const accepted = await connectBox(proxy.port, next);
  expect(accepted.msgs[0].type).toBe('sdk_connected');
});

test('ws.onerror captures redacted diagnostics into lastError', async () => {
  const gw = await startFakeGateway();
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({
    upstreamUrl: 'ws://127.0.0.1:1',
    directUpstreamUrl: null,
    account: 'abc123',
    password: 'real-pw',
    bootToken: 'tok',
    listenPort: 0,
    policy: createActionPolicy(),
    reconnectDelayMs: () => 60_000,
  });
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.status().lastError !== null);
  expect(proxy.status().lastError).not.toContain('real-pw');
});

test('sdk_error "Bot disconnected" and subsequent sdk_connected while ready clear inFlight and notifyIdle', async () => {
  const { gw, proxy } = await setup();
  const box = await connectBox(proxy.port);
  proxy.setJobActive(true);

  box.ws.send(JSON.stringify(action('walkTo', 'd1')));
  await waitFor(() => proxy.actionsInFlight() === 1);
  const idle1 = proxy.waitIdle(2_000);
  gw.send({ type: 'sdk_error', error: 'Bot disconnected' });
  expect(await idle1).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);

  box.ws.send(JSON.stringify(action('walkTo', 'd2')));
  await waitFor(() => proxy.actionsInFlight() === 1);
  const idle2 = proxy.waitIdle(2_000);
  gw.send({ type: 'sdk_connected', success: true, mode: 'control', otherControllers: 0, maxMessageLength: 80 });
  expect(await idle2).toBe(true);
  expect(proxy.actionsInFlight()).toBe(0);
});

test('extractRawSdkState and onRawState preserve raw JSON state slice without full parse', async () => {
  expect(extractRawSdkState('{"type":"sdk_state","state":{"hp":10,"tags":["a","{b}"]}}')).toBe('{"hp":10,"tags":["a","{b}"]}');
  expect(extractRawSdkState(' { "state" : [1, 2] , "type" : "sdk_state" } ')).toBe('[1, 2]');
  expect(extractRawSdkState('{"type":"sdk_info","text":"sdk_state","state":{"x":1}}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":{"x":1}} trailing')).toBeNull();

  const gw = await startFakeGateway();
  cleanups.push(() => gw.stop());
  const rawTaps: Array<{ json: string; at: number }> = [];
  const proxy = await startProxy({
    upstreamUrl: gw.url,
    directUpstreamUrl: null,
    account: 'abc123',
    password: 'real-pw',
    bootToken: 'tok',
    listenPort: 0,
    policy: createActionPolicy(),
    onRawState: (json, at) => rawTaps.push({ json, at }),
  });
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.upstreamConnected());

  const box = await connectBox(proxy.port);
  gw.send({ type: 'sdk_state', state: { tick: 42, nested: { ok: true } } });
  await waitFor(() => rawTaps.length === 1 && box.msgs.length > 1);
  expect(rawTaps[0]!.json).toBe('{"tick":42,"nested":{"ok":true}}');
  expect(box.msgs[1]).toEqual({ type: 'sdk_state', state: { tick: 42, nested: { ok: true } } });
});

test('tracks authFailures and policyDenials and emits rate-limited redacted audit logs', async () => {
  let nowMs = 1_000;
  const logs: string[] = [];
  const gw = await startFakeGateway();
  cleanups.push(() => gw.stop());
  const proxy = await startProxy({
    upstreamUrl: gw.url,
    directUpstreamUrl: null,
    account: 'abc123',
    password: 'real-pw',
    bootToken: 'secret-boot-tok',
    listenPort: 0,
    policy: createActionPolicy(),
    now: () => nowMs,
    auditLogCooldownMs: 5_000,
    log: line => logs.push(line),
  });
  cleanups.push(() => proxy.stop());
  await waitFor(() => proxy.upstreamConnected());

  // Two rapid auth failures: counter = 2, only 1 audit log within cooldown.
  for (let i = 0; i < 2; i++) {
    const bad = await connectBox(proxy.port, 'wrong-secret-attempt');
    await bad.closed;
  }
  const box = await connectBox(proxy.port, 'secret-boot-tok');
  // Policy denials without job and with blocked chat command.
  box.ws.send(JSON.stringify(action('walkTo', 'p1')));
  box.ws.send(JSON.stringify(action('walkTo', 'p2')));
  await waitFor(() => (proxy.auditStats?.().policyDenials.no_job ?? 0) === 2);
  proxy.setJobActive(true);
  box.ws.send(JSON.stringify({ type: 'sdk_action', username: 'abc123', actionId: 'p3', action: { type: 'say', message: '::secretchatpayload' } }));
  await waitFor(() => (proxy.auditStats?.().policyDenials.client_command ?? 0) === 1);

  nowMs += 6_000;
  proxy.setJobActive(false);
  box.ws.send(JSON.stringify(action('walkTo', 'p4')));
  await waitFor(() => (proxy.auditStats?.().policyDenials.no_job ?? 0) === 3);

  expect(proxy.auditStats?.()).toEqual({
    authFailures: 2,
    policyDenials: { no_job: 3, client_command: 1 },
    connectionsRefused: 0,
    connectionsEvicted: 0,
    handshakeTimeouts: 0,
  });
  const auditLines = logs.filter(l => l.includes('audit:'));
  expect(auditLines.filter(l => l.includes('box auth failed'))).toHaveLength(1);
  expect(auditLines.some(l => l.includes('reason=no_job') && l.includes('suppressed=1'))).toBe(true);
  for (const l of logs) {
    expect(l).not.toContain('secret-boot-tok');
    expect(l).not.toContain('wrong-secret-attempt');
    expect(l).not.toContain('::secretchatpayload');
  }
});

test('noteTabOutOfGame pauses staleWatch after live state messages until two more arrive', async () => {
  const ft = fakeTimers();
  const { gw, proxy } = await setup({ timers: ft.timers, reconnectDelayMs: () => 20 });
  gw.send({ type: 'sdk_state', state: { tick: 1 } });
  gw.send({ type: 'sdk_state', state: { tick: 2 } });
  await waitFor(() => ft.has(60_000));

  proxy.noteTabOutOfGame?.();
  expect(ft.has(60_000)).toBe(false);
  expect(ft.has(30_000)).toBe(true);
  ft.fire(60_000);
  await Bun.sleep(20);
  expect(gw.connectCount).toBe(1);
  expect(proxy.status()).toMatchObject({ connected: true, lastError: null, reconnects: 0 });

  // Two subsequent state messages re-arm staleWatch.
  gw.send({ type: 'sdk_state', state: { tick: 3 } });
  await Bun.sleep(10);
  expect(ft.has(60_000)).toBe(false);
  gw.send({ type: 'sdk_state', state: { tick: 4 } });
  await waitFor(() => ft.has(60_000));
});

test('M4: extractRawSdkState rejects unclosed objects, control chars, mismatched brackets, and invalid primitives', () => {
  expect(extractRawSdkState('{"type":"sdk_state","state":{"hp":10}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":{"hp":10},')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":"line1\nline2"}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":{"a":[1}}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":[1,2}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":tru}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":01}')).toBeNull();
  expect(extractRawSdkState('{"type":"sdk_state","state":true}')).toBe('true');
  expect(extractRawSdkState('{"type":"sdk_state","state":false}')).toBe('false');
  expect(extractRawSdkState('{"type":"sdk_state","state":null}')).toBe('null');
  expect(extractRawSdkState('{"type":"sdk_state","state":-1.5e+2}')).toBe('-1.5e+2');
});

test('L10: drops RELAYED_TYPES arriving before upstreamReady', async () => {
  const rawTaps: string[] = [];
  const { gw, proxy } = await setup({ silent: true, onRawState: json => rawTaps.push(json) });
  const box = await sendBoxConnect(proxy.port);
  await Bun.sleep(20);
  gw.send({ type: 'sdk_state', state: { preReady: true } });
  gw.send({ type: 'sdk_info', message: 'early' });
  await Bun.sleep(30);
  expect(rawTaps).toEqual([]);
  expect(box.msgs).toEqual([]);
  gw.send({ type: 'sdk_connected', success: true, mode: 'control', otherControllers: 0, maxMessageLength: 80 });
  await waitFor(() => proxy.upstreamConnected());
  gw.send({ type: 'sdk_state', state: { live: true } });
  await waitFor(() => rawTaps.length === 1);
  expect(rawTaps).toEqual(['{"live":true}']);
  expect(box.msgs.some(m => m.type === 'sdk_info')).toBe(false);
});
