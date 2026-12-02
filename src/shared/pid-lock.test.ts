import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LockError, acquireLock, createPidAlive, defaultLockDeps, type LockDeps } from './pid-lock';

function fakeLockFs(pid: number, running: number[]) {
  const files = new Map<string, string>();
  const deps: LockDeps = {
    pid,
    alive: p => running.includes(p),
    create(path, text) {
      if (files.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files.set(path, text);
    },
    read(path) {
      const t = files.get(path);
      if (t === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return t;
    },
    remove: path => { files.delete(path); },
  };
  return { files, deps };
}

describe('pid lock file', () => {
  const path = join('data', 'bot.lock');

  test('a second process of the same kind is refused with a message that names the kind, the pid and the lock', () => {
    const fs = fakeLockFs(100, [100, 200]);
    const release = acquireLock(path, fs.deps, 'bot');
    expect(fs.files.get(path)).toBe('100\n');
    expect(() => acquireLock(path, { ...fs.deps, pid: 200 }, 'bot')).toThrow(new LockError(`another bot runs (pid 100, lock ${path})`));
    release();
    expect(fs.files.has(path)).toBe(false);
    acquireLock(path, { ...fs.deps, pid: 200 }, 'bot');
    expect(fs.files.get(path)).toBe('200\n');
  });

  test('takes over a lock whose pid does not run, or that holds no pid', () => {
    const fs = fakeLockFs(300, [300]);
    fs.files.set(path, '100\n');
    acquireLock(path, fs.deps, 'bot');
    expect(fs.files.get(path)).toBe('300\n');
    fs.files.set(path, 'garbage');
    acquireLock(path, fs.deps, 'bot');
    expect(fs.files.get(path)).toBe('300\n');
  });

  test('release is idempotent and never removes a lock that another process took over', () => {
    const fs = fakeLockFs(100, [100]);
    const release = acquireLock(path, fs.deps, 'bot');
    fs.files.set(path, '999\n');
    release();
    release();
    expect(fs.files.get(path)).toBe('999\n');
  });

  test('works on a real directory with the default runtime, and reclaims a stale lock without leftovers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pid-lock-'));
    try {
      const p = join(dir, 'bot.lock');
      const release = acquireLock(p, defaultLockDeps({}, 'bot'), 'bot');
      expect(readFileSync(p, 'utf8')).toBe(`${process.pid}\n`);
      const other: LockDeps = { ...defaultLockDeps({}, 'bot'), pid: process.pid + 1, alive: pid => pid === process.pid };
      expect(() => acquireLock(p, other, 'bot')).toThrow(/another bot runs/);
      release();
      expect(existsSync(p)).toBe(false);

      writeFileSync(p, '99999999\n');
      const release2 = acquireLock(p, defaultLockDeps({}, 'bot'), 'bot');
      expect(existsSync(`${p}.reclaim`)).toBe(false);
      release2();
      expect(existsSync(p)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reclaim() removes a stale .reclaim directory, and names the kind when another process holds it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pid-lock-reclaim-'));
    try {
      const p = join(dir, 'bot.lock');
      const reclaimDir = `${p}.reclaim`;
      mkdirSync(reclaimDir);
      const old = new Date(Date.now() - 20_000);
      utimesSync(reclaimDir, old, old);
      writeFileSync(p, '99999999\n');
      const release = acquireLock(p, defaultLockDeps({}, 'bot'), 'bot');
      expect(existsSync(reclaimDir)).toBe(false);
      release();

      writeFileSync(p, '99999999\n');
      mkdirSync(reclaimDir);
      expect(() => acquireLock(p, defaultLockDeps({}, 'bot'), 'bot')).toThrow(new LockError(`another bot is taking the lock ${p}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createPidAlive checks /proc/<pid>/cmdline on Linux and treats EPERM as a process of another user', () => {
    expect(createPidAlive({ platform: 'linux', kill: () => {}, readCmdline: () => 'bun\0src/bot/main.ts\0' })(10)).toBe(true);
    expect(createPidAlive({ platform: 'linux', kill: () => {}, readCmdline: () => '/usr/local/bin/gamelink\0' })(10)).toBe(true);
    expect(createPidAlive({ platform: 'linux', kill: () => {}, readCmdline: () => '/bin/sleep\x00100\x00' })(10)).toBe(false);
    const enoent = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    expect(createPidAlive({ platform: 'linux', kill: () => {}, readCmdline: enoent })(10)).toBe(false);
    const eperm = () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); };
    expect(createPidAlive({ platform: 'linux', kill: eperm })(10)).toBe(false);
    expect(createPidAlive({ platform: 'win32', kill: eperm })(10)).toBe(true);
    const esrch = () => { throw Object.assign(new Error('esrch'), { code: 'ESRCH' }); };
    expect(createPidAlive({ platform: 'linux', kill: esrch })(10)).toBe(false);
  });
});
