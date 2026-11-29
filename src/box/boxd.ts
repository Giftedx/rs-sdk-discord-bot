// Socket-activated box job launcher daemon (`rs-boxd`).
// Runs as root (or a test runner) and spawns jobs directly as BOX_USER without sudo,
// isolating per-job cgroups, BOX_USER-owned TMPDIRs, and ulimit -f without touching /run/dbus.
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { prepareJobCgroup, type JobCgroup, type JobLimits } from './cgroup';

export const DEFAULT_BOXD_SOCKET = '/run/rs-boxd/boxd.sock';
export const BOXD_MAX_FILE_BLOCKS = 65_536; // 32 MB in 512-byte blocks
/** The hard ceiling of one job (AI_MAX_JOB_MIN at most 60). */
export const MAX_JOB_MS = 60 * 60_000;
/** The default limit of one job when the options give none. */
export const DEFAULT_MAX_JOB_MS = 15 * 60_000;
const KILL_GRACE_MS = 3_000;
const SHUTDOWN_GRACE_MS = 500;
const PKILL_REAP_DELAY_MS = 25;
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
  | { type: 'error'; message: string; lockout?: boolean };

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
  log?: (line: string) => void;
}

/** The time limit of one job: timeoutMs, at least 1 s and at most maxJobMs (itself at most MAX_JOB_MS). */
export function jobLimitMs(timeoutMs: number, maxJobMs = DEFAULT_MAX_JOB_MS): number {
  const safeMax = Number.isFinite(maxJobMs) ? maxJobMs : DEFAULT_MAX_JOB_MS;
  const safeTimeout = Number.isFinite(timeoutMs) ? timeoutMs : 1_000;
  const cap = Math.min(Math.max(safeMax, 1_000), MAX_JOB_MS);
  return Math.min(Math.max(safeTimeout, 1_000), cap);
}

/** Resolves UID and GID for a local Unix user directly from /etc/passwd (never via NSS/dbus). */
export function resolvePasswdIds(username: string, passwdPath = '/etc/passwd'): { uid: number; gid: number } | null {
  try {
    const lines = readFileSync(passwdPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split(':');
      if (parts[0] === username && parts.length >= 4) {
        const uid = Number(parts[2]);
        const gid = Number(parts[3]);
        if (Number.isInteger(uid) && uid >= 0 && Number.isInteger(gid) && gid >= 0) {
          return { uid, gid };
        }
      }
    }
  } catch { /* non-Linux or unreadable */ }
  return null;
}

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
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let dropped = 0;
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      text += decoder.decode(value, { stream: !done });
      if (text.length > keep * 2 || (done && text.length > keep)) {
        dropped += text.length - keep;
        text = text.slice(-keep).toWellFormed();
      }
      if (done) return { text: text.toWellFormed(), dropped };
    }
  } catch {
    return { text: text.toWellFormed(), dropped };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

function exceedsByteLimit(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  return Buffer.byteLength(text, 'utf8') > maxBytes;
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

function isUnderRoot(target: string, root: string): boolean {
  const r = resolve(root);
  const t = resolve(target);
  const prefix = r.endsWith('/') || r.endsWith('\\') ? r : `${r}${process.platform === 'win32' ? '\\' : '/'}`;
  return t === r || t.startsWith(prefix);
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
      mkdirSync(tmpBaseDir, { recursive: true });
      if (process.platform === 'linux') chmodSync(tmpBaseDir, 0o755);
      mkdirSync(jobTmpDir, { recursive: true });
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
        const created = opts.cgroup.createJobCgroup(`boxd-${jobId}`);
        if (!created.ok) {
          sendLine(socket, { type: 'error', message: `Cannot create per-job cgroup (fail-closed): ${created.reason}` });
          return;
        }
        subCgroup = created.value;
        const limits = req.limits ?? opts.defaultLimits;
        if (limits) {
          const lim = subCgroup.setLimits(limits);
          if (!lim.ok) log(`[rs-boxd] warning: cgroup setLimits failed: ${lim.reason}`);
        }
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
          const kr = subCgroup.killAll();
          if (!kr.ok || subCgroup.pids().length > 0) {
            keepStuckCgroup = true;
          }
          sendLine(socket, {
            type: 'error',
            message: `Cannot admit job to cgroup (fail-closed): ${added.reason}`,
          });
          return;
        }
        writeGateOkAndClose(child);
      }
      sendLine(socket, { type: 'started', pid: child.pid });

      let timedOut = false;
      let aborted = false;
      let exited = false;
      let sweepAbort = false;
      let killAt = Infinity;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let pipeTimer: ReturnType<typeof setTimeout> | undefined;
      let killSweepsPromise: Promise<void> = Promise.resolve();
      let markStuck!: () => void;
      const stuckPromise = new Promise<'stuck'>(r => { markStuck = () => r('stuck'); });

      const sleepOrExit = (ms: number) => new Promise<void>(r => {
        const t = setTimeout(r, ms);
        void child.exited.then(() => { clearTimeout(t); r(); });
      });

      const killProcessGroupOrUid = () => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        if (subCgroup) subCgroup.killAll();
        if (uid !== undefined && (process.platform === 'linux' || opts.spawnSync !== undefined)) {
          try {
            spawnSync(['/usr/bin/pkill', '-KILL', '-u', String(uid)], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
          } catch { /* ignore */ }
        }
      };

      const runKillSweeps = async () => {
        killProcessGroupOrUid();
        for (let i = 0; i < 5 && !exited && !sweepAbort; i++) {
          await sleepOrExit(1_000);
          if (exited || sweepAbort) return;
          killProcessGroupOrUid();
        }
        if (!exited && !sweepAbort) {
          log('[rs-boxd] warning: job child did not exit after SIGKILL sweeps');
          markStuck();
        }
      };

      const stopChild = (graceMs = killGraceMs) => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        if (uid !== undefined && (process.platform === 'linux' || opts.spawnSync !== undefined)) {
          try {
            spawnSync(['/usr/bin/pkill', '-TERM', '-u', String(uid)], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
          } catch { /* ignore */ }
        }
        const target = Date.now() + graceMs;
        if (target < killAt) {
          killAt = target;
          clearTimeout(killTimer);
          killTimer = setTimeout(() => { killSweepsPromise = runKillSweeps(); }, graceMs);
        }
      };

      abortState.onAbort = (reason?: string) => {
        aborted = true;
        stopChild(reason === 'shutdown' ? shutdownGraceMs : killGraceMs);
      };
      if (abortState.aborted) abortState.onAbort(abortState.reason);

      deadlineTimer = setTimeout(() => {
        timedOut = true;
        stopChild(killGraceMs);
      }, timeoutMs + 15_000);

      const pipeAc = new AbortController();
      const outPromise = readTail(child.stdout as ReadableStream<Uint8Array>, 64_000, pipeAc.signal).catch(() => ({ text: '', dropped: 0 }));
      const errPromise = readTail(child.stderr as ReadableStream<Uint8Array>, 64_000, pipeAc.signal).catch(() => ({ text: '', dropped: 0 }));

      const exitOutcome = await Promise.race([
        child.exited.then(() => { exited = true; return 'exited' as const; }),
        stuckPromise,
      ]);
      exited = true;
      sweepAbort = true;
      clearTimeout(deadlineTimer);
      clearTimeout(killTimer);
      await killSweepsPromise.catch(() => {});

      let killOk = true;
      if (subCgroup) {
        const kr = subCgroup.killAll();
        if (!kr.ok || subCgroup.pids().length > 0) {
          killOk = false;
          keepStuckCgroup = true;
        }
      }
      if (uid !== undefined && (process.platform === 'linux' || opts.spawnSync !== undefined)) {
        let pkillAlive = true;
        for (let i = 0; i < 5; i++) {
          let pk: ReturnType<typeof Bun.spawnSync>;
          try {
            pk = spawnSync(['/usr/bin/pkill', '-KILL', '-u', String(uid)], {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'pipe',
            });
          } catch (pkErr) {
            log(`[rs-boxd] critical: pkill -KILL -u ${uid} spawn failed: ${pkErr instanceof Error ? pkErr.message : String(pkErr)}`);
            pkillAlive = true;
            break;
          }
          const pkStderr = pk.stderr
            ? (typeof pk.stderr === 'string' ? pk.stderr : Buffer.from(pk.stderr).toString('utf8')).trim()
            : '';
          if (pk.exitCode === 1 && pkStderr === '') {
            pkillAlive = false;
            break;
          }
          if (pk.exitCode === 0) {
            pkillAlive = true;
            if (i < 4 && pkillSleepMs > 0) {
              await new Promise<void>(r => setTimeout(r, pkillSleepMs));
            }
            continue;
          }
          log(`[rs-boxd] critical: pkill -KILL -u ${uid} failed (exit ${pk.exitCode})${pkStderr ? `: ${pkStderr}` : ''}`);
          pkillAlive = true;
          break;
        }
        if (pkillAlive) killOk = false;
      }

      if (exitOutcome === 'stuck') pipeAc.abort();
      else pipeTimer = setTimeout(() => pipeAc.abort(), 5_000);
      const [out, err] = await Promise.all([outPromise, errPromise]);
      clearTimeout(pipeTimer);

      if (!killOk || (exitOutcome === 'stuck' && !subCgroup && uid === undefined)) {
        sendLine(socket, {
          type: 'error',
          message: 'Job processes remained alive after SIGKILL sweeps and reap check',
          lockout: true,
        });
        return;
      }

      sendLine(socket, {
        type: 'result',
        exitCode: child.exitCode ?? -1,
        stdout: out.text,
        stderr: err.text,
        stdoutDropped: out.dropped,
        stderrDropped: err.dropped,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
      });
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
      server = createServer(socket => {
        let buf = '';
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
          buf = '';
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

        socket.on('data', chunk => {
          if (overflowed) return;
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl >= 0) {
            const rawLine = buf.slice(0, nl);
            if (exceedsByteLimit(rawLine, MAX_SERVER_LINE_BYTES)) {
              rejectOversized();
              return;
            }
            const line = rawLine.trim();
            buf = buf.slice(nl + 1);
            if (line) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(line);
              } catch {
                sendLine(socket, { type: 'error', message: 'Invalid JSON request' });
                socket.end();
                return;
              }
              if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
                sendLine(socket, { type: 'error', message: 'Invalid request object' });
                socket.end();
                return;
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
                  return;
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
                return;
              }
            }
            nl = buf.indexOf('\n');
          }
          if (exceedsByteLimit(buf, MAX_SERVER_LINE_BYTES)) {
            rejectOversized();
          }
        });
        socket.on('close', () => triggerAbort('disconnect'));
        socket.on('error', () => triggerAbort('disconnect'));
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        server!.once('error', rejectListen);
        if (opts.listenFd !== undefined) {
          server!.listen({ fd: opts.listenFd }, () => {
            server!.off('error', rejectListen);
            resolveListen();
          });
        } else {
          rmSync(socketPath, { force: true });
          server!.listen(socketPath, () => {
            try {
              if (process.platform === 'linux') chmodSync(socketPath, 0o660);
            } catch { /* ignore */ }
            server!.off('error', rejectListen);
            resolveListen();
          });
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
    let buf = '';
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

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ type: 'run', ...req })}\n`);
      if (signal?.aborted) onAbort();
    });
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const rawLine = buf.slice(0, nl);
        if (exceedsByteLimit(rawLine, MAX_CLIENT_LINE_BYTES)) {
          buf = '';
          fail(new Error('Response line from rs-boxd exceeds maximum length'));
          return;
        }
        const line = rawLine.trim();
        buf = buf.slice(nl + 1);
        if (line) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            fail(new Error('Invalid JSON response from rs-boxd'));
            return;
          }
          if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
            fail(new Error('Invalid response object from rs-boxd'));
            return;
          }
          const msg = parsed as BoxdResponse;
          if (msg.type === 'started') {
            // Job process started; continue reading until result or error arrives.
          } else if (msg.type === 'result') {
            finish(msg);
            return;
          } else if (msg.type === 'error') {
            const err = new Error(typeof msg.message === 'string' ? msg.message : 'Unknown error from rs-boxd') as Error & { lockout?: boolean };
            err.lockout = typeof msg.lockout === 'boolean' ? msg.lockout : undefined;
            fail(err);
            return;
          } else {
            fail(new Error(`Unknown response type from rs-boxd: ${parsed.type.slice(0, 64)}`));
            return;
          }
        }
        nl = buf.indexOf('\n');
      }
      if (exceedsByteLimit(buf, MAX_CLIENT_LINE_BYTES)) {
        buf = '';
        fail(new Error('Response line from rs-boxd exceeds maximum length'));
      }
    });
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
  const listenFd = process.env.LISTEN_FDS === '1' ? 3 : undefined;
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
