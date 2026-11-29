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
import { chmodSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface JobProxy {
  port: number;
  // A promise when the proxy is in the gamelink process; the runner waits for it.
  setJobActive(active: boolean): void | Promise<void>;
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
  onSpawn?(pid: number): void; // called right after the spawn, for example to move the child into a cgroup
  maxJobMs?: number;          // the longest job; default DEFAULT_MAX_JOB_MS, at most MAX_JOB_MS
  log?: (line: string) => void; // server log for internal runner warnings
  spawn?: typeof Bun.spawn;   // injectable for tests
}

export const BOX_ENV_NAMES = ['BOT_USERNAME', 'PASSWORD', 'GATEWAY_URL', 'SHOW_CHAT', 'AUTO_LAUNCH_BROWSER', 'TELEMETRY', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH'];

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

const jobTranspiler = new Bun.Transpiler({ loader: 'ts' });

// With protectionsPath, the job imports startProtections() and runs it during the body.
// The body sees `protections` and can call protections.off().
export function wrapJobCode(body: string, runnerPath: string, timeoutMs: number, protectionsPath?: string): string {
  try {
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any) {\n${body}\n}`);
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any) {\ntry {\n${body}\n} finally {}\n}`);
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any) {\nif (true) {\n${body}\n} else {}\n}`);
  } catch (err) {
    throw new Error(`Invalid job code: ${err instanceof Error ? err.message : String(err)}`);
  }
  const spec = JSON.stringify(runnerPath.replace(/\\/g, '/'));
  if (!protectionsPath) {
    return [
      `import { runScript } from ${spec};`,
      `await runScript(async (ctx) => {`,
      `  const { bot, sdk } = ctx;`,
      body,
      `}, { timeout: ${Math.floor(timeoutMs)} });`,
      '',
    ].join('\n');
  }
  const prot = JSON.stringify(protectionsPath.replace(/\\/g, '/'));
  return [
    `import { runScript } from ${spec};`,
    `import { startProtections } from ${prot};`,
    `await runScript(async (ctx) => {`,
    `  const { bot, sdk } = ctx;`,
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
  return cut === 0 ? text : `[... ${cut} characters cut ...]\n${text.slice(-max)}`;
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
        text = text.slice(-keep);
      }
      if (done) return { text, dropped };
    }
  } catch {
    return { text, dropped };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export function redactAll(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join('<secret>');
  return out;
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

export function jobChildEnv(opts: { account: string; bootToken: string; proxyPort: number; secrets: string[] }): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? process.env.USERPROFILE ?? '',
    BOT_USERNAME: opts.account,
    PASSWORD: opts.bootToken,
    GATEWAY_URL: `ws://127.0.0.1:${opts.proxyPort}`,
    SHOW_CHAT: 'true',
    AUTO_LAUNCH_BROWSER: 'false',
    TELEMETRY: 'false',
  };
  if (process.platform === 'win32' && process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  for (const v of Object.values(env)) {
    if (opts.secrets.some(s => s.length > 0 && v === s)) throw new Error('a secret is in the job environment');
  }
  return env;
}

export function createJobRunner(opts: JobRunnerOptions) {
  const runnerPath = resolve(opts.rootDir, 'vendor', 'rs-sdk', 'sdk', 'runner.ts');
  const protectionsPath = opts.protections === false ? undefined : resolve(opts.rootDir, 'src', 'box', 'protections.ts');
  let count = 0;
  let running = false;
  let activeJobId: number | null = null;

  rmSync(opts.scratchDir, { recursive: true, force: true });
  mkdirSync(opts.scratchDir, { recursive: true });
  // The box user reads the job files; it cannot write them.
  if (opts.boxUser) chmodSync(opts.scratchDir, 0o755);

  const spawn = opts.spawn ?? Bun.spawn;
  const logErr = opts.log ?? console.error;
  let killChain: Promise<unknown> = Promise.resolve();
  const runSignalBox = async (signal: 'TERM' | 'KILL'): Promise<number | null> => {
    const cmd = boxKillCommand(opts, signal);
    if (!cmd) return null;
    const p = spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { PATH: '/usr/bin:/bin' } });
    const code = await p.exited;
    if (code !== 0 && code !== 1) {
      logErr(`[job-runner] warning: box pkill -${signal} exited with code ${code}`);
    }
    return code;
  };
  const signalBox = (signal: 'TERM' | 'KILL'): Promise<number | null> => {
    const next = killChain.then(() => runSignalBox(signal), () => runSignalBox(signal));
    killChain = next.catch(() => {});
    return next;
  };

  return {
    isRunning: () => running,
    currentJobId: () => activeJobId,

    async run(body: string, timeoutMs: number, signal?: AbortSignal): Promise<JobResult> {
      if (running) throw new Error('a job is already running');
      if (signal?.aborted) {
        return { exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: 0 };
      }
      running = true;
      const jobId = ++count;
      activeJobId = jobId;
      const limit = jobLimitMs(timeoutMs, opts.maxJobMs);
      const file = join(opts.scratchDir, `job-${jobId}.ts`);
      const started = Date.now();
      let timedOut = false;
      let aborted = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let pipeTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let jobFlagSet = false;
      let clearJobFlagPromise: Promise<void> | null = null;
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
        writeFileSync(file, wrapJobCode(body, runnerPath, limit, protectionsPath), { mode: 0o644 });
        if (opts.boxUser) chmodSync(file, 0o644);
        const bootToken = opts.bootToken;
        const env = jobChildEnv({ account: opts.account, bootToken, proxyPort: opts.proxy.port, secrets: opts.secrets });
        if (opts.boxUser) { env.PATH = '/usr/bin:/bin'; env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0'; }
        jobFlagSet = true;
        await opts.proxy.setJobActive(true);
        if (signal?.aborted) {
          return { exitCode: -1, output: '', timedOut: false, aborted: true, durationMs: Date.now() - started };
        }
        const child = spawn(jobCommand(opts, file), {
          cwd: opts.rootDir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
        });
        if (!opts.cgroupProcsPath) {
          try { opts.onSpawn?.(child.pid); } catch { /* a failed move only loses the limits */ }
        }
        let killAt = Infinity;
        let exited = false;
        let killSweepsPromise: Promise<void> = Promise.resolve();
        let markStuck!: () => void;
        const stuckPromise = new Promise<'stuck'>(r => { markStuck = () => r('stuck'); });
        const sleepOrExit = (ms: number) => new Promise<void>(resolve => {
          const t = setTimeout(resolve, ms);
          void child.exited.then(() => { clearTimeout(t); resolve(); });
        });
        const runKillSweeps = async () => {
          try { child.kill('SIGKILL'); } catch { /* EPERM on setuid sudo */ }
          if (opts.boxUser) await signalBox('KILL').catch(() => {});
          for (let i = 0; i < 5 && !exited && !sweepAbort; i++) {
            await sleepOrExit(1_000);
            if (exited || sweepAbort) return;
            try { child.kill('SIGKILL'); } catch { /* EPERM on setuid sudo */ }
            if (opts.boxUser) await signalBox('KILL').catch(() => {});
          }
          if (!exited && !sweepAbort) {
            logErr('[job-runner] warning: job child did not exit after SIGKILL sweeps');
            markStuck();
          }
        };
        const stopChild = (graceMs = KILL_GRACE_MS) => {
          void clearJobFlag();
          try { child.kill('SIGTERM'); } catch { /* EPERM on setuid sudo */ }
          if (opts.boxUser) void signalBox('TERM').catch(() => {});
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
        if (opts.boxUser) {
          for (let i = 0; i < 5; i++) {
            const code = await signalBox('KILL').catch(() => 1);
            if (code !== 0) break;
          }
        }
        if (exitOutcome === 'stuck') pipeAc.abort();
        else pipeTimer = setTimeout(() => pipeAc.abort(), 5_000);
        const [out, err] = await Promise.all([outText, errText]);
        clearTimeout(pipeTimer);
        const redactList = [...new Set([...opts.secrets, bootToken, opts.bootToken])];
        const cleanErr = stripRunnerWarnings(err.text, logErr, {
          dropped: err.dropped,
          ...(opts.cgroupProcsPath ? { cgroupPath: opts.cgroupProcsPath } : {}),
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
      }
    },
  };
}

export type JobRunner = ReturnType<typeof createJobRunner>;
