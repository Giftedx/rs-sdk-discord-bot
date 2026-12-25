// Records the API spend of each month in one JSON file, and refuses new work at the cap.
import { existsSync, readFileSync } from 'node:fs';
import { errText, writeAtomic } from '../shared/runtime';

/** USD per 1M tokens: input, output, cache read, cache write (1.25 x input for 5m, 2 x input for 1h). */
interface Rates { in: number; out: number; cacheRead: number }

interface ModelPrice extends Rates {
  /**
   * A second rate card for a prompt longer than `aboveTokens`. The prompt length counts input,
   * cache reads and cache writes, and the card prices the whole request, reply included.
   */
  longPrompt?: Rates & { aboveTokens: number };
}

const PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-6': { in: 4, out: 20, cacheRead: 0.2 },
  'claude-sonnet-5-6': { in: 2, out: 10, cacheRead: 0.1 },
  'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01, longPrompt: { aboveTokens: 100_000, in: 0.5, out: 2.5, cacheRead: 0.05 } },
  'claude-fable-5-2': { in: 8, out: 40, cacheRead: 0.2 },
  // Server-side fallback targets (`fallbacks: 'default'`) and older models an operator may set.
  'claude-fable-5-1': { in: 10, out: 50, cacheRead: 0.25 },
  'claude-fable-5': { in: 10, out: 50, cacheRead: 1 },
  'claude-opus-5': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-sonnet-5': { in: 2, out: 10, cacheRead: 0.2 },
  'claude-opus-4-8': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-opus-4-7': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-opus-4-6': { in: 5, out: 25, cacheRead: 0.5 },
  // Deprecated in Anthropic SDK 1.13.0 (EOL 2027-01-22); retained for explicit overrides and historical rows.
  'claude-opus-4-5': { in: 5, out: 25, cacheRead: 0.5 },
  'claude-opus-4-1': { in: 15, out: 75, cacheRead: 1.5 },
  'claude-opus-4': { in: 15, out: 75, cacheRead: 1.5 },
  'claude-sonnet-4-6': { in: 3, out: 15, cacheRead: 0.3 },
  'claude-sonnet-4-5': { in: 3, out: 15, cacheRead: 0.3 },
  'claude-sonnet-4': { in: 3, out: 15, cacheRead: 0.3 },
  'claude-haiku-4-5': { in: 1, out: 5, cacheRead: 0.1 },
};
// A model that is not in the table counts at the highest price, so the cap still holds.
const FALLBACK: ModelPrice = { in: 15, out: 75, cacheRead: 1.5 };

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

function modelPrice(model: string): ModelPrice {
  if (Object.hasOwn(PRICES, model)) return PRICES[model]!;
  let bestKey = '';
  for (const key of Object.keys(PRICES)) {
    if (!model.startsWith(`${key}-`) || key.length <= bestKey.length) continue;
    if (/^\d{1,2}(?:-|$)/.test(model.slice(key.length + 1))) continue;
    bestKey = key;
  }
  return bestKey ? PRICES[bestKey]! : FALLBACK;
}

/**
 * The rate card of a model ID for a prompt of `promptTokens` (input + cache reads + cache writes).
 * A suffix after a known ID (a dated snapshot such as `-20261015`) keeps that price, but a version
 * number is a different model: `claude-opus-4-8` is not `claude-opus-4`.
 */
export function priceForModel(model: string, promptTokens = 0): Rates {
  const p = modelPrice(model);
  const card = p.longPrompt && promptTokens > p.longPrompt.aboveTokens ? p.longPrompt : p;
  return { in: card.in, out: card.out, cacheRead: card.cacheRead };
}

/** One attempt of a server-side fallback request (an entry of `usage.iterations`). */
export interface UsageIterationLike extends UsageLike {
  type: string;
  model?: string | null;
}

/** The usage of one response; `iterations` is set when the request ran attempts on more than one model. */
export interface ResponseUsageLike extends UsageLike {
  iterations?: readonly UsageIterationLike[] | null;
}

/**
 * The billed attempts of one response, each with the model that ran it. `usage.iterations` is the
 * per-attempt record (top-level usage covers only the attempt that produced the message): an entry
 * that names its model counts at that model, a `fallback_message` entry at the model that served the
 * response, and any other entry at the requested model. Without iterations, the top-level usage
 * counts at the served model.
 */
export function usageAttempts(requestedModel: string, servedModel: string, usage: ResponseUsageLike): { model: string; usage: UsageLike }[] {
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
  if (iterations.length === 0) return [{ model: servedModel, usage }];
  return iterations.map(it => ({
    model: typeof it.model === 'string' && it.model
      ? it.model
      : it.type === 'fallback_message' ? servedModel : requestedModel,
    usage: it,
  }));
}

export const safeTokens = (n: number | null | undefined): number =>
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
  const input = safeTokens(u.input_tokens);
  const output = safeTokens(u.output_tokens);
  const cacheRead = safeTokens(u.cache_read_input_tokens);
  const { c5m, c1h } = cacheCreationTokens(u);
  const p = priceForModel(model, input + cacheRead + c5m + c1h);
  return (
    input * p.in
    + output * p.out
    + cacheRead * p.cacheRead
    + c5m * p.in * 1.25
    + c1h * p.in * 2
  ) / 1_000_000;
}

/** A rough count of the input tokens of a call that gave no usage back: one for four characters, without the bytes of images. */
export const roughInputTokens = (params: unknown): number =>
  Math.round(JSON.stringify(params, (key, value: unknown) => (key === 'data' ? undefined : value)).length / 4);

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
      recordCorrupt(`corrupt spend file ${file}: ${errText(err)}; resetting to $0`);
    }
  }
  const roll = () => { const m = monthKey(now()); if (state.month !== m) state = { month: m, usd: 0 }; };
  return {
    add(model: string, usage: UsageLike): number {
      roll();
      const c = costUsd(model, usage);
      if (!Number.isFinite(c) || c < 0) return 0;
      state.usd += c;
      writeAtomic(file, JSON.stringify(state));
      return c;
    },
    spentUsd(): number { roll(); return state.usd; },
    capUsd: monthlyCapUsd,
    overCap(): boolean { roll(); return state.usd >= monthlyCapUsd; },
    corruptError: () => corruptError,
  };
}
