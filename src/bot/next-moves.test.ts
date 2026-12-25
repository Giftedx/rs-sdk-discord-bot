import { describe, expect, test } from 'bun:test';
import type { InstructionResult } from '../agent/loop';
import type { RunningInstruction } from './guild-context';
import type { InfoState } from './info-cards';
import { validateCardData } from '../cards/schema';
import { starterIdeas, tryExamples } from './help-text';
import { allIdeas, boardData, ideaByKey, nextIdeas, OPEN_QUESTS, resultRow, type IdeaFacts } from './next-moves';
import { SKILL_NAMES, xpForLevel, type GoalMetric } from '../shared/goal';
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

  const goal = (metric: GoalMetric, key: string, target: number, current: number) =>
    facts({ goal: { spec: { metric, key, target, autopilot: null } as never, progress: { met: false, pct: 50, current, target } as never } });

  test('a goal gives a request for what is left, in words that can be counted', () => {
    const text = (...of: Parameters<typeof goal>) => ideaByKey(goal(...of), 'goal')!.text;
    expect(text('item_count', 'Raw shark', 500, 340)).toBe('Get 160 more raw sharks');
    expect(text('item_count', 'Raw shark', 500, 499)).toBe('Get 1 more raw shark');
    expect(text('coins', 'Coins', 10_000, 8_800)).toBe('Get 1,200 more coins');
    expect(text('skill_xp', 'Fishing', 100_000, 95_000)).toBe('Get 5,000 more Fishing XP');
    expect(text('quests', 'Quests', 5, 3)).toBe('Complete 2 more quests');
    for (const [item, words] of [['Iron ore', 'iron ore'], ['Oak logs', 'oak logs'], ['Raw swordfish', 'raw swordfish'], ['Uncut ruby', 'uncut rubies'], ['Ball of wool', 'balls of wool'], ['Raw potato', 'raw potatoes'], ['Super strength(3)', 'super strength(3)']] as const) {
      expect(text('item_count', item, 30, 20)).toBe('Get 10 more ' + words);
      const got = { gainedItems: { [item]: 10 }, bank: {} } as unknown as RunningInstruction;
      expect([item, judgeRequest('Get 10 more ' + words, got, null, null, { count: () => 0, state: () => null }, { summary: 'Ok.', finishStatus: 'done' } as InstructionResult).correction]).toEqual([item, null]);
    }
  });

  test('the game can prove every idea and every example of the guide, and nothing proves it without the work', () => {
    const report = (finishStatus: string) => ({ summary: 'Done.', stopReason: 'finished', finishStatus }) as unknown as InstructionResult;
    const at = (level: number, slots: number) => ({ x: 3092, z: 3243, plane: 0, inventory: slots ? { Logs: slots } : {}, slots, skills: Object.fromEntries(SKILL_NAMES.map(s => [s, { level, xp: xpForLevel(level) }])) }) as never;
    const loot = Object.fromEntries(['Bones', 'Cowhide', 'Big bones', 'Logs', 'Oak logs', 'Willow logs', 'Shrimps', 'Raw shrimps', 'Raw trout', 'Raw salmon', 'Trout', 'Salmon', 'Raw lobster', 'Lobster', 'Copper ore', 'Tin ore', 'Bronze bar', 'Iron ore', 'Coal', 'Steel bar', 'Raw shark', 'Coins'].map(n => [n, 1200]));
    const felled = { Chicken: 5, Cow: 20, 'Hill giant': 20 };
    // The account came by each place that an idea can name.
    const trail = [{ x: 3212, z: 3424 }, ...worldKnowledge().areas().map(a => a.anchor)].map(({ x, z }) => ({ x, z, plane: 0, worked: true, banked: true }));
    // The other 200 bones are under the ground, and the other raw fish went on the fire.
    const left = { ...loot, ...Object.fromEntries(['Bones', 'Raw shrimps', 'Raw trout', 'Raw salmon', 'Raw lobster'].map(n => [n, 1000])) };
    const worked = { gainedItems: loot, bank: { first: new Map(), last: new Map(Object.entries(left)) }, slayer: ['done'], deeds: { trail, talked: [], hit: {}, felled } } as unknown as RunningInstruction;
    const idle = { gainedItems: {}, bank: {} } as unknown as RunningInstruction;
    const boards = [old, facts(), facts({ skills: { Attack: [20, 0], Woodcutting: [20, 0], Fishing: [20, 0], Mining: [20, 0] } }),
      goal('item_count', 'Raw shark', 1500, 340), goal('coins', 'Coins', 10_000, 8_800), goal('skill_xp', 'Fishing', 100_000, 95_000), goal('quests', 'Quests', 5, 3)];
    const questions = ['What is in the bank?', 'What are you doing right now?'];
    const texts = new Set(boards.flatMap(b => [...allIdeas(b).map(i => i.text), ...starterIdeas(b.state), ...tryExamples(b.state)]));
    for (const q of questions) expect([q, texts.delete(q)]).toEqual([q, true]);
    for (const text of texts) {
      // Nobody can see in the game that the account looked around. So the report of the AI stands for that step.
      const rest = / and look around$/.test(text);
      const proven = judgeRequest(text, worked, at(1, 26), at(99, 0), { count: () => 9, state: () => 'done' }, report(rest ? 'done' : 'unverified'));
      expect([text, proven.correction?.finishStatus ?? 'done', proven.proof.filter(p => p.state !== 'yes').map(p => p.text)]).toEqual([text, 'done', rest ? ['The rest is my own report.'] : []]);
      expect([text, !proven.correction]).toEqual([text, rest]);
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
