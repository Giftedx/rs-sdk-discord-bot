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

    // setJobActive updates cached bootToken immediately without waiting for poll.
    await g.setJobActive(true);
    expect(g.bootToken).toBe('bt-active');

    await client.close();
  });
});
