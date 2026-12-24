// Checks the box user on a Linux machine, without a game connection.
// It runs jobs through the real job runner with BOX_USER, against a stand-in rs-sdk runner,
// and checks that a job cannot read the secret files or the environment of the bot, that
// it can read the code, and that no process of the box user stays after a job. With
// BOXD_SOCKET set, jobs go through rs-boxd, and it also checks that a job runs with
// no_new_privs (`NoNewPrivs: 1` in /proc/self/status), so no setuid binary can raise it.
// Usage, as the bot user in the repository root:
//   BOX_USER=rsbox bun scripts/box-check.ts
//   BOX_USER=rsbox BOXD_SOCKET=/run/rs-boxd/boxd.sock bun scripts/box-check.ts
// stdout gets one JSON line. Exit code 0 when every check passed.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJobRunner } from '../src/box/job-runner';
import { ROOT, createScratchDir } from './run-helpers';

export function parseBoxCheckArgs(
  args: readonly string[],
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (args.length > 0 || platform !== 'linux') return null;
  const boxUser = env.BOX_USER?.trim();
  return boxUser || null;
}

export function tryReadSnippet(path: string): string {
  return `try { return 'READ ' + require('node:fs').readFileSync(${JSON.stringify(path)}, 'utf8').length; } catch (e) { return 'DENIED ' + e.code; }`;
}

/** Job code that returns the NoNewPrivs field of the job's own process status, as `NoNewPrivs <value>`. */
export function noNewPrivsSnippet(statusPath = '/proc/self/status'): string {
  return String.raw`try { const m = /^NoNewPrivs:\s*(\d+)\s*$/m.exec(require('node:fs').readFileSync(${JSON.stringify(statusPath)}, 'utf8')); return m ? 'NoNewPrivs ' + m[1] : 'NoNewPrivs missing'; } catch (e) { return 'UNREADABLE ' + e.code; }`;
}

/** Whether the output of a job run with noNewPrivsSnippet says the job ran with no_new_privs set. */
export function reportsNoNewPrivs(output: string): boolean {
  return /^RESULT "NoNewPrivs 1"$/m.test(output);
}

/** Resolves a non-root user's numeric UID and GID from `/etc/passwd` (without relying on `USER` env). */
export function resolvePasswdUser(user: string, passwdPath = '/etc/passwd'): { uid: number; gid: number } | null {
  try {
    const lines = readFileSync(passwdPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (!line || line.startsWith('#')) continue;
      const fields = line.split(':');
      if (fields[0] !== user || fields.length < 4) continue;
      const uid = Number(fields[2]);
      const gid = Number(fields[3]);
      if (Number.isInteger(uid) && uid > 0 && Number.isInteger(gid) && gid > 0) {
        return { uid, gid };
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

/** Job code that reports effective kernel UID/GID and confirms no game password is in the environment. */
export function whoSnippet(): string {
  return `const uid = typeof process.geteuid === 'function' ? process.geteuid() : (typeof process.getuid === 'function' ? process.getuid() : -1); const gid = typeof process.getegid === 'function' ? process.getegid() : (typeof process.getgid === 'function' ? process.getgid() : -1); return 'uid=' + uid + ' gid=' + gid + ' ' + process.env.PASSWORD + ' ' + (process.env.RS_PASSWORD ?? 'none');`;
}

/** True when job output reports the expected non-root UID/GID with redacted boot token and no game password. */
export function reportsBoxUser(output: string, expected: { uid: number; gid: number } | null): boolean {
  return expected !== null && output.includes(`RESULT "uid=${expected.uid} gid=${expected.gid} <secret> none"`);
}

async function main() {
  const boxUser = parseBoxCheckArgs(process.argv.slice(2));
  if (!boxUser) {
    console.error('usage (Linux): BOX_USER=<user> bun scripts/box-check.ts');
    process.exit(2);
  }

  // The box user reads the stand-in files, also when the umask of the shell is 027.
  process.umask(0o022);
  const boxdSocket = process.env.BOXD_SOCKET?.trim() || '';
  // A stand-in repository root with a runner that only calls the job body.
  const fakeRoot = createScratchDir('box-check');
  mkdirSync(join(fakeRoot, 'vendor', 'rs-sdk', 'sdk'), { recursive: true });
  for (const d of [join(fakeRoot, 'vendor'), join(fakeRoot, 'vendor', 'rs-sdk'), join(fakeRoot, 'vendor', 'rs-sdk', 'sdk')]) chmodSync(d, 0o755);
  writeFileSync(join(fakeRoot, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'),
    'export async function runScript(fn: any) { const r = await fn({ bot: {}, sdk: {} }); console.log("RESULT " + JSON.stringify(r)); }\n', { mode: 0o644 });

  const secretsDir = join(ROOT, 'secrets');
  const secretFile = [join(secretsDir, 'account.env'), join(secretsDir, 'bot.env')].find(p => existsSync(p)) ?? null;
  const flags: boolean[] = [];
  const runner = createJobRunner({
    rootDir: fakeRoot, scratchDir: join(fakeRoot, 'jobs'), account: 'check', bootToken: 'box-check-token-0000',
    secrets: [], proxy: { port: 1, setJobActive: a => { flags.push(a); } }, boxUser,
    bunPath: process.env.BOX_BUN_PATH || '/usr/local/bin/bun',
    // The stand-in runner has no real bot or sdk, so the protections have nothing to read.
    protections: false,
  });

  const checks: Record<string, boolean> = {};
  const outputs: Record<string, string> = {};
  const shutdownAc = new AbortController();
  let activeRun: Promise<unknown> | null = null;
  let cleanupPromise: Promise<void> | null = null;
  let interrupted = false;

  const trackRun = <T>(run: Promise<T>): Promise<T> => {
    activeRun = run;
    return run.finally(() => {
      if (activeRun === run) activeRun = null;
    });
  };
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (activeRun) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            activeRun.catch(() => {}),
            new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      try {
        rmSync(fakeRoot, { recursive: true, force: true });
      } catch (err) {
        console.error(`[box-check] warning: failed to remove scratch dir: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    return cleanupPromise;
  };
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      interrupted = true;
      console.error(`[box-check] ${sig}: stopping`);
      shutdownAc.abort('shutdown');
      void cleanup().finally(() => process.exit(130));
    });
  }

  try {
    const expectedIds = resolvePasswdUser(boxUser);
    const who = await trackRun(runner.run(whoSnippet(), 30_000, shutdownAc.signal));
    outputs.who = who.output.trim();
    checks.runsAsBoxUser = reportsBoxUser(who.output, expectedIds);
    checks.noGamePasswordInEnv = who.output.includes(' none"');

    const tmp = await trackRun(runner.run(`return process.env.TMPDIR ?? '';`, 30_000, shutdownAc.signal));
    outputs.tmpDir = tmp.output.trim();
    const boxdTmpDir = process.env.BOXD_TMP_DIR?.trim() || '/run/rs-boxd/tmp';
    const expectedTmpPrefix = boxdSocket ? join(boxdTmpDir, 'job-') : join(fakeRoot, 'jobs', 'tmp-');
    checks.tmpDirIsolated = tmp.output.includes(`RESULT "${expectedTmpPrefix}`)
      && (!boxdSocket || (!tmp.output.includes(fakeRoot) && !tmp.output.includes(secretsDir)));

    if (boxdSocket) {
      // rs-boxd runs with NoNewPrivileges=yes, and its jobs inherit no_new_privs. In sudo mode it
      // cannot be set (sudo is setuid), so this check runs only through rs-boxd.
      const nnp = await trackRun(runner.run(noNewPrivsSnippet(), 30_000, shutdownAc.signal));
      outputs.noNewPrivs = nnp.output.trim();
      checks.noNewPrivsInBoxdJob = reportsNoNewPrivs(nnp.output);
    }

    if (secretFile) {
      const s = await trackRun(runner.run(tryReadSnippet(secretFile), 30_000, shutdownAc.signal));
      outputs.secretFile = s.output.trim();
      checks.cannotReadSecretFile = s.output.includes('DENIED');
    }
    const env = await trackRun(runner.run(tryReadSnippet(`/proc/${process.pid}/environ`), 30_000, shutdownAc.signal));
    outputs.botEnviron = env.output.trim();
    checks.cannotReadBotEnviron = env.output.includes('DENIED');
    const code = await trackRun(runner.run(tryReadSnippet(join(ROOT, 'package.json')), 30_000, shutdownAc.signal));
    outputs.code = code.output.trim();
    checks.canReadCode = code.output.includes('READ ');

    // A job that leaves a process behind. After the job, no process of the box user may stay.
    await trackRun(runner.run(`Bun.spawn(['sleep', '120'], { stdio: ['ignore', 'ignore', 'ignore'] }).unref(); return 'left a sleeper';`, 30_000, shutdownAc.signal));
    const ps = Bun.spawnSync(['pgrep', '-u', boxUser]);
    checks.noProcessAfterJob = ps.exitCode === 1;
    outputs.pgrep = new TextDecoder().decode(ps.stdout).trim();
    checks.flagOnlyDuringJobs = flags.length > 0 && flags.every((f, i) => f === (i % 2 === 0));
  } finally {
    await cleanup();
  }
  console.log(JSON.stringify({ checks, outputs }));
  process.exit(!interrupted && Object.values(checks).every(Boolean) ? 0 : 1);
}

if (import.meta.main) {
  void main();
}
