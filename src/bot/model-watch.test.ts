import { describe, expect, test } from 'bun:test';
import Anthropic from '@anthropic-ai/sdk';
import { watchModelCalls } from './model-watch';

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
  return { calls, hooks: { onAccountLimit: () => calls.push('limit'), onSuccess: () => calls.push('ok') } };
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
      onSuccess: () => { throw new Error('hook'); },
    });
    expect((await client.messages.create(params, { maxRetries: 0 })).id).toBe('msg_1');
    expect(await client.messages.create(params, { maxRetries: 0 }).catch((e: unknown) => e)).toBeInstanceOf(Anthropic.BadRequestError);
  });

  test('a client without the methods passes through', () => {
    const fake = {} as Anthropic;
    expect(() => watchModelCalls(fake, recorder().hooks)).not.toThrow();
  });
});
