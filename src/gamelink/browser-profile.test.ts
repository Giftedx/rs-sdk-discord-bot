import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'puppeteer';
import { SHM_MIN_FREE_BYTES, createPidAlive, createProfileDir, isRetryableRmCode, launchBrowserWithProfile, sweepStaleProfiles } from './browser-profile';
import type { BrowserLaunchOpts } from './game-tab';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'prof-test-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('uses the shm root when it exists; dispose removes the directory', () => {
  const p = createProfileDir({ shmRoot: dir, tmpRoot: join(dir, 'nope') });
  expect(p.onTmpfs).toBe(true);
  expect(p.path.startsWith(join(dir, `rs-chrome-${process.pid}-`))).toBe(true);
  writeFileSync(join(p.path, 'Cookies'), 'x');
  if (process.platform !== 'win32') expect(statSync(p.path).mode & 0o777).toBe(0o700);
  p.dispose();
  expect(existsSync(p.path)).toBe(false);
  p.dispose();
});

test('falls back to the temp root when there is no shm root', () => {
  const p = createProfileDir({ shmRoot: join(dir, 'no-shm'), tmpRoot: dir });
  expect(p.onTmpfs).toBe(false);
  expect(p.path.startsWith(join(dir, 'rs-chrome-'))).toBe(true);
  p.dispose();
});

test('two profiles are different directories', () => {
  const a = createProfileDir({ shmRoot: dir });
  const b = createProfileDir({ shmRoot: dir });
  expect(a.path).not.toBe(b.path);
  a.dispose();
  b.dispose();
});

test('launchBrowserWithProfile passes the profile and removes it on close', async () => {
  let seen: BrowserLaunchOpts | null = null;
  let closed = false;
  const fake = { close: async () => { closed = true; } } as unknown as Browser;
  const pb = await launchBrowserWithProfile({ executablePath: '/x' }, { shmRoot: dir, launch: async o => { seen = o; return fake; } });
  expect(seen!).toEqual({ executablePath: '/x', userDataDir: pb.profile.path });
  expect(existsSync(pb.profile.path)).toBe(true);
  await pb.close();
  expect(closed).toBe(true);
  expect(existsSync(pb.profile.path)).toBe(false);
});

test('a failed launch removes the profile', async () => {
  let path = '';
  const launch = async (o: BrowserLaunchOpts): Promise<Browser> => { path = o.userDataDir!; throw new Error('no chrome'); };
  await expect(launchBrowserWithProfile({}, { shmRoot: dir, launch })).rejects.toThrow('no chrome');
  expect(path).not.toBe('');
  expect(existsSync(path)).toBe(false);
});

test('onGone fires when the browser disconnects, but not after close', async () => {
  const { EventEmitter } = await import('node:events');
  const make = () => Object.assign(new EventEmitter(), {
    close: async function (this: InstanceType<typeof EventEmitter>) { this.emit('disconnected'); },
  }) as unknown as Browser;
  const crashed = await launchBrowserWithProfile({}, { shmRoot: dir, launch: async () => make() });
  let gone = 0;
  crashed.onGone(() => { gone++; });
  (crashed.browser as unknown as InstanceType<typeof EventEmitter>).emit('disconnected');
  expect(gone).toBe(1);
  await crashed.close();
  expect(gone).toBe(1);

  const stopped = await launchBrowserWithProfile({}, { shmRoot: dir, launch: async () => make() });
  let stoppedGone = 0;
  stopped.onGone(() => { stoppedGone++; });
  await stopped.close();
  expect(stoppedGone).toBe(0);
});

test('close() falls back to SIGKILL after closeTimeoutMs and disposes profile', async () => {
  const killed: string[] = [];
  const fake = {
    close: () => new Promise<void>(() => {}),
    process: () => ({ kill: (sig: string) => { killed.push(sig); return true; } }),
  } as unknown as Browser;
  const pb = await launchBrowserWithProfile({}, { shmRoot: dir, launch: async () => fake, closeTimeoutMs: 30 });
  expect(existsSync(pb.profile.path)).toBe(true);
  await pb.close();
  expect(killed).toEqual(['SIGKILL']);
  expect(existsSync(pb.profile.path)).toBe(false);
});

test('sweepStaleProfiles skips live PIDs, removes dead PIDs and legacy dirs, and skips symlinks', () => {
  const liveDir = join(dir, 'rs-chrome-11111-abc');
  const deadDir = join(dir, 'rs-chrome-22222-def');
  const legacyDir = join(dir, 'rs-chrome-legacy');
  const targetDir = join(dir, 'other-target');
  const linkPath = join(dir, 'rs-chrome-33333-link');
  mkdirSync(liveDir);
  mkdirSync(deadDir);
  mkdirSync(legacyDir);
  mkdirSync(targetDir);
  try {
    symlinkSync(targetDir, linkPath, 'dir');
  } catch {
    // Symlink creation on Windows may require elevated privileges; skip symlink assertion if unsupported.
  }
  const removed = sweepStaleProfiles([dir], null, pid => pid === 11111);
  expect(removed).toBe(2);
  expect(existsSync(liveDir)).toBe(true);
  expect(existsSync(deadDir)).toBe(false);
  expect(existsSync(legacyDir)).toBe(false);
  expect(existsSync(targetDir)).toBe(true);
});

test('close() is memoized and waits briefly for browser.process() exit after SIGKILL', async () => {
  const { EventEmitter } = await import('node:events');
  let closeCalls = 0;
  let procExited = false;
  const fakeProc = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: () => {
      setTimeout(() => {
        procExited = true;
        fakeProc.exitCode = 0;
        fakeProc.emit('exit', 0);
      }, 20);
      return true;
    },
  });
  const fake = {
    close: () => { closeCalls++; return new Promise<void>(() => {}); },
    process: () => fakeProc,
  } as unknown as Browser;
  const pb = await launchBrowserWithProfile({}, { shmRoot: dir, launch: async () => fake, closeTimeoutMs: 20, killWaitMs: 300 });
  await Promise.all([pb.close(), pb.close()]);
  expect(closeCalls).toBe(1);
  expect(procExited).toBe(true);
  expect(existsSync(pb.profile.path)).toBe(false);
});

test('createPidAlive checks /proc/<pid>/cmdline and EPERM on Linux', () => {
  const bunAlive = createPidAlive({ platform: 'linux', kill: () => {}, readCmdline: () => 'bun\0src/gamelink/main.ts\0' });
  expect(bunAlive(10)).toBe(true);
  const otherAlive = createPidAlive({ platform: 'linux', kill: () => {}, readCmdline: () => '/usr/bin/python3\0' });
  expect(otherAlive(10)).toBe(false);
  const epermLinux = createPidAlive({ platform: 'linux', kill: () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); } });
  expect(epermLinux(10)).toBe(false);
  const epermWin = createPidAlive({ platform: 'win32', kill: () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); } });
  expect(epermWin(10)).toBe(true);
});

test('createProfileDir requires >= 256 MB free on shmRoot else warns and falls back to tmpRoot with 0700', () => {
  const warnings: string[] = [];
  const shmDir = join(dir, 'shm');
  const tmpDir = join(dir, 'tmp');
  mkdirSync(shmDir);
  mkdirSync(tmpDir);

  const low = createProfileDir({
    shmRoot: shmDir,
    tmpRoot: tmpDir,
    statfs: () => ({ bsize: 4096, bavail: Math.floor((SHM_MIN_FREE_BYTES - 4096) / 4096) }),
    warn: line => warnings.push(line),
  });
  expect(low.onTmpfs).toBe(false);
  expect(low.path.startsWith(join(tmpDir, 'rs-chrome-'))).toBe(true);
  if (process.platform !== 'win32') expect(statSync(low.path).mode & 0o777).toBe(0o700);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('256 MB');
  low.dispose();

  const enough = createProfileDir({
    shmRoot: shmDir,
    tmpRoot: tmpDir,
    statfs: () => ({ bsize: 4096, bavail: Math.ceil(SHM_MIN_FREE_BYTES / 4096) }),
    warn: line => warnings.push(line),
  });
  expect(enough.onTmpfs).toBe(true);
  expect(enough.path.startsWith(join(shmDir, 'rs-chrome-'))).toBe(true);
  expect(warnings).toHaveLength(1);
  enough.dispose();
});

test('forceKill immediately sends SIGKILL, waits briefly, and disposes profile even while close() hangs', async () => {
  const { EventEmitter } = await import('node:events');
  const killed: string[] = [];
  let procExited = false;
  const fakeProc = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: (sig: string) => {
      killed.push(sig);
      setTimeout(() => {
        procExited = true;
        fakeProc.exitCode = 0;
        fakeProc.emit('exit', 0);
      }, 15);
      return true;
    },
  });
  const fake = {
    close: () => new Promise<void>(() => {}),
    process: () => fakeProc,
  } as unknown as Browser;
  const pb = await launchBrowserWithProfile({}, { shmRoot: dir, launch: async () => fake, closeTimeoutMs: 10_000, killWaitMs: 300 });
  const hangingClose = pb.close();
  const t0 = Date.now();
  await pb.forceKill!();
  expect(Date.now() - t0).toBeLessThan(400);
  expect(killed).toEqual(['SIGKILL']);
  expect(procExited).toBe(true);
  expect(existsSync(pb.profile.path)).toBe(false);
  void hangingClose;
});

test('L16: isRetryableRmCode retries EACCES on win32 only', () => {
  expect(isRetryableRmCode('ENOTEMPTY', 'linux')).toBe(true);
  expect(isRetryableRmCode('EBUSY', 'linux')).toBe(true);
  expect(isRetryableRmCode('EPERM', 'linux')).toBe(true);
  expect(isRetryableRmCode('EACCES', 'linux')).toBe(false);
  expect(isRetryableRmCode('EACCES', 'win32')).toBe(true);
  expect(isRetryableRmCode('ENOENT', 'win32')).toBe(false);
});
