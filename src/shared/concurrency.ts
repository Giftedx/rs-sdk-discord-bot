// Shared concurrency, retry, rate-limiting, and shutdown-lifecycle primitives.

/** Resolves after `ms` milliseconds, or immediately if `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    if (signal?.aborted) { resolve(); return; }
    let onAbort: (() => void) | undefined;
    const t = setTimeout(() => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => { clearTimeout(t); resolve(); };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

/**
 * Serializes async operations sharing the same key while allowing distinct keys to run in parallel.
 * An aborted waiter stops waiting at once and rejects with an abort error without running `fn`,
 * while the chain stays ordered for later callers.
 */
export function createKeyedLock() {
  const tails = new Map<string, Promise<void>>();
  return async function withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw abortError(signal);
    }
    const before = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>(r => { release = r; });
    const tail = before.then(() => mine);
    tails.set(key, tail);
    // Delete the key only when this tail settles. An aborted waiter releases early, while the
    // holder before it still runs; a delete then would let the next caller pass that holder.
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    try {
      if (signal) {
        let onAbort: () => void = () => {};
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(abortError(signal));
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          await Promise.race([before, aborted]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
        if (signal.aborted) {
          throw abortError(signal);
        }
      } else {
        await before;
      }
      return await fn();
    } finally {
      release();
    }
  };
}

/** Bounds concurrent async work with a capped waiter queue. */
export function createSemaphore(max: number, maxQueue = 32) {
  const limit = Math.max(1, Math.floor(max));
  const queueCap = Math.max(0, Math.floor(maxQueue));
  let active = 0;
  const waiters: (() => void)[] = [];
  return {
    active: () => active,
    queued: () => waiters.length,
    async acquire<T>(fn: () => Promise<T>): Promise<T> {
      const waited = active >= limit;
      if (waited) {
        if (waiters.length >= queueCap) throw new Error('semaphore queue full');
        await new Promise<void>(resolve => waiters.push(resolve));
      } else {
        active++;
      }
      try {
        return await fn();
      } finally {
        const next = waiters.shift();
        if (next) next();
        else active--;
      }
    },
  };
}

/** Sliding-window rate limiter allowing at most `max` events per key within `windowMs`. */
export function createRateLimit(
  max: number,
  windowMs: number,
  now: () => number = Date.now,
  maxTrackedKeys = 4_096,
) {
  const cap = Math.max(1, maxTrackedKeys);
  const seen = new Map<string, number[]>();
  let lastSweepAt = -Infinity;
  return (key: string): boolean => {
    if (max <= 0) return false;
    const t = now();
    const cutoff = t - windowMs;
    if (seen.size >= cap || (seen.size >= 256 && t - lastSweepAt >= windowMs)) {
      lastSweepAt = t;
      for (const [k, times] of seen) {
        if (times.length === 0 || times[times.length - 1]! <= cutoff) seen.delete(k);
      }
    }
    const prev = seen.get(key);
    const list = prev ? prev.filter(x => x > cutoff) : [];
    if (prev !== undefined) seen.delete(key);
    if (list.length >= max) {
      seen.set(key, list);
      return false;
    }
    list.push(t);
    seen.set(key, list);
    while (seen.size > cap) seen.delete(seen.keys().next().value as string);
    return true;
  };
}

/**
 * Runs `fn`; after each failure waits `delaysMs[i]` and retries. Total attempts are
 * `delaysMs.length + 1` unless aborted via `signal`.
 */
export async function retryBackoff<T>(
  fn: () => Promise<T>,
  opts: {
    delaysMs: readonly number[];
    onRetry?: (err: unknown, n: number) => void;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<T> {
  const wait = opts.sleep ?? sleep;
  for (let n = 1; ; n++) {
    if (opts.signal?.aborted) throw new Error('aborted');
    try {
      return await fn();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const delay = opts.delaysMs[n - 1];
      if (delay === undefined) throw err;
      opts.onRetry?.(err, n);
      await wait(delay, opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}

/**
 * Retries `fn` every `delayMs` until it succeeds, `shouldRetry(err)` is false, `signal` aborts, or
 * `deadlineMs` passes (Infinity: no deadline). A function gives the delay after failure number `n`.
 */
export async function retryUntil<T>(
  fn: () => Promise<T>,
  opts: {
    deadlineMs: number;
    delayMs: number | ((n: number) => number);
    shouldRetry: (err: unknown) => boolean;
    onRetry?: (err: unknown, n: number) => void;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  },
): Promise<T> {
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? sleep;
  const end = now() + opts.deadlineMs;
  for (let n = 1; ; n++) {
    if (opts.signal?.aborted) throw new Error('aborted');
    try {
      return await fn();
    } catch (err) {
      const delayMs = typeof opts.delayMs === 'function' ? opts.delayMs(n) : opts.delayMs;
      if (opts.signal?.aborted || !opts.shouldRetry(err) || now() + delayMs > end) throw err;
      opts.onRetry?.(err, n);
      await wait(delayMs, opts.signal);
      if (opts.signal?.aborted) throw err;
    }
  }
}

/**
 * Coordinates startup abort and awaiting in-flight startup cleanup during shutdown so an early
 * signal cannot skip closing resources or exit before startup settles.
 */
export function createShutdownLifecycle(opts: {
  capMs: number;
  cleanup: () => Promise<void>;
  onShutdown?: () => void;
  onCap?: () => void | Promise<void>;
  capOnCapMs?: number;
  exit: (code: number) => void;
}) {
  const startupAbort = new AbortController();
  let startupDone: Promise<void> | null = null;
  let shutdownPromise: Promise<void> | null = null;

  return {
    startupSignal: startupAbort.signal,
    isShuttingDown: () => shutdownPromise !== null,
    trackStartup<T>(p: Promise<T>, onResolved?: (value: T) => void): Promise<T> {
      startupDone = p.then(
        v => { onResolved?.(v); },
        () => {},
      );
      return p;
    },
    shutdown(code: number): Promise<void> {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        startupAbort.abort();
        let capFired = false;
        let exited = false;
        let capDone: Promise<void> | null = null;
        const exitOnce = () => {
          if (exited) return;
          exited = true;
          opts.exit(code);
        };
        const cap = setTimeout(() => {
          capFired = true;
          capDone = (async () => {
            try {
              if (opts.onCap) {
                let t: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([
                  Promise.resolve().then(() => opts.onCap!()).catch(() => {}),
                  new Promise<void>(r => { t = setTimeout(r, opts.capOnCapMs ?? 2_500); }),
                ]).finally(() => clearTimeout(t));
              }
            } finally {
              exitOnce();
            }
          })();
        }, opts.capMs);
        // The cap stays referenced: cleanup clears it when it settles, and a
        // cleanup that never settles must still end in onCap and exit(code)
        // when no other handle keeps the event loop alive.
        opts.onShutdown?.();
        await startupDone?.catch(() => {});
        try {
          await opts.cleanup();
        } catch {
          /* best-effort */
        } finally {
          clearTimeout(cap);
        }
        if (capDone) {
          await capDone;
        } else if (!capFired) {
          exitOnce();
        }
      })();
      return shutdownPromise;
    },
  };
}
