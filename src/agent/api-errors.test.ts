import { describe, expect, test } from 'bun:test';
import Anthropic from '@anthropic-ai/sdk';
import { isTransientApiError, sanitizeApiErrorSummary, TurnTimeoutError, withTurnTimeout } from './api-errors';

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
