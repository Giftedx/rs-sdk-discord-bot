// Classification, Retry-After parsing, backoff sleep, and safe error summaries for Anthropic API calls.

export const MAX_TRANSIENT_RETRIES = 3;
export const TRANSIENT_BASE_MS = 500;
export const MAX_RETRY_AFTER_MS = 30_000;
/** Retries after a model call hit the per-turn time limit: each try can use the whole limit (minutes). */
export const MAX_TURN_TIMEOUT_RETRIES = 1;
export const MONTH_CAP_SUMMARY = 'The monthly spend cap is reached. I stopped.';

/** A model call ran past the per-turn time limit of its caller. The instruction itself was not stopped. */
export class TurnTimeoutError extends Error {
  override name = 'TurnTimeoutError';
  constructor(limitMs?: number, options?: ErrorOptions) {
    const after = limitMs === undefined ? '' : ` after ${Math.round(limitMs / 1000)} s`;
    super(`The model call timed out${after} (per-turn time limit).`, options);
  }
}

/**
 * The per-turn timeout as an error, or null. The SDK reports every aborted request signal as
 * APIUserAbortError ('Request was aborted.', no cause), so call this only after checking that the
 * instruction signal is not aborted: an abort then came from the per-turn time limit.
 */
export function turnTimeoutOf(err: unknown): TurnTimeoutError | null {
  if (err instanceof TurnTimeoutError) return err;
  if (err instanceof Error && err.name === 'APIUserAbortError') return new TurnTimeoutError(undefined, { cause: err });
  return null;
}

/**
 * Runs one model call under a per-turn time limit. When the limit fires and `signal` (the
 * instruction) is live, the call fails with TurnTimeoutError, which the agent loop retries as a
 * timeout. A stop of the instruction fails with the SDK's own abort error, as before.
 */
export async function withTurnTimeout<T>(signal: AbortSignal, limitMs: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = AbortSignal.timeout(limitMs);
  try {
    return await call(AbortSignal.any([signal, limit]));
  } catch (err) {
    if (limit.aborted && !signal.aborted) throw new TurnTimeoutError(limitMs, { cause: err });
    throw err;
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const nested = (err as { error?: { message?: unknown; error?: { message?: unknown } } }).error;
    const extra = typeof nested?.error?.message === 'string'
      ? nested.error.message
      : typeof nested?.message === 'string' ? nested.message : '';
    return extra ? `${err.message} ${extra}` : err.message;
  }
  return String(err);
}

function extractApiStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && Number.isFinite(status)) return status;
  const msg = errorText(err);
  const m = /\b(400|401|402|403|429|500|502|503|504|529)\b/.exec(msg);
  return m ? Number(m[1]) : null;
}

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

function errorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function errorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    if (chain.includes(cur)) break;
    chain.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  return chain;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  for (const node of errorChain(err)) {
    const name = (node as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'APIConnectionTimeoutError' || name === 'TurnTimeoutError') return true;
    const code = errorCode(node);
    if (code !== null && TIMEOUT_CODES.has(code)) return true;
    if (node instanceof Error && name !== 'AbortError' && /\btimed?\s*out\b/i.test(node.message)) return true;
  }
  return false;
}

export function isMonthlySpendCapError(err: unknown): boolean {
  return /\bmonthly spend cap reached\b/i.test(errorText(err));
}

/**
 * The API account refused the call because of its own spend or credit limit, which the operator
 * sets in the provider console. No retry helps until the operator changes that limit.
 */
export function isAccountLimitError(err: unknown): boolean {
  const status = extractApiStatus(err);
  if (status !== 400 && status !== 402 && status !== 403) return false;
  return /reached your specified API usage limits|credit balance is too low/i.test(errorText(err));
}

export const ACCOUNT_LIMIT_SUMMARY = 'The AI API key has reached its usage or credit limit. The operator must raise it.';

export function isPromptTooLongError(err: unknown): boolean {
  return extractApiStatus(err) === 400 && /prompt is too long|context.*length|too many tokens/i.test(errorText(err));
}

export function parseRetryAfterMs(err: unknown, nowMs: number): number | null {
  if (!err || typeof err !== 'object') return null;
  const headers = (err as { headers?: { get?: (k: string) => unknown } | Record<string, unknown> }).headers;
  if (!headers) return null;
  const raw = typeof (headers as { get?: unknown }).get === 'function'
    ? (headers as { get(k: string): unknown }).get('retry-after')
    : (headers as Record<string, unknown>)['retry-after'] ?? (headers as Record<string, unknown>)['Retry-After'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(Number(trimmed) * 1000);
    return Number.isFinite(ms) ? Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS) : null;
  }
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return null;
  return Math.min(Math.max(0, ts - nowMs), MAX_RETRY_AFTER_MS);
}

export function isTransientApiError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'APIUserAbortError' || name === 'AbortError') return false;
  }
  if (isAccountLimitError(err)) return false;
  if (isTimeoutError(err)) return true;
  const status = extractApiStatus(err);
  if (status === 429 || status === 529 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'APIConnectionError') return true;
    for (const node of errorChain(err)) {
      const code = errorCode(node);
      if (code !== null && NETWORK_CODES.has(code)) return true;
    }
    const type = (err as { error?: { type?: unknown } }).error?.type;
    if (type === 'rate_limit_error' || type === 'overloaded_error' || type === 'api_error') return true;
  }
  return /\b(rate[_\s-]?limit|overloaded|fetch failed|socket hang up)\b/i.test(errorText(err));
}

export function sanitizeApiErrorSummary(err: unknown): string {
  if (isTimeoutError(err)) return 'The AI request timed out. Please try again.';
  if (isAccountLimitError(err)) return ACCOUNT_LIMIT_SUMMARY;
  const status = extractApiStatus(err);
  if (status === 429) return 'The AI service is temporarily rate-limited. Please try again shortly.';
  if (status === 529) return 'The AI service is temporarily overloaded. Please try again shortly.';
  if (status === 401 || status === 403) return 'The AI service refused my key. The operator has to fix that first.';
  if (status === 404) return 'The AI service does not know the model in my settings. The operator has to fix that first.';
  if (status === 400) return 'The AI request was rejected (invalid input or context limit).';
  if (status !== null && status >= 500) return 'The AI service had a temporary server error. Please try again.';
  return 'The AI call failed due to an unexpected error.';
}

export const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    if (signal.aborted || ms <= 0) { resolve(); return; }
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
