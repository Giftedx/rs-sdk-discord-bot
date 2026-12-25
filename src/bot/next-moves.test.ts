import { describe, expect, test } from 'bun:test';
import type { InstructionResult } from '../agent/loop';
import type { RunningInstruction } from './guild-context';
import type { InfoState } from './info-cards';
import { validateCardData } from '../cards/schema';
import { allIdeas, boardData, ideaByKey, nextIdeas, OPEN_QUESTS, resultRow, type IdeaFacts } from './next-moves';
import { SKILL_NAMES, xpForLevel } from '../shared/goal';
import { worldKnowledge } from '../shared/world-knowledge';
import { judgeRequest } from './request-outcome';

const skills = (levels: Record<string, [number, number]>) => Object.entries(levels).map(([name, [baseLevel, experience]]) => ({ name, level: baseLevel, baseLevel, experience }));
const facts = (o: { skills?: Record<string, [number, number]>; bag?: number } & Partial<Omit<IdeaFacts, 'state'>> = {}): IdeaFacts => ({
  state: { skills: skills(o.skills ?? {}), inventory: Array.from({ length: o.bag ?? 0 }, (_, i) => ({ name: 'Logs', count: 1, slot: i })) } as unknown as InfoState,
  quests: { active: [], notStarted: [] }, slayer: null, goal: null, ...o,
});
const old = facts({
  skills: { Attack: [40, 15_400], Woodcutting: [30, 7_400], Fishing: [44, 21_300], Mining: [31, 8_600], Runecraft: [2, 100] }, bag: 26,
  quests: { active: [{ name: 'Demon Slayer', state: 'started', journal: { next: ['Speak to Sir Prysin.'] } }] as unknown as IdeaFacts['quests']['active'], notStarted: ['Imp Catcher', "The Cooks' Quest", 'Dragon Slayer', 'No Such Quest'] },
  slayer: { name: 'Banshees', left: 23 },
  goal: { spec: { metric: 'skill_level', key: 'Woodcutting', target: 60, autopilot: null } as never, progress: { met: false, pct: 40, current: 30, target: 60 } as never },
});

describe('nextIdeas', () => {
  test('a new account gets a full board of starter ideas and an easy quest', () => {
    const ideas = nextIdeas(facts({ quests: { active: [], notStarted: ['Dragon Slayer', 'Imp Catcher'] } }), 5);
    expect(ideas.map(i => i.key)).toEqual(['try:1', 'start:imp-catcher', 'try:2', 'try:3', 'try:4']);
    expect(nextIdeas({ state: null, quests: { active: [], notStarted: [] }, slayer: null, goal: null }, 5)).toHaveLength(4);
  });

  test('an old account gets its open work first, each with the reason', () => {
    const ideas = allIdeas(old);
    expect(ideas.slice(0, 5).map(i => i.text)).toEqual(['Bank everything', 'Get 60 Woodcutting', 'Finish our Slayer task', 'Finish the Demon Slayer quest', 'Get 32 Mining']);
    expect(ideas[3]!.why).toBe('Speak to Sir Prysin.');
    // Dragon Slayer needs other quests, so it is no idea for anyone.
    expect(ideas.map(i => i.text).join()).not.toMatch(/No Such Quest|Dragon Slayer/);
    expect(ideas.filter(i => i.key.startsWith('start:')).map(i => i.text)).toEqual(["Start and finish The Cooks' quest", 'Start and finish the Imp Catcher quest']);
    expect(ideas.map(i => i.text).join()).not.toContain('Runecraft');
    expect(new Set(ideas.map(i => i.key)).size).toBe(ideas.length);
    for (const i of ideas) {
      expect(i.key).toMatch(/^[a-z0-9:-]{1,90}$/);
      expect(ideaByKey(old, i.key)?.text).toBe(i.text);
    }
    expect(nextIdeas(old, 1, ' bank everything ')[0]!.text).toBe('Get 60 Woodcutting');
  });

  test('a press on an old button finds nothing when the facts changed', () => {
    expect(ideaByKey(facts(), 'slayer')).toBeNull();
    expect(ideaByKey(old, 'quest:imp-catcher')).toBeNull();
    expect(ideaByKey(old, '__proto__')).toBeNull();
  });

  test('the game can prove every idea, and nothing proves it without the work', () => {
    const report = (finishStatus: string) => ({ summary: 'Done.', stopReason: 'finished', finishStatus }) as unknown as InstructionResult;
    const at = (level: number, slots: number) => ({ x: 3092, z: 3243, plane: 0, inventory: slots ? { Logs: slots } : {}, slots, skills: Object.fromEntries(SKILL_NAMES.map(s => [s, { level, xp: xpForLevel(level) }])) }) as never;
    const loot = Object.fromEntries(['Bones', 'Cowhide', 'Big bones', 'Logs', 'Oak logs', 'Willow logs', 'Shrimps', 'Raw shrimps', 'Raw trout', 'Raw salmon', 'Trout', 'Salmon', 'Raw lobster', 'Lobster', 'Copper ore', 'Tin ore', 'Bronze bar', 'Iron ore', 'Coal', 'Steel bar'].map(n => [n, 28]));
    const felled = { Chicken: 5, Cow: 20, 'Hill giant': 20 };
    const worked = { gainedItems: loot, bank: { first: new Map(), last: new Map(Object.entries(loot)) }, slayer: ['done'], deeds: { trail: [], talked: [], hit: {}, felled } } as unknown as RunningInstruction;
    const idle = { gainedItems: {}, bank: {} } as unknown as RunningInstruction;
    const boards = [old, facts(), facts({ skills: { Attack: [20, 0], Woodcutting: [20, 0], Fishing: [20, 0], Mining: [20, 0] } })];
    for (const { text } of boards.flatMap(allIdeas)) {
      const proven = judgeRequest(text, worked, at(1, 26), at(99, 0), { count: () => 9, state: () => 'done' }, report('unverified'));
      expect([text, proven.correction?.finishStatus, proven.proof.filter(p => p.state !== 'yes')]).toEqual([text, 'done', []]);
      const lazy = judgeRequest(text, idle, at(1, 3), at(1, 3), { count: () => 0, state: () => 'new' }, report('done'));
      expect([text, lazy.correction?.finishStatus]).not.toEqual([text, undefined]);
    }
  });

  test('the open quests exist in the game', () => {
    const names = worldKnowledge().quests().map(q => q.name);
    if (names.length) expect(OPEN_QUESTS.filter(q => !names.includes(q))).toEqual([]);
  });

  test('the notice board accepts its own ideas', () => {
    const board = boardData(nextIdeas(old, 5), t => t);
    expect(validateCardData('board', board)).toEqual(board);
  });
});

describe('resultRow', () => {
  const ids = (ended: Parameters<typeof resultRow>[1], ideas: Parameters<typeof resultRow>[2] = []) =>
    resultRow(7, ended, ideas).flatMap(r => r.toJSON().components.map(c => ('custom_id' in c ? c.custom_id : '')));
  const label = (ended: Parameters<typeof resultRow>[1]) => (resultRow(7, ended, false)[0]!.toJSON().components[0] as { label: string }).label;
  test('each result has the button that takes it further', () => {
    expect(ids('done')).toEqual(['board']);
    expect(ids('blocked')).toEqual(['answer:7', 'board']);
    for (const e of ['incomplete', 'unverified', 'stopped', 'unsuccessful', 'failed'] as const) expect(ids(e)).toEqual(['next:7', 'board']);
    // The next step waits in the queue, so the only move is to stop it.
    expect(ids('continuing')).toEqual(['stop_current:7']);
    expect(ids('reply')).toEqual([]);
    expect(ids('done', false)).toEqual([]);
    expect(ids('unverified', false)).toEqual(['next:7']);
  });
  test('the label says what the press does', () => {
    expect(label('continuing')).toBe('Stop');
    for (const e of ['incomplete', 'stopped'] as const) expect(label(e)).toBe('Continue');
    for (const e of ['unsuccessful', 'failed'] as const) expect(label(e)).toBe('Try again');
    // An unverified result is often finished work. "Continue" would promise only the rest of it.
    expect(label('unverified')).toBe('Do it again');
  });
  test('Discord takes the row: five buttons, short labels and IDs', () => {
    const row = resultRow(7, 'failed', Array.from({ length: 6 }, (_, i) => ({ key: 'quest:' + 'x'.repeat(60) + i, text: 'y'.repeat(200), why: '' })))[0]!.toJSON();
    expect(row.components).toHaveLength(5);
    for (const c of row.components) if ('custom_id' in c && 'label' in c) expect(c.custom_id.length <= 100 && c.label!.length <= 80).toBe(true);
  });
});
