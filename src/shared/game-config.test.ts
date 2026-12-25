import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { ConfigError } from './config';
import { loadGameConfig, parseGuildsFile } from './game-config';

const baseEnv = {
  RS_SERVER_HOST: 'game.example.org',
  PW_ALPHA: 'pw1',
  PW_BETA: 'pw2',
};

const validEntry = (overrides: Record<string, unknown> = {}) => ({
  name: 'alpha',
  channelId: '123456789012345678',
  allowedRoleId: '234567890123456789',
  account: 'acct1',
  passwordEnv: 'PW_ALPHA',
  ...overrides,
});

describe('parseGuildsFile', () => {
  test('parses valid guilds, defaults dataSubdir to name, and assigns sequential proxy ports', () => {
    const guilds = parseGuildsFile(
      JSON.stringify([
        validEntry(),
        validEntry({
          name: 'beta',
          channelId: '345678901234567890',
          allowEveryone: true,
          allowedRoleId: undefined,
          operatorRoleId: '456789012345678901',
          account: 'acct2',
          passwordEnv: 'PW_BETA',
          dataSubdir: 'beta-dir',
          boxUser: 'rs-box',
          monthlyCapUsd: 25.5,
          gamelinkSocket: '/run/rs-gamelink/beta.sock',
        }),
      ]),
      baseEnv,
      '/var/lib/bot',
      'default-box',
    );
    expect(guilds).toHaveLength(2);
    expect(guilds[0]).toMatchObject({
      name: 'alpha',
      dataDir: resolve('/var/lib/bot', 'alpha'),
      boxUser: 'default-box',
    });
    expect(guilds[0]!.game.proxyPort).toBe(7790);
    expect(guilds[1]).toMatchObject({
      name: 'beta',
      allowedRoleId: null,
      operatorRoleId: '456789012345678901',
      dataDir: resolve('/var/lib/bot', 'beta-dir'),
      boxUser: 'rs-box',
      monthlyCapUsd: 25.5,
      gamelinkSocket: '/run/rs-gamelink/beta.sock',
    });
    expect(guilds[1]!.game.proxyPort).toBe(7791);
  });

  test('rejects reserved dataSubdir "revision-changed" and invalid dataSubdir patterns', () => {
    expect(() => parseGuildsFile(
      JSON.stringify([validEntry({ dataSubdir: 'revision-changed' })]),
      baseEnv,
      '/data',
      null,
    )).toThrow(/revision-changed/);

    expect(() => parseGuildsFile(
      JSON.stringify([validEntry({ dataSubdir: '../escape' })]),
      baseEnv,
      '/data',
      null,
    )).toThrow(ConfigError);
  });

  test('refuses the data directory "jobs", which every backup leaves out, for a dataSubdir and for a plain name', () => {
    const parse = (entry: Record<string, unknown>) => parseGuildsFile(JSON.stringify([entry]), baseEnv, '/data', null);
    expect(() => parse(validEntry({ dataSubdir: 'jobs' }))).toThrow('GUILDS_FILE entry 1: dataSubdir (by default the name) cannot be "jobs"');
    expect(() => parse(validEntry({ name: 'jobs' }))).toThrow(ConfigError);
    // The name alone is fine: only the directory is dropped.
    expect(parse(validEntry({ name: 'jobs', dataSubdir: 'work' }))[0]).toMatchObject({ name: 'jobs', dataDir: resolve('/data', 'work') });
  });

  test('takes an optional boolean dedicatedChannel per guild and refuses other values', () => {
    const [unset, on, off] = parseGuildsFile(JSON.stringify([
      validEntry(),
      validEntry({ name: 'beta', channelId: '345678901234567890', account: 'acct2', passwordEnv: 'PW_BETA', dedicatedChannel: true }),
      validEntry({ name: 'gamma', channelId: '456789012345678901', account: 'acct3', passwordEnv: 'PW_ALPHA', dedicatedChannel: false }),
    ]), baseEnv, '/data', null);
    expect('dedicatedChannel' in unset!).toBe(false);
    expect(on!.dedicatedChannel).toBe(true);
    expect(off!.dedicatedChannel).toBe(false);
    for (const bad of ['1', 1, null]) {
      expect(() => parseGuildsFile(JSON.stringify([validEntry({ dedicatedChannel: bad })]), baseEnv, '/data', null))
        .toThrow('GUILDS_FILE entry 1: dedicatedChannel must be true or false');
    }
  });

  test('enforces the 20-guild cap (allows 20, rejects 21)', () => {
    const env: Record<string, string | undefined> = { RS_SERVER_HOST: 'game.example.org' };
    const makeList = (count: number) =>
      Array.from({ length: count }, (_, i) => {
        const pwVar = `PW_${i}`;
        env[pwVar] = `pw${i}`;
        return validEntry({
          name: `g${i}`,
          channelId: String(100000000000000000n + BigInt(i)),
          account: `acct${i}`,
          passwordEnv: pwVar,
        });
      });

    const twenty = parseGuildsFile(JSON.stringify(makeList(20)), env, '/data', null);
    expect(twenty).toHaveLength(20);
    expect(twenty[19]!.game.proxyPort).toBe(7790 + 19);

    expect(() => parseGuildsFile(JSON.stringify(makeList(21)), env, '/data', null)).toThrow(/at most 20 guilds/);
  });

  test('validates monthlyCapUsd bounds (0..10000 finite numbers only)', () => {
    for (const ok of [0, 0.5, 10_000]) {
      const res = parseGuildsFile(JSON.stringify([validEntry({ monthlyCapUsd: ok })]), baseEnv, '/data', null);
      expect(res[0]!.monthlyCapUsd).toBe(ok);
    }
    for (const bad of [-0.01, -1, 10_000.01, '100', null, Number.NaN, Infinity]) {
      expect(() => parseGuildsFile(
        JSON.stringify([validEntry({ monthlyCapUsd: bad })]),
        baseEnv,
        '/data',
        null,
      )).toThrow(/monthlyCapUsd/);
    }
  });

  test('rejects invalid JSON, empty/non-array lists, malformed entries, duplicates, and missing passwords without leaking secrets', () => {
    for (const badFile of ['{not json', '{}', '[]', 'null']) {
      expect(() => parseGuildsFile(badFile, baseEnv, '/data', null)).toThrow(ConfigError);
    }
    for (const badEntry of [
      null,
      123,
      validEntry({ name: 'BadName!' }),
      validEntry({ channelId: 'not-a-snowflake' }),
      validEntry({ allowedRoleId: undefined }),
      validEntry({ operatorRoleId: 'bad' }),
      validEntry({ passwordEnv: 'bad_lower' }),
      validEntry({ boxUser: 42 }),
      validEntry({ boxUser: 'Bad User' }),
      validEntry({ gamelinkSocket: 'relative/path.sock' }),
      validEntry({ gamelinkSocket: 123 }),
      validEntry({ dataSubdir: 123 }),
      validEntry({ dataSubdir: null }),
      validEntry({ allowedRoleId: 123 }),
      validEntry({ allowedRoleId: true }),
      validEntry({ allowEveryone: 'true' }),
      validEntry({ allowEveryone: 1 }),
      validEntry({ allowEveryone: null }),
    ]) {
      expect(() => parseGuildsFile(JSON.stringify([badEntry]), baseEnv, '/data', null)).toThrow(ConfigError);
    }

    // Duplicate name, channelId, account, or dataSubdir
    expect(() => parseGuildsFile(JSON.stringify([validEntry(), validEntry()]), baseEnv, '/data', null)).toThrow(/same name/);
    expect(() => parseGuildsFile(
      JSON.stringify([validEntry(), validEntry({ name: 'beta', passwordEnv: 'PW_BETA' })]),
      baseEnv,
      '/data',
      null,
    )).toThrow(/same channelId/);
    expect(() => parseGuildsFile(
      JSON.stringify([validEntry(), validEntry({ name: 'beta', channelId: '999999999999999999', passwordEnv: 'PW_BETA' })]),
      baseEnv,
      '/data',
      null,
    )).toThrow(/same account/);
    expect(() => parseGuildsFile(
      JSON.stringify([validEntry({ dataSubdir: 'shared' }), validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_BETA', dataSubdir: 'shared' })]),
      baseEnv,
      '/data',
      null,
    )).toThrow(/same dataSubdir/);

    // Missing password mentions variable role only, and requirePassword callback allows selective skip
    expect(() => parseGuildsFile(
      JSON.stringify([validEntry({ passwordEnv: 'PW_MISSING' })]),
      baseEnv,
      '/data',
      null,
    )).toThrow(/the variable named by passwordEnv/);

    const selective = parseGuildsFile(
      JSON.stringify([
        validEntry(),
        validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_MISSING' }),
      ]),
      baseEnv,
      '/data',
      null,
      name => name === 'alpha',
    );
    expect(selective.map(g => g.name)).toEqual(['alpha', 'beta']);
  });
});

describe('loadGameConfig with GUILDS_FILE', () => {
  test('filters by GAMELINK_GUILD and rejects unknown guild filter', () => {
    // A per-guild gamelink listens on its guild's gamelinkSocket (see the gamelinkSocket test below).
    const guildsJson = JSON.stringify([
      validEntry({ gamelinkSocket: '/run/rs-gamelink/alpha.sock' }),
      validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_MISSING' }),
    ]);
    const cfg = loadGameConfig(
      { ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json', GAMELINK_SOCKET: '/run/rs-gamelink/alpha.sock' },
      '/root',
      () => guildsJson,
      'alpha',
    );
    expect(cfg.guilds).toHaveLength(1);
    expect(cfg.guilds[0]!.name).toBe('alpha');

    expect(() => loadGameConfig(
      { ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json', GAMELINK_SOCKET: '/run/rs-gamelink/alpha.sock' },
      '/root',
      () => guildsJson,
      'unknown',
    )).toThrow(/unknown GAMELINK_GUILD/);
  });

  // rs-gamelink.service (no GAMELINK_GUILD) serves every guild on GAMELINK_SOCKET. A guild with its
  // own gamelinkSocket belongs to its own rs-gamelink@<guild> instance, which logs in the same
  // account on the same proxy port, so the all-guild gamelink must not serve it.
  test('the all-guild gamelink refuses guilds that have their own gamelinkSocket', () => {
    const guildsJson = JSON.stringify([
      validEntry({ gamelinkSocket: '/run/rs-gamelink/alpha.sock' }),
      validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_BETA', gamelinkSocket: '/run/rs-gamelink/beta.sock' }),
    ]);
    const env = {
      ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json',
      GAMELINK_SOCKET: '/run/rs-gamelink/gamelink.sock', PROXY_PORT: '7790', RS_ALLOW_DEMO: '1',
    };
    let err: unknown;
    try {
      loadGameConfig(env, '/root', () => guildsJson);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain('alpha, beta');
    expect(String(err)).toContain('rs-gamelink@');

    // Each per-guild instance still serves only its guild, on the proxy port of its position.
    for (const [name, port] of [['alpha', 7790], ['beta', 7791]] as const) {
      const one = loadGameConfig({ ...env, GAMELINK_SOCKET: `/run/rs-gamelink/${name}.sock` }, '/root', () => guildsJson, name);
      expect(one.guilds.map(g => [g.name, g.game.proxyPort])).toEqual([[name, port]]);
    }

    // A gamelinkSocket equal to GAMELINK_SOCKET names the all-guild gamelink itself.
    const same = JSON.stringify([
      validEntry({ gamelinkSocket: '/run/rs-gamelink/gamelink.sock' }),
      validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_BETA' }),
    ]);
    expect(loadGameConfig(env, '/root', () => same).guilds.map(g => g.name)).toEqual(['alpha', 'beta']);
  });

  // rs-gamelink@<guild> listens on GAMELINK_SOCKET=/run/rs-gamelink/<guild>.sock, and the bot dials
  // the guild's gamelinkSocket: a per-guild gamelink whose two differ would never be reached.
  test('a per-guild gamelink refuses a guild whose gamelinkSocket is missing or is not its GAMELINK_SOCKET', () => {
    const env = {
      ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json',
      GAMELINK_GUILD: 'alpha', GAMELINK_SOCKET: '/run/rs-gamelink/alpha.sock',
    };
    const file = (alpha: Record<string, unknown>) => JSON.stringify([
      validEntry(alpha),
      validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_BETA', gamelinkSocket: '/run/rs-gamelink/beta.sock' }),
    ]);
    for (const alpha of [{}, { gamelinkSocket: '/run/rs-gamelink/beta.sock' }, { gamelinkSocket: '/run/rs-gamelink/gamelink.sock' }]) {
      let err: unknown;
      try {
        loadGameConfig(env, '/root', () => file(alpha));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect(String(err)).toContain('gamelinkSocket');
      expect(String(err)).toContain('GAMELINK_SOCKET');
      expect(String(err)).not.toContain('/run/rs-gamelink');   // names the variables, not their values
    }
    // A gamelinkSocket that resolves to GAMELINK_SOCKET is the instance itself.
    for (const gamelinkSocket of ['/run/rs-gamelink/alpha.sock', '/run/rs-gamelink/../rs-gamelink/alpha.sock']) {
      expect(loadGameConfig(env, '/root', () => file({ gamelinkSocket })).guilds.map(g => g.name)).toEqual(['alpha']);
    }
    // An unknown GAMELINK_GUILD is still named as unknown.
    expect(() => loadGameConfig({ ...env, GAMELINK_GUILD: 'gamma' }, '/root', () => file({}))).toThrow(/unknown GAMELINK_GUILD/);
  });

  test('the all-guild gamelink names the gamelinkSocket problem before a missing per-guild password', () => {
    // The password of beta is only in the environment of rs-gamelink@beta (/etc/rs-gamelink/beta.env).
    const guildsJson = JSON.stringify([
      validEntry(),
      validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_ONLY_IN_BETA_ENV', gamelinkSocket: '/run/rs-gamelink/beta.sock' }),
    ]);
    expect(() => loadGameConfig(
      { ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json' },
      '/root',
      () => guildsJson,
    )).toThrow(/GUILDS_FILE gives beta its own gamelinkSocket/);
  });
});
