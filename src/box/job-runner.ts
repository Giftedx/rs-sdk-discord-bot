// Runs one job: a body of AI-written TypeScript with `bot` and `sdk` in scope. The runner
// wraps the body in the rs-sdk runScript(), writes it to the scratch directory, and runs it
// in a child Bun process. The child gets an explicit environment allow list with the boot
// token of the proxy, never the game password, the Discord token or the API key.
// The proxy accepts actions only while the job flag is on, and the runner turns it on only
// for the life of the child.
//
// With boxUser set (Linux), the child runs as that second Unix user through sudo (or via
// socket-activated rs-boxd), so it cannot read the secret files of the bot or the environment
// of the bot process. After each job the runner kills every process of the box user, so no
// code of a job stays behind.
// Without boxUser, the child runs as the same user as the bot: a known gap (docs/security.md).
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { errText } from '../shared/runtime';
import { redactSecrets } from '../shared/sanitize';
import { boxChildEnv } from '../shared/script-secrets';
import {
  BOX_ENV_NAMES,
  BOXD_MAX_FILE_BLOCKS,
  jobLimitMs,
  resolvePasswdIds,
  runBoxdJob,
} from './boxd';
import { createLimitedJobCgroup, type JobCgroup, type JobLimits } from './cgroup';
import { validateJobCode } from './preflight';
import {
  KILL_GRACE_MS,
  PKILL_REAP_DELAY_MS,
  SHUTDOWN_GRACE_MS,
  superviseChild,
  type BoxProcessAdapter,
} from './supervise';

export interface JobProxy {
  port: number;
  // A promise when the proxy is in the gamelink process; the runner waits for it.
  // May resolve with a refreshed `{ bootToken }` from gamelink.
  setJobActive(active: boolean): void | { bootToken?: string } | Promise<void | { bootToken?: string }>;
  // Optional post-kill idle wait so callers can clear jobActive + rotate tokens immediately,
  // kill/reap box processes, and then wait for in-flight gateway actions to drain.
  waitIdle?(): void | Promise<void>;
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
  boxdSocket?: string;        // optional Unix socket for rs-boxd daemon (avoids sudo)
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
  pkillSleepMs?: number;      // reap delay between post-exit pkill -KILL sweeps; default 25 ms
  lockout?: LockoutCoordinator; // optional shared lockout coordinator across runners sharing boxUser or boxdSocket
  log?: (line: string) => void; // server log for internal runner warnings
  spawn?: typeof Bun.spawn;   // injectable for tests
  spawnSync?: typeof Bun.spawnSync; // injectable for tests: runs the start-up scratchDir cleanup command
  fs?: Partial<JobRunnerFs>;  // injectable for tests: the fs calls of the scratchDir and job TMPDIR cleanup paths
}

/** The fs calls of the cleanup paths, so tests can inject a failure for every UID and platform. */
export interface JobRunnerFs {
  existsSync: typeof existsSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
}

const NODE_FS: JobRunnerFs = { existsSync, renameSync, rmSync };

export interface LockoutState {
  lockoutReason: string | null;
  lockoutPermanent: boolean;
  stuckCgroup: JobCgroup | null;
}

export interface LockoutCoordinator {
  isLockedOut(): boolean;
  lockoutReason(): string | null;
  isPermanent(): boolean;
  stuckCgroup(): JobCgroup | null;
  lock(reason: string, opts?: { permanent?: boolean; stuckCgroup?: JobCgroup | null }): void;
  tryClear(): boolean;
}

/** Creates a shared lockout coordinator so multiple runners sharing a boxUser or boxdSocket lock out together. */
export function createLockoutCoordinator(): LockoutCoordinator {
  const state: LockoutState = {
    lockoutReason: null,
    lockoutPermanent: false,
    stuckCgroup: null,
  };
  return {
    isLockedOut: () => state.lockoutReason !== null,
    lockoutReason: () => state.lockoutReason,
    isPermanent: () => state.lockoutPermanent,
    stuckCgroup: () => state.stuckCgroup,
    lock(reason, lockOpts) {
      if (state.lockoutReason === null || !state.lockoutPermanent) {
        state.lockoutReason = reason;
      }
      if (lockOpts?.permanent) {
        state.lockoutPermanent = true;
        state.stuckCgroup = null;
      } else if (lockOpts?.stuckCgroup && !state.lockoutPermanent) {
        state.stuckCgroup = lockOpts.stuckCgroup;
      }
    },
    tryClear() {
      if (state.lockoutReason === null) return true;
      if (state.lockoutPermanent) return false;
      if (state.stuckCgroup) {
        const k = state.stuckCgroup.killAll();
        const pidsRes = state.stuckCgroup.readPidsResult
          ? state.stuckCgroup.readPidsResult()
          : { ok: true as const, value: state.stuckCgroup.pids() };
        if (k.ok && pidsRes.ok && pidsRes.value.length === 0) {
          state.stuckCgroup.remove();
          state.stuckCgroup = null;
          state.lockoutReason = null;
          return true;
        }
        return false;
      }
      // Recoverable remote lockout (e.g. rs-boxd stuckCgroup): clear the client-side flag so the
      // next run can probe rs-boxd, which still enforces tryClearLockout() on the server side.
      state.lockoutReason = null;
      return true;
    },
  };
}

// The command of a job child. With a box user, sudo keeps only the listed variables and passes
// TMPDIR as a sudo CLI assignment so glibc ld.so UNSECURE_ENVVARS does not strip it.
// When cgroupProcsPath is set, a shell owned by the bot writes its own PID to cgroup.procs
// and enforces ulimit -f before execing sudo/bun: cgroup v2 unprivileged delegation forbids moving
// a root/boxUser PID after spawn, whereas cgroup membership and RLIMIT_FSIZE are inherited.
// Without a cgroup, a box user's job still gets the same ulimit -f as an rs-boxd job, from a
// /bin/sh that sudo starts as the box user (sudoers already allows /bin/sh for cleanup).
export function jobCommand(
  opts: Pick<JobRunnerOptions, 'boxUser' | 'bunPath' | 'sudoPath' | 'cgroupProcsPath'> & { tmpDir?: string; preloadPath?: string },
  file: string,
): string[] {
  const bunCmd = [
    opts.bunPath ?? (opts.boxUser ? '/usr/local/bin/bun' : process.execPath),
    '--smol',
    '--no-env-file',
    ...(opts.preloadPath ? ['--preload', opts.preloadPath] : []),
    file,
  ];
  const base = !opts.boxUser
    ? bunCmd
    : [
        opts.sudoPath ?? '/usr/bin/sudo', '-n', '-u', opts.boxUser,
        `--preserve-env=${BOX_ENV_NAMES.join(',')}`,
        ...(opts.tmpDir ? [`TMPDIR=${opts.tmpDir}`] : []),
        '--',
        ...(opts.cgroupProcsPath ? [] : ['/bin/sh', '-c', `ulimit -f ${BOXD_MAX_FILE_BLOCKS}; exec "$@"`, 'rs-job-lim']),
        ...bunCmd,
      ];
  if (!opts.cgroupProcsPath) return base;
  return [
    '/bin/sh', '-c',
    `cg="$1"; shift; { echo $$ > "$cg"; } 2>/dev/null || { echo "[job-runner] error: cannot enter job cgroup $cg" >&2; exit 125; }; ulimit -f ${BOXD_MAX_FILE_BLOCKS}; exec "$@"`,
    'rs-job-cg', opts.cgroupProcsPath, ...base,
  ];
}

export function boxKillCommand(opts: Pick<JobRunnerOptions, 'boxUser' | 'sudoPath' | 'pkillPath'>, signal: 'TERM' | 'KILL' = 'KILL'): string[] | null {
  if (!opts.boxUser) return null;
  return [opts.sudoPath ?? '/usr/bin/sudo', '-n', '-u', opts.boxUser, '--', opts.pkillPath ?? '/usr/bin/pkill', `-${signal}`, '-u', opts.boxUser];
}

export function boxCleanupCommand(opts: Pick<JobRunnerOptions, 'boxUser' | 'sudoPath'>, dir: string): string[] | null {
  if (!opts.boxUser) return null;
  return [
    opts.sudoPath ?? '/usr/bin/sudo', '-n', '-u', opts.boxUser, '--',
    '/bin/sh', '-c',
    'find "$1" -mindepth 1 -maxdepth 1 -exec chmod -R u+rwX -- {} +; find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +',
    '_', dir,
  ];
}

const PROBE_LIMIT_MS = 30_000;
const PROBE_REASON_CHARS = 300;

/**
 * Runs Bun once as the box user, with the command of a job. Resolves null when that works, else the
 * reason. Without this check, a wrong BOX_USER or sudo rule shows only when the first job fails.
 */
export async function probeBoxUser(opts: Pick<JobRunnerOptions, 'rootDir' | 'boxdSocket' | 'sudoPath' | 'spawn'> & {
  boxUser: string;
  bunPath: string;
  inCgroup: boolean; // jobs enter a cgroup: sudo then starts Bun itself, without a shell
}): Promise<string | null> {
  const run = async (): Promise<{ exitCode: number; stderr: string }> => {
    if (opts.boxdSocket) {
      // Every job loads protections.ts. Run by itself, it only defines functions.
      const file = join(opts.rootDir, 'src', 'box', 'protections.ts');
      return runBoxdJob(opts.boxdSocket, { file, cwd: opts.rootDir, env: {}, timeoutMs: PROBE_LIMIT_MS });
    }
    const cmd = jobCommand({ ...opts, tmpDir: '/tmp', cgroupProcsPath: opts.inCgroup ? '/dev/null' : undefined }, '--version');
    const child = (opts.spawn ?? Bun.spawn)(cmd, { cwd: opts.rootDir, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: { PATH: '/usr/bin:/bin' } });
    const [exitCode, stderr] = await Promise.all([child.exited, readBoundedText(child.stderr, SIGNAL_BOX_STDERR_BYTES)]);
    return { exitCode, stderr };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${PROBE_LIMIT_MS / 1000} s`)), PROBE_LIMIT_MS);
  });
  try {
    const { exitCode, stderr } = await Promise.race([run(), late]);
    return exitCode === 0 ? null : stderr.trim().replace(/\s*\n\s*/g, '; ').slice(0, PROBE_REASON_CHARS) || `exit ${exitCode}`;
  } catch (err) {
    // rs-boxd runs one job at a time. A job of the bot before this one shows that jobs can run.
    return /already active/.test(errText(err)) ? null : errText(err);
  } finally {
    clearTimeout(timer);
  }
}

export interface JobResult {
  exitCode: number;
  output: string;             // the tail of stdout and stderr, redacted
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  warnings?: string[];
}

export const OUTPUT_TAIL_CHARS = 6_000;
const SIGNAL_BOX_STDERR_BYTES = 1_024;

// Prepares a per-job temporary directory: prefers group-restricted 0o770 owned by
// boxUser's primary GID (requires rsbot in boxUser's supplementary group on Linux),
// falling back to sticky 0o1777 if GID lookup or chgrp fails. A failed chgrp is logged at
// error level (once per warnState, so once per runner): world-writable TMPDIRs are a security
// degradation. The line names the cause and the fix, because a sudo-mode setup without that
// group membership otherwise gets a world-writable TMPDIR for every job without noticing.
export function prepareJobTmpDir(
  jobTmpDir: string,
  boxUser: string | null | undefined,
  logErr?: (line: string) => void,
  deps?: {
    platform?: string;
    passwdPath?: string;
    chown?: (path: string, uid: number, gid: number) => void;
    chmod?: (path: string, mode: number) => void;
    warnState?: { warned: boolean };
  },
): void {
  mkdirSync(jobTmpDir, { recursive: true });
  if (!boxUser) return;
  const chmod = deps?.chmod ?? chmodSync;
  if ((deps?.platform ?? process.platform) === 'win32') {
    chmod(jobTmpDir, 0o770);
    return;
  }
  const ids = resolvePasswdIds(boxUser, deps?.passwdPath);
  if (!ids) {
    chmod(jobTmpDir, 0o1777);
    return;
  }
  let chgrpError: unknown;
  try {
    (deps?.chown ?? chownSync)(jobTmpDir, -1, ids.gid);
    chmod(jobTmpDir, 0o770);
    return;
  } catch (err) {
    /* fall through to sticky-bit fallback when rsbot lacks supplementary group */
    chgrpError = err;
  }
  chmod(jobTmpDir, 0o1777);
  if (deps?.warnState?.warned) return;
  if (deps?.warnState) deps.warnState.warned = true;
  const cause = (chgrpError as NodeJS.ErrnoException | undefined)?.code ?? errText(chgrpError);
  logErr?.(
    `[job-runner] error: could not chgrp ${jobTmpDir} to ${boxUser} (${cause}); using mode 01777 fallback, so job TMPDIRs are world-writable. ` +
    `Add the bot's Unix user to the ${boxUser} group (usermod -aG ${boxUser} <bot user>) and restart the bot to get mode 0770.`,
  );
}

export interface WrapJobOptions {
  helpersPath?: string;
  spellsPath?: string;
  typesPath?: string;
  args?: unknown;
  preflight?: boolean;
  onWarnings?: (warnings: string[]) => void;
}

function serializeJobArgs(args: unknown): string {
  if (args === undefined) return '{}';
  const json = JSON.stringify(args);
  if (json === undefined) return '{}';
  return json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Rewrites `job-N.ts:<line>:<col>` frames in stack traces to user job-body line numbers. */
export function rewriteJobStackLines(text: string, bodyLineOffset: number): string {
  if (bodyLineOffset <= 0) return text;
  return text.replace(/\b(job-\d+\.ts):(\d+):(\d+)\b/g, (full, file: string, lineStr: string, colStr: string) => {
    const line = Number(lineStr);
    if (!Number.isInteger(line) || line <= bodyLineOffset) return full;
    return `${file}:${line - bodyLineOffset}:${colStr}`;
  });
}

function buildWrappedJob(
  body: string,
  runnerPath: string,
  timeoutMs: number,
  protectionsPath?: string,
  opts: WrapJobOptions = {},
): { code: string; bodyLineOffset: number; warnings: string[] } {
  const pf = validateJobCode(body, { preflight: opts.preflight });
  opts.onWarnings?.(pf.warnings);
  const spec = JSON.stringify(runnerPath.replace(/\\/g, '/'));
  const runnerDir = dirname(runnerPath);
  const candidateSpells = opts.spellsPath ?? join(runnerDir, 'spells.ts');
  const candidateTypes = opts.typesPath ?? join(runnerDir, 'types.ts');
  const spellsImport = existsSync(candidateSpells)
    ? [`import { Spells } from ${JSON.stringify(candidateSpells.replace(/\\/g, '/'))};`]
    : [];
  const prayerImport = existsSync(candidateTypes)
    ? [`import { PRAYER_NAMES } from ${JSON.stringify(candidateTypes.replace(/\\/g, '/'))};`]
    : [];
  const helpersImport = opts.helpersPath
    ? [`import * as helpers from ${JSON.stringify(opts.helpersPath.replace(/\\/g, '/'))};`]
    : [];
  const argsDecl = `  const args: Record<string, any> = Object.freeze(${serializeJobArgs(opts.args)});`;
  const helperSetup = opts.helpersPath
    ? [`  helpers.setJobDeadline(Date.now() + ${Math.floor(timeoutMs)});`, '  helpers.checkJobActions(bot, sdk);']
    : [];

  if (!protectionsPath) {
    const prefix = [
      `import { runScript } from ${spec};`,
      ...spellsImport,
      ...prayerImport,
      ...helpersImport,
      `await runScript(async (ctx) => {`,
      `  const { bot, sdk } = ctx;`,
      argsDecl,
      ...helperSetup,
    ];
    return {
      code: [
        ...prefix,
        body,
        `}, { timeout: ${Math.floor(timeoutMs)} });`,
        '',
      ].join('\n'),
      bodyLineOffset: prefix.length,
      warnings: pf.warnings,
    };
  }
  const prot = JSON.stringify(protectionsPath.replace(/\\/g, '/'));
  const prefix = [
    `import { runScript } from ${spec};`,
    `import { startProtections } from ${prot};`,
    ...spellsImport,
    ...prayerImport,
    ...helpersImport,
    `await runScript(async (ctx) => {`,
    `  const { bot, sdk } = ctx;`,
    argsDecl,
    ...helperSetup,
    `  const protections = startProtections(bot, sdk);`,
    `  try {`,
  ];
  return {
    code: [
      ...prefix,
      body,
      `  } finally { protections.stop(); }`,
      `}, { timeout: ${Math.floor(timeoutMs)} });`,
      '',
    ].join('\n'),
    bodyLineOffset: prefix.length,
    warnings: pf.warnings,
  };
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
  return buildWrappedJob(body, runnerPath, timeoutMs, protectionsPath, opts).code;
}

/** The most characters of stderr in a job output that is too long. */
const STDERR_TAIL_CHARS = 1_500;

// `alreadyCut` counts characters that readTail dropped before this text.
export function tail(text: string, max = OUTPUT_TAIL_CHARS, alreadyCut = 0): string {
  const safeMax = Math.max(0, Math.floor(max));
  const cut = Math.max(0, text.length - safeMax) + alreadyCut;
  if (cut === 0) return text.toWellFormed();
  const kept = safeMax === 0 ? '' : text.slice(-safeMax).toWellFormed();
  return `[... ${cut} characters cut ...]\n${kept}`;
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

const CGROUP_PREFIXES = [
  '[job-runner] warning: cannot enter job cgroup ',
  '[job-runner] error: cannot enter job cgroup ',
  '[rs-boxd] error: cannot enter job cgroup',
];

function matchesRunnerWarningLine(line: string, prefix: string): boolean {
  return prefix.endsWith(' ')
    ? line.startsWith(prefix)
    : line === prefix || line.startsWith(`${prefix} `);
}

/** Removes internal leading job-runner warnings/errors from stderr and forwards them to the server logger instead of AI output. */
export function stripRunnerWarnings(
  stderr: string,
  log: (line: string) => void,
  opts?: { dropped?: number; cgroupPath?: string; secrets?: string[] },
): string {
  if ((opts?.dropped ?? 0) > 0) return stderr;
  const expectedPrefixes = opts?.cgroupPath
    ? CGROUP_PREFIXES.map(p => (p.endsWith(' ') ? `${p}${opts.cgroupPath}` : `${p} ${opts.cgroupPath}`))
    : CGROUP_PREFIXES;
  const lines = stderr.split('\n');
  let i = 0;
  while (i < lines.length && expectedPrefixes.some(p => matchesRunnerWarningLine(lines[i]!, p))) {
    const line = opts?.secrets?.length ? redactSecrets(lines[i]!, opts.secrets) : lines[i]!;
    log(line);
    i++;
  }
  return i === 0 ? stderr : lines.slice(i).join('\n');
}

export interface RunJobOptions {
  args?: unknown;
}

interface RawExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutDropped: number;
  stderrDropped: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

// Moves an unremovable scratchDir aside (a rename in the same parent) and then into a fresh
// scratchDir, so the quarantine sits where the next start-up cleanup retries it and where the
// backup's exclusion of each guild's `jobs` directory drops it. Throws if the first rename fails.
function quarantineScratchDir(dir: string, cause: unknown, fs: JobRunnerFs, logErr: (line: string) => void): void {
  const stamp = Date.now();
  const aside = `${dir}.quarantine-${stamp}`;
  fs.renameSync(dir, aside);
  const inside = join(dir, `.quarantine-${stamp}`);
  try {
    mkdirSync(dir, { recursive: true });
    fs.renameSync(aside, inside);
  } catch (moveErr) {
    logErr(`[job-runner] error: quarantined unremovable scratchDir to ${aside} outside scratchDir (remove it by hand): ${errText(cause)}; moving it into scratchDir failed: ${errText(moveErr)}`);
    return;
  }
  logErr(`[job-runner] error: quarantined unremovable scratchDir to ${inside}: ${errText(cause)}`);
}

function cleanupStartupScratch(
  dir: string,
  boxUser: string | null | undefined,
  boxCleanupCmd: (targetDir: string) => string[],
  logErr: (line: string) => void,
  fs: JobRunnerFs,
  spawnSync: typeof Bun.spawnSync,
): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch (err) {
    if (boxUser) {
      try {
        spawnSync(boxCleanupCmd(dir), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch { /* fall through to quarantine */ }
    }
    try {
      if (fs.existsSync(dir)) {
        quarantineScratchDir(dir, err, fs, logErr);
        return;
      }
    } catch { /* fall through */ }
    logErr(`[job-runner] warning: failed to clean scratchDir ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function cleanupJobTmpDir(
  dir: string,
  jobId: number,
  opts: Pick<JobRunnerOptions, 'boxUser' | 'scratchDir'>,
  boxCleanupCmd: (targetDir: string) => string[],
  spawn: typeof Bun.spawn,
  logErr: (line: string) => void,
  fs: JobRunnerFs,
): Promise<void> {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch (err) {
    if (opts.boxUser) {
      try {
        const p = spawn(boxCleanupCmd(dir), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { PATH: '/usr/bin:/bin' } });
        await p.exited;
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch { /* fall through to quarantine */ }
    }
    try {
      if (fs.existsSync(dir)) {
        const q = join(opts.scratchDir, `.quarantine-tmp-${jobId}-${Date.now()}`);
        fs.renameSync(dir, q);
        logErr(`[job-runner] error: quarantined unremovable jobTmpDir to ${q}: ${errText(err)}`);
        return;
      }
    } catch { /* fall through */ }
    logErr(`[job-runner] warning: failed to remove jobTmpDir ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function chmodCacheTree(dir: string): void {
  chmodSync(dir, 0o755);
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) chmodCacheTree(p);
    else if (ent.isFile()) chmodSync(p, 0o644);
  }
}

function createTranspilerPrewarmer(params: {
  opts: JobRunnerOptions;
  runnerPath: string;
  protectionsPath: string | undefined;
  helpersPath: string | undefined;
  preloadPath: string | undefined;
  spawn: typeof Bun.spawn;
}) {
  const { opts, runnerPath, protectionsPath, helpersPath, preloadPath, spawn } = params;
  let warmedCacheDir: string | null = null;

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
      const env: Record<string, string> = {
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: cacheDir,
      };
      if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
      if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
      const p = spawn([
        opts.bunPath ?? process.execPath,
        '--smol',
        '--no-env-file',
        ...(preloadPath ? ['--preload', preloadPath] : []),
        '-e',
        imports,
      ], {
        cwd: opts.rootDir,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        env,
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

  return {
    prewarm,
    getWarmedCacheDir: () => warmedCacheDir,
  };
}

function createBoxSignaler(
  opts: JobRunnerOptions,
  spawn: typeof Bun.spawn,
  logErr: (line: string) => void,
) {
  let killChain: Promise<unknown> = Promise.resolve();

  const runSignalBox = async (signal: 'TERM' | 'KILL'): Promise<{ code: number | null; stderr: string; critical: boolean }> => {
    const cmd = boxKillCommand(opts, signal);
    if (!cmd) return { code: null, stderr: '', critical: false };
    try {
      const p = spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', env: { PATH: '/usr/bin:/bin' } });
      const stderrPromise = p.stderr && typeof p.stderr === 'object' && 'getReader' in p.stderr
        ? readBoundedText(p.stderr as ReadableStream<Uint8Array>, SIGNAL_BOX_STDERR_BYTES)
        : Promise.resolve('');
      const [code, stderr] = await Promise.all([p.exited, stderrPromise]);
      const trimmed = stderr.trim();
      if (code === 0 || (code === 1 && trimmed.length === 0)) {
        return { code, stderr: trimmed, critical: false };
      }
      const safeErr = redactSecrets(trimmed, opts.secrets);
      logErr(`[job-runner] critical: box pkill -${signal} failed (exit ${code})${safeErr ? `: ${safeErr}` : ''}`);
      return { code, stderr: safeErr || `exit ${code}`, critical: true };
    } catch (err) {
      const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), opts.secrets);
      logErr(`[job-runner] critical: box pkill -${signal} spawn failed: ${safeErr}`);
      return { code: null, stderr: safeErr || 'spawn failed', critical: true };
    }
  };

  return (signal: 'TERM' | 'KILL') => {
    const next = killChain.then(() => runSignalBox(signal), () => runSignalBox(signal));
    killChain = next.catch(() => {});
    return next;
  };
}

function createRunLifecycle(
  opts: JobRunnerOptions,
  warmedCacheDir: string | null,
  logErr: (line: string) => void,
) {
  let jobFlagSet = false;
  let limitReached = false;
  let clearJobFlagPromise: Promise<void> | null = null;
  let waitIdlePromise: Promise<void> | null = null;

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

  // Both launch modes turn the job flag off at the job limit (and on abort), so the proxy refuses
  // actions from then on; the kill backstop of supervise or rs-boxd still lets the job print its
  // final state. Returns a function that disarms the timer and the abort listener.
  const clearJobFlagAtLimit = (limitMs: number, signal: AbortSignal | undefined): (() => void) => {
    const onAbort = () => { void clearJobFlag(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { limitReached = true; void clearJobFlag(); }, limitMs);
    return () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
  };

  const waitProxyIdle = (): Promise<void> => {
    if (!opts.proxy.waitIdle) return Promise.resolve();
    if (!waitIdlePromise) {
      waitIdlePromise = Promise.resolve()
        .then(() => opts.proxy.waitIdle!())
        .catch(err => {
          logErr(`proxy waitIdle failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
    return waitIdlePromise;
  };

  const activateAndBuildEnv = async (tmpDir?: string) => {
    const initialBootToken = opts.bootToken;
    jobFlagSet = true;
    const activeResult = await opts.proxy.setJobActive(true);
    // Snapshot bootToken AFTER setJobActive(true) resolves so rotated tokens take effect immediately.
    const bootToken = (activeResult && typeof activeResult === 'object' && typeof activeResult.bootToken === 'string' && activeResult.bootToken.length > 0)
      ? activeResult.bootToken
      : opts.bootToken;
    const env = boxChildEnv({
      account: opts.account,
      bootToken,
      proxyPort: opts.proxy.port,
      secrets: opts.secrets,
      ...(tmpDir ? { tmpDir } : {}),
    });
    const activeCache = warmedCacheDir && existsSync(warmedCacheDir) ? warmedCacheDir : null;
    if (opts.boxUser) {
      if (tmpDir) env.PATH = '/usr/bin:/bin';
      env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = activeCache ?? '0';
    } else if (activeCache) {
      env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = activeCache;
    }
    return { initialBootToken, bootToken, env };
  };

  const formatJobResult = (
    res: RawExecutionResult,
    tokens: { initialBootToken: string; bootToken: string },
    cgroupPath?: string,
    extra?: { bodyLineOffset?: number; warnings?: string[] },
  ): JobResult => {
    const redactList = [...new Set([...opts.secrets, tokens.initialBootToken, tokens.bootToken, opts.bootToken])];
    const cleanErr = stripRunnerWarnings(res.stderr, logErr, {
      dropped: res.stderrDropped,
      ...(cgroupPath ? { cgroupPath } : {}),
      secrets: redactList,
    });
    const clean = (text: string) => redactSecrets(extra?.bodyLineOffset ? rewriteJobStackLines(text, extra.bodyLineOffset) : text, redactList);
    const out = clean(res.stdout);
    let err = cleanErr.trim() ? clean(cleanErr) : '';
    // The result and the last state are at the end of stdout. A long stderr must not push them out.
    if (out.length + err.length > OUTPUT_TAIL_CHARS) err = tail(err, STDERR_TAIL_CHARS);
    return {
      exitCode: res.exitCode,
      output: tail(err ? `${out}\n--- stderr ---\n${err}` : out, OUTPUT_TAIL_CHARS, res.stdoutDropped + res.stderrDropped),
      // At the limit the job ends itself (its own timeout, or the proxy closes its connection) before the
      // supervisor has to stop it. That is a timeout too, not an error in the job.
      timedOut: res.timedOut || (limitReached && !res.aborted && res.exitCode !== 0),
      aborted: res.aborted,
      durationMs: res.durationMs,
      ...(extra?.warnings && extra.warnings.length > 0 ? { warnings: extra.warnings } : {}),
    };
  };

  return { clearJobFlag, clearJobFlagAtLimit, waitProxyIdle, activateAndBuildEnv, formatJobResult };
}

type RunLifecycle = ReturnType<typeof createRunLifecycle>;

async function runViaBoxd(params: {
  boxdSocket: string;
  file: string;
  preloadPath: string | undefined;
  limit: number;
  started: number;
  signal: AbortSignal | undefined;
  opts: JobRunnerOptions;
  lockout: LockoutCoordinator;
  lifecycle: RunLifecycle;
  bodyLineOffset: number;
  warnings: string[];
}): Promise<JobResult> {
  const { boxdSocket, file, preloadPath, limit, started, signal, opts, lockout, lifecycle, bodyLineOffset, warnings } = params;
  const { initialBootToken, bootToken, env } = await lifecycle.activateAndBuildEnv();
  if (signal?.aborted) {
    return {
      exitCode: -1,
      output: '',
      timedOut: false,
      aborted: true,
      durationMs: Date.now() - started,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
  const disarmFlagDeadline = lifecycle.clearJobFlagAtLimit(limit, signal);
  let res: Awaited<ReturnType<typeof runBoxdJob>>;
  try {
    res = await runBoxdJob(boxdSocket, {
      file,
      cwd: opts.rootDir,
      env,
      timeoutMs: limit,
      ...(preloadPath ? { preload: preloadPath } : {}),
      ...(opts.jobLimits ? { limits: opts.jobLimits } : {}),
    }, signal);
  } catch (err) {
    await lifecycle.clearJobFlag();
    await lifecycle.waitProxyIdle();
    if ((err as { lockout?: boolean })?.lockout) {
      const permanent = (err as { permanent?: boolean }).permanent !== false;
      lockout.lock(err instanceof Error ? err.message : String(err), { permanent });
    }
    throw err;
  } finally {
    disarmFlagDeadline();
  }
  if (!lockout.isPermanent() && !lockout.stuckCgroup()) {
    lockout.tryClear();
  }
  await lifecycle.clearJobFlag();
  await lifecycle.waitProxyIdle();
  return lifecycle.formatJobResult(res, { initialBootToken, bootToken }, undefined, { bodyLineOffset, warnings });
}

async function runViaLocalChild(params: {
  runnerId: number;
  jobId: number;
  file: string;
  jobTmpDir: string;
  preloadPath: string | undefined;
  limit: number;
  started: number;
  signal: AbortSignal | undefined;
  opts: JobRunnerOptions;
  spawn: typeof Bun.spawn;
  pkillSleepMs: number;
  signalBox: (sig: 'TERM' | 'KILL') => Promise<{ code: number | null; stderr: string; critical: boolean }>;
  lockout: LockoutCoordinator;
  logErr: (line: string) => void;
  tmpWarnState: { warned: boolean };
  lifecycle: RunLifecycle;
  bodyLineOffset: number;
  warnings: string[];
}): Promise<JobResult> {
  const {
    runnerId, jobId, file, jobTmpDir, preloadPath, limit, started, signal, opts,
    spawn, pkillSleepMs, signalBox, lockout, logErr, tmpWarnState, lifecycle, bodyLineOffset, warnings,
  } = params;

  let subCgroup: JobCgroup | undefined;
  let keepStuckSubCgroup = false;
  let disarmFlagDeadline: (() => void) | undefined;

  try {
    prepareJobTmpDir(jobTmpDir, opts.boxUser, logErr, { warnState: tmpWarnState });

    if (opts.cgroup) {
      const cgRes = createLimitedJobCgroup(
        opts.cgroup,
        `job-${process.pid}-${runnerId}-${jobId}`,
        opts.jobLimits,
        reason => logErr(`[job-runner] warning: cgroup cpu setLimits failed: ${reason}`),
      );
      if (!cgRes.ok) {
        logErr(`[job-runner] error: ${cgRes.reason}`);
        throw new Error(cgRes.reason);
      }
      subCgroup = cgRes.value;
    }
    const effectiveCgroupProcsPath = subCgroup ? join(subCgroup.path, 'cgroup.procs') : opts.cgroupProcsPath;

    const { initialBootToken, bootToken, env } = await lifecycle.activateAndBuildEnv(jobTmpDir);
    if (signal?.aborted) {
      return {
        exitCode: -1,
        output: '',
        timedOut: false,
        aborted: true,
        durationMs: Date.now() - started,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }
    disarmFlagDeadline = lifecycle.clearJobFlagAtLimit(limit, signal);
    const child = spawn(jobCommand({ ...opts, preloadPath, cgroupProcsPath: effectiveCgroupProcsPath, tmpDir: jobTmpDir }, file), {
      cwd: opts.rootDir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    });
    if (!effectiveCgroupProcsPath) {
      if (subCgroup) subCgroup.addProcess(child.pid);
      else {
        try { opts.onSpawn?.(child.pid); } catch { /* a failed move only loses the limits */ }
      }
    }
    const triggerCgroupKillFallback = async () => {
      const target = subCgroup ?? opts.cgroup;
      if (target) {
        const k = await (target.killAllAsync ? target.killAllAsync() : Promise.resolve(target.killAll()));
        if (!k.ok) logErr(`[job-runner] critical: cgroup kill fallback failed: ${k.reason}`);
      }
    };
    const invokeSignalBox = async (sig: 'TERM' | 'KILL') => {
      try {
        const res = await signalBox(sig);
        if (res.critical) {
          await triggerCgroupKillFallback();
          return { status: 'critical' as const, error: `box pkill -${sig} failed: ${res.stderr}` };
        }
        return { status: res.code === 0 ? ('matched' as const) : ('clean' as const) };
      } catch (err) {
        const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), opts.secrets);
        await triggerCgroupKillFallback();
        return { status: 'critical' as const, error: `box pkill -${sig} failed: ${safeErr}` };
      }
    };
    const sudoAdapter: BoxProcessAdapter | undefined = opts.boxUser
      ? {
          signal: sig => invokeSignalBox(sig),
          reapSweep: () => invokeSignalBox('KILL'),
        }
      : undefined;
    const res = await superviseChild({
      child,
      timeoutMs: limit,
      startedAt: started,
      signal,
      subCgroup,
      adapter: sudoAdapter,
      killGraceMs: KILL_GRACE_MS,
      shutdownGraceMs: SHUTDOWN_GRACE_MS,
      pkillSleepMs,
      log: logErr,
      logPrefix: '[job-runner]',
      onStop: () => { void lifecycle.clearJobFlag(); },
      beforePostExitReap: lifecycle.clearJobFlag,
      afterPostExitReap: lifecycle.waitProxyIdle,
    });
    if (res.lockout.lockedOut) {
      const reason = res.lockout.reason ?? 'Job runner locked out';
      if (res.lockout.permanent) {
        lockout.lock(reason, { permanent: true });
      } else if (subCgroup && res.lockout.keepSubCgroup) {
        lockout.lock(reason, { permanent: false, stuckCgroup: subCgroup });
        keepStuckSubCgroup = true;
      } else {
        lockout.lock(reason, { permanent: false });
      }
    }
    return lifecycle.formatJobResult(res, { initialBootToken, bootToken }, effectiveCgroupProcsPath, { bodyLineOffset, warnings });
  } finally {
    disarmFlagDeadline?.();
    if (subCgroup && !keepStuckSubCgroup) {
      const rm = subCgroup.remove();
      if (!rm.ok) logErr(`[job-runner] warning: failed to remove job cgroup: ${rm.reason}`);
    }
  }
}

let runnerSeq = 0;

export function createJobRunner(opts: JobRunnerOptions) {
  const runnerId = ++runnerSeq;
  const runnerPath = resolve(opts.rootDir, 'vendor', 'rs-sdk', 'sdk', 'runner.ts');
  const protectionsPath = opts.protections === false ? undefined : resolve(opts.rootDir, 'src', 'box', 'protections.ts');
  const candidateHelpersPath = resolve(opts.rootDir, 'src', 'box', 'helpers.ts');
  const helpersPath = existsSync(candidateHelpersPath) ? candidateHelpersPath : undefined;
  const candidatePreloadPath = resolve(opts.rootDir, 'src', 'box', 'collision-lazy.ts');
  const preloadPath = existsSync(candidatePreloadPath) ? candidatePreloadPath : undefined;
  const boxdSocket = (opts.boxdSocket ?? process.env.BOXD_SOCKET)?.trim() || undefined;
  const spawn = opts.spawn ?? Bun.spawn;
  const spawnSync = opts.spawnSync ?? Bun.spawnSync;
  const fs: JobRunnerFs = { ...NODE_FS, ...opts.fs };
  const pkillSleepMs = opts.pkillSleepMs ?? PKILL_REAP_DELAY_MS;
  const logErr = opts.log ?? console.error;
  let count = 0;
  let running = false;
  let activeJobId: number | null = null;
  const lockout = opts.lockout ?? createLockoutCoordinator();
  const tmpWarnState = { warned: false };
  const boxCleanupCmd = (dir: string) => boxCleanupCommand(opts, dir)!;

  cleanupStartupScratch(opts.scratchDir, opts.boxUser, boxCleanupCmd, logErr, fs, spawnSync);
  mkdirSync(opts.scratchDir, { recursive: true });
  // The box user reads the job files; it cannot write them.
  if (opts.boxUser) chmodSync(opts.scratchDir, 0o755);

  const { prewarm, getWarmedCacheDir } = createTranspilerPrewarmer({
    opts,
    runnerPath,
    protectionsPath,
    helpersPath,
    preloadPath,
    spawn,
  });
  if (opts.prewarmCache) void prewarm().catch(() => {});

  const signalBox = createBoxSignaler(opts, spawn, logErr);

  return {
    isRunning: () => running,
    currentJobId: () => activeJobId,
    isLockedOut: () => lockout.isLockedOut(),
    lockoutReason: () => lockout.lockoutReason(),
    prewarm,

    async run(body: string, timeoutMs: number, signal?: AbortSignal, runOpts: RunJobOptions = {}): Promise<JobResult> {
      if (running) throw new Error('a job is already running');
      const isRemoteRecoverable = Boolean(boxdSocket && lockout.isLockedOut() && !lockout.isPermanent() && !lockout.stuckCgroup());
      if (!isRemoteRecoverable && !lockout.tryClear()) {
        throw new Error(`Job runner is locked out (fail-closed): ${lockout.lockoutReason()}`);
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
      const lifecycle = createRunLifecycle(opts, getWarmedCacheDir(), logErr);

      try {
        const { code: wrapped, bodyLineOffset, warnings } = buildWrappedJob(body, runnerPath, limit, protectionsPath, {
          ...(helpersPath ? { helpersPath } : {}),
          ...(runOpts.args !== undefined ? { args: runOpts.args } : {}),
        });
        writeFileSync(file, wrapped, { mode: 0o644 });
        if (opts.boxUser) chmodSync(file, 0o644);

        if (boxdSocket) {
          return await runViaBoxd({ boxdSocket, file, preloadPath, limit, started, signal, opts, lockout, lifecycle, bodyLineOffset, warnings });
        }
        return await runViaLocalChild({
          runnerId,
          jobId,
          file,
          jobTmpDir,
          preloadPath,
          limit,
          started,
          signal,
          opts,
          spawn,
          pkillSleepMs,
          signalBox,
          lockout,
          logErr,
          tmpWarnState,
          lifecycle,
          bodyLineOffset,
          warnings,
        });
      } finally {
        try {
          await lifecycle.clearJobFlag();
          try { rmSync(file, { force: true }); } catch { /* ignore */ }
          if (!boxdSocket) {
            await cleanupJobTmpDir(jobTmpDir, jobId, opts, boxCleanupCmd, spawn, logErr, fs);
          }
        } finally {
          running = false;
          activeJobId = null;
        }
      }
    },
  };
}

export type JobRunner = ReturnType<typeof createJobRunner>;
