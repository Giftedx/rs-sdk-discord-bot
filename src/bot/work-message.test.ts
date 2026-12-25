import { describe, expect, test } from 'bun:test';
import { FULL_INVENTORY_TEXT, REVIEW_TEXT } from '../orchestrator/wakes';
import { continuationText } from '../shared/continuation';
import type { WakeKind } from '../shared/runtime';
import { rowDisplayText } from './work-message';

describe('rowDisplayText', () => {
  const step = continuationText({ rootId: 7, step: 2, maxSteps: 6, request: 'Fish 100 trout.\nThen cook them', lastSummary: 'I caught 40.' });

  test('players read their own words, and the step of a request that goes on', () => {
    expect(rowDisplayText({ wake: 'instruction', text: 'Fish 100 trout.\nThen cook them' })).toBe('Fish 100 trout.\nThen cook them');
    expect(rowDisplayText({ wake: 'continue', text: step })).toBe('Fish 100 trout.\nThen cook them (step 2 of 6)');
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
