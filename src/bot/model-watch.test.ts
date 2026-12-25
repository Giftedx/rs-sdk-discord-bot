import { describe, expect, test } from 'bun:test';
import Anthropic from '@anthropic-ai/sdk';
import { needsOperator, watchModelCalls } from './model-watch';

const params = { model: 'claude-haiku-5-5', max_tokens: 16, messages: [{ role: 'user' as const, content: 'hi' }] };
const ok = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };

// A real SDK client whose fetch never leaves the process. Each request takes the next reply.
function clientWith(replies: { status: number; body: unknown }[]): Anthropic {
  return new Anthropic({
    apiKey: 'x',
    fetch: (async () => {
      const r = replies.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    }) as never,
  });
}
const limit = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'You have reached your specified API usage limits.' } } };
const tooLong = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } } };

function recorder() {
  const calls: string[] = [];
  return { calls, hooks: { onAccountLimit: () => calls.push('limit'), onSetupError: () => calls.push('setup'), onSuccess: () => calls.push('ok') } };
}

describe('watchModelCalls', () => {
  test('reports an account limit and a later success on messages.create, and passes results and errors through', async () => {
    const { calls, hooks } = recorder();
    const client = watchModelCalls(clientWith([limit, { status: 200, body: ok }]), hooks);
    const err = await client.messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Anthropic.BadRequestError);
    const res = await client.messages.create(params, { maxRetries: 0 });
    expect(res.content.map(b => (b.type === 'text' ? b.text : b.type))).toEqual(['hello']);
    expect(calls).toEqual(['limit', 'ok']);
  });

  test('watches beta.messages.create too, and ignores other errors', async () => {
    const { calls, hooks } = recorder();
    const client = watchModelCalls(clientWith([tooLong, limit]), hooks);
    await client.beta.messages.create(params, { maxRetries: 0 }).catch(() => undefined);
    await client.beta.messages.create(params, { maxRetries: 0 }).catch(() => undefined);
    expect(calls).toEqual(['limit']);
  });

  test('a hook that throws does not change the result of the call', async () => {
    const client = watchModelCalls(clientWith([{ status: 200, body: ok }, limit]), {
      onAccountLimit: () => { throw new Error('hook'); },
      onSetupError: () => { throw new Error('hook'); },
      onSuccess: () => { throw new Error('hook'); },
    });
    expect((await client.messages.create(params, { maxRetries: 0 })).id).toBe('msg_1');
    expect(await client.messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e)).toBeInstanceOf(Anthropic.BadRequestError);
  });

  test('tells a refused key from an unknown model, names the model, and leaves an outage alone', async () => {
    const calls: string[] = [];
    const error = (status: number, type: string, message: string) => ({ status, body: { type: 'error', error: { type, message } } });
    const client = watchModelCalls(clientWith([
      error(401, 'authentication_error', 'invalid x-api-key'),
      error(403, 'permission_error', 'Your API key does not have permission to use the specified resource.'),
      error(404, 'not_found_error', 'model: claude-haiku-5-5'),
      error(403, 'permission_error', 'You have reached your specified API usage limits.'),
      error(529, 'overloaded_error', 'Overloaded'),
      tooLong,
      { status: 200, body: ok },
    ]), {
      onAccountLimit: () => { calls.push('limit'); },
      onSetupError: (problem, model) => { calls.push(`${problem}: ${model}`); },
      onSuccess: model => { calls.push(`ok: ${model}`); },
    });
    const errors: unknown[] = [];
    for (let i = 0; i < 7; i++) await client.messages.create(params, { maxRetries: 0 }).catch((e: unknown) => { errors.push(e); });
    expect(calls).toEqual(['key: claude-haiku-5-5', 'key: claude-haiku-5-5', 'model: claude-haiku-5-5', 'limit', 'ok: claude-haiku-5-5']);
    // For these the public text must not promise that the next try works.
    expect(errors.map(needsOperator)).toEqual([true, true, true, true, false, false]);
  });

  test('a call without any key is a key problem', async () => {
    const { calls, hooks } = recorder();
    const noKey = new Anthropic.CredentialsError('Could not resolve authentication method.');
    const client = watchModelCalls({ messages: { create: async () => { throw noKey; } } } as never, hooks);
    expect(await client.messages.create(params).catch((e: unknown) => e)).toBe(noKey);
    expect(calls).toEqual(['setup']);
    expect(needsOperator(noKey)).toBe(true);
    for (const other of [new Error('fetch failed'), null, undefined, 'x']) expect(needsOperator(other)).toBe(false);
  });

  test('a client without the methods passes through', () => {
    const fake = {} as Anthropic;
    expect(() => watchModelCalls(fake, recorder().hooks)).not.toThrow();
  });
});
