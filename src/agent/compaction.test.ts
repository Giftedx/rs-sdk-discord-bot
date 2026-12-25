import { describe, expect, test } from 'bun:test';
import { compactMessagesForOverflow, pruneOldToolResults, stripThinkingBlocks, textPruner } from './compaction';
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

describe('M1: thinking-aware pruning and overflow compaction', () => {
  test('compactMessagesForOverflow strips thinking blocks when they dominate context size', () => {
    const messages = history([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 't'.repeat(20_000), signature: 'sig-big' },
        { type: 'text', text: 'short reply' },
      ] },
      { role: 'user', content: 'next' },
    ]);
    expect(compactMessagesForOverflow(messages)).toBe(true);
    expect(messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'short reply' }] } as MessageParam);
  });

  test('pruneOldToolResults deducts thinkingChars once an edit occurs instead of over-omitting later turns', () => {
    const messages = history([
      { role: 'user', content: 'start' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'x'.repeat(50_000), signature: 'sig-1' },
        { type: 'tool_use', id: 't1', name: 'run_code', input: {} },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a'.repeat(5_000) }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'run_code', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'b'.repeat(5_000) }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'run_code', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: 'c'.repeat(5_000) }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't4', name: 'run_code', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't4', content: 'd'.repeat(1_000) }] },
    ]);
    // Total is 66k (> 60k trigger): first trim cuts t1 (~2.5k), deducting 50k thinking drops total well below 30k target,
    // so t2 must NOT be aggressively compacted down to OMITTED_TOOL_TEXT.
    expect(pruneOldToolResults(messages, 2, 30_000, 60_000)).toBe(true);
    const t2 = (messages[4]!.content as { content: string }[])[0]!.content;
    expect(t2).not.toBe('(older tool result omitted)');
    expect(t2.length).toBeGreaterThan(1_000);
  });
});

describe('textPruner', () => {
  const turn = (n: number, chars: number): MessageParam[] => history([
    { role: 'assistant', content: [{ type: 'tool_use', id: `t${n}`, name: 'run_code', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${n}`, content: 'r'.repeat(chars) }] },
  ]);
  const size = (messages: MessageParam[]) => JSON.stringify(messages).length;
  /** Adds turns of 10,000 characters until the pruner edits, and returns the size before the edit. */
  const untilEdit = (messages: MessageParam[], prune: () => boolean): number => {
    for (let n = 0; ; n++) {
      messages.push(...turn(n, 10_000));
      const before = size(messages);
      if (prune()) return before;
    }
  };

  test('the first edit comes at 60K, and the next one only 50K above what it left', () => {
    const messages = history([{ role: 'user', content: 'go' }]);
    const prune = textPruner(messages);
    expect(Math.round(untilEdit(messages, prune) / 10_000)).toBe(6);
    const left = size(messages);
    expect(untilEdit(messages, prune) - left).toBeGreaterThan(50_000);
    // Another run starts at the normal limit: nothing is kept between runs.
    const other = history([{ role: 'user', content: 'go' }]);
    expect(Math.round(untilEdit(other, textPruner(other)) / 10_000)).toBe(6);
  });

  test('a compaction after a context-limit error lowers the size that the next edit counts from', () => {
    const messages = history([{ role: 'user', content: 'x'.repeat(40_000) }]);
    const prune = textPruner(messages);
    untilEdit(messages, prune);
    const left = size(messages);
    expect(compactMessagesForOverflow(messages)).toBe(true);
    const compacted = size(messages);
    expect(compacted).toBeLessThan(left - 15_000);
    const next = untilEdit(messages, prune);
    expect(next).toBeGreaterThan(compacted + 50_000);
    expect(next).toBeLessThan(left + 50_000);
  });
});
