import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBoxdChildCommand, createBoxdServer, resolveBoxdAllowedRoot, resolvePasswdIds, runBoxdJob } from './boxd';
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

  test('buildBoxdChildCommand includes ulimit -f 65536 and parent cgroup gate when configured', () => {
    const withCg = buildBoxdChildCommand({
      bunPath: '/usr/local/bin/bun',
      file: '/tmp/job.ts',
      waitForCgroupGate: true,
    });
    expect(withCg[0]).toBe('/bin/sh');
    expect(withCg[2]).toContain('read _gate <&0');
    expect(withCg[2]).toContain('[rs-boxd] error: cannot enter job cgroup');
    expect(withCg[2]).toContain('ulimit -f 65536');
    expect(withCg.slice(-4)).toEqual(['/usr/local/bin/bun', '--smol', '--no-env-file', '/tmp/job.ts']);

    const withShell = buildBoxdChildCommand({
      bunPath: '/usr/local/bin/bun',
      file: '/tmp/job.ts',
      useShellWrapper: true,
    });
    expect(withShell[0]).toBe('/bin/sh');
    expect(withShell[2]).toContain('ulimit -f 65536');
    expect(withShell[2]).not.toContain('read _gate');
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

  test('F-001: enforces 0o755 mode on tmpBaseDir on Linux', async () => {
    const dir = makeTmpDir('boxd-tmpbase-');
    const sock = join(dir, 'boxd.sock');
    const tmpBase = join(dir, 'tmp');
    mkdirSync(tmpBase, { recursive: true });
    if (process.platform === 'linux') chmodSync(tmpBase, 0o700);
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: tmpBase, allowedRoot: dir });
    await srv.start();
    try {
      const res = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(res.exitCode).toBe(0);
      if (process.platform === 'linux') {
        expect(statSync(tmpBase).mode & 0o777).toBe(0o755);
      }
    } finally {
      await srv.stop();
    }
  });

  test('F-002: parent admits child to subCgroup via stdin gate and fails closed when addProcess fails', async () => {
    const dir = makeTmpDir('boxd-gate-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    // 1. Success path: parent spawns with stdin:'pipe', calls addProcess(pid), then writes 'ok\n' and ends stdin.
    const sock1 = join(dir, 'boxd1.sock');
    const events: string[] = [];
    const subDir1 = join(dir, 'cg1', 'boxd-1');
    mkdirSync(subDir1, { recursive: true });
    const subCg1: JobCgroup = {
      path: subDir1,
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: pid => { events.push(`addProcess:${pid}`); return { ok: true }; },
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => ({ ok: true }),
    };
    const parentCg1: JobCgroup = {
      path: join(dir, 'cg1'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: subCg1 }),
      remove: () => ({ ok: true }),
    };
    const srv1 = createBoxdServer({
      socketPath: sock1,
      tmpBaseDir: join(dir, 'tmp1'),
      cgroup: parentCg1,
      spawn: ((_cmd: string[], spawnOpts: Parameters<typeof Bun.spawn>[1]) => {
        events.push(`stdin:${spawnOpts?.stdin}`);
        return {
          pid: 12345,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdin: {
            write: (s: string) => { events.push(`write:${JSON.stringify(s)}`); return s.length; },
            end: () => { events.push('stdin:end'); return 0; },
          },
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
    });
    await srv1.start();
    try {
      const res = await runBoxdJob(sock1, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(res.exitCode).toBe(0);
      expect(events).toEqual(['stdin:pipe', 'addProcess:12345', 'write:"ok\\n"', 'stdin:end']);
    } finally {
      await srv1.stop();
    }

    // 2. Failure path: addProcess fails -> child killed, stdin closed without 'ok\n', fail-closed error returned.
    const sock2 = join(dir, 'boxd2.sock');
    const failEvents: string[] = [];
    const subDir2 = join(dir, 'cg2', 'boxd-1');
    mkdirSync(subDir2, { recursive: true });
    let subRemoved = false;
    const subCg2: JobCgroup = {
      path: subDir2,
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: pid => { failEvents.push(`addProcess:${pid}`); return { ok: false, reason: 'EACCES' }; },
      pids: () => [22222],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => { subRemoved = true; return { ok: true }; },
    };
    const parentCg2: JobCgroup = {
      path: join(dir, 'cg2'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: subCg2 }),
      remove: () => ({ ok: true }),
    };
    const srv2 = createBoxdServer({
      socketPath: sock2,
      tmpBaseDir: join(dir, 'tmp2'),
      cgroup: parentCg2,
      spawn: (() => ({
        pid: 22222,
        exitCode: null,
        exited: new Promise<number>(() => {}),
        stdin: {
          write: (s: string) => { failEvents.push(`write:${s}`); return s.length; },
          end: () => { failEvents.push('stdin:end'); return 0; },
        },
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: (sig?: string | number) => { failEvents.push(`kill:${sig ?? 'SIGTERM'}`); },
      })) as unknown as typeof Bun.spawn,
    });
    await srv2.start();
    try {
      await expect(runBoxdJob(sock2, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/fail-closed/i);
      expect(failEvents).toEqual(['addProcess:22222', 'kill:SIGKILL', 'stdin:end']);
      expect(subRemoved).toBe(false);
    } finally {
      await srv2.stop();
    }
  });

  test('F-004: createBoxdServer fails closed when boxUser cannot be resolved in passwdPath', () => {
    const dir = makeTmpDir('boxd-f004-');
    const pw = join(dir, 'passwd');
    writeFileSync(pw, 'root:x:0:0:root:/root:/bin/bash\nrsbox:x:1005:1006::/nonexistent:/usr/sbin/nologin\n');

    expect(() => createBoxdServer({
      socketPath: join(dir, 'a.sock'),
      tmpBaseDir: join(dir, 'tmp-a'),
      boxUser: 'missing-user',
      passwdPath: pw,
    })).toThrow(/fail-closed/i);

    expect(() => createBoxdServer({
      socketPath: join(dir, 'b.sock'),
      tmpBaseDir: join(dir, 'tmp-b'),
      boxUser: 'rsbox',
      passwdPath: pw,
    })).not.toThrow();
  });

  test('F-005: pkill reap sweeps sleep on exit 0 and fail closed on stderr or non-1 exit', async () => {
    const dir = makeTmpDir('boxd-pkill-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    const runWithPkills = async (outcomes: Array<{ exitCode: number | null; stderr?: string }>) => {
      const sock = join(dir, `pk-${Math.random().toString(36).slice(2)}.sock`);
      let idx = 0;
      let calls = 0;
      const srv = createBoxdServer({
        socketPath: sock,
        tmpBaseDir: join(dir, `tmp-${Math.random().toString(36).slice(2)}`),
        boxUid: process.getuid?.() ?? 1005,
        boxGid: process.getgid?.() ?? 1006,
        pkillSleepMs: 5,
        spawn: (() => ({
          pid: 5555,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        })) as unknown as typeof Bun.spawn,
        spawnSync: (() => {
          calls++;
          const next = outcomes[Math.min(idx++, outcomes.length - 1)]!;
          return {
            exitCode: next.exitCode,
            stderr: Buffer.from(next.stderr ?? '', 'utf8'),
          } as unknown as ReturnType<typeof Bun.spawnSync>;
        }) as unknown as typeof Bun.spawnSync,
      });
      await srv.start();
      try {
        const res = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
        return { res, calls };
      } finally {
        await srv.stop();
      }
    };

    // exit 0 -> exit 1 (empty stderr) succeeds cleanly after 2 sweeps.
    const ok = await runWithPkills([{ exitCode: 0 }, { exitCode: 1, stderr: '' }]);
    expect(ok.res.exitCode).toBe(0);
    expect(ok.calls).toBe(2);

    // exit 1 with non-empty stderr -> lockout: true.
    let err1: (Error & { lockout?: boolean }) | undefined;
    try {
      await runWithPkills([{ exitCode: 1, stderr: 'pkill: permission denied\n' }]);
    } catch (e) {
      err1 = e as Error & { lockout?: boolean };
    }
    expect(err1?.lockout).toBe(true);

    // exit 2 / exit null -> lockout: true.
    for (const exitCode of [2, null] as const) {
      let err: (Error & { lockout?: boolean }) | undefined;
      try {
        await runWithPkills([{ exitCode }]);
      } catch (e) {
        err = e as Error & { lockout?: boolean };
      }
      expect(err?.lockout).toBe(true);
    }

    // exit 0 across all 5 sweeps -> lockout: true.
    let err5: (Error & { lockout?: boolean }) | undefined;
    try {
      await runWithPkills([{ exitCode: 0 }]);
    } catch (e) {
      err5 = e as Error & { lockout?: boolean };
    }
    expect(err5?.lockout).toBe(true);
  });

  test('F-010: enforces bounded Unix socket line buffers on server (256 KiB) and client (512 KiB)', async () => {
    const dir = makeTmpDir('boxd-buf-');
    const sock = join(dir, 'boxd.sock');
    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: join(dir, 'tmp'), allowedRoot: dir });
    await srv.start();
    try {
      const { connect } = await import('node:net');
      const responseText = await new Promise<string>((resolveConn, rejectConn) => {
        const client = connect(sock);
        let received = '';
        client.on('connect', () => {
          client.write('a'.repeat(256 * 1024 + 1));
        });
        client.on('data', chunk => {
          received += chunk.toString('utf8');
        });
        client.on('close', () => resolveConn(received));
        client.on('error', err => rejectConn(err));
      });
      const parsed = JSON.parse(responseText.trim()) as { type: string; message: string };
      expect(parsed.type).toBe('error');
      expect(parsed.message).toMatch(/exceeds maximum length/i);
    } finally {
      await srv.stop();
    }

    // Client bound (512 KiB).
    const sock2 = join(dir, 'fake-server.sock');
    const fakeSrv = createServer(socket => {
      socket.on('data', () => {
        socket.write('b'.repeat(512 * 1024 + 1));
      });
    });
    await new Promise<void>(r => fakeSrv.listen(sock2, r));
    try {
      await expect(runBoxdJob(sock2, { file: join(dir, 'job.ts'), cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/exceeds maximum length/i);
    } finally {
      await new Promise<void>(r => fakeSrv.close(() => r()));
    }
  });

  test('F-007: rejects non-object JSON and unknown message types on server and client without crashing or hanging', async () => {
    const dir = makeTmpDir('boxd-f007-');
    const sock = join(dir, 'boxd.sock');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: join(dir, 'tmp'), allowedRoot: dir });
    await srv.start();
    try {
      const { connect } = await import('node:net');
      const sendRaw = (payload: string) => new Promise<string>((resolveConn, rejectConn) => {
        const client = connect(sock);
        let received = '';
        client.on('connect', () => {
          client.write(payload);
        });
        client.on('data', chunk => {
          received += chunk.toString('utf8');
        });
        client.on('close', () => resolveConn(received));
        client.on('error', err => rejectConn(err));
      });

      for (const bad of ['null\n', '123\n', '[]\n', '{"type":"bogus"}\n']) {
        const raw = await sendRaw(bad);
        const parsed = JSON.parse(raw.trim()) as { type: string; message: string };
        expect(parsed.type).toBe('error');
        expect(typeof parsed.message).toBe('string');
      }

      // Daemon remains alive and executes subsequent valid requests.
      const res = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe('ok');
    } finally {
      await srv.stop();
    }

    // Client rejects non-object JSON and unknown response types, while accepting 'started' before 'result'.
    for (const badResp of ['null\n', '123\n', '[]\n', '{"type":"bogus"}\n']) {
      const fakeSock = join(dir, `bad-${Math.random().toString(36).slice(2)}.sock`);
      const fakeSrv = createServer(socket => {
        socket.on('data', () => {
          socket.write(badResp);
        });
      });
      await new Promise<void>(r => fakeSrv.listen(fakeSock, r));
      try {
        await expect(runBoxdJob(fakeSock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
          .rejects.toThrow(/Invalid response object|Unknown response type/i);
      } finally {
        await new Promise<void>(r => fakeSrv.close(() => r()));
      }
    }

    const okSock = join(dir, 'started-then-result.sock');
    const okSrv = createServer(socket => {
      socket.once('data', () => {
        socket.write('{"type":"started","pid":42}\n');
        socket.write('{"type":"result","exitCode":0,"stdout":"hi","stderr":"","stdoutDropped":0,"stderrDropped":0,"timedOut":false,"aborted":false,"durationMs":1}\n');
      });
    });
    await new Promise<void>(r => okSrv.listen(okSock, r));
    try {
      const res = await runBoxdJob(okSock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe('hi');
    } finally {
      await new Promise<void>(r => okSrv.close(() => r()));
    }
  });

  test('F-011: resolveBoxdAllowedRoot uses BOXD_ALLOWED_ROOT or defaults to cwd for server containment', async () => {
    const dir = makeTmpDir('boxd-f011-');
    const insideDir = join(dir, 'repo');
    const outsideDir = join(dir, 'outside');
    mkdirSync(insideDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const insideJob = join(insideDir, 'job.ts');
    const outsideJob = join(outsideDir, 'job.ts');
    writeFileSync(insideJob, 'console.log("inside");\n');
    writeFileSync(outsideJob, 'console.log("outside");\n');

    expect(resolveBoxdAllowedRoot({}, insideDir)).toBe(insideDir);
    expect(resolveBoxdAllowedRoot({ BOXD_ALLOWED_ROOT: '   ' }, insideDir)).toBe(insideDir);
    expect(resolveBoxdAllowedRoot({ BOXD_ALLOWED_ROOT: outsideDir }, insideDir)).toBe(outsideDir);

    const sock = join(dir, 'boxd.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: resolveBoxdAllowedRoot({}, insideDir),
    });
    await srv.start();
    try {
      const ok = await runBoxdJob(sock, { file: insideJob, cwd: insideDir, env: {}, timeoutMs: 5_000 });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout.trim()).toBe('inside');

      await expect(runBoxdJob(sock, { file: outsideJob, cwd: insideDir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/escapes allowed root/);
    } finally {
      await srv.stop();
    }
  });
});
