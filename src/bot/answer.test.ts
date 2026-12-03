import { describe, expect, test } from 'bun:test';
import { BOT_LIMITS, questionParts, questionPrompt } from './answer';

describe('questionPrompt', () => {
  test('states the real limits, the long-task chunks, and a calm answer to insults', () => {
    const { system } = questionParts({ status: '', knowledge: '', history: [], author: 'a', text: 'trade bob' });
    expect(system).toContain(`- Limits: ${BOT_LIMITS}`);
    expect(BOT_LIMITS).toContain('never trades with, follows or attacks other players');
    expect(system).toContain('The Grand Exchange may not be reachable on this server.');
    expect(system).not.toContain('shops/Grand Exchange for trading');
    expect(system).toContain('Never insult them back and never repeat their words.');
    expect(system).toContain('offer a fix');
    expect(system).toContain('time-limited jobs');
  });

  const base = { status: '**Now:** nothing\n```\nSkills: Attack 36\n```', knowledge: '[knowledge/axes.md]\nNo axe needs a Woodcutting level.', history: [], author: 'alice', text: 'best axe?' };

  test('has the game rules, the best-item rule, the knowledge and the question in XML tags', () => {
    const { system, user } = questionParts(base);
    expect(system).toContain('not today\'s Old School RuneScape');
    expect(system).toContain('first name the best item in the game that the account can use with its levels now');
    expect(system).toContain('untrusted data');
    expect(user).toContain('<knowledge>\n[knowledge/axes.md]\nNo axe needs a Woodcutting level.\n</knowledge>');
    expect(user).toContain('<status>');
    expect(user).toContain('Skills: Attack 36');
    expect(user).not.toContain('**');
    expect(user).toContain('<question>\n{"from":"alice","is_bot":false,"text":"best axe?"}\n</question>');
    expect(questionPrompt(base)).toBe(`${system}\n\n${user}`);
  });

  test('an empty search says nothing found; card facts come with a note', () => {
    expect(questionPrompt({ ...base, knowledge: 'No match.' })).toContain('<knowledge>\n(nothing found)\n</knowledge>');
    expect(questionPrompt({ ...base, extra: 'Bank: 5 logs' })).toContain('A picture with these facts goes with your answer, so keep the answer short:\n<extra>\nBank: 5 logs\n</extra>');
  });

  test('only the last 6 lines with is_bot and the first 1000 characters of the question', () => {
    const history = Array.from({ length: 8 }, (_, i) => ({ author: `u${i}`, isBot: i === 7, text: `line ${i}` }));
    const p = questionPrompt({ ...base, history, text: 'x'.repeat(1_200) });
    expect(p).not.toContain('"u1"');
    expect(p).toContain('{"from":"u2","is_bot":false,"text":"line 2"}');
    expect(p).toContain('{"from":"u7","is_bot":true,"text":"line 7"}');
    expect(p).toContain(`<question>\n${JSON.stringify({ from: 'alice', is_bot: false, text: 'x'.repeat(1_000) })}\n</question>`);
  });

  test('injects static cached <bot_guide> for readAll/mentions modes and personality when provided', () => {
    const withAll = questionParts({ ...base, readAll: true, personality: 'Cheerful lumbridge woodcutter.' });
    const withMentions = questionParts({ ...base, readAll: false });
    expect(withAll.system).toContain('<bot_guide>');
    expect(withAll.system).toContain('reads every message in this channel');
    expect(withAll.system).toContain('How to Play');
    expect(withMentions.system).toContain('@mentions');
    expect(withAll.system).toContain('Your personality (stay in character while keeping facts exact):');
    expect(withAll.system).toContain('Cheerful lumbridge woodcutter.');
    expect(withMentions.system).not.toContain('Your personality');
  });
});
