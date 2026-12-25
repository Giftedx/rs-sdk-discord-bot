import type Anthropic from '@anthropic-ai/sdk';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { JobResult } from '../box/job-runner';
import type { FinishStatus } from '../shared/continuation';
import type { GoalSpec } from '../shared/goal';
import type { QuestJournal, QuestLogEntry } from '../shared/quest-log';
import type { WakeKind } from '../shared/runtime';
import type { KnowledgeChunk, KnowledgePack } from './knowledge';
import type { SpendTracker } from './spend';
import type { Store } from './store';
import type { WorldData } from './world-data';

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

/** One row of the item ledger: the gains of one item in one 8x8-tile region, plane and source. */
export interface ItemLedgerEntry {
  item: string;
  /** floor(x / 8) and floor(z / 8). */
  regionX: number;
  regionZ: number;
  plane: number;
  /** A saved script name, 'instruction' or 'manual'. */
  source: string;
  total: number;
  /** The number of gain events. */
  runs: number;
  firstAt: number;
  lastAt: number;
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
  /**
   * When set, the AI gets set_goal (the goal of the status card). spec is the structured goal, or
   * null for a text goal. Empty text clears the goal and its autopilot.
   */
  setGoal?(text: string, spec?: GoalSpec | null): void | Promise<void>;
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
  /** Lazy rev-289 game-data lookup and name checker. */
  worldData?: WorldData;
  /** Directory of shipped seed scripts (used by restore_script). */
  seedDir?: string;
  /** Optional callback invoked when a saved script is created, edited, or restored. */
  onScriptChanged?(name: string): void;
  /** Optional callback invoked when a saved script is deleted. */
  onScriptDeleted?(name: string): void;
  /** Fresh server-side evidence for ordered interactions. */
  interactionState?(): Pick<BotWorldState, 'inGame' | 'player' | 'inventory' | 'equipment' | 'bank' | 'skills' | 'dialog' | 'interface' | 'shop' | 'nearbyNpcs'> | null;
  /** Optional provider of the player's current world position and combat level. */
  playerPos?(): { x: number; z: number; level?: number; lifeId?: number; combatLevel?: number } | null;
  /** When set, the AI gets item_ledger: the rows of the items whose name matches, most relevant first. */
  itemLedger?(item: string): ItemLedgerEntry[] | Promise<ItemLedgerEntry[]>;
  /** When set, the AI gets quest_journal. list() is the quest list of the game. journal() opens one page of it. */
  quests?: {
    list(): Promise<QuestLogEntry[] | null>;
    journal(name: string): Promise<{ journal: QuestJournal; at: number; live: boolean } | null>;
  };
  /** When set, the AI gets record_quest. `added` is false when the quest was already recorded at `at`. */
  recordQuest?(name: string, priorDialogue?: string): { added: boolean; at: number } | Promise<{ added: boolean; at: number }>;
}

export interface ChatHistoryLine {
  author: string;
  isBot: boolean;
  text: string;
}

export interface RunOptions {
  /** Start on deps.escalationModel, for example for a watchdog or trigger wake. */
  escalateFromStart?: boolean;
  /** Ephemeral recent Discord channel lines before an `instruction` wake (never persisted). */
  recentChat?: readonly ChatHistoryLine[];
  /** The bot restarted while this request ran, so a part of it may be done. */
  restarted?: boolean;
}

/** What a job changed in the game, as the orchestrator measured it from the state before and after. */
export interface JobProgress {
  xpGained: number;
  itemsChanged: boolean;
}

/** A job result can say why the orchestrator stopped it, for example the watchdog, and what it changed. */
export type AgentJobResult = JobResult & { stopReason?: string; progress?: JobProgress };

export interface InstructionResult {
  summary: string;
  turns: number;
  usd: number;
  /** The model of the last turn. It differs from deps.model after escalate. */
  model: string;
  escalated: boolean;
  stopReason: 'finished' | 'no_tools' | 'turn_cap' | 'spend_cap' | 'time_cap' | 'month_cap' | 'aborted' | 'refusal' | 'error';
  /** The status that finish gave (stopReason 'finished' only). */
  finishStatus?: FinishStatus;
  /** The dedicated walk tool checked each requested tile against the live position. */
  verifiedWalk?: boolean;
  /** The check of each step decided: true for all steps, false for a step that it could not confirm. */
  verifiedSteps?: boolean;
  /** A successful change to a goal, script or timer observed before finish. */
  changedBy?: string;
  lastFrame: Uint8Array | null;
}
