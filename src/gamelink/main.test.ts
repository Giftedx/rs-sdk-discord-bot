import { describe, expect, test } from 'bun:test';
import type { Browser } from 'puppeteer';
import type { GameConfig } from '../shared/game-config';
import type { ProfiledBrowser } from './browser-profile';
import type { LocalGameLink } from './link';
import { runGamelinkMain } from './main';
import { sdNotify, startWatchdog } from './sd-notify';

function makeCfg(): GameConfig {
  return {
    socketPath: '/tmp/nonexistent-gl-main-test.sock',
    tokenFile: '/tmp/nonexistent-token',
    idleGuard: true,
    cards: false,
    guilds: [
      {
        name: 'main',
        game: {
          serverHost: '127.0.0.1',
          botPageUrl: 'http://127.0.0.1:7780/bot',
          gatewayUrl: 'ws://127.0.0.1:7780/gateway',
          proxyPort: 7790,
          fps: 15,
          account: { name: 'secretacct', password: 'secretpassword123' },
          chromePath: null,
        } as unknown as GameConfig['guilds'][number]['game'],
      },
    ],
  } as unknown as GameConfig;
}

describe('sdNotify & watchdog', () => {
  test('sdNotify is a safe no-op when NOTIFY_SOCKET is unset and sends when set', () => {
    expect(sdNotify('READY=1', { env: {} })).toBe(false);
    const sent: [string, string][] = [];
    expect(sdNotify('READY=1', { env: { NOTIFY_SOCKET: '/run/systemd/notify' }, send: (s, m) => { sent.push([s, m]); return true; } })).toBe(true);
    expect(sent).toEqual([['/run/systemd/notify', 'READY=1']]);
  });

  test('startWatchdog returns null without WATCHDOG_USEC and stops cleanly when active', async () => {
    expect(startWatchdog({ env: { NOTIFY_SOCKET: '/run/systemd/notify' } })).toBeNull();
    const sent: string[] = [];
    const w = startWatchdog({
      env: { NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: '200000' },
      send: (_s, m) => { sent.push(m); return true; },
    });
    expect(w).not.toBeNull();
    w!.stop();
  });
});

describe('runGamelinkMain', () => {
  test('exits with 2 when lock acquisition fails and redacts secrets in logs', async () => {
    const logs: string[] = [];
    const exits: number[] = [];
    await runGamelinkMain({
      loadConfig: () => ({ cfg: makeCfg(), token: 't'.repeat(40) }),
      acquireLock: () => { throw new Error('lock held for secretacct with secretpassword123'); },
      exit: code => { exits.push(code); },
      writeErr: line => { logs.push(line); },
      registerSignals: () => () => {},
    });
    expect(exits).toEqual([2]);
    expect(logs.some(l => l.includes('start refused:'))).toBe(true);
    for (const l of logs) {
      expect(l).not.toContain('secretpassword123');
      expect(l).not.toContain('secretacct');
    }
  });

  test('does not log "start failed: aborted" when SIGTERM aborts startup', async () => {
    const logs: string[] = [];
    const exits: number[] = [];
    let released = false;
    let triggerTerm!: () => void;
    await runGamelinkMain({
      loadConfig: () => ({ cfg: makeCfg(), token: 't'.repeat(40) }),
      acquireLock: () => () => { released = true; },
      openLink: opts => {
        setTimeout(() => triggerTerm(), 10);
        return new Promise<LocalGameLink>((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
      exit: code => { exits.push(code); },
      writeErr: line => { logs.push(line); },
      registerSignals: h => { triggerTerm = h.onTerm; return () => {}; },
    });
    expect(released).toBe(true);
    expect(exits).toEqual([0]);
    expect(logs.some(l => l.includes('start failed'))).toBe(false);
  });

  test('safety timer invokes pb.close() and profile.dispose() before exit when close hangs', async () => {
    const exits: number[] = [];
    let pbClosed = false;
    let profileDisposed = false;
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => { profileDisposed = true; } },
      close: async () => { pbClosed = true; },
      onGone: () => {},
    };
    const res = await runGamelinkMain({
      loadConfig: () => ({ cfg: makeCfg(), token: 't'.repeat(40) }),
      acquireLock: () => () => {},
      openLink: async opts => {
        opts.deps?.onBrowser?.(pb);
        return {
          guilds: new Map(),
          close: () => new Promise<void>(() => {}), // hangs
        } as unknown as LocalGameLink;
      },
      serve: () => ({ stop: async () => {} }),
      notify: () => true,
      startWatchdog: () => ({ stop: () => {} }),
      safetyTimeoutMs: 30,
      pbCloseSafetyMs: 50,
      exit: code => { exits.push(code); },
      writeErr: () => {},
      registerSignals: () => () => {},
    });
    const p = res.shutdown(0);
    await Bun.sleep(100);
    expect(pbClosed).toBe(true);
    expect(profileDisposed).toBe(true);
    expect(exits).toContain(0);
    void p;
  });

  test('emits READY=1, STOPPING=1 on shutdown, and tightens watchdog to browserConnected()', async () => {
    const notifications: string[] = [];
    let watchdogStopped = false;
    let tickFn: (() => boolean) | null = null;
    let connected = true;
    const res = await runGamelinkMain({
      loadConfig: () => ({ cfg: makeCfg(), token: 't'.repeat(40) }),
      acquireLock: () => () => {},
      openLink: async () => ({ guilds: new Map(), browserConnected: () => connected, close: async () => {} }) as unknown as LocalGameLink,
      serve: () => ({ stop: async () => {} }),
      notify: s => { notifications.push(s); return true; },
      startWatchdog: onTick => { tickFn = onTick; return { stop: () => { watchdogStopped = true; } }; },
      exit: () => {},
      writeErr: () => {},
      registerSignals: () => () => {},
    });
    expect(notifications).toEqual(['READY=1']);
    expect(tickFn!()).toBe(true);
    connected = false;
    expect(tickFn!()).toBe(false);
    await res.shutdown(0);
    expect(notifications).toEqual(['READY=1', 'STOPPING=1']);
    expect(watchdogStopped).toBe(true);
  });

  test('safety timer invokes pb.forceKill() when available before exit', async () => {
    const exits: number[] = [];
    let forceKilled = false;
    let pbClosed = false;
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { pbClosed = true; },
      forceKill: async () => { forceKilled = true; },
      onGone: () => {},
    };
    const res = await runGamelinkMain({
      loadConfig: () => ({ cfg: makeCfg(), token: 't'.repeat(40) }),
      acquireLock: () => () => {},
      openLink: async opts => {
        opts.deps?.onBrowser?.(pb);
        return {
          guilds: new Map(),
          close: () => new Promise<void>(() => {}),
        } as unknown as LocalGameLink;
      },
      serve: () => ({ stop: async () => {} }),
      notify: () => true,
      startWatchdog: () => ({ stop: () => {} }),
      safetyTimeoutMs: 25,
      pbCloseSafetyMs: 50,
      exit: code => { exits.push(code); },
      writeErr: () => {},
      registerSignals: () => () => {},
    });
    void res.shutdown(0);
    await Bun.sleep(90);
    expect(forceKilled).toBe(true);
    expect(pbClosed).toBe(false);
    expect(exits).toContain(0);
  });

  test('GAMELINK_GUILD filters guilds to one guild and exits 2 if unknown', async () => {
    const twoGuildCfg = (): GameConfig => {
      const c = makeCfg();
      return {
        ...c,
        guilds: [
          c.guilds[0]!,
          { ...c.guilds[0]!, name: 'alt' },
        ],
      };
    };
    let openedGuilds: string[] = [];
    await runGamelinkMain({
      loadConfig: () => ({ cfg: twoGuildCfg(), token: 't'.repeat(40) }),
      env: { GAMELINK_GUILD: 'alt' },
      acquireLock: () => () => {},
      openLink: async opts => {
        openedGuilds = opts.guilds.map(g => g.name);
        return { guilds: new Map(), close: async () => {} } as unknown as LocalGameLink;
      },
      serve: () => ({ stop: async () => {} }),
      notify: () => true,
      startWatchdog: () => ({ stop: () => {} }),
      exit: () => {},
      writeErr: () => {},
      registerSignals: () => () => {},
    });
    expect(openedGuilds).toEqual(['alt']);

    const exits: number[] = [];
    const errs: string[] = [];
    await runGamelinkMain({
      loadConfig: () => ({ cfg: twoGuildCfg(), token: 't'.repeat(40) }),
      env: { GAMELINK_GUILD: 'missing' },
      exit: code => { exits.push(code); },
      writeErr: line => { errs.push(line); },
      registerSignals: () => () => {},
    });
    expect(exits).toEqual([2]);
    expect(errs.some(e => e.includes('GAMELINK_GUILD') && e.includes('missing'))).toBe(true);
  });
});
