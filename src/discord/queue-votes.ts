// Queue votes without commands: a thumbs-up on a waiting request moves it up one place,
// at most once per member per request.
import { createRateLimit } from '../shared/concurrency';
import { errText } from '../shared/runtime';
import type { Logger } from './types';

/** The thumbs-up emoji with or without a skin tone, and with or without a trailing U+FE0F (variation selector-16). */
export function isThumbsUp(emoji: string | null | undefined): boolean {
  return typeof emoji === 'string' && /^\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?\u{FE0F}?$/u.test(emoji);
}

/** The waiting ids in order, with `id` one place earlier. Unchanged when `id` is first, absent, or blocked by an immovable item. */
export function moveUpOne(order: readonly number[], id: number, isMovable?: (id: number) => boolean): number[] {
  const out = [...order];
  const i = out.indexOf(id);
  if (i > 0 && (!isMovable || (isMovable(id) && isMovable(out[i - 1]!)))) {
    [out[i - 1], out[i]] = [out[i]!, out[i - 1]!];
  }
  return out;
}

/** What the reaction event gives the hook. The adapter fills it from discord.js. */
export interface ReactionInput {
  messageId: string;
  userId: string;
  userIsBot: boolean;
  emoji: string | null;
}

export interface QueueVotesOptions {
  /** The id of the waiting request that this message started, or null. */
  requestFor(messageId: string): number | null;
  /** True when the member may talk to the bot. */
  mayTalk(userId: string): boolean | Promise<boolean>;
  /** The ids of the waiting requests, first to run first. */
  waitingOrder(): number[];
  /** Stores the new order of the waiting requests. */
  setOrder(ids: number[]): void;
  /** Optional predicate returning false for priority non-instruction wakes that cannot be demoted or voted. */
  isMovable?: (id: number) => boolean;
  /** Optional lookup returning the Discord user id of the requester, to block self-votes. */
  requesterId?: (id: number) => string | undefined;
  /** Optional persistence hooks backed by SQLite queue_votes so votes survive restarts. */
  getVotes?: (id: number) => string[];
  addVote?: (id: number, userId: string) => boolean;
  /** Clock used by the per-user reaction rate limit. Defaults to Date.now. */
  now?: () => number;
  /** Max reactions allowed per user within rateLimitWindowMs before mayTalk is skipped. Default 5. */
  rateLimitMax?: number;
  /** Sliding window in ms for per-user reaction rate limiting. Default 10_000. */
  rateLimitWindowMs?: number;
  /** Max distinct users tracked in the rate-limit window before oldest entries are evicted. Default 500. */
  rateLimitMaxKeys?: number;
  log: Logger;
}

const DEFAULT_RATE_MAX = 5;
const DEFAULT_RATE_WINDOW_MS = 10_000;
const DEFAULT_RATE_MAX_KEYS = 500;

export class QueueVotes {
  private votes = new Map<number, Set<string>>();
  private readonly allowReaction: (userId: string) => boolean;

  constructor(private readonly o: QueueVotesOptions) {
    const rateMax = o.rateLimitMax ?? DEFAULT_RATE_MAX;
    const rateWindowMs = o.rateLimitWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    const rateMaxKeys = Math.max(1, o.rateLimitMaxKeys ?? DEFAULT_RATE_MAX_KEYS);
    this.allowReaction = rateMax <= 0 || rateWindowMs <= 0
      ? () => true
      : createRateLimit(rateMax, rateWindowMs, o.now ?? Date.now, rateMaxKeys);
  }

  /** Returns true when the request moved up. */
  async onReaction(r: ReactionInput): Promise<boolean> {
    if (r.userIsBot || !isThumbsUp(r.emoji)) return false;
    try {
      const id = this.o.requestFor(r.messageId);
      if (id === null) return false;
      if (this.o.isMovable && !this.o.isMovable(id)) return false;
      if (this.o.requesterId && this.o.requesterId(id) === r.userId) return false;
      const order = this.o.waitingOrder();
      this.forgetGone(order);
      const preview = moveUpOne(order, id, this.o.isMovable);
      if (preview.every((x, i) => x === order[i])) return false;
      let seen = this.votes.get(id);
      if (!seen) {
        seen = new Set<string>(this.o.getVotes?.(id) ?? []);
        this.votes.set(id, seen);
      }
      if (seen.has(r.userId)) return false;
      if (!this.allowReaction(r.userId)) return false;
      // Reserve the vote before the await, so that two quick reactions of one member count once.
      seen.add(r.userId);
      let applied = false;
      try {
        const ok = await this.o.mayTalk(r.userId);
        if (!ok) return false;
        // Read the order again: it can change while mayTalk waits.
        const now = this.o.waitingOrder();
        const next = moveUpOne(now, id, this.o.isMovable);
        if (next.every((x, i) => x === now[i])) return false;
        if (this.o.addVote && !this.o.addVote(id, r.userId)) {
          applied = true;
          return false;
        }
        this.o.setOrder(next);
        applied = true;
        return true;
      } finally {
        if (!applied) seen.delete(r.userId);
      }
    } catch (err) {
      this.o.log(`queue vote failed: ${errText(err)}`);
      return false;
    }
  }

  /**
   * Reaction removals are intentionally ignored: demoting on un-react would reorder other voters'
   * requests, and refunding a used vote would let one user toggle a reaction to boost an item repeatedly.
   */
  onReactionRemove(_r: ReactionInput): boolean {
    return false;
  }

  private forgetGone(order: number[]): void {
    for (const id of this.votes.keys()) if (!order.includes(id)) this.votes.delete(id);
  }
}
