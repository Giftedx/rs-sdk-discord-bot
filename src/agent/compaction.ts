// Context window pruning and overflow compaction for agent conversation messages.
//
// Preserved thinking: a thinking block stays valid only while the system prompt, the tools and
// every earlier message are unchanged since the model wrote it. Any edit of an earlier turn here
// invalidates every later thinking block (a 400 on enforced accounts), while removing all thinking
// blocks keeps the request valid. So each function that edits history also removes every
// thinking and redacted_thinking block in the same step, and says whether it edited anything.
import type { MessageParam } from './types';

// A request carries at most MAX_LOOK_IMAGES frames from look. Crossing that cap prunes down to the cap
// minus LOOK_IMAGE_HEADROOM, so the edit (which costs every thinking block and restarts the messages
// prompt cache) happens once every LOOK_IMAGE_HEADROOM + 1 looks rather than on every look.
const MAX_LOOK_IMAGES = 2;
const LOOK_IMAGE_HEADROOM = 1;
const MAX_OLD_TEXT_CHARS = 4_000;
const COMPACT_OLD_TEXT_CHARS = 400;
const OMITTED_TOOL_TEXT = '(older tool result omitted)';
const KEEP_TOOL_TURNS = 2;
const MAX_TOTAL_TOOL_CHARS = 60_000;
const PRUNE_TARGET_TOOL_CHARS = 30_000;
const COMPACT_TOOL_INPUT_CHARS = 500;

const isThinkingBlock = (raw: unknown): boolean => {
  const type = (raw as { type?: unknown }).type;
  return type === 'thinking' || type === 'redacted_thinking';
};

/**
 * Removes every thinking and redacted_thinking block from the history; text, tool_use and
 * fallback blocks stay in place. An assistant message left with no blocks is removed.
 * Returns true when anything was removed.
 */
export function stripThinkingBlocks(messages: MessageParam[]): boolean {
  let removed = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some(isThinkingBlock)) continue;
    removed = true;
    const rest = m.content.filter(b => !isThinkingBlock(b));
    if (rest.length > 0) m.content = rest;
    else messages.splice(i, 1);
  }
  return removed;
}

/** Ends an edit of history: the edit invalidated every later thinking block, so all of them go. */
const afterEdit = (messages: MessageParam[], edited: boolean): boolean => {
  if (edited) stripThinkingBlocks(messages);
  return edited;
};

/** Calls `visit` for each image block in tool_result turns, newest first. */
function forEachToolResultImage(messages: MessageParam[], visit: (parts: unknown[], k: number) => void): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const block = m.content[j] as { type?: unknown; content?: unknown };
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) continue;
      for (let k = block.content.length - 1; k >= 0; k--) {
        if ((block.content[k] as { type?: unknown }).type === 'image') visit(block.content, k);
      }
    }
  }
}

/**
 * Bounds frame growth: when prior tool_result turns hold more than `cap` images, replaces all but
 * the newest `keep` with a placeholder. Returns true when it edited history (thinking blocks
 * are then removed too).
 */
export function pruneOldImages(
  messages: MessageParam[],
  cap = MAX_LOOK_IMAGES,
  keep = Math.max(0, MAX_LOOK_IMAGES - LOOK_IMAGE_HEADROOM),
): boolean {
  let count = 0;
  forEachToolResultImage(messages, () => { count++; });
  if (count <= cap) return false;
  let kept = 0;
  let edited = false;
  forEachToolResultImage(messages, (parts, k) => {
    if (kept < keep) { kept++; return; }
    parts[k] = { type: 'text', text: '(older screenshot omitted)' };
    edited = true;
  });
  return afterEdit(messages, edited);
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

/** Rewrites tool_result texts of the given turns. Returns true when any text changed. */
function rewriteToolResultTexts(messages: MessageParam[], indices: number[], mapText: (s: string) => string | null): boolean {
  let edited = false;
  for (const idx of indices) {
    const m = messages[idx]!;
    if (!Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      const block = raw as { type?: unknown; content?: unknown };
      if (block.type !== 'tool_result') continue;
      if (typeof block.content === 'string') {
        const next = mapText(block.content);
        if (next === null) return edited;
        if (next !== block.content) { block.content = next; edited = true; }
      } else if (Array.isArray(block.content)) {
        for (const item of block.content) {
          const part = item as { type?: unknown; text?: unknown };
          if (part.type === 'text' && typeof part.text === 'string') {
            const next = mapText(part.text);
            if (next === null) return edited;
            if (next !== part.text) { part.text = next; edited = true; }
          }
        }
      }
    }
  }
  return edited;
}

/** Trims long string inputs of old tool_use blocks. Returns true when any input changed. */
function compactAssistantToolInputs(
  messages: MessageParam[],
  indices: number[],
  shouldStop: () => boolean,
  onDelta: (saved: number) => void,
): boolean {
  let edited = false;
  for (const idx of indices) {
    const m = messages[idx]!;
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      if (shouldStop()) return edited;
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
      if (mutated) { block.input = nextInput; edited = true; }
    }
  }
  return edited;
}

/**
 * Hysteresis context pruner: triggers when tool_result + assistant tool_use input text exceeds
 * `triggerChars` (60K) and compacts older turns down to `targetChars` (30K) in one pass so
 * subsequent turns stay prompt-cache-warm. Returns true when it edited history (thinking blocks
 * are then removed too).
 */
export function pruneOldToolResults(
  messages: MessageParam[],
  keepTurns = KEEP_TOOL_TURNS,
  targetChars = PRUNE_TARGET_TOOL_CHARS,
  triggerChars = MAX_TOTAL_TOOL_CHARS,
): boolean {
  let total = toolContextChars(messages);
  if (total <= triggerChars) return false;
  let edited = false;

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
      const changed = rewriteToolResultTexts(messages, oldUserIndices, s => {
        if (stopWhenUnderBudget && total <= targetChars) return null;
        const next = transform(s);
        total -= s.length - next.length;
        return next;
      });
      edited ||= changed;
    };

    compactPass(s => trimToolText(s), false);
    if (total > targetChars) compactPass(s => trimToolText(s, COMPACT_OLD_TEXT_CHARS, 150, 100), true);
    if (total > targetChars) compactPass(s => (s.length > OMITTED_TOOL_TEXT.length ? OMITTED_TOOL_TEXT : s), true);
  }

  if (total > targetChars && oldAssistantIndices.length > 0) {
    const changed = compactAssistantToolInputs(
      messages,
      oldAssistantIndices,
      () => total <= targetChars,
      saved => { total -= saved; },
    );
    edited ||= changed;
  }
  return afterEdit(messages, edited);
}

/**
 * Overflow compaction: strips images and prunes old turns; if `keepTurns = 1` freed < 20% of
 * serialized bytes, falls back to `keepTurns = 0` and trims remaining large inputs/results to
 * head+tail summaries. Any edit also removes every thinking block. Returns true only when
 * serialized `messages` actually shrank.
 */
export function compactMessagesForOverflow(messages: MessageParam[]): boolean {
  const original = JSON.stringify(messages);
  const before = original.length;
  pruneOldImages(messages, 0, 0);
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
  afterEdit(messages, JSON.stringify(messages) !== original);
  return JSON.stringify(messages).length < before;
}
