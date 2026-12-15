import { describe, expect, test } from 'bun:test';
import { boxdLimitsFromEnv } from '../box/boxd';
import { JOB_LIMIT_RANGES } from '../shared/job-limits';
import { loadBotConfig } from './config';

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
