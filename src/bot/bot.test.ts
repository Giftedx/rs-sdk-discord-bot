import { describe, expect, test } from 'bun:test';
import { loadBotConfig, parseLevels } from './config';

const base = {
  RS_ACCOUNT: 'abc', RS_PASSWORD: 'pw', RS_SERVER_HOST: 'game.example.org',
  DISCORD_TOKEN: 'tok', DISCORD_CHANNEL_ID: '123456789012345678', BOX_USER: 'rsbox',
  DISCORD_ALLOWED_ROLE_ID: '223456789012345678',
};

describe('loadBotConfig', () => {
  test('defaults', () => {
    const c = loadBotConfig(base, '/root');
    expect(c.model).toBe('claude-sonnet-5-5');
    expect(c.escalationModel).toBe('claude-opus-5-5');
    expect(c.smallModel).toBe('claude-haiku-5-5');
    expect(c.maxInstructionMs).toBe(120 * 60_000);
    expect(c.effort).toBe('medium');
    expect(c.idleGuard).toBe(true);
    expect(c.maxTurns).toBe(25);
  });
  test('IDLE_LOGOUT_MIN: whole minutes from 0 (off) to 1440, default 30', () => {
    expect(loadBotConfig(base, '/r').idleLogoutMs).toBe(30 * 60_000);
    expect(loadBotConfig({ ...base, IDLE_LOGOUT_MIN: '0' }, '/r').idleLogoutMs).toBe(0);
    expect(loadBotConfig({ ...base, IDLE_LOGOUT_MIN: '15' }, '/r').idleLogoutMs).toBe(15 * 60_000);
    expect(loadBotConfig({ ...base, IDLE_LOGOUT_MIN: '1440' }, '/r').idleLogoutMs).toBe(1_440 * 60_000);
    for (const bad of ['-1', '1441', '2.5', 'soon']) {
      expect(() => loadBotConfig({ ...base, IDLE_LOGOUT_MIN: bad }, '/r')).toThrow(/IDLE_LOGOUT_MIN/);
    }
  });
  test('job limit, notes review, gallery thread and silent posts', () => {
    const c = loadBotConfig(base, '/root');
    expect(c.maxJobMin).toBe(15);
    expect(c.notesReviewHourUtc).toBeNull();
    expect(c.galleryThreadName).toBe('gallery');
    expect(c.suppressNotifications).toBeUndefined();
    const d = loadBotConfig({ ...base, AI_MAX_JOB_MIN: '40', NOTES_REVIEW_HOUR_UTC: '0', DISCORD_GALLERY_THREAD: 'pics', DISCORD_SILENT: '1' }, '/r');
    expect([d.maxJobMin, d.notesReviewHourUtc, d.galleryThreadName, d.suppressNotifications]).toEqual([40, 0, 'pics', true]);
    expect(loadBotConfig({ ...base, DISCORD_SILENT: '0' }, '/r').suppressNotifications).toBe(false);
    expect(loadBotConfig({ ...base, AI_MAX_JOB_MIN: '60' }, '/r').maxJobMin).toBe(60);
    expect(() => loadBotConfig({ ...base, AI_MAX_JOB_MIN: '61' }, '/r')).toThrow(/AI_MAX_JOB_MIN/);
    expect(() => loadBotConfig({ ...base, AI_MAX_JOB_MIN: '0' }, '/r')).toThrow(/AI_MAX_JOB_MIN/);
    expect(() => loadBotConfig({ ...base, NOTES_REVIEW_HOUR_UTC: '24' }, '/r')).toThrow(/NOTES_REVIEW_HOUR_UTC/);
    expect(() => loadBotConfig({ ...base, DISCORD_SILENT: 'yes' }, '/r')).toThrow(/DISCORD_SILENT/);
    expect(() => loadBotConfig({ ...base, DISCORD_READ_ALL: 'true' }, '/r')).toThrow(/DISCORD_READ_ALL/);
    expect(() => loadBotConfig({ ...base, GAMELINK_IDLE_GUARD: 'no' }, '/r')).toThrow(/GAMELINK_IDLE_GUARD/);
    expect(() => loadBotConfig({ ...base, DISCORD_CARDS: '2' }, '/r')).toThrow(/DISCORD_CARDS/);
    expect(() => loadBotConfig({ ...base, GAMELINK_TOKEN_FILE: '/etc/gl/token' }, '/r')).toThrow(/GAMELINK_SOCKET/);
    expect(() => loadBotConfig({ ...base, DISCORD_GALLERY_THREAD: 'adventure-log' }, '/r')).toThrow(/must differ/);
  });
  test('one line names every setting that is missing', () => {
    const missing = (env: Record<string, string>) => { try { loadBotConfig(env, '/r'); return ''; } catch (err) { return (err as Error).message; } };
    expect(missing({})).toBe('missing settings: DISCORD_TOKEN, DISCORD_CHANNEL_ID, RS_ACCOUNT, RS_PASSWORD (docs/running-the-bot.md#settings-reference)');
    // Gamelink holds the password in split mode, and the entries of GUILDS_FILE name their own channel, account and password.
    expect(missing({ GAMELINK_SOCKET: '/run/gl.sock' })).toStartWith('missing settings: DISCORD_TOKEN, DISCORD_CHANNEL_ID, RS_ACCOUNT (');
    expect(missing({ GUILDS_FILE: 'guilds.json' })).toStartWith('missing settings: DISCORD_TOKEN (');
  });
  test('the demo world needs RS_ALLOW_DEMO=1', () => {
    expect(() => loadBotConfig({ ...base, RS_SERVER_HOST: '' }, '/r')).toThrow(/RS_ALLOW_DEMO/);
    expect(loadBotConfig({ ...base, RS_SERVER_HOST: '', RS_ALLOW_DEMO: '1' }, '/r').game.serverHost).toBe('rs-sdk.maxbittker.com');
  });
  test('fails closed without a box user', () => {
    const { BOX_USER: _, ...noBox } = base;
    expect(() => loadBotConfig(noBox, '/r')).toThrow(/BOX_USER must be set/);
    expect(() => loadBotConfig(noBox, '/r')).toThrow(/docs\/deploy-server\.md#the-box-user/);
    expect(loadBotConfig({ ...noBox, BOT_ALLOW_UNSANDBOXED: '1' }, '/r').boxUser).toBeNull();
    expect(() => loadBotConfig({ ...base, BOX_USER: 'Bad User' }, '/r')).toThrow(/BOX_USER must be a Unix user name/);
  });
  test('needs a role or an explicit allow-everyone', () => {
    const { DISCORD_ALLOWED_ROLE_ID: _, ...noRole } = base;
    expect(() => loadBotConfig(noRole, '/r')).toThrow(/DISCORD_ALLOW_EVERYONE/);
    expect(loadBotConfig({ ...noRole, DISCORD_ALLOW_EVERYONE: '1' }, '/r').guilds[0]!.allowedRoleId).toBeNull();
  });
  test('model settings and the instruction time limit', () => {
    const c = loadBotConfig({ ...base, AI_MODEL: 'claude-opus-5-5', ESCALATION_MODEL: 'none', AI_MAX_INSTRUCTION_MIN: '30' }, '/r');
    expect(c.model).toBe('claude-opus-5-5');
    expect(c.escalationModel).toBeNull();
    expect(c.maxInstructionMs).toBe(30 * 60_000);
    expect(() => loadBotConfig({ ...base, ESCALATION_MODEL: 'Bad Model' }, '/r')).toThrow(/ESCALATION_MODEL/);
    expect(() => loadBotConfig({ ...base, AI_MAX_INSTRUCTION_MIN: '0' }, '/r')).toThrow(/AI_MAX_INSTRUCTION_MIN/);
  });
  test('continue mode limits: defaults, 0 turns it off, bad values are refused', () => {
    const d = loadBotConfig(base, '/r');
    expect(d.continueMaxSteps).toBe(6);
    expect(d.continueMaxUsd).toBe(1.5);
    const c = loadBotConfig({ ...base, AI_CONTINUE_MAX_STEPS: '0', AI_CONTINUE_MAX_USD: '0.75' }, '/r');
    expect(c.continueMaxSteps).toBe(0);
    expect(c.continueMaxUsd).toBe(0.75);
    expect(() => loadBotConfig({ ...base, AI_CONTINUE_MAX_STEPS: '-1' }, '/r')).toThrow(/AI_CONTINUE_MAX_STEPS/);
    expect(() => loadBotConfig({ ...base, AI_CONTINUE_MAX_STEPS: '2.5' }, '/r')).toThrow(/AI_CONTINUE_MAX_STEPS/);
    expect(() => loadBotConfig({ ...base, AI_CONTINUE_MAX_USD: 'lots' }, '/r')).toThrow(/AI_CONTINUE_MAX_USD/);
  });
  test('refuses bad values and never prints them', () => {
    expect(() => loadBotConfig({ ...base, DISCORD_TOKEN: '' }, '/r')).toThrow(/DISCORD_TOKEN/);
    expect(() => loadBotConfig({ ...base, DISCORD_CHANNEL_ID: 'general' }, '/r')).toThrow(/DISCORD_CHANNEL_ID/);
    expect(() => loadBotConfig({ ...base, AI_EFFORT: 'huge' }, '/r')).toThrow(/AI_EFFORT/);
    expect(() => loadBotConfig({ ...base, AI_MAX_TURNS: '0' }, '/r')).toThrow(/AI_MAX_TURNS/);
    expect(() => loadBotConfig({ ...base, AI_MAX_TURNS: '2.5' }, '/r')).toThrow(/AI_MAX_TURNS/);
    expect(() => loadBotConfig({ ...base, QUEUE_MAX: '3.5' }, '/r')).toThrow(/QUEUE_MAX/);
    expect(() => loadBotConfig({ ...base, SPEND_RESET_DAY: '29' }, '/r')).toThrow(/SPEND_RESET_DAY/);
    expect(() => loadBotConfig({ ...base, DISCORD_RECAP_HOUR_UTC: '24' }, '/r')).toThrow(/DISCORD_RECAP_HOUR_UTC/);
    expect(() => loadBotConfig({ ...base, ESCALATION_MODEL: 'Bad Model' }, '/r')).toThrow(/ESCALATION_MODEL/);
    expect(() => loadBotConfig({ ...base, BOX_BUN_PATH: 'bun' }, '/r')).toThrow(/BOX_BUN_PATH/);
    const ws = loadBotConfig({ ...base, DISCORD_RECAP_HOUR_UTC: ' ', QUEUE_MAX: ' ' }, '/r');
    expect(ws.recapHourUtc).toBe(18);
    expect(ws.queueMax).toBe(5);
    expect(() => loadBotConfig({ ...base, DISCORD_RECAP_HOUR_UTC: 'never' }, '/r')).toThrow(/DISCORD_RECAP_HOUR_UTC/);
    expect(() => loadBotConfig({ ...base, DISCORD_SHOW_SPEND: 'maybe' }, '/r')).toThrow(/DISCORD_SHOW_SPEND/);
    expect(() => loadBotConfig({ ...base, DISCORD_WELCOME: 'maybe' }, '/r')).toThrow(/DISCORD_WELCOME/);
  });
  test('the daily recap is on at 18 UTC by default, takes an hour, and "off" turns it off', () => {
    expect(loadBotConfig({ ...base, DISCORD_RECAP_HOUR_UTC: '7' }, '/r').recapHourUtc).toBe(7);
    expect(loadBotConfig({ ...base, DISCORD_RECAP_HOUR_UTC: 'off' }, '/r').recapHourUtc).toBeUndefined();
    expect(loadBotConfig({ ...base, DISCORD_RECAP_HOUR_UTC: ' OFF ' }, '/r').recapHourUtc).toBeUndefined();
    const flags = loadBotConfig({ ...base, DISCORD_SHOW_SPEND: '1', DISCORD_WELCOME: '0' }, '/r');
    expect(flags.showSpend).toBe(true);
    expect(flags.welcome).toBe(false);
  });
  test('the single-guild form gives one guild in DATA_DIR', () => {
    const c = loadBotConfig({ ...base, DATA_DIR: '/d' }, '/r');
    expect(c.guilds).toHaveLength(1);
    expect(c.guilds[0]).toMatchObject({ name: 'main', channelId: base.DISCORD_CHANNEL_ID, dataDir: '/d', boxUser: 'rsbox' });
    expect(c.spendResetDay).toBe(1);
    expect(c.watchdogMs).toBe(300_000);
    expect(c.recapHourUtc).toBe(18);
    expect(c.showSpend).toBe(false);
    expect(c.welcome).toBe(true);
    expect(c.postsPerHour).toBe(4);
    expect(c.jobLimits).toEqual({ memoryBytes: 1024 * 1_048_576, pids: 256, cpuPercent: 100 });
  });
});

describe('GUILDS_FILE', () => {
  const { RS_ACCOUNT: _a, RS_PASSWORD: _p, DISCORD_CHANNEL_ID: _c, DISCORD_ALLOWED_ROLE_ID: _r, ...common } = base;
  const entries = [
    { name: 'alpha', channelId: '323456789012345678', allowedRoleId: '423456789012345678', account: 'acca', passwordEnv: 'PW_ALPHA' },
    { name: 'beta', channelId: '523456789012345678', allowEveryone: true, account: 'accb', passwordEnv: 'PW_BETA', dataSubdir: 'b', boxUser: 'rsbox2' },
  ];
  const env = { ...common, GUILDS_FILE: 'guilds.json', PW_ALPHA: 'secretA', PW_BETA: 'secretB', DATA_DIR: '/d', PROXY_PORT: '7800' };
  const load = (list: unknown, e: Record<string, string | undefined> = env) => loadBotConfig(e, '/r', () => JSON.stringify(list));

  test('one guild per entry, with its own port, data dir, account and password', () => {
    const c = load(entries);
    expect(c.guilds.map(g => [g.name, g.game.proxyPort, g.game.account.name, g.game.account.password, g.boxUser, g.allowedRoleId]))
      .toEqual([['alpha', 7800, 'acca', 'secretA', 'rsbox', '423456789012345678'], ['beta', 7801, 'accb', 'secretB', 'rsbox2', null]]);
    expect(c.guilds[0]!.dataDir.replace(/\\/g, '/')).toMatch(/\/d\/alpha$/);
    expect(c.guilds[1]!.dataDir.replace(/\\/g, '/')).toMatch(/\/d\/b$/);
    expect(c.guilds[0]!.channelId).toBe('323456789012345678');
  });
  test('the password comes only from the named variable, and errors never print it', () => {
    const { PW_BETA: _, ...noPw } = env;
    let msg = '';
    try { load(entries, noPw); } catch (err) { msg = (err as Error).message; }
    expect(msg).toMatch(/entry 2: .*passwordEnv/);
    expect(msg).not.toContain('secretA');
    expect(() => load([{ ...entries[0], password: 'x', passwordEnv: 'bad name' }])).toThrow(/passwordEnv/);
  });
  test('refuses duplicates, bad entries and a missing file', () => {
    expect(() => load([entries[0], { ...entries[1], account: 'acca' }])).toThrow(/same account/);
    expect(() => load([entries[0], { ...entries[1], channelId: entries[0]!.channelId }])).toThrow(/same channelId/);
    expect(() => load([{ ...entries[0], allowedRoleId: undefined }])).toThrow(/allowEveryone/);
    expect(() => load([{ ...entries[0], name: 'Bad Name' }])).toThrow(/name must match/);
    expect(() => load([{ ...entries[0], dataSubdir: '../x' }])).toThrow(/dataSubdir/);
    expect(() => load([{ ...entries[0], dataSubdir: 'revision-changed' }])).toThrow(/revision-changed/);
    expect(() => load([{ ...entries[0], monthlyCapUsd: -1 }])).toThrow(/monthlyCapUsd/);
    expect(load([{ ...entries[0], monthlyCapUsd: 12.5 }]).guilds[0]!.monthlyCapUsd).toBe(12.5);
    expect(() => load([])).toThrow(/at least one/);
    expect(() => loadBotConfig(env, '/r', () => '{not json')).toThrow(/JSON list/);
    expect(() => loadBotConfig(env, '/r', () => { throw new Error('ENOENT'); })).toThrow(/cannot be read/);
  });
  test('accepts per-guild boxUser without global BOX_USER when every guild has one', () => {
    const { BOX_USER: _, ...noGlobalBox } = env;
    const perGuild = [
      { ...entries[0], boxUser: 'rsbox1' },
      { ...entries[1], boxUser: 'rsbox2' },
    ];
    const c = load(perGuild, noGlobalBox);
    expect(c.boxUser).toBeNull();
    expect(c.guilds.map(g => g.boxUser)).toEqual(['rsbox1', 'rsbox2']);
    expect(() => load(entries, noGlobalBox)).toThrow(/BOX_USER must be set/);
  });
  test('D-02 + D-09: parses operatorRoleId, slash command flag, BOXD_SOCKET, ALERT_CHANNEL_ID, confirmDestructive, and per-guild gamelinkSocket', () => {
    const c = loadBotConfig({
      ...base,
      DISCORD_OPERATOR_ROLE_ID: '323456789012345678',
      DISCORD_REGISTER_SLASH_COMMANDS: '0',
      BOXD_SOCKET: '/run/rs-boxd/boxd.sock',
      ALERT_CHANNEL_ID: '423456789012345678',
      DISCORD_CONFIRM_DESTRUCTIVE: '1',
    }, '/r');
    expect(c.operatorRoleId).toBe('323456789012345678');
    expect(c.guilds[0]!.operatorRoleId).toBe('323456789012345678');
    expect(c.registerSlashCommands).toBe(false);
    expect(c.boxdSocket).toBe('/run/rs-boxd/boxd.sock');
    expect(c.alertChannelId).toBe('423456789012345678');
    expect(c.confirmDestructive).toBe(true);

    const perSocket = [
      { ...entries[0], gamelinkSocket: '/run/rs-gamelink/alpha.sock', operatorRoleId: '523456789012345678' },
      { ...entries[1], gamelinkSocket: '/run/rs-gamelink/beta.sock' },
    ];
    const split = loadBotConfig({
      ...env,
      GAMELINK_TOKEN_FILE: '/etc/gl/token',
      DISCORD_OPERATOR_ROLE_ID: '323456789012345678',
    }, '/r', () => JSON.stringify(perSocket));
    expect(split.guilds[0]!.gamelinkSocket).toBe('/run/rs-gamelink/alpha.sock');
    expect(split.guilds[0]!.operatorRoleId).toBe('523456789012345678');
    expect(split.guilds[1]!.operatorRoleId).toBe('323456789012345678');
    expect(split.guilds[0]!.game.account.password).toBe('');
    expect(() => loadBotConfig({ ...base, DISCORD_OPERATOR_ROLE_ID: 'bad' }, '/r')).toThrow(/DISCORD_OPERATOR_ROLE_ID/);
    expect(() => loadBotConfig({ ...base, BOXD_SOCKET: 'relative.sock' }, '/r')).toThrow(/BOXD_SOCKET/);
    expect(() => loadBotConfig(env, '/r', () => JSON.stringify(perSocket))).toThrow(
      /GAMELINK_TOKEN_FILE must be set when gamelinkSocket is used in GUILDS_FILE/,
    );
    expect(() => loadBotConfig(env, '/r', () => JSON.stringify([entries[0], perSocket[1]]))).toThrow(
      /GAMELINK_TOKEN_FILE must be set when gamelinkSocket is used in GUILDS_FILE/,
    );
  });
  test('F-013: BOXD_SOCKET fails closed when GUILDS_FILE configures distinct boxUser values', () => {
    const withBoxd = { ...env, BOXD_SOCKET: '/run/rs-boxd/boxd.sock' };
    // entries[0] inherits BOX_USER ('rsbox'), entries[1] overrides boxUser ('rsbox2') -> fail closed.
    expect(() => load(entries, withBoxd)).toThrow(/BOXD_SOCKET/);

    // Global BOX_USER ('rsbox') differs from uniform GUILDS_FILE boxUser ('rsbox2') -> fail closed.
    const uniformOverride = [
      { ...entries[0], boxUser: 'rsbox2' },
      { ...entries[1], boxUser: 'rsbox2' },
    ];
    expect(() => load(uniformOverride, withBoxd)).toThrow(/BOXD_SOCKET/);

    // The same boxUser across all guilds, inherited from BOX_USER, succeeds.
    const sameInherited = [entries[0], { ...entries[1], boxUser: undefined }];
    expect(load(sameInherited, withBoxd).guilds.map(g => g.boxUser)).toEqual(['rsbox', 'rsbox']);

    // D-320: a uniform per-guild boxUser with BOX_USER unset is refused too: rs-boxd runs every job as the
    // BOX_USER of rs-boxd.service, so the per-guild value would be ignored silently (running-the-bot.md: every
    // guild's boxUser must be unset or equal to BOX_USER, or the bot refuses to start).
    const { BOX_USER: _, ...noGlobalBox } = withBoxd;
    expect(() => load(uniformOverride, noGlobalBox)).toThrow(/BOXD_SOCKET/);
    // The error says what to change, not only that the values clash.
    expect(() => load(uniformOverride, noGlobalBox)).toThrow('set BOX_USER to it and leave each guild boxUser unset or equal to it');
  });
});

describe('MILESTONE_LEVELS', () => {
  test('parses, sorts and refuses bad lists', () => {
    expect(parseLevels(undefined)).toBeNull();
    expect(parseLevels('50, 10,25,10')).toEqual([10, 25, 50]);
    expect(() => parseLevels('10,100')).toThrow(/MILESTONE_LEVELS/);
    expect(() => parseLevels('ten')).toThrow(/MILESTONE_LEVELS/);
  });
});
