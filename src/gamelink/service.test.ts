import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as netConnect } from 'node:net';
import type { Browser } from 'puppeteer';
import { CARD_FRAME_MAX_BYTES, CardDataError } from '../cards/schema';
import { loadGameConfig } from '../shared/game-config';
import { connectGameLink } from './client';
import { openLocalGameLink, readTokenFile, reconnectAll, relogAll, type GameLink, type GuildLink, type LocalGameLink, type LocalGuildLink, type ServedGameLink, type ServedGuildLink } from './link';
import { COMPANIONS_TTL_MS, LockError, MAX_SKIPPED_SSE_KEEPALIVES, MAX_SSE_BACKPRESSURE_DROPS, MAX_SSE_CLIENTS, SERVICE_IDLE_TIMEOUT_S, acquireLock, createDefaultProcStats, createSseClient, defaultLockDeps, lockPathFor, openSseStream, serveGameLink, type LockDeps, type ServiceHandle, type ServiceOptions } from './service';

const TOKEN = 'a'.repeat(40);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PORTRAIT = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]);

function fakeGuild() {
  const calls: string[] = [];
  let framesOn = false;
  let bootToken = 'boot-token-xyz';
  let stateAt = Date.now() - 1_000;
  let stateSeq = 1;
  let hp = 7;
  const g: ServedGuildLink = {
    name: 'main', account: 'abc', serverHost: 'game.example.org', proxyPort: 7790,
    get bootToken() { return bootToken; },
    tabStatus: () => 'in_game',
    tabReason: () => 'Connecting to server...',
    actionsInFlight: () => 2,
    waitIdle: async ms => { calls.push(`idle:${ms}`); return ms > 0; },
    proxyStatus: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
    state: () => ({ state: { player: { hp } }, at: stateAt }),
    rawState: () => null,                        // GET /state then serves state()
    stateSeq: () => stateSeq,
    latestFrame: () => ({ at: 1234, png: PNG }),
    frame: async () => PNG,
    chathead: async () => ({ gender: 0, hat: 4263, cape: 0, hair: 0, jaw: 268, hairColour: 11, skinColour: 0 }),
    outfit: async () => ({ gender: 0, parts: [0,0,0,0,274,0,282,292,263,290,298,268],
      colours: [6798,12,25238,4626,4574,10275], ready: 808 }),
    quests: async () => [{ name: 'Biohazard', state: 'started' }],
    journal: async name => (name === 'Biohazard' ? { name, lines: [{ text: 'Go to Guidor.', done: false }] } : null),
    portrait: async () => { calls.push('portrait'); return PORTRAIT; },
    framesActive: () => framesOn,
    startFrames: () => { framesOn = true; calls.push('frames:start'); },
    stopFrames: () => { framesOn = false; calls.push('frames:stop'); },
    setJobActive: async a => {
      calls.push(`job:${a}`);
      if (!a) return { bootToken: 'boot-token-xyz', jobActions: 1 };
    },
    drawCard: async (kind, _data, frame) => {
      if ((kind as string) === 'status') throw new CardDataError('bad data');
      calls.push(frame ? `card:${kind}:frame:${typeof frame === 'string' ? frame : frame.length}` : `card:${kind}`);
      return PNG;
    },
    logout: async () => { calls.push('logout'); return true; },
    login: async () => { calls.push('login'); return true; },
    close: async () => {},
  };
  return {
    g,
    calls,
    setBootToken(next: string) { bootToken = next; },
    setState(nextHp: number, at: number) { hp = nextHp; stateAt = at; stateSeq++; },
  };
}

describe('gamelink socket: long requests', () => {
  // Bun's default idleTimeout (10 s) cuts slow requests unless configured.
  // The service defaults idleTimeout to SERVICE_IDLE_TIMEOUT_S (>= 50) and allows injecting idleTimeoutS.
  test('a slow handler survives when within idleTimeoutS and times out past it', async () => {
    expect(SERVICE_IDLE_TIMEOUT_S).toBeGreaterThanOrEqual(50);
    expect(SERVICE_IDLE_TIMEOUT_S).toBeLessThanOrEqual(255);
    const dir = mkdtempSync(join(tmpdir(), 'gamelink-slow-'));
    const sockOk = join(dir, 'ok.sock');
    const sockCut = join(dir, 'cut.sock');
    const { g } = fakeGuild();
    const pending: Array<() => void> = [];
    const delay = (ms: number) => new Promise<void>(r => {
      const done = () => { clearTimeout(t); r(); };
      const t = setTimeout(done, ms);
      pending.push(done);
    });
    const slowOk: ServedGuildLink = { ...g, frame: async () => { await delay(1_200); return PNG; } };
    const slowCut: ServedGuildLink = { ...g, frame: async () => { await delay(5_000); return PNG; } };
    const svcOk = serveGameLink({ link: { guilds: new Map([['main', slowOk]]), close: async () => {} }, socketPath: sockOk, token: TOKEN, idleTimeoutS: 5 });
    const svcCut = serveGameLink({ link: { guilds: new Map([['main', slowCut]]), close: async () => {} }, socketPath: sockCut, token: TOKEN, idleTimeoutS: 1 });
    try {
      const [resOk, errCut] = await Promise.all([
        fetch('http://gamelink/guilds/main/frame', { unix: sockOk, headers: { authorization: `Bearer ${TOKEN}` } } as RequestInit),
        fetch('http://gamelink/guilds/main/frame', { unix: sockCut, headers: { authorization: `Bearer ${TOKEN}` } } as RequestInit).then(() => null, e => e),
      ]);
      expect([...new Uint8Array(await resOk.arrayBuffer())]).toEqual([...PNG]);
      expect(errCut).toBeInstanceOf(Error);
    } finally {
      for (const done of pending) done();
      await svcOk.stop();
      await svcCut.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000);
});

describe('gamelink socket', () => {
  let dir: string;
  let sock: string;
  let service: ServiceHandle;
  const { g, calls } = fakeGuild();
  const link: ServedGameLink = { guilds: new Map([['main', g]]), close: async () => {} };
  let client: GameLink;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gamelink-'));
    sock = join(dir, 'gl.sock');
    service = serveGameLink({ link, socketPath: sock, token: TOKEN });
    client = await connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], pollMs: 50 });
  });
  afterAll(async () => {
    await client?.close();
    await service?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test.skipIf(process.platform === 'win32')('socket file has mode 660 on Unix', () => {
    expect(statSync(sock).mode & 0o777).toBe(0o660);
  });

  test('client round trip: status, state, frames, job flag, card, logout, login', async () => {
    const c = client.guilds.get('main')!;
    expect(c.serverHost).toBe('game.example.org');
    expect(c.proxyPort).toBe(7790);
    expect(c.bootToken).toBe('boot-token-xyz');
    expect(c.tabStatus()).toBe('in_game');
    expect(c.proxyStatus().connected).toBe(true);
    const s = c.state();
    expect((s!.state as { player: { hp: number } }).player.hp).toBe(7);
    expect(Date.now() - s!.at).toBeGreaterThanOrEqual(900);
    expect(c.latestFrame()?.at).toBe(1234);
    expect([...c.latestFrame()!.png]).toEqual([...PNG]);
    expect([...(await c.frame())!]).toEqual([...PNG]);
    await c.setJobActive(true);
    expect(await c.setJobActive(false)).toMatchObject({ jobActions: 1 });
    expect([...(await c.drawCard('death', {} as never))!]).toEqual([...PNG]);
    await expect(c.drawCard('status', {} as never)).rejects.toThrow(/HTTP 400/);
    expect(await c.logout()).toBe(true);
    expect(await c.login()).toBe(true);
    c.startFrames();
    await Bun.sleep(100);
    expect(c.framesActive()).toBe(true);
    // The first job:false is the reset at connect: a crashed bot may have left the flag on.
    expect(calls).toEqual(['job:false', 'job:true', 'job:false', 'card:death', 'logout', 'login', 'frames:start']);
  });

  test('a card takes a PNG frame; anything else is refused before the draw', async () => {
    const c = client.guilds.get('main')!;
    const before = calls.length;
    const frame = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
    expect([...(await c.drawCard('instruction_receipt', {} as never, frame))!]).toEqual([...PNG]);
    await expect(c.drawCard('instruction_receipt', {} as never, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow(/HTTP 400/);
    await expect(c.drawCard('instruction_receipt', {} as never, new Uint8Array(CARD_FRAME_MAX_BYTES + 1).fill(0x89))).rejects.toThrow(/HTTP 400/);
    expect(calls.slice(before)).toEqual(['card:instruction_receipt:frame:10']);
  });

  test('status carries the tab reason and the actions in flight; waitIdle goes over the socket, capped at 30 s', async () => {
    const c = client.guilds.get('main')!;
    expect(c.tabReason()).toBe('Connecting to server...');
    expect(c.actionsInFlight()).toBe(2);
    const before = calls.length;
    expect(await c.waitIdle(5_000)).toBe(true);
    expect(await c.waitIdle(0)).toBe(false);
    expect(await c.waitIdle(90_000)).toBe(true);
    expect(calls.slice(before)).toEqual(['idle:5000', 'idle:0', 'idle:30000']);
    const bad = await fetch('http://gamelink/guilds/main/idle', { unix: sock, method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{"timeoutMs":"x"}' } as RequestInit);
    expect(bad.status).toBe(400);
  });

  test('portrait goes over the socket; the status carries the gateway route', async () => {
    const c = client.guilds.get('main')!;
    expect([...(await c.portrait())!]).toEqual([...PORTRAIT]);
    expect(await c.chathead!()).toMatchObject({ hat: 4263, hair: 0, jaw: 268 });
    expect(await c.outfit!()).toEqual({ gender: 0, parts: [0,0,0,0,274,0,282,292,263,290,298,268],
      colours: [6798,12,25238,4626,4574,10275], ready: 808 });
    expect(await c.quests!()).toEqual([{ name: 'Biohazard', state: 'started' }]);
    expect(await c.journal!('Biohazard')).toEqual({ name: 'Biohazard', lines: [{ text: 'Go to Guidor.', done: false }] });
    expect(await c.journal!('Dragon Slayer')).toBeNull();
    await expect(c.journal!('x'.repeat(101))).rejects.toThrow('HTTP 400');
    expect(calls).toContain('portrait');
    expect(c.proxyStatus().gateway).toBe('direct');
  });

  const raw = (path: string, auth?: string) =>
    fetch(`http://gamelink${path}`, { unix: sock, method: 'POST', headers: auth ? { authorization: auth } : {}, body: '{"active":true}' } as RequestInit);

  test('refuses a request without a token or with a wrong token', async () => {
    const before = calls.length;
    expect((await raw('/guilds/main/job')).status).toBe(401);
    expect((await raw('/guilds/main/job', `Bearer ${'b'.repeat(40)}`)).status).toBe(401);
    expect((await raw('/guilds/main/job', `Bearer ${TOKEN}x`)).status).toBe(401);
    expect((await raw('/guilds/main/job', TOKEN)).status).toBe(401);
    expect(calls.length).toBe(before);
    expect((await raw('/guilds/other/job', `Bearer ${TOKEN}`)).status).toBe(404);
  });

  test('the client refuses a wrong token and a wrong account', async () => {
    await expect(connectGameLink({ socketPath: sock, token: 'c'.repeat(40), guilds: [{ name: 'main', account: 'abc' }] })).rejects.toThrow(/refused the token/);
    await expect(connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'other' }] })).rejects.toThrow(/another account/);
  });

  test('framesActive follows the polled status, so frames that gamelink lost (a restart) show as off', async () => {
    const c = client.guilds.get('main')!;
    c.startFrames();
    expect(c.framesActive()).toBe(true);
    await new Promise(r => setTimeout(r, 300));
    expect(c.framesActive()).toBe(true);
    // Gamelink restarted: its frames are off, and the bot did not stop them.
    g.stopFrames();
    await new Promise(r => setTimeout(r, 300));
    expect(c.framesActive()).toBe(false);
  });

  test('dialogue preserves GIF bytes and content type across the socket', async () => {
    const draw = g.drawCard;
    const gif = Buffer.from('GIF89a1234567;');
    g.drawCard = async () => gif;
    try {
      const res = await fetch('http://gamelink/guilds/main/card', {
        unix: sock, method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'dialogue', data: { lines: [] } }),
      } as RequestInit);
      expect(res.headers.get('content-type')).toBe('image/gif');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(gif);
    } finally { g.drawCard = draw; }
  });

  test('POST /card with frame: "latest" attaches latestFrame without base64 round-trip', async () => {
    const c = client.guilds.get('main')!;
    const before = calls.length;
    const validLatest = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8]);
    const origLatest = g.latestFrame;
    g.latestFrame = () => ({ at: 5555, png: validLatest });
    try {
      const png = await c.drawCard('instruction_receipt', {} as never, 'latest');
      expect([...png!]).toEqual([...PNG]);
      expect(calls.slice(before)).toEqual(['card:instruction_receipt:frame:10']);
    } finally {
      g.latestFrame = origLatest;
    }
  });

  test('POST /job returns bootToken and GET /health requires auth and reports metrics', async () => {
    const unauth = await fetch('http://gamelink/health', { unix: sock } as RequestInit);
    expect(unauth.status).toBe(401);
    const jobRes = await fetch('http://gamelink/guilds/main/job', {
      unix: sock,
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    } as RequestInit);
    expect(jobRes.status).toBe(200);
    expect(await jobRes.json()).toEqual({ ok: true, bootToken: 'boot-token-xyz' });

    const healthRes = await fetch('http://gamelink/health', {
      unix: sock,
      headers: { authorization: `Bearer ${TOKEN}` },
    } as RequestInit);
    expect(healthRes.status).toBe(200);
    const body = await healthRes.json() as { uptimeMs: number; browser: unknown; guilds: Record<string, { framesServed: number; cardsDrawn: number; cardErrors: number; proxyConnected: boolean }> };
    expect(body.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(body.guilds.main!.proxyConnected).toBe(true);
    expect(body.guilds.main!.cardsDrawn).toBeGreaterThanOrEqual(1);
    expect(body.guilds.main!.cardErrors).toBeGreaterThanOrEqual(1);
    expect(body.guilds.main!.framesServed).toBeGreaterThanOrEqual(1);
  });

  test('GET /state serves GuildLink.rawState() directly without calling state()', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-rawstate-'));
    const sock2 = join(dir2, 'gl.sock');
    let stateCalls = 0;
    const rawGuild: ServedGuildLink = {
      ...g,
      rawState: () => ({ json: '{"hp":42,"raw":true}', at: Date.now() - 50 }),
      state: () => { stateCalls++; return null; },
    };
    const svc2 = serveGameLink({ link: { guilds: new Map([['main', rawGuild]]), close: async () => {} }, socketPath: sock2, token: TOKEN });
    try {
      const res = await fetch('http://gamelink/guilds/main/state', {
        unix: sock2,
        headers: { authorization: `Bearer ${TOKEN}` },
      } as RequestInit);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toStartWith('{"state":{"hp":42,"raw":true},"ageMs":');
      expect(stateCalls).toBe(0);
    } finally {
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('health caches /proc and /dev/shm stats for 3s TTL, skips cardsDrawn on null card, and exposes authFailures & policyDenials', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-health-'));
    const sock2 = join(dir2, 'gl.sock');
    let nowMs = 10_000;
    let procCalls = 0;
    let shmCalls = 0;
    const logs: string[] = [];
    const nullCardGuild: ServedGuildLink = {
      ...g,
      drawCard: async () => null,
      auditStats: () => ({ authFailures: 3, policyDenials: { no_job: 4 } }),
    };
    const svc2 = serveGameLink({
      link: { guilds: new Map([['main', nullCardGuild]]), browserPid: () => 4242, close: async () => {} },
      socketPath: sock2,
      token: TOKEN,
      log: line => logs.push(line),
      auditLogCooldownMs: 5_000,
      health: {
        now: () => nowMs,
        readProcStats: () => { procCalls++; return { processCount: 5, pssMb: 120 }; },
        readShmUsage: () => { shmCalls++; return { totalBytes: 1000, freeBytes: 600, usedBytes: 400 }; },
      },
    });
    try {
      // Null card returns 204 and must NOT increment cardsDrawn.
      const cardRes = await fetch('http://gamelink/guilds/main/card', {
        unix: sock2,
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'death', data: {} }),
      } as RequestInit);
      expect(cardRes.status).toBe(204);

      // Two unauthorized requests within cooldown -> authFailures=2, 1 audit log, no leaked secret.
      for (let i = 0; i < 2; i++) {
        const unauth = await fetch('http://gamelink/health', {
          unix: sock2,
          headers: { authorization: 'Bearer wrong-secret-token-value' },
        } as RequestInit);
        expect(unauth.status).toBe(401);
      }

      // 2 health calls within 3s -> readProcStats and readShmUsage called once.
      const h1 = await (await fetch('http://gamelink/health', { unix: sock2, headers: { authorization: `Bearer ${TOKEN}` } } as RequestInit)).json() as {
        authFailures: number;
        browser: { processCount: number | null; pssMb: number | null };
        shm: { totalBytes: number; freeBytes: number; usedBytes: number } | null;
        guilds: Record<string, { cardsDrawn: number; proxyAuthFailures: number; policyDenials: Record<string, number> }>;
      };
      nowMs += 1_000;
      await fetch('http://gamelink/health', { unix: sock2, headers: { authorization: `Bearer ${TOKEN}` } } as RequestInit);
      expect(procCalls).toBe(1);
      expect(shmCalls).toBe(1);

      // Past 3s TTL -> both refreshed.
      nowMs += 3_000;
      await fetch('http://gamelink/health', { unix: sock2, headers: { authorization: `Bearer ${TOKEN}` } } as RequestInit);
      expect(procCalls).toBe(2);
      expect(shmCalls).toBe(2);

      expect(h1.authFailures).toBe(2);
      expect(h1.browser.processCount).toBe(5);
      expect(h1.browser.pssMb).toBe(120);
      expect(h1.shm).toEqual({ totalBytes: 1000, freeBytes: 600, usedBytes: 400 });
      expect(h1.guilds.main!.cardsDrawn).toBe(0);
      expect(h1.guilds.main!.proxyAuthFailures).toBe(3);
      expect(h1.guilds.main!.policyDenials).toEqual({ no_job: 4 });
      expect(logs.filter(l => l.includes('audit: socket auth failed'))).toHaveLength(1);
      for (const l of logs) {
        expect(l).not.toContain('wrong-secret-token-value');
        expect(l).not.toContain(TOKEN);
      }
    } finally {
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('createDefaultProcStats retries empty companions immediately and refreshes non-empty after 60s', () => {
    let nowMs = 1_000;
    let calls = 0;
    const seenTrees: number[][] = [];
    const results: number[][] = [[], [200], [200, 300]];
    const read = createDefaultProcStats({
      platform: 'linux',
      now: () => nowMs,
      companions: () => results[calls++] ?? [200, 300],
      readPss: pids => {
        seenTrees.push(pids);
        return { processes: pids.length, pssMb: pids.length * 10 };
      },
    });

    // Empty companion list must not stay cached.
    expect(read(100)).toEqual({ processCount: 1, pssMb: 10 });
    expect(calls).toBe(1);
    nowMs += 500;
    expect(read(100)).toEqual({ processCount: 2, pssMb: 20 });
    expect(calls).toBe(2);

    // Non-empty companion list stays cached within COMPANIONS_TTL_MS.
    nowMs += COMPANIONS_TTL_MS - 1;
    expect(read(100)).toEqual({ processCount: 2, pssMb: 20 });
    expect(calls).toBe(2);

    // Refreshes once COMPANIONS_TTL_MS has elapsed.
    nowMs += 1;
    expect(read(100)).toEqual({ processCount: 3, pssMb: 30 });
    expect(calls).toBe(3);
    expect(seenTrees).toEqual([[100], [100, 200], [100, 200], [100, 200, 300]]);
  });

  test('health forwards the Proxy slot counters of each guild, and zero when the link reports none', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-health-slots-'));
    const sock2 = join(dir2, 'gl.sock');
    const counted: ServedGuildLink = {
      ...g,
      auditStats: () => ({ authFailures: 1, policyDenials: {}, connectionsRefused: 2, connectionsEvicted: 5, handshakeTimeouts: 3 }),
    };
    const older: ServedGuildLink = { ...g, name: 'old', auditStats: () => ({ authFailures: 0, policyDenials: {} }) };
    const none: ServedGuildLink = { ...g, name: 'none', auditStats: undefined };
    const svc2 = serveGameLink({
      link: { guilds: new Map([['main', counted], ['old', older], ['none', none]]), close: async () => {} },
      socketPath: sock2,
      token: TOKEN,
      health: { readProcStats: () => null, readShmUsage: () => null },
    });
    try {
      const h = await (await fetch('http://gamelink/health', { unix: sock2, headers: { authorization: `Bearer ${TOKEN}` } } as RequestInit)).json() as {
        guilds: Record<string, { proxyConnectionsRefused: number; proxyConnectionsEvicted: number; proxyHandshakeTimeouts: number }>;
      };
      expect(h.guilds.main).toMatchObject({ proxyConnectionsRefused: 2, proxyConnectionsEvicted: 5, proxyHandshakeTimeouts: 3 });
      expect(h.guilds.old).toMatchObject({ proxyConnectionsRefused: 0, proxyConnectionsEvicted: 0, proxyHandshakeTimeouts: 0 });
      expect(h.guilds.none).toMatchObject({ proxyConnectionsRefused: 0, proxyConnectionsEvicted: 0, proxyHandshakeTimeouts: 0 });
    } finally {
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('GET /events requires Bearer auth, sends keepalive, and pushes SSE events over Unix socket', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-sse-'));
    const sock2 = join(dir2, 'gl.sock');
    let emitEvent!: (ev: { type: 'status' | 'state' | 'frame'; guild: string; at: number }) => void;
    const svc2 = serveGameLink({
      link: {
        guilds: new Map([['main', g]]),
        subscribe: cb => { emitEvent = cb; return () => {}; },
        close: async () => {},
      },
      socketPath: sock2,
      token: TOKEN,
      sseKeepaliveMs: 30,
    });
    const ac = new AbortController();
    try {
      const unauth = await fetch('http://gamelink/events', { unix: sock2 } as RequestInit);
      expect(unauth.status).toBe(401);

      const res = await fetch('http://gamelink/events', {
        unix: sock2,
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: ac.signal,
      } as RequestInit);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let collected = '';
      // Wait for keepalive and then push a state event.
      await Bun.sleep(50);
      emitEvent({ type: 'state', guild: 'main', at: 12345 });
      for (let i = 0; i < 20; i++) {
        const { done, value } = await Promise.race([
          reader.read(),
          Bun.sleep(300).then(() => ({ done: true, value: undefined })),
        ]);
        if (value) collected += decoder.decode(value, { stream: true });
        if (collected.includes(': keepalive') && collected.includes('"type":"state"')) break;
        if (done) break;
      }
      expect(collected).toContain(': keepalive');
      expect(collected).toContain('data: {"type":"state","guild":"main","at":12345}');
      ac.abort();
    } finally {
      ac.abort();
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('GET /events enforces MAX_SSE_CLIENTS with HTTP 429 and frees slots on client abort', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-sse-cap-'));
    const sock2 = join(dir2, 'gl.sock');
    const svc2 = serveGameLink({
      link: { guilds: new Map([['main', g]]), subscribe: () => () => {}, close: async () => {} },
      socketPath: sock2,
      token: TOKEN,
      sseKeepaliveMs: 60_000,
    });
    const controllers: AbortController[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      for (let i = 0; i < 16; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        const res = await fetch('http://gamelink/events', {
          unix: sock2,
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: ac.signal,
        } as RequestInit);
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        readers.push(reader);
        await reader.read(); // ensure stream start() registered client
      }

      const overflow = await fetch('http://gamelink/events', {
        unix: sock2,
        headers: { authorization: `Bearer ${TOKEN}` },
      } as RequestInit);
      expect(overflow.status).toBe(429);
      expect(await overflow.json()).toEqual({ error: 'too many event streams' });

      // Closing one stream frees a slot for a new subscriber.
      await readers[0]!.cancel().catch(() => {});
      controllers[0]!.abort();
      let reopenedStatus = 429;
      const acNew = new AbortController();
      controllers.push(acNew);
      for (let i = 0; i < 40; i++) {
        const res = await fetch('http://gamelink/events', {
          unix: sock2,
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: acNew.signal,
        } as RequestInit);
        reopenedStatus = res.status;
        if (reopenedStatus === 200) {
          await res.body?.cancel().catch(() => {});
          break;
        }
        await Bun.sleep(10);
      }
      expect(reopenedStatus).toBe(200);
    } finally {
      for (const r of readers) await r.cancel().catch(() => {});
      for (const ac of controllers) ac.abort();
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('F-013: createSseClient drops state events under backpressure, keeps status events, and closes after >32 drops or enqueue error', () => {
    const enqueued: string[] = [];
    let desiredSize: number | null = 1;
    let cleaned = 0;
    let closed = false;
    const decoder = new TextDecoder();
    const client = createSseClient({
      get desiredSize() { return desiredSize; },
      enqueue(chunk) { enqueued.push(decoder.decode(chunk)); },
      close() { closed = true; },
    }, () => { cleaned++; });

    client.push({ type: 'state', guild: 'main', at: 1 });
    expect(enqueued).toHaveLength(1);

    // Backpressure begins: state events are dropped, status events are kept.
    desiredSize = 0;
    for (let i = 0; i < MAX_SSE_BACKPRESSURE_DROPS; i++) {
      client.push({ type: 'state', guild: 'main', at: 100 + i });
    }
    expect(enqueued).toHaveLength(1);
    client.push({ type: 'status', guild: 'main', at: 200 });
    expect(enqueued).toHaveLength(2);
    expect(enqueued[1]).toContain('"type":"status"');
    expect(closed).toBe(false);

    // Draining resets drop count so subsequent backpressure gets a fresh window.
    desiredSize = 1;
    client.push({ type: 'state', guild: 'main', at: 300 });
    expect(enqueued).toHaveLength(3);

    desiredSize = 0;
    for (let i = 0; i < MAX_SSE_BACKPRESSURE_DROPS; i++) {
      client.push({ type: 'state', guild: 'main', at: 400 + i });
    }
    expect(closed).toBe(false);
    // The 33rd consecutive drop (>32) closes and cleans up the client.
    client.push({ type: 'state', guild: 'main', at: 999 });
    expect(closed).toBe(true);
    expect(cleaned).toBe(1);

    // Enqueue throw also closes cleanly.
    let cleaned2 = 0;
    let closed2 = false;
    const failing = createSseClient({
      desiredSize: 1,
      enqueue() { throw new Error('stream closed'); },
      close() { closed2 = true; },
    }, () => { cleaned2++; });
    failing.push({ type: 'status', guild: 'main', at: 1 });
    expect(closed2).toBe(true);
    expect(cleaned2).toBe(1);
  });

  test('F-013: stalled/unconsumed SSE Unix socket drops state events and closes cleanly to free client slot', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-sse-bp-'));
    const sock2 = join(dir2, 'gl.sock');
    let emitEvent!: (ev: { type: 'status' | 'state' | 'frame'; guild: string; at: number }) => void;
    const svc2 = serveGameLink({
      link: {
        guilds: new Map([['main', g]]),
        subscribe: cb => { emitEvent = cb; return () => {}; },
        close: async () => {},
      },
      socketPath: sock2,
      token: TOKEN,
      sseKeepaliveMs: 60_000,
    });
    const sockets: ReturnType<typeof netConnect>[] = [];
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    const controllers: AbortController[] = [];
    try {
      // Connect 1 stalled raw socket that pauses reading right after headers + ': connected'.
      const stalledSock = netConnect(sock2);
      sockets.push(stalledSock);
      await new Promise<void>((res, rej) => {
        stalledSock.once('connect', () => {
          stalledSock.write(`GET /events HTTP/1.1\r\nHost: gamelink\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
          res();
        });
        stalledSock.once('error', rej);
      });
      await new Promise<void>(res => {
        let buf = '';
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes(': connected')) {
            stalledSock.off('data', onData);
            stalledSock.pause();
            res();
          }
        };
        stalledSock.on('data', onData);
      });

      // Fill remaining 15 SSE client slots so a 17th gets 429 until the stalled client is evicted.
      for (let i = 0; i < MAX_SSE_CLIENTS - 1; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        const res = await fetch('http://gamelink/events', {
          unix: sock2,
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: ac.signal,
        } as RequestInit);
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        readers.push(reader);
        await reader.read();
      }
      const fullRes = await fetch('http://gamelink/events', {
        unix: sock2,
        headers: { authorization: `Bearer ${TOKEN}` },
      } as RequestInit);
      expect(fullRes.status).toBe(429);

      // Flood state events with a long guild name while stalledSock is paused; once socket buffer
      // backs up and >32 state events drop, the stalled client closes and frees its slot.
      const bigGuild = 'g'.repeat(32);
      let freed = false;
      for (let batch = 0; batch < 100 && !freed; batch++) {
        for (let k = 0; k < 200; k++) {
          emitEvent({ type: 'state', guild: bigGuild, at: batch * 200 + k });
        }
        await Bun.sleep(5);
        const probe = await fetch('http://gamelink/events', {
          unix: sock2,
          headers: { authorization: `Bearer ${TOKEN}` },
        } as RequestInit);
        if (probe.status === 200) {
          freed = true;
          await probe.body?.cancel().catch(() => {});
        }
      }
      expect(freed).toBe(true);
    } finally {
      for (const s of sockets) s.destroy();
      for (const r of readers) await r.cancel().catch(() => {});
      for (const ac of controllers) ac.abort();
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  }, 10_000);

  test('POST /card returns HTTP 500, logs error, and increments cardErrors when drawCard throws', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'gl-card-500-'));
    const sock2 = join(dir2, 'gl.sock');
    const logs: string[] = [];
    const failingCardGuild: ServedGuildLink = {
      ...g,
      drawCard: async () => { throw new Error('renderer crashed'); },
    };
    const svc2 = serveGameLink({
      link: { guilds: new Map([['main', failingCardGuild]]), close: async () => {} },
      socketPath: sock2,
      token: TOKEN,
      log: line => logs.push(line),
    });
    try {
      const res = await fetch('http://gamelink/guilds/main/card', {
        unix: sock2,
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'death', data: {} }),
      } as RequestInit);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'card not drawn' });
      expect(logs).toContain('[main] card not drawn: renderer crashed');

      const healthRes = await fetch('http://gamelink/health', {
        unix: sock2,
        headers: { authorization: `Bearer ${TOKEN}` },
      } as RequestInit);
      const body = await healthRes.json() as { guilds: Record<string, { cardErrors: number }> };
      expect(body.guilds.main!.cardErrors).toBe(1);
    } finally {
      await svc2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('F-006: openSseStream closes immediately on pre-aborted request signal without leaking sseClients or interval', async () => {
    const sseClients = new Set<{ push(ev: never): void; close(): void }>();
    const ac = new AbortController();
    ac.abort();
    const req = new Request('http://gamelink/events', { signal: ac.signal });
    const res = openSseStream({ sseClients, sseKeepaliveMs: 10 }, req);
    expect(res.status).toBe(200);
    expect(sseClients.size).toBe(0);
    const reader = res.body!.getReader();
    const first = await Promise.race([
      reader.read(),
      Bun.sleep(100).then(() => ({ done: false, value: new Uint8Array([0]) })),
    ]);
    expect(first.done).toBe(true);
    expect(sseClients.size).toBe(0);
  });

  test('L11: openSseStream evicts client after 4 consecutive skipped keepalives', async () => {
    expect(MAX_SKIPPED_SSE_KEEPALIVES).toBe(4);
    const sseClients = new Set<{ push(ev: never): void; close(): void }>();
    const req = new Request('http://gamelink/events');
    const res = openSseStream({ sseClients, sseKeepaliveMs: 15 }, req);
    expect(sseClients.size).toBe(1);
    // ReadableStream starts with highWaterMark=1; enqueue(': connected') brings desiredSize to 0
    // while unread, so 4 keepalive ticks must evict the stalled client without calling cancel().
    for (let i = 0; i < 40 && sseClients.size > 0; i++) await Bun.sleep(10);
    expect(sseClients.size).toBe(0);
    await res.body?.cancel().catch(() => {});
  });
});

describe('split-mode state tap over the socket', () => {
  // The bot side fetches GET /state again only when stateSeq changes (client.ts), so a served link
  // without stateSeq would freeze the state of the bot side after its first poll.
  test('serveGameLink takes only a link whose guilds count their state messages and serve their raw state', () => {
    const { g } = fakeGuild();
    const { stateSeq: _seq, ...noStateSeq } = g;
    const { rawState: _raw, ...noRawState } = g;
    const served: ServiceOptions['link'] = { guilds: new Map([['main', g]]), close: async () => {} };
    // @ts-expect-error a served guild link must have stateSeq
    const withoutStateSeq: ServiceOptions['link'] = { guilds: new Map([['main', noStateSeq]]), close: async () => {} };
    // @ts-expect-error a served guild link must have rawState
    const withoutRawState: ServiceOptions['link'] = { guilds: new Map([['main', noRawState]]), close: async () => {} };
    expect([served, withoutStateSeq, withoutRawState].map(l => l.guilds.size)).toEqual([1, 1, 1]);
  });

  test('the bot side sees every state message of the state tap, also two with the same timestamp', async () => {
    let emitRawState!: (json: string, at: number) => void;
    const local = await openLocalGameLink({
      guilds: [{
        name: 'main',
        game: {
          serverHost: '127.0.0.1',
          botPageUrl: 'http://127.0.0.1:7780/bot',
          gatewayUrl: 'ws://127.0.0.1:7780/gateway',
          proxyPort: 7790,
          fps: 15,
          account: { name: 'abc', password: 'x' },
          chromePath: null,
        },
      }],
      idleGuard: false,
      cards: false,
      startDelay: () => 60_000,
      log: () => {},
      deps: {
        sweep: () => 0,
        launch: async () => ({
          browser: { connected: true } as unknown as Browser,
          profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
          close: async () => {},
          onGone: () => {},
        }),
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => PNG,
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async o => {
          emitRawState = o.onRawState!;
          return {
            port: 7790,
            setJobActive: () => {},
            upstreamConnected: () => true,
            status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
            reconnect: () => {},
            actionsInFlight: () => 0,
            waitIdle: async () => true,
            stop: async () => {},
          };
        },
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'gl-stateseq-'));
    const sock = join(dir, 'gl.sock');
    const svc = serveGameLink({ link: local, socketPath: sock, token: TOKEN });
    const client = await connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], pollMs: 20 });
    const tick = () => (client.guilds.get('main')!.state()?.state as { tick?: number } | undefined)?.tick ?? null;
    try {
      emitRawState('{"tick":1}', 5_000);
      for (let i = 0; i < 100 && tick() !== 1; i++) await Bun.sleep(10);
      expect(tick()).toBe(1);
      // A second state message in the same millisecond: only the state sequence number tells it apart.
      emitRawState('{"tick":2}', 5_000);
      for (let i = 0; i < 100 && tick() !== 2; i++) await Bun.sleep(10);
      expect(tick()).toBe(2);
    } finally {
      await client.close();
      await svc.stop();
      await local.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('split-mode configuration', () => {
  const game = { RS_ACCOUNT: 'abc', RS_PASSWORD: 'pw', RS_SERVER_HOST: 'game.example.org' };

  test('loadGameConfig needs no Discord token and no API key', () => {
    const c = loadGameConfig({ ...game, GAMELINK_TOKEN_FILE: '/etc/gl/token' }, '/r');
    expect(c.guilds).toHaveLength(1);
    expect(c.guilds[0]!.name).toBe('main');
    expect(c.guilds[0]!.game.account.password).toBe('pw');
    expect(c.socketPath).toBe('/run/rs-gamelink/gamelink.sock');
    expect(() => loadGameConfig(game, '/r')).toThrow(/GAMELINK_TOKEN_FILE/);
    expect(() => loadGameConfig({ ...game, RS_PASSWORD: '', GAMELINK_TOKEN_FILE: '/t' }, '/r')).toThrow(/RS_PASSWORD/);
  });

  test('readTokenFile refuses a short token and never shows it', () => {
    expect(readTokenFile('/t', () => `${TOKEN}\n`)).toBe(TOKEN);
    expect(() => readTokenFile('/t', () => 'short')).toThrow(/at least 32/);
    expect(() => readTokenFile('/t', () => { throw new Error('ENOENT'); })).toThrow(/cannot be read/);
  });
});

function fakeLockFs(pid: number, running: number[]) {
  const files = new Map<string, string>();
  const deps: LockDeps = {
    pid,
    alive: p => running.includes(p),
    create(path, text) {
      if (files.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(path, text);
    },
    read(path) {
      const t = files.get(path);
      if (t === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return t;
    },
    remove: path => { files.delete(path); },
  };
  return { files, deps };
}

describe('gamelink lock file', () => {
  const path = lockPathFor(join('run', 'gamelink', 'gamelink.sock'));

  test('sits beside the socket and derives its name from the socket filename', () => {
    expect(path).toBe(join('run', 'gamelink', 'gamelink.lock'));
    expect(lockPathFor(join('run', 'rs-gamelink', 'alpha.sock'))).toBe(join('run', 'rs-gamelink', 'alpha.lock'));
    expect(lockPathFor(join('run', 'rs-gamelink', 'alpha'))).toBe(join('run', 'rs-gamelink', 'alpha.lock'));
  });

  test('multiple socket instances in the same directory hold distinct locks concurrently', () => {
    const fs = fakeLockFs(100, [100, 200, 300]);
    const alphaLock = lockPathFor(join('run', 'rs-gamelink', 'alpha.sock'));
    const betaLock = lockPathFor(join('run', 'rs-gamelink', 'beta.sock'));
    const releaseAlpha = acquireLock(alphaLock, fs.deps);
    const releaseBeta = acquireLock(betaLock, { ...fs.deps, pid: 200 });
    expect(fs.files.get(alphaLock)).toBe('100\n');
    expect(fs.files.get(betaLock)).toBe('200\n');
    expect(() => acquireLock(alphaLock, { ...fs.deps, pid: 300 })).toThrow(LockError);
    releaseAlpha();
    expect(fs.files.has(alphaLock)).toBe(false);
    expect(fs.files.get(betaLock)).toBe('200\n');
    releaseBeta();
    expect(fs.files.has(betaLock)).toBe(false);
  });

  test('a second gamelink refuses to start while the first runs; release frees the lock', () => {
    const fs = fakeLockFs(100, [100, 200]);
    const release = acquireLock(path, fs.deps);
    expect(fs.files.get(path)).toBe('100\n');
    expect(() => acquireLock(path, { ...fs.deps, pid: 200 })).toThrow(LockError);
    release();
    expect(fs.files.has(path)).toBe(false);
    acquireLock(path, { ...fs.deps, pid: 200 });
    expect(fs.files.get(path)).toBe('200\n');
  });

  test('takes over a stale lock whose pid does not run, or that holds no pid', () => {
    const fs = fakeLockFs(300, [300]);
    fs.files.set(path, '100\n');
    acquireLock(path, fs.deps);
    expect(fs.files.get(path)).toBe('300\n');
    fs.files.set(path, 'garbage');
    acquireLock(path, fs.deps);
    expect(fs.files.get(path)).toBe('300\n');
  });

  test('release does not remove a lock that another process took over', () => {
    const fs = fakeLockFs(100, [100]);
    const release = acquireLock(path, fs.deps);
    fs.files.set(path, '999\n');
    release();
    expect(fs.files.get(path)).toBe('999\n');
  });

  test('works on a real directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamelink-lock-'));
    try {
      const p = lockPathFor(join(dir, 'gl.sock'));
      const release = acquireLock(p);
      expect(() => acquireLock(p, { pid: process.pid + 1, alive: () => true, create: (f, t) => writeFileSync(f, t, { flag: 'wx' }), read: f => readFileSync(f, 'utf8'), remove: f => rmSync(f, { force: true }) })).toThrow(LockError);
      release();
      expect(existsSync(p)).toBe(false);
      // Stale lock takeover cleans up cleanly with real defaultLockDeps (no leftover .reclaim dir).
      writeFileSync(p, '99999999\n');
      const release2 = acquireLock(p);
      expect(existsSync(`${p}.reclaim`)).toBe(false);
      release2();
      expect(existsSync(p)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('defaultLockDeps Linux alive() verifies /proc/<pid>/cmdline and treats EPERM as not ours', () => {
    const bunDeps = defaultLockDeps({
      platform: 'linux',
      kill: () => {},
      readCmdline: () => 'bun\0src/gamelink/main.ts\0',
    });
    expect(bunDeps.alive(123)).toBe(true);

    const gamelinkDeps = defaultLockDeps({
      platform: 'linux',
      kill: () => {},
      readCmdline: () => '/usr/local/bin/gamelink\0',
    });
    expect(gamelinkDeps.alive(123)).toBe(true);

    const otherProcDeps = defaultLockDeps({
      platform: 'linux',
      kill: () => {},
      readCmdline: () => '/bin/sleep\x00100\x00',
    });
    expect(otherProcDeps.alive(123)).toBe(false);

    const enoentDeps = defaultLockDeps({
      platform: 'linux',
      kill: () => {},
      readCmdline: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    });
    expect(enoentDeps.alive(123)).toBe(false);

    const epermLinux = defaultLockDeps({
      platform: 'linux',
      kill: () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); },
    });
    expect(epermLinux.alive(123)).toBe(false);

    const epermWin = defaultLockDeps({
      platform: 'win32',
      kill: () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); },
    });
    expect(epermWin.alive(123)).toBe(true);
  });

  test('reclaim() renames and removes a stale .reclaim directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamelink-reclaim-'));
    try {
      const p = lockPathFor(join(dir, 'gl.sock'));
      const reclaimDir = `${p}.reclaim`;
      mkdirSync(reclaimDir);
      const old = new Date(Date.now() - 20_000);
      utimesSync(reclaimDir, old, old);
      writeFileSync(p, '99999999\n');
      const release = acquireLock(p);
      expect(existsSync(reclaimDir)).toBe(false);
      release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gamelink client timeouts and abort', () => {
  // requestTimeoutMs also limits each ordinary request of the client. With the test files in
  // parallel, such a request can take longer than 25 ms, so the limit is 250 ms here. The slow
  // call takes 500 ms, which is longer than the limit, so it passes only with the override.
  test('logout() uses a 45_000 ms timeout override instead of requestTimeoutMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamelink-client-logout-'));
    const sock = join(dir, 'gl.sock');
    const { g } = fakeGuild();
    const slowLogout: ServedGuildLink = {
      ...g,
      logout: async () => {
        await Bun.sleep(500);
        return true;
      },
    };
    const service = serveGameLink({ link: { guilds: new Map([['main', slowLogout]]), close: async () => {} }, socketPath: sock, token: TOKEN });
    let client: GameLink | undefined;
    try {
      client = await connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], requestTimeoutMs: 250, pollMs: 5_000 });
      expect(await client.guilds.get('main')!.logout()).toBe(true);
    } finally {
      await client?.close();
      await service.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('drawCard() uses a 45_000 ms timeout override instead of requestTimeoutMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamelink-client-card-'));
    const sock = join(dir, 'gl.sock');
    const { g } = fakeGuild();
    const slowCard: ServedGuildLink = {
      ...g,
      drawCard: async () => {
        await Bun.sleep(500);
        return PNG;
      },
    };
    const service = serveGameLink({ link: { guilds: new Map([['main', slowCard]]), close: async () => {} }, socketPath: sock, token: TOKEN });
    let client: GameLink | undefined;
    try {
      client = await connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], requestTimeoutMs: 250, pollMs: 5_000 });
      const png = await client.guilds.get('main')!.drawCard('death', {} as never);
      expect([...png!]).toEqual([...PNG]);
    } finally {
      await client?.close();
      await service.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('close() aborts an in-flight poll() without waiting for server timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gamelink-client-abort-'));
    const sock = join(dir, 'gl.sock');
    let stateCalls = 0;
    const { g } = fakeGuild();
    const hangingState: GuildLink = {
      ...g,
      state: () => {
        stateCalls++;
        return { state: { tick: stateCalls }, at: Date.now() };
      },
    };
    // Intercept raw /state on second poll by returning slow response? Use a custom slow server.
    const logs: string[] = [];
    let pollCount = 0;
    const server = Bun.serve({
      unix: sock,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/status')) return Response.json({ account: 'abc', proxyPort: 7790, bootToken: 'bt', tab: 'in_game', tabReason: null, actionsInFlight: 0, proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' }, inGame: true, framesActive: false, frameAt: null });
        if (url.pathname.endsWith('/job')) return Response.json({ ok: true });
        if (url.pathname.endsWith('/frames/stop')) return Response.json({ ok: true });
        if (url.pathname.endsWith('/state')) {
          pollCount++;
          if (pollCount >= 2) await Bun.sleep(5_000);
          return Response.json({ state: null, ageMs: null });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const client = await connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], pollMs: 20, requestTimeoutMs: 5_000, log: l => logs.push(l) });
      // A busy machine can need more than one poll period to send the second poll.
      for (let i = 0; i < 300 && pollCount < 2; i++) await Bun.sleep(10);
      expect(pollCount).toBeGreaterThanOrEqual(2);
      const t0 = Date.now();
      await client.close();
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(logs.some(l => l.includes('poll failed'))).toBe(false);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
    void hangingState;
  });
});

describe('operator signals', () => {
  function fakeLocal(names: string[], failing: string | null) {
    const calls: string[] = [];
    const guilds = new Map<string, LocalGuildLink>();
    for (const name of names) {
      const { g } = fakeGuild();
      guilds.set(name, {
        ...g, name,
        relog: async () => { calls.push(`relog:${name}`); if (name === failing) throw new Error('page closed'); return true; },
        reconnectProxy: () => { calls.push(`reconnect:${name}`); if (name === failing) throw new Error('stopped'); },
      });
    }
    const link: LocalGameLink = { guilds, close: async () => {} };
    return { link, calls };
  }

  test('relogAll relogs every guild; one failure does not stop the others', async () => {
    const { link, calls } = fakeLocal(['a', 'b'], 'a');
    const lines: string[] = [];
    await relogAll(link, l => lines.push(l));
    expect(calls.sort()).toEqual(['relog:a', 'relog:b']);
    expect(lines).toContain('[a] relog failed: page closed');
    expect(lines).toContain('[b] logged out; the login follows');
  });

  test('reconnectAll reconnects every proxy; one failure does not stop the others', () => {
    const { link, calls } = fakeLocal(['a', 'b'], 'a');
    const lines: string[] = [];
    reconnectAll(link, l => lines.push(l));
    expect(calls).toEqual(['reconnect:a', 'reconnect:b']);
    expect(lines).toEqual(['[a] proxy reconnect failed: stopped']);
  });
});
