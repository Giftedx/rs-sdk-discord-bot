import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  absPath, access, checkDemo, checkGameUrls, ConfigError, DEFAULT_MAX_JOB_MIN, DEMO_HOST, int, loadConfig,
  MAX_JOB_MIN, num, parseBoolFlag, parseBoxUser, parseChromePath, parseOptionalSnowflake, readGuildsFile,
} from './config';

const base = { RS_ACCOUNT: 'abc123', RS_PASSWORD: 'pw' };

test('defaults point at the demo world', () => {
  const c = loadConfig(base);
  expect(c.serverHost).toBe('rs-sdk.maxbittker.com');
  expect(c.gatewayUrl).toBe('wss://rs-sdk.maxbittker.com/gateway');
  expect(c.botPageUrl).toBe('https://rs-sdk.maxbittker.com/bot');
  expect(c.fps).toBe(15);
  expect(c.proxyPort).toBe(7790);
});
test('RS_CHROME_PATH is optional and must be absolute', () => {
  expect(loadConfig(base).chromePath).toBeNull();
  expect(loadConfig({ ...base, RS_CHROME_PATH: '' }).chromePath).toBeNull();
  expect(loadConfig({ ...base, RS_CHROME_PATH: '/opt/rs-chrome/1/chrome-linux64/chrome' }).chromePath)
    .toBe('/opt/rs-chrome/1/chrome-linux64/chrome');
  expect(() => loadConfig({ ...base, RS_CHROME_PATH: 'chrome-linux64/chrome' })).toThrow(ConfigError);
  expect(parseChromePath(undefined)).toBeNull();
});
test('accepts a password of 20 characters and rejects 21, without the value in the error', () => {
  expect(loadConfig({ ...base, RS_PASSWORD: 'a'.repeat(20) }).account.password).toBe('a'.repeat(20));
  let err: unknown;
  try { loadConfig({ ...base, RS_PASSWORD: 'Q'.repeat(21) }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ConfigError);
  expect(String(err)).not.toContain('QQQQ');
});
test('rejects the old host name and normalizes serverHost case', () => {
  expect(() => loadConfig({ ...base, RS_SERVER_HOST: 'rs-sdk-demo.fly.dev' })).toThrow(ConfigError);
  expect(() => loadConfig({ ...base, RS_SERVER_HOST: 'RS-SDK-DEMO.FLY.DEV' })).toThrow(ConfigError);
  expect(() => loadConfig({ ...base, RS_SERVER_HOST: 'rs-sdk-demo.fly.dev.' })).toThrow(ConfigError);
  expect(loadConfig({ ...base, RS_SERVER_HOST: 'RS-SDK.MAXBITTKER.COM.' }).serverHost).toBe('rs-sdk.maxbittker.com');
});
test('RS_SERVER_HOST must be a host name of letters, digits, dots and hyphens, and the error names the variable only', () => {
  const longest = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.org`;
  expect(loadConfig({ ...base, RS_SERVER_HOST: longest }).serverHost).toBe(longest);
  expect(loadConfig({ ...base, RS_SERVER_HOST: ' Game-1.Example.org.. ' }).serverHost).toBe('game-1.example.org');
  for (const bad of ['game_x.example.org', '[2001:db8::1]', '-bad.example.org', 'bad.example.org-', `${longest}x`, 'game.example.org:443', 'gäme.example.org']) {
    let err: unknown;
    try { loadConfig({ ...base, RS_SERVER_HOST: bad }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain('RS_SERVER_HOST must be a host name');
    expect(String(err)).not.toContain(bad.trim().slice(0, 8));
  }
});
test('RS_SERVER_HOST trims only the ASCII white space that the firewall trims, and refuses any other character, such as a no-break space or the Kelvin sign', () => {
  expect(loadConfig({ ...base, RS_SERVER_HOST: '\t\n\v\f\r game.example.org \t\n\v\f\r' }).serverHost).toBe('game.example.org');
  // U+00A0 no-break space, U+FEFF byte order mark, U+3000 ideographic space, and U+212A
  // Kelvin sign, which toLowerCase() turns into an ASCII k.
  for (const bad of ['\u00a0game.example.org', 'game.example.org\u00a0', '\ufeffgame.example.org', 'game.example.org\u3000', 'game.example.or\u212a']) {
    let err: unknown;
    try { loadConfig({ ...base, RS_SERVER_HOST: bad }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConfigError);
    expect(err).toEqual(new ConfigError('RS_SERVER_HOST must be a host name: letters, digits, dots and hyphens'));
  }
});
test('rejects an account name that is not lower-case alphanumeric, 1 to 12', () => {
  for (const bad of ['', 'Abc', 'has space', 'thirteenchars', 'a-b'])
    expect(() => loadConfig({ ...base, RS_ACCOUNT: bad })).toThrow(ConfigError);
});
test('rejects fps below 10 and above 50', () => {
  expect(() => loadConfig({ ...base, RS_FPS: '9' })).toThrow(ConfigError);
  expect(() => loadConfig({ ...base, RS_FPS: '51' })).toThrow(ConfigError);
});
test('rejects an empty password and never puts it in the error text', () => {
  expect(() => loadConfig({ RS_ACCOUNT: 'abc123', RS_PASSWORD: '' })).toThrow(ConfigError);
  let err: unknown;
  try { loadConfig({ ...base, RS_PASSWORD: 'sekret', RS_FPS: '1' }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ConfigError);
  expect(String(err)).not.toContain('sekret');
});
test('the game URLs must be wss:// and https:// on RS_SERVER_HOST', () => {
  const host = { ...base, RS_SERVER_HOST: 'game.example.org' };
  expect(loadConfig({ ...host, RS_GATEWAY_URL: 'wss://game.example.org/gateway', RS_BOT_PAGE_URL: 'https://game.example.org/bot' }).gatewayUrl)
    .toBe('wss://game.example.org/gateway');
  for (const bad of [
    { RS_GATEWAY_URL: 'ws://game.example.org/gateway' },
    { RS_GATEWAY_URL: 'wss://other.example.org/gateway' },
    { RS_GATEWAY_URL: 'https://game.example.org/gateway' },
    { RS_GATEWAY_URL: 'not a url' },
    { RS_BOT_PAGE_URL: 'http://game.example.org/bot' },
    { RS_BOT_PAGE_URL: 'https://game.example.org.evil.example/bot' },
    // One local URL is not the local stack: both must be local.
    { RS_GATEWAY_URL: 'ws://localhost:7780' },
  ]) expect(() => loadConfig({ ...host, ...bad })).toThrow(ConfigError);
});
test('the local stack may use ws:// and http:// when both URLs are local', () => {
  const c = loadConfig({ ...base, RS_GATEWAY_URL: 'ws://localhost:7780', RS_BOT_PAGE_URL: 'http://127.0.0.1:8888/bot' });
  expect(c.botPageUrl).toBe('http://127.0.0.1:8888/bot');
  expect(() => checkGameUrls('x', 'http://localhost:7780', 'http://localhost:8888/bot')).toThrow(ConfigError);
  expect(() => checkGameUrls('x', 'ws://localhost:7780', 'ftp://localhost/bot')).toThrow(ConfigError);
});
test('the password must be 1 to 20 of A-Za-z0-9, and the error names the variable only', () => {
  expect(loadConfig({ ...base, RS_PASSWORD: 'Ab9'.repeat(6) }).account.password).toBe('Ab9'.repeat(6));
  for (const bad of ['pass word', 'pass-word', 'pässword', 'a"b']) {
    let err: unknown;
    try { loadConfig({ ...base, RS_PASSWORD: bad }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain('RS_PASSWORD');
    expect(String(err)).not.toContain(bad);
  }
  expect(loadConfig({ ...base, RS_PASSWORD: '' }, { requirePassword: false }).account.password).toBe('');
});

test('DEMO_HOST and env-parser primitives enforce bounds and formats', () => {
  expect(DEMO_HOST).toBe('rs-sdk.maxbittker.com');
  expect(absPath('P', '/var/run/x.sock')).toBe('/var/run/x.sock');
  expect(() => absPath('P', 'relative/path')).toThrow(ConfigError);

  expect(parseBoolFlag({}, 'F', true)).toBe(true);
  expect(parseBoolFlag({ F: '' }, 'F', undefined)).toBeUndefined();
  expect(parseBoolFlag({ F: '1' }, 'F', false)).toBe(true);
  expect(parseBoolFlag({ F: '0' }, 'F', true)).toBe(false);
  expect(() => parseBoolFlag({ F: 'yes' }, 'F', true)).toThrow(ConfigError);

  expect(parseBoxUser(undefined)).toBeNull();
  expect(parseBoxUser('rs_box-1')).toBe('rs_box-1');
  expect(() => parseBoxUser('RootUser')).toThrow(ConfigError);

  expect(parseOptionalSnowflake(undefined, 'ROLE')).toBeNull();
  expect(parseOptionalSnowflake('123456789012345678', 'ROLE')).toBe('123456789012345678');
  expect(() => parseOptionalSnowflake('bad', 'ROLE')).toThrow(ConfigError);

  expect(num({}, 'N', 1.5, 0, 10)).toBe(1.5);
  expect(num({ N: '2.5' }, 'N', 1, 0, 10)).toBe(2.5);
  expect(() => num({ N: '11' }, 'N', 1, 0, 10)).toThrow(ConfigError);
  expect(() => int({ N: '2.5' }, 'N', 1, 0, 10)).toThrow(ConfigError);

  expect(access('ROLE', null, true)).toBeNull();
  expect(access('ROLE', '123456789012345678', false)).toBe('123456789012345678');
  expect(() => access('ROLE', null, false)).toThrow(ConfigError);

  const demoGame = loadConfig(base);
  expect(() => checkDemo(demoGame, {})).toThrow(/RS_ALLOW_DEMO/);
  expect(() => checkDemo(demoGame, { RS_ALLOW_DEMO: '1' })).not.toThrow();

  expect(readGuildsFile({ GUILDS_FILE: 'guilds.json' }, '/root', p => `read:${p}`)).toBe(`read:${resolve('/root', 'guilds.json')}`);
  expect(() => readGuildsFile({ GUILDS_FILE: 'missing.json' }, '/root', () => { throw new Error('ENOENT'); })).toThrow(ConfigError);

  expect(DEFAULT_MAX_JOB_MIN).toBe(15);
  expect(MAX_JOB_MIN).toBe(60);
});

test('D-300: the game URLs must be plain scheme://host text, and the error names the variable only', () => {
  const base = { RS_ACCOUNT: 'abc123', RS_PASSWORD: 'pw', RS_SERVER_HOST: 'game.example.org' };
  // Plain URLs still pass, with a port, a path or a query (a fragment is refused, D-317 below).
  for (const page of ['https://game.example.org/bot', 'https://game.example.org:8443/bot?x=1']) {
    expect(loadConfig({ ...base, RS_BOT_PAGE_URL: page }).botPageUrl).toBe(page);
  }
  expect(loadConfig({ ...base, RS_GATEWAY_URL: 'wss://game.example.org:7443/gateway' }).gatewayUrl).toBe('wss://game.example.org:7443/gateway');
  // Text that the URL parser bends (a backslash, extra or missing slashes, white space, a control character).
  const bent = [
    'wss://game.example.org\\gateway', 'wss:\\\\game.example.org/gateway', 'wss:///game.example.org/gateway',
    'wss:/game.example.org/gateway', 'wss://game.example.org/gate way', ' wss://game.example.org/gateway',
    'wss://game.example.org/gateway\t', 'wss://game.example.org/gate\u0001way', 'wss://game.example.org/gate\u007fway',
    // D-309: an upper-case scheme (the revision check reads only https:// and http://), and Unicode white space
    // and controls (a no-break space, NEL, an ideographic space, a line separator).
    'WSS://game.example.org/gateway', 'Wss://game.example.org/gateway', 'wss://game.example.org/gate\u00a0way',
    'wss://game.example.org/gate\u0085way', 'wss://game.example.org/gate\u3000way', 'wss://game.example.org/gate\u2028way',
    // D-312: any character outside printable ASCII, also in the host where the parser would map it away
    // (a fullwidth letter, a soft hyphen, a zero-width space, a word joiner).
    'wss://\uff47ame.example.org/gateway', 'wss://game.exa\u00admple.org/gateway', 'wss://game.exa\u200bmple.org/gateway',
    'wss://game.example.org\u2060/gateway', 'wss://game.example.org/gat\u00e9way',
  ];
  const plain = 'RS_GATEWAY_URL must be a plain URL: a lower-case scheme://host in printable ASCII, with no backslash or space';
  for (const gw of bent) {
    let err: unknown;
    try { loadConfig({ ...base, RS_GATEWAY_URL: gw }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConfigError);
    expect({ gw, message: (err as Error).message }).toEqual({ gw, message: plain });
  }
  // D-312: the host as written must be the host the parser reads, with one @ at most before it, so the shell
  // scripts (and curl) reach the same host: no percent escape, no second @, no IPv4 shorthand.
  const asRead = 'RS_GATEWAY_URL must write its host as the URL parser reads it: one @ at most before it, and no percent escape';
  for (const gw of ['wss://game.example%2Eorg/gateway', 'wss://game%2eexample.org/gateway', 'wss://u:p@ss@game.example.org/gateway', 'wss://a@b@game.example.org/gateway']) {
    let err: unknown;
    try { loadConfig({ ...base, RS_GATEWAY_URL: gw }); } catch (e) { err = e; }
    expect({ gw, message: (err as Error | undefined)?.message }).toEqual({ gw, message: asRead });
  }
  // D-317: no # fragment: the game tab adds its query after the page URL, and a WebSocket URL takes none.
  for (const [name, url] of [['RS_BOT_PAGE_URL', 'https://game.example.org/bot#x'], ['RS_GATEWAY_URL', 'wss://game.example.org/gateway#'], ['RS_BOT_PAGE_URL', 'https://game.example.org#x']] as const) {
    let err: unknown;
    try { loadConfig({ ...base, [name]: url }); } catch (e) { err = e; }
    expect({ url, message: (err as Error | undefined)?.message }).toEqual({ url, message: `${name} must have no # fragment` });
  }
  // A host in upper case, with userinfo or with a port is still the host the parser reads.
  for (const gw of ['wss://GAME.example.org/gateway', 'wss://u:p@game.example.org:7443/gateway']) {
    expect(loadConfig({ ...base, RS_GATEWAY_URL: gw }).gatewayUrl).toBe(gw);
  }
});
