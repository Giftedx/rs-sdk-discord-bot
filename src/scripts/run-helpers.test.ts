// Tests of the helpers in scripts/run-helpers.ts. They live here because `bun test` runs src/ only.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ConfigError } from '../shared/config';
import { parseBoxCheckArgs, tryReadSnippet } from '../../scripts/box-check';
import { loginMessage, parseIdleTestArgs } from '../../scripts/idle-test';
import { makeLiveRedact, parseLiveCheckArgs, redactJsonStrings } from '../../scripts/live-check';
import { formatTable, parseMeasureArgs, type ScenarioResult } from '../../scripts/measure';
import {
  DEMO_PASSWORD_MIN,
  DemoModeError,
  LOCAL_EXAMPLE_ACCOUNT,
  boxChildCommand,
  boxChildEnv,
  checkDemoAllowed,
  classifyActionResult,
  createScratchDir,
  loadModeConfig,
  makeRedact,
  newBootToken,
  provenance,
  readGitCommit,
  startCountingRelay,
} from '../../scripts/run-helpers';
import { parseMaxMs, parseSeedOnly, parseSeedOrder, resultLine } from '../../scripts/seed-check';

const PASSWORD = 'Abcdefgh12345678';
const demoEnv = { RS_ACCOUNT: 'mybot1', RS_PASSWORD: PASSWORD, RS_ALLOW_DEMO: '1' };

test('mode local points at the local stack and needs no opt-in', () => {
  const c = loadModeConfig('local', { RS_ACCOUNT: LOCAL_EXAMPLE_ACCOUNT, RS_PASSWORD: 'x' });
  expect(c.gatewayUrl).toBe('ws://localhost:7780');
  expect(c.botPageUrl).toBe('http://localhost:8888/bot');
});

test('mode demo needs RS_ALLOW_DEMO=1', () => {
  expect(() => loadModeConfig('demo', { ...demoEnv, RS_ALLOW_DEMO: undefined })).toThrow(DemoModeError);
  expect(() => loadModeConfig('demo', { ...demoEnv, RS_ALLOW_DEMO: 'true' })).toThrow(DemoModeError);
  expect(loadModeConfig('demo', demoEnv).account.name).toBe('mybot1');
});

test('mode demo refuses the example account of the local stack', () => {
  expect(() => checkDemoAllowed({ ...demoEnv, RS_ACCOUNT: LOCAL_EXAMPLE_ACCOUNT })).toThrow(DemoModeError);
});

test('mode demo refuses a short password and does not print it', () => {
  const short = 'q'.repeat(DEMO_PASSWORD_MIN - 1);
  let message = '';
  try {
    checkDemoAllowed({ ...demoEnv, RS_PASSWORD: short });
  } catch (error) {
    expect(error).toBeInstanceOf(DemoModeError);
    message = (error as Error).message;
  }
  expect(message).not.toBe('');
  expect(message).not.toContain(short);
  expect(() => checkDemoAllowed({ ...demoEnv, RS_PASSWORD: undefined })).toThrow(DemoModeError);
});

test('an allowed demo configuration still passes the checks of loadConfig', () => {
  expect(() => loadModeConfig('demo', { ...demoEnv, RS_ACCOUNT: 'Not-Valid' })).toThrow(ConfigError);
});

test('the boot token has 32 characters and changes at each call', () => {
  const a = newBootToken();
  expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(newBootToken()).not.toBe(a);
});

test('redact replaces the boot token and a password of 4 or more characters', () => {
  const redact = makeRedact('boot-token-value', PASSWORD);
  expect(redact(`a boot-token-value b ${PASSWORD} c`)).toBe('a <boot token> b <game password> c');
  expect(makeRedact('boot-token-value', 'x')('box x')).toBe('box x');
});

test('the box child environment holds the boot token and never the game password', () => {
  const env = boxChildEnv({ account: 'mybot1', bootToken: 'boot-token-value', proxyPort: 7790, password: PASSWORD });
  expect(env.PASSWORD).toBe('boot-token-value');
  expect(env.GATEWAY_URL).toBe('ws://127.0.0.1:7790');
  expect(Object.keys(env).sort()).toEqual(
    [
      'AUTO_LAUNCH_BROWSER', 'BOT_USERNAME', 'GATEWAY_URL', 'HOME', 'PASSWORD', 'PATH', 'SHOW_CHAT',
      ...(process.platform === 'win32' && process.env.SYSTEMROOT ? ['SYSTEMROOT'] : []),
      'TELEMETRY',
    ].sort(),
  );
  expect(Object.values(env)).not.toContain(PASSWORD);
  expect(() => boxChildEnv({ account: 'mybot1', bootToken: PASSWORD, proxyPort: 7790, password: PASSWORD })).toThrow();
});

test('a box child does not load a .env file from its working directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'box-child-env-'));
  try {
    writeFileSync(join(dir, '.env'), 'RS_PASSWORD=from-the-env-file');
    writeFileSync(join(dir, 'probe.ts'), "console.log(process.env.RS_PASSWORD ?? 'absent');");
    const env = boxChildEnv({ account: 'mybot1', bootToken: 'boot-token-value', proxyPort: 7790, password: PASSWORD });
    const child = Bun.spawn(boxChildCommand('probe.ts'), { cwd: dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(child.stdout as ReadableStream).text();
    expect(await child.exited).toBe(0);
    expect(out.trim()).toBe('absent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readGitCommit reads a loose ref, a packed ref, a detached HEAD and a worktree', () => {
  const sha = (c: string) => c.repeat(40);
  const files = (m: Record<string, string>) => (p: string) => m[p.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')] ?? null;
  const root = '/r';
  expect(readGitCommit(root, {}, files({ '/r/.git/HEAD': 'ref: refs/heads/main\n', '/r/.git/refs/heads/main': `${sha('a')}\n` }))).toBe(sha('a'));
  expect(readGitCommit(root, {}, files({ '/r/.git/HEAD': 'ref: refs/heads/main', '/r/.git/packed-refs': `# pack\n${sha('b')} refs/heads/main\n` }))).toBe(sha('b'));
  expect(readGitCommit(root, {}, files({ '/r/.git/HEAD': sha('c') }))).toBe(sha('c'));
  expect(readGitCommit(root, {}, files({
    '/r/.git': 'gitdir: /m/.git/worktrees/w\n', '/m/.git/worktrees/w/HEAD': 'ref: refs/heads/x', '/m/.git/worktrees/w/commondir': '../..\n',
    '/m/.git/refs/heads/x': sha('d'),
  }))).toBe(sha('d'));
  expect(readGitCommit(root, { RS_GIT_COMMIT: sha('e') }, files({}))).toBe(sha('e'));
  expect(readGitCommit(root, {}, files({ '/r/.git/HEAD': 'ref: refs/../../etc/x' }))).toBeNull();
  expect(readGitCommit(root, {}, files({}))).toBeNull();
});

test('provenance takes the path of the started browser before the configured one', async () => {
  const b = { process: () => ({ spawnfile: '/opt/c/1/chrome' }), version: async () => 'Chrome/1' };
  expect(await provenance(b, '/cfg', 'x')).toEqual({ gitCommit: 'x', chromePath: '/opt/c/1/chrome', chromeVersion: 'Chrome/1' });
  expect(await provenance(null, '/cfg', null)).toEqual({ gitCommit: null, chromePath: '/cfg', chromeVersion: null });
});

test('classifyActionResult tells a gateway result from a refusal of the proxy', () => {
  const r = (result: unknown) => JSON.stringify({ type: 'sdk_action_result', actionId: 1, result });
  expect(classifyActionResult(r({ success: true, message: 'ok' }))).toBe('gateway');
  expect(classifyActionResult(r({ success: false, message: 'no path' }))).toBe('gateway');
  expect(classifyActionResult(r({ success: false, message: 'blocked by policy: logout_component' }))).toBe('proxy');
  expect(classifyActionResult(r({ success: false, message: 'upstream not connected' }))).toBe('proxy');
  expect(classifyActionResult(JSON.stringify({ type: 'sdk_state', state: {} }))).toBeNull();
  expect(classifyActionResult('not json')).toBeNull();
});

test('the counting relay passes messages both ways and counts the action results', async () => {
  const target = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) { return req.headers.get('origin') !== null ? new Response('no', { status: 403 }) : srv.upgrade(req) ? undefined : new Response('x'); },
    websocket: {
      message(ws, m) {
        ws.send(JSON.stringify({ type: 'sdk_state', state: { echo: String(m) } }));
        ws.send(JSON.stringify({ type: 'sdk_action_result', actionId: 1, result: { success: true } }));
        ws.send(JSON.stringify({ type: 'sdk_action_result', actionId: 2, result: { success: false, message: 'blocked by policy: x' } }));
      },
    },
  });
  const relay = startCountingRelay(target.port as number);
  try {
    const got: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${relay.port}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => ws.send('hello'));
      ws.addEventListener('message', ev => { got.push(String(ev.data)); if (got.length === 3) resolve(); });
      ws.addEventListener('error', () => reject(new Error('socket error')));
      setTimeout(() => reject(new Error('timeout')), 5_000);
    });
    ws.close();
    expect(JSON.parse(got[0]!).state.echo).toBe('hello');
    expect(relay.counts()).toEqual({ gateway: 1, proxy: 1 });
  } finally {
    await relay.stop();
    await target.stop(true);
  }
});

test('createScratchDir picks fallback tmpdir or <root>/data based on BOXD_SOCKET and sets 0o711', () => {
  const base = mkdtempSync(join(tmpdir(), 'scratch-helper-test-'));
  const root = join(base, 'root');
  const fallback = join(base, 'tmp');
  mkdirSync(fallback);
  try {
    const plain = createScratchDir('probe', { BOXD_SOCKET: '   ' }, root, fallback);
    expect(dirname(plain)).toBe(fallback);
    expect(basename(plain).startsWith('probe-')).toBe(true);
    expect(existsSync(join(root, 'data'))).toBe(false);
    if (process.platform !== 'win32') expect(statSync(plain).mode & 0o777).toBe(0o711);

    const boxd = createScratchDir('probe', { BOXD_SOCKET: '/run/rs-boxd/boxd.sock' }, root, fallback);
    expect(dirname(boxd)).toBe(join(root, 'data'));
    expect(basename(boxd).startsWith('.probe-')).toBe(true);
    if (process.platform !== 'win32') expect(statSync(boxd).mode & 0o777).toBe(0o711);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('proxy-proof.ts exits 2 on unexpected trailing CLI arguments', () => {
  const r = Bun.spawnSync([process.execPath, 'scripts/proxy-proof.ts', 'local', '--bogus']);
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain('usage: bun scripts/proxy-proof.ts local|demo');
});

test('seed-check helpers parse SEED_CHECK_MS, SEED_ONLY, seed order, and result lines', () => {
  expect(parseMaxMs(undefined)).toBe(60_000);
  expect(parseMaxMs('15000')).toBe(15_000);
  expect(() => parseMaxMs('999')).toThrow('invalid SEED_CHECK_MS');
  expect(() => parseMaxMs('abc')).toThrow('invalid SEED_CHECK_MS');

  expect(parseSeedOnly(undefined)).toEqual([]);
  expect(parseSeedOnly(' walk-to , , chop-and-bank ')).toEqual(['walk-to', 'chop-and-bank']);

  const seeds = [{ name: 'bank-deposit-all' }, { name: 'custom' }, { name: 'skip-tutorial' }, { name: 'walk-to' }];
  expect(parseSeedOrder(seeds).map(s => s.name)).toEqual(['skip-tutorial', 'walk-to', 'bank-deposit-all', 'custom']);
  expect(parseSeedOrder(seeds, ['walk-to', 'custom']).map(s => s.name)).toEqual(['walk-to', 'custom']);

  expect(resultLine('line\n── Result ──\n  {"ok":true}  \n')).toBe('{"ok":true}');
  expect(resultLine('── Error ── boom\ntail')).toBe('── Error ── boom');
  expect(resultLine('first\nlast')).toBe('last');
});

test('live-check helpers parse args and recursively redact JSON strings', () => {
  expect(parseLiveCheckArgs(['local'])).toBe('local');
  expect(parseLiveCheckArgs(['demo'])).toBe('demo');
  expect(parseLiveCheckArgs([])).toBeNull();
  expect(parseLiveCheckArgs(['local', '--bogus'])).toBeNull();

  const redact = makeLiveRedact('mybot1', PASSWORD);
  expect(redactJsonStrings({
    msg: `user mybot1 pw ${PASSWORD}`,
    nested: [`${PASSWORD} ok`, 42, true, null],
  }, redact)).toEqual({
    msg: 'user <account> pw <game password>',
    nested: ['<game password> ok', 42, true, null],
  });
});

test('idle-test helpers parse args and read loginMessage safely', async () => {
  expect(parseIdleTestArgs(['local', 'idle'])).toEqual({ mode: 'local', phase: 'idle', quick: false });
  expect(parseIdleTestArgs(['demo', 'relogin', '--quick'])).toEqual({ mode: 'demo', phase: 'relogin', quick: true });
  expect(parseIdleTestArgs(['local', 'idle', 'extra'])).toBeNull();
  expect(parseIdleTestArgs(['local', 'idle', '--bogus'])).toBeNull();
  expect(parseIdleTestArgs(['local', 'other'])).toBeNull();

  expect(await loginMessage(null)).toBe('');
  expect(await loginMessage({
    evaluate: async <T>(fn: () => T) => {
      const prev = (globalThis as { window?: unknown }).window;
      (globalThis as { window?: unknown }).window = { gameClient: { loginMes1: 'Account', loginMes2: 'Already logged in' } };
      try { return fn(); } finally { (globalThis as { window?: unknown }).window = prev; }
    },
  })).toBe('Account / Already logged in');
  expect(await loginMessage({ evaluate: async () => { throw new Error('detached'); } })).toBe('');
});

test('measure helpers parse args and format summary tables', () => {
  expect(parseMeasureArgs(['local'])).toEqual({ mode: 'local', quick: false });
  expect(parseMeasureArgs(['demo', '--quick'])).toEqual({ mode: 'demo', quick: true });
  expect(parseMeasureArgs(['local', 'extra'])).toBeNull();
  expect(parseMeasureArgs(['local', '--bogus'])).toBeNull();

  const rows: ScenarioResult[] = [{
    name: 'tab',
    sampled: 'browser',
    rootPids: [1],
    samples: [{ windowMs: 1000, pssMb: 120.5, cpuPercentOfOneCore: 12.3, processes: 4, pssUnreadable: 0, cpuProcesses: 4 } as ScenarioResult['samples'][number]],
    pssMbMean: 120.5,
    cpuPercentMean: 12.3,
    cpuPercentOfAllCoresMean: 3.075,
    inGameAtEnd: true,
    gameTabVisibility: 'visible',
    gameClientFps: 15,
    tapFramesInWindows: 0,
    tapFramesPerSecond: null,
  }];
  const tbl = formatTable(rows, 4);
  expect(tbl).toContain('CPU % of all 4 cores');
  expect(tbl).toContain('120.5 (120.5-120.5)');
  expect(tbl).toContain('3.08');
  expect(tbl).toContain('4/4');
});

test('box-check helpers validate args/platform/BOX_USER and build probe snippets', () => {
  expect(parseBoxCheckArgs([], 'linux', { BOX_USER: 'rsbox' })).toBe('rsbox');
  expect(parseBoxCheckArgs(['--bogus'], 'linux', { BOX_USER: 'rsbox' })).toBeNull();
  expect(parseBoxCheckArgs([], 'win32', { BOX_USER: 'rsbox' })).toBeNull();
  expect(parseBoxCheckArgs([], 'linux', { BOX_USER: '' })).toBeNull();
  expect(tryReadSnippet('/etc/passwd')).toContain('"/etc/passwd"');
});

test('script CLIs exit 2 quickly on invalid arguments or environment', () => {
  const cases: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [
    { args: ['scripts/seed-check.ts', '--bogus'] },
    { args: ['scripts/seed-check.ts'], env: { SEED_CHECK_MS: '500' } },
    { args: ['scripts/live-check.ts', 'local', '--bogus'] },
    { args: ['scripts/idle-test.ts', 'local', '--bogus'] },
    { args: ['scripts/measure.ts', 'local', '--bogus'] },
    { args: ['scripts/box-check.ts', '--bogus'], env: { BOX_USER: 'rsbox' } },
  ];
  for (const c of cases) {
    const r = Bun.spawnSync([process.execPath, ...c.args], {
      env: c.env ? { ...process.env, ...c.env } : process.env,
    });
    expect(r.exitCode).toBe(2);
  }
});
