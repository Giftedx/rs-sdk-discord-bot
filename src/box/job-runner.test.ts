import { describe, expect, jest, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactSecrets } from '../shared/sanitize';
import { boxChildEnv } from '../shared/script-secrets';
import { BOXD_MAX_FILE_BLOCKS, DEFAULT_MAX_JOB_MS, jobLimitMs, MAX_JOB_MS } from './boxd';
import { boxCleanupCommand, boxKillCommand, createJobRunner, createLockoutCoordinator, jobCommand, probeBoxUser, rewriteJobStackLines, stripRunnerWarnings, tail, wrapJobCode } from './job-runner';
import { readTail, SHUTDOWN_GRACE_MS } from './supervise';

describe('job runner helpers', () => {
  test('the job limit is 15 min by default and at most 60 min', () => {
    expect(DEFAULT_MAX_JOB_MS).toBe(15 * 60_000);
    expect(MAX_JOB_MS).toBe(60 * 60_000);
    expect(jobLimitMs(30 * 60_000)).toBe(15 * 60_000);
    expect(jobLimitMs(30 * 60_000, 40 * 60_000)).toBe(30 * 60_000);
    expect(jobLimitMs(90 * 60_000, 120 * 60_000)).toBe(60 * 60_000);
    expect(jobLimitMs(10)).toBe(1_000);
  });
  test('wrapJobCode puts the body inside runScript with bot and sdk', () => {
    const src = wrapJobCode('await bot.chopTree();', 'C:\\x\\runner.ts', 60_000);
    expect(src).toContain('import { runScript } from "C:/x/runner.ts";');
    expect(src).toContain('const { bot, sdk } = ctx;');
    expect(src).toContain('await bot.chopTree();');
    expect(src).toContain('{ timeout: 60000 }');
    expect(src).not.toContain('startProtections');
  });

  test('wrapJobCode with a protections path starts and stops the protections around the body', () => {
    const src = wrapJobCode('return 1;', '/r/runner.ts', 1_000, 'C:\\r\\protections.ts');
    expect(src).toContain('import { startProtections } from "C:/r/protections.ts";');
    const start = src.indexOf('const protections = startProtections(bot, sdk);');
    expect(start).toBeGreaterThan(0);
    expect(src.indexOf('return 1;')).toBeGreaterThan(start);
    expect(src).toContain('finally { protections.stop(); }');
  });

  test('wrapJobCode rejects brace-escapes with an Error', () => {
    expect(() => wrapJobCode('return 1; }', '/r/runner.ts', 1_000)).toThrow();
    expect(() => wrapJobCode('return 1; } finally {', '/r/runner.ts', 1_000, '/r/prot.ts')).toThrow();
    expect(() => wrapJobCode('}\nconsole.log(1);\n{', '/r/runner.ts', 1_000, '/r/prot.ts')).toThrow();
    expect(() => wrapJobCode('}); console.log(1); ({', '/r/runner.ts', 1_000, '/r/prot.ts')).toThrow();
  });

  test('the job environment holds the boot token and no secret', () => {
    const env = boxChildEnv({ account: 'abc', bootToken: 'tok', proxyPort: 7790, secrets: ['gamepass123'] });
    expect(env.PASSWORD).toBe('tok');
    expect(env.GATEWAY_URL).toBe('ws://127.0.0.1:7790');
    expect(Object.keys(env)).not.toContain('DISCORD_TOKEN');
    expect(() => boxChildEnv({ account: 'abc', bootToken: 'same', proxyPort: 1, secrets: ['same'] })).toThrow();
  });

  test('jobCommand with a box user uses sudo, sets TMPDIR via sudo CLI assignment, and keeps the token out of argv', () => {
    expect(jobCommand({}, '/j.ts')).toEqual([process.execPath, '--smol', '--no-env-file', '/j.ts']);
    const cmd = jobCommand({ boxUser: 'rsbox', tmpDir: '/tmp/job-1' }, '/j.ts');
    expect(cmd.slice(0, 4)).toEqual(['/usr/bin/sudo', '-n', '-u', 'rsbox']);
    expect(cmd[4]).toStartWith('--preserve-env=BOT_USERNAME,PASSWORD,GATEWAY_URL');
    expect(cmd[4]).not.toContain('TMPDIR');
    expect(cmd[5]).toBe('TMPDIR=/tmp/job-1');
    expect(cmd.slice(-4)).toEqual(['/usr/local/bin/bun', '--smol', '--no-env-file', '/j.ts']);
    expect(boxKillCommand({})).toBeNull();
    expect(boxKillCommand({ boxUser: 'rsbox' })).toEqual(['/usr/bin/sudo', '-n', '-u', 'rsbox', '--', '/usr/bin/pkill', '-KILL', '-u', 'rsbox']);
    expect(boxKillCommand({ boxUser: 'rsbox' }, 'TERM')).toEqual(['/usr/bin/sudo', '-n', '-u', 'rsbox', '--', '/usr/bin/pkill', '-TERM', '-u', 'rsbox']);
  });

  test('jobCommand with cgroupProcsPath enters the cgroup and sets ulimit -f before execing sudo', () => {
    const cgPath = '/sys/fs/cgroup/system.slice/rs-discord-bot.service/jobs/cgroup.procs';
    const cmd = jobCommand({ boxUser: 'rsbox', cgroupProcsPath: cgPath, tmpDir: '/tmp/job-2' }, '/j.ts');
    expect(cmd.slice(0, 5)).toEqual([
      '/bin/sh', '-c',
      'cg="$1"; shift; { echo $$ > "$cg"; } 2>/dev/null || { echo "[job-runner] error: cannot enter job cgroup $cg" >&2; exit 125; }; ulimit -f 65536; exec "$@"',
      'rs-job-cg', cgPath,
    ]);
    expect(cmd.slice(5, 9)).toEqual(['/usr/bin/sudo', '-n', '-u', 'rsbox']);
    expect(cmd).toContain('TMPDIR=/tmp/job-2');
    expect(cmd.slice(-4)).toEqual(['/usr/local/bin/bun', '--smol', '--no-env-file', '/j.ts']);
  });

  test('jobCommand with a box user and no cgroup still caps job file size like rs-boxd', () => {
    const cmd = jobCommand({ boxUser: 'rsbox', tmpDir: '/tmp/job-3' }, '/j.ts');
    const dashDash = cmd.indexOf('--');
    expect(cmd.slice(0, 4)).toEqual(['/usr/bin/sudo', '-n', '-u', 'rsbox']);
    expect(cmd.slice(dashDash + 1, dashDash + 3)).toEqual(['/bin/sh', '-c']);
    expect(cmd[dashDash + 3]).toBe(`ulimit -f ${BOXD_MAX_FILE_BLOCKS}; exec "$@"`);
    expect(cmd.slice(-4)).toEqual(['/usr/local/bin/bun', '--smol', '--no-env-file', '/j.ts']);
    // Without a box user (a development run) the command stays the bare Bun child.
    expect(jobCommand({}, '/j.ts')).toEqual([process.execPath, '--smol', '--no-env-file', '/j.ts']);
  });

  describe('probeBoxUser', () => {
    const box = { rootDir: tmpdir(), boxUser: 'rsbox', bunPath: '/usr/local/bin/bun', inCgroup: false };
    const fakeSpawn = (exited: Promise<number>, stderr = '') => {
      const calls: { cmd: string[]; env: unknown }[] = [];
      const spawn = ((cmd: string[], o: { env: unknown }) => {
        calls.push({ cmd, env: o.env });
        return { exited, stderr: new Response(stderr).body };
      }) as unknown as typeof Bun.spawn;
      return { calls, spawn };
    };

    test('runs Bun with the command of a job, in the form of the mode in use', async () => {
      const { calls, spawn } = fakeSpawn(Promise.resolve(0), 'sudo: unable to resolve host box1\n');
      expect(await probeBoxUser({ ...box, spawn })).toBeNull();
      expect(await probeBoxUser({ ...box, inCgroup: true, spawn })).toBeNull();
      expect(calls.map(c => c.cmd)).toEqual([
        jobCommand({ boxUser: 'rsbox', tmpDir: '/tmp' }, '--version'),
        jobCommand({ boxUser: 'rsbox', tmpDir: '/tmp', cgroupProcsPath: '/dev/null' }, '--version'),
      ]);
      expect(calls[0]!.env).toEqual({ PATH: '/usr/bin:/bin' });
    });

    test.each([
      [1, 'sudo: unable to resolve host box1\nsudo: a password is required\n', 'sudo: unable to resolve host box1; sudo: a password is required'],
      [1, '', 'exit 1'],
      [1, `error: ${'x'.repeat(900)}`, `error: ${'x'.repeat(293)}`],
    ])('gives the reason when the box user cannot run Bun (exit %d, stderr %j)', async (code, stderr, reason) => {
      expect(await probeBoxUser({ ...box, spawn: fakeSpawn(Promise.resolve(code), stderr).spawn })).toBe(reason);
    });

    test('gives a reason without sudo, and when sudo never ends', async () => {
      const noSudo = (() => { throw new Error('ENOENT: no such file or directory, posix_spawn \'/usr/bin/sudo\''); }) as unknown as typeof Bun.spawn;
      expect(await probeBoxUser({ ...box, spawn: noSudo })).toContain("posix_spawn '/usr/bin/sudo'");
      jest.useFakeTimers();
      try {
        const reason = probeBoxUser({ ...box, spawn: fakeSpawn(new Promise(() => {})).spawn });
        jest.advanceTimersByTime(30_000);
        expect(await reason).toBe('no answer in 30 s');
      } finally {
        jest.useRealTimers();
      }
    });

    test.skipIf(process.platform === 'win32')('works with a real shell and Bun behind sudo, and names a Bun path that does not exist', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'probe-'));
      const sudoPath = join(dir, 'sudo');
      writeFileSync(sudoPath, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
      try {
        for (const inCgroup of [false, true]) {
          expect(await probeBoxUser({ ...box, sudoPath, bunPath: process.execPath, inCgroup })).toBeNull();
          expect(await probeBoxUser({ ...box, sudoPath, bunPath: join(dir, 'no-bun'), inCgroup })).toContain(join(dir, 'no-bun'));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('with rs-boxd, sends one small job through the socket', async () => {
      const { createBoxdServer } = await import('./boxd');
      const rootDir = mkdtempSync(join(tmpdir(), 'probe-boxd-'));
      const boxdSocket = join(rootDir, 'boxd.sock');
      const spawn = (() => { throw new Error('sudo must not run'); }) as unknown as typeof Bun.spawn;
      mkdirSync(join(rootDir, 'src', 'box'), { recursive: true });
      copyFileSync(join(import.meta.dir, 'protections.ts'), join(rootDir, 'src', 'box', 'protections.ts'));
      const probe = (over = {}) => probeBoxUser({ ...box, rootDir, boxdSocket, spawn, ...over });
      const paths = { socketPath: boxdSocket, tmpBaseDir: join(rootDir, 'boxd-tmp'), allowedRoot: rootDir };
      try {
        expect(await probe()).not.toBeNull(); // nothing listens yet
        const srv = createBoxdServer(paths);
        await srv.start();
        try {
          expect(await probe()).toBeNull();
          expect(await probe({ rootDir: join(import.meta.dir, '..', '..') })).toContain('escapes allowed root');
        } finally {
          await srv.stop();
        }
        // While a job runs, rs-boxd refuses the next one. That is no fault of the box user.
        const starts: number[] = [];
        const busy = createBoxdServer({
          ...paths, boxUser: 'rsbox', boxUid: 2_147_483_000, boxGid: 2_147_483_000, chown: () => {},
          spawn: (() => {
            starts.push(1);
            return { pid: 4444, exitCode: 0, exited: Bun.sleep(100).then(() => 0), stdout: new Response('').body, stderr: new Response('').body, kill: () => {} };
          }) as unknown as typeof Bun.spawn,
          spawnSync: (() => ({ exitCode: 1, stderr: Buffer.from('') })) as unknown as typeof Bun.spawnSync,
        });
        await busy.start();
        try {
          expect(await Promise.all([probe(), probe()])).toEqual([null, null]);
          expect(starts).toEqual([1]);
        } finally {
          await busy.stop();
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    });
  });

  test('redactSecrets and tail', () => {
    expect(redactSecrets('a sekret b SEKRET c', ['sek', 'sekret'])).toBe('a <secret> b <secret> c');
    expect(tail('x'.repeat(10), 4)).toContain('6 characters cut');
    expect(tail(`${'a'.repeat(10)}😀`, 5).isWellFormed()).toBe(true);
  });

  test('wrapJobCode injects args, helpers, and preflight checks', () => {
    const src = wrapJobCode('return args.place;', '/r/runner.ts', 5_000, undefined, {
      helpersPath: 'C:\\r\\helpers.ts',
      args: { place: 'draynor bank' },
    });
    expect(src).toContain('import * as helpers from "C:/r/helpers.ts";');
    expect(src).toContain('Object.freeze({"place":"draynor bank"})');

    expect(() => wrapJobCode('await bot.tradeWith("someone");', '/r/runner.ts', 5_000)).toThrow(/Blocked PvP\/trade/);
    expect(() => wrapJobCode('await sdk.sendSay("::bank");', '/r/runner.ts', 5_000)).toThrow(/blocked client commands/);
    expect(() => wrapJobCode('while (true) { await sdk.waitForTicks(1); }', '/r/runner.ts', 5_000)).toThrow(/Infinite loop/);
    expect(() => wrapJobCode('while (true) { if (Date.now() > deadline) break; }', '/r/runner.ts', 5_000)).not.toThrow();
    expect(() => wrapJobCode('const re = /[\'"]/; await bot.tradeWith("someone");', '/r/runner.ts', 5_000)).toThrow(/Blocked PvP\/trade/);
    expect(() => wrapJobCode('const re = /[\'"`]\\/x/; const y = 10 / 2; return re.test("a") ? y : 0;', '/r/runner.ts', 5_000)).not.toThrow();
  });

  test('stripRunnerWarnings logs cgroup warning/error and omits it from AI stderr', () => {
    const logged: string[] = [];
    const out = stripRunnerWarnings('[job-runner] warning: cannot enter job cgroup /sys/fs/cgroup/jobs/cgroup.procs\nreal error\n', l => logged.push(l));
    expect(logged).toEqual(['[job-runner] warning: cannot enter job cgroup /sys/fs/cgroup/jobs/cgroup.procs']);
    expect(out).toBe('real error\n');
    expect(stripRunnerWarnings('[job-runner] warning: cannot enter job cgroup /x\n', l => logged.push(l)).trim()).toBe('');
    const errLogs: string[] = [];
    const errOut = stripRunnerWarnings('[job-runner] error: cannot enter job cgroup /cg/jobs/cgroup.procs\nboom\n', l => errLogs.push(l), { cgroupPath: '/cg/jobs/cgroup.procs' });
    expect(errLogs).toEqual(['[job-runner] error: cannot enter job cgroup /cg/jobs/cgroup.procs']);
    expect(errOut).toBe('boom\n');

    const boxdLogs: string[] = [];
    const boxdOut = stripRunnerWarnings('[rs-boxd] error: cannot enter job cgroup\nboom\n', l => boxdLogs.push(l));
    expect(boxdLogs).toEqual(['[rs-boxd] error: cannot enter job cgroup']);
    expect(boxdOut).toBe('boom\n');
    const boxdSpoof = stripRunnerWarnings('[rs-boxd] error: cannot enter job cgroupspoof\nboom\n', l => boxdLogs.push(l));
    expect(boxdSpoof).toBe('[rs-boxd] error: cannot enter job cgroupspoof\nboom\n');
  });
});

describe('job runner', () => {
  // A fake repository root whose vendor runner runs the body without a game connection.
  function fakeRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'jobroot-'));
    mkdirSync(join(root, 'vendor', 'rs-sdk', 'sdk'), { recursive: true });
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'),
      'export async function runScript(fn: any) { console.log("pw=" + process.env.PASSWORD); const r = await fn({ bot: {}, sdk: {} }); console.log("result=" + r); }\n');
    // The real protections file, so the test covers its import into a job.
    mkdirSync(join(root, 'src', 'box'), { recursive: true });
    copyFileSync(join(import.meta.dir, 'protections.ts'), join(root, 'src', 'box', 'protections.ts'));
    return root;
  }

  test('runs the body, turns the job flag on only during the job, and redacts the token', async () => {
    const root = fakeRoot();
    const flags: boolean[] = [];
    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: ['gamepass123'], proxy: { port: 1, setJobActive: a => { flags.push(a); } },
    });
    const r = await runner.run('console.log("hello " + typeof bot);', 10_000);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('hello object');
    expect(r.output).toContain('pw=<secret>');
    expect(r.output).not.toContain('boot-token-1234');
    expect(flags).toEqual([true, false]);
    expect(runner.isRunning()).toBe(false);
  });

  test('the body can turn the protections off and its return value passes through', async () => {
    const root = fakeRoot();
    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: [], proxy: { port: 1, setJobActive: () => {} },
    });
    const r = await runner.run('protections.off(); return JSON.stringify(protections.status());', 10_000);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('result={"enabled":false,"eats":0,"flees":0}');
  });

  test('abort stops the job', async () => {
    const root = fakeRoot();
    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: [], proxy: { port: 1, setJobActive: () => {} },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await runner.run('await new Promise(r => setTimeout(r, 30_000));', 60_000, ac.signal);
    expect(r.aborted).toBe(true);
    expect(r.durationMs).toBeLessThan(10_000);
  });

  test('a shutdown abort kills a job that ignores SIGTERM after the short grace', async () => {
    const root = fakeRoot();
    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: [], proxy: { port: 1, setJobActive: () => {} },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort('shutdown'), 300);
    const r = await runner.run('process.on("SIGTERM", () => {}); await new Promise(r => setTimeout(r, 30_000));', 60_000, ac.signal);
    expect(r.aborted).toBe(true);
    // The normal grace is 3 s; a shutdown kills after SHUTDOWN_GRACE_MS.
    expect(SHUTDOWN_GRACE_MS).toBeLessThan(1_000);
    expect(r.durationMs).toBeLessThan(2_800);
    expect(runner.isRunning()).toBe(false);
  });

  test('clears job flag even if setJobActive(true) rejects, clears idempotently on abort, and redacts snapshotted bootToken', async () => {
    const root = fakeRoot();
    const flags: boolean[] = [];
    const failingRunner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch1'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: [],
      proxy: {
        port: 1,
        setJobActive: async a => {
          flags.push(a);
          if (a) throw new Error('proxy down');
        },
      },
    });
    await expect(failingRunner.run('return 1;', 10_000)).rejects.toThrow('proxy down');
    expect(flags).toEqual([true, false]);
    expect(failingRunner.isRunning()).toBe(false);

    const abortFlags: boolean[] = [];
    const opts = {
      rootDir: root, scratchDir: join(root, 'scratch2'), account: 'abc', bootToken: 'initial-boot-token',
      secrets: [], proxy: { port: 1, setJobActive: (a: boolean) => { abortFlags.push(a); } },
    };
    const runner = createJobRunner(opts);
    const ac = new AbortController();
    setTimeout(() => {
      opts.bootToken = 'mutated-boot-token';
      ac.abort();
    }, 200);
    const r = await runner.run('console.log("mutated-boot-token"); await new Promise(r => setTimeout(r, 30_000));', 60_000, ac.signal);
    expect(r.aborted).toBe(true);
    expect(abortFlags).toEqual([true, false]);
    expect(r.output).not.toContain('initial-boot-token');
    expect(r.output).not.toContain('mutated-boot-token');
  });

  test('serializes signalBox calls across TERM, kill sweeps, and post-exit sweeps without overlap', async () => {
    const root = fakeRoot();
    const logs: string[] = [];
    const signals: string[] = [];
    let activePkills = 0;
    let maxConcurrentPkills = 0;
    let killCount = 0;
    const spawn: typeof Bun.spawn = ((cmd: string[], spawnOpts: any) => {
      if (cmd.includes('/usr/bin/pkill')) {
        const sig = cmd.includes('-TERM') ? 'TERM' : 'KILL';
        signals.push(sig);
        activePkills++;
        maxConcurrentPkills = Math.max(maxConcurrentPkills, activePkills);
        const delayMs = sig === 'TERM' ? 650 : 80;
        const code = sig === 'KILL' && ++killCount >= 2 ? 1 : 0;
        const exited = Bun.sleep(delayMs).then(() => {
          activePkills--;
          return code;
        });
        return { pid: 99999, exited, exitCode: null, kill: () => {} } as unknown as ReturnType<typeof Bun.spawn>;
      }
      // Translate sudo wrapper into a real local Bun child process for cross-platform testing.
      const file = cmd.at(-1)!;
      return Bun.spawn([process.execPath, '--smol', '--no-env-file', file], spawnOpts);
    }) as typeof Bun.spawn;

    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch-serial'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: [], proxy: { port: 1, setJobActive: () => {} }, boxUser: 'rsbox',
      log: line => logs.push(line), spawn,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort('shutdown'), 50);
    const r = await runner.run('process.on("SIGTERM", () => {}); await new Promise(r => setTimeout(r, 30_000));', 60_000, ac.signal);
    expect(r.aborted).toBe(true);
    expect(maxConcurrentPkills).toBe(1);
    expect(signals).toEqual(['TERM', 'KILL', 'KILL']);
    expect(logs).toEqual([]);
  });

  test('strips cgroup entry error without /bin/sh redirection noise leaking into output', async () => {
    const root = fakeRoot();
    const cgPath = join(root, 'missing-cgroup-dir', 'cgroup.procs');
    const logs: string[] = [];
    const encoder = new TextEncoder();
    const spawn: typeof Bun.spawn = ((cmd: string[], spawnOpts: any) => {
      if (existsSync('/bin/sh')) return Bun.spawn(cmd, spawnOpts);
      const stderr = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(`[job-runner] error: cannot enter job cgroup ${cgPath}\n`));
          c.close();
        },
      });
      const stdout = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
      return {
        pid: 99998,
        stdout,
        stderr,
        exitCode: 125,
        exited: Promise.resolve(125),
        kill: () => {},
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch-cg'), account: 'abc', bootToken: 'boot-token-1234',
      secrets: [], proxy: { port: 1, setJobActive: () => {} }, cgroupProcsPath: cgPath,
      log: line => logs.push(line), spawn,
    });
    const r = await runner.run('return 1;', 10_000);
    expect(r.exitCode).toBe(125);
    expect(logs).toEqual([`[job-runner] error: cannot enter job cgroup ${cgPath}`]);
    expect(r.output).toBe('');
    expect(r.output).not.toContain('/bin/sh');
    expect(r.output).not.toContain(cgPath);
  });
});

describe('readTail', () => {
  const streamOf = (chunks: string[]) => new ReadableStream<Uint8Array>({
    start(c) { const e = new TextEncoder(); for (const s of chunks) c.enqueue(e.encode(s)); c.close(); },
  });
  test('keeps short output whole', async () => {
    expect(await readTail(streamOf(['ab', 'cd']))).toEqual({ text: 'abcd', dropped: 0 });
  });
  test('keeps only the last characters of long output and counts the rest', async () => {
    const chunks = Array.from({ length: 50 }, (_, i) => String(i % 10).repeat(100));
    const r = await readTail(streamOf(chunks), 250);
    expect(r.text.length).toBe(250);
    expect(r.dropped).toBe(5000 - 250);
    expect(r.text).toBe(chunks.join('').slice(-250));
  });
  test('tail adds the characters that readTail dropped to its count', () => {
    expect(tail('abc', 10, 7)).toBe('[... 7 characters cut ...]\nabc');
    expect(tail('abcdef', 4, 2)).toBe('[... 4 characters cut ...]\ncdef');
    expect(tail('abc', 10)).toBe('abc');
  });
  test('readTail preserves buffered output when aborted and stripRunnerWarnings checks prefix/redaction', async () => {
    const ac = new AbortController();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    controller.enqueue(new TextEncoder().encode('partial-line'));
    const p = readTail(stream, 64_000, ac.signal);
    await Bun.sleep(10);
    ac.abort();
    expect(await p).toEqual({ text: 'partial-line', dropped: 0 });
    expect(jobLimitMs(Number.NaN, Number.NaN)).toBe(1_000);
    const logs: string[] = [];
    const s = '[job-runner] warning: cannot enter job cgroup /cg/jobs/cgroup.procs secret123\nuser output\n[job-runner] warning: cannot enter job cgroup spoof';
    const out = stripRunnerWarnings(s, l => logs.push(l), { cgroupPath: '/cg/jobs/cgroup.procs', secrets: ['secret123'] });
    expect(logs).toEqual(['[job-runner] warning: cannot enter job cgroup /cg/jobs/cgroup.procs <secret>']);
    expect(out).toBe('user output\n[job-runner] warning: cannot enter job cgroup spoof');
  });

  test('readTail preserves well-formed UTF-16 across surrogate boundaries', async () => {
    const chunk = `${'a'.repeat(59)}😀`;
    const r = await readTail(streamOf([chunk]), 20);
    expect(r.text.isWellFormed()).toBe(true);
  });
});

describe('job runner hardening (C6, C12, E2)', () => {
  function fakeRootWithHelpers(): string {
    const root = mkdtempSync(join(tmpdir(), 'jobhard-'));
    mkdirSync(join(root, 'vendor', 'rs-sdk', 'sdk'), { recursive: true });
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'),
      'export async function runScript(fn: any) { console.log("pw=" + process.env.PASSWORD + " tmp=" + (process.env.TMPDIR ?? "")); const r = await fn({ bot: {}, sdk: {} }); console.log("result=" + r); }\n');
    mkdirSync(join(root, 'src', 'box'), { recursive: true });
    mkdirSync(join(root, 'src', 'shared'), { recursive: true });
    copyFileSync(join(import.meta.dir, 'protections.ts'), join(root, 'src', 'box', 'protections.ts'));
    copyFileSync(join(import.meta.dir, 'helpers.ts'), join(root, 'src', 'box', 'helpers.ts'));
    copyFileSync(join(import.meta.dir, 'route.ts'), join(root, 'src', 'box', 'route.ts'));
    copyFileSync(join(import.meta.dir, '..', 'shared', 'regions.ts'), join(root, 'src', 'shared', 'regions.ts'));
    copyFileSync(join(import.meta.dir, '..', 'shared', 'world-knowledge.ts'), join(root, 'src', 'shared', 'world-knowledge.ts'));
    mkdirSync(join(root, 'knowledge', 'world'), { recursive: true });
    copyFileSync(join(import.meta.dir, '../../knowledge/world/banks.json'), join(root, 'knowledge/world/banks.json'));
    return root;
  }

  test('jobs reject wrong NPC options and unreachable targets before chasing them, and stop ignored failures', async () => {
    const root = fakeRootWithHelpers();
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'), `
      export async function runScript(fn) {
        const npc = { index: 6061, id: 181, x: 2563, z: 3358, reachable: false,
          optionsWithIndex: [{ text: 'Attack', opIndex: 2 }] };
        const sdk = {
          getState: () => ({ player: { worldX: 2559, worldZ: 3356 }, nearbyNpcs: [npc] }),
          async sendInteractNpc(i, option) {
            if (this !== sdk || !npc.reachable || option !== 2) throw Error('invalid dispatch');
            console.log('valid dispatch');
            return { success: true };
          },
        };
        await fn({sdk, bot: { click: op => sdk.sendInteractNpc(6061, op) }});
      }
    `);
    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch'), account: 'prooflocal', bootToken: 'x',
      secrets: [], proxy: { port: 1, setJobActive: () => {} },
    });
    const result = await runner.run(`
      console.log((await bot.click(2)).reason);
      sdk.getState().nearbyNpcs[0].reachable = true;
      await bot.click(2);
      for (let i = 0; i < 5; i++) await sdk.sendInteractNpc(6061, 1);
    `, 10_000);
    expect(result.output).toContain('cant_reach');
    expect(result.output).toContain('valid dispatch');
    expect(result.output).toContain('Attack=2');
    expect(result.output).toContain('2559,3356');
    expect(result.exitCode).not.toBe(0);
  });

  test('jobs validate location arguments and resolve only exact live options before dispatch', async () => {
    const root = fakeRootWithHelpers();
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'runner.ts'), `
      export async function runScript(fn) {
        const sent = [];
        const sdk = {
          getState: () => ({ player: { level: 1 }, nearbyLocs: [
            { x: 3200, z: 3201, id: 123, level: 0, optionsWithIndex: [{ text: 'Search', opIndex: 5 }] },
            { x: 3200, z: 3201, id: 123, level: 1, optionsWithIndex: [{ text: 'Search', opIndex: 3 }] },
            { x: 3200, z: 3201, id: 124, level: 1, optionsWithIndex: [{ text: 'Open', opIndex: 1 }, { text: 'Open', opIndex: 2 }] },
          ] }),
          async sendInteractLoc(x, z, id, op = 1) {
            if (this !== sdk) throw Error('lost SDK receiver');
            sent.push([x, z, id, op]);
            return { success: true, message: 'ok' };
          },
        };
        await fn({ sdk, bot: { click: (...args) => sdk.sendInteractLoc(...args) } });
        console.log('sent=' + JSON.stringify(sent));
      }
    `);
    const runner = createJobRunner({
      rootDir: root, scratchDir: join(root, 'scratch'), account: 'prooflocal', bootToken: 'x',
      secrets: [], proxy: { port: 1, setJobActive: () => {} },
    });
    const result = await runner.run(`
      for (const args of [[-1,3201,123],[3200,0.5,123],[3200,3201,undefined],[3200,3201,65536],
        [3200,3201,123,0],[3200,3201,123,6],[3200,3201,123,'Sea'],[3200,3201,999,'Search'],[3200,3201,124,'Open']]) {
        const r = await sdk.sendInteractLoc(...args);
        if (r.success || r.phase !== 'validation') throw Error('bad action sent');
        console.log(r.message);
      }
      await bot.click(3200,3201,123,'Search');
      await sdk.sendInteractLoc(3200,3201,123);
      await sdk.sendInteractLoc(3200,3201,123,5);
    `, 10_000);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('sent=[[3200,3201,123,3],[3200,3201,123,1],[3200,3201,123,5]]');
    for (const field of ['x', 'z', 'locId', 'optionIndex']) expect(result.output).toContain(`interactLoc: invalid ${field}`);
  });

  test('uses refreshed bootToken returned by setJobActive(true), injects args/helpers, and isolates TMPDIR', async () => {
    const root = fakeRootWithHelpers();
    const scratch = join(root, 'scratch');
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: scratch,
      account: 'abc',
      bootToken: 'old-boot-token',
      secrets: [],
      proxy: {
        port: 1,
        setJobActive: async active => (active ? { bootToken: 'fresh-rotated-token' } : undefined),
      },
    });
    const r = await runner.run('return `${args.place}:${typeof helpers.walkRoute}`;', 10_000, undefined, { args: { place: 'varrock' } });
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('result=varrock:function');
    expect(r.output).toContain('pw=<secret>');
    expect(r.output).not.toContain('fresh-rotated-token');
    expect(r.output).not.toContain('old-boot-token');
    expect(r.output).toContain('tmp=');
    // Job TMPDIR was cleaned up after exit.
    expect(existsSync(join(scratch, 'tmp-1'))).toBe(false);
  });

  test('logs critical failure, triggers cgroup kill fallback, and locks fail-closed when sudo pkill exits 1 with stderr', async () => {
    const root = fakeRootWithHelpers();
    const logs: string[] = [];
    let cgroupKills = 0;
    const subCg = {
      path: join(root, 'cg', 'job-1'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => { cgroupKills++; return { ok: true as const }; },
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => ({ ok: true as const }),
    };
    const parentCg = {
      path: join(root, 'cg'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => { cgroupKills++; return { ok: true as const }; },
      createJobCgroup: () => { mkdirSync(subCg.path, { recursive: true }); return { ok: true as const, value: subCg }; },
      remove: () => ({ ok: true as const }),
    };
    const encoder = new TextEncoder();
    const spawn: typeof Bun.spawn = ((cmd: string[], spawnOpts: any) => {
      if (cmd.includes('/usr/bin/pkill')) {
        const stderr = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(encoder.encode('sudo: a password is required\n')); c.close(); },
        });
        return { pid: 99991, exited: Promise.resolve(1), exitCode: 1, stderr, kill: () => {} } as unknown as ReturnType<typeof Bun.spawn>;
      }
      const file = cmd.at(-1)!;
      return Bun.spawn([process.execPath, '--smol', '--no-env-file', file], spawnOpts);
    }) as typeof Bun.spawn;

    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: () => {} },
      boxUser: 'rsbox',
      cgroup: parentCg,
      log: line => logs.push(line),
      spawn,
    });
    await runner.run('return 1;', 10_000);
    expect(logs.some(l => l.includes('critical: box pkill -KILL failed (exit 1): sudo: a password is required'))).toBe(true);
    expect(cgroupKills).toBeGreaterThanOrEqual(2);
    expect(runner.isLockedOut()).toBe(true);
    await expect(runner.run('return 2;', 10_000)).rejects.toThrow(/fail-closed/i);
  });

  test('locks runner fail-closed when job ends stuck with processes still alive', async () => {
    const root = fakeRootWithHelpers();
    const logs: string[] = [];
    let alive = true;
    const subCg = {
      path: join(root, 'cg', 'job-1'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => (alive ? [55555] : []),
      killAll: () => (alive ? { ok: false as const, reason: 'still alive' } : { ok: true as const }),
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => ({ ok: true as const }),
    };
    const parentCg = {
      path: join(root, 'cg'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => { mkdirSync(subCg.path, { recursive: true }); return { ok: true as const, value: subCg }; },
      remove: () => ({ ok: true as const }),
    };
    let stuckTrigger!: () => void;
    // Simulate a job that refuses to exit during abort + kill sweeps:
    // Use real short timeouts by stubbing setTimeout? No, run with a child whose exited never resolves and kill sweeps take ~5s?
    // Wait: keep test fast by hooking global setTimeout? Even simpler: let's keep standard spawn where exited resolves slowly only after we want,
    // wait - runKillSweeps uses 5 x 1000ms sleeps (~5s), or we can verify with a 5.5s test!
    // Wait: let's check if 5.5s is fine — yes, test timeout is default 5000ms in bun test unless specified! Pass { timeout: 15_000 }?
    // Actually we can skip long 5s wait if we only run once, OR pass 15_000 timeout to test().
    const spawn: typeof Bun.spawn = ((_cmd: string[]) => {
      const stdout = new ReadableStream<Uint8Array>({ start() {} });
      const stderr = new ReadableStream<Uint8Array>({ start() {} });
      return {
        pid: 55555,
        stdout,
        stderr,
        exitCode: null,
        exited: new Promise<number>(r => { stuckTrigger = () => r(137); }),
        kill: () => {},
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: () => {} },
      cgroup: parentCg,
      log: line => logs.push(line),
      spawn,
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort('shutdown'), 20);
    const res = await runner.run('return 1;', 10_000, ac.signal);
    expect(res.aborted).toBe(true);
    expect(runner.isLockedOut()).toBe(true);
    await expect(runner.run('return 2;', 10_000)).rejects.toThrow(/fail-closed/i);

    // Once stuck processes finally die, the lockout clears on the next run.
    alive = false;
    stuckTrigger?.();
    const spawn2 = ((cmd: string[], spawnOpts: any) => Bun.spawn(cmd, spawnOpts)) as typeof Bun.spawn;
    expect(runner.isLockedOut()).toBe(true);
    // Re-running with still-mocked spawn would use old spawn, so verify lockout checks stuckCgroup and clears!
    // Calling run() clears lockout then fails only if spawn hangs, so test with alive=false and let's just observe it tries to run (no lockout error):
    void spawn2;
    const ac2 = new AbortController();
    ac2.abort();
    const next = await runner.run('return 3;', 10_000, ac2.signal);
    expect(next.aborted).toBe(true);
    expect(runner.isLockedOut()).toBe(false);
  }, 15_000);

  test('O8: prewarm() populates transpilerCacheDir cleanly and fails safe when runner or dir is missing', async () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'jobroot-empty-'));
    const noRunner = createJobRunner({
      rootDir: emptyRoot,
      scratchDir: join(emptyRoot, 'jobs'),
      transpilerCacheDir: join(emptyRoot, 'jobs', '.bun-cache'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: () => {} },
    });
    expect(await noRunner.prewarm()).toBe(false);

    const root = fakeRootWithHelpers();
    const cacheDir = join(root, 'jobs', '.bun-cache');
    let seenCacheEnv: string | undefined;
    const seenJobEnvs: (string | undefined)[] = [];
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'jobs'),
      transpilerCacheDir: cacheDir,
      boxUser: 'rsbox',
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: () => {} },
      spawn: ((cmd: string[], spawnOpts: { env?: Record<string, string> }) => {
        if (cmd.includes('-e')) {
          seenCacheEnv = spawnOpts?.env?.BUN_RUNTIME_TRANSPILER_CACHE_PATH;
          writeFileSync(join(cacheDir, 'entry.bin'), 'warmed');
          return { exited: Promise.resolve(0) } as never;
        }
        if (cmd.includes('/usr/bin/pkill')) {
          return {
            pid: 2,
            exitCode: 1,
            exited: Promise.resolve(1),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          } as never;
        }
        seenJobEnvs.push(spawnOpts?.env?.BUN_RUNTIME_TRANSPILER_CACHE_PATH);
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });

    expect(await runner.prewarm()).toBe(true);
    expect(seenCacheEnv).toBe(cacheDir);
    expect(existsSync(join(cacheDir, 'entry.bin'))).toBe(true);

    // Subsequent boxUser job receives warmed cache path while it exists.
    await runner.run('return 1;', 5_000);
    expect(seenJobEnvs[0]).toBe(cacheDir);

    // If cacheDir disappears, job runner safely falls back to '0' instead of passing a missing dir.
    const { rmSync } = await import('node:fs');
    rmSync(cacheDir, { recursive: true, force: true });
    await runner.run('return 2;', 5_000);
    expect(seenJobEnvs[1]).toBe('0');

    // If prewarm spawn fails, prewarm returns false without throwing.
    const failingRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'jobs2'),
      transpilerCacheDir: join(root, 'jobs2', '.bun-cache'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: () => {} },
      spawn: (() => ({ exited: Promise.resolve(1) })) as unknown as typeof Bun.spawn,
    });
    expect(await failingRunner.prewarm()).toBe(false);
  });

  test('B-02: fails closed when createJobCgroup fails, checks orphan PIDs unconditionally, marks pkill failures critical, and orders setJobActive(false) -> kill -> waitIdle', async () => {
    const root = fakeRootWithHelpers();
    // 1. Fail-closed when createJobCgroup fails.
    const failingCg = {
      path: join(root, 'cg'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => ({ ok: false as const, reason: 'delegate unavailable' }),
      remove: () => ({ ok: true as const }),
    };
    let activeCount = 0;
    const cgFailRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-cgfail'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: a => { if (a) activeCount++; } },
      cgroup: failingCg,
    });
    await expect(cgFailRunner.run('return 1;', 5_000)).rejects.toThrow(/Cannot create per-job cgroup \(fail-closed\)/);
    expect(activeCount).toBe(0);

    // 2. Unconditional orphan PID check on normal exit + event ordering: setJobActive(false) -> killAll/pkill -> waitIdle.
    const order: string[] = [];
    let orphanPids = [4242];
    const subCg = {
      path: join(root, 'cg-order', 'job-1'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => orphanPids,
      killAll: () => { order.push('cgroupKill'); return { ok: true as const }; },
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => ({ ok: true as const }),
    };
    const parentCg = {
      path: join(root, 'cg-order'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => { mkdirSync(subCg.path, { recursive: true }); return { ok: true as const, value: subCg }; },
      remove: () => ({ ok: true as const }),
    };
    const orderRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-order'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      cgroup: parentCg,
      proxy: {
        port: 1,
        setJobActive: a => { order.push(`setJobActive:${a}`); },
        waitIdle: () => { order.push('waitIdle'); },
      },
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/usr/bin/pkill')) {
          order.push('pkill');
          return {
            pid: 2,
            exitCode: 1,
            exited: Promise.resolve(1),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          } as never;
        }
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });
    await orderRunner.run('return 1;', 5_000);
    expect(order).toEqual(['setJobActive:true', 'setJobActive:false', 'cgroupKill', 'pkill', 'waitIdle']);
    // Even though child exited 0 (not stuck), orphanPids=[4242] triggered lockout.
    expect(orderRunner.isLockedOut()).toBe(true);
    orphanPids = [];

    // 3. Exhausted pkill sweeps (lastBoxKillCode === 0 across all 5 sweeps) locks out even without stuck exit.
    const exhaustedRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-exhaust'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      proxy: { port: 1, setJobActive: () => {} },
      spawn: ((cmd: string[]) => ({
        pid: cmd.includes('/usr/bin/pkill') ? 2 : 1,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    await exhaustedRunner.run('return 1;', 5_000);
    expect(exhaustedRunner.isLockedOut()).toBe(true);

    // 4. Non-clean exit code (e.g. exit 2) or pkill spawn rejection marks critical and locks fail-closed.
    const logs: string[] = [];
    const spawnFailRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-pkill-throw'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      proxy: { port: 1, setJobActive: () => {} },
      log: l => logs.push(l),
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/usr/bin/pkill')) throw new Error('ENOENT sudo');
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });
    await spawnFailRunner.run('return 1;', 5_000);
    expect(spawnFailRunner.isLockedOut()).toBe(true);
    expect(logs.some(l => l.includes('critical: box pkill -KILL spawn failed'))).toBe(true);
  });

  test('B-03: jobTmpDir cleanup failure invokes rsbox cleanup/quarantine and never skips subCgroup.remove()', async () => {
    const root = fakeRootWithHelpers();
    const logs: string[] = [];
    let subRemoved = false;
    const cleanupCmds: string[][] = [];
    const subPath = join(root, 'cg-tmp', 'job-1');
    const subCg = {
      path: subPath,
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => { subRemoved = true; return { ok: true as const }; },
    };
    const parentCg = {
      path: join(root, 'cg-tmp'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => { mkdirSync(subPath, { recursive: true }); return { ok: true as const, value: subCg }; },
      remove: () => ({ ok: true as const }),
    };
    const scratch = join(root, 'scratch-eacces');
    const tmpDir = join(scratch, 'tmp-1');
    const { readdirSync, rmSync: realRm } = await import('node:fs');
    // Both removals of tmp-1 fail (before and after the rsbox cleanup), as for an entry rsbot cannot unlink.
    const rmUnremovable = ((path: string, rmOpts?: Parameters<typeof realRm>[1]) => {
      if (path === tmpDir) throw Object.assign(new Error(`EACCES: permission denied, rm '${path}'`), { code: 'EACCES' });
      realRm(path, rmOpts);
    }) as typeof realRm;
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: scratch,
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      cgroup: parentCg,
      proxy: { port: 1, setJobActive: () => {} },
      log: l => logs.push(l),
      fs: { rmSync: rmUnremovable },
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/usr/bin/pkill')) {
          return {
            pid: 2,
            exitCode: 1,
            exited: Promise.resolve(1),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          } as never;
        }
        if (cmd.includes('/bin/sh') && !cmd.at(-1)?.endsWith('.ts')) {
          cleanupCmds.push(cmd);
          return { pid: 3, exitCode: 0, exited: Promise.resolve(0), kill: () => {} } as never;
        }
        mkdirSync(join(tmpDir, 'sub'), { recursive: true });
        writeFileSync(join(tmpDir, 'sub', 'f'), 'x');
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });
    await runner.run('return 1;', 5_000);
    expect(subRemoved).toBe(true);
    expect(cleanupCmds).toEqual([boxCleanupCommand({ boxUser: 'rsbox' }, tmpDir)!]);
    // The quarantine stays inside scratchDir, where the next start-up cleanup retries it.
    expect(existsSync(tmpDir)).toBe(false);
    const quarantined = readdirSync(scratch).filter(n => n.startsWith('.quarantine-tmp-1-'));
    expect(quarantined).toHaveLength(1);
    expect(existsSync(join(scratch, quarantined[0]!, 'sub', 'f'))).toBe(true);
    expect(logs.some(l => l.startsWith(`[job-runner] error: quarantined unremovable jobTmpDir to ${join(scratch, quarantined[0]!)}`) && l.includes('EACCES'))).toBe(true);
  });

  test('prepareJobTmpDir chowns to boxUser GID with 0770 and falls back once to 01777 on EPERM', async () => {
    const { prepareJobTmpDir } = await import('./job-runner');
    const root = mkdtempSync(join(tmpdir(), 'tmp-prep-'));
    const passwd = join(root, 'passwd');
    writeFileSync(passwd, 'rsbot:x:1001:1001::/home/rsbot:/bin/bash\nrsbox:x:1002:1002::/nonexistent:/usr/sbin/nologin\n');

    const chowned: Array<[number, number]> = [];
    const chmodded: number[] = [];
    const warns: string[] = [];
    const d1 = join(root, 'job-ok');
    prepareJobTmpDir(d1, 'rsbox', l => warns.push(l), {
      platform: 'linux',
      passwdPath: passwd,
      chown: (_p, uid, gid) => { chowned.push([uid, gid]); },
      chmod: (_p, mode) => { chmodded.push(mode); },
      warnState: { warned: false },
    });
    expect(chowned).toEqual([[-1, 1002]]);
    expect(chmodded).toEqual([0o770]);
    expect(warns).toEqual([]);

    const chmodFallback: number[] = [];
    const warnState = { warned: false };
    prepareJobTmpDir(join(root, 'job-eperm-1'), 'rsbox', l => warns.push(l), {
      platform: 'linux',
      passwdPath: passwd,
      chown: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      chmod: (_p, mode) => { chmodFallback.push(mode); },
      warnState,
    });
    prepareJobTmpDir(join(root, 'job-eperm-2'), 'rsbox', l => warns.push(l), {
      platform: 'linux',
      passwdPath: passwd,
      chown: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      chmod: (_p, mode) => { chmodFallback.push(mode); },
      warnState,
    });
    expect(chmodFallback).toEqual([0o1777, 0o1777]);
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('01777 fallback');

    const missingWarns: string[] = [];
    const missingChmod: number[] = [];
    prepareJobTmpDir(join(root, 'job-missing-user'), 'nonexistent-box', l => missingWarns.push(l), {
      platform: 'linux',
      passwdPath: passwd,
      chmod: (_p, mode) => { missingChmod.push(mode); },
      warnState: { warned: false },
    });
    expect(missingChmod).toEqual([0o1777]);
    expect(missingWarns).toEqual([]);
  });

  test('the world-writable job TMPDIR fallback names the missing box-user group membership and its fix', async () => {
    const { prepareJobTmpDir } = await import('./job-runner');
    const root = mkdtempSync(join(tmpdir(), 'tmp-prep-hint-'));
    const passwd = join(root, 'passwd');
    writeFileSync(passwd, 'rsbox:x:1002:1002::/nonexistent:/usr/sbin/nologin\n');
    const warns: string[] = [];
    prepareJobTmpDir(join(root, 'job-eperm'), 'rsbox', l => warns.push(l), {
      platform: 'linux',
      passwdPath: passwd,
      chown: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); },
      chmod: () => {},
      warnState: { warned: false },
    });
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('01777 fallback');
    expect(warns[0]).toContain('EPERM');
    expect(warns[0]).toContain('usermod -aG rsbox');
    expect(warns[0]).toMatch(/restart the bot/i);
  });

  test('the world-writable job TMPDIR fallback is a security degradation, so it is logged at error level once per runner', async () => {
    const { prepareJobTmpDir } = await import('./job-runner');
    const root = mkdtempSync(join(tmpdir(), 'tmp-prep-level-'));
    const passwd = join(root, 'passwd');
    writeFileSync(passwd, 'rsbox:x:1002:1002::/nonexistent:/usr/sbin/nologin\n');
    const lines: string[] = [];
    const warnState = { warned: false };
    for (const name of ['job-a', 'job-b']) {
      prepareJobTmpDir(join(root, name), 'rsbox', l => lines.push(l), {
        platform: 'linux',
        passwdPath: passwd,
        chown: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); },
        chmod: () => {},
        warnState,
      });
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith('[job-runner] error: ');
    expect(lines[0]).toContain('world-writable');
  });

  test('B-09: job-runner executes via boxdSocket without sudo and propagates lockout', async () => {
    const { createBoxdServer } = await import('./boxd');
    const root = fakeRootWithHelpers();
    const sock = join(root, 'boxd.sock');
    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: join(root, 'boxd-tmp'), allowedRoot: root });
    await srv.start();
    const order: string[] = [];
    try {
      const runner = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-boxd'),
        account: 'abc',
        bootToken: 'boxd-token-1234',
        secrets: ['secret-pw'],
        boxdSocket: sock,
        proxy: {
          port: 1,
          setJobActive: a => { order.push(`active:${a}`); },
          waitIdle: () => { order.push('waitIdle'); },
        },
      });
      const r = await runner.run('return "via-boxd-" + (process.env.TMPDIR ? "tmp" : "notmp");', 10_000);
      expect(r.exitCode).toBe(0);
      expect(r.output).toContain('result=via-boxd-tmp');
      expect(r.output).not.toContain('boxd-token-1234');
      expect(order).toEqual(['active:true', 'active:false', 'waitIdle']);
    } finally {
      await srv.stop();
    }
  });

  test('F-005: boxCleanupCommand targets only child entries (including dotfiles) and decouples chmod from rm', async () => {
    expect(boxCleanupCommand({}, '/tmp/job-1')).toBeNull();
    const cmd = boxCleanupCommand({ boxUser: 'rsbox' }, '/tmp/job-1')!;
    expect(cmd.slice(0, 6)).toEqual(['/usr/bin/sudo', '-n', '-u', 'rsbox', '--', '/bin/sh']);
    expect(cmd[6]).toBe('-c');
    expect(cmd[8]).toBe('_');
    expect(cmd[9]).toBe('/tmp/job-1');
    const script = cmd[7]!;
    expect(script).toContain('-mindepth 1 -maxdepth 1');
    expect(script).toContain('chmod -R u+rwX -- {} +');
    expect(script).toContain('rm -rf -- {} +');
    expect(script).not.toContain('chmod -R u+rwX -- "$1"');
    expect(script).not.toContain('&&');

    const { rmSync } = await import('node:fs');
    if (existsSync('/bin/sh')) {
      const parent = mkdtempSync(join(tmpdir(), 'cleanup-sh-'));
      try {
        mkdirSync(join(parent, 'sub', 'nested'), { recursive: true });
        writeFileSync(join(parent, 'sub', 'nested', 'f.txt'), 'x');
        mkdirSync(join(parent, '.dotdir', 'deep'), { recursive: true });
        writeFileSync(join(parent, '.dotdir', 'deep', '.hidden'), 'y');
        writeFileSync(join(parent, '.dotfile'), 'z');
        chmodSync(join(parent, 'sub', 'nested'), 0o555);
        chmodSync(join(parent, 'sub'), 0o555);
        chmodSync(join(parent, '.dotdir', 'deep'), 0o555);
        chmodSync(join(parent, '.dotdir'), 0o555);

        const res = Bun.spawnSync(['/bin/sh', '-c', script, '_', parent], {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        expect(res.exitCode).toBe(0);
        expect(existsSync(parent)).toBe(true);
        expect(existsSync(join(parent, 'sub'))).toBe(false);
        expect(existsSync(join(parent, '.dotdir'))).toBe(false);
        expect(existsSync(join(parent, '.dotfile'))).toBe(false);
        rmSync(parent, { recursive: true, force: true });
        expect(existsSync(parent)).toBe(false);
      } finally {
        try { chmodSync(join(parent, 'sub'), 0o755); } catch { /* ignore */ }
        try { chmodSync(join(parent, '.dotdir'), 0o755); } catch { /* ignore */ }
        rmSync(parent, { recursive: true, force: true });
      }
    }

    // Verify cleanupJobTmpDir invokes child-scoped cleanup and rmSync removes tmp-1 without quarantining.
    const root = fakeRootWithHelpers();
    const scratch = join(root, 'scratch-f005');
    const tmpDir = join(scratch, 'tmp-1');
    const logs: string[] = [];
    const cleanupCmds: string[][] = [];
    let tmpRmCalls = 0;
    // The first removal of tmp-1 fails, as for rsbox-owned entries rsbot cannot unlink; the rsbox cleanup then empties it.
    const rmOnceDenied = ((path: string, rmOpts?: Parameters<typeof rmSync>[1]) => {
      if (path === tmpDir && ++tmpRmCalls === 1) {
        throw Object.assign(new Error(`EACCES: permission denied, rm '${path}'`), { code: 'EACCES' });
      }
      rmSync(path, rmOpts);
    }) as typeof rmSync;
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: scratch,
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      proxy: { port: 1, setJobActive: () => {} },
      log: l => logs.push(l),
      fs: { rmSync: rmOnceDenied },
      spawn: ((spawnCmd: string[]) => {
        if (spawnCmd.includes('/usr/bin/pkill')) {
          return {
            pid: 2,
            exitCode: 1,
            exited: Promise.resolve(1),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          } as never;
        }
        if (spawnCmd.includes('/bin/sh') && !spawnCmd.at(-1)?.endsWith('.ts')) {
          cleanupCmds.push(spawnCmd);
          const targetDir = spawnCmd.at(-1)!;
          rmSync(join(targetDir, 'sub'), { recursive: true, force: true });
          rmSync(join(targetDir, '.dotdir'), { recursive: true, force: true });
          return { pid: 3, exitCode: 0, exited: Promise.resolve(0), kill: () => {} } as never;
        }
        mkdirSync(join(tmpDir, 'sub'), { recursive: true });
        writeFileSync(join(tmpDir, 'sub', 'f'), 'x');
        mkdirSync(join(tmpDir, '.dotdir'), { recursive: true });
        writeFileSync(join(tmpDir, '.dotdir', '.env'), 'y');
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });
    await runner.run('return 1;', 5_000);
    expect(tmpRmCalls).toBe(2);
    expect(cleanupCmds.length).toBe(1);
    expect(cleanupCmds[0]!.at(-1)).toBe(tmpDir);
    expect(existsSync(tmpDir)).toBe(false);
    expect(logs.some(l => l.includes('quarantined'))).toBe(false);
  });

  test('an unremovable scratchDir at start-up is handed to the box-user cleanup command and then removed', async () => {
    const root = fakeRootWithHelpers();
    const scratch = join(root, 'scratch-startup');
    mkdirSync(join(scratch, 'tmp-9', 'deep'), { recursive: true });
    writeFileSync(join(scratch, 'tmp-9', 'deep', 'left-by-box'), 'x');
    const { rmSync: realRm } = await import('node:fs');
    const rmCalls: string[] = [];
    const syncCmds: string[][] = [];
    const logs: string[] = [];
    createJobRunner({
      rootDir: root,
      scratchDir: scratch,
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      proxy: { port: 1, setJobActive: () => {} },
      log: l => logs.push(l),
      fs: {
        rmSync: ((path: string, rmOpts?: Parameters<typeof realRm>[1]) => {
          rmCalls.push(path);
          if (path === scratch && rmCalls.filter(p => p === scratch).length === 1) {
            throw Object.assign(new Error(`EACCES: permission denied, rm '${path}'`), { code: 'EACCES' });
          }
          realRm(path, rmOpts);
        }) as typeof realRm,
      },
      spawnSync: ((cmd: string[]) => {
        syncCmds.push(cmd);
        return { exitCode: 0, success: true } as unknown as ReturnType<typeof Bun.spawnSync>;
      }) as unknown as typeof Bun.spawnSync,
    });
    expect(syncCmds).toEqual([boxCleanupCommand({ boxUser: 'rsbox' }, scratch)!]);
    expect(rmCalls.filter(p => p === scratch)).toHaveLength(2);
    expect(existsSync(join(scratch, 'tmp-9'))).toBe(false);
    expect(existsSync(scratch)).toBe(true);
    expect(logs.some(l => l.includes('quarantined'))).toBe(false);
  });

  test('a scratchDir that stays unremovable is quarantined inside scratchDir, never beside it, and logged as an error', async () => {
    const root = fakeRootWithHelpers();
    const scratch = join(root, 'jobs');
    mkdirSync(join(scratch, 'tmp-4'), { recursive: true });
    writeFileSync(join(scratch, 'tmp-4', 'left-by-box'), 'x');
    const { readdirSync, rmSync: realRm } = await import('node:fs');
    const syncCmds: string[][] = [];
    const logs: string[] = [];
    createJobRunner({
      rootDir: root,
      scratchDir: scratch,
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      proxy: { port: 1, setJobActive: () => {} },
      log: l => logs.push(l),
      fs: {
        rmSync: ((path: string, rmOpts?: Parameters<typeof realRm>[1]) => {
          if (path === scratch) throw Object.assign(new Error(`EBUSY: resource busy, rm '${path}'`), { code: 'EBUSY' });
          realRm(path, rmOpts);
        }) as typeof realRm,
      },
      spawnSync: ((cmd: string[]) => {
        syncCmds.push(cmd);
        return { exitCode: 1, success: false } as unknown as ReturnType<typeof Bun.spawnSync>;
      }) as unknown as typeof Bun.spawnSync,
    });
    expect(syncCmds).toHaveLength(1);
    // Nothing beside scratchDir: the backup drops only a directory named jobs, and no later cleanup looks there.
    expect(readdirSync(root).filter(n => n.startsWith('jobs'))).toEqual(['jobs']);
    const quarantined = readdirSync(scratch).filter(n => n.startsWith('.quarantine-'));
    expect(quarantined).toHaveLength(1);
    expect(existsSync(join(scratch, quarantined[0]!, 'tmp-4', 'left-by-box'))).toBe(true);
    expect(existsSync(join(scratch, 'tmp-4'))).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toStartWith(`[job-runner] error: quarantined unremovable scratchDir to ${join(scratch, quarantined[0]!)}`);
    expect(logs[0]).toContain('EBUSY');
  });

  test('F-008: post-exit pkill -KILL loop waits pkillSleepMs between code=0 sweeps before locking out', async () => {
    const root = fakeRootWithHelpers();

    // 1. Delayed reap across sweeps (0, 0, 1) sleeps between code=0 sweeps and succeeds without lockout.
    const delayedTimes: number[] = [];
    let delayedCalls = 0;
    const delayedRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f008-ok'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      pkillSleepMs: 20,
      proxy: { port: 1, setJobActive: () => {} },
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/usr/bin/pkill')) {
          delayedCalls++;
          delayedTimes.push(Date.now());
          const code = delayedCalls < 3 ? 0 : 1;
          return {
            pid: 2,
            exitCode: code,
            exited: Promise.resolve(code),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          } as never;
        }
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });

    const okRes = await delayedRunner.run('return 1;', 5_000);
    expect(okRes.exitCode).toBe(0);
    expect(delayedCalls).toBe(3);
    expect(delayedTimes[2]! - delayedTimes[0]!).toBeGreaterThanOrEqual(25);
    expect(delayedRunner.isLockedOut()).toBe(false);

    // Subsequent run is still allowed after delayed reap succeeds.
    const nextRes = await delayedRunner.run('return 2;', 5_000);
    expect(nextRes.exitCode).toBe(0);

    // 2. Five consecutive code=0 sweeps still lock out fail-closed.
    const exhaustedTimes: number[] = [];
    let exhaustedCalls = 0;
    const exhaustedRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f008-fail'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      pkillSleepMs: 15,
      proxy: { port: 1, setJobActive: () => {} },
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/usr/bin/pkill')) {
          exhaustedCalls++;
          exhaustedTimes.push(Date.now());
          return {
            pid: 2,
            exitCode: 0,
            exited: Promise.resolve(0),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          } as never;
        }
        return {
          pid: 1,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });

    await exhaustedRunner.run('return 1;', 5_000);
    expect(exhaustedCalls).toBe(5);
    expect(exhaustedTimes[4]! - exhaustedTimes[0]!).toBeGreaterThanOrEqual(40);
    expect(exhaustedRunner.isLockedOut()).toBe(true);
    await expect(exhaustedRunner.run('return 2;', 5_000)).rejects.toThrow(/fail-closed/i);
  });

  test('F-006: runners sharing createLockoutCoordinator() share permanent and recoverable lockout state', async () => {
    const root = fakeRootWithHelpers();

    // 1. Permanent lockout propagates from runnerA to runnerB without spawning on runnerB.
    const sharedPerm = createLockoutCoordinator();
    let runnerBSpawns = 0;
    const runnerA = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f006-a'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      boxUser: 'rsbox',
      lockout: sharedPerm,
      proxy: { port: 1, setJobActive: () => {} },
      log: () => {},
      spawn: ((cmd: string[]) => ({
        pid: cmd.includes('/usr/bin/pkill') ? 2 : 1,
        exitCode: cmd.includes('/usr/bin/pkill') ? 2 : 0,
        exited: Promise.resolve(cmd.includes('/usr/bin/pkill') ? 2 : 0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    const runnerB = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f006-b'),
      account: 'def',
      bootToken: 'boot-5678',
      secrets: [],
      boxUser: 'rsbox',
      lockout: sharedPerm,
      proxy: { port: 2, setJobActive: () => {} },
      log: () => {},
      spawn: (() => {
        runnerBSpawns++;
        return {
          pid: 3,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
    });

    await runnerA.run('return 1;', 5_000);
    expect(runnerA.isLockedOut()).toBe(true);
    expect(runnerB.isLockedOut()).toBe(true);
    expect(runnerB.lockoutReason()).toBe(runnerA.lockoutReason());
    await expect(runnerB.run('return 2;', 5_000)).rejects.toThrow(/locked out.*fail-closed/i);
    expect(runnerBSpawns).toBe(0);

    // 2. Non-permanent stuckCgroup lockout clears across both runners once reaped clean.
    const sharedRec = createLockoutCoordinator();
    let stuckAlive = true;
    let stuckRemoved = false;
    const subCg = {
      path: join(root, 'cg-f006', 'job-1'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => (stuckAlive ? [88888] : []),
      killAll: () => (stuckAlive ? { ok: false as const, reason: 'still alive' } : { ok: true as const }),
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => { stuckRemoved = true; return { ok: true as const }; },
    };
    const parentCg = {
      path: join(root, 'cg-f006'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => { mkdirSync(subCg.path, { recursive: true }); return { ok: true as const, value: subCg }; },
      remove: () => ({ ok: true as const }),
    };
    const recA = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f006-reca'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      cgroup: parentCg,
      lockout: sharedRec,
      proxy: { port: 1, setJobActive: () => {} },
      log: () => {},
      spawn: (() => ({
        pid: 88888,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    const recB = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f006-recb'),
      account: 'def',
      bootToken: 'boot-5678',
      secrets: [],
      lockout: sharedRec,
      proxy: { port: 2, setJobActive: () => {} },
      log: () => {},
      spawn: (() => ({
        pid: 9,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });

    await recA.run('return 1;', 5_000);
    expect(recA.isLockedOut()).toBe(true);
    expect(recB.isLockedOut()).toBe(true);
    await expect(recB.run('return 2;', 5_000)).rejects.toThrow(/locked out.*fail-closed/i);

    stuckAlive = false;
    const okRes = await recB.run('return 3;', 5_000);
    expect(okRes.exitCode).toBe(0);
    expect(stuckRemoved).toBe(true);
    expect(recA.isLockedOut()).toBe(false);
    expect(recB.isLockedOut()).toBe(false);

    // 3. Shared coordinator also propagates boxdSocket lockout errors across runners.
    const { createBoxdServer } = await import('./boxd');
    const sockShared = join(root, 'boxd-f006.sock');
    const srvShared = createBoxdServer({
      socketPath: sockShared,
      tmpBaseDir: join(root, 'boxd-f006-tmp'),
      allowedRoot: root,
      // A box user that is neither root, the test runner nor any plausible account, so a real pkill can never target one.
      boxUid: 2_147_483_000,
      boxGid: 1006,
      chown: () => {},
      pkillSleepMs: 2,
      spawn: (() => ({
        pid: 4444,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
      spawnSync: (() => ({ exitCode: 2, stderr: Buffer.from('') }) as unknown as ReturnType<typeof Bun.spawnSync>) as typeof Bun.spawnSync,
    });
    await srvShared.start();
    try {
      const boxdCoord = createLockoutCoordinator();
      const boxdA = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-f006-boxda'),
        account: 'abc',
        bootToken: 'boot-1234',
        secrets: [],
        boxdSocket: sockShared,
        lockout: boxdCoord,
        proxy: { port: 1, setJobActive: () => {} },
      });
      const boxdB = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-f006-boxdb'),
        account: 'def',
        bootToken: 'boot-5678',
        secrets: [],
        boxdSocket: sockShared,
        lockout: boxdCoord,
        proxy: { port: 2, setJobActive: () => {} },
      });
      await expect(boxdA.run('return 1;', 5_000)).rejects.toThrow(/pkill|lock|reap|exit 2/i);
      expect(boxdA.isLockedOut()).toBe(true);
      expect(boxdB.isLockedOut()).toBe(true);
      await expect(boxdB.run('return 2;', 5_000)).rejects.toThrow(/locked out.*fail-closed/i);
    } finally {
      await srvShared.stop();
    }
  });

  test('F-002: recoverable rs-boxd lockout (permanent: false) recovers on subsequent runner.run() once rs-boxd clears', async () => {
    const root = fakeRootWithHelpers();
    const { createBoxdServer } = await import('./boxd');
    const sockRec = join(root, 'boxd-f002.sock');
    let stuckAlive = true;
    let stuckRemoved = false;
    let subSeq = 0;
    let spawns = 0;
    const makeSub = (id: number) => ({
      path: join(root, 'cg-f002', `sub-${id}`),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => (id === 1 && stuckAlive ? [66666] : []),
      killAll: () => (id === 1 && stuckAlive ? { ok: false as const, reason: 'still alive' } : { ok: true as const }),
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => { if (id === 1) stuckRemoved = true; return { ok: true as const }; },
    });
    const parentCg = {
      path: join(root, 'cg-f002'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => ({ ok: true as const, value: makeSub(++subSeq) }),
      remove: () => ({ ok: true as const }),
    };

    const srv = createBoxdServer({
      socketPath: sockRec,
      tmpBaseDir: join(root, 'boxd-f002-tmp'),
      allowedRoot: root,
      cgroup: parentCg,
      spawn: (() => {
        spawns++;
        return {
          pid: 66666,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdin: { write: () => 3, end: () => 0 },
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
    });
    await srv.start();
    try {
      const coord = createLockoutCoordinator();
      const runnerA = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-f002-a'),
        account: 'abc',
        bootToken: 'boot-1234',
        secrets: [],
        boxdSocket: sockRec,
        lockout: coord,
        proxy: { port: 1, setJobActive: () => {} },
      });
      const runnerB = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-f002-b'),
        account: 'def',
        bootToken: 'boot-5678',
        secrets: [],
        boxdSocket: sockRec,
        lockout: coord,
        proxy: { port: 2, setJobActive: () => {} },
      });

      await expect(runnerA.run('return 1;', 5_000)).rejects.toThrow(/remain|alive|lock/i);
      expect(runnerA.isLockedOut()).toBe(true);
      expect(runnerB.isLockedOut()).toBe(true);
      expect(coord.isPermanent()).toBe(false);
      expect(spawns).toBe(1);

      // While stuck process is still alive on rs-boxd, runnerB stays rejected and locked out.
      await expect(runnerB.run('return 2;', 5_000)).rejects.toThrow(/locked out/i);
      expect(runnerB.isLockedOut()).toBe(true);
      expect(spawns).toBe(1);

      // Once rs-boxd's stuck cgroup clears, the next runner.run() succeeds and clears client lockout.
      stuckAlive = false;
      const res = await runnerB.run('return 3;', 5_000);
      expect(res.exitCode).toBe(0);
      expect(stuckRemoved).toBe(true);
      expect(spawns).toBe(2);
      expect(runnerA.isLockedOut()).toBe(false);
      expect(runnerB.isLockedOut()).toBe(false);
    } finally {
      await srv.stop();
    }
  });

  test('F-003: fails closed on required cgroup setLimits failure without spawning while allowing cpu limit failure', async () => {
    const root = fakeRootWithHelpers();
    let failRequired = true;
    let removedCount = 0;
    let spawns = 0;
    let activeCalls = 0;
    const logs: string[] = [];
    const subCg = {
      path: join(root, 'cg-f003', 'job-1'),
      controllers: ['memory', 'pids'],
      setLimits: (lim: { memoryBytes?: unknown; pids?: unknown; cpu?: unknown }) => {
        if (lim.memoryBytes !== undefined || lim.pids !== undefined) {
          return failRequired ? { ok: false as const, reason: 'pids.max EACCES' } : { ok: true as const };
        }
        if (lim.cpu !== undefined) {
          return { ok: false as const, reason: 'cpu controller unavailable' };
        }
        return { ok: true as const };
      },
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => { removedCount++; return { ok: true as const }; },
    };
    const parentCg = {
      path: join(root, 'cg-f003'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => { mkdirSync(subCg.path, { recursive: true }); return { ok: true as const, value: subCg }; },
      remove: () => ({ ok: true as const }),
    };

    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-f003'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      cgroup: parentCg,
      jobLimits: { memoryBytes: 512 * 1024 * 1024, pids: 64, cpu: { quotaUs: 50_000, periodUs: 100_000 } },
      proxy: { port: 1, setJobActive: active => { if (active) activeCalls++; } },
      log: line => logs.push(line),
      spawn: (() => {
        spawns++;
        return {
          pid: 2222,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
    });

    await expect(runner.run('return 1;', 5_000)).rejects.toThrow(/Cannot set per-job cgroup limits \(fail-closed\): pids\.max EACCES/);
    expect(spawns).toBe(0);
    expect(activeCalls).toBe(0);
    expect(removedCount).toBe(1);

    failRequired = false;
    const res = await runner.run('return 2;', 5_000);
    expect(res.exitCode).toBe(0);
    expect(spawns).toBe(1);
    expect(activeCalls).toBe(1);
    expect(logs.some(l => l.includes('cgroup cpu setLimits failed'))).toBe(true);
  });

  test('a local job child that outlives its limit loses the job flag at the limit, not after the kill backstop', async () => {
    const root = fakeRootWithHelpers();
    const events: string[] = [];
    let resolveExit!: (code: number) => void;
    const child = {
      pid: 7701,
      exitCode: null as number | null,
      exited: new Promise<number>(r => { resolveExit = r; }),
      stdout: new ReadableStream({ start(c) { c.close(); } }),
      stderr: new ReadableStream({ start(c) { c.close(); } }),
      kill: () => { child.exitCode = 143; resolveExit(143); },
    };
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-local-deadline'),
      account: 'abc',
      bootToken: 'tok-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: a => { events.push(`active:${a}`); } },
      log: () => {},
      spawn: (() => child) as unknown as typeof Bun.spawn,
    });
    const ac = new AbortController();
    // jobLimitMs clamps the limit to at least 1_000 ms; supervise's own kill backstop waits 15 s more.
    const runPromise = runner.run('return 1;', 1_000, ac.signal);
    try {
      // The limit timer starts only after the job TMPDIR and env are ready, so poll instead of sleeping
      // just past the limit: 5 s is room for a loaded runner and still far below the 16 s backstop.
      const deadline = Date.now() + 5_000;
      while (!events.includes('active:false') && Date.now() < deadline) await Bun.sleep(20);
      expect(events).toEqual(['active:true', 'active:false']);
    } finally {
      ac.abort('shutdown');
      await runPromise;
    }
  }, 15_000);

  test('F-011: boxdSocket mode calls setJobActive(false) immediately on abort and deadline without waiting for boxd kill grace', async () => {
    const { createServer } = await import('node:net');
    const root = fakeRootWithHelpers();

    // 1. Abort clears jobActive immediately before fake boxd sends result after kill grace.
    const sockAbort = join(root, 'boxd-f011-abort.sock');
    const eventsAbort: string[] = [];
    let abortSeen!: () => void;
    const abortSeenPromise = new Promise<void>(r => { abortSeen = r; });
    const srvAbort = createServer(socket => {
      let buf = '';
      socket.on('data', chunk => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const msg = JSON.parse(buf.slice(0, nl)) as { type: string };
          buf = buf.slice(nl + 1);
          if (msg.type === 'run') {
            socket.write('{"type":"started","pid":123}\n');
          } else if (msg.type === 'abort') {
            eventsAbort.push('boxd:abort-received');
            abortSeen();
            setTimeout(() => {
              eventsAbort.push('boxd:send-result');
              socket.write(`${JSON.stringify({
                type: 'result',
                exitCode: -1,
                stdout: '',
                stderr: '',
                stdoutDropped: 0,
                stderrDropped: 0,
                timedOut: false,
                aborted: true,
                durationMs: 80,
              })}\n`);
            }, 80);
          }
          nl = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>(r => srvAbort.listen(sockAbort, r));
    try {
      let flagClearedAtAbort = false;
      const runner = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-f011-abort'),
        account: 'abc',
        bootToken: 'tok-1234',
        secrets: [],
        boxdSocket: sockAbort,
        proxy: {
          port: 1,
          setJobActive: a => { eventsAbort.push(`active:${a}`); },
          waitIdle: () => { eventsAbort.push('waitIdle'); },
        },
      });
      const ac = new AbortController();
      const runPromise = runner.run('return 1;', 10_000, ac.signal);
      await Bun.sleep(20);
      ac.abort('stop');
      await abortSeenPromise;
      await Bun.sleep(10);
      flagClearedAtAbort = eventsAbort.includes('active:false') && !eventsAbort.includes('boxd:send-result');
      const r = await runPromise;
      expect(r.aborted).toBe(true);
      expect(flagClearedAtAbort).toBe(true);
      expect(eventsAbort.indexOf('active:false')).toBeLessThan(eventsAbort.indexOf('boxd:send-result'));
    } finally {
      await new Promise<void>(r => srvAbort.close(() => r()));
    }

    // 2. Job deadline timer clears jobActive at limit even if fake boxd lingers past limit.
    const sockDeadline = join(root, 'boxd-f011-deadline.sock');
    const eventsDeadline: string[] = [];
    const srvDeadline = createServer(socket => {
      socket.once('data', () => {
        socket.write('{"type":"started","pid":124}\n');
        setTimeout(() => {
          eventsDeadline.push('boxd:send-result');
          socket.write(`${JSON.stringify({
            type: 'result',
            exitCode: 0,
            stdout: '',
            stderr: '',
            stdoutDropped: 0,
            stderrDropped: 0,
            timedOut: true,
            aborted: false,
            durationMs: 1120,
          })}\n`);
        }, 1_120);
      });
    });
    await new Promise<void>(r => srvDeadline.listen(sockDeadline, r));
    try {
      const runner = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-f011-deadline'),
        account: 'abc',
        bootToken: 'tok-1234',
        secrets: [],
        boxdSocket: sockDeadline,
        proxy: {
          port: 1,
          setJobActive: a => { eventsDeadline.push(`active:${a}`); },
        },
      });
      // jobLimitMs clamps minimum timeoutMs to 1_000 ms; verify active:false fires before 1_120 ms boxd result.
      const runPromise = runner.run('return 1;', 1_000);
      await Bun.sleep(1_050);
      expect(eventsDeadline).toContain('active:false');
      expect(eventsDeadline).not.toContain('boxd:send-result');
      const r = await runPromise;
      expect(r.timedOut).toBe(true);
    } finally {
      await new Promise<void>(r => srvDeadline.close(() => r()));
    }
  });

  test('injects Spells, PRAYER_NAMES, setJobDeadline, --preload, preflight warnings, and rewrites job stack lines', async () => {
    // 1. wrapJobCode injects Spells, PRAYER_NAMES, and helpers.setJobDeadline when paths exist.
    const realRunnerPath = join(import.meta.dir, '..', '..', 'vendor', 'rs-sdk', 'sdk', 'runner.ts');
    const wrappedReal = wrapJobCode('return Spells.HIGH_ALCHEMY;', realRunnerPath, 12_000, undefined, {
      helpersPath: join(import.meta.dir, 'helpers.ts'),
    });
    expect(wrappedReal).toContain('import { Spells } from');
    expect(wrappedReal).toContain('import { PRAYER_NAMES } from');
    expect(wrappedReal).toContain('helpers.setJobDeadline(Date.now() + 12000);');

    // 2. jobCommand passes --preload when preloadPath is provided.
    expect(jobCommand({ preloadPath: '/app/src/box/collision-lazy.ts' }, '/j.ts')).toEqual([
      process.execPath, '--smol', '--no-env-file', '--preload', '/app/src/box/collision-lazy.ts', '/j.ts',
    ]);

    // 3. rewriteJobStackLines subtracts wrapper line offset cleanly.
    expect(rewriteJobStackLines('at /tmp/job-1.ts:12:7\nat /tmp/job-1.ts:3:1', 9)).toBe(
      'at /tmp/job-1.ts:3:7\nat /tmp/job-1.ts:3:1',
    );

    // 4. End-to-end: runner executes with Spells/PRAYER_NAMES/collision-lazy preload, captures warnings, sets deadline, and rewrites stack line.
    const root = fakeRootWithHelpers();
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'spells.ts'), 'export const Spells = { WIND_STRIKE: 1152 } as const;\n');
    writeFileSync(join(root, 'vendor', 'rs-sdk', 'sdk', 'types.ts'), 'export const PRAYER_NAMES = ["thick_skin"] as const;\n');
    copyFileSync(join(import.meta.dir, 'collision-lazy.ts'), join(root, 'src', 'box', 'collision-lazy.ts'));
    const spawnCmds: string[][] = [];
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-rails'),
      account: 'abc',
      bootToken: 'boot-1234',
      secrets: [],
      proxy: { port: 1, setJobActive: () => {} },
      spawn: ((cmd: string[], spawnOpts: any) => {
        spawnCmds.push(cmd);
        return Bun.spawn(cmd, spawnOpts);
      }) as typeof Bun.spawn,
    });

    const okRes = await runner.run(
      'bot.getInventory?.();\nreturn `${Spells.WIND_STRIKE}:${PRAYER_NAMES[0]}:${helpers.timeLeftMs() <= 20_000}`;',
      20_000,
    );
    expect(okRes.exitCode).toBe(0);
    expect(okRes.output).toContain('result=1152:thick_skin:true');
    expect(okRes.warnings).toEqual(['bot.getInventory() returns a Promise and appears unawaited.']);
    expect(spawnCmds[0]).toContain('--preload');
    expect(spawnCmds[0]).toContain(join(root, 'src', 'box', 'collision-lazy.ts'));

    // Runtime error on line 2 of the job body reports job-2.ts:2:... instead of wrapper line offset!
    const errRes = await runner.run('const a = 1;\nthrow new Error("boom-line-2");', 10_000);
    expect(errRes.exitCode).not.toBe(0);
    expect(errRes.output).toMatch(/job-2\.ts:2:\d+/);
  });

  test('H3 & H4: forwards preload to rs-boxd and prewarms with --preload and minimal secret-free env', async () => {
    const { createServer } = await import('node:net');
    const root = fakeRootWithHelpers();
    const preloadFile = join(root, 'src', 'box', 'collision-lazy.ts');
    copyFileSync(join(import.meta.dir, 'collision-lazy.ts'), preloadFile);

    // H3: runViaBoxd forwards preload whenever collision-lazy.ts exists.
    let receivedReq: { type?: string; preload?: string } | undefined;
    const sock = join(root, 'h3-preload.sock');
    const srv = createServer(socket => {
      socket.once('data', chunk => {
        const line = chunk.toString('utf8').trim().split('\n')[0]!;
        receivedReq = JSON.parse(line) as { type?: string; preload?: string };
        socket.write(`${JSON.stringify({
          type: 'result',
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          stdoutDropped: 0,
          stderrDropped: 0,
          timedOut: false,
          aborted: false,
          durationMs: 1,
        })}\n`);
      });
    });
    await new Promise<void>(r => srv.listen(sock, r));
    try {
      const boxdRunner = createJobRunner({
        rootDir: root,
        scratchDir: join(root, 'scratch-h3'),
        account: 'abc',
        bootToken: 'secret-boot-token-123',
        secrets: ['secret-pw-456'],
        boxdSocket: sock,
        proxy: { port: 1, setJobActive: () => {} },
      });
      await boxdRunner.run('return 1;', 5_000);
      expect(receivedReq?.type).toBe('run');
      expect(receivedReq?.preload).toBe(preloadFile);
    } finally {
      await new Promise<void>(r => srv.close(() => r()));
    }

    // H4: prewarmer passes --preload and minimal env without bootToken/PASSWORD/GATEWAY_URL.
    let prewarmCmd: string[] | undefined;
    let prewarmEnv: Record<string, string | undefined> | undefined;
    const prewarmRunner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-h4'),
      account: 'abc',
      bootToken: 'secret-boot-token-xyz',
      secrets: ['secret-pw-xyz'],
      proxy: { port: 9999, setJobActive: () => {} },
      spawn: ((cmd: string[], spawnOpts: { env?: Record<string, string | undefined> }) => {
        prewarmCmd = cmd;
        prewarmEnv = spawnOpts.env;
        return {
          pid: 99200,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        };
      }) as unknown as typeof Bun.spawn,
    });
    await prewarmRunner.prewarm();
    expect(prewarmCmd).toContain('--preload');
    expect(prewarmCmd).toContain(preloadFile);
    expect(prewarmEnv?.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(join(root, 'scratch-h4', '.transpiler-cache'));
    expect(prewarmEnv?.BOOT_TOKEN).toBeUndefined();
    expect(prewarmEnv?.PASSWORD).toBeUndefined();
    expect(prewarmEnv?.GATEWAY_URL).toBeUndefined();
    expect(prewarmEnv?.BOT_USERNAME).toBeUndefined();
  });

  test('H5 & L3: keeps running=true through delayed boxCleanupCommand, handles tail max<=0, and namespaces sub-cgroup names', async () => {
    const root = fakeRootWithHelpers();
    let releaseCleanup!: () => void;
    let cleanupStarted!: () => void;
    const cleanupStartedPromise = new Promise<void>(r => { cleanupStarted = r; });
    const cgNames: string[] = [];

    const makeParent = () => ({
      path: join(root, 'cg-l3'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: (name: string) => {
        cgNames.push(name);
        const sub = {
          path: join(root, 'cg-l3', name),
          controllers: ['memory', 'pids'],
          setLimits: () => ({ ok: true as const }),
          addProcess: () => ({ ok: true as const }),
          pids: () => [],
          killAll: () => ({ ok: true as const }),
          createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
          remove: () => ({ ok: true as const }),
        };
        return { ok: true as const, value: sub };
      },
      remove: () => ({ ok: true as const }),
    });

    const parent = makeParent();
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-h5'),
      account: 'abc',
      bootToken: 'tok-1234',
      secrets: [],
      boxUser: 'rsbox',
      cgroup: parent,
      proxy: { port: 1, setJobActive: () => {} },
      fs: {
        rmSync: (p: Parameters<typeof rmSync>[0], o?: Parameters<typeof rmSync>[1]) => {
          if (String(p).includes('tmp-1')) throw new Error('EACCES');
          rmSync(p, o);
        },
      },
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/bin/sh') && cmd.some(a => a.includes('rm -rf'))) {
          cleanupStarted();
          return {
            pid: 99202,
            exitCode: null,
            exited: new Promise<number>(r => { releaseCleanup = () => r(0); }),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: () => {},
          };
        }
        return {
          pid: 99201,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        };
      }) as unknown as typeof Bun.spawn,
    });

    const firstRun = runner.run('return 1;', 5_000);
    await cleanupStartedPromise;
    expect(runner.isRunning()).toBe(true);
    await expect(runner.run('return 2;', 5_000)).rejects.toThrow(/already running/);
    releaseCleanup();
    await firstRun;
    expect(runner.isRunning()).toBe(false);

    // L3: second runner produces distinct sub-cgroup name with process.pid and runner discriminator.
    const runner2 = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-l3b'),
      account: 'abc',
      bootToken: 'tok-1234',
      secrets: [],
      cgroup: parent,
      proxy: { port: 1, setJobActive: () => {} },
      spawn: (() => ({
        pid: 99203,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    await runner2.run('return 3;', 5_000);
    expect(cgNames.length).toBe(2);
    expect(cgNames[0]).toMatch(new RegExp(`^job-${process.pid}-\\d+-1$`));
    expect(cgNames[1]).toMatch(new RegExp(`^job-${process.pid}-\\d+-1$`));
    expect(cgNames[0]).not.toBe(cgNames[1]);

    // L3: tail with max <= 0 returns empty kept content, not full text.
    expect(tail('abcdef', 0)).toBe('[... 6 characters cut ...]\n');
    expect(tail('abcdef', -5, 2)).toBe('[... 8 characters cut ...]\n');
  });

  test('triggerCgroupKillFallback prefers and awaits target.killAllAsync on critical pkill failure', async () => {
    const root = fakeRootWithHelpers();
    const logs: string[] = [];
    let syncCalls = 0;
    let asyncCalls = 0;
    let asyncCompleted = false;
    const subCg = {
      path: join(root, 'cg-async-fb', 'sub'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      readPidsResult: () => ({ ok: true as const, value: [] }),
      killAll: () => { syncCalls++; return { ok: true as const }; },
      killAllAsync: async () => {
        asyncCalls++;
        await Bun.sleep(10);
        asyncCompleted = true;
        return { ok: false as const, reason: 'async fallback failed' };
      },
      createJobCgroup: () => ({ ok: false as const, reason: 'nested' }),
      remove: () => ({ ok: true as const }),
    };
    const parentCg = {
      path: join(root, 'cg-async-fb'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true as const }),
      addProcess: () => ({ ok: true as const }),
      pids: () => [],
      killAll: () => ({ ok: true as const }),
      createJobCgroup: () => ({ ok: true as const, value: subCg }),
      remove: () => ({ ok: true as const }),
    };
    const runner = createJobRunner({
      rootDir: root,
      scratchDir: join(root, 'scratch-async-fb'),
      account: 'abc',
      bootToken: 'tok-1234',
      secrets: [],
      boxUser: 'rsbox',
      cgroup: parentCg,
      proxy: { port: 1, setJobActive: () => {} },
      log: l => logs.push(l),
      spawn: ((cmd: string[]) => {
        if (cmd.includes('/usr/bin/pkill')) {
          return {
            pid: 99301,
            exitCode: 2,
            exited: Promise.resolve(2),
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('perm denied')); c.close(); } }),
            kill: () => {},
          } as never;
        }
        return {
          pid: 99302,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as never;
      }) as unknown as typeof Bun.spawn,
    });
    await runner.run('return 1;', 5_000);
    expect(syncCalls).toBe(0);
    expect(asyncCalls).toBeGreaterThanOrEqual(2);
    expect(asyncCompleted).toBe(true);
    expect(runner.isLockedOut()).toBe(true);
    expect(logs.some(l => l.includes('critical: cgroup kill fallback failed: async fallback failed'))).toBe(true);
  });

  test('a job that ends itself at its limit is a timeout, and a long stderr does not hide the result', async () => {
    const { createServer } = await import('node:net');
    const root = fakeRootWithHelpers();
    const answer = async (name: string, delayMs: number, result: Record<string, unknown>) => {
      const sock = join(root, `${name}.sock`);
      const srv = createServer(socket => {
        socket.once('data', () => {
          socket.write('{"type":"started","pid":124}\n');
          setTimeout(() => {
            socket.write(`${JSON.stringify({ type: 'result', stdout: '', stderr: '', stdoutDropped: 0, stderrDropped: 0, timedOut: false, aborted: false, durationMs: delayMs, ...result })}\n`);
          }, delayMs);
        });
      });
      await new Promise<void>(r => srv.listen(sock, r));
      try {
        const runner = createJobRunner({
          rootDir: root, scratchDir: join(root, name), account: 'abc', bootToken: 'tok-1234', secrets: [], boxdSocket: sock,
          proxy: { port: 1, setJobActive: () => {} },
        });
        return await runner.run('return 1;', 1_000);
      } finally {
        await new Promise<void>(r => srv.close(() => r()));
      }
    };
    const [atLimit, early, finished, noisy] = await Promise.all([
      answer('limit', 1_150, { exitCode: 1, stderr: 'Script timeout after 1000ms' }),
      answer('early', 20, { exitCode: 1, stderr: 'TypeError' }),
      answer('done', 1_150, { exitCode: 0 }),
      answer('noisy', 20, { exitCode: 0, stdout: '── Result ──\nFAIL: no ore mined', stderr: 'warn: retry\n'.repeat(1_000) }),
    ]);
    expect(atLimit.timedOut).toBe(true);
    expect(early.timedOut).toBe(false);
    expect(finished.timedOut).toBe(false);
    expect(noisy.output).toContain('FAIL: no ore mined');
    expect(noisy.output).toContain('warn: retry');
    expect(noisy.output.length).toBeLessThan(6_100);
  });
});
