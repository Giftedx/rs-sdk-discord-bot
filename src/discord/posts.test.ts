import { describe, expect, test } from 'bun:test';
import { FakeTimers } from '../testing/fake-timers';
import { linkLeaks } from '../testing/link-leaks';
import { xpChartData } from '../cards/xp-chart';
import { MainPosts, isMajorTotalLevel, isMilestone, passedMilestone, mergeLevelUps, msUntilUtcHour, postText, recapCaption, recapText, xpGains } from './posts';

const T0 = Date.UTC(2026, 0, 1, 10, 0, 0);

function setup(o: { maxPerHour?: number; recapHourUtc?: number; spend?: number; mergeWindowSec?: number } = {}) {
  const timers = new FakeTimers(T0);
  const sent: string[] = [];
  const logs: string[] = [];
  const posts = new MainPosts({
    channel: { send: async (c) => void sent.push(c) },
    secrets: ['hunter22'],
    timers,
    log: (l) => logs.push(l),
    maxPerHour: o.maxPerHour,
    recapHourUtc: o.recapHourUtc,
    spendSince: o.spend === undefined ? undefined : () => o.spend!,
    mergeWindowSec: o.mergeWindowSec ?? 0,
  });
  return { timers, sent, logs, posts };
}

describe('MainPosts', () => {
  test('milestones: the levels of MILESTONE_LEVELS, death, instruction receipt', () => {
    expect(isMilestone({ kind: 'level_up', skill: 'Attack', from: 19, level: 20 })).toBe(false);
    expect(isMilestone({ kind: 'level_up', skill: 'Attack', from: 40, level: 52 })).toBe(true);
    expect(passedMilestone({ kind: 'level_up', skill: 'Attack', from: 20, level: 80 })).toBe(75);
    expect(isMilestone({ kind: 'level_up', skill: 'Attack', from: 19, level: 20 }, [20])).toBe(true);
    expect(isMilestone({ kind: 'level_up', skill: 'Attack', from: 9, level: 10 })).toBe(true);
    expect(isMilestone({ kind: 'level_up', skill: 'Attack', from: 8, level: 12 })).toBe(true);
    expect(isMilestone({ kind: 'level_up', skill: 'Attack', from: 10, level: 11 })).toBe(false);
    expect(isMilestone({ kind: 'death' })).toBe(true);
    expect(isMilestone({ kind: 'instruction_done', instruction: 'x', outcome: 'done' })).toBe(true);
    expect(isMilestone({ kind: 'item_gain', items: [{ name: 'Logs', count: 1 }] })).toBe(false);
    expect(isMilestone({ kind: 'total_level', total: 25 })).toBe(false);
    expect(isMilestone({ kind: 'total_level', total: 50 })).toBe(true);
    expect(isMilestone({ kind: 'total_level', total: 300 })).toBe(true);
    expect(isMilestone({ kind: 'total_level', total: 350 })).toBe(false);
    expect(isMilestone({ kind: 'total_level', total: 400 })).toBe(true);
    expect(isMajorTotalLevel(500)).toBe(true);
  });

  test('posts milestones with sanitized text', async () => {
    const { sent, posts } = setup();
    await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 24, level: 25 });
    await posts.onEvent({ kind: 'instruction_done', instruction: 'say hunter22', outcome: 'done' });
    expect(sent[0]).toBe('🎉 Milestone: Attack 25!');
    expect(sent[1]).toContain('Receipt:');
    expect(sent[1]).not.toContain('hunter22');
  });

  test('a finished quest is a milestone with a celebration post, and the recap counts it', async () => {
    expect(isMilestone({ kind: 'quest' })).toBe(true);
    const { sent, posts } = setup({ maxPerHour: 100 });
    expect(await posts.onEvent({ kind: 'quest' })).toBe(true);
    expect(sent[0]).toContain('Quest complete!');
    await posts.onEvent({ kind: 'quest' });
    expect(posts.recap()).toMatchObject({ quests: 2, events: 2 });
    expect(recapText({ levelUps: 0, items: 0, deaths: 0, quests: 2, spendUsd: null })).toBe('Last 24 hours: 2 quests.');
  });

  test('hard cap per hour', async () => {
    const { timers, sent, logs, posts } = setup();
    for (let i = 0; i < 6; i++) await posts.onEvent({ kind: 'death' });
    expect(sent).toHaveLength(4);
    expect(logs.some((l) => l.includes('cap'))).toBe(true);
    await timers.advance(3_600_001);
    await posts.onEvent({ kind: 'death' });
    expect(sent).toHaveLength(5);
  });

  test('a quest post goes out when the hourly cap is full', async () => {
    const { sent, posts } = setup({ maxPerHour: 1 });
    await posts.onEvent({ kind: 'death' });
    expect(await posts.onEvent({ kind: 'quest' })).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('Quest complete!');
  });

  test('a goal announcement goes out when the hourly cap is full', async () => {
    const { sent, posts } = setup({ maxPerHour: 1 });
    await posts.onEvent({ kind: 'death' });
    expect(await posts.announce('🎉 Goal reached: 500 sharks.')).toBe(true);
    expect(sent).toHaveLength(2);
  });

  test('quest posts have their own cap of 6 per hour', async () => {
    const { timers, sent, logs, posts } = setup({ maxPerHour: 1 });
    for (let i = 0; i < 8; i++) await posts.onEvent({ kind: 'quest' });
    expect(sent).toHaveLength(6);
    expect(logs).toContain('posts: quest cap of 6 per hour reached, quest post dropped');
    await timers.advance(3_600_001);
    await posts.onEvent({ kind: 'quest' });
    expect(sent).toHaveLength(7);
  });

  test('a quest post does not use a slot of the hourly cap', async () => {
    const { sent, posts } = setup({ maxPerHour: 1 });
    await posts.onEvent({ kind: 'quest' });
    await posts.onEvent({ kind: 'death' });
    expect(sent).toHaveLength(2);
  });

  test('DISCORD_POSTS_PER_HOUR=0 also stops quest posts and goal announcements', async () => {
    const { sent, posts } = setup({ maxPerHour: 0 });
    expect(await posts.onEvent({ kind: 'quest' })).toBe(false);
    expect(await posts.announce('🎉 Goal reached: 500 sharks.')).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test('a dropped post names its kind in the log', async () => {
    const { logs, posts } = setup({ maxPerHour: 1 });
    await posts.onEvent({ kind: 'death' });
    await posts.onEvent({ kind: 'instruction_done', instruction: 'x', outcome: 'done' });
    expect(logs).toContain('posts: hourly cap of 1 reached, instruction_done post dropped');
  });

  test('daily recap at the set UTC hour from the last 24 h', async () => {
    const { timers, sent, posts } = setup({ recapHourUtc: 12, spend: 0.42, maxPerHour: 100 });
    await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 1, level: 3 });
    await posts.onEvent({ kind: 'item_gain', items: [{ name: 'Logs', count: 2 }, { name: 'Coins', count: 5 }] });
    await posts.onEvent({ kind: 'death' });
    await posts.onEvent({ kind: 'instruction_done', instruction: 'x', outcome: 'done' });
    posts.start();
    await timers.advance(2 * 3_600_000 - 1);
    expect(sent.some((s) => s.startsWith('Last 24 hours'))).toBe(false);
    await timers.advance(1);
    expect(sent.at(-1)).toBe('Last 24 hours: 2 level-ups, 2 items of 1 kind, 5 coins, 1 death, $0.42 spent.');
    // The next day has no events, so no recap is posted.
    const n = sent.length;
    await timers.advance(24 * 3_600_000);
    expect(sent).toHaveLength(n);
    posts.stop();
    expect(timers.pending()).toBe(0);
  });

  test('stop() during a recap post does not arm the next recap', async () => {
    const timers = new FakeTimers(T0);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const posts = new MainPosts({
      channel: { send: () => gate }, secrets: [], timers, log: () => {}, recapHourUtc: 12, maxPerHour: 100,
    });
    posts.record({ kind: 'death' });
    posts.start();
    await timers.advance(2 * 3_600_000);
    posts.stop();
    release();
    await timers.advance(0);
    expect(timers.pending()).toBe(0);
    posts.start();
    expect(timers.pending()).toBe(0);
  });

  test('msUntilUtcHour and recap hour validation', () => {
    expect(msUntilUtcHour(T0, 12)).toBe(2 * 3_600_000);
    expect(msUntilUtcHour(T0, 10)).toBe(24 * 3_600_000);
    expect(msUntilUtcHour(T0, 9)).toBe(23 * 3_600_000);
    expect(() => setup({ recapHourUtc: 24 })).toThrow();
  });
  test('a drawn card goes with the post; a failed draw sends the text alone', async () => {
    const timers = new FakeTimers(T0);
    const sent: { c: string; png?: Uint8Array }[] = [];
    const logs: string[] = [];
    let fail = false;
    const posts = new MainPosts({
      channel: { send: async (c, png) => void sent.push({ c, png }) },
      secrets: [], timers, log: (l) => logs.push(l),
      draw: async (s) => { if (fail) throw new Error('page hung'); return s.kind === 'death' ? new Uint8Array([9]) : null; },
    });
    await posts.onEvent({ kind: 'death' });
    fail = true;
    await posts.onEvent({ kind: 'death' });
    expect(sent.map((x) => x.png?.[0])).toEqual([9, undefined]);
    expect(logs.some((l) => l.includes('card not drawn'))).toBe(true);
  });
  test('record counts an event for the recap and posts nothing', async () => {
    const { sent, posts } = setup();
    posts.record({ kind: 'instruction_done', instruction: 'x', outcome: 'done' });
    expect(sent).toEqual([]);
    expect(posts.recap()).toMatchObject({ events: 1, spendUsd: null });
  });
});

describe('MainPosts merge and recap from the events table', () => {
  test('level-ups within the merge window become one post', async () => {
    const { timers, sent, posts } = setup({ mergeWindowSec: 60 });
    expect(await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 9, level: 10 })).toBe(false);
    await timers.advance(30_000);
    await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 10, level: 11 });
    await posts.onEvent({ kind: 'level_up', skill: 'Strength', from: 19, level: 20 });
    expect(sent).toEqual([]);
    await timers.advance(30_000);
    await Promise.resolve();
    // Strength 19 to 20 is not a milestone (20 is not in MILESTONE_LEVELS); Attack passed 10.
    expect(sent).toEqual(['🎉 Milestone: Attack 10 (now 11)!']);
    // A later burst with no milestone posts nothing.
    await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 11, level: 12 });
    await timers.advance(60_000);
    expect(sent).toHaveLength(1);
    expect(timers.pending()).toBe(0);
  });

  test('a merged post counts once against the hourly cap', async () => {
    const { timers, sent, posts } = setup({ mergeWindowSec: 60, maxPerHour: 1 });
    for (const skill of ['Attack', 'Strength', 'Defence']) await posts.onEvent({ kind: 'level_up', skill, from: 9, level: 10 });
    await timers.advance(60_000);
    await Promise.resolve();
    await posts.onEvent({ kind: 'death' });
    expect(sent).toHaveLength(1);
  });

  test('a merged post thanks the player who passed the milestone, and a quest post thanks its player', async () => {
    const up = (from: number, level: number, by?: string) => ({ kind: 'level_up' as const, skill: 'Mining', from, level, ...(by ? { by } : {}) });
    expect(mergeLevelUps([up(8, 9, 'Robin'), up(9, 10, 'Sam')])).toEqual([up(8, 10, 'Sam')]);
    expect(mergeLevelUps([up(8, 9, 'Robin'), up(9, 10)])[0]).not.toHaveProperty('by');
    // Robin passed level 10. The levels after it do not take the thanks away.
    expect(mergeLevelUps([up(7, 11, 'Robin'), up(11, 20, 'Sam')])).toEqual([up(7, 20, 'Robin')]);
    expect(mergeLevelUps([up(24, 26, 'Robin'), up(26, 51, 'Sam')])).toEqual([up(24, 51, 'Sam')]);
    expect(postText({ kind: 'quest', name: 'Biohazard' })).toBe('📜🎉 Quest complete: **Biohazard**! Nice work, team!');
    expect(postText({ kind: 'quest', by: '@everyone' })).toBe('📜🎉 Quest complete! Another one for the quest log. Thanks to @\u200beveryone.');
    expect(postText({ kind: 'quest' })).toEndWith('Nice work, team!');
    expect(postText({ kind: 'total_level', total: 100, by: 'Smith, J' })).toBe('🏆 Total level 100! Thanks to Smith, J.');
  });

  test('stop drops waiting level-ups; flushLevels posts them', async () => {
    const { sent, posts, timers } = setup({ mergeWindowSec: 60 });
    await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 9, level: 10 });
    expect(await posts.flushLevels()).toBe(true);
    await posts.onEvent({ kind: 'level_up', skill: 'Magic', from: 9, level: 10 });
    posts.stop();
    expect(timers.pending()).toBe(0);
    expect(sent).toEqual(['🎉 Milestone: Attack 10!']);
  });

  test('mergeLevelUps keeps one entry per skill', () => {
    expect(mergeLevelUps([
      { kind: 'level_up', skill: 'A', from: 3, level: 4 },
      { kind: 'level_up', skill: 'A', from: 4, level: 6 },
      { kind: 'level_up', skill: 'B', from: 1, level: 2 },
    ])).toEqual([{ kind: 'level_up', skill: 'A', from: 3, level: 6 }, { kind: 'level_up', skill: 'B', from: 1, level: 2 }]);
  });

  test('death post has the lost items and the guessed killer in first-person voice', async () => {
    const { sent, posts } = setup();
    await posts.onEvent({ kind: 'death', killer: 'Giant rat', lost: [{ name: 'Bronze axe', count: 1 }] });
    expect(sent[0]).toBe("💀 Oh dear, I'm dead! Looks like Giant rat got me. Lost: 1 x Bronze axe.");
  });

  test('a death post attaches the portrait after the card; a level-up does not', async () => {
    const timers = new FakeTimers(T0);
    const got: { png?: Uint8Array; extra?: Uint8Array[] }[] = [];
    const posts = new MainPosts({
      channel: { send: async (_c, png, opts) => void got.push({ png, extra: opts?.extra }) },
      secrets: [], timers, log: () => {}, mergeWindowSec: 0,
      draw: async () => new Uint8Array([1]),
      portrait: async () => new Uint8Array([2]),
    });
    await posts.onEvent({ kind: 'death' });
    await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 9, level: 10 });
    expect(got[0]).toEqual({ png: new Uint8Array([1]), extra: [new Uint8Array([2])] });
    expect(got[1]!.extra).toBeUndefined();
  });

  test('recap from stored events survives a restart and has XP per skill', async () => {
    const timers = new FakeTimers(T0);
    const sent: string[] = [];
    const since: number[] = [];
    const posts = new MainPosts({
      channel: { send: async (c) => void sent.push(c) },
      secrets: [], timers, log: () => {},
      eventsSince: (t) => {
        since.push(t);
        return [
          { time: T0 - 1000, type: 'level_up', data: { kind: 'level_up', skill: 'Attack', from: 4, level: 6 } },
          { time: T0 - 900, type: 'level_up' },
          { time: T0 - 800, type: 'item_gain', data: { kind: 'item_gain', items: [{ name: 'Logs', count: 3 }] } },
          { time: T0 - 700, type: 'death', data: null },
          { time: T0 - 600, type: 'instruction_done', data: { kind: 'instruction_done', instruction: 'x', outcome: 'done' } },
        ];
      },
      xpGainedSince: () => ({ Attack: 300, Woodcutting: 12_000, Magic: 0 }),
    });
    expect(await posts.postRecap()).toBe(true);
    expect(since).toEqual([T0 - 86_400_000]);
    expect(sent[0]).toBe('Last 24 hours: 3 level-ups, 3 items of 1 kind, 1 death. XP: Woodcutting +12,000, Attack +300.');
    expect(posts.recap().xpBySkill).toEqual([{ skill: 'Woodcutting', xp: 12_000 }, { skill: 'Attack', xp: 300 }]);
  });

  test('recap is skipped with no stored events; a failed read falls back to memory', async () => {
    const timers = new FakeTimers(T0);
    const sent: string[] = [];
    const logs: string[] = [];
    let fail = false;
    const posts = new MainPosts({
      channel: { send: async (c) => void sent.push(c) },
      secrets: [], timers, log: (l) => logs.push(l),
      eventsSince: () => { if (fail) throw new Error('db locked'); return []; },
    });
    posts.record({ kind: 'death' });
    expect(await posts.postRecap()).toBe(false);
    expect(logs.some((l) => l.includes('recap skipped'))).toBe(true);
    fail = true;
    expect(await posts.postRecap()).toBe(true);
    expect(sent[0]).toContain('1 death');
  });

  test('recap is skipped when DB only has wake_skipped/low_hp/watchdog rows, and onEvent ignores calls after stop()', async () => {
    const timers = new FakeTimers(T0);
    const sent: string[] = [];
    const posts = new MainPosts({
      channel: { send: async (c) => void sent.push(c) },
      secrets: [], names: ['abc'], timers, log: () => {}, mergeWindowSec: 60,
      eventsSince: () => [
        { time: T0 - 100, type: 'wake_skipped' },
        { time: T0 - 50, type: 'low_hp' },
      ],
    });
    expect(await posts.postRecap()).toBe(false);
    expect(sent).toHaveLength(0);
    posts.stop();
    expect(await posts.onEvent({ kind: 'level_up', skill: 'Attack', from: 9, level: 10 })).toBe(false);
    expect(timers.pending()).toBe(0);
  });

  test('xpGains compares the first and the last sample', () => {
    expect(xpGains([])).toEqual({});
    expect(xpGains([
      { time: 2, skills: { A: { level: 2, xp: 150 }, B: { level: 1, xp: 0 } } },
      { time: 1, skills: { A: { level: 1, xp: 50 }, B: { level: 1, xp: 0 } } },
    ])).toEqual({ A: 100 });
  });

  test('the recap carries the XP chart; main posts notify unless silent', async () => {
    const timers = new FakeTimers(T0);
    const calls: { content: string; png?: Uint8Array; extra?: Uint8Array[]; alt?: string; silent?: boolean }[] = [];
    const charts: string[][] = [];
    const chart = new Uint8Array([7]);
    const make = (silent?: boolean, drawChart = async (d: { series: { name: string }[] }) => { charts.push(d.series.map((s) => s.name)); return chart; }) => new MainPosts({
      channel: { send: async (content, png, o) => void calls.push({ content, png, ...o }) },
      secrets: ['hunter22'], timers, log: () => {}, silent,
      storySince: () => ({ party: [{ name: 'Robin', levels: 2, quests: 0, requests: 3 }, { name: 'hunter22', levels: 0, quests: 0, requests: 1 }], feats: [], requests: 4 }),
      eventsSince: () => [{ time: T0 - 1, type: 'death' }],
      xpSamplesSince: (since) => [
        { time: since, skills: { Mining: { level: 1, xp: 0 } } },
        { time: T0, skills: { Mining: { level: 5, xp: 400 } } },
      ],
      drawChart,
      draw: async () => new Uint8Array([1]),
    });
    expect(await make().postRecap()).toBe(true);
    expect(charts).toEqual([['Total', 'Mining']]);
    // The card tells the day. The words above it are short, and the full text describes the card.
    expect(calls[0]).toEqual({
      content: '📜 Our last 24 hours: 1 death. Thanks to Robin and <secret>.', png: new Uint8Array([1]), extra: [chart], silent: false,
      alt: 'Last 24 hours: 1 death, 4 requests. Heroes of the day: Robin (2 levels, 3 requests), <secret> (1 request).',
    });
    expect(await make(true, async () => { throw new Error('tab gone'); }).postRecap()).toBe(true);
    expect(calls[1]).toMatchObject({ png: new Uint8Array([1]), silent: true });
    expect(calls[1]!.extra).toBeUndefined();
    expect(recapCaption({ levelUps: 1, items: 9, deaths: 0, quests: 2, requests: 9, spendUsd: 1, xpBySkill: [{ skill: 'Mining', xp: 1_200 }] })).toBe('📜 Our last 24 hours: 1,200 XP, 1 level-up, 2 quests.');
    expect(recapCaption({ levelUps: 0, items: 3, deaths: 0, spendUsd: null })).toBe('📜 Our last 24 hours: a quiet day.');
  });

  test('xpGains ignores uninitialized skill entries (level < 1 or non-finite xp)', () => {
    expect(xpGains([
      { time: 1, skills: { Attack: { level: 0, xp: 0 }, Mining: { level: 1, xp: 100 } } },
      { time: 2, skills: { Attack: { level: 50, xp: 101_333 }, Mining: { level: 2, xp: 250 } } },
      { time: 3, skills: { Attack: { level: 50, xp: 101_833 }, Mining: { level: 2, xp: Number.NaN } } },
    ])).toEqual({ Attack: 500, Mining: 150 });
  });

  test('the recap text and the recap chart count the same XP when a skill sample has negative XP', () => {
    const now = T0;
    const samples = [
      { time: now - 20 * 3_600_000, skills: { Mining: { level: 5, xp: -500 }, Fishing: { level: 3, xp: 100 } } },
      { time: now - 10 * 3_600_000, skills: { Mining: { level: 5, xp: 1_000 }, Fishing: { level: 3, xp: 300 } } },
      { time: now - 1 * 3_600_000, skills: { Mining: { level: 6, xp: 2_000 }, Fishing: { level: 4, xp: 600 } } },
    ];
    const text = xpGains(samples);
    const chart = xpChartData(samples, now, 24, 3)!;
    const chartTotals = Object.fromEntries(chart.series.slice(1).map((s) => [s.name, s.values.reduce((a, b) => a + b, 0)]));
    expect(text).toEqual(chartTotals);
    expect(text).toEqual({ Mining: 1_000, Fishing: 500 });
  });

  test('recap safely ignores malformed DB JSON event payloads and separates distinct items from coins', () => {
    const timers = new FakeTimers(T0);
    const posts = new MainPosts({
      channel: { send: async () => {} },
      secrets: [],
      timers,
      log: () => {},
      eventsSince: () => [
        { time: T0 - 500, type: 'item_gain', data: { kind: 'item_gain', items: 'not-an-array' } },
        { time: T0 - 400, type: 'level_up', data: { kind: 'level_up', skill: 'Attack', from: 50, level: 10 } },
        { time: T0 - 300, type: 'level_up', data: { kind: 'level_up', skill: 'Attack', from: Number.NaN, level: 2 } },
        { time: T0 - 200, type: 'item_gain', data: { kind: 'item_gain', items: [{ name: 'Coins', count: 10_000 }, { name: 'Feather', count: 500 }, { name: 'Logs', count: 2 }] } },
        { time: T0 - 100, type: 'item_gain', data: { kind: 'item_gain', items: [{ name: 'Logs', count: 1 }] } },
      ],
    });
    const r = posts.recap();
    expect(r.items).toBe(503);
    expect(r.distinctItems).toBe(2);
    expect(r.coins).toBe(10_000);
    expect(r.levelUps).toBe(2);
  });

  test('refunds hourly cap slot on failed send and exempts postRecap from hourly event cap', async () => {
    const timers = new FakeTimers(T0);
    let fail = true;
    const sent: string[] = [];
    const posts = new MainPosts({
      channel: {
        send: async (c) => {
          if (fail) throw new Error('503');
          sent.push(c);
        },
      },
      secrets: [],
      timers,
      log: () => {},
      maxPerHour: 2,
      mergeWindowSec: 0,
    });
    expect(await posts.onEvent({ kind: 'death' })).toBe(false);
    expect(await posts.onEvent({ kind: 'death' })).toBe(false);
    fail = false;
    // Cap of 2 was not consumed by the 2 failed sends -> 2 more deaths succeed.
    expect(await posts.onEvent({ kind: 'death' })).toBe(true);
    expect(await posts.onEvent({ kind: 'death' })).toBe(true);
    // 3rd death is capped.
    expect(await posts.onEvent({ kind: 'death' })).toBe(false);
    // Daily recap is exempt from the event burst cap and still posts!
    expect(await posts.postRecap()).toBe(true);
    expect(sent.at(-1)).toContain('Last 24 hours:');
  });

  test('flushLevels attaches up to 3 milestone cards via extra on multi-skill bursts', async () => {
    const timers = new FakeTimers(T0);
    const got: { c: string; png?: Uint8Array; extra?: Uint8Array[] }[] = [];
    const posts = new MainPosts({
      channel: { send: async (c, png, o) => void got.push({ c, png, extra: o?.extra }) },
      secrets: [],
      timers,
      log: () => {},
      mergeWindowSec: 60,
      draw: async (s) => (s.kind === 'level_up' ? new Uint8Array([s.level]) : null),
    });
    for (const skill of ['Attack', 'Strength', 'Defence', 'Magic', 'Mining']) {
      await posts.onEvent({ kind: 'level_up', skill, from: 9, level: 10 });
    }
    expect(await posts.flushLevels()).toBe(true);
    expect(got).toHaveLength(1);
    expect(got[0]!.png).toEqual(new Uint8Array([10]));
    expect(got[0]!.extra).toHaveLength(3);
  });

  test('C9: dynamic SecretSource function redacts rotated secrets after construction', async () => {
    const timers = new FakeTimers(T0);
    const sent: string[] = [];
    let tok = 'initial-tok-1111';
    const posts = new MainPosts({
      channel: { send: async (c) => void sent.push(c) },
      secrets: () => [tok],
      timers,
      log: () => {},
      mergeWindowSec: 0,
    });
    tok = 'rotated-tok-9999';
    expect(await posts.onEvent({ kind: 'instruction_done', instruction: 'say rotated-tok-9999', outcome: 'done' })).toBe(true);
    expect(sent[0]).not.toContain('rotated-tok-9999');
    expect(sent[0]).toContain('<secret>');
  });

  test('D-08: posts daily recap on XP-only days with zero discrete events', async () => {
    const timers = new FakeTimers(T0);
    const sent: string[] = [];
    const posts = new MainPosts({
      channel: { send: async (c) => void sent.push(c) },
      secrets: [],
      timers,
      log: () => {},
      eventsSince: () => [],
      xpGainedSince: () => ({ Woodcutting: 1_200 }),
    });
    expect(await posts.postRecap()).toBe(true);
    expect(sent[0]).toContain('Last 24 hours:');
  });

  test('recapText fixes singular/plural, omits zero-count noise, and names the heroes of the day safely', () => {
    const text = recapText({
      levelUps: 1,
      items: 0,
      deaths: 0,
      requests: 1,
      spendUsd: null,
      totalLevel: 975,
      combatLevel: 112,
      party: [
        { name: '@everyone <@123> [phish](https://evil.invalid/x)', levels: 2, quests: 1, requests: 12 },
        { name: 'Bob', levels: 0, quests: 0, requests: 1 },
        { name: 'Idle', levels: 0, quests: 0, requests: 0 },
      ],
    });
    expect(text).toContain('Last 24 hours: 1 level-up, 1 request.');
    expect(text).toContain('Total level 975, Combat 112.');
    expect(text).toContain('@\u200beveryone');
    expect(text).toContain('<\u200b@123>');
    expect(text).toContain('(2 levels, 1 quest, 12 requests)');
    expect(text).toContain('Bob (1 request)');
    expect(text).not.toContain('Idle');
    expect(text).not.toContain('deaths');
    expect(text).not.toContain('items');
    expect(linkLeaks(text)).toEqual({ masked: false, bare: [] });
  });

  test('posts major total_level milestones and formats recap with storySince and levelsSummary', async () => {
    const timers = new FakeTimers(T0);
    const sent: string[] = [];
    const posts = new MainPosts({
      channel: { send: async (c) => void sent.push(c) },
      secrets: ['secret99'],
      names: ['myacct'],
      timers,
      log: () => {},
      mergeWindowSec: 0,
      eventsSince: () => [{ time: T0 - 100, type: 'instruction_done', data: { kind: 'instruction_done', instruction: 'chop', outcome: 'done' } }],
      storySince: () => ({ party: [{ name: 'Alice secret99 @everyone', levels: 0, quests: 0, requests: 4 }, { name: 'myacct', levels: 3, quests: 0, requests: 2 }], feats: [], requests: 6 }),
      levelsSummary: () => ({ totalLevel: 500, combatLevel: 65 }),
    });
    expect(await posts.onEvent({ kind: 'total_level', total: 25 })).toBe(false);
    expect(await posts.onEvent({ kind: 'total_level', total: 100 })).toBe(true);
    expect(sent[0]).toBe('🏆 Total level 100!');
    expect(await posts.postRecap()).toBe(true);
    expect(sent[1]).toContain('6 requests');
    expect(sent[1]).not.toContain('0 deaths');
    expect(sent[1]).not.toContain('secret99');
    expect(sent[1]).not.toContain('@everyone');
    expect(sent[1]).toContain('Total level 500, Combat 65.');
    expect(sent[1]).toContain('Heroes of the day: Alice <secret> @\u200beveryone (4 requests), my character (3 levels, 2 requests).');
  });
});

describe('MainPosts links from AI and game text', () => {
  test('a receipt with a masked link or a bare URL shows neither a masked link nor a link preview', async () => {
    const { sent, posts } = setup();
    await posts.onEvent({ kind: 'instruction_done', instruction: 'go to [runescape.com](https://evil.invalid/p) https://evil.invalid/q', outcome: 'done' });
    expect(sent[0]).toContain('Receipt:');
    expect(linkLeaks(sent[0]!)).toEqual({ masked: false, bare: [] });
  });

  test('questSent rollback uses slot identity and guards missing index after window expiry', async () => {
    const timers = new FakeTimers(T0);
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let calls = 0;
    const sent: string[] = [];
    const posts = new MainPosts({
      channel: {
        send: async (c) => {
          calls++;
          if (calls === 1) {
            await new Promise<void>(r => { releaseFirst = r; });
            throw new Error('first failed after expiry');
          }
          if (calls === 2) {
            await new Promise<void>(r => { releaseSecond = r; });
            throw new Error('second failed');
          }
          sent.push(c);
        },
      },
      secrets: [],
      timers,
      log: () => {},
      maxPerHour: 10,
      mergeWindowSec: 0,
    });

    const p1 = posts.onEvent({ kind: 'quest' });
    await timers.advance(3_600_001);
    const p2 = posts.onEvent({ kind: 'quest' });
    // Even if p1 fails after p2 pruned it from questSent, p2's slot must NOT be spliced out.
    releaseFirst();
    expect(await p1).toBe(false);
    // Fill remaining 5 quest slots (p2 holds 1 of 6).
    for (let i = 0; i < 5; i++) expect(await posts.onEvent({ kind: 'quest' })).toBe(true);
    // 7th quest in the same hour is capped because p2's slot is still intact.
    expect(await posts.onEvent({ kind: 'quest' })).toBe(false);
    releaseSecond();
    expect(await p2).toBe(false);
    // After p2 rolls back its own slot, one more quest fits.
    expect(await posts.onEvent({ kind: 'quest' })).toBe(true);
    expect(sent).toHaveLength(6);
  });
});
