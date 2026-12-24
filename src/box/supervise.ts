// Shared child-process supervision for box jobs: deadline and abort handling,
// SIGTERM -> SIGKILL grace escalation, 5-iteration kill sweeps, bounded tail pipe capture,
// post-exit cgroup + reap sweeps, and fail-closed lockout verdict.
import type { CgroupResult, JobCgroup } from './cgroup';

export const KILL_GRACE_MS = 3_000;
/** An abort with the reason 'shutdown' (the bot stops) kills the job after this short grace. */
export const SHUTDOWN_GRACE_MS = 500;
export const PKILL_REAP_DELAY_MS = 25;

const KILL_SWEEP_COUNT = 5;
const KILL_SWEEP_INTERVAL_MS = 1_000;
const DEADLINE_BUFFER_MS = 15_000;
const PIPE_DRAIN_MS = 5_000;
const PIPE_TAIL_CHARS = 64_000;
const REAP_SWEEP_COUNT = 5;

/**
 * Reads a stream and keeps only its last `keep` characters, so that a job that prints without
 * end cannot fill the memory of the bot. `dropped` counts the characters it did not keep. The
 * window must be much larger than OUTPUT_TAIL_CHARS: a secret cut at the start of the window
 * is then outside the final tail, and redactAll still sees every whole secret in the tail.
 */
export async function readTail(
  stream: ReadableStream<Uint8Array>,
  keep = 64_000,
  signal?: AbortSignal,
): Promise<{ text: string; dropped: number }> {
  const safeKeep = Math.max(0, Math.floor(keep));
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let dropped = 0;
  const trimToKeep = () => {
    if (safeKeep === 0) {
      dropped += text.length;
      text = '';
      return;
    }
    dropped += text.length - safeKeep;
    text = text.slice(-safeKeep).toWellFormed();
  };
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      text += decoder.decode(value, { stream: !done });
      if (text.length > safeKeep * 2 || (done && text.length > safeKeep)) trimToKeep();
      if (done) return { text: text.toWellFormed(), dropped };
    }
  } catch {
    // A stream error ends the read early; the result still keeps only the last `keep` characters.
    if (text.length > safeKeep) trimToKeep();
    return { text: text.toWellFormed(), dropped };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export interface SupervisedChild {
  pid: number;
  exitCode: number | null;
  exited: Promise<number>;
  stdout?: unknown;
  stderr?: unknown;
  kill(signal?: string | number): void;
}

export interface BoxReapResult {
  status: 'clean' | 'matched' | 'critical';
  error?: string;
}

export interface BoxProcessAdapter {
  /** Signals all processes owned by the box user (TERM on stop, KILL during escalation sweeps). */
  signal(sig: 'TERM' | 'KILL'): void | BoxReapResult | Promise<BoxReapResult | void>;
  /** Performs one post-exit reap sweep (e.g. pkill -KILL). Supervise loops up to 5 times. */
  reapSweep(): BoxReapResult | Promise<BoxReapResult>;
  /** Lists surviving PIDs owned by the box user, or null if listing failed/unavailable. */
  listPids?(): number[] | null | Promise<number[] | null>;
}

function readCgroupPids(cg: JobCgroup): { ok: true; value: number[] } | { ok: false; reason: string } {
  return cg.readPidsResult ? cg.readPidsResult() : { ok: true, value: cg.pids() };
}

const killCgroupAll = (cg: JobCgroup): Promise<CgroupResult> =>
  cg.killAllAsync ? cg.killAllAsync() : Promise.resolve(cg.killAll());

/**
 * Returns true only when `adapter.listPids()` succeeds and every surviving BOX_USER PID is inside
 * `subCgroup.pids()`. Fails closed (`false`) if PID listing is unavailable, returns `null`, or throws.
 */
export async function allBoxPidsInSubCgroup(
  adapter: Pick<BoxProcessAdapter, 'listPids'> | undefined,
  subCgroup: JobCgroup | undefined,
): Promise<boolean> {
  if (!adapter?.listPids || !subCgroup) return false;
  try {
    const uidPids = await adapter.listPids();
    if (uidPids === null) return false;
    const subPidsRes = readCgroupPids(subCgroup);
    if (!subPidsRes.ok) return false;
    const subPids = new Set(subPidsRes.value);
    return uidPids.every(pid => subPids.has(pid));
  } catch {
    return false;
  }
}

export interface LockoutVerdict {
  lockedOut: boolean;
  permanent: boolean;
  reason: string | null;
  keepSubCgroup: boolean;
}

export interface SuperviseChildOptions {
  child: SupervisedChild;
  timeoutMs: number;
  startedAt?: number;
  signal?: AbortSignal;
  subCgroup?: JobCgroup;
  adapter?: BoxProcessAdapter;
  killGraceMs?: number;
  shutdownGraceMs?: number;
  pkillSleepMs?: number;
  killSweepIntervalMs?: number;
  deadlineBufferMs?: number;
  pipeDrainMs?: number;
  log?: (line: string) => void;
  logPrefix?: string;
  onStop?: () => void;
  beforePostExitReap?: () => void | Promise<void>;
  afterPostExitReap?: () => void | Promise<void>;
}

export interface SuperviseChildResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutDropped: number;
  stderrDropped: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  exitOutcome: 'exited' | 'stuck';
  lockout: LockoutVerdict;
}

function readPipe(stream: unknown, signal: AbortSignal): Promise<{ text: string; dropped: number }> {
  if (stream && typeof stream === 'object' && 'getReader' in stream) {
    return readTail(stream as ReadableStream<Uint8Array>, PIPE_TAIL_CHARS, signal).catch(() => ({ text: '', dropped: 0 }));
  }
  return Promise.resolve({ text: '', dropped: 0 });
}

export async function superviseChild(opts: SuperviseChildOptions): Promise<SuperviseChildResult> {
  const { child, subCgroup, adapter } = opts;
  const startedAt = opts.startedAt ?? Date.now();
  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  const shutdownGraceMs = opts.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
  const pkillSleepMs = opts.pkillSleepMs ?? PKILL_REAP_DELAY_MS;
  const killSweepIntervalMs = opts.killSweepIntervalMs ?? KILL_SWEEP_INTERVAL_MS;
  const deadlineBufferMs = opts.deadlineBufferMs ?? DEADLINE_BUFFER_MS;
  const pipeDrainMs = opts.pipeDrainMs ?? PIPE_DRAIN_MS;
  const log = opts.log ?? console.error;
  const prefix = opts.logPrefix ?? '[supervise]';

  let timedOut = false;
  let aborted = false;
  let exited = false;
  let sweepAbort = false;
  let killAt = Infinity;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let pipeTimer: ReturnType<typeof setTimeout> | undefined;
  let killSweepsPromise: Promise<void> = Promise.resolve();
  let pendingSignal: Promise<void> = Promise.resolve();
  let criticalFailure: string | null = null;
  let onAbort: (() => void) | undefined;
  let markStuck!: () => void;
  const stuckPromise = new Promise<'stuck'>(r => { markStuck = () => r('stuck'); });

  const sendBoxSignal = (sig: 'TERM' | 'KILL'): Promise<void> => {
    if (!adapter) return Promise.resolve();
    const p = Promise.resolve()
      .then(() => adapter.signal(sig))
      .then(res => {
        if (res && res.status === 'critical') {
          criticalFailure = res.error ?? `box pkill -${sig} failed`;
        }
      })
      .catch(err => {
        criticalFailure = `box pkill -${sig} failed: ${err instanceof Error ? err.message : String(err)}`;
      });
    pendingSignal = pendingSignal.then(() => p, () => p);
    return p;
  };

  const sleepOrExit = (ms: number) => new Promise<void>(resolve => {
    const t = setTimeout(resolve, ms);
    void child.exited.then(() => { clearTimeout(t); resolve(); });
  });

  const killOnce = async () => {
    try { child.kill('SIGKILL'); } catch { /* EPERM on setuid sudo */ }
    if (subCgroup) await killCgroupAll(subCgroup);
    await sendBoxSignal('KILL');
  };

  const runKillSweeps = async () => {
    await killOnce();
    for (let i = 0; i < KILL_SWEEP_COUNT && !exited && !sweepAbort; i++) {
      await sleepOrExit(killSweepIntervalMs);
      if (exited || sweepAbort) return;
      await killOnce();
    }
    if (!exited && !sweepAbort) {
      log(`${prefix} warning: job child did not exit after SIGKILL sweeps`);
      markStuck();
    }
  };

  const stopChild = (graceMs = killGraceMs) => {
    opts.onStop?.();
    try { child.kill('SIGTERM'); } catch { /* EPERM on setuid sudo */ }
    void sendBoxSignal('TERM');
    const targetKillAt = Date.now() + graceMs;
    if (targetKillAt < killAt) {
      killAt = targetKillAt;
      clearTimeout(killTimer);
      // A rejection in a timer is unhandled, and main.ts stops the bot on one.
      killTimer = setTimeout(() => { killSweepsPromise = runKillSweeps(); }, graceMs);
    }
  };

  try {
    // runScript has its own timeout; this one is the backstop, with room to print the state.
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      stopChild(killGraceMs);
    }, opts.timeoutMs + deadlineBufferMs);

    onAbort = () => {
      aborted = true;
      stopChild(opts.signal?.reason === 'shutdown' ? shutdownGraceMs : killGraceMs);
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    const pipeAc = new AbortController();
    const outPromise = readPipe(child.stdout, pipeAc.signal);
    const errPromise = readPipe(child.stderr, pipeAc.signal);

    const exitOutcome = await Promise.race([
      child.exited.then(() => { exited = true; return 'exited' as const; }),
      stuckPromise,
    ]);
    exited = true;
    sweepAbort = true;
    clearTimeout(deadlineTimer);
    clearTimeout(killTimer);

    await opts.beforePostExitReap?.();
    await killSweepsPromise.catch(() => {});
    await pendingSignal.catch(() => {});

    // Kill what the job left behind, so that its pipes close and no code of it stays.
    let cgroupKillFailed = false;
    if (subCgroup) {
      const kr = await killCgroupAll(subCgroup);
      if (!kr.ok) {
        cgroupKillFailed = true;
        log(`${prefix} warning: per-job cgroup killAll failed: ${kr.reason}`);
      }
    }

    let sweepsExhausted = false;
    if (adapter) {
      for (let i = 0; i < REAP_SWEEP_COUNT; i++) {
        let res: BoxReapResult;
        try {
          res = await adapter.reapSweep();
        } catch (err) {
          criticalFailure = `box pkill -KILL failed: ${err instanceof Error ? err.message : String(err)}`;
          break;
        }
        if (res.status === 'critical') {
          criticalFailure = res.error ?? 'box pkill -KILL failed';
          break;
        }
        if (res.status === 'clean') {
          sweepsExhausted = false;
          break;
        }
        sweepsExhausted = true;
        if (i < REAP_SWEEP_COUNT - 1 && pkillSleepMs > 0) {
          await new Promise<void>(r => setTimeout(r, pkillSleepMs));
        }
      }
    }

    await opts.afterPostExitReap?.();

    const subPidsBeforeRes = subCgroup ? readCgroupPids(subCgroup) : { ok: true as const, value: [] };
    const subPidsAliveBeforeCheck = !subPidsBeforeRes.ok || subPidsBeforeRes.value.length > 0;
    const uidTrappedInSubCgroup =
      sweepsExhausted &&
      !criticalFailure &&
      subPidsBeforeRes.ok &&
      subPidsAliveBeforeCheck &&
      (await allBoxPidsInSubCgroup(adapter, subCgroup));
    const subPidsAfterRes = subCgroup ? readCgroupPids(subCgroup) : { ok: true as const, value: [] };
    const subPidsReadFailed = !subPidsBeforeRes.ok || !subPidsAfterRes.ok;
    const subPidsAlive = subPidsReadFailed || subPidsAfterRes.value.length > 0;
    const uidSweepsEscaped = sweepsExhausted && !uidTrappedInSubCgroup;
    // The kill failed only when a process outlived its wait. When a later sweep of the whole box user and the
    // last read of the cgroup find none, no process is left.
    if (cgroupKillFailed && adapter && !sweepsExhausted && !subPidsAlive) cgroupKillFailed = false;
    let lockout: LockoutVerdict;
    if (criticalFailure) {
      lockout = {
        lockedOut: true,
        permanent: true,
        reason: criticalFailure,
        keepSubCgroup: Boolean(subCgroup && (cgroupKillFailed || subPidsAlive)),
      };
    } else if (subPidsReadFailed) {
      const readErr = !subPidsBeforeRes.ok ? subPidsBeforeRes.reason : (!subPidsAfterRes.ok ? subPidsAfterRes.reason : 'cgroup pids unreadable');
      lockout = {
        lockedOut: true,
        permanent: true,
        reason: `Cannot verify job cgroup PIDs (fail-closed): ${readErr}`,
        keepSubCgroup: Boolean(subCgroup),
      };
    } else if (subPidsAlive || cgroupKillFailed || sweepsExhausted || (exitOutcome === 'stuck' && !subCgroup && !adapter)) {
      lockout = {
        lockedOut: true,
        permanent: !(subCgroup && subPidsAlive && !uidSweepsEscaped),
        reason: exitOutcome === 'stuck'
          ? 'previous job did not exit after SIGKILL sweeps and processes remain alive'
          : 'orphan job processes remained alive after post-exit SIGKILL sweeps',
        keepSubCgroup: Boolean(subCgroup && (subPidsAlive || cgroupKillFailed)),
      };
    } else {
      lockout = {
        lockedOut: false,
        permanent: false,
        reason: null,
        keepSubCgroup: false,
      };
    }

    if (exitOutcome === 'stuck') pipeAc.abort();
    else pipeTimer = setTimeout(() => pipeAc.abort(), pipeDrainMs);
    const [out, err] = await Promise.all([outPromise, errPromise]);
    clearTimeout(pipeTimer);

    return {
      exitCode: child.exitCode ?? -1,
      stdout: out.text,
      stderr: err.text,
      stdoutDropped: out.dropped,
      stderrDropped: err.dropped,
      timedOut,
      aborted,
      durationMs: Date.now() - startedAt,
      exitOutcome,
      lockout,
    };
  } finally {
    sweepAbort = true;
    clearTimeout(deadlineTimer);
    clearTimeout(killTimer);
    clearTimeout(pipeTimer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
  }
}
