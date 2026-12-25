import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectGameLink, gamelinkWaitReason } from './client';

const TOKEN = 'b'.repeat(40);
const dirs: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

function makeSock(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gl-client-'));
  dirs.push(dir);
  return join(dir, 'gl.sock');
}

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('gamelink client', () => {
  test('gamelinkWaitReason translates Unix socket errors into clear messages', () => {
    expect(gamelinkWaitReason(Object.assign(new Error('nope'), { code: 'ENOENT' }), '/tmp/a.sock')).toBe('no socket at /tmp/a.sock yet');
    expect(gamelinkWaitReason(Object.assign(new Error('nope'), { code: 'ECONNREFUSED' }), '/tmp/a.sock')).toBe('nothing listens on /tmp/a.sock yet');
  });

  test('connectGameLink aborts immediately and mid-connect when signal aborts', async () => {
    const pre = new AbortController();
    pre.abort();
    await expect(connectGameLink({ socketPath: '/tmp/nonexistent.sock', token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], signal: pre.signal }))
      .rejects.toThrow(/aborted/);

    const sock = makeSock();
    const ctrl = new AbortController();
    const srv = Bun.serve({
      unix: sock,
      async fetch() {
        await Bun.sleep(5_000);
        return Response.json({});
      },
    });
    servers.push(srv);
    const p = connectGameLink({ socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 25);
    await expect(p).rejects.toThrow();
  });

  test('close() is memoized, skips queued frameOps after close, and runs job+frames/stop in parallel with closeTimeoutMs', async () => {
    const sock = makeSock();
    const calls: string[] = [];
    let bootToken = 'bt-1';
    let releaseStart!: () => void;
    const startGate = new Promise<void>(r => { releaseStart = r; });
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        calls.push(path);
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken,
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/frames/start')) {
          await startGate;
          return Response.json({ ok: true });
        }
        if (path.endsWith('/job') || path.endsWith('/frames/stop')) {
          await Bun.sleep(40);
          if (path.endsWith('/job')) bootToken = 'bt-2';
          return Response.json({ ok: true, bootToken });
        }
        return Response.json({ state: null, ageMs: null });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 5_000, closeTimeoutMs: 500,
    });
    const g = client.guilds.get('main')!;
    expect(g.bootToken).toBe('bt-2');

    // Queue startFrames (blocks in flight) then stopFrames (queued behind it); close() must skip the queued op.
    g.startFrames();
    await Bun.sleep(15);
    g.stopFrames();
    const callsBeforeClose = calls.length;
    const c1 = client.close();
    const c2 = client.close();
    releaseStart();
    await Promise.all([c1, c2]);
    // Only 1 /job and 1 /frames/stop from close() (the queued stopFrames was skipped, and c1/c2 memoized).
    const postClose = calls.slice(callsBeforeClose);
    expect(postClose.filter(p => p.endsWith('/job'))).toHaveLength(1);
    expect(postClose.filter(p => p.endsWith('/frames/stop'))).toHaveLength(1);
  });

  test('skips GET /state when stateAt unchanged, gates framesWanted on frameOpsInFlight, and updates bootToken on setJobActive', async () => {
    const sock = makeSock();
    let stateGets = 0;
    let stateAt: number | null = 100;
    let framesActive = false;
    let bootToken = 'bt-init';
    let releaseFrameStart!: () => void;
    const frameStartGate = new Promise<void>(r => { releaseFrameStart = r; });

    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'world1.example', proxyPort: 7790, bootToken,
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive, frameAt: null, stateAt,
          });
        }
        if (path.endsWith('/state')) {
          stateGets++;
          return Response.json({ state: { tick: stateGets }, ageMs: 5 });
        }
        if (path.endsWith('/frames/start')) {
          await frameStartGate;
          framesActive = true;
          return Response.json({ ok: true });
        }
        if (path.endsWith('/job')) {
          const body = await req.json() as { active: boolean };
          if (!body.active) bootToken = 'bt-next';
          else bootToken = 'bt-active';
          return Response.json({ ok: true, bootToken });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 25,
    });
    const g = client.guilds.get('main')!;
    expect(g.serverHost).toBe('world1.example');
    expect(stateGets).toBe(1);

    // Wait several poll cycles with unchanged stateAt: GET /state must NOT be called again.
    await Bun.sleep(90);
    expect(stateGets).toBe(1);

    // Advance stateAt: GET /state fetches once more.
    stateAt = 200;
    await Bun.sleep(60);
    expect(stateGets).toBe(2);

    // Start frames while server still reports framesActive = false: poll must not clobber framesWanted while frameOpsInFlight > 0.
    g.startFrames();
    expect(g.framesActive()).toBe(true);
    await Bun.sleep(60);
    expect(g.framesActive()).toBe(true);
    releaseFrameStart();

    // setJobActive updates cached bootToken immediately without waiting for poll, and returns { bootToken }.
    const resActive = await g.setJobActive(true);
    expect(resActive).toEqual({ bootToken: 'bt-active' });
    expect(g.bootToken).toBe('bt-active');

    await client.close();
  });

  test('setJobActive bootToken is not overwritten by an earlier in-flight poll()', async () => {
    const sock = makeSock();
    let bootToken = 'bt-1';
    let statusCalls = 0;
    let releaseSlowStatus!: () => void;
    const slowStatusGate = new Promise<void>(r => { releaseSlowStatus = r; });

    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          statusCalls++;
          // Initial connect status + initial poll (1,2) are fast; 3rd status (poll in flight during setJobActive) stalls with stale token.
          if (statusCalls === 3) {
            const stale = bootToken;
            await slowStatusGate;
            return Response.json({
              account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: stale,
              tab: 'in_game', tabReason: null, actionsInFlight: 0,
              proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
              inGame: true, framesActive: false, frameAt: null, stateAt: null,
            });
          }
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken,
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/job')) {
          const body = await req.json() as { active: boolean };
          bootToken = body.active ? 'bt-job-on' : 'bt-job-off';
          return Response.json({ ok: true, bootToken });
        }
        return Response.json({ state: null, ageMs: null });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 20, sse: false,
    });
    const g = client.guilds.get('main')!;
    // Wait until poll #3 is blocked on slowStatusGate.
    for (let i = 0; i < 40 && statusCalls < 3; i++) await Bun.sleep(5);
    expect(statusCalls).toBe(3);

    // setJobActive(true) updates bootToken while poll #3 is in flight with stale token.
    const ret = await g.setJobActive(true);
    expect(ret).toEqual({ bootToken: 'bt-job-on' });
    expect(g.bootToken).toBe('bt-job-on');

    // Release delayed poll #3 carrying stale 'bt-job-off'; bootToken must remain 'bt-job-on'.
    releaseSlowStatus();
    await Bun.sleep(15);
    expect(g.bootToken).toBe('bt-job-on');

    await client.close();
  });

  test('close() aborts hanging in-flight frameOps without waiting for requestTimeoutMs', async () => {
    const sock = makeSock();
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/frames/start')) {
          await Bun.sleep(10_000);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 5_000, requestTimeoutMs: 10_000, closeTimeoutMs: 200, sse: false,
    });
    const g = client.guilds.get('main')!;
    g.startFrames();
    await Bun.sleep(20);
    const t0 = Date.now();
    await client.close();
    expect(Date.now() - t0).toBeLessThan(400);
  });

  test('subscribes to GET /events over Unix socket, triggers refresh + onEvent, and reconnects with backoff', async () => {
    const sock = makeSock();
    let sseConnections = 0;
    let stateAt = 1;
    let statusTab = 'starting';
    const encoder = new TextEncoder();
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/events') {
          sseConnections++;
          const connNum = sseConnections;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(': connected\n\n'));
              if (connNum === 1) {
                setTimeout(() => {
                  statusTab = 'in_game';
                  stateAt = 2;
                  try {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'status', guild: 'main', at: 100 })}\n\n`));
                    controller.close(); // trigger reconnect backoff
                  } catch {}
                }, 20);
              } else {
                setTimeout(() => {
                  stateAt = 3;
                  try {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'state', guild: 'main', at: 200 })}\n\n`));
                  } catch {}
                }, 20);
              }
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
        }
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: statusTab, tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: statusTab === 'in_game', framesActive: false, frameAt: null, stateAt,
          });
        }
        if (path.endsWith('/state')) {
          return Response.json({ state: { seq: stateAt }, ageMs: 1 });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const events: Array<{ guild: string; kind: string }> = [];
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000, // long poll interval to prove SSE drove the refresh
      sseBackoffMs: 25,
      onEvent: (guild, kind) => events.push({ guild, kind }),
    });
    const g = client.guilds.get('main')!;
    for (let i = 0; i < 60 && (events.length < 4 || (g.state()?.state as { seq?: number } | undefined)?.seq !== 3); i++) {
      await Bun.sleep(15);
    }
    expect(sseConnections).toBeGreaterThanOrEqual(2);
    // The event of the first stream, then one refresh for the gap after the reconnect, then the event of the second stream.
    expect(events.map(e => e.kind)).toEqual(['status', 'status', 'state', 'state']);
    expect(g.tabStatus()).toBe('in_game');
    expect(g.state()?.state).toEqual({ seq: 3 });

    await client.close();
  });

  test('an open event stream outlives the request timeout', async () => {
    const sock = makeSock();
    let streams = 0;
    let beats: ReturnType<typeof setInterval> | undefined;
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/events') {
          streams++;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              beats = setInterval(() => { try { controller.enqueue(new TextEncoder().encode(': beat\n\n')); } catch { /* closed */ } }, 20);
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        }
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt', tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' }, inGame: true, framesActive: false, frameAt: null, stateAt: 1,
          });
        }
        return Response.json(path.endsWith('/state') ? { state: { seq: 1 }, ageMs: 1 } : { ok: true });
      },
    });
    servers.push(srv);
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }], pollMs: 60_000, requestTimeoutMs: 150, sseBackoffMs: 10,
    });
    await Bun.sleep(500);
    expect(streams).toBe(1);
    clearInterval(beats);
    await client.close();
  });

  test('SSE loop backs off and recovers after transient 429 and 503 responses', async () => {
    const sock = makeSock();
    let sseAttempts = 0;
    let stateAt = 1;
    const encoder = new TextEncoder();
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/events') {
          sseAttempts++;
          if (sseAttempts === 1) return new Response('too many', { status: 429 });
          if (sseAttempts === 2) return new Response('unavailable', { status: 503 });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(': connected\n\n'));
              setTimeout(() => {
                stateAt = 99;
                try {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'state', guild: 'main', at: 500 })}\n\n`));
                } catch {}
              }, 15);
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
        }
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt,
          });
        }
        if (path.endsWith('/state')) {
          return Response.json({ state: { seq: stateAt }, ageMs: 1 });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const events: Array<{ guild: string; kind: string }> = [];
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000,
      sseBackoffMs: 15,
      onEvent: (guild, kind) => events.push({ guild, kind }),
    });
    const g = client.guilds.get('main')!;
    for (let i = 0; i < 60 && (events.length < 1 || (g.state()?.state as { seq?: number } | undefined)?.seq !== 99); i++) {
      await Bun.sleep(15);
    }
    expect(sseAttempts).toBeGreaterThanOrEqual(3);
    expect(events).toEqual([{ guild: 'main', kind: 'state' }]);
    expect(g.state()?.state).toEqual({ seq: 99 });

    await client.close();
  });

  test('SSE onEvent fires only after triggerPoll() refreshes cached status and state (including pendingRefresh)', async () => {
    const sock = makeSock();
    let statusCalls = 0;
    let tab: 'starting' | 'in_game' = 'starting';
    let stateAt = 1;
    let releaseStalePoll!: () => void;
    const stalePollGate = new Promise<void>(r => { releaseStalePoll = r; });
    let releaseRefreshState!: () => void;
    const refreshStateGate = new Promise<void>(r => { releaseRefreshState = r; });
    let sendSse!: (payload: Record<string, unknown>) => void;
    const encoder = new TextEncoder();

    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/events') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(': connected\n\n'));
              sendSse = payload => {
                try {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
                } catch {}
              };
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
        }
        if (path.endsWith('/status')) {
          statusCalls++;
          // Status call #3 is the periodic poll already in flight before the SSE event arrives.
          if (statusCalls === 3) {
            const staleTab = tab;
            const staleStateAt = stateAt;
            await stalePollGate;
            return Response.json({
              account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
              tab: staleTab, tabReason: null, actionsInFlight: 0,
              proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
              inGame: staleTab === 'in_game', framesActive: false, frameAt: null, stateAt: staleStateAt,
            });
          }
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab, tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: tab === 'in_game', framesActive: false, frameAt: null, stateAt,
          });
        }
        if (path.endsWith('/state')) {
          if (stateAt === 2) await refreshStateGate;
          return Response.json({ state: { seq: stateAt }, ageMs: 1 });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const snapshots: Array<{ guild: string; kind: string; tab: string; state: unknown }> = [];
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 25,
      onEvent: (guild, kind) => {
        const gl = client.guilds.get(guild)!;
        snapshots.push({ guild, kind, tab: gl.tabStatus(), state: gl.state()?.state });
      },
    });
    const g = client.guilds.get('main')!;
    expect(g.tabStatus()).toBe('starting');
    expect(g.state()?.state).toEqual({ seq: 1 });

    // Wait until periodic poll #3 is blocked in flight with pre-event stale state, and SSE is connected.
    for (let i = 0; i < 60 && (statusCalls < 3 || !sendSse); i++) await Bun.sleep(10);
    expect(statusCalls).toBe(3);

    // Server advances and emits SSE event while poll #3 is still in flight -> queues pendingRefresh.
    tab = 'in_game';
    stateAt = 2;
    sendSse({ type: 'status', guild: 'main', at: 100 });
    await Bun.sleep(20);
    expect(snapshots).toHaveLength(0);

    // Release stale poll #3: onEvent must still wait for the queued pendingRefresh poll to finish /state.
    releaseStalePoll();
    await Bun.sleep(20);
    expect(snapshots).toHaveLength(0);

    // Release /state for the queued pendingRefresh poll: onEvent sees updated tabStatus() and state().
    releaseRefreshState();
    for (let i = 0; i < 60 && snapshots.length < 1; i++) await Bun.sleep(10);
    expect(snapshots).toEqual([
      { guild: 'main', kind: 'status', tab: 'in_game', state: { seq: 2 } },
    ]);

    await client.close();
  });

  test('health() fetches /health with bearer auth and returns null on error or after close', async () => {
    const sock = makeSock();
    let authHeader = '';
    let statusCode = 200;
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path === '/health') {
          authHeader = req.headers.get('authorization') ?? '';
          if (statusCode !== 200) return new Response('err', { status: statusCode });
          return Response.json({
            uptimeMs: 123,
            authFailures: 1,
            browser: { connected: true, pid: 42, processCount: 3, pssMb: 512 },
            shm: { totalBytes: 1000, freeBytes: 400, usedBytes: 600 },
            guilds: { main: { tab: 'in_game', proxyConnected: true, cardErrors: 0, proxyAuthFailures: 0 } },
          });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 5_000, sse: false,
    });
    const snap = await client.health?.();
    expect(authHeader).toBe(`Bearer ${TOKEN}`);
    expect(snap).toEqual({
      uptimeMs: 123,
      authFailures: 1,
      browser: { connected: true, pid: 42, processCount: 3, pssMb: 512 },
      shm: { totalBytes: 1000, freeBytes: 400, usedBytes: 600 },
      guilds: { main: { tab: 'in_game', proxyConnected: true, cardErrors: 0, proxyAuthFailures: 0 } },
    });

    statusCode = 503;
    expect(await client.health?.()).toBeNull();

    await client.close();
    statusCode = 200;
    expect(await client.health?.()).toBeNull();
  });

  test('close() aborts an in-flight setJobActive(false) retry immediately', async () => {
    const sock = makeSock();
    let failJob = false;
    let jobCallsAfterFail = 0;
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/job')) {
          if (failJob) {
            jobCallsAfterFail++;
            return new Response('unavailable', { status: 503 });
          }
          return Response.json({ ok: true, bootToken: 'bt' });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000, sse: false,
    });
    const g = client.guilds.get('main')!;
    failJob = true;
    const jobP = g.setJobActive(false);
    // Wait until attempt 1 failed and retry sleep is underway.
    for (let i = 0; i < 40 && jobCallsAfterFail < 1; i++) await Bun.sleep(5);
    expect(jobCallsAfterFail).toBe(1);

    const t0 = Date.now();
    await Promise.all([client.close(), jobP]);
    expect(Date.now() - t0).toBeLessThan(350);
    // Only attempt 1 + close()'s own cleanup POST /job (no extra 1s retries).
    expect(jobCallsAfterFail).toBeLessThanOrEqual(2);
  });

  test('waitIdle(NaN) clamps timeout to 0 and returns false without throwing', async () => {
    const sock = makeSock();
    const idleBodies: Array<{ timeoutMs: unknown }> = [];
    const logs: string[] = [];
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 1,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/idle')) {
          idleBodies.push(await req.json() as { timeoutMs: unknown });
          return Response.json({ idle: false });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000, sse: false, log: l => logs.push(l),
    });
    const g = client.guilds.get('main')!;
    expect(await g.waitIdle(Number.NaN)).toBe(false);
    expect(idleBodies).toEqual([{ timeoutMs: 0 }]);
    expect(logs.some(l => l.includes('idle wait failed'))).toBe(false);
    await client.close();
  });

  test('SSE loop terminates cleanly without retrying on 401, 404, and 405', async () => {
    for (const status of [401, 404, 405] as const) {
      const sock = makeSock();
      let sseAttempts = 0;
      const srv = Bun.serve({
        unix: sock,
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path === '/events') {
            sseAttempts++;
            return new Response('stop', { status });
          }
          if (path.endsWith('/status')) {
            return Response.json({
              account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
              tab: 'in_game', tabReason: null, actionsInFlight: 0,
              proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
              inGame: true, framesActive: false, frameAt: null, stateAt: null,
            });
          }
          return Response.json({ ok: true });
        },
      });
      servers.push(srv);

      const client = await connectGameLink({
        socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
        pollMs: 60_000, sseBackoffMs: 10,
      });
      await Bun.sleep(60);
      expect(sseAttempts).toBe(1);
      await client.close();
    }
  });

  test('multi-guild connectGameLink rolls back already-connected guilds when a later guild fails', async () => {
    const sock = makeSock();
    const guildACalls: string[] = [];
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.startsWith('/guilds/a/')) guildACalls.push(`${req.method} ${path}`);
        if (path === '/guilds/a/status') {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path === '/guilds/b/status') {
          return Response.json({
            account: 'wrong-account', serverHost: 'h1', proxyPort: 7791, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    await expect(connectGameLink({
      socketPath: sock,
      token: TOKEN,
      guilds: [{ name: 'a', account: 'abc' }, { name: 'b', account: 'def' }],
      pollMs: 25,
      sse: false,
    })).rejects.toThrow(/another account/);

    // connectGuild('a') ran job=false at connect, and rollback close() ran job=false + frames/stop and cleared its poll timer.
    expect(guildACalls.filter(c => c === 'POST /guilds/a/job')).toHaveLength(2);
    expect(guildACalls).toContain('POST /guilds/a/frames/stop');
    const callsAtRollback = guildACalls.length;
    await Bun.sleep(60);
    expect(guildACalls.length).toBe(callsAtRollback);
  });

  test('F-014: wall-clock Date.now jumps do not falsely trigger stale() or freeze bootToken updates', async () => {
    const sock = makeSock();
    let bootToken = 'bt-init';
    let monoMs = 1_000;
    let wallOffset = 0;
    const realDateNow = Date.now;
    Date.now = () => realDateNow() + wallOffset;

    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken,
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/job')) {
          const body = await req.json() as { active: boolean };
          bootToken = body.active ? 'bt-on' : 'bt-off';
          return Response.json({ ok: true, bootToken });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    let client: Awaited<ReturnType<typeof connectGameLink>> | undefined;
    try {
      client = await connectGameLink({
        socketPath: sock,
        token: TOKEN,
        guilds: [{ name: 'main', account: 'abc' }],
        pollMs: 25,
        staleMs: 5_000,
        sse: false,
        monotonicNow: () => monoMs,
      });
      const g = client.guilds.get('main')!;
      expect(g.tabStatus()).toBe('in_game');

      // Wall clock jumps +120s into the future while monotonic clock stays steady -> NOT stale.
      wallOffset = 120_000;
      expect(g.tabStatus()).toBe('in_game');
      expect(g.proxyStatus().connected).toBe(true);

      // setJobActive while wall clock is at +120s, then wall clock jumps backward -240s.
      await g.setJobActive(true);
      expect(g.bootToken).toBe('bt-on');
      wallOffset = -120_000;

      // Subsequent server bootToken rotation must NOT be frozen by backward Date.now jump.
      bootToken = 'bt-rotated';
      for (let i = 0; i < 40 && g.bootToken !== 'bt-rotated'; i++) await Bun.sleep(10);
      expect(g.bootToken).toBe('bt-rotated');

      // Advancing monotonicNow past staleMs marks the link stale.
      monoMs += 6_000;
      expect(g.tabStatus()).toBe('out_of_game');
      expect(g.proxyStatus().connected).toBe(false);
    } finally {
      Date.now = realDateNow;
      await client?.close();
    }
  });

  test('F-003: fetches GET /state on same-ms updates via stateSeq and parses /state lazily on state() read', async () => {
    const sock = makeSock();
    let stateSeq = 1;
    const stateAt = 1_000;
    let stateGets = 0;
    let statesHeld = 0; // the client asks for the status again only after it stored the last state
    let payload = { tick: 1 };
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          statesHeld = stateGets;
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt, stateSeq,
          });
        }
        if (path.endsWith('/state')) {
          stateGets++;
          return Response.json({ state: payload, ageMs: 2 });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const origParse = JSON.parse;
    let stateParseCount = 0;
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (typeof text === 'string' && text.includes('"tick"')) stateParseCount++;
      return origParse(text, reviver);
    }) as typeof JSON.parse;

    let client: Awaited<ReturnType<typeof connectGameLink>> | undefined;
    try {
      client = await connectGameLink({
        socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
        pollMs: 25, sse: false,
      });
      const g = client.guilds.get('main')!;
      expect(stateGets).toBe(1);
      // Lazy parse: poll() fetched /state text without parsing until state() is read.
      expect(stateParseCount).toBe(0);

      // Same-ms update (stateAt identical, stateSeq incremented): must fetch GET /state again.
      stateSeq = 2;
      payload = { tick: 2 };
      for (let i = 0; i < 200 && statesHeld < 2; i++) await Bun.sleep(10); // exits at the first refetch; the slack covers a loaded machine
      expect(stateGets).toBe(2);
      expect(stateParseCount).toBe(0);

      // Reading state() parses once and caches across repeated reads.
      expect(g.state()?.state).toEqual({ tick: 2 });
      expect(g.state()?.state).toEqual({ tick: 2 });
      expect(stateParseCount).toBe(1);

      // Unchanged stateSeq on subsequent polls does not refetch.
      await Bun.sleep(60);
      expect(stateGets).toBe(2);
    } finally {
      JSON.parse = origParse;
      await client?.close();
    }
  });

  test('F-006: startSseLoop caps buffer at 64 KB and reconnects on overflow', async () => {
    const sock = makeSock();
    let sseConnections = 0;
    let stateAt = 1;
    let stateSeq = 1;
    const encoder = new TextEncoder();
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/events') {
          sseConnections++;
          const conn = sseConnections;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(': connected\n\n'));
              if (conn === 1) {
                // Send >64 KB without a frame delimiter (\n\n) and leave stream open.
                controller.enqueue(encoder.encode(`data: ${'x'.repeat(70_000)}`));
              } else {
                setTimeout(() => {
                  stateAt = 2;
                  stateSeq = 2;
                  try {
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'state', guild: 'main', at: 200 })}\n\n`));
                  } catch {}
                }, 15);
              }
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
        }
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt, stateSeq,
          });
        }
        if (path.endsWith('/state')) {
          return Response.json({ state: { seq: stateSeq }, ageMs: 1 });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);

    const events: Array<{ guild: string; kind: string }> = [];
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000,
      sseBackoffMs: 15,
      onEvent: (guild, kind) => events.push({ guild, kind }),
    });
    const g = client.guilds.get('main')!;
    for (let i = 0; i < 60 && events.length < 3; i++) {
      await Bun.sleep(15);
    }
    expect(sseConnections).toBeGreaterThanOrEqual(2);
    // One refresh (status, state) for the events of the gap, then the event of the second connection.
    expect(events.slice(0, 3).map(e => e.kind)).toEqual(['status', 'state', 'state']);
    expect(g.state()?.state).toEqual({ seq: 2 });
    await client.close();
  });

  test('M9: close() aborts in-flight waitIdle, frame, portrait, drawCard, login, and logout immediately', async () => {
    const sock = makeSock();
    const srv = Bun.serve({
      unix: sock,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        if (path.endsWith('/job') || path.endsWith('/frames/stop')) {
          return Response.json({ ok: true });
        }
        await Bun.sleep(10_000);
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000, requestTimeoutMs: 10_000, closeTimeoutMs: 200, sse: false,
    });
    const g = client.guilds.get('main')!;
    const ops = [
      g.waitIdle(10_000),
      g.frame(),
      g.portrait(),
      g.drawCard('level_up', { skill: 'Attack', level: 2, xp: 100 }),
      g.login(),
      g.logout(),
    ];
    const settledP = Promise.allSettled(ops);
    await Bun.sleep(20);
    const t0 = Date.now();
    await client.close();
    const settled = await settledP;
    expect(Date.now() - t0).toBeLessThan(500);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: false });
    expect(settled[1]).toEqual({ status: 'fulfilled', value: null });
    expect(settled[2]).toEqual({ status: 'fulfilled', value: null });
    expect(settled[3]!.status).toBe('rejected');
    expect(settled[4]!.status).toBe('rejected');
    expect(settled[5]!.status).toBe('rejected');
  });

  test('M9: SSE per-read idle watchdog reconnects and joins multi-line data: frames with newline', async () => {
    const sock = makeSock();
    let sseConnections = 0;
    const encoder = new TextEncoder();
    const srv = Bun.serve({
      unix: sock,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/events') {
          sseConnections++;
          const conn = sseConnections;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(': connected\n\n'));
              if (conn === 1) {
                // Stay silent to trip sseIdleTimeoutMs.
                return;
              }
              setTimeout(() => {
                try {
                  controller.enqueue(encoder.encode('data: {"type":"status",\ndata: "guild":"main","at":123}\n\n'));
                } catch {}
              }, 10);
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
        }
        if (path.endsWith('/status')) {
          return Response.json({
            account: 'abc', serverHost: 'h1', proxyPort: 7790, bootToken: 'bt',
            tab: 'in_game', tabReason: null, actionsInFlight: 0,
            proxy: { connected: true, lastError: null, reconnects: 0, gateway: 'direct' },
            inGame: true, framesActive: false, frameAt: null, stateAt: null,
          });
        }
        return Response.json({ ok: true });
      },
    });
    servers.push(srv);
    const events: Array<{ guild: string; kind: string }> = [];
    const logs: string[] = [];
    const client = await connectGameLink({
      socketPath: sock, token: TOKEN, guilds: [{ name: 'main', account: 'abc' }],
      pollMs: 60_000, sseBackoffMs: 15, sseIdleTimeoutMs: 50,
      log: l => logs.push(l),
      onEvent: (guild, kind) => events.push({ guild, kind }),
    });
    for (let i = 0; i < 60 && events.length < 3; i++) await Bun.sleep(15);
    expect(sseConnections).toBeGreaterThanOrEqual(2);
    expect(logs.some(l => l.includes('idle watchdog expired'))).toBe(true);
    expect(events.slice(0, 3).map(e => e.kind)).toEqual(['status', 'state', 'status']);
    await client.close();
  });
});
