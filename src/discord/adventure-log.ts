// One thread that gets one line per event. Lines are batched: at most one message per batch interval.
// A batch is appended to the last message (an edit) while that message is young and the text fits.
import type { GameEvent } from '../events/diff';
import { errText } from '../shared/runtime';
import { capCodePoints, DISCORD_MAX, neutralizeLinks, redactSecrets, sanitizeDiscordText, sliceCodePoints, type SecretSource } from '../shared/sanitize';
import { cardIsGone } from './status-card';
import type { Handle, Logger, Timers } from './types';

export const LOG_THREAD_NAME = 'adventure-log';
export const LOG_BATCH_MS = 10_000;
export const LOG_BACKOFF_MS: readonly number[] = [10_000, 30_000, 60_000, 300_000, 900_000];
export const LOG_MAX_QUEUE = 500;
export const LOG_APPEND_MS = 120_000;
export const LOG_APPEND_MAX = 1_900;
export const LOG_ITEM_WINDOW_MS = 60_000;
const ITEM_LINE_MAX = 280;
const LINE_MAX = 300;
const NAME_MAX = 40;

export interface ThreadSendOptions {
  /** A PNG to attach. */
  png?: Uint8Array;
  /** Additional PNGs to attach after png. */
  extra?: Uint8Array[];
  /** Sends with MessageFlags.SuppressNotifications. */
  silent?: boolean;
}

/** The adapter must send with allowedMentions { parse: [] }. */
export interface LogThread {
  id?: string;
  url?: string | null;
  /** Returns the message id. A thread without ids or edit gets a new message for each batch. */
  send(content: string, opts?: ThreadSendOptions): Promise<string | void>;
  edit?(id: string, content: string): Promise<void>;
}

export interface LogThreadHost {
  findThread(name: string): Promise<LogThread | null>;
  createThread(name: string): Promise<LogThread>;
}

export interface AdventureLogOptions {
  itemTag?: (name: string) => string;
  host: LogThreadHost;
  secrets: SecretSource;
  /** Character/account names to redact as whole words (even when 3 characters). */
  names?: string[];
  /** Strip embedded occurrences of names too. Defaults to true when names is non-empty. */
  embedNames?: boolean;
  timers: Timers;
  log: Logger;
  name?: string;
  batchMs?: number;
  maxQueue?: number;
  /** Default true: the log does not notify the members. */
  silent?: boolean;
  /** A batch is appended to the last message when it is younger than this. 0 turns the append off. */
  appendWithinMs?: number;
  // Item gains collect this long before they become one line. Default 60 s.
  itemWindowMs?: number;
  /** Optional callback invoked once the thread is found or created. */
  onThreadResolved?: (info: { id: string; url: string | null }) => void;
}

const isHttp400 = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; httpStatus?: unknown };
  return e.status === 400 || e.httpStatus === 400;
};

function list(items: { name: string; count: number }[]): string {
  return items.map((i) => `${i.count} x ${i.name}`).join(', ');
}

const STOP_REASON_META: Record<string, { emoji: string; verb: string; label: string }> = {
  finished: { emoji: '✅', verb: 'finished', label: 'done' },
  no_tools: { emoji: '💬', verb: 'answered', label: 'reply' },
  unsuccessful: { emoji: '📝', verb: 'tried', label: 'unsuccessful' },
  unverified: { emoji: '❔', verb: 'could not verify', label: 'unverified' },
  done: { emoji: '✅', verb: 'finished', label: 'done' },
  continuing: { emoji: '⏳', verb: 'made progress on', label: 'next step queued' },
  blocked: { emoji: '❓', verb: 'paused', label: 'needs your input' },
  incomplete: { emoji: '📝', verb: 'stopped', label: 'unfinished' },
  turn_cap: { emoji: '📝', verb: 'wrapped up', label: 'hit turn limit' },
  spend_cap: { emoji: '📝', verb: 'wrapped up', label: 'hit budget limit' },
  time_cap: { emoji: '📝', verb: 'wrapped up', label: 'hit time limit' },
  month_cap: { emoji: '📝', verb: 'wrapped up', label: 'hit monthly budget limit' },
  aborted: { emoji: '📝', verb: 'wrapped up', label: 'stopped' },
  refusal: { emoji: '📝', verb: 'wrapped up', label: 'declined' },
  error: { emoji: '📝', verb: 'wrapped up', label: 'failed' },
};

function formatOutcome(outcome: string): { emoji: string; verb: string; text: string } {
  const colon = outcome.indexOf(':');
  const rawReason = (colon >= 0 ? outcome.slice(0, colon) : outcome).trim().toLowerCase();
  const detail = colon >= 0 ? outcome.slice(colon + 1).trim() : '';
  const meta = STOP_REASON_META[rawReason];
  if (meta) {
    return {
      emoji: meta.emoji,
      verb: meta.verb,
      text: detail ? `${meta.label}: ${detail}` : meta.label,
    };
  }
  const cleanReason = rawReason.replace(/_/g, ' ');
  return {
    emoji: '✅',
    verb: 'finished',
    text: detail ? `${cleanReason}: ${detail}` : (cleanReason || 'done'),
  };
}

/** Prefixes a free-form adventure note with 📝 if it does not already carry one. */
export function noteLine(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith('📝') ? trimmed : `📝 ${trimmed}`;
}

/**
 * The adventure log line of an event, in the first person.
 * requester is the display name of the member whose request ended; it is cut to 40 code points.
 */
export function logLine(e: GameEvent, requester?: string): string {
  switch (e.kind) {
    case 'level_up':
      return `⬆️ I reached ${e.skill} ${e.level}.`;
    case 'total_level':
      return `🏆 I reached total level ${e.total}.`;
    case 'death': {
      const killer = e.killer ? ` Looks like ${e.killer} got me.` : '';
      const lost = e.lost && e.lost.length > 0 ? ` I lost ${list(e.lost)}.` : '';
      return `💀 Oh dear, I'm dead!${killer}${lost}`;
    }
    case 'item_gain':
      return `🎒 I got ${list(e.items)}.`;
    case 'quest':
      return e.name ? `📜 I completed the quest ${e.name}!` : '📜 I completed a quest!';
    case 'instruction_done': {
      const whoRaw = requester?.toWellFormed().replace(/\s+/g, ' ').trim();
      const who = whoRaw ? sliceCodePoints(whoRaw, NAME_MAX) : undefined;
      const out = formatOutcome(e.outcome);
      return `${out.emoji} I ${out.verb} a request${who ? ` for ${who}` : ''} (${out.text}): ${e.instruction}`;
    }
  }
}

export class AdventureLog {
  private queue: string[] = [];
  private thread: LogThread | null = null;
  private timer: Handle | null = null;
  private lastSent = Number.NEGATIVE_INFINITY;
  private last: { id: string; content: string; at: number } | null = null;
  private dropped = 0;
  private failures = 0;
  private sending = false;
  private inflight: Promise<'sent' | 'dropped' | 'failed'> | null = null;
  private warned = false;
  private readonly batchMs: number;
  private readonly maxQueue: number;
  private readonly appendMs: number;

  constructor(private readonly o: AdventureLogOptions) {
    this.batchMs = o.batchMs ?? LOG_BATCH_MS;
    this.maxQueue = o.maxQueue ?? LOG_MAX_QUEUE;
    this.appendMs = o.appendWithinMs ?? LOG_APPEND_MS;
  }

  get queued(): number {
    return this.queue.length;
  }

  // Item gains of a gather loop come one item at a time. They collect here for itemWindowMs
  // and go out as one line, such as "I got 14 x Logs, 3 x Feathers.".
  private items = new Map<string, number>();
  private itemTimer: Handle | null = null;

  addItems(items: { name: string; count: number }[]): void {
    if (this.stopped) return;
    for (const i of items) if (i.count > 0) this.items.set(i.name, (this.items.get(i.name) ?? 0) + i.count);
    if (this.items.size === 0 || this.itemTimer !== null) return;
    this.itemTimer = this.o.timers.setTimeout(() => { this.itemTimer = null; this.flushItems(); }, this.o.itemWindowMs ?? LOG_ITEM_WINDOW_MS);
  }

  private flushItems(): void {
    if (this.itemTimer !== null) { this.o.timers.clearTimeout(this.itemTimer); this.itemTimer = null; }
    if (this.items.size === 0) return;
    const parts = [...this.items].sort((a, b) => b[1] - a[1]).map(([name, n]) => {
      const tag = this.o.itemTag?.(name);
      return `${tag ? tag + ' ' : ''}${n} x ${name}`;
    });
    this.items.clear();
    // One line holds at most ITEM_LINE_MAX characters; more items go to the next line.
    let line: string[] = [];
    for (const p of parts) {
      if (line.length > 0 && `🎒 I got ${[...line, p].join(', ')}.`.length > ITEM_LINE_MAX) {
        this.add(`🎒 I got ${line.join(', ')}.`);
        line = [];
      }
      line.push(p);
    }
    if (line.length > 0) this.add(`🎒 I got ${line.join(', ')}.`);
  }

  /** For shutdown: sends the waiting items and every queued line, and waits for a send that runs. */
  async drain(): Promise<void> {
    this.flushItems();
    while (this.queue.length > 0 || this.inflight) {
      if (this.inflight) await this.inflight;
      else if ((await this.flushBatch()) === 'failed') break;
    }
  }

  add(line: string): void {
    if (this.stopped) return;
    const names = this.o.names ?? [];
    const embedNames = this.o.embedNames ?? names.length > 0;
    // breakLinks: lines carry AI post text and game names.
    const cleanText = sanitizeDiscordText(line, this.o.secrets, names, 'my character', Number.MAX_SAFE_INTEGER, embedNames, true);
    const flat = cleanText.toWellFormed().replace(/\s*\n\s*/g, ' ').trim();
    if (!flat) return;
    // The cut can leave "<https://..." without its '>', so wrap the links again after it.
    const clean = neutralizeLinks(capCodePoints(flat, LINE_MAX));
    this.queue.push(clean);
    if (this.queue.length > this.maxQueue) {
      this.dropped += this.queue.length - this.maxQueue;
      this.queue.splice(0, this.queue.length - this.maxQueue);
    }
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.itemTimer !== null) this.o.timers.clearTimeout(this.itemTimer);
    this.itemTimer = null;
    if (this.timer !== null) this.o.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private stopped = false;

  private schedule(): void {
    if (this.stopped || this.timer !== null || this.sending || this.queue.length === 0) return;
    const backoff = this.failures > 0
      ? Math.max(this.batchMs, LOG_BACKOFF_MS[Math.min(this.failures - 1, LOG_BACKOFF_MS.length - 1)]!)
      : this.batchMs;
    const wait = Math.max(0, this.lastSent + backoff - this.o.timers.now());
    this.timer = this.o.timers.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  /** Sends or appends one batch with as many queued lines as fit. Lines that do not fit wait for the next batch. */
  async flush(): Promise<boolean> {
    return (await this.flushBatch()) === 'sent';
  }

  private flushBatch(): Promise<'sent' | 'dropped' | 'failed'> {
    if (this.timer !== null) {
      this.o.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.sending || this.queue.length === 0) return Promise.resolve('failed');
    this.sending = true;
    let run!: Promise<'sent' | 'dropped' | 'failed'>;
    run = (async (): Promise<'sent' | 'dropped' | 'failed'> => {
      const now = this.o.timers.now();
      const reportedDrops = this.dropped;
      const head = reportedDrops > 0 ? [`(${reportedDrops} older lines were dropped)`] : [];
      const headSize = head.reduce((n, l) => n + l.length, 0);
      const last = this.last;
      const append = last !== null && this.appendMs > 0 && now - last.at < this.appendMs
        && last.content.length + 1 + headSize + (head.length > 0 ? 1 : 0) + this.queue[0]!.length <= LOG_APPEND_MAX;
      const limit = append ? LOG_APPEND_MAX - last!.content.length - 1 : DISCORD_MAX;
      const batch: string[] = [];
      let size = headSize;
      while (this.queue.length > 0 && size + this.queue[0]!.length + (batch.length + head.length > 0 ? 1 : 0) <= limit) {
        const l = this.queue.shift()!;
        size += l.length + (batch.length + head.length > 0 ? 1 : 0);
        batch.push(l);
      }
      const text = capCodePoints(redactSecrets([...head, ...batch].join('\n'), this.o.secrets), DISCORD_MAX);
      try {
        const hadThread = this.thread !== null;
        this.thread ??= (await this.o.host.findThread(this.name)) ?? (await this.o.host.createThread(this.name));
        if (!hadThread && this.thread.id) {
          this.o.onThreadResolved?.({ id: this.thread.id, url: this.thread.url ?? null });
        }
        const appendedContent = append && this.thread.edit
          ? redactSecrets(`${last!.content}\n${text}`, this.o.secrets)
          : null;
        if (appendedContent !== null && appendedContent.length <= DISCORD_MAX && this.thread.edit) {
          try {
            await this.thread.edit(last!.id, appendedContent);
            this.last = { id: last!.id, content: appendedContent, at: last!.at };
          } catch (err) {
            // A deleted message, or an HTTP 400 for the edit (such as 50083 for an archived thread), says
            // nothing about the batch text, so the batch goes out as a new message. A 400 from that send
            // still drops the batch below.
            if (!cardIsGone(err) && !isHttp400(err)) throw err;
            this.last = null;
            const id = await this.thread.send(text, { silent: this.o.silent ?? true });
            this.last = typeof id === 'string' ? { id, content: text, at: now } : null;
          }
        } else {
          const id = await this.thread.send(text, { silent: this.o.silent ?? true });
          this.last = typeof id === 'string' && this.thread.edit ? { id, content: text, at: now } : null;
        }
        this.dropped = Math.max(0, this.dropped - reportedDrops);
        this.failures = 0;
        this.warned = false;
        return 'sent';
      } catch (err) {
        if (isHttp400(err)) {
          // Drop permanently rejected payloads rather than retrying an invalid HTTP 400 batch forever,
          // and clear the cached thread in case HTTP 400 came from a locked/archived thread.
          this.dropped = Math.max(0, this.dropped - reportedDrops);
          this.thread = null;
          this.last = null;
          this.o.log(`adventure log: dropped invalid batch (HTTP 400): ${errText(err)}`);
          return 'dropped';
        }
        this.failures++;
        this.queue.unshift(...batch);
        this.thread = null;
        this.last = null;
        if (!this.warned) this.o.log(`adventure log: send failed: ${errText(err)}`);
        this.warned = true;
        return 'failed';
      } finally {
        // A failed send waits for the backoff interval, so a broken thread does not cause a fast retry loop.
        this.lastSent = this.o.timers.now();
        this.sending = false;
        if (this.inflight === run) this.inflight = null;
        this.schedule();
      }
    })();
    this.inflight = run;
    return run;
  }

  private get name(): string {
    return this.o.name ?? LOG_THREAD_NAME;
  }
}
