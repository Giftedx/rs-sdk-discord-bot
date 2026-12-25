import { describe, expect, test } from 'bun:test';
import {
  CONTINUE_MIN_STEP_USD,
  continuationDecision, continuationPrefix, continuationText, parseContinuation, parseFinishStatus, type ContinuationChain,
} from './continuation';

const chain = (o: Partial<ContinuationChain> = {}): ContinuationChain => ({
  rootId: 287, step: 2, maxSteps: 6, request: 'go and complete 5 quests', lastSummary: 'Finished Cook\'s Assistant.', ...o,
});

const limits = { maxSteps: 6, maxUsd: 1.5 };
const base = {
  wake: 'instruction' as const, rowId: 287, rowText: 'go and complete 5 quests', stopReason: 'finished',
  status: 'more' as const, summary: 'Finished quest 1.', usedUsd: 0.3, limits, paused: false, overCap: false,
};

describe('continuation text', () => {
  test('round-trips the chain through the row text, with no spend in it', () => {
    const text = continuationText(chain());
    expect(text).toBe('Continue request #287 (step 2 of 6): go and complete 5 quests\nLast step: Finished Cook\'s Assistant.');
    expect(text).not.toContain('$');
    expect(text.startsWith(continuationPrefix(287))).toBe(true);
    expect(text.startsWith(continuationPrefix(28))).toBe(false);
    expect(parseContinuation(text)).toEqual(chain());
  });

  test('keeps line breaks and a fake separator in the request while bounding the summary', () => {
    const text = continuationText(chain({ request: 'a\nb\n\nLast step: x', lastSummary: `s\n${'y'.repeat(2_000)}` }));
    expect(text.split('\n')).toHaveLength(5);
    const back = parseContinuation(text)!;
    expect(back.request).toBe('a\nb\n\nLast step: x');
    expect(back.lastSummary.length).toBeLessThanOrEqual(600);
  });

  test('refuses text that is not a continuation', () => {
    expect(parseContinuation('go and complete 5 quests')).toBeNull();
    expect(parseContinuation('Continue request #x (step 1 of 6): a\nLast step: b')).toBeNull();
  });
});

describe('parseFinishStatus', () => {
  test('distinguishes unsuccessful attempts from missing or invalid completion evidence', () => {
    expect(parseFinishStatus('more')).toBe('more');
    expect(parseFinishStatus(' Blocked ')).toBe('blocked');
    expect(parseFinishStatus('done')).toBe('done');
    expect(parseFinishStatus('unsuccessful')).toBe('unsuccessful');
    expect(parseFinishStatus(undefined)).toBe('unverified');
    expect(parseFinishStatus('later')).toBe('unverified');
    expect(parseFinishStatus(3)).toBe('unverified');
  });
});

describe('continuationDecision', () => {
  test('a player instruction that ends with "more" queues step 1 with its request and summary', () => {
    expect(continuationDecision(base)).toEqual({
      next: { rootId: 287, step: 1, maxSteps: 6, request: 'go and complete 5 quests', lastSummary: 'Finished quest 1.' },
    });
  });

  test('a continuation carries the root and the request forward', () => {
    const d = continuationDecision({ ...base, wake: 'continue', rowId: 300, rowText: continuationText(chain()), summary: 'Quest 3 done.' });
    expect(d.next).toEqual({ rootId: 287, step: 3, maxSteps: 6, request: 'go and complete 5 quests', lastSummary: 'Quest 3 done.' });
  });

  test('"done", "blocked", a missing status and any end other than finish queue nothing and say nothing', () => {
    for (const o of [{ status: 'done' as const }, { status: 'blocked' as const }, { status: undefined }, { stopReason: 'aborted' }, { stopReason: 'turn_cap' }, { stopReason: 'month_cap' }]) {
      expect(continuationDecision({ ...base, ...o })).toEqual({ next: null, why: null });
    }
  });

  test('other wakes never continue', () => {
    for (const wake of ['timer', 'trigger', 'trigger_urgent', 'review', 'autopilot'] as const) {
      expect(continuationDecision({ ...base, wake })).toEqual({ next: null, why: null });
    }
    expect(continuationDecision({ ...base, wake: 'continue', rowText: 'not a chain' })).toEqual({ next: null, why: null });
  });

  test('the step limit, the dollar limit, a pause and the monthly cap end the chain with a reason', () => {
    expect(continuationDecision({ ...base, limits: { maxSteps: 0, maxUsd: 1.5 } })).toEqual({ next: null, why: 'continuing is off' });
    expect(continuationDecision({ ...base, wake: 'continue', rowText: continuationText(chain({ step: 6 })) }))
      .toEqual({ next: null, why: 'the limit of 6 steps for one request is reached' });
    expect(continuationDecision({ ...base, usedUsd: 1.5 })).toEqual({ next: null, why: 'the request used its spend limit' });
    // A step needs CONTINUE_MIN_STEP_USD of headroom: less would stop at its first model call.
    expect(CONTINUE_MIN_STEP_USD).toBe(0.1);
    expect(continuationDecision({ ...base, usedUsd: 1.41 })).toEqual({ next: null, why: 'the request used its spend limit' });
    expect(continuationDecision({ ...base, usedUsd: 1.39 }).next).not.toBeNull();
    expect(continuationDecision({ ...base, paused: true })).toEqual({ next: null, why: 'the bot is paused' });
    expect(continuationDecision({ ...base, overCap: true })).toEqual({ next: null, why: 'the monthly spend cap is reached' });
  });

  test('a limit lowered since the chain started applies at once', () => {
    const d = continuationDecision({ ...base, wake: 'continue', rowText: continuationText(chain({ step: 3, maxSteps: 6 })), limits: { maxSteps: 3, maxUsd: 1.5 } });
    expect(d).toEqual({ next: null, why: 'the limit of 3 steps for one request is reached' });
  });
});
