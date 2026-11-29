// Runs one job: a body of AI-written TypeScript with `bot` and `sdk` in scope. The runner
// wraps the body in the rs-sdk runScript(), writes it to the scratch directory, and runs it
// in a child Bun process. The child gets an explicit environment allow list with the boot
// token of the proxy, never the game password, the Discord token or the API key.
// The proxy accepts actions only while the job flag is on, and the runner turns it on only
// for the life of the child.
//
// With boxUser set (Linux), the child runs as that second Unix user through sudo, so it
// cannot read the secret files of the bot or the environment of the bot process. After each
// job the runner kills every process of the box user, so no code of a job stays behind.
// Without boxUser, the child runs as the same user as the bot: a known gap (docs/security.md).
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactSecrets, type SecretSource } from '../shared/sanitize';
import { boxChildEnv } from '../shared/script-secrets';
import type { JobCgroup, JobLimits } from './cgroup';
import { preflightJobCode } from './preflight';

export interface JobProxy {
  port: number;
  // A promise when the proxy is in the gamelink process; the runner waits for it.
  // May resolve with a refreshed `{ bootToken }` from gamelink.
  setJobActive(active: boolean): void | { bootToken?: string } | Promise<void | { bootToken?: string }>;
}

export interface JobRunnerOptions {
  rootDir: string;            // repository root; the child runs here
  scratchDir: string;         // job files go here; emptied at start
  account: string;
  bootToken: string;
  secrets: string[];          // values that must never be in the child environment or the output
  proxy: JobProxy;
  bunPath?: string;           // default process.execPath; with boxUser, default /usr/local/bin/bun
  boxUser?: string | null;    // run jobs as this Unix user through sudo
  sudoPath?: string;          // default /usr/bin/sudo
  pkillPath?: string;         // default /usr/bin/pkill
  protections?: boolean;      // default true: run src/box/protections.ts inside each job
  cgroupProcsPath?: string;   // path to jobs/cgroup.procs; enters cgroup before execing sudo
  cgroup?: JobCgroup;         // parent jobs cgroup for per-job sub-cgroups and atomic cgroup.kill
  jobLimits?: JobLimits;      // optional per-job cgroup limits when cgroup is provided
  transpilerCacheDir?: string; // optional rsbot-owned read-only transpiler cache directory
  prewarmCache?: boolean;     // pre-warm a read-only transpiler cache in the background
  onSpawn?(pid: number): void; // called right after the spawn, for example to move the child into a cgroup
  maxJobMs?: number;          // the longest job; default DEFAULT_MAX_JOB_MS, at most MAX_JOB_MS
  log?: (line: string) => void; // server log for internal runner warnings
  spawn?: typeof Bun.spawn;   // injectable for tests
}

export const BOX_ENV_NAMES = [
  'BOT_USERNAME',
  'PASSWORD',
  'GATEWAY_URL',
  'SHOW_CHAT',
  'AUTO_LAUNCH_BROWSER',
  'TELEMETRY',
  'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
  'TMPDIR',
];

// The command of a job child. With a box user, sudo keeps only the listed variables.
// When cgroupProcsPath is set, a shell owned by the bot writes its own PID to cgroup.procs
// before execing sudo/bun: cgroup v2 unprivileged delegation forbids moving a root/boxUser PID
// after spawn, whereas cgroup membership is inherited across exec and sudo.
export function jobCommand(opts: Pick<JobRunnerOptions, 'boxUser' | 'bunPath' | 'sudoPath' | 'cgroupProcsPath'>, file: string): string[] {
  const base = !opts.boxUser
    ? [opts.bunPath ?? process.execPath, '--smol', '--no-env-file', file]
    : [opts.sudoPath ?? '/usr/bin/sudo', '-n', '-u', opts.boxUser, `--preserve-env=${BOX_ENV_NAMES.join(',')}`, '--',
      opts.bunPath ?? '/usr/local/bin/bun', '--smol', '--no-env-file', file];
  if (!opts.cgroupProcsPath) return base;
  return [
    '/bin/sh', '-c',
    'cg="$1"; shift; { echo $$ > "$cg"; } 2>/dev/null || { echo "[job-runner] error: cannot enter job cgroup $cg" >&2; exit 125; }; exec "$@"',
    'rs-job-cg', opts.cgroupProcsPath, ...base,
  ];
}

export function boxKillCommand(opts: Pick<JobRunnerOptions, 'boxUser' | 'sudoPath' | 'pkillPath'>, signal: 'TERM' | 'KILL' = 'KILL'): string[] | null {
  if (!opts.boxUser) return null;
  return [opts.sudoPath ?? '/usr/bin/sudo', '-n', '-u', opts.boxUser, '--', opts.pkillPath ?? '/usr/bin/pkill', `-${signal}`, '-u', opts.boxUser];
}

export interface JobResult {
  exitCode: number;
  output: string;             // the tail of stdout and stderr, redacted
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

/** The hard ceiling of one job (AI_MAX_JOB_MIN at most 60). */
export const MAX_JOB_MS = 60 * 60_000;
/** The default limit of one job when the options give none. */
export const DEFAULT_MAX_JOB_MS = 15 * 60_000;
/** The time limit of one job: timeoutMs, at least 1 s and at most maxJobMs (itself at most MAX_JOB_MS). */
export function jobLimitMs(timeoutMs: number, maxJobMs = DEFAULT_MAX_JOB_MS): number {
  const safeMax = Number.isFinite(maxJobMs) ? maxJobMs : DEFAULT_MAX_JOB_MS;
  const safeTimeout = Number.isFinite(timeoutMs) ? timeoutMs : 1_000;
  const cap = Math.min(Math.max(safeMax, 1_000), MAX_JOB_MS);
  return Math.min(Math.max(safeTimeout, 1_000), cap);
}
export const OUTPUT_TAIL_CHARS = 6_000;
const KILL_GRACE_MS = 3_000;
/** An abort with the reason 'shutdown' (the bot stops) kills the job after this short grace. */
export const SHUTDOWN_GRACE_MS = 500;
const SIGNAL_BOX_STDERR_BYTES = 1_024;

const jobTranspiler = new Bun.Transpiler({ loader: 'ts' });

export interface WrapJobOptions {
  helpersPath?: string;
  args?: unknown;
  preflight?: boolean;
}

function serializeJobArgs(args: unknown): string {
  if (args === undefined) return '{}';
  const json = JSON.stringify(args);
  if (json === undefined) return '{}';
  return json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// With protectionsPath, the job imports startProtections() and runs it during the body.
// The body sees `protections`, `args`, and (when helpersPath is set) `helpers`.
export function wrapJobCode(
  body: string,
  runnerPath: string,
  timeoutMs: number,
  protectionsPath?: string,
  opts: WrapJobOptions = {},
): string {
  try {
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any) {\n${body}\n}`);
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any) {\ntry {\n${body}\n} finally {}\n}`);
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any) {\nif (true) {\n${body}\n} else {}\n}`);
  } catch (err) {
    throw new Error(`Invalid job code: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (opts.preflight !== false) {
    const pf = preflightJobCode(body);
    if (pf.errors.length > 0) {
      throw new Error(`Invalid job code: ${pf.errors.join(' ')}`);
    }
  }
  const spec = JSON.stringify(runnerPath.replace(/\\/g, '/'));
  const helpersImport = opts.helpersPath
    ? [`import * as helpers from ${JSON.stringify(opts.helpersPath.replace(/\\/g, '/'))};`]
    : [];
  const argsDecl = `  const args: Record<string, any> = Object.freeze(${serializeJobArgs(opts.args)});`;
  if (!protectionsPath) {
    return [
      `import { runScript } from ${spec};`,
      ...helpersImport,
      `await runScript(async (ctx) => {`,
      `  const { bot, sdk } = ctx;`,
      argsDecl,
      body,
      `}, { timeout: ${Math.floor(timeoutMs)} });`,
      '',
    ].join('\n');
  }
  const prot = JSON.stringify(protectionsPath.replace(/\\/g, '/'));
  return [
    `import { runScript } from ${spec};`,
    `import { startProtections } from ${prot};`,
    ...helpersImport,
    `await runScript(async (ctx) => {`,
    `  const { bot, sdk } = ctx;`,
    argsDecl,
    `  const protections = startProtections(bot, sdk);`,
    `  try {`,
    body,
    `  } finally { protections.stop(); }`,
    `}, { timeout: ${Math.floor(timeoutMs)} });`,
    '',
  ].join('\n');
}

// `alreadyCut` counts characters that readTail dropped before this text.
export function tail(text: string, max = OUTPUT_TAIL_CHARS, alreadyCut = 0): string {
  const cut = Math.max(0, text.length - max) + alreadyCut;
  return cut === 0 ? text.toWellFormed() : `[... ${cut} characters cut ...]\n${text.slice(-max).toWellFormed()}`;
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

async function readBoundedText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - bytes;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        bytes += slice.byteLength;
        text += decoder.decode(slice, { stream: bytes < maxBytes });
        if (bytes >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
    text += decoder.decode();
    return text.toWellFormed();
  } catch {
    return text.toWellFormed();
  }
}

export function redactAll(text: string, secrets: SecretSource): string {
  return redactSecrets(text, secrets);
}

const CGROUP_PREFIXES = [
  '[job-runner] warning: cannot enter job cgroup ',
  '[job-runner] error: cannot enter job cgroup ',
];

/** Removes internal leading job-runner warnings/errors from stderr and forwards them to the server logger instead of AI output. */
export function stripRunnerWarnings(
  stderr: string,
  log: (line: string) => void,
  opts?: { dropped?: number; cgroupPath?: string; secrets?: string[] },
): string {
  if ((opts?.dropped ?? 0) > 0) return stderr;
  const expectedPrefixes = opts?.cgroupPath
    ? CGROUP_PREFIXES.map(p => `${p}${opts.cgroupPath}`)
    : CGROUP_PREFIXES;
  if (!expectedPrefixes.some(p => stderr.startsWith(p))) return stderr;
  const lines = stderr.split('\n');
  let i = 0;
  while (i < lines.length && expectedPrefixes.some(p => lines[i]!.startsWith(p))) {
    const line = opts?.secrets?.length ? redactAll(lines[i]!, opts.secrets) : lines[i]!;
    log(line);
    i++;
  }
  return i === 0 ? stderr : lines.slice(i).join('\n');
}

export function jobChildEnv(opts: { account: string; bootToken: string; proxyPort: number; secrets: string[]; tmpDir?: string }): Record<string, string> {
  return boxChildEnv(opts);
}

export interface RunJobOptions {
  args?: unknown;
}

export function createJobRunner(opts: JobRunnerOptions) {
  const runnerPath = resolve(opts.rootDir, 'vendor', 'rs-sdk', 'sdk', 'runner.ts');
  const protectionsPath = opts.protections === false ? undefined : resolve(opts.rootDir, 'src', 'box', 'protections.ts');
  const candidateHelpersPath = resolve(opts.rootDir, 'src', 'box', 'helpers.ts');
  const helpersPath = existsSync(candidateHelpersPath) ? candidateHelpersPath : undefined;
  let count = 0;
  let running = false;
  let activeJobId: number | null = null;
  let lockoutReason: string | null = null;
  let lockoutPermanent = false;
  let stuckCgroup: JobCgroup | null = null;
  let warmedCacheDir: string | null = null;

  rmSync(opts.scratchDir, { recursive: true, force: true });
  mkdirSync(opts.scratchDir, { recursive: true });
  // The box user reads the job files; it cannot write them.
  if (opts.boxUser) chmodSync(opts.scratchDir, 0o755);

  const spawn = opts.spawn ?? Bun.spawn;
  const logErr = opts.log ?? console.error;
  let killChain: Promise<unknown> = Promise.resolve();

  const chmodCacheTree = (dir: string): void => {
    chmodSync(dir, 0o755);
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) chmodCacheTree(p);
      else if (ent.isFile()) chmodSync(p, 0o644);
    }
  };

  const prewarm = async (): Promise<boolean> => {
    warmedCacheDir = null;
    if (!existsSync(runnerPath)) return false;
    const cacheDir = opts.transpilerCacheDir ?? join(opts.scratchDir, '.transpiler-cache');
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
      chmodSync(cacheDir, 0o755);
      const imports = [
        `import ${JSON.stringify(runnerPath.replace(/\\/g, '/'))};`,
        ...(protectionsPath && existsSync(protectionsPath) ? [`import ${JSON.stringify(protectionsPath.replace(/\\/g, '/'))};`] : []),
        ...(helpersPath ? [`import ${JSON.stringify(helpersPath.replace(/\\/g, '/'))};`] : []),
      ].join(' ');
      const p = spawn([opts.bunPath ?? process.execPath, '--smol', '--no-env-file', '-e', imports], {
        cwd: opts.rootDir,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        env: { ...jobChildEnv({ account: opts.account, bootToken: opts.bootToken, proxyPort: opts.proxy.port, secrets: opts.secrets }), BUN_RUNTIME_TRANSPILER_CACHE_PATH: cacheDir },
      });
      const code = await p.exited;
      if (code !== 0 || !existsSync(cacheDir)) return false;
      chmodCacheTree(cacheDir);
      warmedCacheDir = cacheDir;
      return true;
    } catch {
      warmedCacheDir = null;
      return false;
    }
  };
  if (opts.prewarmCache) void prewarm().catch(() => {});

  const runSignalBox = async (signal: 'TERM' | 'KILL'): Promise<{ code: number | null; stderr: string; critical: boolean }> => {
    const cmd = boxKillCommand(opts, signal);
    if (!cmd) return { code: null, stderr: '', critical: false };
    const p = spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: { PATH: '/usr/bin:/bin' } });
    const stderrPromise = p.stderr && typeof p.stderr === 'object' && 'getReader' in p.stderr
      ? readBoundedText(p.stderr as ReadableStream<Uint8Array>, SIGNAL_BOX_STDERR_BYTES)
      : Promise.resolve('');
    const [code, stderr] = await Promise.all([p.exited, stderrPromise]);
    const trimmed = stderr.trim();
    if (code === 1 && trimmed.length > 0) {
      const safeErr = redactSecrets(trimmed, opts.secrets);
      logErr(`[job-runner] critical: box pkill -${signal} failed (exit 1): ${safeErr}`);
      return { code, stderr: safeErr, critical: true };
    }
    if (code !== 0 && code !== 1) {
      const suffix = trimmed ? `: ${redactSecrets(trimmed, opts.secrets)}` : '';
      logErr(`[job-runner] warning: box pkill -${signal} exited with code ${code}${suffix}`);
    }
    return { code, stderr: trimmed, critical: false };
  };
  const signalBox = (signal: 'TERM' | 'KILL') => {
    const next = killChain.then(() => runSignalBox(signal), () => runSignalBox(signal));
    killChain = next.catch(() => {});
    return next;
  };

  return {
    isRunning: () => running,
    currentJobId: () => activeJobId,
    isLockedOut: () => lockoutReason !== null,
    lockoutReason: () => lockoutReason,
    prewarm,

    async run(body: string, timeoutMs: number, signal?: AbortSignal, runOpts: RunJobOptions = {}): Promise<JobResult> {
      if (running) throw new Error('a job is already running');
      if (lockoutReason !== null) {
        let cleared = false;
        if (!lockoutPermanent && stuckCgroup) {
          const k = stuckCgroup.killAll();
          if (k.ok && stuckCgroup.pids().length === 0) {
            stuckCgroup.remove();
            stuckCgroup = null;
            lockoutReason = null;
            cleared = true;
          }
        }
        if (!cleared) {
          throw new Error(`Job runner is locked out (fail-closed): ${lockoutReason}`);
        }
      }
      if (signal?.aborted) {
        return { exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: 0 };
      }
      running = true;
      const jobId = ++count;
      activeJobId = jobId;
      const limit = jobLimitMs(timeoutMs, opts.maxJobMs);
      const file = join(opts.scratchDir, `job-${jobId}.ts`);
      const jobTmpDir = join(opts.scratchDir, `tmp-${jobId}`);
      const started = Date.now();
      let timedOut = false;
      let aborted = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let pipeTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let jobFlagSet = false;
      let clearJobFlagPromise: Promise<void> | null = null;
      let subCgroup: JobCgroup | undefined;
      let keepStuckSubCgroup = false;

      const clearJobFlag = (): Promise<void> => {
        if (!jobFlagSet) return Promise.resolve();
        if (!clearJobFlagPromise) {
          clearJobFlagPromise = Promise.resolve()
            .then(() => opts.proxy.setJobActive(false))
            .then(() => { jobFlagSet = false; })
            .catch(err => {
              jobFlagSet = false;
              logErr(`job flag not turned off: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
        return clearJobFlagPromise;
      };
      let sweepAbort = false;
      try {
        const wrapped = wrapJobCode(body, runnerPath, limit, protectionsPath, {
          ...(helpersPath ? { helpersPath } : {}),
          ...(runOpts.args !== undefined ? { args: runOpts.args } : {}),
        });
        writeFileSync(file, wrapped, { mode: 0o644 });
        if (opts.boxUser) chmodSync(file, 0o644);
        mkdirSync(jobTmpDir, { recursive: true });
        if (opts.boxUser) chmodSync(jobTmpDir, 0o777);

        if (opts.cgroup) {
          const created = opts.cgroup.createJobCgroup(`job-${jobId}`);
          if (created.ok) {
            subCgroup = created.value;
            if (opts.jobLimits) {
              const limRes = subCgroup.setLimits(opts.jobLimits);
              if (!limRes.ok) logErr(`[job-runner] warning: cgroup setLimits failed: ${limRes.reason}`);
            }
          } else {
            logErr(`[job-runner] warning: cannot create per-job cgroup: ${created.reason}`);
          }
        }
        const effectiveCgroupProcsPath = subCgroup ? join(subCgroup.path, 'cgroup.procs') : opts.cgroupProcsPath;

        const initialBootToken = opts.bootToken;
        jobFlagSet = true;
        const activeResult = await opts.proxy.setJobActive(true);
        // Snapshot bootToken AFTER setJobActive(true) resolves so rotated tokens take effect immediately.
        const bootToken = (activeResult && typeof activeResult === 'object' && typeof activeResult.bootToken === 'string' && activeResult.bootToken.length > 0)
          ? activeResult.bootToken
          : opts.bootToken;

        const env = jobChildEnv({
          account: opts.account,
          bootToken,
          proxyPort: opts.proxy.port,
          secrets: opts.secrets,
          tmpDir: jobTmpDir,
        });
        const activeCache = warmedCacheDir && existsSync(warmedCacheDir) ? warmedCacheDir : null;
        if (opts.boxUser) {
          env.PATH = '/usr/bin:/bin';
          env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = activeCache ?? '0';
        } else if (activeCache) {
          env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = activeCache;
        }
        if (signal?.aborted) {
          return { exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: Date.now() - started };
        }
        const child = spawn(jobCommand({ ...opts, cgroupProcsPath: effectiveCgroupProcsPath }, file), {
          cwd: opts.rootDir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
        });
        if (!effectiveCgroupProcsPath) {
          if (subCgroup) subCgroup.addProcess(child.pid);
          else {
            try { opts.onSpawn?.(child.pid); } catch { /* a failed move only loses the limits */ }
          }
        }
        let killAt = Infinity;
        let exited = false;
        let killSweepsPromise: Promise<void> = Promise.resolve();
        let markStuck!: () => void;
        const stuckPromise = new Promise<'stuck'>(r => { markStuck = () => r('stuck'); });
        let criticalCleanupFailure: string | null = null;
        const triggerCgroupKillFallback = () => {
          const target = subCgroup ?? opts.cgroup;
          if (target) {
            const k = target.killAll();
            if (!k.ok) logErr(`[job-runner] critical: cgroup kill fallback failed: ${k.reason}`);
          }
        };
        const invokeSignalBox = async (sig: 'TERM' | 'KILL') => {
          const res = await signalBox(sig);
          if (res.critical) {
            criticalCleanupFailure = `box pkill -${sig} failed: ${res.stderr}`;
            triggerCgroupKillFallback();
          }
          return res;
        };
        const sleepOrExit = (ms: number) => new Promise<void>(resolve => {
          const t = setTimeout(resolve, ms);
          void child.exited.then(() => { clearTimeout(t); resolve(); });
        });
        const runKillSweeps = async () => {
          try { child.kill('SIGKILL'); } catch { /* EPERM on setuid sudo */ }
          if (subCgroup) subCgroup.killAll();
          if (opts.boxUser) await invokeSignalBox('KILL').catch(() => {});
          for (let i = 0; i < 5 && !exited && !sweepAbort; i++) {
            await sleepOrExit(1_000);
            if (exited || sweepAbort) return;
            try { child.kill('SIGKILL'); } catch { /* EPERM on setuid sudo */ }
            if (subCgroup) subCgroup.killAll();
            if (opts.boxUser) await invokeSignalBox('KILL').catch(() => {});
          }
          if (!exited && !sweepAbort) {
            logErr('[job-runner] warning: job child did not exit after SIGKILL sweeps');
            markStuck();
          }
        };
        const stopChild = (graceMs = KILL_GRACE_MS) => {
          void clearJobFlag();
          try { child.kill('SIGTERM'); } catch { /* EPERM on setuid sudo */ }
          if (opts.boxUser) void invokeSignalBox('TERM').catch(() => {});
          const targetKillAt = Date.now() + graceMs;
          if (targetKillAt < killAt) {
            killAt = targetKillAt;
            clearTimeout(killTimer);
            // A rejection in a timer is unhandled, and main.ts stops the bot on one.
            killTimer = setTimeout(() => { killSweepsPromise = runKillSweeps(); }, graceMs);
          }
        };
        // runScript has its own timeout; this one is the backstop, with room to print the state.
        deadline = setTimeout(() => { timedOut = true; stopChild(); }, limit + 15_000);
        onAbort = () => { aborted = true; stopChild(signal?.reason === 'shutdown' ? SHUTDOWN_GRACE_MS : KILL_GRACE_MS); };
        if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
        const pipeAc = new AbortController();
        const outText = readTail(child.stdout as ReadableStream<Uint8Array>, 64_000, pipeAc.signal).catch(() => ({ text: '', dropped: 0 }));
        const errText = readTail(child.stderr as ReadableStream<Uint8Array>, 64_000, pipeAc.signal).catch(() => ({ text: '', dropped: 0 }));
        const exitOutcome = await Promise.race([
          child.exited.then(() => { exited = true; return 'exited' as const; }),
          stuckPromise,
        ]);
        exited = true;
        sweepAbort = true;
        clearTimeout(deadline);
        clearTimeout(killTimer);
        await clearJobFlag();
        await killSweepsPromise.catch(() => {});
        // Kill what the job left behind, so that its pipes close and no code of it stays.
        let lastBoxKillCode: number | null = null;
        if (subCgroup) {
          const kr = subCgroup.killAll();
          if (!kr.ok) logErr(`[job-runner] warning: per-job cgroup killAll failed: ${kr.reason}`);
        }
        if (opts.boxUser) {
          for (let i = 0; i < 5; i++) {
            const res = await invokeSignalBox('KILL').catch(() => ({ code: 1, stderr: '', critical: false }));
            lastBoxKillCode = res.code;
            if (res.code !== 0) break;
          }
        }
        if (criticalCleanupFailure) {
          lockoutReason = criticalCleanupFailure;
          lockoutPermanent = true;
        } else if (exitOutcome === 'stuck') {
          const subPidsAlive = subCgroup ? subCgroup.pids().length > 0 : false;
          const boxAlive = opts.boxUser ? lastBoxKillCode === 0 : true;
          if (subPidsAlive || (!subCgroup && boxAlive)) {
            lockoutReason = 'previous job did not exit after SIGKILL sweeps and processes remain alive';
            if (subCgroup && subPidsAlive) {
              stuckCgroup = subCgroup;
              keepStuckSubCgroup = true;
            } else {
              lockoutPermanent = true;
            }
          }
        }
        if (exitOutcome === 'stuck') pipeAc.abort();
        else pipeTimer = setTimeout(() => pipeAc.abort(), 5_000);
        const [out, err] = await Promise.all([outText, errText]);
        clearTimeout(pipeTimer);
        const redactList = [...new Set([...opts.secrets, initialBootToken, bootToken, opts.bootToken])];
        const cleanErr = stripRunnerWarnings(err.text, logErr, {
          dropped: err.dropped,
          ...(effectiveCgroupProcsPath ? { cgroupPath: effectiveCgroupProcsPath } : {}),
          secrets: redactList,
        });
        const joined = cleanErr.trim() ? `${out.text}\n--- stderr ---\n${cleanErr}` : out.text;
        return {
          exitCode: child.exitCode ?? -1,
          output: tail(redactAll(joined, redactList), OUTPUT_TAIL_CHARS, out.dropped + err.dropped),
          timedOut,
          aborted,
          durationMs: Date.now() - started,
        };
      } finally {
        sweepAbort = true;
        clearTimeout(deadline);
        clearTimeout(killTimer);
        clearTimeout(pipeTimer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        await clearJobFlag();
        running = false;
        activeJobId = null;
        rmSync(file, { force: true });
        rmSync(jobTmpDir, { recursive: true, force: true });
        if (subCgroup && !keepStuckSubCgroup) {
          const rm = subCgroup.remove();
          if (!rm.ok) logErr(`[job-runner] warning: failed to remove job cgroup: ${rm.reason}`);
        }
      }
    },
  };
}

export type JobRunner = ReturnType<typeof createJobRunner>;
