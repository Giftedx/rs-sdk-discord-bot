import { describe, expect, test } from 'bun:test';
import { FULL_INVENTORY_TEXT, REVIEW_TEXT } from '../orchestrator/wakes';
import { CLARIFICATION, continuationText } from '../shared/continuation';
import type { WakeKind } from '../shared/runtime';
import { openDb } from '../orchestrator/db';
import { CALL_AFTER_MS, callPlayer, rowDisplayText } from './work-message';

describe('rowDisplayText', () => {
  const step = continuationText({ rootId: 7, step: 2, maxSteps: 6, request: 'Fish 100 trout.\nThen cook them', lastSummary: 'I caught 40.' });

  test('players read their own words, and the step of a request that goes on', () => {
    expect(rowDisplayText({ wake: 'instruction', text: 'Fish 100 trout.\nThen cook them' })).toBe('Fish 100 trout.\nThen cook them');
    expect(rowDisplayText({ wake: 'continue', text: step })).toBe('Fish 100 trout.\nThen cook them (step 2 of 6)');
    expect(rowDisplayText({ wake: 'instruction', text: `get inside${CLARIFICATION}the west gate${CLARIFICATION}yes` })).toBe('get inside (answer: the west gate) (answer: yes)');
  });

  test('a row that the bot queued for itself shows its first line, and none of the orders for the AI', () => {
    const rows: [WakeKind, string, string][] = [
      ['trigger', FULL_INVENTORY_TEXT, 'Our backpack is full. I make room.'],
      ['trigger_urgent', 'We died. I see where we are.\nThe account died (HP 0).', 'We died. I see where we are.'],
      ['review', REVIEW_TEXT, 'I tidy my notes.'],
      ['timer', 'Look at the furnace\nUse run_script smelt-bars', 'Look at the furnace'],
      ['autopilot', 'Our goal: 500 sharks\nAutopilot run of shark-combo: 500 sharks — 340/500 (68%)', 'Our goal: 500 sharks'],
      // Also when nobody can read the step.
      ['continue', 'Continue the last request\nLast step: I caught 40.', 'Continue the last request'],
    ];
    for (const [wake, text, shown] of rows) expect(rowDisplayText({ wake, text })).toBe(shown);
  });
});

describe('callPlayer', () => {
  const message = { content: '**Done** (from alice): chop some trees\nHello <\u200b@999999999999999999>', allowedMentions: { parse: [] } };
  const asked = (o: { ago?: number; userId?: string; messageId?: string }) => {
    const db = openDb(':memory:');
    const id = db.enqueueInstruction('main', 'alice', 'chop some trees', 'instruction', o.userId ? { userId: o.userId } : {});
    if (o.messageId) db.setMessageId(id, o.messageId);
    db.raw.query('UPDATE instructions SET created_at = ? WHERE id = ?').run(Date.now() - (o.ago ?? CALL_AFTER_MS), id);
    const call = callPlayer({ db }, id, message);
    db.close();
    return call;
  };
  const user = '223456789012345678';

  test('answers the message of the player, and calls nobody else', () => {
    expect(asked({ userId: user, messageId: 'm1' })).toEqual({ ...message, reply: { messageReference: 'm1', failIfNotExists: false }, allowedMentions: { parse: [], repliedUser: true } });
  });

  test('names the player of a request that has no message, by the ID that Discord gave', () => {
    expect(asked({ userId: user })).toEqual({ content: `${message.content}\n-# <@${user}>`, allowedMentions: { users: [user] } });
    for (const userId of [undefined, 'u1', '1> <@&5']) expect(asked({ userId })).toBeNull();
  });

  test('calls nobody while the player can still look at "Working on"', () => {
    expect(asked({ ago: CALL_AFTER_MS - 5_000, userId: user, messageId: 'm1' })).toBeNull();
  });
});
