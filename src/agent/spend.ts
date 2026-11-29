// Records the API spend of each month in one JSON file, and refuses new work at the cap.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

// USD per 1M tokens: input, output, cache read, cache write (1.25 x input for 5m, 2 x input for 1h).
const PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01 },
  'claude-fable-5-2': { in: 8, out: 40, cacheRead: 0.2 },
  'claude-opus-4-6': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-opus-4-5': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-opus-4-1': { in: 15, out: 75, cacheRead: 1.5 },
  'claude-opus-4': { in: 15, out: 75, cacheRead: 1.5 },
  'claude-sonnet-4-6': { in: 3, out: 15, cacheRead: 0.3 },
  'claude-sonnet-4-5': { in: 3, out: 15, cacheRead: 0.3 },
  'claude-sonnet-4': { in: 3, out: 15, cacheRead: 0.3 },
  'claude-haiku-4-5': { in: 1, out: 5, cacheRead: 0.1 },
};
// A model that is not in the table counts at the highest price, so the cap still holds.
const FALLBACK = { in: 15, out: 75, cacheRead: 1.5 };

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null;
    ephemeral_1h_input_tokens?: number | null;
  } | null;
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

/** Breaks down 5m and 1h ephemeral cache creation tokens consistently with billing rules. */
export function cacheCreationTokens(u: UsageLike): { c5m: number; c1h: number } {
  const c1h = safeTokens(u.cache_creation?.ephemeral_1h_input_tokens);
  const c5mExplicit = safeTokens(u.cache_creation?.ephemeral_5m_input_tokens);
  const cTotal = safeTokens(u.cache_creation_input_tokens);
  const c5m = u.cache_creation ? Math.max(c5mExplicit, cTotal - c1h) : cTotal;
  return { c5m, c1h };
}

export function costUsd(model: string, u: UsageLike): number {
  const p = priceForModel(model);
  const input = safeTokens(u.input_tokens);
  const output = safeTokens(u.output_tokens);
  const cacheRead = safeTokens(u.cache_read_input_tokens);
  const { c5m, c1h } = cacheCreationTokens(u);
  return (
    input * p.in
    + output * p.out
    + cacheRead * p.cacheRead
    + c5m * p.in * 1.25
    + c1h * p.in * 2
  ) / 1_000_000;
}

const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

export interface SpendTrackerOptions {
  log?: (line: string) => void;
  onCorrupt?: (reason: string) => void;
}

export interface SpendTracker {
  add(model: string, usage: UsageLike): number;
  spentUsd(): number;
  capUsd: number;
  overCap(): boolean;
  corruptError?: () => string | null;
}

export function createSpendTracker(
  file: string,
  monthlyCapUsd: number,
  now: () => Date = () => new Date(),
  opts: SpendTrackerOptions = {},
): SpendTracker & { corruptError(): string | null } {
  let state = { month: monthKey(now()), usd: 0 };
  let corruptError: string | null = null;
  const recordCorrupt = (reason: string) => {
    corruptError = reason;
    (opts.log ?? console.warn)(`[spend] ${reason}`);
    opts.onCorrupt?.(reason);
  };
  if (existsSync(file)) {
    try {
      const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (
        v && typeof v === 'object'
        && 'month' in v && typeof v.month === 'string'
        && 'usd' in v && typeof v.usd === 'number' && Number.isFinite(v.usd) && v.usd >= 0
      ) {
        state = { month: v.month, usd: v.usd };
      } else {
        recordCorrupt(`corrupt spend file ${file}: invalid schema; resetting to $0`);
      }
    } catch (err) {
      recordCorrupt(`corrupt spend file ${file}: ${err instanceof Error ? err.message : String(err)}; resetting to $0`);
    }
  }
  const roll = () => { const m = monthKey(now()); if (state.month !== m) state = { month: m, usd: 0 }; };
  return {
    add(model: string, usage: UsageLike): number {
      roll();
      const c = costUsd(model, usage);
      if (!Number.isFinite(c) || c < 0) return 0;
      state.usd += c;
      const tmp = `${file}.tmp.${process.pid}`;
      try {
        writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
        renameSync(tmp, file);
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
        throw err;
      }
      return c;
    },
    spentUsd(): number { roll(); return state.usd; },
    capUsd: monthlyCapUsd,
    overCap(): boolean { roll(); return state.usd >= monthlyCapUsd; },
    corruptError: () => corruptError,
  };
}
