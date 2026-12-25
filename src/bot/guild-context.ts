// Shared internal state and service context for one guild, owned by src/bot/guild.ts and shared
// across poller.ts, router.ts, and executor.ts without changing the external startGuild() interface.
import type Anthropic from '@anthropic-ai/sdk';
import type { TextChannel } from 'discord.js';
import type { KnowledgeChunk, KnowledgePack } from '../agent/knowledge';
import type { Store } from '../agent/store';
import type { WorldData } from '../agent/world-data';
import type { JobRunner } from '../box/job-runner';
import type { AdventureLog } from '../discord/adventure-log';
import type { MapPicture } from '../cards/route-map';
import type { Gallery } from '../discord/gallery';
import type { GameArt } from '../discord/game-art';
import type { CardSubject, MainPosts } from '../discord/posts';
import type { StatusCard } from '../discord/status-card';
import type { CompactState as EventState, GameEvent } from '../events/diff';
import type { GuildLink } from '../gamelink/link';
import type { Budget, BudgetStatus } from '../orchestrator/budget';
import type { InstructionRow, OrchestratorDb } from '../orchestrator/db';
import type { WakeCoordinator } from '../orchestrator/wakes';
import type { createKeyedLock, createSemaphore } from '../shared/concurrency';
import type { GoalProgress, GoalSpec } from '../shared/goal';
import type { GuildConfig } from '../shared/game-config';
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { ChannelLine } from './addressee';
import type { BotConfig } from './config';
import type { createDeedsWatcher, Deeds } from './deeds';
import type { IdleLogout } from './idle-logout';
import type { IdeaFacts } from './next-moves';
import type { QuestBook } from './quests';
import type { InfoKind, InfoState } from './info-cards';
import type { BankObservations, CardRequest, createItemIdBook, Receipt } from './receipt';

export interface Inspection {
  req: CardRequest;
  facts: string;
  art?: () => Promise<Uint8Array | MapPicture | undefined>;
}

export interface JobSignal {
  signal: AbortSignal;
  abort(reason: string): void;
  reason(): string | null;
  dispose(): void;
}

export interface RunningInstruction {
  row: InstructionRow;
  abort: AbortController;
  /** The clean display name of the member who stopped it. */
  stoppedBy?: string;
  /** The Discord ID behind that name: two members can have the same name. */
  stoppedById?: string;
  job: JobSignal | null;
  agent: boolean;
  framesStopped: boolean;
  requeuedByShutdown: boolean;
  startedAt: number;
  gainedItems?: Record<string, number>;
  bank?: BankObservations;
  jobs?: number;
  /** The XP by skill that this instruction gained. */
  xp?: Record<string, number>;
  /** Where the account stood, who spoke to it and what fell in its fights. */
  deeds?: Deeds;
  /** Forwarded actions from the job, absent when the gamelink did not report a count. */
  jobActions?: number;
  /** Server completions in this wake that still need a name. */
  unrecordedQuests?: number;
  /** Newly named server alerts in this instruction. Excludes checks on old quests. */
  questCompletions?: string[];
  /** The Slayer tasks that this instruction got and finished, in order. */
  slayer?: ('assigned' | 'done')[];
}

export interface GuildContext {
  /** Notes the deeds of the running instruction from every game state (src/bot/deeds.ts). */
  readonly deeds: ReturnType<typeof createDeedsWatcher>;
  readonly cfg: BotConfig;
  readonly guildCfg: GuildConfig;
  readonly splitMode: boolean;
  readonly db: OrchestratorDb;
  readonly budget: Budget;
  readonly runner: JobRunner;
  readonly link: GuildLink;
  readonly anthropic: Anthropic;
  readonly store: Store;
  readonly knowledge: KnowledgeChunk[] | KnowledgePack;
  readonly apiReference: string;
  readonly wakes: WakeCoordinator;
  readonly withLock: ReturnType<typeof createKeyedLock>;
  readonly cardSemaphore: ReturnType<typeof createSemaphore>;
  readonly art?: GameArt;
  readonly itemIds: ReturnType<typeof createItemIdBook>;
  readonly worldData?: WorldData;
  readonly seedDir?: string;
  readonly stopWaitMs?: number;
  readonly getHealthSummary?: () => string | null;
  readonly now?: () => number;
  /** The idle logout and the login before work (src/bot/idle-logout.ts). */
  idle?: IdleLogout;
  /** The quest list and the journal of the game (src/bot/quests.ts). */
  quests: QuestBook;

  stopping: boolean;
  channel: TextChannel | null;
  card: StatusCard | null;
  advLog: AdventureLog | null;
  gallery: Gallery | null;
  posts: MainPosts | null;
  goal: string | null;
  /** The structured goal (metric, target, autopilot), or null for a text goal or no goal. */
  goalSpec: GoalSpec | null;
  step: string | null;
  script: string | null;
  lastReceipt: Receipt | null;
  initialFrame?: Uint8Array | null;
  logThreadInfo: { id: string; url: string | null } | null;
  galleryThreadInfo: { id: string; url: string | null } | null;
  recentFrames: { at: number; png: Uint8Array }[];
  pendingAlerts: string[];
  current: RunningInstruction | null;
  /** Ephemeral recent Discord channel lines per queued instruction id (never persisted). */
  instructionHistory?: Map<number, ChannelLine[]>;

  clean(text: string): string;
  /** clean() plus broken masked links and wrapped bare URLs: for AI- and game-derived message bodies. */
  cleanUntrusted(text: string): string;
  log(line: string): void;
  freshState(): BotWorldState | null;
  /** The fresh state, or the last one while the account rests. Not proof of what the game shows now. */
  restingState(): BotWorldState | null;
  gameState(): string;
  gameStateSummary?: () => string | null;
  getGoal(): string | null;
  /** Sets the goal text and its structured part (null: a text goal). Empty text clears both and stops the autopilot. */
  setGoal(text: string, spec?: GoalSpec | null): void;
  getGoalSpec(): GoalSpec | null;
  /** Saves a changed structured goal, for example the run count of the autopilot. */
  saveGoalSpec(spec: GoalSpec | null): void;
  /** The progress of the structured goal now, or null. Stores the baseline at the first measure. */
  goalProgress(): { spec: GoalSpec; progress: GoalProgress | null } | null;
  /** Clears the autopilot and stops its waiting runs. Returns false when no autopilot was set. */
  stopAutopilot(reason: string): boolean;
  pushAlert(alert: string): void;
  /** `at` is the place of the state that produced the event; an item gain with it goes to the item ledger. */
  emit(e: GameEvent, ownMessage?: boolean, requester?: string, deathFrame?: Promise<Uint8Array | null> | null, at?: { x: number; z: number; plane: number }): void;
  draw(subject: CardSubject, frame?: Uint8Array | 'latest' | null): Promise<Uint8Array | null>;

  prevEvents(): EventState | null;
  rememberSeen(s: InfoState): void;
  /** What the ideas for the next request read (src/bot/next-moves.ts). */
  ideaFacts(): IdeaFacts;
  infoCard(kind: InfoKind): Inspection | null;
  runTick(): void;
  /** Brings the messages that still promise work in line with their rows (src/bot/work-message.ts). */
  settle?(): void;
  /** Discord did not take a change: the executor tries it again a minute later. */
  retryLater?(): void;
  /** Discord did not take the word about the end of this waiting row: it comes later, as a result. */
  lateResult?(row: number, request: number): void;
  runNext(budgetSnap?: BudgetStatus, paused?: boolean): void;
}
