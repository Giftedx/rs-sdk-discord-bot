// Context window pruning and overflow compaction for agent conversation messages.
import type { MessageParam } from './types';

const MAX_LOOK_IMAGES = 2;
const MAX_OLD_TEXT_CHARS = 4_000;
const COMPACT_OLD_TEXT_CHARS = 400;
const OMITTED_TOOL_TEXT = '(older tool result omitted)';
const KEEP_TOOL_TURNS = 2;
const MAX_TOTAL_TOOL_CHARS = 60_000;
const PRUNE_TARGET_TOOL_CHARS = 30_000;
const COMPACT_TOOL_INPUT_CHARS = 500;

/** Replaces image blocks older than the newest `keep` screenshots in prior tool_result turns to bound context growth. */
export function pruneOldImages(messages: MessageParam[], keep = MAX_LOOK_IMAGES): void {
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const block = m.content[j] as { type?: unknown; content?: unknown };
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      for (let k = block.content.length - 1; k >= 0; k--) {
        const part = block.content[k] as { type?: unknown };
        if (part.type !== 'image') continue;
        if (kept < keep) kept++;
        else block.content[k] = { type: 'text', text: '(older screenshot omitted)' };
      }
    }
  }
}

const trimToolText = (s: string, maxChars = MAX_OLD_TEXT_CHARS, head = 1_500, tail = 1_000): string =>
  s.length <= maxChars
    ? s
    : `${s.slice(0, head).toWellFormed()}\n[... ${s.length - head - tail} characters trimmed from earlier turn ...]\n${s.slice(-tail).toWellFormed()}`;

function assistantMessageChars(msg: MessageParam): number {
  if (msg.role !== 'assistant') return 0;
  if (typeof msg.content === 'string') return msg.content.length;
  if (!Array.isArray(msg.content)) return 0;
  let total = 0;
  for (const raw of msg.content) {
    const block = raw as { type?: unknown; input?: unknown; text?: unknown; thinking?: unknown };
    if (block.type === 'tool_use' && block.input && typeof block.input === 'object') {
      try {
        total += JSON.stringify(block.input).length;
      } catch { /* ignore */ }
    } else if (block.type === 'text' && typeof block.text === 'string') {
      total += block.text.length;
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      total += block.thinking.length;
    }
  }
  return total;
}

function toolContextChars(messages: MessageParam[]): number {
  let total = 0;
  for (const m of messages) {
    if (m.role === 'assistant') {
      total += assistantMessageChars(m);
      continue;
    }
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') {
      total += m.content.length;
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      const block = raw as { type?: unknown; content?: unknown; text?: unknown };
      if (block.type === 'text' && typeof block.text === 'string') {
        total += block.text.length;
      } else if (block.type === 'tool_result') {
        if (typeof block.content === 'string') {
          total += block.content.length;
        } else if (Array.isArray(block.content)) {
          for (const item of block.content) {
            const part = item as { type?: unknown; text?: unknown };
            if (part.type === 'text' && typeof part.text === 'string') total += part.text.length;
          }
        }
      }
    }
  }
  return total;
}

function rewriteToolResultTexts(messages: MessageParam[], indices: number[], mapText: (s: string) => string | null): void {
  for (const idx of indices) {
    const m = messages[idx]!;
    if (!Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      const block = raw as { type?: unknown; content?: unknown };
      if (block.type !== 'tool_result') continue;
      if (typeof block.content === 'string') {
        const next = mapText(block.content);
        if (next === null) return;
        block.content = next;
      } else if (Array.isArray(block.content)) {
        for (const item of block.content) {
          const part = item as { type?: unknown; text?: unknown };
          if (part.type === 'text' && typeof part.text === 'string') {
            const next = mapText(part.text);
            if (next === null) return;
            part.text = next;
          }
        }
      }
    }
  }
}

function compactAssistantToolInputs(
  messages: MessageParam[],
  indices: number[],
  shouldStop: () => boolean,
  onDelta: (saved: number) => void,
): void {
  for (const idx of indices) {
    const m = messages[idx]!;
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      if (shouldStop()) return;
      const block = raw as { type?: unknown; input?: unknown };
      if (block.type !== 'tool_use' || !block.input || typeof block.input !== 'object' || Array.isArray(block.input)) continue;
      const inputObj = block.input as Record<string, unknown>;
      let mutated = false;
      const nextInput: Record<string, unknown> = { ...inputObj };
      for (const [k, v] of Object.entries(inputObj)) {
        if (typeof v === 'string' && v.length > COMPACT_TOOL_INPUT_CHARS) {
          const compacted = trimToolText(v, COMPACT_OLD_TEXT_CHARS, 150, 100);
          onDelta(v.length - compacted.length);
          nextInput[k] = compacted;
          mutated = true;
        }
      }
      if (mutated) block.input = nextInput;
    }
  }
}

/**
 * Hysteresis context pruner: triggers when tool_result + assistant tool_use input text exceeds
 * `triggerChars` (60K) and compacts older turns down to `targetChars` (30K) in one pass so
 * subsequent turns stay prompt-cache-warm.
 */
export function pruneOldToolResults(
  messages: MessageParam[],
  keepTurns = KEEP_TOOL_TURNS,
  targetChars = PRUNE_TARGET_TOOL_CHARS,
  triggerChars = MAX_TOTAL_TOOL_CHARS,
): void {
  let total = toolContextChars(messages);
  if (total <= triggerChars) return;

  const userTurnIndices: number[] = [];
  const assistantTurnIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'user' && Array.isArray(m.content) && m.content.some(b => (b as { type?: unknown }).type === 'tool_result')) {
      userTurnIndices.push(i);
    } else if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => (b as { type?: unknown }).type === 'tool_use')) {
      assistantTurnIndices.push(i);
    }
  }
  const keep = Math.max(0, keepTurns);
  const oldUserIndices = userTurnIndices.slice(0, Math.max(0, userTurnIndices.length - keep));
  const oldAssistantIndices = assistantTurnIndices.slice(0, Math.max(0, assistantTurnIndices.length - keep));

  if (oldUserIndices.length > 0) {
    const compactPass = (transform: (s: string) => string, stopWhenUnderBudget: boolean) => {
      rewriteToolResultTexts(messages, oldUserIndices, s => {
        if (stopWhenUnderBudget && total <= targetChars) return null;
        const next = transform(s);
        total -= s.length - next.length;
        return next;
      });
    };

    compactPass(s => trimToolText(s), false);
    if (total > targetChars) compactPass(s => trimToolText(s, COMPACT_OLD_TEXT_CHARS, 150, 100), true);
    if (total > targetChars) compactPass(s => (s.length > OMITTED_TOOL_TEXT.length ? OMITTED_TOOL_TEXT : s), true);
  }

  if (total > targetChars && oldAssistantIndices.length > 0) {
    compactAssistantToolInputs(
      messages,
      oldAssistantIndices,
      () => total <= targetChars,
      saved => { total -= saved; },
    );
  }
}

/**
 * Overflow compaction: strips images and prunes old turns; if `keepTurns = 1` freed < 20% of
 * serialized bytes, falls back to `keepTurns = 0` and trims remaining large inputs/results to
 * head+tail summaries. Returns true only when serialized `messages` actually shrank.
 */
export function compactMessagesForOverflow(messages: MessageParam[]): boolean {
  const before = JSON.stringify(messages).length;
  pruneOldImages(messages, 0);
  pruneOldToolResults(messages, 1, 10_000, 0);
  const afterKeep1 = JSON.stringify(messages).length;
  if (before - afterKeep1 < before * 0.2) {
    pruneOldToolResults(messages, 0, 10_000, 0);
    if (before - JSON.stringify(messages).length < before * 0.2) {
      const allUserIndices: number[] = [];
      const allAssistantIndices: number[] = [];
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        if (m.role === 'user' && Array.isArray(m.content)) allUserIndices.push(i);
        else if (m.role === 'assistant' && Array.isArray(m.content)) allAssistantIndices.push(i);
      }
      rewriteToolResultTexts(messages, allUserIndices, s => trimToolText(s, COMPACT_OLD_TEXT_CHARS, 150, 100));
      compactAssistantToolInputs(messages, allAssistantIndices, () => false, () => {});
    }
    if (before - JSON.stringify(messages).length < before * 0.2) {
      for (const m of messages) {
        if (m.role === 'user' && typeof m.content === 'string' && m.content.length > 2_000) {
          m.content = trimToolText(m.content, 2_000, 800, 600);
        } else if (m.role === 'assistant' && Array.isArray(m.content)) {
          for (const raw of m.content) {
            const b = raw as { type?: unknown; text?: unknown };
            if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 1_000) {
              b.text = trimToolText(b.text, 1_000, 400, 300);
            }
          }
        }
      }
    }
  }
  return JSON.stringify(messages).length < before;
}
