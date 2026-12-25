import { describe, expect, test } from 'bun:test';
import Anthropic from '@anthropic-ai/sdk';
import { ACCOUNT_LIMIT_SUMMARY, isAccountLimitError, isTransientApiError, sanitizeApiErrorSummary, TurnTimeoutError, withTurnTimeout } from './api-errors';

// A real SDK client whose fetch never leaves the process and waits until the request is aborted.
const hangingClient = () => new Anthropic({
  apiKey: 'x',
  fetch: ((_url: unknown, init?: { signal?: AbortSignal | null }) => new Promise<Response>((_res, rej) =>
    init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')), { once: true }))) as never,
});
const params = { model: 'claude-opus-5-5', max_tokens: 16, messages: [{ role: 'user' as const, content: 'hi' }] };

describe('withTurnTimeout', () => {
  test('a model call past the per-turn time limit fails as a timeout, not as a user abort', async () => {
    const client = hangingClient();
    const err = await withTurnTimeout(new AbortController().signal, 20, s => client.beta.messages.create(params, { maxRetries: 0, signal: s }))
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TurnTimeoutError);
    expect((err as Error).cause).toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(isTransientApiError(err)).toBe(true);
    expect(sanitizeApiErrorSummary(err)).toBe('The AI request timed out. Please try again.');
  });

  test('a stop of the instruction during the call stays a user abort', async () => {
    const client = hangingClient();
    const ac = new AbortController();
    setTimeout(() => ac.abort('user'), 5);
    const err = await withTurnTimeout(ac.signal, 60_000, s => client.beta.messages.create(params, { maxRetries: 0, signal: s }))
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(err).not.toBeInstanceOf(TurnTimeoutError);
  });

  test('a call within the limit returns its result and other errors pass through', async () => {
    expect(await withTurnTimeout(new AbortController().signal, 60_000, async () => 'ok')).toBe('ok');
    const bad = Object.assign(new Error('invalid tool schema'), { status: 400 });
    expect(await withTurnTimeout(new AbortController().signal, 60_000, async () => { throw bad; }).catch((e: unknown) => e)).toBe(bad);
  });
});

// A real SDK client whose fetch answers every request with one fixed HTTP error.
const failingClient = (status: number, message: string) => new Anthropic({
  apiKey: 'x',
  fetch: (async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })) as never,
});

describe('isAccountLimitError', () => {
  test('the usage limit reply of the API is an account limit, not a transient error', async () => {
    const client = failingClient(400, 'You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.');
    const err = await client.messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(isAccountLimitError(err)).toBe(true);
    expect(isTransientApiError(err)).toBe(false);
    expect(sanitizeApiErrorSummary(err)).toBe(ACCOUNT_LIMIT_SUMMARY);
  });

  test('a low credit balance is an account limit', async () => {
    const err = await failingClient(400, 'Your credit balance is too low to access the Anthropic API.').messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(isAccountLimitError(err)).toBe(true);
  });

  test.each([[401, 'The AI service refused my key.'], [404, 'The AI service does not know the model in my settings.']])('a player reads who can end error %i', async (status, why) => {
    const err = await failingClient(status, 'x').messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(sanitizeApiErrorSummary(err)).toBe(`${why} The operator has to fix that first.`);
  });

  test('other rejected requests are not', async () => {
    const err = await failingClient(400, 'prompt is too long: 250000 tokens > 200000 maximum').messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(isAccountLimitError(err)).toBe(false);
    expect(sanitizeApiErrorSummary(err)).toBe('The AI request was rejected (invalid input or context limit).');
    expect(isAccountLimitError(new Error('You have reached your specified API usage limits'))).toBe(false);
  });

  test('H2: 402 credit limit is recognized as an account limit (non-transient)', () => {
    const err = new Error('HTTP 402: Your credit balance is too low');
    expect(isAccountLimitError(err)).toBe(true);
    expect(isTransientApiError(err)).toBe(false);
  });
});

describe('H2: transient connection and cause-chain errors', () => {
  test('APIConnectionError, socket/DNS codes (direct or on cause), and fetch/socket text are transient', () => {
    const connErr = Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' });
    expect(isTransientApiError(connErr)).toBe(true);

    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']) {
      expect(isTransientApiError(Object.assign(new Error('boom'), { code }))).toBe(true);
      expect(isTransientApiError(new Error('wrapped', { cause: Object.assign(new Error('inner'), { code }) }))).toBe(true);
    }

    expect(isTransientApiError(new Error('fetch failed'))).toBe(true);
    expect(isTransientApiError(new Error('socket hang up'))).toBe(true);
  });

  test('cause timeouts are recognized as timeouts', () => {
    const err = new Error('Request failed', { cause: Object.assign(new Error('timed out'), { name: 'TimeoutError' }) });
    expect(isTransientApiError(err)).toBe(true);
    expect(sanitizeApiErrorSummary(err)).toBe('The AI request timed out. Please try again.');
  });

  test('APIUserAbortError and AbortError are never transient', () => {
    expect(isTransientApiError(Object.assign(new Error('Request was aborted.'), { name: 'APIUserAbortError' }))).toBe(false);
    expect(isTransientApiError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false);
  });
});
