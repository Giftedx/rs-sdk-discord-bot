import { describe, expect, test } from 'bun:test';
import { journalOf, questLogOf, readQuestJournal, readQuestLog } from './quest-log';

describe('questLogOf', () => {
  test('reads the three colours of the quest list', () => {
    expect(questLogOf([
      { name: 'Biohazard', colour: 0xf8f800 }, { name: "Cook's Assistant", colour: 0xf800 },
      { name: 'Demon Slayer', colour: 0xff0000 }, { name: 'Dragon Slayer', colour: 0xf80000 },
    ])).toEqual([
      { name: 'Biohazard', state: 'started' }, { name: "Cook's Assistant", state: 'done' },
      { name: 'Demon Slayer', state: 'new' }, { name: 'Dragon Slayer', state: 'new' },
    ]);
  });

  test('refuses what is not a quest list', () => {
    for (const bad of [null, {}, [], [null], [{ name: 'A', colour: 0xffffff }], [{ name: 'A', colour: 0 }], [{ name: ' ', colour: 0xff00 }],
      [{ name: 'A', colour: 1.5 }], Array(201).fill({ name: 'A', colour: 0xff00 })]) expect(questLogOf(bad)).toBeNull();
  });
});

describe('journalOf', () => {
  test('joins wrapped lines and keeps the finished steps apart', () => {
    expect(journalOf('@dre@Biohazard', [
      "@str@I've crossed the wall into West Ardougne", '@str@Omart and Kilron will stay to help me out again', '',
      '@dbl@The Varrock guards are out looking for someone carrying', '@dbl@suspicious materials. I must smuggle the items to @dre@Guidor',
      '@dre@@dbl@secretly', '@dbl@I should speak to the', '@dre@Chemist', 'qj51', 'qj100',
    ])).toEqual({ name: 'Biohazard', lines: [
      { text: "I've crossed the wall into West Ardougne", done: true },
      { text: 'Omart and Kilron will stay to help me out again', done: true },
      { text: 'The Varrock guards are out looking for someone carrying suspicious materials. I must smuggle the items to Guidor secretly', done: false },
      { text: 'I should speak to the Chemist', done: false },
    ] });
  });

  test('a blank line ends a step', () => {
    expect(journalOf('A', ['@str@one', '', '@str@two'])!.lines).toHaveLength(2);
  });

  test('an empty page is no journal', () => {
    expect(journalOf('A', [])).toBeNull();
    expect(journalOf('A', ['', 'qj1', 7])).toBeNull();
    expect(journalOf('', ['x'])).toBeNull();
  });
});

describe('values from the socket or the database', () => {
  test('a good value stays the same', () => {
    const log = [{ name: 'Biohazard', state: 'started' as const }];
    expect(readQuestLog(JSON.parse(JSON.stringify(log)))).toEqual(log);
    const j = { name: 'Biohazard', lines: [{ text: 'Go to Guidor.', done: false }] };
    expect(readQuestJournal(JSON.parse(JSON.stringify(j)))).toEqual(j);
  });

  test('hostile values are cut or refused', () => {
    expect(readQuestLog([{ name: 'A', state: 'won' }])).toBeNull();
    expect(readQuestJournal({ name: 'A', lines: 'x' })).toBeNull();
    expect(readQuestJournal({ name: 'A', lines: [null, { text: 1, done: true }] })).toBeNull();
    const j = readQuestJournal({ name: 'A\u202e\nB', lines: Array(500).fill({ text: 'x'.repeat(5_000), done: false }) })!;
    expect(j.name).toBe('A B');
    expect(j.lines).toHaveLength(50);
    expect(j.lines[0]!.text).toHaveLength(400);
  });
});
