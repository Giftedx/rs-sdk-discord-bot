import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { costUsd, createSpendTracker } from './spend';

const u = { input_tokens: 1_000_000, output_tokens: 1_000_000 };

describe('costUsd', () => {
  test('the default models have a price, and an unknown model counts at the highest price', () => {
    expect(costUsd('claude-haiku-5-5', u)).toBeCloseTo(0.6);
    expect(costUsd('claude-sonnet-5-5', u)).toBeCloseTo(12);
    expect(costUsd('claude-opus-5-5', u)).toBeCloseTo(24);
    expect(costUsd('some-new-model', u)).toBeCloseTo(48);
  });
  test('dated snapshot model IDs match their base model family pricing', () => {
    expect(costUsd('claude-haiku-5-5-20261101', u)).toBeCloseTo(0.6);
    expect(costUsd('claude-sonnet-5-5-20261015', u)).toBeCloseTo(12);
    expect(costUsd('claude-opus-5-5-20261120', u)).toBeCloseTo(24);
    expect(costUsd('claude-haiku-5-5-extra-2026', u)).toBeCloseTo(0.6);
    expect(costUsd('claude-haiku-9-9', u)).toBeCloseTo(48);
  });
  test('cache reads and writes', () => {
    expect(costUsd('claude-sonnet-5-5', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(0.1 + 2.5);
  });
  test('ignores non-finite or negative token counts and corrupted spend JSON', () => {
    expect(costUsd('claude-sonnet-5-5', { input_tokens: Number.NaN, output_tokens: -5 })).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), 'spend-'));
    const f = join(dir, 'spend.json');
    writeFileSync(f, JSON.stringify({ month: '2026-11', usd: Number.NaN }));
    const tracker = createSpendTracker(f, 10, () => new Date('2026-11-15T00:00:00Z'));
    expect(tracker.spentUsd()).toBe(0);
    tracker.add('claude-sonnet-5-5', { input_tokens: 1_000_000, output_tokens: 0 });
    expect(JSON.parse(readFileSync(f, 'utf8')).usd).toBeCloseTo(2);
  });
});
