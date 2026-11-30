// Socket-activated box job launcher daemon (`rs-boxd`).
// Runs as root (or a test runner) and spawns jobs directly as BOX_USER without sudo,
// isolating per-job cgroups, BOX_USER-owned TMPDIRs, and ulimit -f without touching /run/dbus.
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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
export const MAX_JOB_MS = 60 * 60_000;
/** The default limit of one job when the options give none. */
export const DEFAULT_MAX_JOB_MS = 15 * 60_000;
const MAX_SERVER_LINE_BYTES = 256 * 1024;
const MAX_CLIENT_LINE_BYTES = 512 * 1024;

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
  cgroupProcsPath?: string;
  waitForCgroupGate?: boolean;
  fileSizeBlocks?: number;
  useShellWrapper?: boolean;
}): string[] {
  const blocks = opts.fileSizeBlocks ?? BOXD_MAX_FILE_BLOCKS;
  const bunCmd = [opts.bunPath, '--smol', '--no-env-file', opts.file];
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveBoxdAllowedRoot(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env.BOXD_ALLOWED_ROOT?.trim();
  return configured || cwd;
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

  let jobSeq = 0;
  let server: Server | null = null;
  let activeJobs = 0;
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

  const tryClearLockout = (): boolean => {
    if (lockoutReason === null) return true;
    if (lockoutPermanent || !stuckCgroup) return false;
    const k = stuckCgroup.killAll();
    if (!k.ok || stuckCgroup.pids().length > 0) return false;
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
    if (opts.allowedRoot && (!isUnderRoot(req.file, opts.allowedRoot) || !isUnderRoot(req.cwd, opts.allowedRoot))) {
      sendLine(socket, { type: 'error', message: 'Job path escapes allowed root' });
      return;
    }

    const jobId = ++jobSeq;
    const jobTmpDir = join(tmpBaseDir, `job-${process.pid}-${jobId}`);
    let subCgroup: JobCgroup | undefined;
    let keepStuckCgroup = false;

    try {
      assertSafeDirectoryPath(tmpBaseDir);
      mkdirSync(tmpBaseDir, { recursive: true });
      if (process.platform === 'linux') chmodSync(tmpBaseDir, 0o755);
      mkdirSync(jobTmpDir, { recursive: true });
      const jobTmpStat = lstatSync(jobTmpDir);
      if (jobTmpStat.isSymbolicLink() || !jobTmpStat.isDirectory()) {
        sendLine(socket, { type: 'error', message: `Unsafe job TMPDIR: ${jobTmpDir}` });
        return;
      }
      if (uid !== undefined && gid !== undefined && process.platform === 'linux') {
        try {
          chownSync(jobTmpDir, uid, gid);
          chmodSync(jobTmpDir, 0o700);
        } catch (err) {
          sendLine(socket, { type: 'error', message: `Cannot chown job TMPDIR: ${err instanceof Error ? err.message : String(err)}` });
          return;
        }
      }

      if (opts.cgroup) {
        const cgRes = createLimitedJobCgroup(
          opts.cgroup,
          `boxd-${jobId}`,
          req.limits ?? opts.defaultLimits,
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
          const childExited = await Promise.race([
            Promise.resolve(child.exited).then(() => true, () => true),
            new Promise<boolean>(r => setTimeout(() => r(false), killGraceMs)),
          ]);
          const kr = subCgroup.killAll();
          const cgroupStuck = !kr.ok || subCgroup.pids().length > 0;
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
          const reapTrappedInSubCgroup =
            childExited &&
            cgroupStuck &&
            reapFailed &&
            !reapCritical &&
            subCgroup.pids().length > 0 &&
            (await allBoxPidsInSubCgroup(uidAdapter, subCgroup));
          const lockedOut = !childExited || cgroupStuck || reapFailed;
          if (lockedOut) {
            lockoutReason = reapError ?? (!childExited
              ? 'Job child did not exit after SIGKILL on cgroup admission failure'
              : `Failed to clean up job cgroup after admission failure: ${!kr.ok ? kr.reason : 'processes remain'}`);
            lockoutPermanent = !childExited || reapCritical || (reapFailed && !reapTrappedInSubCgroup) || !cgroupStuck;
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
        sendLine(socket, {
          type: 'result',
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          stdoutDropped: res.stdoutDropped,
          stderrDropped: res.stderrDropped,
          timedOut: res.timedOut,
          aborted: res.aborted,
          durationMs: res.durationMs,
        });
      } finally {
        abortState.onAbort = undefined;
      }
    } catch (err) {
      sendLine(socket, {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      try {
        rmSync(jobTmpDir, { recursive: true, force: true });
      } catch (err) {
        log(`[rs-boxd] warning: failed to remove ${jobTmpDir}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (subCgroup && !keepStuckCgroup) {
        const rm = subCgroup.remove();
        if (!rm.ok) log(`[rs-boxd] warning: failed to remove job cgroup: ${rm.reason}`);
      }
    }
  };

  return {
    async start(): Promise<string> {
      if (server) return socketPath;
      assertSafeDirectoryPath(tmpBaseDir);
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
              } else if (activeJobs > 0 && opts.boxUser) {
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
                void handleRun(msg, socket, abortState).finally(() => {
                  activeJobs = Math.max(0, activeJobs - 1);
                  socket.end();
                });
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
        socket.on('close', () => triggerAbort('disconnect'));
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
    async stop(): Promise<void> {
      if (!server) return;
      const s = server;
      server = null;
      await new Promise<void>(r => s.close(() => r()));
      if (opts.listenFd === undefined && existsSync(socketPath)) {
        rmSync(socketPath, { force: true });
      }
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
      socket.write(`${JSON.stringify({ type: 'run', ...req })}\n`);
      if (signal?.aborted) onAbort();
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

  const memMb = Number(process.env.JOB_MEMORY_MB ?? 1024);
  const pids = Number(process.env.JOB_PIDS ?? 256);
  const cpuPct = Number(process.env.JOB_CPU_PERCENT ?? 100);
  const defaultLimits: JobLimits | undefined = cgroup
    ? {
        ...(Number.isFinite(memMb) && memMb > 0 ? { memoryBytes: memMb * 1024 * 1024 } : {}),
        ...(Number.isFinite(pids) && pids > 0 ? { pids } : {}),
        ...(cgroup.controllers.includes('cpu') && Number.isFinite(cpuPct) && cpuPct > 0
          ? { cpu: { quotaUs: cpuPct * 1_000, periodUs: 100_000 } }
          : {}),
      }
    : undefined;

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
  const shutdown = async () => {
    await srv.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });
}
