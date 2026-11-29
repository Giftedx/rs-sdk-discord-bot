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
    const guildsJson = JSON.stringify([
      validEntry(),
      validEntry({ name: 'beta', channelId: '999999999999999999', account: 'acct2', passwordEnv: 'PW_MISSING' }),
    ]);
    const cfg = loadGameConfig(
      { ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json' },
      '/root',
      () => guildsJson,
      'alpha',
    );
    expect(cfg.guilds).toHaveLength(1);
    expect(cfg.guilds[0]!.name).toBe('alpha');

    expect(() => loadGameConfig(
      { ...baseEnv, GAMELINK_TOKEN_FILE: '/etc/gl/token', GUILDS_FILE: 'guilds.json' },
      '/root',
      () => guildsJson,
      'unknown',
    )).toThrow(/unknown GAMELINK_GUILD/);
  });
});
