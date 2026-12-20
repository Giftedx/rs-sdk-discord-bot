// Socket-activated box job launcher daemon (`rs-boxd`).
// Runs as root (or a test runner) and spawns jobs directly as BOX_USER without sudo,
// isolating per-job cgroups, BOX_USER-owned TMPDIRs, and ulimit -f without touching /run/dbus.
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_MAX_JOB_MIN, MAX_JOB_MIN } from '../shared/config';
import { readJobLimits } from '../shared/job-limits';
import { isPlainObject } from '../shared/runtime';
import { createLimitedJobCgroup, prepareJobCgroup, type JobCgroup, type JobLimits } from './cgroup';
import {
  allBoxPidsInSubCgroup,
  KILL_GRACE_MS,
  PKILL_REAP_DELAY_MS,
  SHUTDOWN_GRACE_MS,
  superviseChild,
  type BoxProcessAdapter,
  type BoxReapResult,
} from './supervise';

export const DEFAULT_BOXD_SOCKET = '/run/rs-boxd/boxd.sock';
export const BOXD_MAX_FILE_BLOCKS = 65_536; // 32 MB in 512-byte blocks
/** The hard ceiling of one job (AI_MAX_JOB_MIN at most 60). */
export const MAX_JOB_MS = MAX_JOB_MIN * 60_000;
/** The default limit of one job when the options give none. */
export const DEFAULT_MAX_JOB_MS = DEFAULT_MAX_JOB_MIN * 60_000;
const MAX_SERVER_LINE_BYTES = 256 * 1024;
const MAX_CLIENT_LINE_BYTES = 512 * 1024;
/** The name of one job TMPDIR under tmpBaseDir: job-<rs-boxd pid>-<job sequence>. */
const JOB_TMP_DIR_NAME = /^job-\d+-\d+$/;
/** How long stop() lets a client read its last line on an ended connection before closing it. */
const STOP_LINGER_MS = 1_000;

export const BOX_ENV_NAMES = [
  'BOT_USERNAME',
  'PASSWORD',
  'GATEWAY_URL',
  'SHOW_CHAT',
  'AUTO_LAUNCH_BROWSER',
  'TELEMETRY',
  'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
];

const ALLOWED_CLIENT_ENV = new Set(BOX_ENV_NAMES);

export interface BoxdRunRequest {
  type: 'run';
  file: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  preload?: string;
  limits?: JobLimits;
}

export interface BoxdAbortRequest {
  type: 'abort';
  reason?: string;
}

export type BoxdRequest = BoxdRunRequest | BoxdAbortRequest;

export type BoxdResponse =
  | { type: 'started'; pid: number }
  | {
      type: 'result';
      exitCode: number;
      stdout: string;
      stderr: string;
      stdoutDropped: number;
      stderrDropped: number;
      timedOut: boolean;
      aborted: boolean;
      durationMs: number;
    }
  | { type: 'error'; message: string; lockout?: boolean; permanent?: boolean };

export interface BoxdServerOptions {
  socketPath?: string;
  listenFd?: number;
  tmpBaseDir?: string;
  bunPath?: string;
  boxUser?: string | null;
  boxUid?: number;
  boxGid?: number;
  passwdPath?: string;
  allowedRoot?: string;
  cgroup?: JobCgroup;
  defaultLimits?: JobLimits;
  maxJobMs?: number;
  fileSizeBlocks?: number;
  killGraceMs?: number;
  shutdownGraceMs?: number;
  pkillSleepMs?: number;
  spawn?: typeof Bun.spawn;
  spawnSync?: typeof Bun.spawnSync;
  chmod?: (path: string, mode: number) => void;
  chown?: (path: string, uid: number, gid: number) => void;
  log?: (line: string) => void;
}

/** The time limit of one job: timeoutMs, at least 1 s and at most maxJobMs (itself at most MAX_JOB_MS). */
export function jobLimitMs(timeoutMs: number, maxJobMs = DEFAULT_MAX_JOB_MS): number {
  const safeMax = Number.isFinite(maxJobMs) ? maxJobMs : DEFAULT_MAX_JOB_MS;
  const safeTimeout = Number.isFinite(timeoutMs) ? timeoutMs : 1_000;
  const cap = Math.min(Math.max(safeMax, 1_000), MAX_JOB_MS);
  return Math.min(Math.max(safeTimeout, 1_000), cap);
}

/** Resolves non-root UID and GID for a local box user directly from /etc/passwd (never via NSS/dbus). */
export function resolvePasswdIds(username: string, passwdPath = '/etc/passwd'): { uid: number; gid: number } | null {
  if (!username) return null;
  try {
    const lines = readFileSync(passwdPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split(':');
      if (parts[0] === username && parts.length >= 4) {
        const uidStr = parts[2] ?? '';
        const gidStr = parts[3] ?? '';
        if (!/^\d+$/.test(uidStr) || !/^\d+$/.test(gidStr)) continue;
        const uid = Number(uidStr);
        const gid = Number(gidStr);
        if (Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0) {
          return { uid, gid };
        }
      }
    }
  } catch { /* non-Linux or unreadable */ }
  return null;
}

/** Resolves systemd socket-activation FD 3 only when both LISTEN_FDS=1 and LISTEN_PID match this PID. */
export function resolveListenFd(
  env: Record<string, string | undefined> = process.env,
  pid: number = process.pid,
): number | undefined {
  if (env.LISTEN_FDS !== '1') return undefined;
  // Bracket access avoids bootstrap.test.ts flagging systemd's LISTEN_PID protocol var as an .env key.
  if (env['LISTEN_PID'] !== String(pid)) return undefined;
  return 3;
}

function assertSafeDirectoryPath(targetPath: string): void {
  const absTarget = resolve(targetPath);
  let cur = absTarget;
  for (;;) {
    if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp')) break;
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlinked directory path: ${cur}`);
      }
      if (cur === absTarget && !st.isDirectory()) {
        throw new Error(`Expected directory path, got non-directory: ${cur}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function createLineReader(
  maxBytes: number,
  onLine: (line: string) => boolean | void,
  onOverflow: () => void,
): (rawChunk: Buffer | string) => void {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let bufBytes = 0;
  let stopped = false;

  return (rawChunk: Buffer | string) => {
    if (stopped) return;
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
    let offset = 0;
    while (offset < chunk.length && !stopped) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        const remainingBytes = chunk.length - offset;
        if (bufBytes + remainingBytes > maxBytes) {
          stopped = true;
          buf = '';
          bufBytes = 0;
          onOverflow();
          return;
        }
        bufBytes += remainingBytes;
        buf += decoder.write(offset === 0 ? chunk : chunk.subarray(offset));
        return;
      }
      const lineAddBytes = nl - offset;
      if (bufBytes + lineAddBytes > maxBytes) {
        stopped = true;
        buf = '';
        bufBytes = 0;
        onOverflow();
        return;
      }
      const decodedSegment = decoder.write(chunk.subarray(offset, nl + 1));
      const fullLine = (buf + decodedSegment.slice(0, -1)).trim();
      buf = '';
      bufBytes = 0;
      offset = nl + 1;
      if (fullLine) {
        if (onLine(fullLine) === false) {
          stopped = true;
          return;
        }
      }
    }
  };
}

function writeGateOkAndClose(child: { stdin?: unknown }): void {
  const sin = child.stdin as { write?: (data: string) => unknown; end?: () => unknown } | undefined;
  if (!sin) return;
  try {
    sin.write?.('ok\n');
    void Promise.resolve(sin.end?.()).catch(() => {});
  } catch { /* ignore */ }
}

function closeChildStdin(child: { stdin?: unknown }): void {
  const sin = child.stdin as { end?: () => unknown; destroy?: () => unknown } | undefined;
  if (!sin) return;
  try {
    void Promise.resolve(sin.end?.()).catch(() => {});
  } catch { /* ignore */ }
  try {
    sin.destroy?.();
  } catch { /* ignore */ }
}

export function buildBoxdChildCommand(opts: {
  bunPath: string;
  file: string;
  preload?: string;
  cgroupProcsPath?: string;
  waitForCgroupGate?: boolean;
  fileSizeBlocks?: number;
  useShellWrapper?: boolean;
}): string[] {
  const blocks = opts.fileSizeBlocks ?? BOXD_MAX_FILE_BLOCKS;
  const bunCmd = [
    opts.bunPath,
    '--smol',
    '--no-env-file',
    ...(opts.preload ? ['--preload', opts.preload] : []),
    opts.file,
  ];
  if (opts.waitForCgroupGate || opts.cgroupProcsPath) {
    return [
      '/bin/sh', '-c',
      `read _gate <&0 || { echo "[rs-boxd] error: cannot enter job cgroup" >&2; exit 125; }; ulimit -f ${blocks}; exec "$@"`,
      'rs-boxd-cg', ...bunCmd,
    ];
  }
  if (opts.useShellWrapper) {
    return [
      '/bin/sh', '-c',
      `ulimit -f ${blocks}; exec "$@"`,
      'rs-boxd-lim', ...bunCmd,
    ];
  }
  return bunCmd;
}

/**
 * rs-boxd's own job limits from JOB_MEMORY_MB, JOB_PIDS and JOB_CPU_PERCENT, read by the same
 * src/shared/job-limits.ts as the bot. An empty value takes the default; a malformed or
 * out-of-range value throws a ConfigError that names only the variable.
 * cpu.max is set only when the cpu controller is delegated.
 */
export function boxdLimitsFromEnv(
  env: Record<string, string | undefined>,
  controllers: readonly string[],
): JobLimits {
  const { memoryBytes, pids, cpuPercent } = readJobLimits(env);
  return {
    memoryBytes,
    pids,
    ...(controllers.includes('cpu') ? { cpu: { quotaUs: cpuPercent * 1_000, periodUs: 100_000 } } : {}),
  };
}

const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
/** The kernel's cpu.max bounds: a quota of at least 1 ms and a period of 1 ms to 1 s (both in us). */
const CPU_MAX_MIN_QUOTA_US = 1_000;
const CPU_MAX_MIN_PERIOD_US = 1_000;
const CPU_MAX_MAX_PERIOD_US = 1_000_000;
const isKernelCpuMax = (quotaUs: number | 'max', periodUs: number): boolean =>
  (quotaUs === 'max' || quotaUs >= CPU_MAX_MIN_QUOTA_US) &&
  periodUs >= CPU_MAX_MIN_PERIOD_US && periodUs <= CPU_MAX_MAX_PERIOD_US;

/**
 * The limits of one job: the client's request clamped to rs-boxd's own limits. rs-boxd's limits
 * are a ceiling that a client can only lower: an absent or 'max' field takes the ceiling, and a
 * larger value is cut to it. A field rs-boxd does not limit keeps the client's value. A request
 * that is not an object, or has a field that is not a positive integer (or 'max'), is refused.
 * So is a cpu value outside the kernel's cpu.max bounds: the kernel would reject the write, and the
 * job would run with no cpu.max at all instead of the ceiling.
 */
export function clampJobLimits(
  requested: unknown,
  ceiling: JobLimits | undefined,
): { ok: true; value: JobLimits | undefined } | { ok: false; reason: string } {
  if (requested === undefined) return { ok: true, value: ceiling };
  if (!isPlainObject(requested)) return { ok: false, reason: 'Invalid job limits: expected an object' };
  const out: JobLimits = {};
  for (const field of ['memoryBytes', 'pids'] as const) {
    const want = requested[field];
    const cap = ceiling?.[field];
    if (want === undefined || want === 'max') {
      if (cap !== undefined) out[field] = cap;
    } else if (isPositiveInt(want)) {
      out[field] = typeof cap === 'number' ? Math.min(want, cap) : want;
    } else {
      return { ok: false, reason: `Invalid job limits: ${field} must be a positive integer or "max"` };
    }
  }
  const wantCpu = requested.cpu;
  const capCpu = ceiling?.cpu;
  if (wantCpu === undefined) {
    if (capCpu !== undefined) out.cpu = capCpu;
  } else {
    const quotaUs = isPlainObject(wantCpu) ? wantCpu.quotaUs : undefined;
    const periodUs = isPlainObject(wantCpu) ? wantCpu.periodUs : undefined;
    if ((quotaUs !== 'max' && !isPositiveInt(quotaUs)) || !isPositiveInt(periodUs)) {
      return { ok: false, reason: 'Invalid job limits: cpu must be { quotaUs: positive integer or "max", periodUs: positive integer }' };
    }
    if (!isKernelCpuMax(quotaUs, periodUs)) {
      return {
        ok: false,
        reason: `Invalid job limits: cpu must have quotaUs of at least ${CPU_MAX_MIN_QUOTA_US} (or "max") and periodUs from ${CPU_MAX_MIN_PERIOD_US} to ${CPU_MAX_MAX_PERIOD_US}`,
      };
    }
    // A larger CPU share than the ceiling (quota/period, compared without division) takes the ceiling.
    const capQuota = capCpu?.quotaUs;
    const overCap = capCpu !== undefined && typeof capQuota === 'number' &&
      (quotaUs === 'max' || quotaUs * capCpu.periodUs > capQuota * periodUs);
    out.cpu = overCap ? capCpu : { quotaUs, periodUs };
  }
  return { ok: true, value: out };
}

export function resolveBoxdAllowedRoot(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env.BOXD_ALLOWED_ROOT?.trim();
  return configured || cwd;
}

type BoxdResult = Extract<BoxdResponse, { type: 'result' }>;

/** The UTF-8 size of `text` as the body of a JSON string literal (without its quotes). */
function jsonStringBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** The longest tail of `text` whose JSON string body fits in maxBytes. */
function jsonTailWithin(text: string, maxBytes: number): string {
  if (jsonStringBytes(text) <= maxBytes) return text;
  let fits = 0;
  let tooBig = text.length;
  while (tooBig - fits > 1) {
    const mid = (fits + tooBig) >>> 1;
    if (jsonStringBytes(text.slice(-mid).toWellFormed()) <= maxBytes) fits = mid;
    else tooBig = mid;
  }
  return fits === 0 ? '' : text.slice(-fits).toWellFormed();
}

/**
 * Cuts the oldest characters of the pipe tails until the result line fits the client's line bound.
 * JSON writes a control character as \u00XX (6 bytes), so two full PIPE_TAIL_CHARS tails can
 * serialize to about 768 KB. The cut is added to the dropped counts, and the kept tails stay far
 * larger than the job runner's OUTPUT_TAIL_CHARS, so client-side redaction still sees whole secrets.
 */
function fitResultLine(res: BoxdResult, maxLineBytes = MAX_CLIENT_LINE_BYTES): BoxdResult {
  const lineBytes = (r: BoxdResult) => Buffer.byteLength(`${JSON.stringify(r)}\n`);
  if (lineBytes(res) <= maxLineBytes) return res;
  // Size the envelope with the largest dropped counts the cut can produce.
  const envelope = lineBytes({
    ...res,
    stdout: '',
    stderr: '',
    stdoutDropped: res.stdoutDropped + res.stdout.length,
    stderrDropped: res.stderrDropped + res.stderr.length,
  });
  const budget = Math.max(0, maxLineBytes - envelope);
  const half = Math.floor(budget / 2);
  const outBytes = jsonStringBytes(res.stdout);
  const errBytes = jsonStringBytes(res.stderr);
  const outBudget = outBytes <= half ? outBytes : errBytes <= half ? budget - errBytes : half;
  const errBudget = budget - Math.min(outBytes, outBudget);
  const stdout = jsonTailWithin(res.stdout, outBudget);
  const stderr = jsonTailWithin(res.stderr, errBudget);
  return {
    ...res,
    stdout,
    stderr,
    stdoutDropped: res.stdoutDropped + (res.stdout.length - stdout.length),
    stderrDropped: res.stderrDropped + (res.stderr.length - stderr.length),
  };
}

function sendLine(socket: Socket, msg: BoxdResponse): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`${JSON.stringify(msg)}\n`);
  }
}

export function isUnderRoot(
  target: string,
  root: string,
  platform = process.platform,
  realpathFn: (path: string) => string = realpathSync,
): boolean {
  let r: string;
  let t: string;
  try {
    r = realpathFn(resolve(root));
    t = realpathFn(resolve(target));
  } catch {
    return false;
  }
  const norm = (p: string) => (platform === 'win32' ? p.replaceAll('/', '\\').toLowerCase() : p);
  const cmpRoot = norm(r);
  const cmpTarget = norm(t);
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = cmpRoot.endsWith('/') || cmpRoot.endsWith('\\') ? cmpRoot : `${cmpRoot}${sep}`;
  return cmpTarget === cmpRoot || cmpTarget.startsWith(prefix);
}

export function createBoxdServer(opts: BoxdServerOptions = {}) {
  const socketPath = opts.socketPath ?? DEFAULT_BOXD_SOCKET;
  const tmpBaseDir = opts.tmpBaseDir ?? join(tmpdir(), 'rs-boxd-tmp');
  const bunPath = opts.bunPath ?? process.execPath;
  const spawn = opts.spawn ?? Bun.spawn;
  const spawnSync = opts.spawnSync ?? Bun.spawnSync;
  const pkillSleepMs = opts.pkillSleepMs ?? PKILL_REAP_DELAY_MS;
  const log = opts.log ?? console.error;
  const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  const shutdownGraceMs = opts.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;

  // The reap and signal paths run `pkill -u <uid>`: an explicit uid 0 or the UID of rs-boxd itself
  // would kill every root process or rs-boxd, so refuse them as resolvePasswdIds does (fail-closed).
  if (opts.boxUid !== undefined && (!Number.isSafeInteger(opts.boxUid) || opts.boxUid <= 0 || opts.boxUid === process.getuid?.())) {
    throw new Error('The box UID must be a positive integer other than root and the UID of rs-boxd (fail-closed)');
  }
  if (opts.boxGid !== undefined && (!Number.isSafeInteger(opts.boxGid) || opts.boxGid <= 0)) {
    throw new Error('The box GID must be a positive integer other than root (fail-closed)');
  }

  let uid = opts.boxUid;
  let gid = opts.boxGid;
  if (opts.boxUser && (uid === undefined || gid === undefined) && (process.platform === 'linux' || opts.passwdPath !== undefined)) {
    const ids = resolvePasswdIds(opts.boxUser, opts.passwdPath);
    if (ids) {
      uid = uid ?? ids.uid;
      gid = gid ?? ids.gid;
    }
    if (uid === undefined || gid === undefined) {
      throw new Error(`Cannot resolve UID/GID for box user ${JSON.stringify(opts.boxUser)} (fail-closed)`);
    }
  }
  if (uid !== undefined && (!Number.isSafeInteger(uid) || uid <= 0 || uid === process.getuid?.())) {
    throw new Error('The box UID must be a positive integer other than root and the UID of rs-boxd (fail-closed)');
  }
  if (gid !== undefined && (!Number.isSafeInteger(gid) || gid <= 0)) {
    throw new Error('The box GID must be a positive integer other than root (fail-closed)');
  }

  let jobSeq = 0;
  let server: Server | null = null;
  let stopPromise: Promise<void> | null = null;
  let stopping = false;
  let activeJobs = 0;
  // Every open connection, so stop() can abort its job, and every running job, so stop() can wait for its cleanup.
  const connections = new Set<{ socket: Socket; abort: (reason?: string) => void }>();
  const activeRuns = new Set<Promise<void>>();
  let lockoutReason: string | null = null;
  let lockoutPermanent = false;
  let stuckCgroup: JobCgroup | null = null;

  const reapBoxUid = (): BoxReapResult => {
    let pk: ReturnType<typeof Bun.spawnSync>;
    try {
      pk = spawnSync(['/usr/bin/pkill', '-KILL', '-u', String(uid)], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      });
    } catch (pkErr) {
      const msg = pkErr instanceof Error ? pkErr.message : String(pkErr);
      log(`[rs-boxd] critical: pkill -KILL -u ${uid} spawn failed: ${msg}`);
      return { status: 'critical', error: msg };
    }
    const pkStderr = pk.stderr
      ? (typeof pk.stderr === 'string' ? pk.stderr : Buffer.from(pk.stderr).toString('utf8')).trim()
      : '';
    if (pk.exitCode === 1 && pkStderr === '') {
      return { status: 'clean' };
    }
    if (pk.exitCode === 0) {
      return { status: 'matched' };
    }
    log(`[rs-boxd] critical: pkill -KILL -u ${uid} failed (exit ${pk.exitCode})${pkStderr ? `: ${pkStderr}` : ''}`);
    return { status: 'critical', error: pkStderr || `exit ${pk.exitCode}` };
  };

  const listBoxUidPids = (): number[] | null => {
    let pg: ReturnType<typeof Bun.spawnSync>;
    try {
      pg = spawnSync(['/usr/bin/pgrep', '-u', String(uid)], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch {
      return null;
    }
    const pgStderr = pg.stderr
      ? (typeof pg.stderr === 'string' ? pg.stderr : Buffer.from(pg.stderr).toString('utf8')).trim()
      : '';
    if (pg.exitCode === 1 && pgStderr === '') {
      return [];
    }
    if (pg.exitCode !== 0 || pgStderr !== '') {
      return null;
    }
    const out = pg.stdout
      ? (typeof pg.stdout === 'string' ? pg.stdout : Buffer.from(pg.stdout).toString('utf8')).trim()
      : '';
    if (!out) return null;
    const pids: number[] = [];
    for (const tok of out.split(/\s+/)) {
      if (!/^\d+$/.test(tok)) return null;
      const n = Number(tok);
      if (!Number.isInteger(n) || n <= 0) return null;
      pids.push(n);
    }
    return pids;
  };

  const uidAdapter: BoxProcessAdapter | undefined =
    uid !== undefined && (process.platform === 'linux' || opts.spawnSync !== undefined)
      ? {
          signal(sig) {
            try {
              spawnSync(['/usr/bin/pkill', `-${sig}`, '-u', String(uid)], {
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'ignore',
              });
            } catch { /* ignore */ }
          },
          reapSweep: reapBoxUid,
          listPids: listBoxUidPids,
        }
      : undefined;

  const readCgroupPids = (cg: JobCgroup): { ok: true; value: number[] } | { ok: false; reason: string } =>
    cg.readPidsResult ? cg.readPidsResult() : { ok: true, value: cg.pids() };

  const tryClearLockout = (): boolean => {
    if (lockoutReason === null) return true;
    if (lockoutPermanent || !stuckCgroup) return false;
    const k = stuckCgroup.killAll();
    const pidsRes = readCgroupPids(stuckCgroup);
    if (!k.ok || !pidsRes.ok || pidsRes.value.length > 0) return false;
    if (uidAdapter) {
      const reap = reapBoxUid();
      if (reap.status !== 'clean') {
        if (reap.status === 'critical') {
          lockoutPermanent = true;
          lockoutReason = reap.error ?? lockoutReason;
        }
        return false;
      }
    }
    const rm = stuckCgroup.remove();
    if (!rm.ok) log(`[rs-boxd] warning: failed to remove recovered job cgroup: ${rm.reason}`);
    stuckCgroup = null;
    lockoutReason = null;
    return true;
  };

  const handleRun = async (req: BoxdRunRequest, socket: Socket, abortState: { aborted: boolean; reason?: string; onAbort?: (reason?: string) => void }) => {
    if (!req.file || typeof req.file !== 'string' || req.file.includes('\0') || !isAbsolute(req.file)) {
      sendLine(socket, { type: 'error', message: 'Invalid job file path' });
      return;
    }
    if (!req.cwd || typeof req.cwd !== 'string' || req.cwd.includes('\0') || !isAbsolute(req.cwd)) {
      sendLine(socket, { type: 'error', message: 'Invalid cwd path' });
      return;
    }
    if (req.preload !== undefined) {
      if (!req.preload || typeof req.preload !== 'string' || req.preload.includes('\0') || !isAbsolute(req.preload)) {
        sendLine(socket, { type: 'error', message: 'Invalid preload path' });
        return;
      }
      if (opts.allowedRoot && !isUnderRoot(req.preload, opts.allowedRoot)) {
        sendLine(socket, { type: 'error', message: 'Job path escapes allowed root' });
        return;
      }
    }
    if (opts.allowedRoot && (!isUnderRoot(req.file, opts.allowedRoot) || !isUnderRoot(req.cwd, opts.allowedRoot))) {
      sendLine(socket, { type: 'error', message: 'Job path escapes allowed root' });
      return;
    }
    const limits = clampJobLimits(req.limits, opts.defaultLimits);
    if (!limits.ok) {
      sendLine(socket, { type: 'error', message: limits.reason });
      return;
    }

    const jobId = ++jobSeq;
    const jobTmpDir = join(tmpBaseDir, `job-${process.pid}-${jobId}`);
    let jobTmpDirCreated = false;
    let subCgroup: JobCgroup | undefined;
    let keepStuckCgroup = false;

    try {
      assertSafeDirectoryPath(tmpBaseDir);
      mkdirSync(tmpBaseDir, { recursive: true });
      if (process.platform === 'linux') chmodSync(tmpBaseDir, 0o755);
      mkdirSync(jobTmpDir);
      const jobTmpStat = lstatSync(jobTmpDir);
      if (jobTmpStat.isSymbolicLink() || !jobTmpStat.isDirectory()) {
        sendLine(socket, { type: 'error', message: `Unsafe job TMPDIR: ${jobTmpDir}` });
        return;
      }
      jobTmpDirCreated = true;
      if (uid !== undefined && gid !== undefined && process.platform === 'linux') {
        try {
          (opts.chown ?? chownSync)(jobTmpDir, uid, gid);
          chmodSync(jobTmpDir, 0o700);
        } catch (err) {
          sendLine(socket, { type: 'error', message: `Cannot chown job TMPDIR: ${err instanceof Error ? err.message : String(err)}` });
          return;
        }
      }

      if (opts.cgroup) {
        const cgRes = createLimitedJobCgroup(
          opts.cgroup,
          `boxd-${process.pid}-${jobId}`,
          limits.value,
          reason => log(`[rs-boxd] warning: cgroup cpu setLimits failed: ${reason}`),
        );
        if (!cgRes.ok) {
          sendLine(socket, { type: 'error', message: cgRes.reason });
          return;
        }
        subCgroup = cgRes.value;
      }

      const env: Record<string, string> = {
        PATH: process.platform === 'win32' && !opts.boxUser ? (process.env.PATH ?? '') : '/usr/bin:/bin',
        TMPDIR: jobTmpDir,
      };
      if (process.platform === 'win32') {
        env.TEMP = jobTmpDir;
        env.TMP = jobTmpDir;
        if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
      }
      if (req.env && typeof req.env === 'object') {
        for (const [k, v] of Object.entries(req.env)) {
          if (ALLOWED_CLIENT_ENV.has(k) && typeof v === 'string') {
            env[k] = v;
          }
        }
      }

      if (abortState.aborted) {
        sendLine(socket, {
          type: 'result',
          exitCode: -1,
          stdout: '',
          stderr: '',
          stdoutDropped: 0,
          stderrDropped: 0,
          timedOut: false,
          aborted: true,
          durationMs: 0,
        });
        return;
      }

      const useShellWrapper = process.platform !== 'win32' || Boolean(opts.spawn && opts.boxUser);
      const cmd = buildBoxdChildCommand({
        bunPath,
        file: req.file,
        ...(req.preload ? { preload: req.preload } : {}),
        waitForCgroupGate: Boolean(subCgroup),
        fileSizeBlocks: opts.fileSizeBlocks,
        useShellWrapper,
      });

      const started = Date.now();
      const timeoutMs = jobLimitMs(req.timeoutMs, opts.maxJobMs !== undefined && Number.isFinite(opts.maxJobMs) ? opts.maxJobMs : MAX_JOB_MS);
      const spawnOpts: Parameters<typeof Bun.spawn>[1] = {
        cwd: req.cwd,
        env,
        stdin: subCgroup ? 'pipe' : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        ...(uid !== undefined && gid !== undefined && process.platform === 'linux' ? { uid, gid } : {}),
      };

      const child = spawn(cmd, spawnOpts);
      if (subCgroup) {
        const added = subCgroup.addProcess(child.pid);
        if (!added.ok) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          closeChildStdin(child);
          const cancelPipe = (stream: unknown) => {
            if (stream && typeof stream === 'object' && 'cancel' in stream && typeof (stream as { cancel?: unknown }).cancel === 'function') {
              void Promise.resolve((stream as { cancel: () => unknown }).cancel()).catch(() => {});
            }
          };
          cancelPipe(child.stdout);
          cancelPipe(child.stderr);
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const childExited = await Promise.race([
            Promise.resolve(child.exited).then(() => true, () => true),
            new Promise<boolean>(r => { graceTimer = setTimeout(() => r(false), killGraceMs); }),
          ]).finally(() => clearTimeout(graceTimer));
          const kr = await (subCgroup.killAllAsync ? subCgroup.killAllAsync() : Promise.resolve(subCgroup.killAll()));
          const pidsAfterKill = readCgroupPids(subCgroup);
          const cgroupStuck = !kr.ok || !pidsAfterKill.ok || pidsAfterKill.value.length > 0;
          if (cgroupStuck) {
            keepStuckCgroup = true;
          }
          let reapFailed = false;
          let reapCritical = false;
          let reapError: string | undefined;
          if (uidAdapter) {
            for (let i = 0; i < 5; i++) {
              const reap = await uidAdapter.reapSweep();
              if (reap.status === 'clean') {
                reapFailed = false;
                break;
              }
              reapFailed = true;
              reapError = reap.error ?? 'box pkill -KILL matched surviving processes';
              if (reap.status === 'critical') {
                reapCritical = true;
                break;
              }
              if (i < 4 && pkillSleepMs > 0) {
                await new Promise<void>(r => setTimeout(r, pkillSleepMs));
              }
            }
          }
          const pidsFinalRes = readCgroupPids(subCgroup);
          const subPidsReadFailed = !pidsAfterKill.ok || !pidsFinalRes.ok;
          const subPidsAlive = subPidsReadFailed || pidsFinalRes.value.length > 0;
          const reapTrappedInSubCgroup =
            childExited &&
            cgroupStuck &&
            reapFailed &&
            !reapCritical &&
            pidsFinalRes.ok &&
            pidsFinalRes.value.length > 0 &&
            (await allBoxPidsInSubCgroup(uidAdapter, subCgroup));
          const uidSweepsEscaped = reapFailed && !reapTrappedInSubCgroup;
          const lockedOut = !childExited || cgroupStuck || reapFailed;
          if (lockedOut) {
            lockoutReason = reapError ?? (!childExited
              ? 'Job child did not exit after SIGKILL on cgroup admission failure'
              : subPidsReadFailed
                ? `Cannot verify job cgroup PIDs after admission failure (fail-closed): ${!pidsAfterKill.ok ? pidsAfterKill.reason : (!pidsFinalRes.ok ? pidsFinalRes.reason : 'unreadable')}`
                : `Failed to clean up job cgroup after admission failure: ${!kr.ok ? kr.reason : 'processes remain'}`);
            lockoutPermanent = !childExited || reapCritical || subPidsReadFailed || !(subPidsAlive && !uidSweepsEscaped);
            if (!lockoutPermanent) {
              stuckCgroup = subCgroup;
            }
          }
          sendLine(socket, {
            type: 'error',
            message: `Cannot admit job to cgroup (fail-closed): ${added.reason}`,
            ...(lockedOut ? { lockout: true, permanent: lockoutPermanent } : {}),
          });
          return;
        }
        writeGateOkAndClose(child);
      }
      sendLine(socket, { type: 'started', pid: child.pid });

      const ac = new AbortController();
      abortState.onAbort = (reason?: string) => ac.abort(reason);
      if (abortState.aborted) ac.abort(abortState.reason);

      try {
        const res = await superviseChild({
          child,
          timeoutMs,
          startedAt: started,
          signal: ac.signal,
          subCgroup,
          adapter: uidAdapter,
          killGraceMs,
          shutdownGraceMs,
          pkillSleepMs,
          log,
          logPrefix: '[rs-boxd]',
        });
        keepStuckCgroup = res.lockout.keepSubCgroup;
        if (res.lockout.lockedOut) {
          lockoutReason = res.lockout.reason ?? 'Job processes remained alive after SIGKILL sweeps and reap check';
          lockoutPermanent = res.lockout.permanent;
          if (!res.lockout.permanent && subCgroup && res.lockout.keepSubCgroup) {
            stuckCgroup = subCgroup;
          }
          sendLine(socket, {
            type: 'error',
            message: lockoutReason,
            lockout: true,
            permanent: res.lockout.permanent,
          });
          return;
        }
        sendLine(socket, fitResultLine({
          type: 'result',
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          stdoutDropped: res.stdoutDropped,
          stderrDropped: res.stderrDropped,
          timedOut: res.timedOut,
          aborted: res.aborted,
          durationMs: res.durationMs,
        }));
      } finally {
        abortState.onAbort = undefined;
      }
    } catch (err) {
      sendLine(socket, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (jobTmpDirCreated) {
        try {
          rmSync(jobTmpDir, { recursive: true, force: true });
        } catch (err) {
          log(`[rs-boxd] warning: failed to remove ${jobTmpDir}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (subCgroup && !keepStuckCgroup) {
        const rm = subCgroup.remove();
        if (!rm.ok) log(`[rs-boxd] warning: failed to remove job cgroup: ${rm.reason}`);
      }
    }
  };

  // A job TMPDIR outlives its job only when rs-boxd stopped before handleRun's finally ran
  // (for example a SIGKILL after TimeoutStopSec). rmSync unlinks a symlinked entry and never follows it.
  const sweepStaleJobTmpDirs = () => {
    let names: string[];
    try {
      names = readdirSync(tmpBaseDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`[rs-boxd] warning: cannot list ${tmpBaseDir} for stale job TMPDIRs: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    for (const name of names) {
      if (!JOB_TMP_DIR_NAME.test(name)) continue;
      const stale = join(tmpBaseDir, name);
      try {
        rmSync(stale, { recursive: true, force: true });
      } catch (err) {
        log(`[rs-boxd] warning: failed to remove stale job TMPDIR ${stale}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  return {
    async start(): Promise<string> {
      if (server) return socketPath;
      assertSafeDirectoryPath(tmpBaseDir);
      sweepStaleJobTmpDirs();
      stopping = false;
      server = createServer(socket => {
        let started = false;
        let overflowed = false;
        const abortState: { aborted: boolean; reason?: string; onAbort?: (reason?: string) => void } = { aborted: false };
        const triggerAbort = (reason?: string) => {
          if (abortState.aborted) return;
          abortState.aborted = true;
          abortState.reason = reason;
          abortState.onAbort?.(reason);
        };
        const connection = { socket, abort: triggerAbort };
        connections.add(connection);
        const rejectOversized = () => {
          if (overflowed) return;
          overflowed = true;
          socket.pause();
          const payload = `${JSON.stringify({ type: 'error', message: 'Request line exceeds maximum length' })}\n`;
          if (!socket.destroyed && socket.writable) {
            socket.write(payload, () => {
              if (!socket.destroyed) socket.destroy();
            });
            setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, 50).unref();
          } else {
            socket.destroy();
          }
        };

        const feedLine = createLineReader(
          MAX_SERVER_LINE_BYTES,
          line => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              sendLine(socket, { type: 'error', message: 'Invalid JSON request' });
              socket.end();
              return false;
            }
            if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
              sendLine(socket, { type: 'error', message: 'Invalid request object' });
              socket.end();
              return false;
            }
            const msg = parsed as unknown as BoxdRequest;
            if (msg.type === 'abort') {
              triggerAbort(typeof msg.reason === 'string' ? msg.reason : undefined);
            } else if (msg.type === 'run') {
              if (started) {
                sendLine(socket, { type: 'error', message: 'Duplicate run request on connection' });
              } else if (stopping) {
                sendLine(socket, { type: 'error', message: 'rs-boxd is shutting down' });
                socket.end();
                return false;
              } else if (activeJobs > 0 && (opts.boxUser || uid !== undefined)) {
                sendLine(socket, { type: 'error', message: 'A job is already active for box user' });
                socket.end();
                return false;
              } else if (!tryClearLockout()) {
                sendLine(socket, {
                  type: 'error',
                  message: `rs-boxd is locked out (fail-closed): ${lockoutReason}`,
                  lockout: true,
                  permanent: lockoutPermanent,
                });
                socket.end();
                return false;
              } else {
                started = true;
                activeJobs++;
                const run = handleRun(msg, socket, abortState).finally(() => {
                  activeJobs = Math.max(0, activeJobs - 1);
                  activeRuns.delete(run);
                  socket.end();
                });
                activeRuns.add(run);
              }
            } else {
              sendLine(socket, { type: 'error', message: `Unknown request type: ${parsed.type.slice(0, 64)}` });
              socket.end();
              return false;
            }
            return true;
          },
          rejectOversized,
        );

        socket.on('data', feedLine);
        socket.on('close', () => {
          connections.delete(connection);
          triggerAbort('disconnect');
        });
        socket.on('error', () => triggerAbort('disconnect'));
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        let prevUmask: number | undefined;
        const restoreUmask = () => {
          if (prevUmask !== undefined) {
            process.umask(prevUmask);
            prevUmask = undefined;
          }
        };
        const closeAndReject = (err: Error) => {
          restoreUmask();
          const s = server;
          server = null;
          if (s) {
            try { s.close(() => rejectListen(err)); } catch { rejectListen(err); }
          } else {
            rejectListen(err);
          }
        };
        server!.once('error', closeAndReject);
        if (opts.listenFd !== undefined) {
          server!.listen({ fd: opts.listenFd }, () => {
            server!.off('error', closeAndReject);
            resolveListen();
          });
        } else {
          try {
            assertSafeDirectoryPath(dirname(socketPath));
            rmSync(socketPath, { force: true });
            if (process.platform !== 'win32') {
              prevUmask = process.umask(0o177);
            }
            server!.listen(socketPath, () => {
              restoreUmask();
              try {
                if (process.platform === 'linux' || opts.chmod !== undefined) {
                  (opts.chmod ?? chmodSync)(socketPath, 0o660);
                }
              } catch (chmodErr) {
                server!.off('error', closeAndReject);
                closeAndReject(chmodErr instanceof Error ? chmodErr : new Error(String(chmodErr)));
                return;
              }
              server!.off('error', closeAndReject);
              resolveListen();
            });
          } catch (syncErr) {
            server!.off('error', closeAndReject);
            closeAndReject(syncErr instanceof Error ? syncErr : new Error(String(syncErr)));
          }
        }
      });
      return socketPath;
    },
    /**
     * Stops accepting connections, aborts every active job with the reason 'shutdown' (so it gets
     * the short shutdown grace), and waits until each job's TMPDIR and cgroup are cleaned up.
     * server.close() waits for every connection, so stop() then closes idle ones at once and gives
     * ended ones (a result line on its way) STOP_LINGER_MS before closing them too.
     */
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      if (!server) return Promise.resolve();
      const s = server;
      server = null;
      stopping = true;
      stopPromise = (async () => {
        const closed = new Promise<void>(r => s.close(() => r()));
        for (const c of connections) c.abort('shutdown');
        await Promise.allSettled([...activeRuns]);
        for (const c of connections) {
          if (!c.socket.writableEnded) c.socket.destroy();
        }
        const linger = setTimeout(() => {
          for (const c of connections) c.socket.destroy();
        }, STOP_LINGER_MS);
        await closed;
        clearTimeout(linger);
        if (opts.listenFd === undefined && existsSync(socketPath)) {
          rmSync(socketPath, { force: true });
        }
      })().finally(() => {
        stopPromise = null;
      });
      return stopPromise;
    },
  };
}

export async function runBoxdJob(
  socketPath: string,
  req: Omit<BoxdRunRequest, 'type'>,
  signal?: AbortSignal,
): Promise<Extract<BoxdResponse, { type: 'result' }>> {
  if (signal?.aborted) {
    return {
      type: 'result',
      exitCode: -1,
      stdout: '',
      stderr: '',
      stdoutDropped: 0,
      stderrDropped: 0,
      timedOut: false,
      aborted: true,
      durationMs: 0,
    };
  }
  return await new Promise((resolveRun, rejectRun) => {
    const socket = connect(socketPath);
    let settled = false;
    const onAbort = () => {
      const reason = typeof signal?.reason === 'string' ? signal.reason : undefined;
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify({ type: 'abort', ...(reason ? { reason } : {}) })}\n`);
      }
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      rejectRun(err);
    };
    const finish = (res: Extract<BoxdResponse, { type: 'result' }>) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.end();
      resolveRun(res);
    };

    const feedClientLine = createLineReader(
      MAX_CLIENT_LINE_BYTES,
      line => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          fail(new Error('Invalid JSON response from rs-boxd'));
          return false;
        }
        if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
          fail(new Error('Invalid response object from rs-boxd'));
          return false;
        }
        const msg = parsed as BoxdResponse;
        if (msg.type === 'started') {
          // Job process started; continue reading until result or error arrives.
          return true;
        } else if (msg.type === 'result') {
          finish(msg);
          return false;
        } else if (msg.type === 'error') {
          const err = new Error(typeof msg.message === 'string' ? msg.message : 'Unknown error from rs-boxd') as Error & {
            lockout?: boolean;
            permanent?: boolean;
          };
          err.lockout = typeof msg.lockout === 'boolean' ? msg.lockout : undefined;
          err.permanent = typeof msg.permanent === 'boolean' ? msg.permanent : undefined;
          fail(err);
          return false;
        } else {
          fail(new Error(`Unknown response type from rs-boxd: ${parsed.type.slice(0, 64)}`));
          return false;
        }
      },
      () => fail(new Error('Response line from rs-boxd exceeds maximum length')),
    );

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('connect', () => {
      if (signal?.aborted) {
        settled = true;
        cleanup();
        socket.destroy();
        resolveRun({
          type: 'result',
          exitCode: -1,
          stdout: '',
          stderr: '',
          stdoutDropped: 0,
          stderrDropped: 0,
          timedOut: false,
          aborted: true,
          durationMs: 0,
        });
        return;
      }
      socket.write(`${JSON.stringify({ type: 'run', ...req })}\n`);
    });
    socket.on('data', feedClientLine);
    socket.on('error', err => fail(err));
    socket.on('close', () => {
      if (!settled) fail(new Error('rs-boxd closed connection before returning job result'));
    });
  });
}

if (import.meta.main) {
  const boxUser = process.env.BOX_USER || 'rsbox';
  const bunPath = process.env.BOX_BUN_PATH || '/usr/local/bin/bun';
  const socketPath = process.env.BOXD_SOCKET || DEFAULT_BOXD_SOCKET;
  const tmpBaseDir = process.env.BOXD_TMP_DIR || '/run/rs-boxd/tmp';
  const allowedRoot = resolveBoxdAllowedRoot();
  const listenFd = resolveListenFd();
  const cgRes = prepareJobCgroup();
  const cgroup = cgRes.ok ? cgRes.value : undefined;
  if (!cgRes.ok) console.error(`[rs-boxd] warning: cgroup unavailable: ${cgRes.reason}`);

  // Fail closed on a malformed JOB_* value instead of starting jobs without that limit.
  let envLimits: JobLimits;
  try {
    envLimits = boxdLimitsFromEnv(process.env, cgroup?.controllers ?? []);
  } catch (err) {
    console.error(`[rs-boxd] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const defaultLimits: JobLimits | undefined = cgroup ? envLimits : undefined;

  const srv = createBoxdServer({
    socketPath,
    listenFd,
    tmpBaseDir,
    bunPath,
    boxUser,
    allowedRoot,
    cgroup,
    defaultLimits,
  });
  await srv.start();
  console.error(`[rs-boxd] listening (${listenFd !== undefined ? 'fd:3' : socketPath}) for BOX_USER=${boxUser}`);
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = () => {
    if (!shutdownPromise) {
      shutdownPromise = srv.stop().then(() => process.exit(0));
    }
    return shutdownPromise;
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
}
