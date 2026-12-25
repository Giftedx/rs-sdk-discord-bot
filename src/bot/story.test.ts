import { describe, expect, test } from 'bun:test';
import { validateCardData } from '../cards/schema';
import type { InstructionRow } from '../orchestrator/db';
import { dayOf, dayStory, featOf, mergeFeats, playerOf, storyData, storyText } from './story';
import { pickInfoCard } from './info-cards';

const NOW = Date.UTC(2027, 0, 2, 0, 30);
const same = (s: string) => s;

describe('story', () => {
  test('dayOf counts UTC days, not spans of 24 hours', () => {
    expect(dayOf(NOW - 60_000, NOW)).toBe('today');
    expect(dayOf(Date.UTC(2027, 0, 1, 23, 59), NOW)).toBe('yesterday');
    expect(dayOf(Date.UTC(2026, 11, 20), NOW)).toBe('20 Dec 2026');
    // A clock that went back gives no future date.
    expect(dayOf(NOW + 10 * 86_400_000, NOW)).toBe('today');
  });

  test('only a player request gives credit', () => {
    const row = { user: 'Robin', userId: 'u1', wake: 'instruction' } as InstructionRow;
    expect(playerOf(row)).toEqual({ user: 'Robin', userId: 'u1' });
    expect(playerOf({ ...row, wake: 'continue' })?.user).toBe('Robin');
    for (const wake of ['timer', 'autopilot', 'trigger', 'review'] as const) expect(playerOf({ ...row, wake })).toBeNull();
    expect(playerOf({ ...row, userId: null })).toBeNull();
    expect(playerOf(undefined)).toBeNull();
    expect(featOf({ kind: 'level_up', skill: 'Mining', from: 3, level: 6 })).toEqual({ kind: 'level', name: 'Mining', value: 6, gain: 3 });
    expect(featOf({ kind: 'quest' })).toBeNull();
  });

  test('one line holds the levels of a skill in a day', () => {
    const level = (name: string, value: number, by: string | null, at: number, gain = 1) => ({ kind: 'level' as const, name, value, gain, by, at });
    const feats = [
      level('Slayer', 49, 'Robin', NOW), level('Mining', 20, null, NOW), level('Slayer', 48, 'Sam', NOW - 1_000, 2), level('Slayer', 46, null, NOW - 2_000),
      { ...level('', 1_200, 'Robin', NOW - 3_000), kind: 'total' as const }, { ...level('', 1_190, 'Sam', NOW - 4_000), kind: 'total' as const },
      { ...level('', 0, null, NOW - 5_000), kind: 'death' as const }, { ...level('', 0, null, NOW - 6_000), kind: 'death' as const },
      level('Slayer', 45, null, NOW - 86_400_000),
    ];
    expect(mergeFeats(feats).map(f => [f.kind, f.name, f.value, f.gain, f.by.length])).toEqual([
      ['level', 'Slayer', 49, 3, 2], ['level', 'Mining', 20, 1, 0], ['level', 'Slayer', 46, 1, 0], ['total', '', 1_200, 1, 1], ['death', '', 0, 1, 0], ['death', '', 0, 1, 0],
      ['level', 'Slayer', 45, 1, 0],
    ]);
    const data = storyData({ since: NOW, feats, party: [], players: 0 }, {}, NOW, same);
    expect(data.feats[0]).toEqual({ kind: 'level', name: 'Slayer', value: 49, from: 46, by: '2 players', when: 'today' });
    expect(storyText(data)).toContain('Slayer 46 to 49, by a request of 2 players (today)');
  });

  test('a line thanks a player only for the levels of that player', () => {
    const level = (value: number, by: string | null) => ({ kind: 'level' as const, name: 'Slayer', value, gain: 1, by, at: NOW - 100 + value });
    const lines = (feats: ReturnType<typeof level>[]) => storyData({ since: NOW, feats, party: [], players: 0 }, {}, NOW, same).feats.map(f => [f.from, f.value, f.by]);
    expect(lines([level(30, 'Robin'), level(29, 'Robin'), level(28, null), level(27, null)])).toEqual([[28, 30, 'Robin'], [26, 28, undefined]]);
    expect(lines([level(30, null), level(29, null), level(28, 'Robin')])).toEqual([[28, 30, undefined], [undefined, 28, 'Robin']]);
    // The two parts of Robin have a level without a player between them, so they stay apart.
    expect(lines([level(30, 'Robin'), level(29, null), level(28, 'Robin')])).toEqual([[undefined, 30, 'Robin'], [undefined, 29, undefined], [undefined, 28, 'Robin']]);
  });

  test('the story counts the feats that it does not show', () => {
    const feats = Array.from({ length: 11 }, (_, i) => ({ kind: 'quest' as const, name: `Quest ${i}`, value: 0, gain: 1, by: null, at: NOW - i }));
    const story = { since: NOW, feats, party: [], players: 0 };
    const data = storyData(story, {}, NOW, same);
    expect(data.feats).toHaveLength(8);
    expect(validateCardData('story', data).moreFeats).toBe(3);
    expect(storyText(data)).toEndWith('Finished Quest 7 (today); and 3 more.');
    expect(storyData({ ...story, feats: feats.slice(0, 8) }, {}, NOW, same).moreFeats).toBeUndefined();
  });

  test('the recap tells the best feats of 24 hours as one day, and counts the requests of every player', () => {
    const feat = (kind: 'level' | 'quest' | 'total' | 'death', name: string, value: number, by: string | null, at: number, gain = 1) => ({ kind, name, value, gain, by, at });
    const yesterday = NOW - 3_600_000;
    const day = dayStory({
      since: yesterday, players: 6,
      feats: [
        feat('death', '', 0, null, NOW), feat('level', 'Mining', 12, 'Sam', NOW), feat('level', 'Slayer', 49, 'Robin', NOW, 4), feat('quest', 'Imp Catcher', 0, 'Kit', NOW),
        feat('total', '', 300, 'Robin', NOW), feat('level', 'Slayer', 45, 'Robin', yesterday, 7), feat('total', '', 250, 'Sam', yesterday),
        feat('level', 'Cooking', 20, null, yesterday), feat('level', 'Fishing', 9, null, yesterday),
      ],
      party: Array.from({ length: 6 }, (_, i) => ({ name: `P${i}`, levels: 6 - i, quests: 0, requests: 2 })),
    }, NOW, same);
    expect(day.feats.map(f => [f.kind, f.name, f.from, f.value, f.by])).toEqual([
      ['quest', 'Imp Catcher', undefined, undefined, 'Kit'], ['total', undefined, undefined, 300, 'Robin'], ['level', 'Slayer', 38, 49, 'Robin'],
      ['level', 'Cooking', undefined, 20, undefined], ['level', 'Mining', undefined, 12, 'Sam'],
    ]);
    expect(day.party.map(p => p.name)).toEqual(['P0', 'P1', 'P2', 'P3']);
    expect(day.requests).toBe(12);
    expect(() => validateCardData('daily_recap', { date: '2027-01-02', counts: [], party: day.party, feats: day.feats })).not.toThrow();
  });

  test('the card data is valid with hostile names, and an empty story has its own text', () => {
    const story = {
      since: Date.UTC(2026, 11, 31, 23), players: 8,
      party: [{ name: 'x\n'.repeat(80), levels: 1, quests: 0, requests: 2 }, { name: '\u200b', levels: 0, quests: 1, requests: 0 }],
      feats: [
        { kind: 'level' as const, name: 'Mining', value: 12, gain: 1, by: 'secret Robin', at: NOW },
        { kind: 'death' as const, name: '', value: 0, gain: 1, by: null, at: NOW },
        { kind: 'quest' as const, name: 'Imp Catcher', value: 0, gain: 1, by: '\u200b', at: NOW },
      ],
    };
    const data = storyData(story, { totalLevel: 100, quests: 1 }, NOW, s => s.replace('secret', '<secret>'));
    expect(data.day).toBe(3);
    const card = validateCardData('story', data);
    expect([...card.party[0]!.name].length).toBeLessThanOrEqual(32);
    expect(card.party[1]!.name).toBe('a player');
    expect(card.feats).toEqual([
      { kind: 'level', name: 'Mining', value: 12, by: '<secret> Robin', when: 'today' },
      { kind: 'death', when: 'today' },
      { kind: 'quest', name: 'Imp Catcher', when: 'today' },
    ]);
    const text = storyText(card);
    expect(text).toContain('Our story, day 3, total level 100, 1 quest.');
    expect(text).toContain('and 6 more');
    expect(text).toContain('Mining 12, by a request of <secret> Robin (today); Died (today)');

    const empty = storyData({ since: null, feats: [], party: [], players: 0 }, {}, NOW, same);
    expect(validateCardData('story', empty)).toEqual({ day: 1, players: 0, party: [], feats: [] });
    expect(storyText(empty)).toContain('starts with your first request');
  });

  test('plain words ask for the story, and other questions keep their card', () => {
    for (const q of ['show our story', 'who helped us the most?', 'who is in our party', 'hall of fame']) expect(pickInfoCard(q)).toBe('story');
    expect(pickInfoCard('what is the story of Dragon Slayer?')).not.toBe('story');
    expect(pickInfoCard('show our quests')).toBe('quests');
  });
});
