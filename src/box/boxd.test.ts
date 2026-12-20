import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boxdLimitsFromEnv, buildBoxdChildCommand, createBoxdServer, isUnderRoot, resolveBoxdAllowedRoot, resolveListenFd, resolvePasswdIds, runBoxdJob } from './boxd';
import type { JobCgroup, JobLimits } from './cgroup';

// A box user that is neither root, the test runner nor any plausible account, so a real pkill/pgrep can
// never target a real user (createBoxdServer itself refuses uid 0 and the caller's uid).
const FAKE_BOX_UID = 2_147_483_000;
const FAKE_BOX_GID = 1006;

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

  test('stop aborts an active job with the shutdown grace and removes its job TMPDIR', async () => {
    const dir = makeTmpDir('boxd-stop-');
    const sock = join(dir, 'boxd.sock');
    const tmpBase = join(dir, 'tmp');
    const jobFile = join(dir, 'busy.ts');
    writeFileSync(jobFile, 'await Bun.write(process.env.TMPDIR + "/scratch", "data"); console.log("ready"); await new Promise(r => setTimeout(r, 30_000));\n');

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: tmpBase, allowedRoot: dir, shutdownGraceMs: 100, log: () => {} });
    await srv.start();
    const { connect } = await import('node:net');
    // A client that connected but never sent a request must not hold stop() open either.
    const idle = connect(sock);
    idle.on('error', () => {});
    const ac = new AbortController();
    const job = runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 30_000 }, ac.signal)
      .then(res => res, (err: Error) => err);
    try {
      const deadline = Date.now() + 10_000;
      const jobDirs = () => (existsSync(tmpBase) ? readdirSync(tmpBase).filter(n => n.startsWith('job-')) : []);
      while (Date.now() < deadline && !jobDirs().some(n => existsSync(join(tmpBase, n, 'scratch')))) {
        await Bun.sleep(20);
      }
      expect(jobDirs()).toHaveLength(1);

      const stopped = await Promise.race([
        srv.stop().then(() => 'stopped'),
        Bun.sleep(5_000).then(() => 'still pending'),
      ]);
      expect(stopped).toBe('stopped');
      expect(jobDirs()).toEqual([]);
      const res = await job;
      expect(res).not.toBeInstanceOf(Error);
      expect((res as Awaited<ReturnType<typeof runBoxdJob>>).aborted).toBe(true);
    } finally {
      idle.destroy();
      ac.abort('test cleanup');
      await job;
      await srv.stop();
    }
  }, 20_000);

  test('start removes job TMPDIRs a previous rs-boxd process left behind without following symlinks', async () => {
    const dir = makeTmpDir('boxd-sweep-');
    const sock = join(dir, 'boxd.sock');
    const tmpBase = join(dir, 'tmp');
    mkdirSync(join(tmpBase, 'job-999-1', 'nested'), { recursive: true });
    writeFileSync(join(tmpBase, 'job-999-1', 'nested', 'leftover'), 'x');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'y');
    symlinkSync(outside, join(tmpBase, 'job-999-2'));
    mkdirSync(join(tmpBase, 'not-a-job'));

    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: tmpBase, allowedRoot: dir, log: () => {} });
    await srv.start();
    try {
      expect(readdirSync(tmpBase).sort()).toEqual(['not-a-job']);
      expect(existsSync(join(outside, 'keep'))).toBe(true);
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
    let resolveKilled!: (code: number) => void;
    const exitedPromise = new Promise<number>(r => { resolveKilled = r; });
    const srv2 = createBoxdServer({
      socketPath: sock2,
      tmpBaseDir: join(dir, 'tmp2'),
      cgroup: parentCg2,
      spawn: (() => ({
        pid: 22222,
        exitCode: null,
        exited: exitedPromise,
        stdin: {
          write: (s: string) => { failEvents.push(`write:${s}`); return s.length; },
          end: () => { failEvents.push('stdin:end'); return 0; },
        },
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: (sig?: string | number) => {
          failEvents.push(`kill:${sig ?? 'SIGTERM'}`);
          if (sig === 'SIGKILL') resolveKilled(137);
        },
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

  test('rs-boxd refuses an explicit box UID or GID that would point its pkill sweeps at root or at itself', () => {
    const dir = makeTmpDir('boxd-uid-guard-');
    const base = { socketPath: join(dir, 'boxd.sock'), tmpBaseDir: join(dir, 'tmp') };
    const recordingSpawnSync = (() => ({ exitCode: 1, stderr: Buffer.from('') })) as unknown as typeof Bun.spawnSync;
    // Even with every process call faked, uid 0 is refused: one missed fake would run `pkill -KILL -u 0`.
    expect(() => createBoxdServer({ ...base, boxUid: 0, boxGid: FAKE_BOX_GID, spawnSync: recordingSpawnSync })).toThrow(/box UID/);
    expect(() => createBoxdServer({ ...base, boxUid: -1, boxGid: FAKE_BOX_GID })).toThrow(/box UID/);
    expect(() => createBoxdServer({ ...base, boxUid: 1.5, boxGid: FAKE_BOX_GID })).toThrow(/box UID/);
    expect(() => createBoxdServer({ ...base, boxUid: FAKE_BOX_UID, boxGid: 0 })).toThrow(/box GID/);
    const ownUid = process.getuid?.();
    if (ownUid !== undefined) {
      expect(() => createBoxdServer({ ...base, boxUid: ownUid, boxGid: FAKE_BOX_GID, spawnSync: recordingSpawnSync })).toThrow(/box UID/);
    }
    // The fixtures' fake box user is no plausible account (login, system and dynamic users stay at or below
    // 65535), so a fixture that forgets its spawnSync fake cannot signal a real user's processes.
    expect(FAKE_BOX_UID).toBeGreaterThan(65_535);
    expect(FAKE_BOX_UID).toBeLessThan(2 ** 31);
    expect(() => createBoxdServer({ ...base, boxUid: FAKE_BOX_UID, boxGid: FAKE_BOX_GID, spawnSync: recordingSpawnSync })).not.toThrow();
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
        boxUid: FAKE_BOX_UID,
        boxGid: FAKE_BOX_GID,
        chown: () => {},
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

  test('a job result whose pipe tails are full of control characters still reaches the client', async () => {
    const dir = makeTmpDir('boxd-ctl-');
    const sock = join(dir, 'boxd.sock');
    const jobFile = join(dir, 'escapes.ts');
    // JSON.stringify writes each ESC as \u001b (6 bytes), so two 64k-char tails would serialize to about 768 KB.
    writeFileSync(jobFile, 'process.stdout.write("\\x1b".repeat(70_000)); process.stderr.write("\\x1b".repeat(70_000));\n');
    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: join(dir, 'tmp'), allowedRoot: dir, log: () => {} });
    await srv.start();
    try {
      const res = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 30_000 });
      expect(res.type).toBe('result');
      expect(res.exitCode).toBe(0);
      expect(res.stdout.length + res.stdoutDropped).toBe(70_000);
      expect(res.stderr.length + res.stderrDropped).toBe(70_000);
      expect(res.stdout).toBe('\x1b'.repeat(res.stdout.length));
      expect(res.stderr).toBe('\x1b'.repeat(res.stderr.length));
      // The kept tails stay far larger than OUTPUT_TAIL_CHARS, so client-side redaction still sees whole secrets.
      expect(res.stdout.length).toBeGreaterThan(30_000);
      expect(res.stderr.length).toBeGreaterThan(30_000);
      expect(Buffer.byteLength(`${JSON.stringify(res)}\n`)).toBeLessThanOrEqual(512 * 1024);
    } finally {
      await srv.stop();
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

  test('F-007 & F-028: rejects symlink escape and cwd escape of allowedRoot, handles Windows path casing, and rejects concurrent boxUser jobs', async () => {
    const dir = makeTmpDir('boxd-f007-root-');
    const insideDir = join(dir, 'repo');
    const outsideDir = join(dir, 'outside');
    mkdirSync(insideDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const insideJob = join(insideDir, 'job.ts');
    const outsideJob = join(outsideDir, 'evil.ts');
    writeFileSync(insideJob, 'console.log("inside-ok");\n');
    writeFileSync(outsideJob, 'console.log("escaped");\n');

    // Directory symlink / junction inside allowedRoot pointing outside allowedRoot.
    const linkDir = join(insideDir, 'escape-dir');
    symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    // Also try a direct file symlink when permitted (POSIX or Windows with dev mode).
    const linkFile = join(insideDir, 'escape-file.ts');
    let hasFileSymlink = false;
    try {
      symlinkSync(outsideJob, linkFile, 'file');
      hasFileSymlink = true;
    } catch { /* Windows without symlink privilege uses junction check above */ }

    const sock = join(dir, 'boxd.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: insideDir,
    });
    await srv.start();
    try {
      // Symlink directory escape via file or cwd is rejected.
      await expect(runBoxdJob(sock, { file: join(linkDir, 'evil.ts'), cwd: insideDir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/escapes allowed root/);
      await expect(runBoxdJob(sock, { file: insideJob, cwd: linkDir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/escapes allowed root/);
      if (hasFileSymlink) {
        await expect(runBoxdJob(sock, { file: linkFile, cwd: insideDir, env: {}, timeoutMs: 5_000 }))
          .rejects.toThrow(/escapes allowed root/);
      }

      // F-028: req.cwd outside allowedRoot is rejected even when req.file is inside allowedRoot.
      await expect(runBoxdJob(sock, { file: insideJob, cwd: outsideDir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/escapes allowed root/);

      // Non-existent path fails closed (ENOENT).
      await expect(runBoxdJob(sock, { file: join(insideDir, 'missing.ts'), cwd: insideDir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/escapes allowed root/);
    } finally {
      await srv.stop();
    }

    // Windows case-insensitive comparison allows matching canonical paths with differing letter case,
    // while non-win32 preserves case sensitivity.
    if (process.platform === 'win32') {
      const sockCase = join(dir, 'boxd-case.sock');
      const srvCase = createBoxdServer({
        socketPath: sockCase,
        tmpBaseDir: join(dir, 'tmp-case'),
        allowedRoot: insideDir.toUpperCase(),
      });
      await srvCase.start();
      try {
        const winRes = await runBoxdJob(sockCase, {
          file: insideJob.toLowerCase(),
          cwd: insideDir.toLowerCase(),
          env: {},
          timeoutMs: 5_000,
        });
        expect(winRes.exitCode).toBe(0);
        expect(winRes.stdout.trim()).toBe('inside-ok');
      } finally {
        await srvCase.stop();
      }
    }
    expect(isUnderRoot(insideJob.toLowerCase(), insideDir.toUpperCase(), 'win32', p => p)).toBe(true);

    // F-028: activeJobs > 0 && opts.boxUser rejects concurrent run requests.
    const sockConcurrent = join(dir, 'boxd-conc.sock');
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>(r => { firstStarted = r; });
    const srvConc = createBoxdServer({
      socketPath: sockConcurrent,
      tmpBaseDir: join(dir, 'tmp-conc'),
      allowedRoot: insideDir,
      boxUser: 'rsbox',
      boxUid: FAKE_BOX_UID,
      boxGid: FAKE_BOX_GID,
      chown: () => {},
      spawn: (() => {
        firstStarted();
        return {
          pid: 4444,
          exitCode: 0,
          exited: new Promise<number>(resolveExit => { releaseFirst = () => resolveExit(0); }),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
      spawnSync: (() => ({ exitCode: 1, stderr: Buffer.from('') }) as unknown as ReturnType<typeof Bun.spawnSync>) as typeof Bun.spawnSync,
    });
    await srvConc.start();
    try {
      const firstPromise = runBoxdJob(sockConcurrent, { file: insideJob, cwd: insideDir, env: {}, timeoutMs: 5_000 });
      await firstStartedPromise;
      await expect(runBoxdJob(sockConcurrent, { file: insideJob, cwd: insideDir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/already active for box user/i);
      releaseFirst();
      const firstRes = await firstPromise;
      expect(firstRes.exitCode).toBe(0);
    } finally {
      await srvConc.stop();
    }
  });

  test('F-006: enforces server-side lockout (permanent vs recoverable stuckCgroup) and reaps addProcess failures before decrementing activeJobs', async () => {
    const dir = makeTmpDir('boxd-f006-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    // 1. Permanent lockout refuses subsequent run requests without spawning.
    const sockPerm = join(dir, 'perm.sock');
    let permSpawns = 0;
    let reapShouldFail = true;
    const srvPerm = createBoxdServer({
      socketPath: sockPerm,
      tmpBaseDir: join(dir, 'tmp-perm'),
      allowedRoot: dir,
      boxUid: FAKE_BOX_UID,
      boxGid: FAKE_BOX_GID,
      chown: () => {},
      pkillSleepMs: 2,
      spawn: (() => {
        permSpawns++;
        return {
          pid: 1111,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
      spawnSync: (() => ({
        exitCode: reapShouldFail ? 2 : 1,
        stderr: Buffer.from(''),
      }) as unknown as ReturnType<typeof Bun.spawnSync>) as typeof Bun.spawnSync,
    });
    await srvPerm.start();
    try {
      let err1: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sockPerm, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        err1 = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(err1?.lockout).toBe(true);
      expect(err1?.permanent).toBe(true);
      expect(permSpawns).toBe(1);

      // Even if reap would now be clean, permanent lockout refuses new runs.
      reapShouldFail = false;
      let err2: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sockPerm, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        err2 = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(err2?.lockout).toBe(true);
      expect(err2?.permanent).toBe(true);
      expect(err2?.message).toMatch(/locked out/i);
      expect(permSpawns).toBe(1);
    } finally {
      await srvPerm.stop();
    }

    // 2. Non-permanent stuckCgroup stays locked while dirty and clears only when re-check reaps clean.
    const sockRec = join(dir, 'rec.sock');
    let recSpawns = 0;
    let stuckAlive = true;
    let stuckRemoved = false;
    let recSubCount = 0;
    const makeSub = (id: number): JobCgroup => ({
      path: join(dir, 'cg-rec', `sub-${id}`),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => (id === 1 && stuckAlive ? [77777] : []),
      killAll: () => (id === 1 && stuckAlive ? { ok: false, reason: 'still alive' } : { ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => { if (id === 1) stuckRemoved = true; return { ok: true }; },
    });
    const parentRec: JobCgroup = {
      path: join(dir, 'cg-rec'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: makeSub(++recSubCount) }),
      remove: () => ({ ok: true }),
    };
    const srvRec = createBoxdServer({
      socketPath: sockRec,
      tmpBaseDir: join(dir, 'tmp-rec'),
      allowedRoot: dir,
      cgroup: parentRec,
      spawn: (() => {
        recSpawns++;
        return {
          pid: 77777,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdin: { write: () => 3, end: () => 0 },
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
    });
    await srvRec.start();
    try {
      let err1: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sockRec, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        err1 = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(err1?.lockout).toBe(true);
      expect(err1?.permanent).toBe(false);
      expect(stuckRemoved).toBe(false);
      expect(recSpawns).toBe(1);

      // While stuckCgroup still has surviving pid, next run stays locked out.
      let err2: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sockRec, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        err2 = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(err2?.lockout).toBe(true);
      expect(err2?.permanent).toBe(false);
      expect(stuckRemoved).toBe(false);
      expect(recSpawns).toBe(1);

      // Once stuck processes exit cleanly, re-check clears stuckCgroup and runs the next job.
      stuckAlive = false;
      const res3 = await runBoxdJob(sockRec, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(res3.exitCode).toBe(0);
      expect(stuckRemoved).toBe(true);
      expect(recSpawns).toBe(2);
    } finally {
      await srvRec.stop();
    }

    // 3. addProcess failure sends SIGKILL, awaits child.exited, calls subCgroup.killAll(), and runs uidAdapter.reapSweep() before activeJobs decrements.
    const sockFail = join(dir, 'addfail.sock');
    const events: string[] = [];
    let failFirstAdd = true;
    let gateChildKilled!: () => void;
    const gateChildKilledPromise = new Promise<void>(r => { gateChildKilled = r; });
    const subFail: JobCgroup = {
      path: join(dir, 'cg-fail', 'sub-1'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: pid => {
        events.push(`addProcess:${pid}`);
        if (failFirstAdd) {
          failFirstAdd = false;
          return { ok: false, reason: 'EPERM' };
        }
        return { ok: true };
      },
      pids: () => [],
      killAll: () => { events.push('subKillAll'); return { ok: true }; },
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => { events.push('subRemove'); return { ok: true }; },
    };
    const parentFail: JobCgroup = {
      path: join(dir, 'cg-fail'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: subFail }),
      remove: () => ({ ok: true }),
    };
    const srvFail = createBoxdServer({
      socketPath: sockFail,
      tmpBaseDir: join(dir, 'tmp-fail'),
      allowedRoot: dir,
      boxUser: 'rsbox',
      boxUid: FAKE_BOX_UID,
      boxGid: FAKE_BOX_GID,
      chown: () => {},
      cgroup: parentFail,
      spawn: (() => {
        if (events.length === 0) {
          let resolveExited!: (code: number) => void;
          const exited = new Promise<number>(r => { resolveExited = r; });
          return {
            pid: 33333,
            exitCode: null,
            exited,
            stdin: {
              write: () => 3,
              end: () => { events.push('stdin:end'); return 0; },
            },
            stdout: new ReadableStream({ start(c) { c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.close(); } }),
            kill: (sig?: string | number) => {
              events.push(`kill:${sig ?? 'SIGTERM'}`);
              gateChildKilled();
              setTimeout(() => {
                events.push('childExited');
                resolveExited(137);
              }, 30);
            },
          } as unknown as ReturnType<typeof Bun.spawn>;
        }
        return {
          pid: 33334,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdin: { write: () => 3, end: () => 0 },
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
      spawnSync: (() => {
        events.push('reapSweep');
        return { exitCode: 1, stderr: Buffer.from('') } as unknown as ReturnType<typeof Bun.spawnSync>;
      }) as typeof Bun.spawnSync,
    });
    await srvFail.start();
    try {
      const firstFailPromise = runBoxdJob(sockFail, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      await gateChildKilledPromise;
      // While addProcess failure is still awaiting child.exited, activeJobs must still be > 0.
      await expect(runBoxdJob(sockFail, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/already active for box user/i);
      await expect(firstFailPromise).rejects.toThrow(/Cannot admit job to cgroup/i);

      expect(events).toEqual([
        'addProcess:33333',
        'kill:SIGKILL',
        'stdin:end',
        'childExited',
        'subKillAll',
        'reapSweep',
        'subRemove',
      ]);

      // Clean reap after addProcess failure leaves server unlocked for next job.
      const nextOk = await runBoxdJob(sockFail, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(nextOk.exitCode).toBe(0);
    } finally {
      await srvFail.stop();
    }
  });

  test('F-003: fails closed when required cgroup limits fail while allowing missing cpu controller with warning', async () => {
    const dir = makeTmpDir('boxd-f003-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    let failRequired = true;
    let removedCount = 0;
    let spawns = 0;
    const logs: string[] = [];
    const sub: JobCgroup = {
      path: join(dir, 'cg', 'sub'),
      controllers: ['memory', 'pids'],
      setLimits: lim => {
        if (lim.memoryBytes !== undefined || lim.pids !== undefined) {
          return failRequired ? { ok: false, reason: 'memory.max EACCES' } : { ok: true };
        }
        if (lim.cpu !== undefined) {
          return { ok: false, reason: 'The cpu controller is not delegated: cpu.max is not set.' };
        }
        return { ok: true };
      },
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => { removedCount++; return { ok: true }; },
    };
    const parent: JobCgroup = {
      path: join(dir, 'cg'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: sub }),
      remove: () => ({ ok: true }),
    };

    const sock = join(dir, 'limits.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: dir,
      cgroup: parent,
      defaultLimits: {
        memoryBytes: 512 * 1024 * 1024,
        pids: 64,
        cpu: { quotaUs: 50_000, periodUs: 100_000 },
      },
      log: line => logs.push(line),
      spawn: (() => {
        spawns++;
        return {
          pid: 1234,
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
      await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/Cannot set per-job cgroup limits \(fail-closed\): memory\.max EACCES/);
      expect(spawns).toBe(0);
      expect(removedCount).toBe(1);

      failRequired = false;
      const ok = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(ok.exitCode).toBe(0);
      expect(spawns).toBe(1);
      expect(logs.some(l => l.includes('cgroup cpu setLimits failed'))).toBe(true);
    } finally {
      await srv.stop();
    }
  });

  test('rs-boxd reads its job limits from JOB_* with the bot ranges and refuses malformed values by name', () => {
    const MiB = 1024 * 1024;
    expect(boxdLimitsFromEnv({}, ['memory', 'pids', 'cpu']))
      .toEqual({ memoryBytes: 1024 * MiB, pids: 256, cpu: { quotaUs: 100_000, periodUs: 100_000 } });
    expect(boxdLimitsFromEnv({}, ['memory', 'pids'])).toEqual({ memoryBytes: 1024 * MiB, pids: 256 });
    // An empty value (Environment=JOB_MEMORY_MB=) takes the default, as the bot does.
    expect(boxdLimitsFromEnv({ JOB_MEMORY_MB: '', JOB_PIDS: ' ' }, ['memory', 'pids'])).toEqual({ memoryBytes: 1024 * MiB, pids: 256 });
    expect(boxdLimitsFromEnv({ JOB_MEMORY_MB: '2048', JOB_PIDS: '512', JOB_CPU_PERCENT: '50' }, ['memory', 'pids', 'cpu']))
      .toEqual({ memoryBytes: 2048 * MiB, pids: 512, cpu: { quotaUs: 50_000, periodUs: 100_000 } });

    const malformed: Array<[string, string]> = [
      ['JOB_MEMORY_MB', '2G'], ['JOB_MEMORY_MB', '0'], ['JOB_MEMORY_MB', '1e9'], ['JOB_MEMORY_MB', '63'], ['JOB_MEMORY_MB', '1024.5'],
      ['JOB_PIDS', '256 x'], ['JOB_PIDS', '15'], ['JOB_PIDS', '32769'],
      ['JOB_CPU_PERCENT', 'all'], ['JOB_CPU_PERCENT', '4'], ['JOB_CPU_PERCENT', '6401'],
    ];
    for (const [name, value] of malformed) {
      let message = '';
      try {
        boxdLimitsFromEnv({ [name]: value }, ['memory', 'pids', 'cpu']);
      } catch (err) {
        message = (err as Error).message;
      }
      // Only the variable and its range: the configured value is never echoed.
      expect(message).toMatch(new RegExp(`^${name} must be an? (?:integer|number) from \\d+ to \\d+$`));
    }
  });

  test('rs-boxd job limits are a ceiling: a client can only lower them, and malformed limits are refused', async () => {
    const dir = makeTmpDir('boxd-ceiling-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');
    const applied: JobLimits[] = [];
    let spawns = 0;
    const sub: JobCgroup = {
      path: join(dir, 'cg', 'sub'),
      controllers: ['memory', 'pids', 'cpu'],
      setLimits: lim => { applied.push(lim); return { ok: true }; },
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => ({ ok: true }),
    };
    const parent: JobCgroup = { ...sub, path: join(dir, 'cg'), setLimits: () => ({ ok: true }), createJobCgroup: () => ({ ok: true, value: sub }) };
    const GiB = 1024 * 1024 * 1024;
    const ceiling: JobLimits = { memoryBytes: GiB, pids: 256, cpu: { quotaUs: 100_000, periodUs: 100_000 } };
    const sock = join(dir, 'ceiling.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: dir,
      cgroup: parent,
      defaultLimits: ceiling,
      log: () => {},
      spawn: (() => {
        spawns++;
        return {
          pid: 4321,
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
    // The limits rs-boxd applies for one request, merged from its setLimits calls.
    const limitsFor = async (limits: unknown): Promise<JobLimits> => {
      applied.length = 0;
      const res = await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000, ...(limits === undefined ? {} : { limits: limits as JobLimits }) });
      expect(res.exitCode).toBe(0);
      return Object.assign({}, ...applied) as JobLimits;
    };
    try {
      expect(await limitsFor(undefined)).toEqual(ceiling);
      expect(await limitsFor({})).toEqual(ceiling);
      expect(await limitsFor({ memoryBytes: 'max', pids: 'max', cpu: { quotaUs: 'max', periodUs: 100_000 } })).toEqual(ceiling);
      expect(await limitsFor({ memoryBytes: 4 * GiB, pids: 10_000, cpu: { quotaUs: 400_000, periodUs: 100_000 } })).toEqual(ceiling);
      expect(await limitsFor({ memoryBytes: GiB / 4, pids: 64, cpu: { quotaUs: 25_000, periodUs: 50_000 } }))
        .toEqual({ memoryBytes: GiB / 4, pids: 64, cpu: { quotaUs: 25_000, periodUs: 50_000 } });
      // The kernel's cpu.max bounds themselves are accepted.
      expect((await limitsFor({ cpu: { quotaUs: 1_000, periodUs: 1_000_000 } })).cpu).toEqual({ quotaUs: 1_000, periodUs: 1_000_000 });
      expect((await limitsFor({ cpu: { quotaUs: 1_000, periodUs: 1_000 } })).cpu).toEqual({ quotaUs: 1_000, periodUs: 1_000 });

      const spawnsBefore = spawns;
      // A cpu value the kernel rejects for cpu.max (quota under 1000 us, period outside 1000..1000000 us)
      // would leave the job with no cpu.max at all, so it is refused rather than passed on.
      const kernelRejected = [
        { cpu: { quotaUs: 1, periodUs: 1 } },
        { cpu: { quotaUs: 999, periodUs: 100_000 } },
        { cpu: { quotaUs: 50_000, periodUs: 999 } },
        { cpu: { quotaUs: 50_000, periodUs: 1_000_001 } },
        { cpu: { quotaUs: 'max', periodUs: 1_000_001 } },
      ];
      for (const bad of ['x', 7, [], { memoryBytes: -1 }, { pids: 1.5 }, { memoryBytes: '1G' }, { cpu: 'half' }, { cpu: { quotaUs: 50_000, periodUs: 0 } }, ...kernelRejected]) {
        await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000, limits: bad as JobLimits }))
          .rejects.toThrow(/Invalid job limits/);
      }
      expect(spawns).toBe(spawnsBefore);
    } finally {
      await srv.stop();
    }
  });

  test('F-010: recoverable stuckCgroup lockout remains recoverable when uidAdapter is active and pgrep shows all PIDs inside subCgroup', async () => {
    const dir = makeTmpDir('boxd-f010-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    // 1. Trapped PID inside subCgroup with boxUid + spawnSync wired -> recoverable (permanent: false), then recovers once PID clears.
    const sockRec = join(dir, 'rec.sock');
    let stuckAlive = true;
    let escapedPid = false;
    let stuckRemoved = false;
    let subSeq = 0;
    let spawns = 0;
    const makeSub = (id: number): JobCgroup => ({
      path: join(dir, 'cg-f010', `sub-${id}`),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => (id === 1 && stuckAlive ? [77777] : []),
      killAll: () => (id === 1 && stuckAlive ? { ok: false, reason: 'still alive' } : { ok: true }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => { if (id === 1) stuckRemoved = true; return { ok: true }; },
    });
    const parentCg: JobCgroup = {
      path: join(dir, 'cg-f010'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [],
      killAll: () => ({ ok: true }),
      createJobCgroup: () => ({ ok: true, value: makeSub(++subSeq) }),
      remove: () => ({ ok: true }),
    };

    const srv = createBoxdServer({
      socketPath: sockRec,
      tmpBaseDir: join(dir, 'tmp-rec'),
      allowedRoot: dir,
      boxUid: FAKE_BOX_UID,
      boxGid: FAKE_BOX_GID,
      chown: () => {},
      pkillSleepMs: 2,
      cgroup: parentCg,
      spawn: (() => {
        spawns++;
        return {
          pid: 77777,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdin: { write: () => 3, end: () => 0 },
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as unknown as typeof Bun.spawn,
      spawnSync: ((cmd: string[]) => {
        if (cmd[0] === '/usr/bin/pgrep') {
          if (stuckAlive) {
            return {
              exitCode: 0,
              stdout: Buffer.from(escapedPid ? '77777\n88888\n' : '77777\n', 'utf8'),
              stderr: Buffer.from('', 'utf8'),
            } as unknown as ReturnType<typeof Bun.spawnSync>;
          }
          return { exitCode: 1, stdout: Buffer.from(''), stderr: Buffer.from('') } as unknown as ReturnType<typeof Bun.spawnSync>;
        }
        // pkill -KILL -u FAKE_BOX_UID
        return {
          exitCode: stuckAlive || escapedPid ? 0 : 1,
          stderr: Buffer.from('', 'utf8'),
        } as unknown as ReturnType<typeof Bun.spawnSync>;
      }) as unknown as typeof Bun.spawnSync,
    });
    await srv.start();
    try {
      let err1: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sockRec, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        err1 = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(err1?.lockout).toBe(true);
      expect(err1?.permanent).toBe(false);
      expect(stuckRemoved).toBe(false);

      // Once stuck PID clears from subCgroup and pgrep/pkill see clean UID, next job recovers and succeeds.
      stuckAlive = false;
      const okRes = await runBoxdJob(sockRec, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(okRes.exitCode).toBe(0);
      expect(stuckRemoved).toBe(true);
      expect(spawns).toBe(2);
    } finally {
      await srv.stop();
    }

    // 2. When pgrep reports a surviving BOX_USER PID outside subCgroup, lockout must remain permanent: true.
    const sockEsc = join(dir, 'esc.sock');
    let escSubSeq = 0;
    const escSub = (): JobCgroup => ({
      path: join(dir, 'cg-esc', `sub-${++escSubSeq}`),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: true }),
      pids: () => [77777],
      killAll: () => ({ ok: false, reason: 'still alive' }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => ({ ok: true }),
    });
    const srvEsc = createBoxdServer({
      socketPath: sockEsc,
      tmpBaseDir: join(dir, 'tmp-esc'),
      allowedRoot: dir,
      boxUid: FAKE_BOX_UID,
      boxGid: FAKE_BOX_GID,
      chown: () => {},
      pkillSleepMs: 2,
      cgroup: {
        path: join(dir, 'cg-esc'),
        controllers: ['memory', 'pids'],
        setLimits: () => ({ ok: true }),
        addProcess: () => ({ ok: true }),
        pids: () => [],
        killAll: () => ({ ok: true }),
        createJobCgroup: () => ({ ok: true, value: escSub() }),
        remove: () => ({ ok: true }),
      },
      spawn: (() => ({
        pid: 77777,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdin: { write: () => 3, end: () => 0 },
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
      spawnSync: ((cmd: string[]) => {
        if (cmd[0] === '/usr/bin/pgrep') {
          return {
            exitCode: 0,
            stdout: Buffer.from('77777\n88888\n', 'utf8'),
            stderr: Buffer.from('', 'utf8'),
          } as unknown as ReturnType<typeof Bun.spawnSync>;
        }
        return { exitCode: 0, stderr: Buffer.from('', 'utf8') } as unknown as ReturnType<typeof Bun.spawnSync>;
      }) as unknown as typeof Bun.spawnSync,
    });
    await srvEsc.start();
    try {
      let errEsc: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sockEsc, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        errEsc = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(errEsc?.lockout).toBe(true);
      expect(errEsc?.permanent).toBe(true);
    } finally {
      await srvEsc.stop();
    }
  });

  test('F-012: resolvePasswdIds rejects empty, whitespace, non-digit, and zero UID/GID entries fail-closed', () => {
    const dir = makeTmpDir('boxd-f012-');
    const pw = join(dir, 'passwd');
    writeFileSync(pw, [
      'root:x:0:0:root:/root:/bin/bash',
      'emptyuid:x::1006:box:/home/emptyuid:/usr/sbin/nologin',
      'spacegid:x:1005: :box:/home/spacegid:/usr/sbin/nologin',
      'padded:x: 1005 :1006:box:/home/padded:/usr/sbin/nologin',
      'signed:x:+1005:1006:box:/home/signed:/usr/sbin/nologin',
      'zerouid:x:0:1006:box:/home/zerouid:/usr/sbin/nologin',
      'zerogid:x:1005:0:box:/home/zerogid:/usr/sbin/nologin',
      'valid:x:1005:1006:box:/home/valid:/usr/sbin/nologin',
    ].join('\n'));

    expect(resolvePasswdIds('root', pw)).toBeNull();
    expect(resolvePasswdIds('emptyuid', pw)).toBeNull();
    expect(resolvePasswdIds('spacegid', pw)).toBeNull();
    expect(resolvePasswdIds('padded', pw)).toBeNull();
    expect(resolvePasswdIds('signed', pw)).toBeNull();
    expect(resolvePasswdIds('zerouid', pw)).toBeNull();
    expect(resolvePasswdIds('zerogid', pw)).toBeNull();
    expect(resolvePasswdIds('', pw)).toBeNull();
    expect(resolvePasswdIds('valid', pw)).toEqual({ uid: 1005, gid: 1006 });

    expect(() => createBoxdServer({
      socketPath: join(dir, 'bad.sock'),
      tmpBaseDir: join(dir, 'tmp-bad'),
      boxUser: 'emptyuid',
      passwdPath: pw,
    })).toThrow(/fail-closed/i);

    expect(() => createBoxdServer({
      socketPath: join(dir, 'zero.sock'),
      tmpBaseDir: join(dir, 'tmp-zero'),
      boxUser: 'zerouid',
      passwdPath: pw,
    })).toThrow(/fail-closed/i);
  });

  test('F-014: rejects symlinked tmpBaseDir, checks LISTEN_PID, fails closed on socket chmod error, and handles split UTF-8 chunks without unbounded buffering', async () => {
    const dir = makeTmpDir('boxd-f014-');
    const targetDir = join(dir, 'real-target');
    mkdirSync(targetDir, { recursive: true });
    const symTmp = join(dir, 'sym-tmp');
    symlinkSync(targetDir, symTmp, process.platform === 'win32' ? 'junction' : 'dir');

    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    // (a) Symlinked tmpBaseDir and symlinked parent of tmpBaseDir are rejected fail-closed.
    const srvSym = createBoxdServer({
      socketPath: join(dir, 'sym1.sock'),
      tmpBaseDir: symTmp,
      allowedRoot: dir,
    });
    await expect(srvSym.start()).rejects.toThrow(/symlink/i);

    const srvSymChild = createBoxdServer({
      socketPath: join(dir, 'sym2.sock'),
      tmpBaseDir: join(symTmp, 'nested'),
      allowedRoot: dir,
    });
    await expect(srvSymChild.start()).rejects.toThrow(/symlink/i);

    // (b) chmod failure on non-fd socket listen fails closed instead of ignoring.
    const sockChmod = join(dir, 'chmod-fail.sock');
    const srvChmod = createBoxdServer({
      socketPath: sockChmod,
      tmpBaseDir: join(dir, 'tmp-chmod'),
      allowedRoot: dir,
      chmod: () => { throw new Error('EPERM chmod failed'); },
    });
    await expect(srvChmod.start()).rejects.toThrow(/EPERM chmod failed/);
    await srvChmod.stop();

    // (c) LISTEN_FDS === '1' requires LISTEN_PID === String(process.pid).
    expect(resolveListenFd({ LISTEN_FDS: '1', LISTEN_PID: String(process.pid) }, process.pid)).toBe(3);
    expect(resolveListenFd({ LISTEN_FDS: '1' }, process.pid)).toBeUndefined();
    expect(resolveListenFd({ LISTEN_FDS: '1', LISTEN_PID: String(process.pid + 1) }, process.pid)).toBeUndefined();
    expect(resolveListenFd({ LISTEN_FDS: '2', LISTEN_PID: String(process.pid) }, process.pid)).toBeUndefined();

    // (d) Multi-byte UTF-8 character split across chunks decodes intact (no U+FFFD) on both server and client.
    const echoJob = join(dir, 'echo-telemetry.ts');
    writeFileSync(echoJob, 'console.log(process.env.TELEMETRY ?? "");\n');
    const sockUtf8 = join(dir, 'utf8.sock');
    const srvUtf8 = createBoxdServer({
      socketPath: sockUtf8,
      tmpBaseDir: join(dir, 'tmp-utf8'),
      allowedRoot: dir,
    });
    await srvUtf8.start();
    try {
      const { connect } = await import('node:net');
      // Split a 4-byte emoji inside a JSON run request across two socket writes.
      const fullPayload = Buffer.from(
        `${JSON.stringify({
          type: 'run',
          file: echoJob,
          cwd: dir,
          env: { TELEMETRY: 'hi-😀-end' },
          timeoutMs: 5_000,
        })}\n`,
        'utf8',
      );
      const splitAt = fullPayload.indexOf(Buffer.from('😀', 'utf8')) + 2;

      const resText = await new Promise<string>((resolveConn, rejectConn) => {
        const c = connect(sockUtf8);
        c.on('connect', () => {
          c.write(fullPayload.subarray(0, splitAt));
          setTimeout(() => {
            c.write(fullPayload.subarray(splitAt));
          }, 15);
        });
        let out = '';
        c.on('data', d => { out += d.toString('utf8'); });
        c.on('close', () => resolveConn(out));
        c.on('error', rejectConn);
      });
      const resultMsg = resText
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { type: string; stdout?: string })
        .find(m => m.type === 'result');
      expect(resultMsg?.stdout?.trim()).toBe('hi-😀-end');
    } finally {
      await srvUtf8.stop();
    }

    // Client socket reader decodes a 4-byte UTF-8 character split across two server chunks.
    const sockClientUtf8 = join(dir, 'client-utf8.sock');
    const fakeClientSrv = createServer(socket => {
      socket.once('data', () => {
        const msg = Buffer.from(
          `${JSON.stringify({
            type: 'result',
            exitCode: 0,
            stdout: 'hi 😀!',
            stderr: '',
            stdoutDropped: 0,
            stderrDropped: 0,
            timedOut: false,
            aborted: false,
            durationMs: 1,
          })}\n`,
          'utf8',
        );
        const emojiIdx = msg.indexOf(Buffer.from('😀', 'utf8'));
        socket.write(msg.subarray(0, emojiIdx + 2));
        setTimeout(() => {
          socket.write(msg.subarray(emojiIdx + 2));
        }, 15);
      });
    });
    await new Promise<void>(r => fakeClientSrv.listen(sockClientUtf8, r));
    try {
      const res = await runBoxdJob(sockClientUtf8, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      expect(res.stdout).toBe('hi 😀!');
    } finally {
      await new Promise<void>(r => fakeClientSrv.close(() => r()));
    }
  });

  test('H1: swapping tmpBaseDir to a symlink after start fails closed without deleting target', async () => {
    const dir = makeTmpDir('boxd-h1-');
    const tmpBase = join(dir, 'tmp');
    const victim = join(dir, 'victim');
    mkdirSync(tmpBase, { recursive: true });
    mkdirSync(victim, { recursive: true });
    const sentinel = join(victim, 'keep.txt');
    writeFileSync(sentinel, 'do-not-delete');

    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');
    const sock = join(dir, 'h1.sock');
    const srv = createBoxdServer({ socketPath: sock, tmpBaseDir: tmpBase, allowedRoot: dir });
    await srv.start();
    try {
      // Swap tmpBaseDir to a symlink pointing at victim after start().
      rmSync(tmpBase, { recursive: true, force: true });
      symlinkSync(victim, tmpBase, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/symlink/i);
      expect(existsSync(sentinel)).toBe(true);
    } finally {
      await srv.stop();
    }
  });

  test('H2: concurrent stop() calls await the same shutdown drain', async () => {
    const dir = makeTmpDir('boxd-h2-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');
    const sock = join(dir, 'h2.sock');
    let releaseExit!: (code: number) => void;
    let spawnStarted!: () => void;
    const spawnStartedPromise = new Promise<void>(r => { spawnStarted = r; });
    let exitedResolved = false;

    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: dir,
      shutdownGraceMs: 200,
      spawn: (() => {
        spawnStarted();
        return {
          pid: 99100,
          exitCode: null,
          exited: new Promise<number>(r => { releaseExit = r; }),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {
            setTimeout(() => {
              exitedResolved = true;
              releaseExit(143);
            }, 60);
          },
        };
      }) as unknown as typeof Bun.spawn,
    });
    await srv.start();
    const runPromise = runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }).catch(() => null);
    await spawnStartedPromise;

    let stop1Done = false;
    let stop2Done = false;
    const p1 = srv.stop().then(() => { stop1Done = true; expect(exitedResolved).toBe(true); });
    const p2 = srv.stop().then(() => { stop2Done = true; expect(exitedResolved).toBe(true); });
    expect(stop1Done).toBe(false);
    expect(stop2Done).toBe(false);
    await Promise.all([p1, p2, runPromise]);
    expect(stop1Done).toBe(true);
    expect(stop2Done).toBe(true);
  });

  test('H3: validates and forwards --preload in handleRun and buildBoxdChildCommand', async () => {
    const dir = makeTmpDir('boxd-h3-');
    const outside = makeTmpDir('boxd-h3-out-');
    const jobFile = join(dir, 'ok.ts');
    const preloadOk = join(dir, 'preload.ts');
    const preloadOut = join(outside, 'evil.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');
    writeFileSync(preloadOk, '// preload\n');
    writeFileSync(preloadOut, '// evil\n');

    expect(buildBoxdChildCommand({ bunPath: '/usr/local/bin/bun', file: '/app/job.ts', preload: '/app/preload.ts' }))
      .toEqual(['/usr/local/bin/bun', '--smol', '--no-env-file', '--preload', '/app/preload.ts', '/app/job.ts']);

    const capturedCmds: string[][] = [];
    const sock = join(dir, 'h3.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: dir,
      spawn: ((cmd: string[]) => {
        capturedCmds.push(cmd);
        return {
          pid: 99101,
          exitCode: 0,
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => {},
        };
      }) as unknown as typeof Bun.spawn,
    });
    await srv.start();
    try {
      await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000, preload: 'relative.ts' }))
        .rejects.toThrow(/Invalid preload path/i);
      await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000, preload: preloadOut }))
        .rejects.toThrow(/escapes allowed root/i);
      expect(capturedCmds).toEqual([]);

      await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000, preload: preloadOk });
      expect(capturedCmds.length).toBe(1);
      expect(capturedCmds[0]).toContain('--preload');
      expect(capturedCmds[0]).toContain(preloadOk);
    } finally {
      await srv.stop();
    }
  });

  test('M1: rejects concurrent jobs when boxUid is set without boxUser, and re-checks passwd-resolved uid against getuid', async () => {
    const dir = makeTmpDir('boxd-m1-');
    if (typeof process.getuid === 'function' && process.getuid() > 0) {
      const pw = join(dir, 'passwd-self');
      writeFileSync(pw, `selfuser:x:${process.getuid()}:${FAKE_BOX_GID}:self:/tmp:/bin/sh\n`);
      expect(() => createBoxdServer({
        socketPath: join(dir, 'self.sock'),
        tmpBaseDir: join(dir, 'tmp-self'),
        boxUser: 'selfuser',
        passwdPath: pw,
      })).toThrow(/fail-closed/i);
    }

    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');
    let releaseFirst!: (code: number) => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>(r => { firstStarted = r; });
    const sock = join(dir, 'm1.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp-m1'),
      allowedRoot: dir,
      boxUid: FAKE_BOX_UID,
      boxGid: FAKE_BOX_GID,
      chown: () => {},
      spawn: (() => {
        firstStarted();
        return {
          pid: 99102,
          exitCode: null,
          exited: new Promise<number>(r => { releaseFirst = r; }),
          stdout: new ReadableStream({ start(c) { c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          kill: () => releaseFirst(143),
        };
      }) as unknown as typeof Bun.spawn,
      spawnSync: (() => ({ exitCode: 1, stderr: Buffer.from('', 'utf8') })) as unknown as typeof Bun.spawnSync,
    });
    await srv.start();
    try {
      const job1 = runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      await firstStartedPromise;
      await expect(runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }))
        .rejects.toThrow(/A job is already active for box user/);
      releaseFirst(0);
      await job1;
    } finally {
      await srv.stop();
    }
  });

  test('M3 & L3: admission failure cancels pipes, uses pid in sub-cgroup name, matches supervise permanence, and aborts before run write', async () => {
    const dir = makeTmpDir('boxd-m3-');
    const jobFile = join(dir, 'ok.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');

    // M3: killAll fails with empty pids -> permanent: true (matching supervise.ts); sub-cgroup name includes process.pid.
    const cgNames: string[] = [];
    let stdoutCancelled = false;
    let stderrCancelled = false;
    const subEmptyKillFail: JobCgroup = {
      path: join(dir, 'cg-m3', 'sub'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: false, reason: 'EACCES' }),
      pids: () => [],
      readPidsResult: () => ({ ok: true, value: [] }),
      killAll: () => ({ ok: false, reason: 'kill failed' }),
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => ({ ok: true }),
    };
    const sock = join(dir, 'm3.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp-m3'),
      allowedRoot: dir,
      cgroup: {
        path: join(dir, 'cg-m3'),
        controllers: ['memory', 'pids'],
        setLimits: () => ({ ok: true }),
        addProcess: () => ({ ok: true }),
        pids: () => [],
        killAll: () => ({ ok: true }),
        createJobCgroup: name => { cgNames.push(name); return { ok: true, value: subEmptyKillFail }; },
        remove: () => ({ ok: true }),
      },
      spawn: (() => ({
        pid: 99103,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdin: { end: () => {}, destroy: () => {} },
        stdout: { cancel: () => { stdoutCancelled = true; return Promise.resolve(); } },
        stderr: { cancel: () => { stderrCancelled = true; return Promise.resolve(); } },
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    await srv.start();
    try {
      let caught: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        caught = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(caught?.lockout).toBe(true);
      expect(caught?.permanent).toBe(true);
      expect(stdoutCancelled).toBe(true);
      expect(stderrCancelled).toBe(true);
      expect(cgNames[0]).toMatch(new RegExp(`^boxd-${process.pid}-\\d+$`));
    } finally {
      await srv.stop();
    }

    // L3: aborting synchronously after runBoxdJob starts (before socket connect) sends no {"type":"run"}.
    let sawRun = false;
    const sockAbort = join(dir, 'l3-abort.sock');
    const fakeSrv = createServer(s => {
      s.on('data', d => {
        if (d.toString('utf8').includes('"type":"run"')) sawRun = true;
      });
    });
    await new Promise<void>(r => fakeSrv.listen(sockAbort, r));
    try {
      const ac = new AbortController();
      const p = runBoxdJob(sockAbort, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 }, ac.signal);
      ac.abort('cancelled');
      const res = await p;
      await Bun.sleep(20);
      expect(res.aborted).toBe(true);
      expect(sawRun).toBe(false);
    } finally {
      await new Promise<void>(r => fakeSrv.close(() => r()));
    }
  });

  test('admission failure cleanup prefers and awaits subCgroup.killAllAsync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'boxd-async-kill-'));
    const jobFile = join(dir, 'job.ts');
    writeFileSync(jobFile, 'console.log("ok");\n');
    let syncCalls = 0;
    let asyncStarted = false;
    let asyncFinished = false;
    const subCg: JobCgroup = {
      path: join(dir, 'cg-async', 'sub'),
      controllers: ['memory', 'pids'],
      setLimits: () => ({ ok: true }),
      addProcess: () => ({ ok: false, reason: 'EACCES' }),
      pids: () => [],
      readPidsResult: () => ({ ok: true, value: [] }),
      killAll: () => { syncCalls++; return { ok: true }; },
      killAllAsync: async () => {
        asyncStarted = true;
        await Bun.sleep(10);
        asyncFinished = true;
        return { ok: false, reason: 'async kill failed' };
      },
      createJobCgroup: () => ({ ok: false, reason: 'nested' }),
      remove: () => ({ ok: true }),
    };
    const sock = join(dir, 'async.sock');
    const srv = createBoxdServer({
      socketPath: sock,
      tmpBaseDir: join(dir, 'tmp'),
      allowedRoot: dir,
      cgroup: {
        path: join(dir, 'cg-async'),
        controllers: ['memory', 'pids'],
        setLimits: () => ({ ok: true }),
        addProcess: () => ({ ok: true }),
        pids: () => [],
        killAll: () => ({ ok: true }),
        createJobCgroup: () => ({ ok: true, value: subCg }),
        remove: () => ({ ok: true }),
      },
      spawn: (() => ({
        pid: 99104,
        exitCode: 0,
        exited: Promise.resolve(0),
        stdin: { end: () => {}, destroy: () => {} },
        stdout: { cancel: () => Promise.resolve() },
        stderr: { cancel: () => Promise.resolve() },
        kill: () => {},
      })) as unknown as typeof Bun.spawn,
    });
    await srv.start();
    try {
      let caught: (Error & { lockout?: boolean; permanent?: boolean }) | undefined;
      try {
        await runBoxdJob(sock, { file: jobFile, cwd: dir, env: {}, timeoutMs: 5_000 });
      } catch (e) {
        caught = e as Error & { lockout?: boolean; permanent?: boolean };
      }
      expect(asyncStarted).toBe(true);
      expect(asyncFinished).toBe(true);
      expect(syncCalls).toBe(0);
      expect(caught?.lockout).toBe(true);
      expect(caught?.permanent).toBe(true);
    } finally {
      await srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
