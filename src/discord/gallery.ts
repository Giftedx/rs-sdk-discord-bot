// A thread with the frame (or the portrait) of each level milestone and each death. No pings, a cap per hour.
import type { GameEvent } from '../events/diff';
import { errText } from '../shared/runtime';
import { sanitizeDiscordText, type SecretSource } from '../shared/sanitize';
import { logLine, type LogThread, type LogThreadHost } from './adventure-log';
import { isMajorTotalLevel, isMilestone, MILESTONE_LEVELS } from './posts';
import type { Logger, Timers } from './types';

export const GALLERY_THREAD_NAME = 'gallery';
export const GALLERY_MAX_PER_HOUR = 6;
const HOUR = 3_600_000;

export interface GalleryOptions {
  host: LogThreadHost;
  secrets: SecretSource;
  /** Character/account names to redact as whole words (even when 3 characters). */
  names?: string[];
  /** Strip embedded occurrences of names too. Defaults to true when names is non-empty. */
  embedNames?: boolean;
  timers: Timers;
  log: Logger;
  /** The newest game frame as a PNG, or null. */
  frame: () => Promise<Uint8Array | null>;
  /** Used when there is no frame, for example a drawn character picture. */
  portrait?: () => Promise<Uint8Array | null>;
  name?: string;
  maxPerHour?: number;
  /** Default true. */
  silent?: boolean;
  /** The skill levels that get a picture, the same as the main posts. Default MILESTONE_LEVELS. */
  milestoneLevels?: readonly number[];
  /** Optional callback invoked once the thread is found or created. */
  onThreadResolved?: (info: { id: string; url: string | null }) => void;
}

/** True for the events that get a picture: a level milestone, major total level, a finished quest, or a death. */
export function isGalleryEvent(e: GameEvent, levels: readonly number[] = MILESTONE_LEVELS): boolean {
  return e.kind === 'death'
    || e.kind === 'quest'
    || (e.kind === 'level_up' && isMilestone(e, levels))
    || (e.kind === 'total_level' && isMajorTotalLevel(e.total));
}

export class Gallery {
  // One promise for the thread, so that events at the same moment find or make one thread.
  private thread: Promise<LogThread> | null = null;
  private sent: { at: number }[] = [];

  constructor(private readonly o: GalleryOptions) {}

  /** Posts a picture for a milestone or a death. Returns true if a post went out. */
  async onEvent(
    e: GameEvent,
    frameOverride?: Promise<Uint8Array | null> | Uint8Array | null,
    extraFrames?: Uint8Array[],
  ): Promise<boolean> {
    const levels = this.o.milestoneLevels && this.o.milestoneLevels.length > 0 ? this.o.milestoneLevels : MILESTONE_LEVELS;
    if (!isGalleryEvent(e, levels)) return false;
    const now = this.o.timers.now();
    this.sent = this.sent.filter((s) => s.at > now - HOUR);
    const max = this.o.maxPerHour ?? GALLERY_MAX_PER_HOUR;
    if (this.sent.length >= max) {
      this.o.log(`gallery: hourly cap of ${max} reached, picture dropped`);
      return false;
    }
    const slot = { at: now };
    this.sent.push(slot);
    let pendingThread: Promise<LogThread> | null = null;
    try {
      const override = frameOverride !== undefined && frameOverride !== null
        ? await Promise.resolve(frameOverride).catch(() => null)
        : null;
      const png = override ?? (await this.o.frame().catch(() => null)) ?? (await this.o.portrait?.().catch(() => null)) ?? null;
      if (!png) {
        const i = this.sent.indexOf(slot);
        if (i >= 0) this.sent.splice(i, 1);
        return false;
      }
      const name = this.o.name ?? GALLERY_THREAD_NAME;
      const hadThread = this.thread !== null;
      this.thread ??= this.o.host.findThread(name).then(t => t ?? this.o.host.createThread(name));
      pendingThread = this.thread;
      const thread = await pendingThread;
      if (!hadThread && thread.id) {
        this.o.onThreadResolved?.({ id: thread.id, url: thread.url ?? null });
      }
      const names = this.o.names ?? [];
      const embedNames = this.o.embedNames ?? names.length > 0;
      const text = sanitizeDiscordText(logLine(e), this.o.secrets, names, 'my character', undefined, embedNames, true);
      // The strip often ends with the frame that the post shows already.
      const pictures = [png];
      for (const f of extraFrames ?? []) if (f && f.byteLength > 0 && !pictures.some((p) => Buffer.compare(p, f) === 0)) pictures.push(f);
      await thread.send(text, { png, ...(pictures.length > 1 ? { extra: pictures.slice(1) } : {}), silent: this.o.silent ?? true });
      return true;
    } catch (err) {
      const i = this.sent.indexOf(slot);
      if (i >= 0) this.sent.splice(i, 1);
      if (pendingThread && this.thread === pendingThread) this.thread = null;
      this.o.log(`gallery: send failed: ${errText(err)}`);
      return false;
    }
  }
}
