import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test';
import type { Browser, Page } from 'puppeteer';
import {
  CHROMIUM_ARGS,
  PORTRAIT_SIZE,
  RigCheckError,
  SCREENSHOT_BLOCK_PATTERNS,
  VIEW_RECT,
  blockScreenshotUpload,
  portraitRect,
  TabNotReadyError,
  browserLaunchEnv,
  buildBotUrl,
  launchBrowser,
  openGameTab,
  type GameTab,
} from './game-tab';

const FIXTURE = new URL('../testing/fixture-bot-page.html', import.meta.url);
const T = 30_000;
const PASSWORD = 'sEcr3t-pw-9f2a';

let server: ReturnType<typeof Bun.serve>;
let base: string;
let browser: Browser;
const seen: string[] = [];
const tabs: GameTab[] = [];
const pages: Page[] = [];

function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(() => undefined, e => e);
}

function pngSize(b: Uint8Array): [number, number] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return [v.getUint32(16), v.getUint32(20)];
}

async function tab(path = '/bot'): Promise<GameTab> {
  const t = await openGameTab({
    browser,
    botPageUrl: `${base}${path}`,
    account: 'abc123',
    password: PASSWORD,
    fps: 15,
  });
  tabs.push(t);
  return t;
}

// The tab is the only open page whose URL carries the bot parameter.
async function gamePage(): Promise<Page> {
  return (await browser.pages()).find(p => p.url().includes('bot=abc123'))!;
}

// RS_SKIP_BROWSER_TESTS=1 skips the tests that launch Chromium. Job `check` of the CI workflow
// sets it: GitHub's Ubuntu runners restrict unprivileged user namespaces, so Chromium cannot
// start its sandbox there, and this project never uses --no-sandbox. Job `browser-tests` turns
// that restriction of the runner off and runs these tests. docs/development.md has the detail.
const SKIP_BROWSER = process.env.RS_SKIP_BROWSER_TESTS === '1';
const browserTest = SKIP_BROWSER ? test.skip : test;

beforeAll(async () => {
  if (SKIP_BROWSER) {
    console.warn('RS_SKIP_BROWSER_TESTS=1: the tests that launch Chromium are skipped.');
    return;
  }
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push(`${req.method} ${url.pathname}`);
      // /bad, /nocanvas and /lateclient redirect to the fixture with its flag in the query.
      if (url.pathname === '/bad' || url.pathname === '/nocanvas' || url.pathname === '/lateclient') {
        const flag = url.pathname.slice(1);
        return Response.redirect(`${base}/bot?${flag}=1&${url.searchParams}`, 302);
      }
      if (url.pathname === '/bot') {
        return new Response(Bun.file(FIXTURE), { headers: { 'content-type': 'text/html' } });
      }
      if (url.pathname === '/worker.js') {
        return new Response(
          "self.onmessage = async () => { try { await fetch('/api/screenshot', { method: 'POST', body: 'x' }); self.postMessage('sent'); } catch { self.postMessage('blocked'); } };",
          { headers: { 'content-type': 'application/javascript' } },
        );
      }
      return new Response('ok');
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  browser = await launchBrowser();
}, T);

afterEach(async () => {
  for (const t of tabs.splice(0)) await t.close().catch(() => {});
  for (const p of pages.splice(0)) await p.close().catch(() => {});
}, T);

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
}, T);

describe('game tab', () => {
  test('CHROMIUM_ARGS has no flag that disables the sandbox and includes cache/feature limits', () => {
    expect(CHROMIUM_ARGS.some(a => a.includes('no-sandbox') || a.includes('disable-setuid-sandbox'))).toBe(false);
    expect(CHROMIUM_ARGS).toContain('--disk-cache-size=67108864');
    expect(CHROMIUM_ARGS).toContain('--media-cache-size=1048576');
    expect(CHROMIUM_ARGS).toContain('--no-first-run');
    expect(CHROMIUM_ARGS).toContain('--disable-sync');
    expect(CHROMIUM_ARGS).toContain('--disable-features=BackForwardCache,Translate,MediaRouter,OptimizationHints');
  });

  test('browserLaunchEnv keeps the environment, removes the password, and turns the session bus off', () => {
    const base = { HOME: '/home/u', PATH: '/bin', XDG_RUNTIME_DIR: '/run/user/1', TMPDIR: '/tmp', RS_PASSWORD: PASSWORD, UNSET: undefined };
    const env = browserLaunchEnv(base);
    expect(env).toEqual({
      HOME: '/home/u', PATH: '/bin', XDG_RUNTIME_DIR: '/run/user/1', TMPDIR: '/tmp',
      NO_AT_BRIDGE: '1', DBUS_SESSION_BUS_ADDRESS: 'disabled:',
    });
    expect(Object.values(env)).not.toContain(PASSWORD);
    expect(base.RS_PASSWORD).toBe(PASSWORD);
  });

  test('buildBotUrl encodes values and adds fps and minimal without password', () => {
    expect(buildBotUrl('https://h/bot', 'abc123', 15)).toBe('https://h/bot?bot=abc123&fps=15&minimal');
    expect(buildBotUrl('https://h/bot?v=1', 'a&b', 15)).toBe('https://h/bot?v=1&bot=a%26b&fps=15&minimal');
    expect(buildBotUrl('https://h/bot', 'abc123', 15)).not.toContain('password=');
  });

  test('blockScreenshotUpload enables the network domain with zero buffers and sets the block list', async () => {
    const sent: [string, unknown][] = [];
    await blockScreenshotUpload({ send: async (m, p) => { sent.push([m, p]); return {}; } });
    expect(sent).toEqual([
      ['Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }],
      ['Network.setBlockedURLs', { urlPatterns: [...SCREENSHOT_BLOCK_PATTERNS] }],
    ]);
  });

  test('portraitRect is a square centred on the game view, inside it', () => {
    const r = portraitRect();
    expect(r.w).toBe(PORTRAIT_SIZE);
    expect(r.h).toBe(PORTRAIT_SIZE);
    expect(r.x + r.w / 2).toBe(VIEW_RECT.x + VIEW_RECT.w / 2);
    expect(r.y + r.h / 2).toBe(VIEW_RECT.y + VIEW_RECT.h / 2);
    expect(r.x).toBeGreaterThanOrEqual(VIEW_RECT.x);
    expect(r.y).toBeGreaterThanOrEqual(VIEW_RECT.y);
    expect(r.x + r.w).toBeLessThanOrEqual(VIEW_RECT.x + VIEW_RECT.w);
    expect(r.y + r.h).toBeLessThanOrEqual(VIEW_RECT.y + VIEW_RECT.h);
  });

  browserTest('speech keeps the expression and NPC type at capture time when the component is reused', async () => {
    await tab();
    const page = await gamePage();
    const history = await page.evaluate(() => {
      const gc = (window as any).gameClient;
      const list = gc.chatInterface.constructor.list;
      function show(id: number, model1Type: number, model1Id: number, modelAnim: number) {
        gc.chatModalId = id;
        list[id + 1] = { model1Type, model1Id, modelAnim };
        gc.captureDialogToHistory();
      }
      show(4882, 2, 380, 588);
      show(4882, 2, 123, 554); // The client declines to add a duplicate.
      show(2459, 2, 380, 588); // A menu.
      show(968, 3, 123456789, 554);
      show(4882, 2, 380, 614);
      return gc.getDialogHistory();
    });
    expect(history).toEqual([
      { interfaceId: 4882, speechSeq: 614, speechNpc: 380 },
      { interfaceId: 968, speechSeq: 554 },
      { interfaceId: 2459 },
      { interfaceId: 4882, speechSeq: 588, speechNpc: 380 },
    ]);
  }, T);

  browserTest('the open dialogue gives full lines, not the 50 characters of the client', async () => {
    await tab();
    const page = await gamePage();
    const line = "Excellent, you're doing great. Your new task is to kill 45 Goblins.";
    expect(await page.evaluate(text => {
      const gc = (window as any).gameClient;
      gc.chatInterface.constructor.list = [{ type: 4, text: 'Turael' }, { type: 4, text }];
      return gc.debugDialogComponents().map((c: { text: string }) => c.text);
    }, line)).toEqual(['Turael', line]);
  }, T);

  browserTest('chathead reads the current player without opening a dialogue', async () => {
    const t = await tab();
    const page = await gamePage();
    expect(await t.chathead!()).toBeNull();
    await page.evaluate(() => {
      const client = (window as unknown as { gameClient: { localPlayer: unknown } }).gameClient;
      client.localPlayer = { ready: true, gender: 0, appearance: Uint16Array.of(4263,0,0,0,0,0,0,0,0,0,0,268),
        colour: Uint16Array.of(11,0,0,0,2) };
    });
    expect(await t.chathead!()).toEqual({ gender: 0, hat: 4263, cape: 0, hair: 0, jaw: 268, hairColour: 11, skinColour: 2 });
  }, T);

  browserTest('outfit reads visible slots and both torso colours and ignores transformations', async () => {
    const t = await tab();
    const page = await gamePage();
    expect(await t.outfit!()).toBeNull();
    await page.evaluate(() => {
      class Player {
        static recol1d = [[6798], [8741, 12], [25238], [4626], [4574]];
        static recol2d = [9104, 10275];
        gender = 0;
        ready = true;
        readyanim = 808;
        appearance = Uint16Array.of(0,0,0,0,274,0,282,292,263,290,298,268);
        colour = Uint16Array.of(0,1,0,0,0);
      }
      (window as any).gameClient.localPlayer = new Player();
    });
    expect(await t.outfit!()).toEqual({ gender: 0, parts: [0,0,0,0,274,0,282,292,263,290,298,268],
      colours: [6798,12,25238,4626,4574,10275], ready: 808 });
    await page.evaluate(() => { (window as any).gameClient.localPlayer.transmog = {}; });
    expect(await t.outfit!()).toBeNull();
  }, T);

  browserTest('quests reads the list only when it shows, and journal closes the page that it opened', async () => {
    const t = await tab();
    const page = await gamePage();
    expect(await t.quests!()).toBeNull();
    await page.evaluate(() => {
      const gc = (window as any).gameClient;
      const list = gc.chatInterface.constructor.list;
      const line = (id: number, text: string, colour = 0, buttonType = 0) => { list[id] = { id, type: 4, buttonType, text, colour, children: null, childY: null }; };
      list[638] = { id: 638, type: 0, buttonType: 0, text: '', colour: 0, children: [7000, 7001], childY: [0, 0] };
      line(7000, 'Quest Journal', 0xffb000);
      list[7001] = { id: 7001, type: 0, buttonType: 0, text: '', colour: 0, children: [7002, 7003], childY: [0, 0] };
      line(7002, 'Biohazard', 0xf8f800, 1);
      line(7003, "Cook's Assistant", 0xf800, 1);
      // The page gives its lines out of order. The place on the page decides.
      list[8143] = { id: 8143, type: 0, buttonType: 0, text: '', colour: 0, children: [8146, 8145, 8147], childY: [30, 10, 50] };
      line(8145, '@str@I spoke to Elena.');
      line(8146, '@dbl@I must go to @dre@Guidor');
      line(8147, 'qj51');
      gc.mainModalId = gc.chatModalId = gc.sideModalId = -1;
      gc.sideIcon = [-1, -1];
      gc.clicks = 0;
      // The first click gets lost, as in the tick that closes another page.
      gc.clickComponent = (id: number) => { if (++gc.clicks > 1 && id === 7002) gc.mainModalId = 8134; return true; };
      gc.closeBotModal = () => { gc.mainModalId = -1; return true; };
    });
    expect(await t.quests!()).toBeNull();
    await page.evaluate(() => { (window as any).gameClient.sideIcon = [-1, 638]; });
    expect(await t.quests!()).toEqual([{ name: 'Biohazard', state: 'started' }, { name: "Cook's Assistant", state: 'done' }]);
    expect(await t.journal!('Biohazard')).toEqual({ name: 'Biohazard', lines: [{ text: 'I spoke to Elena.', done: true }, { text: 'I must go to Guidor', done: false }] });
    expect(await page.evaluate(() => { const gc = (window as any).gameClient; return [gc.clicks, gc.mainModalId]; })).toEqual([2, -1]);
    expect(await t.journal!('No Such Quest')).toBeNull();
    // An open bank or dialogue stays open.
    await page.evaluate(() => { (window as any).gameClient.chatModalId = 4882; });
    expect(await t.journal!('Biohazard')).toBeNull();
    expect(await page.evaluate(() => (window as any).gameClient.clicks)).toBe(2);
  }, T);

  browserTest("frame('portrait') returns a PNG at 2x the portrait size", async () => {
    const t = await tab();
    expect(pngSize(await t.frame('portrait'))).toEqual([PORTRAIT_SIZE * 2, PORTRAIT_SIZE * 2]);
  }, T);

  browserTest('selfCheck passes on a 765x503 canvas', async () => {
    const t = await tab();
    await t.selfCheck();
  }, T);

  browserTest('selfCheck rejects with RigCheckError on an 800x600 canvas', async () => {
    const t = await tab('/bad');
    expect(await rejection(t.selfCheck())).toBeInstanceOf(RigCheckError);
  }, T);

  browserTest("frame('full') returns a 765x503 PNG", async () => {
    const t = await tab();
    expect(pngSize(await t.frame('full'))).toEqual([765, 503]);
  }, T);

  browserTest("frame('view') returns a 1024x668 PNG that is all red", async () => {
    const t = await tab();
    const png = await t.frame('view');
    expect(pngSize(png)).toEqual([1024, 668]);
    const page = await browser.newPage();
    pages.push(page);
    const b64 = Buffer.from(png).toString('base64');
    const ok = await page.evaluate(async (data: string) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      for (const [x, y] of [[0, 0], [1023, 0], [0, 667], [1023, 667], [512, 334], [100, 200], [900, 600]]) {
        const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
        if (r !== 255 || g !== 0 || b !== 0) return false;
      }
      return true;
    }, b64);
    expect(ok).toBe(true);
  }, T);

  browserTest('frame does not change the game canvas', async () => {
    const t = await tab();
    await t.frame('view');
    const px = await (await gamePage()).evaluate(() => {
      const c = document.getElementById('canvas') as HTMLCanvasElement;
      return Array.from(c.getContext('2d')!.getImageData(0, 0, 1, 1).data);
    });
    expect(px).toEqual([0, 0, 0, 255]);
  }, T);

  browserTest('frame rejects with TabNotReadyError when the page has no canvas', async () => {
    const t = await tab('/nocanvas');
    const start = Date.now();
    expect(await rejection(t.frame('full'))).toBeInstanceOf(TabNotReadyError);
    expect(Date.now() - start).toBeLessThan(6000);
  }, T);

  browserTest('inGame needs gameClient.ingame and a loaded map (sceneState 2), while loggedIn only checks ingame', async () => {
    const t = await tab();
    expect(await t.inGame()).toBe(true);
    expect(await t.loggedIn!()).toBe(true);
    const found = await gamePage();
    await found.evaluate(() => { (window as any).gameClient.sceneState = 1; });
    expect(await t.inGame()).toBe(false);
    expect(await t.loggedIn!()).toBe(true);
    await found.evaluate(() => { delete (window as any).gameClient.sceneState; });
    expect(await t.inGame()).toBe(false);
    expect(await t.loggedIn!()).toBe(true);
    await found.evaluate(() => { (window as any).gameClient.sceneState = 2; (window as any).gameClient.ingame = false; });
    expect(await t.inGame()).toBe(false);
    expect(await t.loggedIn!()).toBe(false);
    await found.evaluate(() => { delete (window as any).gameClient; });
    expect(await t.inGame()).toBe(false);
    expect(await t.loggedIn!()).toBe(false);
  }, T);

  browserTest('park() moves the tab to about:blank and reload() logs back in', async () => {
    const t = await tab();
    expect(await t.inGame()).toBe(true);
    const beforeGamePage = await gamePage();
    await t.park!();
    expect(beforeGamePage.isClosed()).toBe(true);
    expect((await browser.pages()).some(p => p.url() === 'about:blank')).toBe(true);
    expect(await t.inGame()).toBe(false);
    expect(await t.loginMessage()).toBeNull();
    await t.reload();
    expect(await t.inGame()).toBe(true);
  }, T);

  browserTest('loginMessage joins loginMes1 and loginMes2; null without a client', async () => {
    const t = await tab();
    expect(await t.loginMessage()).toBe('Enter your username & password.');
    const found = await gamePage();
    await found.evaluate(() => { const gc = (window as any).gameClient; gc.loginMes1 = 'Invalid username or password.'; gc.loginMes2 = 7; });
    expect(await t.loginMessage()).toBe('Invalid username or password.');
    await found.evaluate(() => { delete (window as any).gameClient; });
    expect(await t.loginMessage()).toBeNull();
  }, T);

  browserTest('deferLogin opens the tab without the login URL; reload logs in', async () => {
    const t = await openGameTab({ browser, botPageUrl: `${base}/bot`, account: 'abc124', password: PASSWORD, fps: 15, deferLogin: true });
    tabs.push(t);
    expect((await browser.pages()).some(p => p.url().includes('bot=abc124'))).toBe(false);
    await t.reload();
    expect((await browser.pages()).some(p => p.url().includes('bot=abc124'))).toBe(true);
  }, T);

  // The card tab moves its page to the front before each draw. A page that is not at the front
  // gets no requestAnimationFrame call, so a wait that polls with it never checks again.
  browserTest('reload logs in on a page that is not at the front and gets its client late', async () => {
    const t = await openGameTab({ browser, botPageUrl: `${base}/lateclient`, account: 'abc125', password: PASSWORD, fps: 15, deferLogin: true, gotoTimeoutMs: 8_000 });
    tabs.push(t);
    const front = await browser.newPage();
    try {
      await front.goto('about:blank');
      await front.bringToFront();
      await t.reload();
      const found = (await browser.pages()).find(p => p.url().includes('bot=abc125'))!;
      const calls = await found.evaluate(() => (window as unknown as { gameClient: { autoLoginCalls: unknown[] } }).gameClient.autoLoginCalls.length);
      expect(calls).toBe(1);
    } finally {
      await front.close();
    }
  }, T);

  browserTest('keepAlive raises gameClient.idleTimer', async () => {
    const t = await tab();
    await t.keepAlive();
    const found = await gamePage();
    const v = await found.evaluate(() => (window as any).gameClient.idleTimer as number);
    expect(v).toBeGreaterThan(0);
  }, T);

  browserTest('a POST to /api/screenshot is blocked', async () => {
    await tab();
    const found = await gamePage();
    const before = seen.filter(s => s === 'POST /api/screenshot').length;
    const outcome = await found.evaluate(async () => {
      try {
        await fetch('/api/screenshot', { method: 'POST', body: 'x' });
        return 'sent';
      } catch {
        return 'blocked';
      }
    });
    expect(outcome).toBe('blocked');
    expect(seen.filter(s => s === 'POST /api/screenshot').length).toBe(before);
  }, T);

  browserTest('openGameTab omits password from URL, invokes autoLogin, and sets framerate in-game', async () => {
    const t = await tab('/bot?loggedout=1');
    const found = await gamePage();
    expect(found.url()).not.toContain('password=');
    expect(found.url()).not.toContain(PASSWORD);
    expect(found.url()).not.toContain(encodeURIComponent(PASSWORD));
    expect(await t.inGame()).toBe(true);
    const info = await found.evaluate(() => {
      const gc = (window as unknown as { gameClient: { autoLoginCalls: unknown[]; targetedFps: number | null } }).gameClient;
      return { calls: gc.autoLoginCalls, targetedFps: gc.targetedFps };
    });
    expect(info.calls).toEqual([{ username: 'abc123', password: PASSWORD }]);
    expect(info.targetedFps).toBe(15);
  }, T);

  browserTest('logout() clicks LOGOUT_COMPONENT in Chromium and returns true once out of game', async () => {
    const t = await tab();
    expect(await t.inGame()).toBe(true);
    expect(await t.logout(5_000)).toBe(true);
    expect(await t.inGame()).toBe(false);
    const found = await gamePage();
    const last = await found.evaluate(() => (window as unknown as { gameClient: { lastComponent: number; logoutTimer: number } }).gameClient);
    expect(last.lastComponent).toBe(2458);
    expect(last.logoutTimer).toBe(250);
  }, T);

  browserTest('a dedicated worker spawned by the game page also has /api/screenshot blocked', async () => {
    await tab();
    const found = await gamePage();
    const before = seen.filter(s => s === 'POST /api/screenshot').length;
    const workerCreated = new Promise<void>(resolve => {
      found.once('workercreated', () => { setTimeout(resolve, 60); });
    });
    const outcomePromise = found.evaluate(() => new Promise<string>(resolve => {
      const w = new Worker('/worker.js');
      w.onmessage = ev => { w.terminate(); resolve(String(ev.data)); };
      setTimeout(() => w.postMessage('go'), 120);
    }));
    await workerCreated;
    expect(await outcomePromise).toBe('blocked');
    expect(seen.filter(s => s === 'POST /api/screenshot').length).toBe(before);
  }, T);

  browserTest('reload({ ignoreCache: true }) reloads without error and re-runs autoLogin', async () => {
    const t = await tab();
    await t.reload({ ignoreCache: true });
    expect(await t.inGame()).toBe(true);
    const found = await gamePage();
    const calls = await found.evaluate(() => (window as unknown as { gameClient: { autoLoginCalls: unknown[] } }).gameClient.autoLoginCalls);
    expect(calls).toHaveLength(1);
  }, T);

  browserTest('frame during a reload resolves with a PNG or rejects with TabNotReadyError', async () => {
    const t = await tab();
    const start = Date.now();
    const reloading = t.reload();
    const outcome: unknown = await t.frame('full').then(png => ({ png }), (e: unknown) => e);
    await reloading;
    expect(Date.now() - start).toBeLessThan(6000);
    if (outcome instanceof Error) {
      expect(outcome).toBeInstanceOf(TabNotReadyError);
    } else {
      expect(pngSize((outcome as { png: Uint8Array }).png)).toEqual([765, 503]);
    }
  }, T);

  describe('navigation failure', () => {
    const SECRET = 'p&w sekret';
    const closedPort = async () => {
      const s = Bun.serve({ port: 0, fetch: () => new Response('x') });
      const port = s.port as number;
      await s.stop(true);
      return port;
    };
    const open = async (port: number) =>
      openGameTab({ browser, botPageUrl: `http://127.0.0.1:${port}/bot`, account: 'abc123', password: SECRET, fps: 15 });
    const leaks = (err: unknown) => {
      const e = err as Error & { cause?: unknown };
      const text = [String(err), e.message, e.stack ?? '', e.cause ? JSON.stringify(e.cause) : ''].join(' ');
      return text.includes(SECRET) || text.includes(encodeURIComponent(SECRET));
    };

    browserTest('openGameTab rejects without the password in the error and leaks no page', async () => {
      const port = await closedPort();
      const before = (await browser.pages()).length;
      const err = await rejection(open(port));
      expect(err).toBeInstanceOf(TabNotReadyError);
      expect(leaks(err)).toBe(false);
      expect((await browser.pages()).length).toBe(before);
    }, T);

    browserTest('reload rejects without the password in the error', async () => {
      const own = Bun.serve({
        port: 0,
        fetch: () => new Response(Bun.file(FIXTURE), { headers: { 'content-type': 'text/html' } }),
      });
      const t = await open(own.port as number);
      tabs.push(t);
      await own.stop(true);
      const err = await rejection(t.reload());
      expect(err).toBeInstanceOf(TabNotReadyError);
      expect(leaks(err)).toBe(false);
    }, T);
  });

  browserTest('the password is not in the browser process arguments', () => {
    expect(browser.process()!.spawnargs.join(' ')).not.toContain(PASSWORD);
  });

  browserTest('the browser process arguments have no flag that turns the sandbox off', () => {
    expect(browser.process()!.spawnargs.filter(a => /no-sandbox|disable-setuid-sandbox/.test(a))).toEqual([]);
  });

  describe('timeouts and logout probe (mocked page)', () => {
    function mockBrowser(pageOverrides: Record<string, unknown>) {
      let closed = false;
      const page = {
        createCDPSession: async () => ({ send: async () => ({}) }),
        on: () => {},
        goto: async () => {},
        isClosed: () => closed,
        close: async () => { closed = true; },
        evaluate: async () => false,
        ...pageOverrides,
      };
      return {
        browser: { newPage: async () => page } as unknown as Browser,
        page,
      };
    }

    test('gotoRedacted bounds hanging page.goto with gotoTimeoutMs and redacts password', async () => {
      const { browser: b } = mockBrowser({
        goto: async (u: string) => {
          if (u === 'about:blank') return;
          await new Promise(() => {});
        },
      });
      const err = await rejection(openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'super-secret-password',
        fps: 15,
        gotoTimeoutMs: 40,
      }));
      expect(err).toBeInstanceOf(TabNotReadyError);
      expect((err as Error).message).toContain('http://127.0.0.1:7780/bot');
      expect((err as Error).message).not.toContain('super-secret-password');
    });

    test('navigation and login errors name the bot page without its userinfo, query or fragment', async () => {
      const botPageUrl = 'https://basic-user:basic-pass@game.example.org/bot?key=query-token#frag';
      const safe = 'https://game.example.org/bot';

      const refused = mockBrowser({
        goto: async (u: string) => {
          if (u !== 'about:blank') throw new Error(`net::ERR_CONNECTION_REFUSED at ${u}`);
        },
      });
      const openErr = await rejection(openGameTab({ browser: refused.browser, botPageUrl, account: 'abc', password: 'pw', fps: 15 }));
      expect(openErr).toBeInstanceOf(TabNotReadyError);
      expect((openErr as Error).message).toBe(`navigation to ${safe} failed: net::ERR_CONNECTION_REFUSED`);

      const timedOut = mockBrowser({
        url: () => `${safe}?bot=abc`,
        reload: async () => { throw new Error('net::ERR_TIMED_OUT'); },
      });
      const t1 = await openGameTab({ browser: timedOut.browser, botPageUrl, account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      const reloadErr = await rejection(t1.reload({ ignoreCache: true }));
      expect(reloadErr).toBeInstanceOf(TabNotReadyError);
      expect((reloadErr as Error).message).toBe(`reload of ${safe} failed: net::ERR_TIMED_OUT`);

      const noClient = mockBrowser({ url: () => 'about:blank', waitForFunction: async () => { throw new Error('no client'); } });
      const t2 = await openGameTab({ browser: noClient.browser, botPageUrl, account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      const loginErr = await rejection(t2.reload());
      expect(loginErr).toBeInstanceOf(TabNotReadyError);
      expect((loginErr as Error).message).toBe(`client autoLogin on ${safe} failed`);
    });

    test('the wait for the client polls on a timer, not with requestAnimationFrame', async () => {
      let waitOpts: { polling?: unknown } | undefined;
      const m = mockBrowser({
        url: () => 'about:blank',
        waitForFunction: async (_fn: unknown, o?: { polling?: unknown }) => { waitOpts = o; },
      });
      const t = await openGameTab({ browser: m.browser, botPageUrl: 'http://127.0.0.1:7780/bot', account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      await t.reload();
      expect(typeof waitOpts?.polling).toBe('number');
    });

    test('navigation, reload and login timeouts name the bot page without its userinfo, query or fragment', async () => {
      const botPageUrl = 'https://basic-user:basic-pass@game.example.org/bot?key=query-token#frag';
      const safe = 'https://game.example.org/bot';
      const hang = () => new Promise<never>(() => {});
      const tabOpts = { botPageUrl, account: 'abc', password: 'pw', fps: 15, gotoTimeoutMs: 40 };
      const message = (err: unknown) => {
        expect(err).toBeInstanceOf(TabNotReadyError);
        return (err as Error).message;
      };

      const nav = mockBrowser({ goto: async (u: string) => { if (u !== 'about:blank') await hang(); } });
      expect(message(await rejection(openGameTab({ browser: nav.browser, ...tabOpts })))).toBe(`navigation to ${safe} failed: timeout`);

      const reloading = mockBrowser({ url: () => `${safe}?bot=abc`, reload: hang });
      const t1 = await openGameTab({ browser: reloading.browser, ...tabOpts, deferLogin: true });
      expect(message(await rejection(t1.reload({ ignoreCache: true })))).toBe(`reload of ${safe} failed: timeout`);

      const noClient = mockBrowser({ url: () => 'about:blank', waitForFunction: hang });
      const t2 = await openGameTab({ browser: noClient.browser, ...tabOpts, deferLogin: true });
      expect(message(await rejection(t2.reload()))).toBe(`client autoLogin on ${safe} did not become ready`);

      // autoLogin itself gets at least AUTO_LOGIN_DEADLINE_MS (30 s): fake timers run it out.
      const stuck = mockBrowser({ url: () => 'about:blank', waitForFunction: async () => {}, evaluate: hang });
      const t3 = await openGameTab({ browser: stuck.browser, ...tabOpts, deferLogin: true });
      jest.useFakeTimers();
      try {
        const err = rejection(t3.reload());
        for (let i = 0; i < 100; i++) await Promise.resolve();   // up to the autoLogin evaluate
        jest.advanceTimersByTime(30_000);
        expect(message(await err)).toBe(`client autoLogin on ${safe} timed out`);
      } finally {
        jest.useRealTimers();
      }
    });

    test('logout() returns true immediately if page.isClosed() is true', async () => {
      let evalCalled = false;
      const { browser: b } = mockBrowser({
        isClosed: () => true,
        evaluate: async () => { evalCalled = true; return true; },
      });
      const t = await openGameTab({ browser: b, botPageUrl: 'http://127.0.0.1:7780/bot', account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      expect(await t.logout(100)).toBe(true);
      expect(evalCalled).toBe(false);
    });

    test('logout() treats evaluate errors as unknown and returns false when deadlineMs expires', async () => {
      let calls = 0;
      const { browser: b } = mockBrowser({
        evaluate: async () => { calls++; throw new Error('Execution context destroyed'); },
      });
      const t = await openGameTab({ browser: b, botPageUrl: 'http://127.0.0.1:7780/bot', account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      expect(await t.logout(120)).toBe(false);
      expect(calls).toBeGreaterThanOrEqual(2);
    });

    test('logout() gives up at once, unconfirmed, when the browser connection is gone', async () => {
      let calls = 0;
      const { page } = mockBrowser({
        evaluate: async () => { calls++; throw new Error('Protocol error (Runtime.callFunctionOn): Session closed.'); },
      });
      const b = { connected: true, newPage: async () => page };
      const t = await openGameTab({ browser: b as unknown as Browser, botPageUrl: 'http://127.0.0.1:7780/bot', account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      // A browser crash or OOM kill: the connection drops, but puppeteer pages still report isClosed() false.
      b.connected = false;
      const t0 = Date.now();
      expect(await t.logout(10_000)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(300);
      expect(calls).toBeLessThanOrEqual(1);
    });

    test('logout() gives up at once, unconfirmed, when the browser connection drops during its check', async () => {
      let calls = 0;
      const b = { connected: true, newPage: async (): Promise<unknown> => page };
      const { page } = mockBrowser({
        // The browser crashes while the check runs: the evaluate fails after the connection dropped.
        evaluate: async () => {
          calls++;
          b.connected = false;
          throw new Error('Protocol error (Runtime.callFunctionOn): Target closed.');
        },
      });
      const t = await openGameTab({ browser: b as unknown as Browser, botPageUrl: 'http://127.0.0.1:7780/bot', account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      const t0 = Date.now();
      expect(await t.logout(10_000)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(200);   // no 250 ms wait for a second check
      expect(calls).toBe(1);
    });

    test('logout() retries after unknown probe and returns true once out_of_game is confirmed', async () => {
      let calls = 0;
      const { browser: b } = mockBrowser({
        evaluate: async () => {
          calls++;
          if (calls === 1) throw new Error('transient');
          return false;
        },
      });
      const t = await openGameTab({ browser: b, botPageUrl: 'http://127.0.0.1:7780/bot', account: 'abc', password: 'pw', fps: 15, deferLogin: true });
      expect(await t.logout(1_000)).toBe(true);
      expect(calls).toBe(2);
    });

    test('inGame() bounds hanging applyFramerateIfInGame() evaluate with evalDeadlineMs', async () => {
      let framerateAttempted = false;
      const { browser: b } = mockBrowser({
        evaluate: async (fn: (...args: unknown[]) => unknown) => {
          if (fn.toString().includes('setTargetedFramerate')) {
            framerateAttempted = true;
            return new Promise(() => {}); // applyFramerate hangs
          }
          return true; // inGame check passes
        },
      });
      const t = await openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'pw',
        fps: 15,
        deferLogin: true,
        evalDeadlineMs: 40,
      });
      const t0 = Date.now();
      expect(await t.inGame()).toBe(true);
      expect(Date.now() - t0).toBeLessThan(200);
      expect(framerateAttempted).toBe(true);
    });

    test('selfCheck(), inGame(), loginMessage(), and keepAlive() honor evalDeadlineMs', async () => {
      const { browser: b } = mockBrowser({
        evaluate: () => new Promise(() => {}),
      });
      const t = await openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'pw',
        fps: 15,
        deferLogin: true,
        evalDeadlineMs: 40,
      });
      const t0 = Date.now();
      await Promise.all([
        expect(t.selfCheck()).rejects.toThrow(/selfCheck timed out/),
        expect(t.inGame()).rejects.toThrow(/inGame check timed out/),
        expect(t.loginMessage()).resolves.toBeNull(),
        expect(t.keepAlive()).rejects.toThrow(/keepAlive timed out/),
      ]);
      // The page never answers, so any end proves the deadline. The bound leaves room for a busy machine.
      expect(Date.now() - t0).toBeLessThan(2_000);
    });

    test('reload() recreates a closed or crashed page and re-applies CDP + worker hooks', async () => {
      const { EventEmitter } = await import('node:events');
      const cdpCalls: string[] = [];
      let pageNum = 0;
      const createdPages: Array<InstanceType<typeof EventEmitter> & { closed: boolean; evalResult: boolean; gotos: string[] }> = [];
      const b = {
        newPage: async () => {
          const idx = ++pageNum;
          const p = Object.assign(new EventEmitter(), {
            closed: false,
            evalResult: true,
            gotos: [] as string[],
            createCDPSession: async () => ({
              send: async (m: string) => { cdpCalls.push(`p${idx}:${m}`); return {}; },
            }),
            goto: async (u: string) => { p.gotos.push(u); },
            reload: async () => {},
            url: () => 'about:blank',
            isClosed: () => p.closed,
            close: async () => { p.closed = true; },
            waitForFunction: async () => {},
            evaluate: async () => p.evalResult,
          });
          createdPages.push(p);
          return p;
        },
      } as unknown as Browser;

      const t = await openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'pw',
        fps: 15,
        deferLogin: true,
      });
      expect(createdPages).toHaveLength(1);
      // Simulate page close event + isClosed()
      createdPages[0]!.closed = true;
      createdPages[0]!.emit('close');
      await t.reload();
      expect(createdPages).toHaveLength(2);
      expect(cdpCalls).toContain('p2:Network.enable');
      expect(cdpCalls).toContain('p2:Network.setBlockedURLs');

      // Also verify workercreated hook on the recreated page
      createdPages[1]!.emit('workercreated', {
        client: { send: async (m: string) => { cdpCalls.push(`w2:${m}`); return {}; } },
      });
      await Bun.sleep(10);
      expect(cdpCalls).toContain('w2:Network.enable');
      expect(cdpCalls).toContain('w2:Network.setBlockedURLs');

      // Simulate page error event while isClosed() is false
      createdPages[1]!.emit('error', new Error('Target crashed'));
      await t.reload();
      expect(createdPages).toHaveLength(3);
      expect(createdPages[1]!.closed).toBe(true);
    });

    test('frame() skips waitForSelector when #canvas is already present', async () => {
      let waitSelectorCalls = 0;
      const { browser: b } = mockBrowser({
        waitForSelector: async () => { waitSelectorCalls++; },
        evaluate: async () => 'data:image/png;base64,iVBORw0KGgo=',
      });
      const t = await openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'pw',
        fps: 15,
        deferLogin: true,
      });
      const png = await t.frame('view');
      expect(png.byteLength).toBeGreaterThan(0);
      expect(waitSelectorCalls).toBe(0);
    });

    test('H1: reload timeout and consecutive inGame timeouts mark page unhealthy; reload closes old page via CDP Page.close to bypass screenshot lock', async () => {
      const { EventEmitter } = await import('node:events');
      let pageNum = 0;
      let releaseLock!: () => void;
      let lock: Promise<void> = Promise.resolve();
      const cdpCalls: string[] = [];
      let evalMode: 'hang' | 'ok' = 'ok';
      let reloadMode: 'hang' | 'ok' = 'ok';
      const createdPages: Array<InstanceType<typeof EventEmitter> & { closed: boolean }> = [];
      const b = {
        connected: true,
        newPage: async () => {
          await lock;
          const idx = ++pageNum;
          const p = Object.assign(new EventEmitter(), {
            closed: false,
            createCDPSession: async () => ({
              send: async (m: string) => {
                cdpCalls.push(`p${idx}:${m}`);
                if (m === 'Page.close') {
                  p.closed = true;
                  releaseLock?.();
                }
                return {};
              },
            }),
            goto: async () => {},
            reload: async () => {
              if (idx === 1 && reloadMode === 'hang') return new Promise<void>(() => {});
            },
            url: () => (idx === 1 ? 'http://127.0.0.1:7780/bot?bot=abc' : 'about:blank'),
            isClosed: () => p.closed,
            close: async () => { await lock; p.closed = true; },
            waitForFunction: async () => {},
            evaluate: async () => {
              if (evalMode === 'hang') return new Promise<boolean>(() => {});
              return true;
            },
          });
          createdPages.push(p);
          return p;
        },
      } as unknown as Browser;

      const t = await openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'pw',
        fps: 15,
        deferLogin: true,
        gotoTimeoutMs: 40,
        evalDeadlineMs: 40,
      });

      // Reload timeout marks page 1 unhealthy.
      reloadMode = 'hang';
      await expect(t.reload({ ignoreCache: true })).rejects.toThrow(/timeout/);

      // Hold the browser-wide screenshot lock; only CDP Page.close releases it.
      lock = new Promise<void>(r => { releaseLock = r; });
      reloadMode = 'ok';
      await t.reload();
      expect(createdPages).toHaveLength(2);
      expect(cdpCalls).toContain('p1:Page.close');
      expect(cdpCalls).toContain('p2:Network.enable');
      expect(cdpCalls).toContain('p2:Network.setBlockedURLs');

      // Consecutive inGame() timeouts mark page 2 unhealthy so next reload() replaces it.
      evalMode = 'hang';
      await expect(t.inGame()).rejects.toThrow(/inGame check timed out/);
      await expect(t.inGame()).rejects.toThrow(/inGame check timed out/);
      evalMode = 'ok';
      await t.reload();
      expect(createdPages).toHaveLength(3);
      expect(cdpCalls).toContain('p2:Page.close');
      expect(cdpCalls).toContain('p3:Network.setBlockedURLs');
      await t.close();
    });

    test('H2: stale park() closes its fresh page instead of overwriting page after reload() or close()', async () => {
      const { EventEmitter } = await import('node:events');
      let pageNum = 0;
      let releaseParkNewPage!: () => void;
      const parkGate = new Promise<void>(r => { releaseParkNewPage = r; });
      const createdPages: Array<InstanceType<typeof EventEmitter> & { closed: boolean; urlStr: string }> = [];
      const b = {
        connected: true,
        newPage: async () => {
          const idx = ++pageNum;
          if (idx === 2) await parkGate;
          const p = Object.assign(new EventEmitter(), {
            closed: false,
            urlStr: idx === 1 ? 'http://127.0.0.1:7780/bot?bot=abc' : 'about:blank',
            createCDPSession: async () => ({ send: async () => ({}) }),
            goto: async (u: string) => { p.urlStr = u; },
            reload: async () => {},
            url: () => p.urlStr,
            isClosed: () => p.closed,
            close: async () => { p.closed = true; },
            waitForFunction: async () => {},
            evaluate: async () => true,
          });
          createdPages.push(p);
          return p;
        },
      } as unknown as Browser;

      const t = await openGameTab({
        browser: b,
        botPageUrl: 'http://127.0.0.1:7780/bot',
        account: 'abc',
        password: 'pw',
        fps: 15,
        deferLogin: true,
        gotoTimeoutMs: 500,
      });

      // Put page #1 on the bot URL so park() replaces it rather than returning early.
      createdPages[0]!.urlStr = 'http://127.0.0.1:7780/bot?bot=abc';
      // Start park() which blocks in newPage() for page #2.
      const parkP = t.park!();
      await Bun.sleep(10);
      // Concurrent reload() bumps pageGen while park() is still in flight.
      await t.reload();
      // Now let stale park() finish creating page #2: it must close #2, not replace #1.
      releaseParkNewPage();
      await parkP;
      expect(createdPages[1]!.closed).toBe(true);
      expect(createdPages[0]!.closed).toBe(false);
      await t.close();
      expect(createdPages[0]!.closed).toBe(true);
    });
  });
});
