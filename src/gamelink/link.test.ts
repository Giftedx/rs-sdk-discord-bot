import { describe, expect, test } from 'bun:test';
import type { Browser } from 'puppeteer';
import type { Config } from '../shared/config';
import type { ProfiledBrowser } from './browser-profile';
import type { GameTab } from './game-tab';
import { openLocalGameLink } from './link';
import type { ProxyHandle } from './proxy';

function dummyConfig(port: number): Config {
  return {
    serverHost: '127.0.0.1',
    botPageUrl: 'http://127.0.0.1:7780/bot',
    gatewayUrl: 'ws://127.0.0.1:7780/gateway',
    proxyPort: port,
    fps: 15,
    account: { name: 'abc', password: 'pw' },
    guildId: '1',
    channelId: '2',
    discordToken: '',
    anthropicApiKey: '',
    anthropicModel: 'claude-sonnet-4-5',
    boxUser: 'rsbox',
    allowedUsers: [],
    allowEveryone: false,
    idleGuard: true,
    cards: false,
    dataDir: '/tmp/data',
    chromePath: null,
  } as unknown as Config;
}

describe('openLocalGameLink', () => {
  test('aborts immediately when signal is already aborted without launching browser', async () => {
    let launched = false;
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: () => {},
      signal: ctrl.signal,
      deps: {
        sweep: () => 0,
        launch: async () => { launched = true; throw new Error('should not launch'); },
      },
    })).rejects.toThrow(/aborted/);
    expect(launched).toBe(false);
  });

  test('aborts mid-startup while launching browser and closes late-resolved browser', async () => {
    let browserClosed = false;
    let releaseLaunch!: (pb: ProfiledBrowser) => void;
    const launchPromise = new Promise<ProfiledBrowser>(r => { releaseLaunch = r; });
    const ctrl = new AbortController();
    const p = openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: () => {},
      signal: ctrl.signal,
      deps: {
        sweep: () => 0,
        launch: () => launchPromise,
      },
    });
    ctrl.abort();
    await expect(p).rejects.toThrow(/aborted/);
    releaseLaunch({
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: () => {},
    });
    await Bun.sleep(10);
    expect(browserClosed).toBe(true);
  });

  test('aborts mid-startup after browser launched and closes browser + already started parts', async () => {
    let browserClosed = false;
    let tabClosed = false;
    const ctrl = new AbortController();
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: () => {},
    };
    const p = openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: () => {},
      signal: ctrl.signal,
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openGameTab: async () => {
          ctrl.abort();
          return {
            selfCheck: async () => {},
            inGame: async () => false,
            loginMessage: async () => null,
            frame: async () => new Uint8Array(),
            keepAlive: async () => {},
            reload: async () => {},
            logout: async () => true,
            close: async () => { tabClosed = true; },
          } satisfies GameTab;
        },
      },
    });
    await expect(p).rejects.toThrow(/aborted/);
    expect(tabClosed).toBe(true);
    expect(browserClosed).toBe(true);
  });

  test('close() caps shutdown logout wait to shutdownLogoutMs', async () => {
    let browserClosed = false;
    let proxyStopped = false;
    let tabClosed = false;
    const logs: string[] = [];
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: l => logs.push(l),
      deps: {
        sweep: () => 0,
        shutdownLogoutMs: 40,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: () => new Promise<boolean>(() => {}),
          close: async () => { tabClosed = true; },
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => { proxyStopped = true; },
        } satisfies ProxyHandle),
      },
    });
    const t0 = Date.now();
    await link.close();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(proxyStopped).toBe(true);
    expect(tabClosed).toBe(true);
    expect(browserClosed).toBe(true);
    expect(logs).toContain('[main] logout did not finish');
  });
});
