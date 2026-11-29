import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBoxdChildCommand, createBoxdServer, resolvePasswdIds, runBoxdJob } from './boxd';
import type { JobCgroup } from './cgroup';

const dirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('rs-boxd', () => {
  test('resolvePasswdIds parses UID/GID from passwd file without NSS/dbus', () => {
    const dir = makeTmpDir('boxd-pw-');
    const pw = join(dir, 'passwd');
    writeFileSync(pw, 'root:x:0:0:root:/root:/bin/bash\nrsbox:x:1005:1006:box:/home/rsbox:/usr/sbin/nologin\n');
    expect(resolvePasswdIds('rsbox', pw)).toEqual({ uid: 1005, gid: 1006 });
    expect(resolvePasswdIds('missing', pw)).toBeNull();
  });

  test('buildBoxdChildCommand includes ulimit -f 65536 and cgroup.procs entry when configured', () => {
    const withCg = buildBoxdChildCommand({
      bunPath: '/usr/local/bin/bun',
      file: '/tmp/job.ts',
      cgroupProcsPath: '/sys/fs/cgroup/jobs/boxd-1/cgroup.procs',
    });
    expect(withCg[0]).toBe('/bin/sh');
    expect(withCg[2]).toContain('ulimit -f 65536');
    expect(withCg[2]).toContain('echo $$ > "$cg"');
    expect(withCg.slice(-4)).toEqual(['/usr/local/bin/bun', '--smol', '--no-env-file', '/tmp/job.ts']);

    const withShell = buildBoxdChildCommand({
      bunPath: '/usr/local/bin/bun',
      file: '/tmp/job.ts',
      useShellWrapper: true,
    });
    expect(withShell[0]).toBe('/bin/sh');
    expect(withShell[2]).toContain('ulimit -f 65536');
  });

  test('runs a job over Unix socket with isolated TMPDIR, filtered env, and cleans up TMPDIR', async () => {
    const dir = makeTmpDir('boxd-run-');
    const sock = join(dir, 'boxd.sock');
    const tmpBase = join(dir, 'tmp');
    const jobFile = join(dir, 'job.ts');
    writeFileSync(jobFile, 'console.log(JSON.stringify({ pw: process.env.PASSWORD, bad: process.env.DISCORD_TOKEN ?? null, tmp: process.env.TMPDIR }));\n');

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: tmpBase, allowedRoot: dir });
    await srv.start();
    try {
      const res = await runBoxdJob(sock, {
        file: jobFile,
        cwd: dir,
        env: { PASSWORD: 'tok', DISCORD_TOKEN: 'leaked', TMPDIR: '/etc' },
        timeoutMs: 10_000,
      });
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { pw: string; bad: string | null; tmp: string };
      expect(parsed.pw).toBe('tok');
      expect(parsed.bad).toBeNull();
      expect(parsed.tmp).toContain('job-');
      expect(existsSync(parsed.tmp)).toBe(false);
    } finally {
      await srv.stop();
    }
  });

  test('aborts a running job via socket and rejects paths escaping allowedRoot', async () => {
    const dir = makeTmpDir('boxd-abort-');
    const sock = join(dir, 'boxd.sock');
    const jobFile = join(dir, 'sleep.ts');
    writeFileSync(jobFile, 'await new Promise(r => setTimeout(r, 30_000));\n');

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: join(dir, 'tmp'), allowedRoot: dir, shutdownGraceMs: 100 });
    await srv.start();
    try {
      await expect(runBoxdJob(sock, { file: '/outside/job.ts', cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/escapes allowed root/);

      const ac = new AbortController();
      setTimeout(() => ac.abort('shutdown'), 150);
      const res = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 30_000 }, ac.signal);
      expect(res.aborted).toBe(true);
      expect(res.durationMs).toBeLessThan(5_000);
    } finally {
      await srv.stop();
    }
  });

  test('fails closed when cgroup creation fails or processes remain after reap', async () => {
    const dir = makeTmpDir('boxd-cg-');
    const sock = join(dir, 'boxd.sock');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    const failingCg: JobCgroup = {
      path: join(dir, 'cg'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'delegate missing' }),
      remove: () => ({ ok: true }),
    };

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: join(dir, 'tmp'), cgroup: failingCg });
    await srv.start();
    try {
      await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/fail-closed/i);
    } finally {
      await srv.stop();
    }

    // Sub-cgroup with unkillable pid returns lockout error.
    const sock2 = join(dir, 'boxd2.sock');
    const subDir = join(dir, 'cg2', 'boxd-1');
    mkdirSync(subDir, { recursive: true });
    const stuckSub: JobCgroup = {
      path: subDir,
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [99999],
      killAll: () => ({ ok: false, reason: 'still alive' }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => ({ ok: true }),
    };
    const parentCg: JobCgroup = {
      path: join(dir, 'cg2'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: stuckSub }),
      remove: () => ({ ok: true }),
    };
    const srv2 = createBoxdServer({
      socketPath: sock2,
      tmpBaseDir: join(dir, 'tmp2'),
      cgroup: parentCg,
      spawn: (() => ({
        pid: 99999,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    await srv2.start();
    try {
      let caught: (Error & { lockout?: boolean }) | undefined;
      try {
        await runBoxdJob(sock2, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        caught = e as Error & { lockout?: boolean };
      }
      expect(caught).toBeDefined();
      expect(caught?.lockout).toBe(true);
    } finally {
      await srv2.stop();
    }
  });
});
