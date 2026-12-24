import { describe, expect, test } from 'bun:test';
import type { JobCgroup } from './cgroup';
import { allBoxPidsInSubCgroup, readTail, superviseChild, type BoxProcessAdapter, type SupervisedChild } from './supervise';

const encoder = new TextEncoder();

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      if (text) c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

function makeFakeCgroup(overrides: Partial<JobCgroup> = {}): JobCgroup {
  return {
    path: '/tmp/fake-cg',
    controllers: ['memory', 'pids'],
    setLimits: () => ({ ok: true }),
    addProcess: () => ({ ok: true }),
    pids: () => [],
    killAll: () => ({ ok: true }),
    createJobCgroup: () => ({ ok: false, reason: 'nested' }),
    remove: () => ({ ok: true }),
    ...overrides,
  };
}

describe('superviseChild', () => {
  test('captures bounded 64k tails on normal exit and clears without lockout', async () => {
    const outLong = `${'a'.repeat(70_000)}TAIL_OUT`;
    const child: SupervisedChild = {
      pid: 101,
      exitCode: 0,
      exited: Promise.resolve(0),
      stdout: streamOf(outLong),
      stderr: streamOf('err-msg'),
      kill: () => {},
    };

    const res = await superviseChild({
      child,
      timeoutMs: 5_000,
    });

    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(res.aborted).toBe(false);
    expect(res.exitOutcome).toBe('exited');
    expect(res.lockout).toEqual({
      lockedOut: false,
      permanent: false,
      reason: null,
      keepSubCgroup: false,
    });
    expect(res.stdout.length).toBe(64_000);
    expect(res.stdout.endsWith('TAIL_OUT')).toBe(true);
    expect(res.stdoutDropped).toBe(outLong.length - 64_000);
    expect(res.stderr).toBe('err-msg');
    expect(res.stderrDropped).toBe(0);
  });

  test('keeps only the 64k tail when a job output pipe errors after more than the window', async () => {
    // Two chunks stay under the in-loop trim threshold (2x the window), then the pipe errors.
    const chunks = [`${'a'.repeat(40_000)}`, `${'b'.repeat(39_992)}TAIL_OUT`];
    let pulls = 0;
    const erroringStream = new ReadableStream<Uint8Array>({
      pull(c) {
        const chunk = chunks[pulls++];
        if (chunk !== undefined) c.enqueue(encoder.encode(chunk));
        else c.error(new Error('pipe broke'));
      },
    });
    const child: SupervisedChild = {
      pid: 110,
      exitCode: 0,
      exited: Promise.resolve(0),
      stdout: erroringStream,
      stderr: streamOf(''),
      kill: () => {},
    };

    const res = await superviseChild({ child, timeoutMs: 5_000 });

    const total = chunks.join('').length;
    expect(total).toBeGreaterThan(64_000);
    expect(res.stdout.length).toBe(64_000);
    expect(res.stdout.endsWith('TAIL_OUT')).toBe(true);
    expect(res.stdoutDropped).toBe(total - 64_000);
  });

  test('fires deadlineTimer, sends TERM then escalates to KILL after killGraceMs', async () => {
    const events: string[] = [];
    let resolveExit!: (code: number) => void;
    const child: SupervisedChild = {
      pid: 102,
      exitCode: null,
      exited: new Promise<number>(r => { resolveExit = r; }),
      stdout: streamOf(''),
      stderr: streamOf(''),
      kill: sig => {
        events.push(`child:${String(sig)}`);
        if (sig === 'SIGKILL') {
          child.exitCode = 137;
          resolveExit(137);
        }
      },
    };
    const adapter: BoxProcessAdapter = {
      signal: sig => {
        events.push(`adapter:${sig}`);
        return { status: 'clean' };
      },
      reapSweep: () => {
        events.push('reap');
        return { status: 'clean' };
      },
    };

    const res = await superviseChild({
      child,
      timeoutMs: 15,
      deadlineBufferMs: 10,
      killGraceMs: 25,
      adapter,
    });

    expect(res.timedOut).toBe(true);
    expect(res.aborted).toBe(false);
    expect(res.exitCode).toBe(137);
    expect(res.exitOutcome).toBe('exited');
    expect(res.lockout.lockedOut).toBe(false);
    expect(events).toEqual(['child:SIGTERM', 'adapter:TERM', 'child:SIGKILL', 'adapter:KILL', 'reap']);
  });

  test('escalates kill timer sooner when shutdown abort follows normal timeout/abort', async () => {
    const signals: Array<{ sig: string; at: number }> = [];
    const started = Date.now();
    let resolveExit!: (code: number) => void;
    const child: SupervisedChild = {
      pid: 103,
      exitCode: null,
      exited: new Promise<number>(r => { resolveExit = r; }),
      stdout: streamOf(''),
      stderr: streamOf(''),
      kill: sig => {
        signals.push({ sig: String(sig), at: Date.now() - started });
        if (sig === 'SIGKILL') {
          child.exitCode = 137;
          resolveExit(137);
        }
      },
    };

    const ac = new AbortController();
    setTimeout(() => ac.abort('shutdown'), 35);

    const res = await superviseChild({
      child,
      timeoutMs: 10,
      deadlineBufferMs: 5,
      killGraceMs: 1_500,
      shutdownGraceMs: 20,
      signal: ac.signal,
    });

    expect(res.timedOut).toBe(true);
    expect(res.aborted).toBe(true);
    expect(res.durationMs).toBeLessThan(400);
    expect(signals.map(s => s.sig)).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
  });

  test('runs 5 kill sweeps then marks stuck, aborts open pipes, and computes lockout verdict', async () => {
    const logs: string[] = [];
    const kills: string[] = [];
    let cgroupKills = 0;
    const openStream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(encoder.encode('buffered-before-stuck')); },
    });

    const childNoReaper: SupervisedChild = {
      pid: 104,
      exitCode: null,
      exited: new Promise<number>(() => {}),
      stdout: openStream,
      stderr: streamOf(''),
      kill: sig => { kills.push(String(sig)); },
    };
    const ac1 = new AbortController();
    ac1.abort('shutdown');

    const stuckNoReaper = await superviseChild({
      child: childNoReaper,
      timeoutMs: 1_000,
      shutdownGraceMs: 10,
      killSweepIntervalMs: 10,
      signal: ac1.signal,
      log: l => logs.push(l),
      logPrefix: '[test-sup]',
    });

    // 1 initial SIGKILL + 5 sweep SIGKILLs = 6 total.
    expect(kills.filter(k => k === 'SIGKILL').length).toBe(6);
    expect(stuckNoReaper.exitOutcome).toBe('stuck');
    expect(stuckNoReaper.stdout).toBe('buffered-before-stuck');
    expect(stuckNoReaper.lockout).toEqual({
      lockedOut: true,
      permanent: true,
      reason: 'previous job did not exit after SIGKILL sweeps and processes remain alive',
      keepSubCgroup: false,
    });
    expect(logs).toEqual(['[test-sup] warning: job child did not exit after SIGKILL sweeps']);

    // With subCgroup having live PIDs -> recoverable (non-permanent) lockout and keepSubCgroup=true.
    const ac2 = new AbortController();
    ac2.abort('shutdown');
    const stuckWithCg = await superviseChild({
      child: {
        pid: 105,
        exitCode: null,
        exited: new Promise<number>(() => {}),
        stdout: streamOf(''),
        stderr: streamOf(''),
        kill: () => {},
      },
      timeoutMs: 1_000,
      shutdownGraceMs: 10,
      killSweepIntervalMs: 10,
      signal: ac2.signal,
      subCgroup: makeFakeCgroup({
        pids: () => [105],
        killAll: () => { cgroupKills++; return { ok: false, reason: 'busy' }; },
      }),
      log: () => {},
    });

    expect(cgroupKills).toBeGreaterThanOrEqual(7);
    expect(stuckWithCg.exitOutcome).toBe('stuck');
    expect(stuckWithCg.lockout.lockedOut).toBe(true);
    expect(stuckWithCg.lockout.permanent).toBe(false);
    expect(stuckWithCg.lockout.keepSubCgroup).toBe(true);
  });

  test('drains hung pipes up to pipeDrainMs after child exits and preserves buffered bytes', async () => {
    const child: SupervisedChild = {
      pid: 106,
      exitCode: 0,
      exited: Promise.resolve(0),
      stdout: new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(encoder.encode('partial-out')); },
      }),
      stderr: streamOf('done-err'),
      kill: () => {},
    };

    const res = await superviseChild({
      child,
      timeoutMs: 5_000,
      pipeDrainMs: 25,
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('partial-out');
    expect(res.stderr).toBe('done-err');
    expect(res.lockout.lockedOut).toBe(false);
  });

  test('runs post-exit reapSweep up to 5 times and enforces hook ordering', async () => {
    const order: string[] = [];
    let sweeps = 0;
    const adapter: BoxProcessAdapter = {
      signal: () => ({ status: 'clean' }),
      reapSweep: () => {
        sweeps++;
        order.push(`reap:${sweeps}`);
        return sweeps < 3 ? { status: 'matched' } : { status: 'clean' };
      },
    };
    const subCgroup = makeFakeCgroup({
      killAll: () => { order.push('cgroupKill'); return { ok: true }; },
    });
    const ac = new AbortController();
    ac.abort();

    const okRes = await superviseChild({
      child: {
        pid: 107,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: streamOf(''),
        stderr: streamOf(''),
        kill: () => {},
      },
      timeoutMs: 5_000,
      signal: ac.signal,
      subCgroup,
      adapter,
      pkillSleepMs: 5,
      onStop: () => order.push('onStop'),
      beforePostExitReap: () => { order.push('beforeReap'); },
      afterPostExitReap: () => { order.push('afterReap'); },
    });

    expect(okRes.lockout.lockedOut).toBe(false);
    expect(order).toEqual(['onStop', 'beforeReap', 'cgroupKill', 'reap:1', 'reap:2', 'reap:3', 'afterReap']);

    // The kill reported a process that was still ending. The sweeps and the last read find none: no lockout.
    const lateRes = await superviseChild({
      child: { pid: 110, exitCode: 0, exited: Promise.resolve(0), stdout: streamOf('result'), stderr: streamOf(''), kill: () => {} },
      timeoutMs: 5_000,
      pkillSleepMs: 2,
      subCgroup: makeFakeCgroup({ pids: () => [], killAll: () => ({ ok: false, reason: 'Processes still in the cgroup' }) }),
      adapter: { signal: () => ({ status: 'clean' }), reapSweep: () => ({ status: 'clean' }) },
      log: () => {},
    });
    expect(lateRes).toMatchObject({ stdout: 'result', lockout: { lockedOut: false, keepSubCgroup: false } });

    // Exhausted 5 matched sweeps -> permanent lockout.
    let matchedCount = 0;
    const exhaustedRes = await superviseChild({
      child: {
        pid: 108,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: streamOf(''),
        stderr: streamOf(''),
        kill: () => {},
      },
      timeoutMs: 5_000,
      pkillSleepMs: 2,
      adapter: {
        signal: () => ({ status: 'clean' }),
        reapSweep: () => { matchedCount++; return { status: 'matched' }; },
      },
    });
    expect(matchedCount).toBe(5);
    expect(exhaustedRes.lockout.lockedOut).toBe(true);
    expect(exhaustedRes.lockout.permanent).toBe(true);
  });

  test('captures critical failure from async TERM signal before returning verdict', async () => {
    let resolveExit!: (code: number) => void;
    const child: SupervisedChild = {
      pid: 109,
      exitCode: null,
      exited: new Promise<number>(r => { resolveExit = r; }),
      stdout: streamOf(''),
      stderr: streamOf(''),
      kill: () => {},
    };
    const ac = new AbortController();

    const promise = superviseChild({
      child,
      timeoutMs: 5_000,
      signal: ac.signal,
      adapter: {
        signal: async sig => {
          await Bun.sleep(15);
          return { status: 'critical', error: `box pkill -${sig} failed: perm denied` };
        },
        reapSweep: () => ({ status: 'clean' }),
      },
    });

    ac.abort();
    // Child exits before async signal('TERM') finishes.
    setTimeout(() => {
      child.exitCode = 0;
      resolveExit(0);
    }, 2);

    const res = await promise;
    expect(res.lockout).toEqual({
      lockedOut: true,
      permanent: true,
      reason: 'box pkill -TERM failed: perm denied',
      keepSubCgroup: false,
    });
  });

  test('F-010: keeps stuckCgroup lockout recoverable when all surviving UID PIDs are inside subCgroup, and permanent when any UID PID escapes or listPids fails', async () => {
    const baseChild = (pid: number): SupervisedChild => ({
      pid,
      exitCode: 0,
      exited: Promise.resolve(0),
      stdout: streamOf(''),
      stderr: streamOf(''),
      kill: () => {},
    });

    // 1. All surviving UID PIDs are trapped inside subCgroup -> recoverable (permanent: false).
    const trappedRes = await superviseChild({
      child: baseChild(701),
      timeoutMs: 5_000,
      pkillSleepMs: 1,
      subCgroup: makeFakeCgroup({
        pids: () => [701],
        killAll: () => ({ ok: false, reason: 'still alive' }),
      }),
      adapter: {
        signal: () => ({ status: 'clean' }),
        reapSweep: () => ({ status: 'matched' }),
        listPids: () => [701],
      },
      log: () => {},
    });
    expect(trappedRes.lockout.lockedOut).toBe(true);
    expect(trappedRes.lockout.permanent).toBe(false);
    expect(trappedRes.lockout.keepSubCgroup).toBe(true);

    // 2. An extra UID PID exists outside subCgroup -> permanent (permanent: true).
    const escapedRes = await superviseChild({
      child: baseChild(702),
      timeoutMs: 5_000,
      pkillSleepMs: 1,
      subCgroup: makeFakeCgroup({
        pids: () => [702],
        killAll: () => ({ ok: false, reason: 'still alive' }),
      }),
      adapter: {
        signal: () => ({ status: 'clean' }),
        reapSweep: () => ({ status: 'matched' }),
        listPids: () => [702, 799],
      },
      log: () => {},
    });
    expect(escapedRes.lockout.lockedOut).toBe(true);
    expect(escapedRes.lockout.permanent).toBe(true);

    // 3. listPids fails (returns null) -> fail closed permanent: true.
    const failedListRes = await superviseChild({
      child: baseChild(703),
      timeoutMs: 5_000,
      pkillSleepMs: 1,
      subCgroup: makeFakeCgroup({
        pids: () => [703],
        killAll: () => ({ ok: false, reason: 'still alive' }),
      }),
      adapter: {
        signal: () => ({ status: 'clean' }),
        reapSweep: () => ({ status: 'matched' }),
        listPids: () => null,
      },
      log: () => {},
    });
    expect(failedListRes.lockout.lockedOut).toBe(true);
    expect(failedListRes.lockout.permanent).toBe(true);
  });

  test('M2 & L3: fails closed on readPidsResult error and guards readTail keep <= 0', async () => {
    const unreadableCg = makeFakeCgroup({
      readPidsResult: () => ({ ok: false, reason: 'Cannot read cgroup.procs: EACCES' }),
    });
    expect(await allBoxPidsInSubCgroup({ listPids: () => [123] }, unreadableCg)).toBe(false);

    const res = await superviseChild({
      child: {
        pid: 801,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: streamOf(''),
        stderr: streamOf(''),
        kill: () => {},
      },
      timeoutMs: 5_000,
      subCgroup: unreadableCg,
      log: () => {},
    });
    expect(res.lockout.lockedOut).toBe(true);
    expect(res.lockout.permanent).toBe(true);
    expect(res.lockout.reason).toContain('EACCES');
    expect(res.lockout.keepSubCgroup).toBe(true);

    expect(await readTail(streamOf('abcdef'), 0)).toEqual({ text: '', dropped: 6 });
    expect(await readTail(streamOf('abcdef'), -3)).toEqual({ text: '', dropped: 6 });
  });

  test('prefers killAllAsync when provided (preserving hook ordering) and falls back to killAll when omitted', async () => {
    const order: string[] = [];
    let syncCalls = 0;
    let asyncCalls = 0;
    let resolveExit!: (code: number) => void;
    const child: SupervisedChild = {
      pid: 901,
      exitCode: null,
      exited: new Promise<number>(r => { resolveExit = r; }),
      stdout: streamOf(''),
      stderr: streamOf(''),
      kill: sig => {
        if (sig === 'SIGKILL') {
          child.exitCode = 137;
          resolveExit(137);
        }
      },
    };
    const ac = new AbortController();
    ac.abort('shutdown');

    const asyncRes = await superviseChild({
      child,
      timeoutMs: 5_000,
      shutdownGraceMs: 10,
      signal: ac.signal,
      subCgroup: makeFakeCgroup({
        killAll: () => {
          syncCalls++;
          order.push('sync');
          return { ok: true };
        },
        killAllAsync: async () => {
          asyncCalls++;
          order.push('async-start');
          await Bun.sleep(10);
          order.push('async-end');
          return { ok: true };
        },
      }),
      adapter: {
        signal: () => ({ status: 'clean' }),
        reapSweep: () => {
          order.push('reap');
          return { status: 'clean' };
        },
      },
      beforePostExitReap: () => { order.push('beforeReap'); },
      afterPostExitReap: () => { order.push('afterReap'); },
    });

    expect(asyncRes.lockout.lockedOut).toBe(false);
    expect(syncCalls).toBe(0);
    expect(asyncCalls).toBe(2); // once in killOnce, once in post-exit reap
    // killOnce's async call finishes before post-exit reap starts; post-exit reap finishes between beforeReap and reap/afterReap.
    expect(order.indexOf('async-end')).toBeLessThan(order.lastIndexOf('async-start'));
    expect(order.indexOf('beforeReap')).toBeLessThan(order.lastIndexOf('async-start'));
    expect(order.lastIndexOf('async-start')).toBeLessThan(order.lastIndexOf('async-end'));
    expect(order.lastIndexOf('async-end')).toBeLessThan(order.indexOf('reap'));
    expect(order.indexOf('reap')).toBeLessThan(order.indexOf('afterReap'));

    // Without killAllAsync, superviseChild falls back to sync killAll.
    let fallbackSyncCalls = 0;
    const fallbackRes = await superviseChild({
      child: {
        pid: 902,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: streamOf(''),
        stderr: streamOf(''),
        kill: () => {},
      },
      timeoutMs: 5_000,
      subCgroup: makeFakeCgroup({
        killAll: () => {
          fallbackSyncCalls++;
          return { ok: true };
        },
      }),
    });
    expect(fallbackRes.lockout.lockedOut).toBe(false);
    expect(fallbackSyncCalls).toBe(1);
  });
});
