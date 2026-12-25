// Continue mode: a player instruction that the AI finishes with status "more" gets a 'continue' wake
// for its next step, up to a step limit and a dollar limit for the whole request. The chain (root id,
// step, request, last summary) lives in the text of the continuation row (no schema change), so it
// survives a restart. The text holds no spend, because players see it in the queue and the Working on
// header: the executor sums the spend of a request from the database (db.requestSpend). Pure
// functions; the executor (src/bot/executor.ts) queues the rows.
import type { WakeKind } from './runtime';
import { capCodePoints } from './sanitize';

export const FINISH_STATUSES = ['done', 'more', 'blocked', 'unsuccessful', 'unverified'] as const;
/** The outcome the agent reports for this request, separate from the queue status. */
export type FinishStatus = (typeof FINISH_STATUSES)[number];

/** A request for one attempt ends even if the attempted action did not succeed. */
export function singleAttempt(request: string): boolean {
  const text = request.trim().replace(/[.!?]+$/, '').replace(/,? (?:then|and) stop$/i, '');
  return /^(?:please )?(?:try|attempt) [^.!?]+ once$/i.test(text) && !/\b(?:and|then|until)\b/i.test(text);
}

/** The default of AI_CONTINUE_MAX_STEPS and AI_CONTINUE_MAX_USD. */
export const CONTINUE_DEFAULT_MAX_STEPS = 6;
export const CONTINUE_DEFAULT_MAX_USD = 1.5;
/** The least of the request dollar limit that must be left for a next step: less stops at its first model call. */
export const CONTINUE_MIN_STEP_USD = 0.1;

const SUMMARY_MAX = 600;

export interface ContinuationChain {
  /** The id of the player instruction that started the chain. */
  rootId: number;
  /** The number of this continuation step: 1 for the first continuation. */
  step: number;
  /** The step limit when the row was queued. */
  maxSteps: number;
  /** The original player instruction, including line breaks and final limits. */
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

/** Missing or unfamiliar output cannot certify a completed request. */
export function parseFinishStatus(raw: unknown): FinishStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return FINISH_STATUSES.find(status => status === s) ?? 'unverified';
}

/** The start of the text of every continuation row of one request. The space ends the id: #12 is not #1. */
export function continuationPrefix(rootId: number): string {
  return `Continue request #${rootId} `;
}

/** Only the summary is flattened. The last newline always separates it from the exact request. */
export function continuationText(c: ContinuationChain): string {
  return `${continuationPrefix(c.rootId)}(step ${c.step} of ${c.maxSteps}): ${c.request}\nLast step: ${oneLine(c.lastSummary, SUMMARY_MAX)}`;
}

const HEADER_RE = /^Continue request #(\d+) \(step (\d+) of (\d+)\): ([\s\S]+)\nLast step: ([^\n]*)$/;

/** The chain of a continuation row, or null when the text is not one. */
export function parseContinuation(text: string): ContinuationChain | null {
  const m = HEADER_RE.exec(text);
  if (!m) return null;
  return {
    rootId: Number(m[1]),
    step: Number(m[2]),
    maxSteps: Number(m[3]),
    request: m[4]!,
    lastSummary: m[5]!,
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
  /** USD that the whole request used so far: the player instruction and every step, this run included. */
  usedUsd: number;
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
    ? { rootId: i.rowId, step: 0, maxSteps: i.limits.maxSteps, request: i.rowText }
    : i.wake === 'continue' ? parseContinuation(i.rowText) : null;
  if (!prev || i.stopReason !== 'finished' || i.status !== 'more') return { next: null, why: null };
  if (i.limits.maxSteps <= 0) return { next: null, why: 'continuing is off' };
  const step = prev.step + 1;
  // The players count the request itself as step 1.
  if (step > i.limits.maxSteps) return { next: null, why: `the limit of ${i.limits.maxSteps + 1} steps for one request is reached` };
  // The reason names no amount: the receipt line is public, and the spend follows DISCORD_SHOW_SPEND.
  if (!(i.limits.maxUsd - i.usedUsd >= CONTINUE_MIN_STEP_USD)) return { next: null, why: 'the request used its spend limit' };
  if (i.paused) return { next: null, why: 'the bot is paused' };
  if (i.overCap) return { next: null, why: 'my budget is used up' };
  return {
    next: {
      rootId: prev.rootId, step, maxSteps: i.limits.maxSteps,
      request: prev.request, lastSummary: oneLine(i.summary, SUMMARY_MAX),
    },
  };
}

/** Stands between a request and the answer that a player gave later. */
export const CLARIFICATION = '\nPlayer clarification: ';
