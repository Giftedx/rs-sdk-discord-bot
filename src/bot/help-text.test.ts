import { describe, expect, test } from 'bun:test';
import { EMBED_LIMITS, embedLength, helpEmbed, starterIdeas, tryExamples, welcomeText } from './help-text';
import type { InfoState } from './info-cards';

const state = (levels: Record<string, number>): InfoState => ({
  player: { combatLevel: 3 },
  skills: Object.entries(levels).map(([name, baseLevel]) => ({ name, level: baseLevel, baseLevel })),
  inventory: [],
  equipment: [],
});

describe('starterIdeas and tryExamples', () => {
  test('scale the skill ideas to the levels, and default to level 1 without a state', () => {
    expect(starterIdeas(null)[0]).toContain('Kill chickens');
    const high = starterIdeas(state({ Attack: 45, Woodcutting: 35, Fishing: 45, Mining: 35 }));
    expect(high).toEqual([
      'Kill 20 hill giants and bank the big bones',
      'Chop willow trees in Draynor Village and bank them',
      'Catch lobsters and cook them',
      'Mine coal and iron and smelt steel bars',
    ]);
  });

  test('give eight examples: three skills, then money, a quest, travel and two questions', () => {
    const ex = tryExamples(state({ Attack: 20 }));
    expect(ex).toHaveLength(8);
    expect(ex[0]).toContain('cows');
    expect(ex.slice(3).join(' | ')).toBe('Make us some money in a safe way | Pick an easy quest we have not done and complete it | Walk to Varrock and look around | What is in the bank? | What are you doing right now?');
  });
});

describe('helpEmbed', () => {
  test('has the beginner sections and keeps to Discord embed limits', () => {
    const e = helpEmbed({ readAll: true, state: null, jobMinutes: 15 });
    expect(e.title.length).toBeLessThanOrEqual(EMBED_LIMITS.title);
    expect(e.description.length).toBeLessThanOrEqual(EMBED_LIMITS.description);
    expect(e.fields.length).toBeLessThanOrEqual(EMBED_LIMITS.fields);
    for (const f of e.fields) {
      expect(f.name.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldName);
      expect(f.value.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldValue);
    }
    expect(embedLength(e)).toBeLessThanOrEqual(EMBED_LIMITS.total);
    const all = e.fields.map(f => f.value).join('\n');
    expect(e.description).toContain('Type in this channel in plain words');
    expect(e.description).toContain('If I did not answer a message of yours, react 🤖 to it within 10 minutes and I take it as if you had mentioned me.');
    expect(e.description).toContain('One channel, **one adventurer**');
    for (const fact of [
      'steps of up to 15 minutes', 'I write a new one', 'and stop.', 'within two minutes', 'within 24 hours',
      'Trade with, follow or fight other players', 'Wilderness', 'gamble',
    ]) expect(all).toContain(fact);
    // Every result word and every button of the status card that a player meets.
    for (const word of ['Proven', 'Continuing', 'Unfinished', 'Needs your input', 'What next?', 'Our Story', 'Skills', 'Inventory', 'Bank', 'Quests', 'More…', 'Stop']) {
      expect(all).toContain(`**${word}**`);
    }
    // A guide that nobody finishes helps nobody.
    expect(embedLength(e)).toBeLessThan(2_900);
  });

  test('names the mention rule without read-all, the configured job length, and the watch-only note', () => {
    const e = helpEmbed({ readAll: false, state: null, jobMinutes: 30, watchOnly: true });
    expect(e.description).toContain('@mention me');
    expect(e.description).not.toContain('🤖');
    expect(e.fields.map(f => f.value).join('\n')).toContain('steps of up to 30 minutes');
    expect(e.fields.at(-1)!.name).toBe('👀 Watching only');
  });
});

describe('welcomeText', () => {
  test('is three short lines with three examples and the /help pointer', () => {
    const t = welcomeText(true);
    expect(t.split('\n')).toHaveLength(3);
    expect(t).toContain('"chop some trees" · "what is in the bank?" · "walk to Varrock"');
    expect(t).toContain('`/help`');
    expect(t.length).toBeLessThan(400);
    expect(welcomeText(false)).toContain('@mention me');
  });
});
