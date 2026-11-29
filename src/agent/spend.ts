// Records the API spend of each month in one JSON file, and refuses new work at the cap.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

// USD per 1M tokens: input, output, cache read, cache write (1.25 x input).
const PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01 },
  'claude-fable-5-2': { in: 8, out: 40, cacheRead: 0.2 },
};
// A model that is not in the table counts at the highest price, so the cap still holds.
const FALLBACK = { in: 8, out: 40, cacheRead: 0.8 };

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function priceForModel(model: string): { in: number; out: number; cacheRead: number } {
  if (Object.hasOwn(PRICES, model)) return PRICES[model]!;
  let bestKey = '';
  for (const key of Object.keys(PRICES)) {
    if (model.startsWith(`${key}-`) && key.length > bestKey.length) bestKey = key;
  }
  return bestKey ? PRICES[bestKey]! : FALLBACK;
}

const safeTokens = (n: number | null | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;

export function costUsd(model: string, u: UsageLike): number {
  const p = priceForModel(model);
  const input = safeTokens(u.input_tokens);
  const output = safeTokens(u.output_tokens);
  const cacheRead = safeTokens(u.cache_read_input_tokens);
  const cacheWrite = safeTokens(u.cache_creation_input_tokens);
  return (input * p.in + output * p.out + cacheRead * p.cacheRead + cacheWrite * p.in * 1.25) / 1_000_000;
}

const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

export function createSpendTracker(file: string, monthlyCapUsd: number, now: () => Date = () => new Date()) {
  let state = { month: monthKey(now()), usd: 0 };
  if (existsSync(file)) {
    try {
      const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (
        v && typeof v === 'object'
        && 'month' in v && typeof v.month === 'string'
        && 'usd' in v && typeof v.usd === 'number' && Number.isFinite(v.usd) && v.usd >= 0
      ) {
        state = { month: v.month, usd: v.usd };
      }
    } catch { /* a broken file starts again at 0 */ }
  }
  const roll = () => { const m = monthKey(now()); if (state.month !== m) state = { month: m, usd: 0 }; };
  return {
    add(model: string, usage: UsageLike): number {
      roll();
      const c = costUsd(model, usage);
      if (!Number.isFinite(c) || c < 0) return 0;
      state.usd += c;
      const tmp = `${file}.tmp.${process.pid}`;
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, file);
      return c;
    },
    spentUsd(): number { roll(); return state.usd; },
    capUsd: monthlyCapUsd,
    overCap(): boolean { roll(); return state.usd >= monthlyCapUsd; },
  };
}

export type SpendTracker = ReturnType<typeof createSpendTracker>;
