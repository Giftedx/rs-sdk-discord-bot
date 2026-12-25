import { describe, expect, test } from 'bun:test';
import { SLASH_COMMANDS } from './main';
import { askedSentence, BOT_LIMITS, offeredAction, offerReply, parseQuickAnswer, parseQuickAnswerRaw, questionParts, questionPrompt, resumeReply } from './answer';

test('only the final plain proposal is actionable and acceptance never drops a condition', () => {
  expect(offeredAction("The bank is nearby. Shall I bank 10 logs and stop?")).toBe('bank 10 logs and stop');
  for (const line of [
    'Shall I fish or cook?', 'Shall I fish? Shall I cook?', 'Shall I fish? Just ask.',
    'Shall I click <@123>?', 'Shall I **fish**?', 'Shall I read https://example.org?',
    'Shall I fish\nthen cook?', 'Shall I fish\u200b?', 'Shall I ' + 'a'.repeat(141) + '?',
  ]) expect(offeredAction(line)).toBeNull();
  for (const yes of ['yes', 'Yep!', 'go ahead', 'yes please', 'yes dumb ass', 'yes, please do it', 'yeah go for it', 'yes thanks', 'yup', 'ok thank you', 'yes do it thanks', 'sure thing']) expect(offerReply(yes)).toBe('accept');
  for (const other of ['yes?', 'yes but walk only', 'yes stop', 'sure if you bank first']) expect(offerReply(other)).toBe('clarify');
  expect(offerReply('no')).toBeNull();
  expect(offeredAction('Want me to walk to (3200, 3120)?')).toBe('walk to (3200, 3120)');
  for (const action of ['fish or cook', 'fish if safe', 'run **now**', 'click <@123>', 'fish?']) {
    expect(parseQuickAnswer(JSON.stringify({ answer: 'Ready.', action }))).toEqual({ text: 'Ready.', action: null });
  }
  expect(parseQuickAnswer('{"answer":"Shall I fish?","action":null}').action).toBeNull();
  expect(parseQuickAnswer('{"action":"drop the logs"}').action).toBeNull();
  expect(parseQuickAnswerRaw('').parsed).toBe(false);
  expect(parseQuickAnswerRaw('{"answer":"Slayer is active').parsed).toBe(false);
  expect(parseQuickAnswerRaw('{"action":"drop the logs"}').parsed).toBe(false);
  expect(parseQuickAnswerRaw('{"answer":"Slayer is active.","action":null}')).toEqual({
    result: { text: 'Slayer is active.', action: null },
    parsed: true,
  });
  expect(parseQuickAnswerRaw('{"answer":"Slayer is active.","action":null')).toEqual({
    result: { text: 'Slayer is active.', action: null },
    parsed: true,
  });
  expect(parseQuickAnswerRaw('Plain answer.')).toEqual({
    result: { text: 'Plain answer.', action: null },
    parsed: true,
  });
});

test('the words that take an earlier result further, with what the player adds', () => {
  for (const text of [
    'continue', 'Continue!', 'please continue', 'continue please', 'keep going please', 'go on', 'carry on.', 'try again', 'Try it again',
    'do it again', 'retry', 'yes, continue', 'ok go on', 'okay, please try again, thanks', 'yeah keep going',
  ]) expect([text, resumeReply(text)]).toEqual([text, { detail: null }]);
  expect(resumeReply('continue with the west gate.')).toEqual({ detail: 'the west gate.' });
  expect(resumeReply('Yes, go on with the west gate\nand do not fight, please')).toEqual({ detail: 'the west gate\nand do not fight, please' });
  // "Resume" ends the pause. A request with these words in it is a request.
  for (const text of ['resume', 'continue fishing', 'go on a quest', 'try again tomorrow', 'continue?', 'yes', 'go ahead', 'continue with', 'do it']) {
    expect([text, resumeReply(text)]).toEqual([text, null]);
  }
});

test('the question of a report is its last sentence with a question mark', () => {
  expect(askedSentence('I looked at both walls. Is it locked? The north door is.\nShould I pay 1.5k for the key?')).toBe('Should I pay 1.5k for the key?');
  expect(askedSentence('Which gate? Tell me the side.')).toBe('Which gate?');
  expect(askedSentence(' The door\nis locked. ')).toBe('The door is locked.');
});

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
    for (const { name } of SLASH_COMMANDS) expect(system).toContain(`/${name} (`);
  });

  const base = { status: '**Now:** nothing\n```\nSkills: Attack 36\n```', knowledge: '[knowledge/axes.md]\nNo axe needs a Woodcutting level.', history: [], author: 'alice', text: 'best axe?' };

  test('has the game rules, the best-item rule, the knowledge and the question in XML tags', () => {
    const { system, user } = questionParts(base);
    expect(system).toContain('not today\'s Old School RuneScape');
    expect(system).toContain('Members content and Slayer');
    expect(system).toContain('Members areas and Slayer');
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

  test('the guide tells the small model what a reply, /cancel, /stop and 🤖 do', () => {
    const { system } = questionParts(base);
    expect(system).toContain('as a reply to a message of a request ends only that request');
    expect(system).toContain('the reply of that player is the answer');
    expect(system).toContain('/cancel (takes back your newest request that waits or its next step');
    expect(system).toContain('/stop (ends the work that runs and every next step that waits, also for other players)');
    expect(system).toContain('its author can react 🤖 to it within 10 minutes');
  });
});
