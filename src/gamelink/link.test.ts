import { describe, expect, spyOn, test } from 'bun:test';
import type { Browser } from 'puppeteer';
import type { Config } from '../shared/config';
import type { ProfiledBrowser } from './browser-profile';
import type { GameTab } from './game-tab';
import { FRAME_FRESH_MS, LOGGED_OUT_REASON, openLocalGameLink, relogAll, WAIT_IDLE_CAP_MS, type GuildLink, type LocalGameLink, type LocalGuildLink } from './link';
import type { ProxyHandle } from './proxy';

// The game config of gamelink only: split mode keeps Discord and Anthropic settings out of it (ADR-0001).
function dummyConfig(port: number): Config {
  return {
    serverHost: '127.0.0.1',
    botPageUrl: 'http://127.0.0.1:7780/bot',
    gatewayUrl: 'ws://127.0.0.1:7780/gateway',
    proxyPort: port,
    fps: 15,
    account: { name: 'abc', password: 'pw' },
    chromePath: null,
  } satisfies Config;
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
        supervisorCheckMs: 5,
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

  test('concurrent link.close() calls both await teardown completion and run closeAll once', async () => {
    let browserCloses = 0;
    let proxyStops = 0;
    let tabCloses = 0;
    let releaseBrowserClose!: () => void;
    const browserCloseGate = new Promise<void>(r => { releaseBrowserClose = r; });
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {
        browserCloses++;
        await browserCloseGate;
      },
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => { tabCloses++; },
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => { proxyStops++; },
        } satisfies ProxyHandle),
      },
    });
    const settled: string[] = [];
    const c1 = link.close().then(() => { settled.push('c1'); });
    const c2 = link.close().then(() => { settled.push('c2'); });
    await Bun.sleep(20);
    expect(settled).toEqual([]);
    releaseBrowserClose();
    await Promise.all([c1, c2]);
    expect(settled.sort()).toEqual(['c1', 'c2']);
    expect(browserCloses).toBe(1);
    expect(proxyStops).toBe(1);
    expect(tabCloses).toBe(1);
  });

  test('concurrent LocalGuildLink.close() calls both await teardown completion and stop parts once', async () => {
    let proxyStops = 0;
    let tabCloses = 0;
    let releaseTabClose!: () => void;
    const tabCloseGate = new Promise<void>(r => { releaseTabClose = r; });
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {
            tabCloses++;
            await tabCloseGate;
          },
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => { proxyStops++; },
        } satisfies ProxyHandle),
      },
    });
    const guild = link.guilds.get('main')!;
    const settled: string[] = [];
    const g1 = guild.close().then(() => { settled.push('g1'); });
    const g2 = guild.close().then(() => { settled.push('g2'); });
    await Bun.sleep(20);
    expect(settled).toEqual([]);
    releaseTabClose();
    await Promise.all([g1, g2]);
    expect(settled.sort()).toEqual(['g1', 'g2']);
    expect(tabCloses).toBe(1);
    expect(proxyStops).toBe(1);
    await link.close();
  });

  test('fails startup when browser exits before started = true and closes parts', async () => {
    let goneCb: (() => void) | null = null;
    let browserClosed = false;
    let tabClosed = false;
    let proxyStopped = false;
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: cb => { goneCb = cb; },
    };
    await expect(openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => {
          goneCb?.();
          return {
            selfCheck: async () => {},
            inGame: async () => false,
            loginMessage: async () => null,
            frame: async () => new Uint8Array(),
            keepAlive: async () => {},
            reload: async () => {},
            logout: async () => true,
            close: async () => { tabClosed = true; },
          };
        },
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => { proxyStopped = true; },
        }),
      },
    })).rejects.toThrow(/browser exited during startup/);
    expect(tabClosed).toBe(true);
    expect(proxyStopped).toBe(true);
    expect(browserClosed).toBe(true);
  });

  test('bounds hanging tab.close() and cards.close() so pb.close() always runs', async () => {
    let browserClosed = false;
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: true,
      log: () => {},
      deps: {
        sweep: () => 0,
        stopPartTimeoutMs: 30,
        shutdownLogoutMs: 30,
        launch: async () => pb,
        openCardTab: async () => ({
          draw: async () => new Uint8Array(),
          close: () => new Promise<void>(() => {}),
        }),
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: () => new Promise<void>(() => {}),
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const t0 = Date.now();
    await link.close();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(browserClosed).toBe(true);
  });

  test('coalesces concurrent frame()/portrait(), exposes serverHost, rotates bootToken on job end, and stops store on logout', async () => {
    const gate: boolean[] = [];
    let frameCalls = 0;
    let portraitCalls = 0;
    let releaseFrame!: (v: Uint8Array) => void;
    let releasePortrait!: (v: Uint8Array) => void;
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      onGone: () => {},
    };
    let rotated = 0;
    const pages: string[] = [];
    let closePage!: () => void;
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          journal: name => {
            pages.push(name);
            return new Promise(r => { closePage = () => r({ name, lines: [{ text: 'x', done: false }] }); });
          },
          frame: mode => {
            if (mode === 'portrait') {
              portraitCalls++;
              return new Promise<Uint8Array>(r => { releasePortrait = r; });
            }
            frameCalls++;
            return new Promise<Uint8Array>(r => { releaseFrame = r; });
          },
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: on => { gate.push(on); },
          rotateBootToken: () => `rotated-${++rotated}`,
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    expect(g.serverHost).toBe('127.0.0.1');
    // Wait briefly for supervisor checks to mark tab in_game.
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');

    const f1 = g.frame();
    const f2 = g.frame();
    await Bun.sleep(10);
    expect(frameCalls).toBe(1);
    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
    releaseFrame(sample);
    expect(await Promise.all([f1, f2])).toEqual([sample, sample]);

    const p1 = g.portrait();
    const p2 = g.portrait();
    await Bun.sleep(10);
    expect(portraitCalls).toBe(1);
    releasePortrait(sample);
    expect(await Promise.all([p1, p2])).toEqual([sample, sample]);

    // A job waits until the journal page is closed, and no page opens while it runs.
    const reading = g.journal!('Biohazard');
    await Bun.sleep(5);
    expect(pages).toEqual(['Biohazard']);
    const beforeToken = g.bootToken;
    let active = false;
    const activating = g.setJobActive(true).then(r => { active = true; return r; });
    await Bun.sleep(5);
    expect(active).toBe(false);
    closePage();
    expect(await reading).toMatchObject({ name: 'Biohazard' });
    const activeRes = await activating;
    expect(await g.journal!('Imp Catcher')).toBeNull();
    expect(pages).toEqual(['Biohazard']);
    expect(activeRes).toEqual({ bootToken: beforeToken });
    const inactiveRes = await g.setJobActive(false);
    expect(inactiveRes).toEqual({ bootToken: 'rotated-1' });
    expect(g.bootToken).toBe('rotated-1');
    expect(g.bootToken).not.toBe(beforeToken);

    // A job that ends while its start waits for the journal leaves the gate closed.
    const late = g.journal!('Biohazard');
    await Bun.sleep(5);
    gate.length = 0;
    const starting = g.setJobActive(true);
    await g.setJobActive(false);
    closePage();
    await Promise.all([late, starting]);
    expect(gate).toEqual([false, false]);

    g.startFrames();
    expect(g.framesActive()).toBe(true);
    expect(await g.logout()).toBe(true);
    expect(g.framesActive()).toBe(false);
    await link.close();
  });

  test('relogAll staggers firstLoginDelayMs across guilds via nextFirstLoginAt', async () => {
    const seenDelays: number[] = [];
    const makeGuild = (name: string) => ({
      name,
      relog: async (delay?: number) => { seenDelays.push(delay ?? -1); return true; },
    } as unknown as LocalGuildLink);
    const link: LocalGameLink = {
      guilds: new Map([['a', makeGuild('a')], ['b', makeGuild('b')], ['c', makeGuild('c')]]),
      close: async () => {},
    };
    await relogAll(link, () => {}, () => 20_000, () => 1_000_000);
    expect(seenDelays).toEqual([20_000, 35_000, 50_000]);
  });

  test('caches on-demand frame() for FRAME_FRESH_MS when FrameStore is stopped, lazily parses rawState, and forceClose invokes pb.forceKill()', async () => {
    let nowMs = 1_000;
    let frameCalls = 0;
    let failFrame = false;
    let forceKilled = false;
    let emitRawState!: (json: string, at: number) => void;
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      forceKill: async () => { forceKilled = true; },
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        now: () => nowMs,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: async () => {
            if (failFrame) throw new Error('capture failed');
            return new Uint8Array([0x89, 0x50, 0x4e, 0x47, ++frameCalls]);
          },
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async opts => {
          emitRawState = opts.onRawState!;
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
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');
    expect(g.framesActive()).toBe(false);

    // G-09: two frame() calls within FRAME_FRESH_MS hit gameTab.frame once; past FRAME_FRESH_MS captures again.
    const f1 = await g.frame();
    const f2 = await g.frame();
    expect(frameCalls).toBe(1);
    expect(f1).toEqual(f2);
    nowMs += FRAME_FRESH_MS + 1;
    const f3 = await g.frame();
    expect(frameCalls).toBe(2);
    expect(f3![4]).toBe(2);
    // A failed capture gives no picture: an old one would pass for the view of now.
    nowMs += FRAME_FRESH_MS + 1;
    failFrame = true;
    expect(await g.frame()).toBeNull();
    failFrame = false;

    // G-08: rawState stores raw JSON without eager parse; state() lazily parses.
    emitRawState('{"hp":99}', 2_000);
    expect(g.rawState?.()).toEqual({ json: '{"hp":99}', at: 2_000 });
    expect(g.state()).toEqual({ state: { hp: 99 }, at: 2_000 });

    // The client sends no items with a closed bank. The state keeps those that the bank last had.
    const bank = (open: boolean, items: unknown[]) => `{"inGame":true,"bank":{"isOpen":${open},"items":${JSON.stringify(items)},"noteMode":false}}`;
    const lobsters = [{ slot: 0, id: 379, name: 'Lobster', count: 486 }];
    emitRawState(bank(false, []), 2_001);
    expect(g.state()!.state).toMatchObject({ bank: { isOpen: false, items: [] } });
    emitRawState(bank(true, lobsters), 2_002);
    emitRawState(bank(false, []), 2_003);
    expect(g.state()!.state).toEqual({ inGame: true, bank: { isOpen: false, items: lobsters, noteMode: false } });
    expect(JSON.parse(g.rawState!()!.json)).toEqual(g.state()!.state);
    emitRawState(bank(true, []), 2_004);
    emitRawState(bank(false, []), 2_005);
    expect(g.state()!.state).toMatchObject({ bank: { isOpen: false, items: [] } });

    // G-06: forceClose uses pb.forceKill().
    await link.forceClose!();
    expect(forceKilled).toBe(true);
    await link.close();
  });

  test('logout() sets tabStatus() to out_of_game and emits status only after gameTab.logout() settles, cleared on relog()', async () => {
    let inGame = true;
    let gateLogout = false;
    let releaseLogout!: (ok: boolean) => void;
    const steps: string[] = [];
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => inGame,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => { inGame = true; },
          logout: () => {
            steps.push('gameTab.logout:called');
            if (!gateLogout) {
              inGame = false;
              steps.push('gameTab.logout:settled');
              return Promise.resolve(true);
            }
            gateLogout = false;
            return new Promise<boolean>(r => {
              releaseLogout = ok => {
                steps.push('gameTab.logout:settled');
                if (ok) inGame = false;
                r(ok);
              };
            });
          },
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');

    const observedStatuses: string[] = [];
    const unsub = link.subscribe!(ev => {
      if (ev.type === 'status') {
        steps.push(`event:status:${g.tabStatus()}`);
        observedStatuses.push(g.tabStatus());
      }
    });

    gateLogout = true;
    const logoutP = g.logout();
    for (let i = 0; i < 40 && !steps.includes('gameTab.logout:called'); i++) await Bun.sleep(5);
    expect(steps).toEqual(['gameTab.logout:called']);
    expect(observedStatuses).toEqual([]);

    releaseLogout(true);
    expect(await logoutP).toBe(true);
    expect(g.tabStatus()).toBe('out_of_game');
    expect(steps).toEqual([
      'gameTab.logout:called',
      'gameTab.logout:settled',
      'event:status:out_of_game',
    ]);

    // relog() clears post-logout status back to supervisor status ('starting').
    await g.relog(1_000);
    expect(g.tabStatus()).toBe('starting');

    unsub();
    await link.close();
  });

  test('a logout that fails keeps the game tab supervised, so tabStatus() follows the tab', async () => {
    let inGame = true;
    let inGameChecks = 0;
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => { inGameChecks++; return inGame; },
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          // The account is in combat: the client refuses to log out.
          logout: async () => false,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');

    expect(await g.logout()).toBe(false);
    const checksAfterLogout = inGameChecks;
    // Later the account leaves the game by itself (the idle logout of the client, a kick).
    inGame = false;
    for (let i = 0; i < 40 && g.tabStatus() === 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('out_of_game');
    expect(inGameChecks).toBeGreaterThan(checksAfterLogout);
    await link.close();
  });

  test('a logout that fails after the game refused the login does not restart supervision of the game tab', async () => {
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => 'Invalid username or password.',
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => false,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'login_refused'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('login_refused');
    // The refused supervisor stopped its own check timer; a failed logout must not start a new one.
    const intervals = spyOn(globalThis, 'setInterval');
    try {
      expect(await g.logout()).toBe(false);
      expect(intervals).not.toHaveBeenCalled();
    } finally {
      intervals.mockRestore();
    }
    expect(g.tabStatus()).toBe('login_refused');
    await link.close();
  });

  test('login() after logout() logs the tab in again through the autoLogin reload, and tabReason() names the logout meanwhile', async () => {
    let inGame = true;
    let reloads = 0;
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    const logs: string[] = [];
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: true,
      cards: false,
      startDelay: () => 0,
      log: l => logs.push(l),
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => inGame,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => { reloads++; inGame = true; },
          logout: async () => { inGame = false; return true; },
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');
    // A login() of a supervised tab changes nothing.
    const reloadsBefore = reloads;
    expect(await g.login()).toBe(true);
    await Bun.sleep(30);
    expect(reloads).toBe(reloadsBefore);
    expect(g.tabStatus()).toBe('in_game');

    expect(await g.logout()).toBe(true);
    expect(g.tabStatus()).toBe('out_of_game');
    expect(g.tabReason()).toBe(LOGGED_OUT_REASON);
    // The tab stays out: no supervisor reloads it.
    await Bun.sleep(30);
    expect(reloads).toBe(reloadsBefore);
    expect(g.tabStatus()).toBe('out_of_game');

    expect(await g.login()).toBe(true);
    for (let i = 0; i < 80 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');
    expect(reloads).toBe(reloadsBefore + 1);
    expect(g.tabReason()).toBeNull();
    expect(logs.some(l => l.includes('login requested'))).toBe(true);
    await link.close();
  });

  test('logout() parks the game tab and pauses proxy stale watch only when logout succeeds', async () => {
    let logoutResult = false;
    let parkCalls = 0;
    let noteOutCalls = 0;
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          park: async () => { parkCalls++; },
          logout: async () => logoutResult,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          noteTabOutOfGame: () => { noteOutCalls++; },
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);

    expect(await g.logout()).toBe(false);
    expect(parkCalls).toBe(0);
    expect(noteOutCalls).toBe(0);

    logoutResult = true;
    expect(await g.logout()).toBe(true);
    expect(parkCalls).toBe(1);
    expect(noteOutCalls).toBe(1);
    await link.close();
  });

  test('login() does not clear a refused login: only a relog (SIGHUP) does', async () => {
    let reloads = 0;
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => 'Invalid username or password.',
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => { reloads++; },
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'login_refused'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('login_refused');
    expect(await g.login()).toBe(false);
    // Out of the game after a logout: the refusal still holds.
    expect(await g.logout()).toBe(true);
    const reloadsBefore = reloads;
    expect(await g.login()).toBe(false);
    await Bun.sleep(30);
    expect(reloads).toBe(reloadsBefore);
    await link.close();
  });

  test('openLocalGameLink serves frame-store frames through latestFrame() and exposes WAIT_IDLE_CAP_MS', async () => {
    expect(WAIT_IDLE_CAP_MS).toBe(30_000);
    const pb: ProfiledBrowser = {
      browser: { connected: true, close: async () => {}, pages: async () => [] } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    let n = 0;
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: async () => new Uint8Array([++n]),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    // A proxy without audit stats reports zero for every counter, the Proxy slot counters included.
    expect(g.auditStats?.()).toEqual({ authFailures: 0, policyDenials: {}, connectionsRefused: 0, connectionsEvicted: 0, handshakeTimeouts: 0 });
    expect(g.latestFrame()).toBeNull();
    g.startFrames();
    for (let i = 0; i < 40 && g.latestFrame() === null; i++) await Bun.sleep(5);
    expect(g.latestFrame()?.png).toEqual(new Uint8Array([1]));
    await link.close();
  });

  test('one-process link offers no gallery strip frames from an instruction whose frames stopped', async () => {
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    let n = 0;
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: async () => new Uint8Array([++n]),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    // Instruction 1 runs with frames on: the bot's poller reads them through latestFrame().
    g.startFrames();
    for (let i = 0; i < 40 && g.latestFrame() === null; i++) await Bun.sleep(5);
    expect(g.latestFrame()?.png).toEqual(new Uint8Array([1]));
    // Instruction 1 ends. A later idle death or level-up builds its gallery strip from what the
    // link offers; in split mode that is nothing from the ended instruction, so here too: the
    // Guild link has no buffered frames member, only latestFrame().
    g.stopFrames();
    const linkHasBufferedFrames: 'bufferedFrames' extends keyof GuildLink ? true : false = false;
    expect(linkHasBufferedFrames).toBe(false);
    expect('bufferedFrames' in g).toBe(false);
    await link.close();
  });

  test('frame() across logout() does not cache pre-logout onDemandFrame', async () => {
    let frameCalls = 0;
    let releaseFirstFrame!: (png: Uint8Array) => void;
    const stalePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
    const freshPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]);
    const pb: ProfiledBrowser = {
      browser: {} as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: () => {
            frameCalls++;
            if (frameCalls === 1) return new Promise<Uint8Array>(r => { releaseFirstFrame = r; });
            return Promise.resolve(freshPng);
          },
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');

    const pending = g.frame();
    for (let i = 0; i < 40 && frameCalls < 1; i++) await Bun.sleep(5);
    expect(frameCalls).toBe(1);

    await g.logout();
    releaseFirstFrame(stalePng);
    expect(await pending).toBeNull();

    // Even after relogging back in_game, a new frame() must capture freshPng instead of returning stalePng.
    await g.relog(0);
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');
    expect(await g.frame()).toEqual(freshPng);
    expect(frameCalls).toBe(2);

    await link.close();
  });

  test('multi-guild startup failure closes already-started guilds, card tab, and browser', async () => {
    const closed: string[] = [];
    const pb: ProfiledBrowser = {
      browser: { connected: true } as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { closed.push('browser'); },
      onGone: () => {},
    };
    let tabIdx = 0;
    let proxyIdx = 0;
    await expect(openLocalGameLink({
      guilds: [
        { name: 'alpha', game: dummyConfig(7790) },
        { name: 'beta', game: dummyConfig(7791) },
      ],
      idleGuard: false,
      cards: true,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openCardTab: async () => ({
          draw: async () => new Uint8Array(),
          close: async () => { closed.push('cards'); },
        }),
        openGameTab: async () => {
          const name = ++tabIdx === 1 ? 'alpha' : 'beta';
          return {
            selfCheck: async () => {},
            inGame: async () => false,
            loginMessage: async () => null,
            frame: async () => new Uint8Array(),
            keepAlive: async () => {},
            reload: async () => {},
            logout: async () => true,
            close: async () => { closed.push(`tab:${name}`); },
          };
        },
        startProxy: async () => {
          if (++proxyIdx === 2) throw new Error('port in use');
          return {
            port: 7790,
            setJobActive: () => {},
            upstreamConnected: () => true,
            status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
            reconnect: () => {},
            actionsInFlight: () => 0,
            waitIdle: async () => true,
            stop: async () => { closed.push('proxy:alpha'); },
          };
        },
      },
    })).rejects.toThrow(/port in use/);

    expect(closed).toContain('tab:beta');
    expect(closed).toContain('proxy:alpha');
    expect(closed).toContain('tab:alpha');
    expect(closed).toContain('cards');
    expect(closed).toContain('browser');
  });

  test('F-005: aborts while startProxy is pending and awaits proxy/tab cleanup before pb.close()', async () => {
    const order: string[] = [];
    const ctrl = new AbortController();
    let releaseProxy!: (handle: ProxyHandle) => void;
    const proxyPending = new Promise<ProxyHandle>(r => { releaseProxy = r; });
    const pb: ProfiledBrowser = {
      browser: { connected: true } as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { order.push('browser:close'); },
      onGone: () => {},
    };
    const p = openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      log: () => {},
      signal: ctrl.signal,
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => { order.push('tab:close'); },
        }),
        startProxy: () => proxyPending,
      },
    });
    // Wait until startProxy is pending, then abort while startProxy has not resolved.
    await Bun.sleep(10);
    ctrl.abort();
    setTimeout(() => {
      releaseProxy({
        port: 7790,
        setJobActive: () => {},
        upstreamConnected: () => true,
        status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
        reconnect: () => {},
        actionsInFlight: () => 0,
        waitIdle: async () => true,
        stop: async () => { await Bun.sleep(10); order.push('proxy:stop'); },
      });
    }, 20);
    await expect(p).rejects.toThrow(/aborted/);
    expect(order).toContain('proxy:stop');
    expect(order).toContain('tab:close');
    expect(order.indexOf('proxy:stop')).toBeLessThan(order.indexOf('browser:close'));
    expect(order.indexOf('tab:close')).toBeLessThan(order.indexOf('browser:close'));
  });

  test('closes initial about:blank pages after managed tabs open', async () => {
    const closedPages: string[] = [];
    const pb: ProfiledBrowser = {
      browser: {
        connected: true,
        async pages() {
          return [
            { isClosed: () => false, url: () => 'about:blank', close: async () => { closedPages.push('blank'); } },
            { isClosed: () => false, url: () => 'https://example.com/other', close: async () => { closedPages.push('other'); } },
          ];
        },
      } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      log: () => {},
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    expect(closedPages).toEqual(['blank']);
    await link.close();
  });

  test('H2: login() cancels an in-flight logout() instead of returning early while logout() parks the tab', async () => {
    let inGame = true;
    let parkCalls = 0;
    let reloads = 0;
    let releaseLogout!: (ok: boolean) => void;
    const logoutGate = new Promise<boolean>(r => { releaseLogout = r; });
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      onGone: () => {},
      close: async () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => inGame,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => { reloads++; inGame = true; },
          park: async () => { parkCalls++; },
          logout: () => logoutGate,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    expect(g.tabStatus()).toBe('in_game');

    const logoutP = g.logout();
    await Bun.sleep(10);
    // login() cancels the in-flight logout and starts a new supervisor.
    inGame = false;
    expect(await g.login()).toBe(true);
    releaseLogout(true);
    expect(await logoutP).toBe(true);
    expect(parkCalls).toBe(0);
    for (let i = 0; i < 40 && reloads === 0; i++) await Bun.sleep(5);
    expect(reloads).toBeGreaterThanOrEqual(1);
    expect(g.tabReason()).toBeNull();
    await link.close();
  });

  test('M6: browser exiting during initialPages close loop fails startup', async () => {
    let goneCb: (() => void) | null = null;
    let browserClosed = false;
    const pb: ProfiledBrowser = {
      browser: {
        connected: true,
        async pages() {
          return [{
            isClosed: () => false,
            url: () => 'about:blank',
            close: async () => { goneCb?.(); },
          }];
        },
      } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: cb => { goneCb = cb; },
    };
    await expect(openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      log: () => {},
      deps: {
        sweep: () => 0,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => false,
          loginMessage: async () => null,
          frame: async () => new Uint8Array(),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    })).rejects.toThrow(/browser exited during startup/);
    expect(browserClosed).toBe(true);
  });

  test('L13: on-demand frame() does not emit a frame event', async () => {
    const events: string[] = [];
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => {},
      onGone: () => {},
    };
    const link = await openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: false,
      startDelay: () => 0,
      log: () => {},
      deps: {
        sweep: () => 0,
        supervisorCheckMs: 5,
        launch: async () => pb,
        openGameTab: async () => ({
          selfCheck: async () => {},
          inGame: async () => true,
          loginMessage: async () => null,
          frame: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]),
          keepAlive: async () => {},
          reload: async () => {},
          logout: async () => true,
          close: async () => {},
        }),
        startProxy: async () => ({
          port: 7790,
          setJobActive: () => {},
          upstreamConnected: () => true,
          status: () => ({ connected: true, lastError: null, reconnects: 0, gateway: 'direct' }),
          reconnect: () => {},
          actionsInFlight: () => 0,
          waitIdle: async () => true,
          stop: async () => {},
        }),
      },
    });
    const g = link.guilds.get('main')!;
    for (let i = 0; i < 40 && g.tabStatus() !== 'in_game'; i++) await Bun.sleep(5);
    const unsub = link.subscribe!(ev => events.push(ev.type));
    expect(await g.frame()).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]));
    expect(events.filter(e => e === 'frame')).toEqual([]);
    unsub();
    await link.close();
  });

  test('L14: aborting startup bounds hanging pendingCleanups with stopPartTimeoutMs before pb.close()', async () => {
    let browserClosed = false;
    const ctrl = new AbortController();
    const pb: ProfiledBrowser = {
      browser: { connected: true } as unknown as Browser,
      profile: { path: '/tmp/p', onTmpfs: true, dispose: () => {} },
      close: async () => { browserClosed = true; },
      onGone: () => {},
    };
    const p = openLocalGameLink({
      guilds: [{ name: 'main', game: dummyConfig(7790) }],
      idleGuard: false,
      cards: true,
      log: () => {},
      signal: ctrl.signal,
      deps: {
        sweep: () => 0,
        stopPartTimeoutMs: 40,
        launch: async () => pb,
        openCardTab: () => new Promise(() => {}),
      },
    });
    await Bun.sleep(10);
    const t0 = Date.now();
    ctrl.abort();
    await expect(p).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(browserClosed).toBe(true);
  });
});
