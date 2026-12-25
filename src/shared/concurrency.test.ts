import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  createKeyedLock,
  createRateLimit,
  createSemaphore,
  createShutdownLifecycle,
  retryBackoff,
  retryUntil,
  sleep,
} from './concurrency';

describe('sleep', () => {
  test('resolves after ms and stops early when signal aborts', async () => {
    const start = Date.now();
    await sleep(15);
    expect(Date.now() - start).toBeGreaterThanOrEqual(5);

    const preAborted = new AbortController();
    preAborted.abort();
    const preStart = Date.now();
    await sleep(5_000, preAborted.signal);
    expect(Date.now() - preStart).toBeLessThan(200);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 5);
    const midStart = Date.now();
    await sleep(5_000, ac.signal);
    expect(Date.now() - midStart).toBeLessThan(200);
  });
});

describe('createKeyedLock', () => {
  test('one key runs one at a time; other keys run at once', async () => {
    const withLock = createKeyedLock();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const a = withLock('box', async () => { order.push('a start'); await gate; order.push('a end'); });
    const b = withLock('box', async () => { order.push('b'); });
    const c = withLock('other', async () => { order.push('c'); });
    await c;
    expect(order).toEqual(['a start', 'c']);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['a start', 'c', 'a end', 'b']);
  });

  test('a failed holder releases the key and an abort rejects without calling fn while preserving waiter ordering', async () => {
    const withLock = createKeyedLock();
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    const order: string[] = [];
    const first = withLock('w', async () => { await gate; order.push('first'); });
    const ac = new AbortController();
    const waiting = withLock('w', async () => { order.push('ran'); }, ac.signal);
    const third = withLock('w', async () => { order.push('third'); });
    ac.abort();
    await expect(waiting).rejects.toThrow(/aborted/i);
    expect(order).toEqual([]);
    open();
    await Promise.all([first, third]);
    expect(order).toEqual(['first', 'third']);
    await expect(withLock('k', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await withLock('k', async () => 7)).toBe(7);
  });

  test('an aborted last waiter does not let a new caller pass the holder', async () => {
    const withLock = createKeyedLock();
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    const holder = withLock('w', async () => { await gate; order.push('holder end'); });
    const ac = new AbortController();
    const waiting = withLock('w', async () => { order.push('aborted'); }, ac.signal);
    ac.abort();
    await expect(waiting).rejects.toThrow(/aborted/i);
    const late = withLock('w', async () => { order.push('late'); });
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([]);
    open();
    await Promise.all([holder, late]);
    expect(order).toEqual(['holder end', 'late']);
  });

  test('F-005: pre-aborted signal rejects immediately without calling fn or blocking subsequent callers, and preserves Error reason', async () => {
    const withLock = createKeyedLock();
    let called = false;

    const acDefault = new AbortController();
    acDefault.abort('stop');
    const errDefault = await withLock('pre', async () => { called = true; }, acDefault.signal).catch(e => e);
    expect(errDefault).toBeInstanceOf(DOMException);
    expect((errDefault as DOMException).name).toBe('AbortError');
    expect(called).toBe(false);

    const customErr = new Error('custom abort');
    const acCustom = new AbortController();
    acCustom.abort(customErr);
    await expect(withLock('pre', async () => { called = true; }, acCustom.signal)).rejects.toBe(customErr);
    expect(called).toBe(false);

    // Waiting abort with Error reason also preserves the Error instance.
    let release!: () => void;
    const hold = withLock('pre', () => new Promise<void>(r => { release = r; }));
    const acWait = new AbortController();
    const waitErr = new Error('wait aborted');
    const waiter = withLock('pre', async () => { called = true; }, acWait.signal);
    acWait.abort(waitErr);
    await expect(waiter).rejects.toBe(waitErr);
    expect(called).toBe(false);
    release();
    await hold;
    expect(await withLock('pre', async () => 'ok')).toBe('ok');
  });
});

describe('createSemaphore', () => {
  test('caps concurrent executions and enforces queue cap', async () => {
    const sem = createSemaphore(2);
    let running = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 6 }, () => sem.acquire(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 10));
      running--;
    })));
    expect(peak).toBe(2);
    expect(sem.active()).toBe(0);

    const bounded = createSemaphore(1, 1);
    let releaseFirst!: () => void;
    const p1 = bounded.acquire(() => new Promise<void>(r => { releaseFirst = r; }));
    const p2 = bounded.acquire(async () => 'second');
    expect(bounded.queued()).toBe(1);
    await expect(bounded.acquire(async () => 'overflow')).rejects.toThrow(/queue full/);
    releaseFirst();
    await p1;
    expect(await p2).toBe('second');
  });

  test('F-001: microtask acquire after p1 settles respects concurrency limit and FIFO order', async () => {
    const sem = createSemaphore(1);
    let release1!: () => void;
    const gate = new Promise<void>(r => { release1 = r; });
    let running = 0;
    let maxConcurrent = 0;
    const order: string[] = [];

    const p1 = sem.acquire(() => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      order.push('p1');
      return gate;
    });
    const p2 = sem.acquire(async () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      order.push('p2');
      await Promise.resolve();
      running--;
    });
    const p3 = gate.then(() => {
      running--;
      return sem.acquire(async () => {
        running++;
        maxConcurrent = Math.max(maxConcurrent, running);
        order.push('p3');
        await Promise.resolve();
        running--;
      });
    });

    release1();
    await Promise.all([p1, p2, p3]);
    expect(maxConcurrent).toBe(1);
    expect(order).toEqual(['p1', 'p2', 'p3']);
    expect(sem.active()).toBe(0);
    expect(sem.queued()).toBe(0);
  });
});

describe('createRateLimit', () => {
  test('allows max per window, per key, evicts expired buckets, and bounds tracked keys', () => {
    let t = 0;
    const allow = createRateLimit(2, 60_000, () => t);
    expect([allow('a'), allow('a'), allow('a'), allow('b')]).toEqual([true, true, false, true]);
    t = 61_000;
    expect(allow('a')).toBe(true);

    let now = 1_000;
    const lru = createRateLimit(1, 10_000, () => now, 3);
    expect(lru('u1')).toBe(true);
    expect(lru('u1')).toBe(false);
    expect(lru('u2')).toBe(true);
    expect(lru('u3')).toBe(true);
    // Refresh u1 so u2 becomes the oldest tracked key, then add u4 -> u2 is evicted.
    expect(lru('u1')).toBe(false);
    expect(lru('u4')).toBe(true);
    expect(lru('u1')).toBe(false);
    expect(lru('u2')).toBe(true);

    // max <= 0 rejects immediately without calling now() or mutating state.
    let zeroNowCalls = 0;
    const denyAll = createRateLimit(0, 10_000, () => { zeroNowCalls++; return 1; });
    expect(denyAll('x')).toBe(false);
    expect(zeroNowCalls).toBe(0);
    const denyNeg = createRateLimit(-1, 10_000, () => { zeroNowCalls++; return 1; });
    expect(denyNeg('x')).toBe(false);
    expect(zeroNowCalls).toBe(0);

    // Throttles expired-key sweeps when >= 256 keys are tracked until windowMs passes or cap is reached.
    const origDelete = Map.prototype.delete;
    let captureDeletes = false;
    const evictedKeys: string[] = [];
    Map.prototype.delete = function (key: unknown): boolean {
      if (captureDeletes && typeof key === 'string' && key.startsWith('old-')) evictedKeys.push(key);
      return origDelete.call(this, key);
    };
    try {
      let sweepNow = 0;
      const cap = 270;
      const throttled = createRateLimit(1, 10_000, () => sweepNow, cap);
      for (let i = 0; i < 200; i++) expect(throttled(`old-${i}`)).toBe(true);
      sweepNow = 5_000;
      for (let i = 0; i < 57; i++) expect(throttled(`mid-${i}`)).toBe(true);
      // The 257th call ran the initial sweep at sweepNow = 5_000 (nothing expired yet).

      // Advance past old-* expiry while staying inside windowMs from the last sweep (5_000 + 10_000).
      sweepNow = 12_000;
      captureDeletes = true;
      for (let i = 0; i < 5; i++) expect(throttled(`new-${i}`)).toBe(true);
      captureDeletes = false;
      expect(evictedKeys).toEqual([]);

      // Once windowMs elapses after the last sweep (t = 15_000), expired keys are evicted.
      sweepNow = 15_000;
      captureDeletes = true;
      expect(throttled('after-window')).toBe(true);
      captureDeletes = false;
      expect(evictedKeys.length).toBe(200);
      expect(throttled('new-0')).toBe(false);
      expect(throttled('after-window')).toBe(false);

      // Reaching cap inside windowMs forces a sweep and evicts expired keys immediately.
      evictedKeys.length = 0;
      sweepNow = 0;
      const capped = createRateLimit(1, 10_000, () => sweepNow, cap);
      for (let i = 0; i < 200; i++) expect(capped(`old-${i}`)).toBe(true);
      sweepNow = 5_000;
      for (let i = 0; i < 57; i++) expect(capped(`mid-${i}`)).toBe(true);
      sweepNow = 12_000;
      captureDeletes = true;
      for (let i = 0; i < cap - 257; i++) expect(capped(`fill-${i}`)).toBe(true);
      expect(evictedKeys).toEqual([]);
      // Next call sees size === cap and sweeps old-* even though windowMs has not elapsed since t = 5_000.
      expect(capped('at-cap')).toBe(true);
      captureDeletes = false;
      expect(evictedKeys.length).toBe(200);
      expect(capped('mid-0')).toBe(false);
      expect(capped('at-cap')).toBe(false);
    } finally {
      Map.prototype.delete = origDelete;
    }
  });
});

describe('retryBackoff', () => {
  test('tries delaysMs.length + 1 times with the given waits, then throws', async () => {
    const waits: number[] = [];
    let calls = 0;
    const p = retryBackoff(async () => { calls++; throw new Error(`no ${calls}`); }, { delaysMs: [1, 2, 4], sleep: async ms => { waits.push(ms); } });
    await expect(p).rejects.toThrow('no 4');
    expect([calls, waits]).toEqual([4, [1, 2, 4]]);
  });

  test('returns the first success and stops immediately on abort', async () => {
    let calls = 0;
    const tries: number[] = [];
    const v = await retryBackoff(async () => { if (++calls < 3) throw new Error('x'); return 'ok'; }, { delaysMs: [5, 5, 5, 5], sleep: async () => {}, onRetry: (_e, n) => tries.push(n) });
    expect([v, calls, tries]).toEqual(['ok', 3, [1, 2]]);

    const ac = new AbortController();
    let abortedTries = 0;
    await expect(retryBackoff(async () => {
      abortedTries++;
      setTimeout(() => ac.abort(), 5);
      throw new Error('fail');
    }, { delaysMs: [5_000, 5_000], signal: ac.signal })).rejects.toThrow('fail');
    expect(abortedTries).toBe(1);
  });
});

describe('retryUntil', () => {
  test('retries until it works, stops on non-retryable errors, gives up at deadline, and aborts during sleep', async () => {
    let t = 0;
    const clock = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    let calls = 0;
    expect(await retryUntil(async () => { if (++calls < 3) throw new Error('down'); return 'ok'; }, { deadlineMs: 60_000, delayMs: 2_000, shouldRetry: () => true, ...clock })).toBe('ok');
    expect(calls).toBe(3);
    await expect(retryUntil(async () => { throw new Error('bad token'); }, { deadlineMs: 60_000, delayMs: 2_000, shouldRetry: () => false, ...clock })).rejects.toThrow('bad token');
    t = 0; calls = 0;
    await expect(retryUntil(async () => { calls++; throw new Error('down'); }, { deadlineMs: 10_000, delayMs: 2_000, shouldRetry: () => true, ...clock })).rejects.toThrow('down');
    expect(calls).toBe(6);

    // With no deadline and a delay that grows, it goes on until it works.
    const waits: number[] = [];
    calls = 0;
    expect(await retryUntil(async () => { if (++calls < 100) throw new Error('down'); return 'up'; }, {
      deadlineMs: Infinity, delayMs: n => Math.min(n * 1_000, 3_000), shouldRetry: () => true, now: clock.now, sleep: async ms => { waits.push(ms); t += ms; },
    })).toBe('up');
    expect(waits.slice(0, 5)).toEqual([1_000, 2_000, 3_000, 3_000, 3_000]);
    expect(waits).toHaveLength(99);

    const ac = new AbortController();
    let abortCalls = 0;
    const p = retryUntil(async () => {
      abortCalls++;
      setTimeout(() => ac.abort(), 5);
      throw new Error('not ready');
    }, { deadlineMs: 30_000, delayMs: 5_000, shouldRetry: () => true, signal: ac.signal });
    await expect(p).rejects.toThrow('not ready');
    expect(abortCalls).toBe(1);
  });
});

describe('createShutdownLifecycle', () => {
  test('aborts startup signal and waits for startup cleanup before closing link and exiting', async () => {
    const events: string[] = [];
    const exits: number[] = [];
    let releaseStartup!: () => void;
    const startupCleaned = new Promise<void>(r => { releaseStartup = r; });

    const lifecycle = createShutdownLifecycle({
      capMs: 5_000,
      cleanup: async () => {
        events.push('cleanup:start');
        if (link) { await link.close(); }
        events.push('cleanup:end');
      },
      exit: code => { exits.push(code); events.push(`exit:${code}`); },
    });

    let link: { close: () => Promise<void> } | null = null;
    const startPromise = (async () => {
      const sig = lifecycle.startupSignal;
      expect(sig.aborted).toBe(false);
      await new Promise<void>(r => { sig.addEventListener('abort', () => r(), { once: true }); });
      events.push('startup:aborted');
      await startupCleaned;
      events.push('startup:cleaned');
      throw new Error('aborted');
    })();
    void lifecycle.trackStartup(startPromise, l => { link = l; }).catch(() => {});

    const shutting = lifecycle.shutdown(0);
    // Repeated shutdown call returns the same promise and preserves exit code 0.
    expect(lifecycle.shutdown(1)).toBe(shutting);
    expect(lifecycle.startupSignal.aborted).toBe(true);
    await Promise.resolve();
    expect(exits).toEqual([]);
    expect(events).toEqual(['startup:aborted']);

    releaseStartup();
    await shutting;
    expect(exits).toEqual([0]);
    expect(events).toEqual(['startup:aborted', 'startup:cleaned', 'cleanup:start', 'cleanup:end', 'exit:0']);
  });

  test('closes link when startup resolves concurrently with shutdown and runs bounded async onCap', async () => {
    const events: string[] = [];
    const exits: number[] = [];
    let link: { close: () => Promise<void> } | null = null;
    let resolveStart!: (v: { close: () => Promise<void> }) => void;
    const startPromise = new Promise<{ close: () => Promise<void> }>(r => { resolveStart = r; });

    const lifecycle = createShutdownLifecycle({
      capMs: 5_000,
      cleanup: async () => {
        await link?.close();
      },
      exit: code => { exits.push(code); events.push(`exit:${code}`); },
    });

    void lifecycle.trackStartup(startPromise, l => { link = l; });
    const shutting = lifecycle.shutdown(0);
    resolveStart({ close: async () => { events.push('link:closed'); } });
    await shutting;
    expect(exits).toEqual([0]);
    expect(events).toEqual(['link:closed', 'exit:0']);

    const capEvents: string[] = [];
    const lc = createShutdownLifecycle({
      capMs: 10,
      capOnCapMs: 500,
      cleanup: () => new Promise<void>(() => {}),
      onCap: async () => {
        await new Promise(r => setTimeout(r, 15));
        capEvents.push('onCap:done');
      },
      exit: code => { capEvents.push(`exit:${code}`); },
    });
    void lc.shutdown(1);
    // capMs and onCap take 25 ms together on an idle machine, and longer with the test files in parallel.
    for (const end = Date.now() + 5_000; capEvents.length < 2 && Date.now() < end;) await new Promise(r => setTimeout(r, 5));
    expect(capEvents).toEqual(['onCap:done', 'exit:1']);
  });

  // bun test keeps the event loop alive, so these cases need a process of their own.
  async function runLifecycleProcess(options: string[]): Promise<{ code: number; stdout: string }> {
    const script = [
      `import { createShutdownLifecycle } from ${JSON.stringify(join(import.meta.dir, 'concurrency.ts'))};`,
      `const lifecycle = createShutdownLifecycle({ ${options.join(', ')} });`,
      'void lifecycle.shutdown(1);',
    ].join('\n');
    const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', script], {
      env: { PATH: process.env.PATH ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const guard = setTimeout(() => proc.kill(), 10_000);
    const code = await proc.exited.finally(() => clearTimeout(guard));
    return { code, stdout: await new Response(proc.stdout).text() };
  }

  test('a fatal shutdown whose cleanup never settles runs onCap and exits with its code when nothing else keeps the process alive', async () => {
    const { code, stdout } = await runLifecycleProcess([
      'capMs: 50',
      'cleanup: () => new Promise(() => {})',
      "onCap: () => { console.log('onCap ran'); }",
      'exit: code => process.exit(code)',
    ]);
    expect(stdout).toContain('onCap ran');
    expect(code).toBe(1);
  }, 15_000);

  test('a shutdown whose cleanup settles does not keep the process alive until the cap', async () => {
    const { code, stdout } = await runLifecycleProcess([
      'capMs: 60_000',
      'cleanup: async () => {}',
      "onCap: () => { console.log('onCap ran'); }",
      'exit: code => { console.log(`exit(${code})`); }',
    ]);
    expect(stdout).toBe('exit(1)\n');
    expect(code).toBe(0);
  }, 15_000);

  test('F-002: rejecting cleanup still clears cap timer and always calls exit', async () => {
    const exits: number[] = [];
    let capFired = false;
    const lc = createShutdownLifecycle({
      capMs: 25,
      cleanup: async () => {
        throw new Error('cleanup failed');
      },
      onCap: () => {
        capFired = true;
      },
      exit: code => {
        exits.push(code);
      },
    });

    await lc.shutdown(0);
    expect(exits).toEqual([0]);
    await new Promise(r => setTimeout(r, 50));
    expect(capFired).toBe(false);
    expect(exits).toEqual([0]);
  });

  test('cleanup resolving while onCap is running does not cut off onCap or call exit twice', async () => {
    const events: string[] = [];
    const exits: number[] = [];
    let releaseCleanup!: () => void;
    let releaseOnCap!: () => void;
    let onCapStarted!: () => void;
    const onCapStartPromise = new Promise<void>(r => { onCapStarted = r; });

    const lc = createShutdownLifecycle({
      capMs: 10,
      capOnCapMs: 500,
      cleanup: () => new Promise<void>(r => { releaseCleanup = r; }),
      onCap: async () => {
        events.push('onCap:start');
        onCapStarted();
        await new Promise<void>(r => { releaseOnCap = r; });
        events.push('onCap:end');
      },
      exit: code => {
        exits.push(code);
        events.push(`exit:${code}`);
      },
    });

    const shutting = lc.shutdown(2);
    await onCapStartPromise;
    // cleanup resolves right in the middle of onCap().
    releaseCleanup();
    await new Promise(r => setTimeout(r, 15));
    expect(exits).toEqual([]);
    expect(events).toEqual(['onCap:start']);

    releaseOnCap();
    await shutting;
    expect(exits).toEqual([2]);
    expect(events).toEqual(['onCap:start', 'onCap:end', 'exit:2']);
  });
});
