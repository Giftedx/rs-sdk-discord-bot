import { describe, expect, test } from 'bun:test';
import { createQuestWatcher, isQuestCompleteMessage, MAX_QUESTS_PER_STATE, type QuestMessage } from './quest';

const sys = (text: string, tick: number, extra: Partial<QuestMessage> = {}): QuestMessage =>
  ({ type: 0, text, sender: '', tick, fromSelf: false, ...extra });

describe('isQuestCompleteMessage', () => {
  test('matches the two server texts, and not public chat or other system messages', () => {
    expect(isQuestCompleteMessage(sys('Congratulations! Quest complete!', 1))).toBe(true);
    expect(isQuestCompleteMessage(sys("Congratulations! You've helped a lonely troll find love. Quest complete!", 1))).toBe(true);
    expect(isQuestCompleteMessage(sys('Congratulations! Quest complete!', 1, { type: 2, sender: 'prankster' }))).toBe(false);
    expect(isQuestCompleteMessage(sys('Congratulations! Quest complete!', 1, { fromSelf: true }))).toBe(false);
    expect(isQuestCompleteMessage(sys('Quest complete! is what I will say', 1))).toBe(false);
    expect(isQuestCompleteMessage(sys('You catch some shrimps.', 1))).toBe(false);
  });
});

describe('createQuestWatcher', () => {
  test('the first state only sets the baseline, then each new message counts once', () => {
    const w = createQuestWatcher();
    const old = sys('Congratulations! Quest complete!', 10);
    expect(w.observe([old])).toBe(0);
    expect(w.observe([old])).toBe(0);
    const fresh = sys('Congratulations! Quest complete!', 20);
    expect(w.observe([old, fresh])).toBe(1);
    expect(w.observe([old, fresh, sys('You catch some shrimps.', 21)])).toBe(0);
  });

  test('an empty first state still sets a baseline, a reset starts again, and observation ids order messages', () => {
    const w = createQuestWatcher();
    expect(w.observe([])).toBe(0);
    expect(w.observe([sys('Congratulations! Quest complete!', 5, { observationId: 3 })])).toBe(1);
    w.reset();
    expect(w.observe([sys('Congratulations! Quest complete!', 5, { observationId: 3 })])).toBe(0);
  });

  test('a flood of quest messages in one state counts at most MAX_QUESTS_PER_STATE', () => {
    const w = createQuestWatcher();
    w.observe([]);
    const flood = Array.from({ length: 10 }, (_, i) => sys('Congratulations! Quest complete!', i + 1));
    expect(w.observe(flood)).toBe(MAX_QUESTS_PER_STATE);
  });
});
