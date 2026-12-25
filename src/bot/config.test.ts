import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { boxdLimitsFromEnv } from '../box/boxd';
import { JOB_LIMIT_RANGES } from '../shared/job-limits';
import { loadBotConfig, unknownSettings } from './config';

const base = {
  RS_ACCOUNT: 'abc', RS_PASSWORD: 'pw', RS_SERVER_HOST: 'game.example.org',
  DISCORD_TOKEN: 'tok', DISCORD_CHANNEL_ID: '123456789012345678', BOX_USER: 'rsbox',
  DISCORD_ALLOWED_ROLE_ID: '223456789012345678',
};

function messageOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

test('game art runs on startup with independent opt-outs', () => {
  expect(loadBotConfig(base, '/r')).toMatchObject({ gameAvatar: true, gameBanner: true, gameEmojis: true });
  expect(loadBotConfig({ ...base, DISCORD_GAME_BANNER: '0' }, '/r')).toMatchObject({ gameAvatar: true, gameBanner: false, gameEmojis: true });
  expect(loadBotConfig({ ...base, DISCORD_GAME_AVATAR: '0' }, '/r')).toMatchObject({ gameAvatar: false, gameEmojis: true });
  expect(loadBotConfig({ ...base, DISCORD_GAME_EMOJIS: '0' }, '/r')).toMatchObject({ gameAvatar: true, gameEmojis: false });
});

describe('DISCORD_DEDICATED_CHANNEL', () => {
  test('is off by default, takes 0 or 1, and refuses other values by name', () => {
    expect(loadBotConfig(base, '/r').dedicatedChannel).toBe(false);
    expect(loadBotConfig({ ...base, DISCORD_DEDICATED_CHANNEL: '' }, '/r').dedicatedChannel).toBe(false);
    expect(loadBotConfig({ ...base, DISCORD_DEDICATED_CHANNEL: '0' }, '/r').dedicatedChannel).toBe(false);
    expect(loadBotConfig({ ...base, DISCORD_DEDICATED_CHANNEL: '1' }, '/r').dedicatedChannel).toBe(true);
    expect(messageOf(() => loadBotConfig({ ...base, DISCORD_DEDICATED_CHANNEL: 'yes' }, '/r'))).toBe('DISCORD_DEDICATED_CHANNEL must be 0 or 1');
  });
});

test('ESCALATION_MODEL takes off and none, like the other settings that can be off', () => {
  expect(loadBotConfig(base, '/r').escalationModel).toBe('claude-opus-5-5');
  expect(loadBotConfig({ ...base, ESCALATION_MODEL: 'claude-sonnet-5-5' }, '/r').escalationModel).toBe('claude-sonnet-5-5');
  for (const value of ['off', 'none', 'OFF']) expect(loadBotConfig({ ...base, ESCALATION_MODEL: value }, '/r').escalationModel).toBeNull();
});

describe('unknownSettings', () => {
  const example = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
  const warning = (name: string, near?: string) =>
    [`warning: the bot does not know the setting ${name}, so it has no effect.${near ? ` Did you mean ${near}?` : ''}`];

  test('names a misspelled setting, never its value, with the closest name when it is near', () => {
    expect(unknownSettings({ AI_MONTHLY_CAP: 'secret-5' }, example)).toEqual(warning('AI_MONTHLY_CAP', 'AI_MONTHLY_CAP_USD'));
    expect(unknownSettings({ AI_MODLE: 'x' }, example)).toEqual(warning('AI_MODLE', 'AI_MODEL'));
    expect(unknownSettings({ DISCORD_CHANEL_ID: 'x' }, example)).toEqual(warning('DISCORD_CHANEL_ID', 'DISCORD_CHANNEL_ID'));
    expect(unknownSettings({ DISCORD_ALERT_CHANNEL_ID: 'x' }, example)).toEqual(warning('DISCORD_ALERT_CHANNEL_ID', 'ALERT_CHANNEL_ID'));
    expect(unknownSettings({ DISCORD_ROLE_ID: 'x' }, example)).toEqual(warning('DISCORD_ROLE_ID'));
  });

  test('says nothing about the settings that .env.example lists, or about names with other prefixes', () => {
    const known = Object.fromEntries([...example.matchAll(/^#?([A-Z][A-Z0-9_]+)=/gm)].map(m => [m[1]!, 'x']));
    expect(Object.keys(known)).toContain('DISCORD_WELCOME');
    expect(unknownSettings({ ...known, RS_PASSWORD_BETA: 'x', BOX_THING: 'x', PATH: 'x' }, example)).toEqual([]);
  });
});

describe('JOB_* job limits', () => {
  test('the bot and rs-boxd take the same JOB_* values and refuse the same ones with the same message', () => {
    const cases: Array<Record<string, string>> = [{}];
    for (const [name, { min, max }] of Object.entries(JOB_LIMIT_RANGES)) {
      for (const value of ['', String(min), String(max), String(min - 1), String(max + 1), `${min}.5`]) cases.push({ [name]: value });
    }
    for (const jobEnv of cases) {
      const botMessage = messageOf(() => loadBotConfig({ ...base, ...jobEnv }, '/r'));
      const boxdMessage = messageOf(() => boxdLimitsFromEnv(jobEnv, ['memory', 'pids', 'cpu']));
      expect(botMessage).toBe(boxdMessage);
      if (botMessage !== null) continue;
      const bot = loadBotConfig({ ...base, ...jobEnv }, '/r').jobLimits;
      const boxd = boxdLimitsFromEnv(jobEnv, ['memory', 'pids', 'cpu']);
      expect(boxd).toEqual({
        memoryBytes: bot.memoryBytes,
        pids: bot.pids,
        cpu: { quotaUs: bot.cpuPercent * 1_000, periodUs: 100_000 },
      });
    }
  });
});
