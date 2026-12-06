// Continue mode: a player instruction that the AI finishes with status "more" gets a 'continue' wake
// for its next step, up to a step limit and a dollar limit for the whole request. The chain lives in
// the text of the continuation row (no schema change), so it survives a restart. Pure functions; the
// executor (src/bot/executor.ts) queues the rows.
import type { WakeKind } from './runtime';
import { capCodePoints } from './sanitize';

export const FINISH_STATUSES = ['done', 'more', 'blocked'] as const;
/** How the AI ended an instruction: done, more work is left, or blocked until a player decides. */
export type FinishStatus = (typeof FINISH_STATUSES)[number];

/** The default of AI_CONTINUE_MAX_STEPS and AI_CONTINUE_MAX_USD. */
export const CONTINUE_DEFAULT_MAX_STEPS = 6;
export const CONTINUE_DEFAULT_MAX_USD = 1.5;

const REQUEST_MAX = 600;
const SUMMARY_MAX = 600;

export interface ContinuationChain {
  /** The id of the player instruction that started the chain. */
  rootId: number;
  /** The number of this continuation step: 1 for the first continuation. */
  step: number;
  /** The step limit when the row was queued. */
  maxSteps: number;
  /** USD that the player instruction and the steps before this one used. */
  usd: number;
  /** The dollar limit of the whole request when the row was queued. */
  maxUsd: number;
  /** The text of the player instruction, on one line. */
  request: string;
  /** The finish summary of the step before, on one line. */
  lastSummary: string;
}

export interface ContinueLimits {
  /** Continuation steps per player instruction. 0 turns continue mode off. */
  maxSteps: number;
  /** USD for the player instruction and all its continuations together. */
  maxUsd: number;
}

const oneLine = (s: string, max: number): string => capCodePoints(s.replace(/\s+/g, ' ').trim(), max);
const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** Reads the status argument of finish. Anything that is not "more" or "blocked" is "done". */
export function parseFinishStatus(raw: unknown): FinishStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return s === 'more' || s === 'blocked' ? s : 'done';
}

/** The text of a continuation row: a header line with the request, then the summary of the last step. */
export function continuationText(c: ContinuationChain): string {
  return `Continue request #${c.rootId} (step ${c.step} of ${c.maxSteps}, ${money(c.usd)} of ${money(c.maxUsd)} used): ${oneLine(c.request, REQUEST_MAX)}\nLast step: ${oneLine(c.lastSummary, SUMMARY_MAX)}`;
}

const HEADER_RE = /^Continue request #(\d+) \(step (\d+) of (\d+), \$(\d+(?:\.\d+)?) of \$(\d+(?:\.\d+)?) used\): ([^\n]*)\nLast step: ([^\n]*)$/;

/** The chain of a continuation row, or null when the text is not one. */
export function parseContinuation(text: string): ContinuationChain | null {
  const m = HEADER_RE.exec(text);
  if (!m) return null;
  return {
    rootId: Number(m[1]),
    step: Number(m[2]),
    maxSteps: Number(m[3]),
    usd: Number(m[4]),
    maxUsd: Number(m[5]),
    request: m[6]!,
    lastSummary: m[7]!,
  };
}

export interface ContinueInput {
  wake: WakeKind;
  rowId: number;
  rowText: string;
  /** InstructionResult.stopReason of the run that ended. */
  stopReason: string;
  /** The finish status, when the run ended with finish. */
  status: FinishStatus | undefined;
  summary: string;
  /** USD of the run that ended. */
  usd: number;
  limits: ContinueLimits;
  paused: boolean;
  overCap: boolean;
}

/**
 * The next continuation step after a run, or null. `why` says why a run that asked for more gets no
 * next step (shown to the channel); it is null when no next step was asked for.
 */
export type ContinueDecision = { next: ContinuationChain } | { next: null; why: string | null };

export function continuationDecision(i: ContinueInput): ContinueDecision {
  const prev: Omit<ContinuationChain, 'lastSummary'> | null = i.wake === 'instruction'
    ? { rootId: i.rowId, step: 0, maxSteps: i.limits.maxSteps, usd: 0, maxUsd: i.limits.maxUsd, request: i.rowText }
    : i.wake === 'continue' ? parseContinuation(i.rowText) : null;
  if (!prev || i.stopReason !== 'finished' || i.status !== 'more') return { next: null, why: null };
  if (i.limits.maxSteps <= 0) return { next: null, why: 'continuing is off' };
  const step = prev.step + 1;
  const usd = prev.usd + (Number.isFinite(i.usd) && i.usd > 0 ? i.usd : 0);
  if (step > i.limits.maxSteps) return { next: null, why: `the limit of ${i.limits.maxSteps} continuation steps is reached` };
  if (usd >= i.limits.maxUsd) return { next: null, why: `the request used its ${money(i.limits.maxUsd)} limit` };
  if (i.paused) return { next: null, why: 'the bot is paused' };
  if (i.overCap) return { next: null, why: 'the monthly spend cap is reached' };
  return {
    next: {
      rootId: prev.rootId, step, maxSteps: i.limits.maxSteps, usd, maxUsd: i.limits.maxUsd,
      request: oneLine(prev.request, REQUEST_MAX), lastSummary: oneLine(i.summary, SUMMARY_MAX),
    },
  };
}
