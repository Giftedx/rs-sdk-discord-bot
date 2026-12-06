import { errText } from '../shared/runtime';
import { TabNotReadyError, type FrameMode } from './game-tab';

const isTransientRigError = (err: unknown) =>
  err instanceof TabNotReadyError
  || (err instanceof Error && /Execution context|Target closed|Session closed|Protocol error|Navigating/i.test(err.message));

export interface FrameSource {
  frame(mode: FrameMode): Promise<Uint8Array>;
  // When present: a frame is dropped if the tab is not in the game after the capture.
  inGame?(): Promise<boolean>;
  // When present: distinguishes a transient map load from an actual logout in the log.
  loggedIn?(): Promise<boolean>;
  // When present: checkRig() runs it once; a failure turns frames off for this tab.
  selfCheck?(): Promise<void>;
}

export interface StoredFrame {
  at: number;
  png: Uint8Array;
}

export interface FrameTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface FrameStoreOptions {
  source: FrameSource;
  intervalMs?: number; // default 5_000
  keep?: number;       // default 12
  now?: () => number;
  timers?: FrameTimers;
  log?: (line: string) => void;
  onFrame?: (frame: StoredFrame) => void;
}

export interface FrameStore {
  start(): void;
  stop(): void;
  readonly active: boolean;
  latest(): StoredFrame | null;
  // Oldest first.
  all(): StoredFrame[];
  // One capture. False when it was skipped (inactive, a capture runs, tab out of the game) or it failed.
  tick(): Promise<boolean>;
  // Runs selfCheck of the source the first time only. False when the rig check failed: then
  // frames stay off for this tab. Call it after the first login.
  checkRig(): Promise<boolean>;
  readonly disabled: boolean;
}

const defaultTimers: FrameTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: h => clearInterval(h as ReturnType<typeof setInterval>),
};

export function createFrameStore(opts: FrameStoreOptions): FrameStore {
  const intervalMs = opts.intervalMs ?? 5_000;
  const keep = opts.keep ?? 12;
  const now = opts.now ?? Date.now;
  const timers = opts.timers ?? defaultTimers;
  const log = opts.log ?? (() => {});
  const frames: StoredFrame[] = [];
  let handle: unknown = null;
  let busy = false;
  // A capture that ends after stop() belongs to an old run and is not stored.
  let run = 0;
  let rig: Promise<boolean> | null = null;
  let disabled = false;

  async function tick(): Promise<boolean> {
    if (handle === null || busy) return false;
    busy = true;
    const myRun = run;
    try {
      if (opts.source.inGame) {
        const readyBefore = await opts.source.inGame().catch(() => false);
        if (!readyBefore) {
          const loading = opts.source.loggedIn ? await opts.source.loggedIn().catch(() => false) : false;
          log(loading ? 'frame store: frame skipped: the map is loading' : 'frame store: frame dropped: the tab is out of the game');
          return false;
        }
        if (myRun !== run || handle === null) return false;
      }
      const png = await opts.source.frame('view');
      if (myRun !== run || handle === null) return false;
      if (opts.source.inGame) {
        const ready = await opts.source.inGame().catch(() => false);
        if (!ready) {
          const loading = opts.source.loggedIn ? await opts.source.loggedIn().catch(() => false) : false;
          log(loading ? 'frame store: frame skipped: the map is loading' : 'frame store: frame dropped: the tab left the game during the capture');
          return false;
        }
        if (myRun !== run || handle === null) return false;
      }
      const stored: StoredFrame = { at: now(), png };
      frames.push(stored);
      if (frames.length > keep) frames.splice(0, frames.length - keep);
      try { opts.onFrame?.(stored); } catch { /* a failing listener must not stop the frame store */ }
      return true;
    } catch (err) {
      log(`frame store: capture skipped: ${errText(err)}`);
      return false;
    } finally {
      busy = false;
    }
  }

  return {
    start() {
      if (handle !== null || disabled) return;
      run++;
      handle = timers.setInterval(() => void tick(), intervalMs);
      void tick();
    },
    stop() {
      if (handle === null) return;
      timers.clearInterval(handle);
      handle = null;
      run++;
    },
    get active() {
      return handle !== null;
    },
    get disabled() {
      return disabled;
    },
    checkRig() {
      if (rig) return rig;
      const check = opts.source.selfCheck;
      rig = !check ? Promise.resolve(true) : check.call(opts.source).then(() => true, (err: unknown) => {
        const msg = errText(err);
        if (isTransientRigError(err)) {
          rig = null;
          log(`frame store: rig check skipped: ${msg}`);
          return false;
        }
        disabled = true;
        frames.length = 0;
        if (handle !== null) { timers.clearInterval(handle); handle = null; run++; }
        log(`FRAMES OFF for this tab: the rig check failed: ${msg}`);
        return false;
      });
      return rig;
    },
    latest: () => frames.at(-1) ?? null,
    all: () => [...frames],
    tick,
  };
}
