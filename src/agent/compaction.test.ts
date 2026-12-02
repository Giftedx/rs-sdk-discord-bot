import { describe, expect, test } from 'bun:test';
import { stripThinkingBlocks } from './compaction';
import type { MessageParam } from './types';

const history = (messages: unknown[]): MessageParam[] => messages as MessageParam[];

describe('stripThinkingBlocks', () => {
  test('removes an assistant message that held only thinking blocks, and keeps the turns around it', () => {
    const messages = history([
      { role: 'user', content: 'chop a tree' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'sig1' },
        { type: 'redacted_thinking', data: 'red1' },
      ] },
      { role: 'user', content: [{ type: 'text', text: 'go on' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ]);
    expect(stripThinkingBlocks(messages)).toBe(true);
    expect(messages).toEqual(history([
      { role: 'user', content: 'chop a tree' },
      { role: 'user', content: [{ type: 'text', text: 'go on' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ]));
  });

  test('keeps a fallback block in place among the text and tool_use blocks it leaves', () => {
    const fallback = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal' } };
    const messages = history([
      { role: 'user', content: 'mine a rock' },
      { role: 'assistant', content: [
        { type: 'text', text: 'Mining.' },
        fallback,
        { type: 'thinking', thinking: '', signature: 'sig2' },
        { type: 'tool_use', id: 'tu1', name: 'run_code', input: { code: 'await bot.mineRock();' } },
        { type: 'redacted_thinking', data: 'red2' },
      ] },
    ]);
    expect(stripThinkingBlocks(messages)).toBe(true);
    expect(messages[1]).toEqual({ role: 'assistant', content: [
      { type: 'text', text: 'Mining.' },
      fallback,
      { type: 'tool_use', id: 'tu1', name: 'run_code', input: { code: 'await bot.mineRock();' } },
    ] } as MessageParam);
  });

  test('a history without thinking blocks is left as it is', () => {
    const messages = history([
      { role: 'user', content: 'look around' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'look', input: {} }] },
    ]);
    const before = structuredClone(messages);
    expect(stripThinkingBlocks(messages)).toBe(false);
    expect(messages).toEqual(before);
  });
});
