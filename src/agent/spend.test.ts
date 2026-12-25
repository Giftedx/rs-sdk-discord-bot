import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheCreationTokens, costUsd, createSpendTracker, priceForModel, roughInputTokens } from './spend';

const u = { input_tokens: 1_000_000, output_tokens: 1_000_000 };

describe('costUsd', () => {
  test('the default models and Claude 4.x models have a price, and an unknown model counts at the highest price', () => {
    // u is a 1M-token prompt, so Claude Haiku 5.5 bills it on its long-prompt rate card: $0.50 + $2.50.
    expect(costUsd('claude-haiku-5-5', u)).toBeCloseTo(3);
    expect(costUsd('claude-sonnet-5-5', u)).toBeCloseTo(12);
    expect(costUsd('claude-opus-5-5', u)).toBeCloseTo(24);
    expect(costUsd('claude-sonnet-5-6', u)).toBeCloseTo(12);
    expect(costUsd('claude-opus-5-6', u)).toBeCloseTo(24);
    expect(costUsd('claude-opus-4-6', u)).toBeCloseTo(30);
    expect(costUsd('claude-sonnet-4-6-20260201', u)).toBeCloseTo(18);
    expect(costUsd('claude-haiku-4-5', u)).toBeCloseTo(6);
    expect(costUsd('some-new-model', u)).toBeCloseTo(90);
  });
  test('dated snapshot model IDs match their base model family pricing', () => {
    expect(costUsd('claude-haiku-5-5-20261101', u)).toBeCloseTo(3);
    expect(costUsd('claude-sonnet-5-5-20261015', u)).toBeCloseTo(12);
    expect(costUsd('claude-opus-5-5-20261120', u)).toBeCloseTo(24);
    expect(costUsd('claude-haiku-5-5-extra-2026', u)).toBeCloseTo(3);
    expect(costUsd('claude-haiku-9-9', u)).toBeCloseTo(90);
  });
  test('Claude Haiku 5.5 bills a prompt over 100K tokens on its long-prompt rate card', () => {
    // Up to 100K prompt tokens: $0.10 input, $0.50 output per MTok.
    expect(costUsd('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: 1_000_000 })).toBeCloseTo(0.01 + 0.5, 6);
    // Above 100K: $0.50 input, $2.50 output per MTok, for the whole prompt and the whole reply.
    expect(costUsd('claude-haiku-5-5', { input_tokens: 100_001, output_tokens: 1_000_000 })).toBeCloseTo(100_001 * 0.5 / 1e6 + 2.5, 6);
    // Cache reads and cache writes count toward the prompt length, and are billed at 0.1x, 1.25x (5m) and 2x (1h)
    // of the long-prompt input rate.
    expect(costUsd('claude-haiku-5-5', {
      input_tokens: 1_000,
      output_tokens: 1_000_000,
      cache_read_input_tokens: 200_000,
    })).toBeCloseTo(0.0005 + 2.5 + 0.01, 6);
    expect(costUsd('claude-haiku-5-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 400_000,
      cache_creation: { ephemeral_5m_input_tokens: 200_000, ephemeral_1h_input_tokens: 200_000 },
    })).toBeCloseTo(0.125 + 0.2, 6);
    // A short prompt with cache traffic stays on the standard card.
    expect(costUsd('claude-haiku-5-5', {
      input_tokens: 50_000,
      output_tokens: 0,
      cache_read_input_tokens: 50_000,
    })).toBeCloseTo(0.005 + 0.0005, 6);
    // A model with one rate card keeps it at any prompt length.
    expect(costUsd('claude-sonnet-5-5', { input_tokens: 500_000, output_tokens: 0 })).toBeCloseTo(1);
    expect(priceForModel('claude-haiku-5-5')).toEqual({ in: 0.1, out: 0.5, cacheRead: 0.01 });
    expect(priceForModel('claude-haiku-5-5', 100_001)).toEqual({ in: 0.5, out: 2.5, cacheRead: 0.05 });
  });

  test('cache reads and 5m/1h writes', () => {
    expect(costUsd('claude-sonnet-5-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    })).toBeCloseTo(0.1 + 2.5);

    // 1h cache creation is billed at 2x input; 5m cache creation at 1.25x input.
    expect(costUsd('claude-sonnet-5-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1_500_000,
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 500_000 },
    })).toBeCloseTo(4 + 1.25);

    expect(costUsd('claude-sonnet-5-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000 },
    })).toBeCloseTo(4);
  });
  test('surfaces corrupt spend JSON and cleans up .tmp on rename failure', () => {
    expect(costUsd('claude-sonnet-5-5', { input_tokens: Number.NaN, output_tokens: -5 })).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), 'spend-'));
    const f = join(dir, 'spend.json');
    const logs: string[] = [];
    const corruptEvents: string[] = [];
    writeFileSync(f, JSON.stringify({ month: '2026-11', usd: Number.NaN }));
    const tracker = createSpendTracker(f, 10, () => new Date('2026-11-15T00:00:00Z'), {
      log: l => logs.push(l),
      onCorrupt: r => corruptEvents.push(r),
    });
    expect(tracker.spentUsd()).toBe(0);
    expect(tracker.corruptError()).toContain('invalid schema');
    expect(corruptEvents.length).toBe(1);
    expect(logs.some(l => l.includes('corrupt spend file'))).toBe(true);
    tracker.add('claude-sonnet-5-5', { input_tokens: 1_000_000, output_tokens: 0 });
    expect(JSON.parse(readFileSync(f, 'utf8')).usd).toBeCloseTo(2);

    // Rename failure when target is a directory cleans up the temporary file.
    const badTarget = join(dir, 'spend-dir');
    mkdirSync(badTarget);
    const badTracker = createSpendTracker(badTarget, 10, () => new Date('2026-11-15T00:00:00Z'), { log: () => {} });
    expect(() => badTracker.add('claude-sonnet-5-5', { input_tokens: 1_000_000, output_tokens: 0 })).toThrow();
    expect(readdirSync(dir).some(name => name.includes('.tmp.'))).toBe(false);
    expect(existsSync(`${badTarget}.tmp.${process.pid}`)).toBe(false);
  });

  test('server-side fallback models have their list price, not the legacy Opus 4 price', () => {
    expect(costUsd('claude-sonnet-5', u)).toBeCloseTo(12);
    expect(costUsd('claude-opus-5', u)).toBeCloseTo(30);
    expect(costUsd('claude-opus-4-8', u)).toBeCloseTo(30);
    expect(costUsd('claude-opus-4-7', u)).toBeCloseTo(30);
    expect(costUsd('claude-fable-5-1', u)).toBeCloseTo(60);
    expect(costUsd('claude-fable-5', u)).toBeCloseTo(60);
    expect(costUsd('claude-opus-4-8-20261001', u)).toBeCloseTo(30);
    const read = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 };
    expect(costUsd('claude-sonnet-5', read)).toBeCloseTo(0.2);
    expect(costUsd('claude-opus-5', read)).toBeCloseTo(0.5);
    expect(costUsd('claude-opus-4-8', read)).toBeCloseTo(0.5);
    expect(costUsd('claude-fable-5-1', read)).toBeCloseTo(0.25);
    expect(costUsd('claude-fable-5', read)).toBeCloseTo(1);
  });

  test('a newer minor version of a family is not priced as the family base model', () => {
    // 'claude-sonnet-4-7' is not a snapshot of 'claude-sonnet-4': an unknown model counts at the highest price.
    expect(costUsd('claude-sonnet-4-7', u)).toBeCloseTo(90);
    expect(costUsd('claude-sonnet-5-7', u)).toBeCloseTo(90);
    expect(costUsd('claude-sonnet-4-5-20250929', u)).toBeCloseTo(18);
  });

  test('the rough input size counts the text of a request, and not the bytes of its images', () => {
    const text = { messages: [{ role: 'user', content: 'x'.repeat(40_000) }] };
    expect(roughInputTokens(text)).toBeGreaterThan(9_999);
    expect(roughInputTokens(text)).toBeLessThan(10_100);
    const frame = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'A'.repeat(400_000) } };
    expect(roughInputTokens({ messages: [{ role: 'user', content: [frame] }] })).toBeLessThan(100);
  });

  test('unknown model fallback uses the highest table price (15/75/1.5)', () => {
    expect(priceForModel('unknown-model-v99')).toEqual({ in: 15, out: 75, cacheRead: 1.5 });
    expect(cacheCreationTokens({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 300, cache_creation: { ephemeral_1h_input_tokens: 200 } })).toEqual({ c5m: 100, c1h: 200 });
  });
});
