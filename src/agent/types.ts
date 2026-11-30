import type Anthropic from '@anthropic-ai/sdk';
import type { JobResult } from '../box/job-runner';
import type { WakeKind } from '../shared/runtime';
import type { KnowledgeChunk, KnowledgePack } from './knowledge';
import type { SpendTracker } from './spend';
import type { Store } from './store';

export type { WakeKind };

export type ModelParams = Anthropic.Beta.MessageCreateParamsNonStreaming;
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;
export type ModelMessage = Anthropic.Beta.BetaMessage;

export interface AgentTimerInfo {
  id: number | string;
  atMs: number;
  note: string;
}

export interface AgentDeps {
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  callModel(params: ModelParams, signal: AbortSignal): Promise<ModelMessage>;
  runJob(code: string, timeoutMs: number, signal: AbortSignal, options?: { args?: unknown; scriptName?: string }): Promise<AgentJobResult>;
  store: Store;
  knowledge: KnowledgeChunk[] | KnowledgePack;
  apiReference: string;
  gameState(): string;
  frame(): Promise<Uint8Array | null>;
  spend: SpendTracker;
  maxTurns: number;
  maxInstructionUsd: number;
  onProgress(line: string): void;
  /** When set, the AI gets set_timer. Minutes are 1..1440. */
  setTimer?(minutes: number, note: string): void | Promise<void>;
  /** When set, the AI gets list_timers. */
  listTimers?(): AgentTimerInfo[] | Promise<AgentTimerInfo[]>;
  /** When set, the AI gets cancel_timer. */
  cancelTimer?(id: number | string): boolean | void | Promise<boolean | void>;
  /** When set, the AI gets post (a line in the adventure log). */
  post?(text: string): void | Promise<void>;
  /** When set, the AI gets set_goal (the goal text of the status card). */
  setGoal?(text: string): void | Promise<void>;
  /** When set, the AI gets escalate: the rest of the instruction uses this model. */
  escalationModel?: string;
  /** A compact context block for the first message, such as a game state summary and the queue. */
  wakeContext?(opts?: { includeQueue?: boolean }): string;
  /** The wall-clock limit of one instruction in ms. Undefined means no limit. */
  maxInstructionMs?: number;
  /** The clock in ms. Default Date.now. */
  now?(): number;
  /** Injectable sleep for transient retry backoff in tests. */
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  /** Server-side logger for full API errors. Default console.error. */
  log?(line: string): void;
  /** The longest job in minutes (AI_MAX_JOB_MIN), 1..60. Default 15. */
  maxJobMin?: number;
  /** Optional live check before `escalate` switches to `escalationModel`. */
  canEscalate?(): boolean;
  /** Optional hook returning pending orchestrator alerts to inject into tool results. */
  consumeAlerts?(): string[];
}

export interface RunOptions {
  /** Start on deps.escalationModel, for example for a watchdog or trigger wake. */
  escalateFromStart?: boolean;
}

/** A job result can say why the orchestrator stopped it, for example the watchdog. */
export type AgentJobResult = JobResult & { stopReason?: string };

export interface InstructionResult {
  summary: string;
  turns: number;
  usd: number;
  /** The model of the last turn. It differs from deps.model after escalate. */
  model: string;
  escalated: boolean;
  stopReason: 'finished' | 'no_tools' | 'turn_cap' | 'spend_cap' | 'time_cap' | 'month_cap' | 'aborted' | 'refusal' | 'error';
  lastFrame: Uint8Array | null;
}
