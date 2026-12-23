import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLimitedJobCgroup, detectOwnCgroup, prepareJobCgroup, type JobCgroup } from './cgroup';

let dir: string;
let root: string;
let selfCgroupFile: string;
const UNIT = '/system.slice/rs-bot.service';

function fakeTree(controllers = 'cpuset cpu io memory pids', procs = '100\n101\n') {
  const own = join(root, UNIT);
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'cgroup.controllers'), controllers);
  writeFileSync(join(own, 'cgroup.subtree_control'), '');
  writeFileSync(join(own, 'cgroup.procs'), procs);
  writeFileSync(selfCgroupFile, `0::${UNIT}\n`);
  return own;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cg-test-'));
  root = join(dir, 'cgroup');
  selfCgroupFile = join(dir, 'self-cgroup');
  mkdirSync(root);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('no /proc/self/cgroup: unavailable', () => {
  expect(detectOwnCgroup({ root, selfCgroupFile: join(dir, 'missing') }).ok).toBe(false);
});

test('a cgroup v1 file: unavailable', () => {
  writeFileSync(selfCgroupFile, '12:memory:/user.slice\n');
  expect(detectOwnCgroup({ root, selfCgroupFile }).ok).toBe(false);
});

test('the root cgroup and a path with .. are unavailable', () => {
  writeFileSync(selfCgroupFile, '0::/\n');
  expect(detectOwnCgroup({ root, selfCgroupFile }).ok).toBe(false);
  writeFileSync(selfCgroupFile, '0::/a/../../etc\n');
  expect(detectOwnCgroup({ root, selfCgroupFile }).ok).toBe(false);
});

test('a path with no cgroup directory: unavailable', () => {
  writeFileSync(selfCgroupFile, `0::${UNIT}\n`);
  expect(detectOwnCgroup({ root, selfCgroupFile }).ok).toBe(false);
});

test('detects the own cgroup, also after the move into main', () => {
  const own = fakeTree();
  expect(detectOwnCgroup({ root, selfCgroupFile })).toEqual({ ok: true, value: own });
  writeFileSync(selfCgroupFile, `0::${UNIT}/main\n`);
  expect(detectOwnCgroup({ root, selfCgroupFile })).toEqual({ ok: true, value: own });
});

test('no memory or pids controller: unavailable with the reason', () => {
  fakeTree('cpu io');
  const r = prepareJobCgroup({ root, selfCgroupFile });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.reason).toContain('memory, pids');
});

test('prepare moves the bot into main, enables controllers and makes jobs', () => {
  const own = fakeTree();
  // The fake parent keeps its pids, so the loop repeats; the kernel empties it on each move.
  const r = prepareJobCgroup({ root, selfCgroupFile });
  if (!r.ok) throw new Error(r.reason);
  expect(r.value.path).toBe(join(own, 'jobs'));
  expect(r.value.controllers).toEqual(['memory', 'pids', 'cpu']);
  // The fake file keeps the last write only; the kernel takes one pid for each write.
  expect(readFileSync(join(own, 'main', 'cgroup.procs'), 'utf8')).toBe('101');
  expect(readFileSync(join(own, 'cgroup.subtree_control'), 'utf8')).toBe('+memory +pids +cpu');
});

test('controllers that are on already are not enabled again', () => {
  const own = fakeTree('memory pids cpu', '');
  writeFileSync(join(own, 'cgroup.subtree_control'), 'memory pids');
  const r = prepareJobCgroup({ root, selfCgroupFile });
  if (!r.ok) throw new Error(r.reason);
  expect(readFileSync(join(own, 'cgroup.subtree_control'), 'utf8')).toBe('+cpu');
});

test('no cpu controller: limits without cpu still work, cpu.max is refused', () => {
  const own = fakeTree('memory pids', '');
  const r = prepareJobCgroup({ root, selfCgroupFile });
  if (!r.ok) throw new Error(r.reason);
  expect(readFileSync(join(own, 'cgroup.subtree_control'), 'utf8')).toBe('+memory +pids');
  expect(r.value.setLimits({ memoryBytes: 1024, pids: 64 })).toEqual({ ok: true });
  expect(r.value.setLimits({ cpu: { quotaUs: 50_000, periodUs: 100_000 } }).ok).toBe(false);
});

test('setLimits, addProcess, pids', () => {
  fakeTree();
  const r = prepareJobCgroup({ root, selfCgroupFile });
  if (!r.ok) throw new Error(r.reason);
  const jobs = r.value;
  expect(jobs.setLimits({ memoryBytes: 512 * 1024 * 1024, pids: 128, cpu: { quotaUs: 50_000, periodUs: 100_000 } })).toEqual({ ok: true });
  expect(readFileSync(join(jobs.path, 'memory.max'), 'utf8')).toBe('536870912');
  expect(readFileSync(join(jobs.path, 'pids.max'), 'utf8')).toBe('128');
  expect(readFileSync(join(jobs.path, 'cpu.max'), 'utf8')).toBe('50000 100000');
  expect(jobs.setLimits({ memoryBytes: 'max' })).toEqual({ ok: true });
  expect(readFileSync(join(jobs.path, 'memory.max'), 'utf8')).toBe('max');
  expect(existsSync(join(jobs.path, 'memory.swap.max'))).toBe(false);
  writeFileSync(join(jobs.path, 'memory.swap.max'), 'max');
  expect(jobs.setLimits({ memoryBytes: 1024 })).toEqual({ ok: true });
  expect(readFileSync(join(jobs.path, 'memory.swap.max'), 'utf8')).toBe('0');
  expect(jobs.setLimits({ memoryBytes: 'max' })).toEqual({ ok: true });
  expect(readFileSync(join(jobs.path, 'memory.swap.max'), 'utf8')).toBe('max');
  expect(jobs.addProcess(4242)).toEqual({ ok: true });
  expect(jobs.pids()).toEqual([4242]);
  expect(jobs.addProcess(0).ok).toBe(false);
  expect(jobs.addProcess(1.5).ok).toBe(false);
});

test('killAll writes cgroup.kill when it exists and polls pids until reaped', () => {
  fakeTree();
  let sleepCalls = 0;
  let procsPath = '';
  const r = prepareJobCgroup({
    root,
    selfCgroupFile,
    kill: () => { throw new Error('not used'); },
    sleepSync: () => {
      sleepCalls++;
      if (procsPath) writeFileSync(procsPath, '');
    },
  });
  if (!r.ok) throw new Error(r.reason);
  procsPath = join(r.value.path, 'cgroup.procs');
  writeFileSync(join(r.value.path, 'cgroup.kill'), '');
  writeFileSync(procsPath, '1234\n');
  expect(r.value.killAll()).toEqual({ ok: true });
  expect(readFileSync(join(r.value.path, 'cgroup.kill'), 'utf8')).toBe('1');
  expect(sleepCalls).toBe(1);

  // Fails if processes remain in cgroup.procs after reap polls.
  writeFileSync(procsPath, '5678\n');
  const r2 = prepareJobCgroup({
    root,
    selfCgroupFile,
    kill: () => { throw new Error('not used'); },
    sleepSync: () => {},
  });
  if (!r2.ok) throw new Error(r2.reason);
  const kr = r2.value.killAll();
  expect(kr.ok).toBe(false);
  if (!kr.ok) expect(kr.reason).toContain('5678');
});

test('killAll without cgroup.kill signals each process', () => {
  fakeTree();
  const killed: number[] = [];
  let procsPath = '';
  const r = prepareJobCgroup({
    root, selfCgroupFile,
    kill: pid => {
      killed.push(pid);
      const left = readFileSync(procsPath, 'utf8').split(/\s+/).filter(Boolean).map(Number).filter(p => p !== pid);
      writeFileSync(procsPath, left.join('\n'));
      if (pid === 8) throw new Error('ESRCH');
    },
  });
  if (!r.ok) throw new Error(r.reason);
  procsPath = join(r.value.path, 'cgroup.procs');
  writeFileSync(procsPath, '7\n8\n9\n');
  expect(r.value.killAll()).toEqual({ ok: true });
  expect(killed).toEqual([7, 8, 9]);
});

test('a write that fails is unavailable, not a throw', () => {
  fakeTree();
  const r = prepareJobCgroup({ root, selfCgroupFile });
  if (!r.ok) throw new Error(r.reason);
  mkdirSync(join(r.value.path, 'pids.max'));
  const w = r.value.setLimits({ pids: 10 });
  expect(w.ok).toBe(false);
  if (!w.ok) expect(w.reason).toContain('pids.max');
});

test('a subtree that cannot be written is unavailable', () => {
  const own = fakeTree();
  rmSync(join(own, 'cgroup.subtree_control'));
  mkdirSync(join(own, 'cgroup.subtree_control'));
  expect(prepareJobCgroup({ root, selfCgroupFile }).ok).toBe(false);
});

test('treats /main without a parent subtree as root cgroup and surfaces non-ESRCH kill errors', () => {
  fakeTree();
  writeFileSync(selfCgroupFile, '0::/main\n');
  const rootAttempt = prepareJobCgroup({ root, selfCgroupFile });
  expect(rootAttempt.ok).toBe(false);

  fakeTree();
  const killed: number[] = [];
  const r = prepareJobCgroup({
    root, selfCgroupFile,
    kill: pid => {
      killed.push(pid);
      if (pid === 42) throw new Error('EPERM');
    },
  });
  if (!r.ok) throw new Error(r.reason);
  writeFileSync(join(r.value.path, 'cgroup.procs'), '42\n43\n');
  const kr = r.value.killAll();
  expect(kr.ok).toBe(false);
  expect(killed).toEqual([42, 43]);
});

test('setLimits applies remaining limits when memory.swap.max fails, and killAll fails if pids remain', () => {
  fakeTree();
  const r = prepareJobCgroup({ root, selfCgroupFile, kill: () => {} });
  if (!r.ok) throw new Error(r.reason);
  const jobs = r.value;
  mkdirSync(join(jobs.path, 'memory.swap.max'));
  const res = jobs.setLimits({ memoryBytes: 1024, pids: 64, cpu: { quotaUs: 25_000, periodUs: 100_000 } });
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.reason).toContain('memory.swap.max');
  expect(readFileSync(join(jobs.path, 'memory.max'), 'utf8')).toBe('1024');
  expect(readFileSync(join(jobs.path, 'pids.max'), 'utf8')).toBe('64');
  expect(readFileSync(join(jobs.path, 'cpu.max'), 'utf8')).toBe('25000 100000');

  writeFileSync(join(jobs.path, 'cgroup.procs'), '99\n');
  const kr = jobs.killAll();
  expect(kr.ok).toBe(false);
  if (!kr.ok) expect(kr.reason).toContain('99');
});

test('prepareJobCgroup falls back to required controllers when enabling cpu fails', () => {
  const own = fakeTree('memory pids cpu', '');
  const writes: string[] = [];
  const writeFile = (path: string, data: string) => {
    if (path.endsWith('cgroup.subtree_control')) {
      writes.push(data);
      if (data.includes('+cpu')) throw Object.assign(new Error('EOPNOTSUPP'), { code: 'EOPNOTSUPP' });
    }
    writeFileSync(path, data);
  };
  const r = prepareJobCgroup({ root, selfCgroupFile, writeFile });
  if (!r.ok) throw new Error(r.reason);
  expect(writes).toEqual(['+memory +pids +cpu', '+memory +pids']);
  expect(r.value.controllers).toEqual(['memory', 'pids']);
  expect(readFileSync(join(own, 'cgroup.subtree_control'), 'utf8')).toBe('+memory +pids');
  expect(r.value.setLimits({ memoryBytes: 1024, pids: 64 })).toEqual({ ok: true });
  expect(r.value.setLimits({ cpu: { quotaUs: 50_000, periodUs: 100_000 } }).ok).toBe(false);

  // When memory and pids are already enabled and only +cpu fails, no rewrite is needed.
  writeFileSync(join(own, 'cgroup.subtree_control'), 'memory pids');
  const writes2: string[] = [];
  const r2 = prepareJobCgroup({
    root,
    selfCgroupFile,
    writeFile: (path, data) => {
      if (path.endsWith('cgroup.subtree_control')) {
        writes2.push(data);
        if (data.includes('+cpu')) throw new Error('EOPNOTSUPP');
      }
      writeFileSync(path, data);
    },
  });
  if (!r2.ok) throw new Error(r2.reason);
  expect(writes2).toEqual(['+cpu']);
  expect(r2.value.controllers).toEqual(['memory', 'pids']);
  expect(readFileSync(join(own, 'cgroup.subtree_control'), 'utf8')).toBe('memory pids');
});

test('setLimits returns all errors joined when multiple limits fail', () => {
  fakeTree('memory pids', '');
  const r = prepareJobCgroup({ root, selfCgroupFile });
  if (!r.ok) throw new Error(r.reason);
  const jobs = r.value;
  mkdirSync(join(jobs.path, 'memory.max'));
  mkdirSync(join(jobs.path, 'pids.max'));
  const res = jobs.setLimits({ memoryBytes: 1024, pids: 32, cpu: { quotaUs: 10_000, periodUs: 100_000 } });
  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.reason).toContain('memory.max');
    expect(res.reason).toContain('pids.max');
    expect(res.reason).toContain('cpu controller is not delegated');
  }
});

test('createJobCgroup creates isolated sub-cgroup, supports remove, and fallback killAll handles reap delay and EPERM', () => {
  fakeTree();
  let procsClearedOnReap = false;
  let subProcsPath = '';
  let sleepCalls = 0;
  const r = prepareJobCgroup({
    root,
    selfCgroupFile,
    kill: pid => {
      if (pid === 77) {
        // Simulate kernel reap delay: still present right after kill, gone during reap poll.
        return;
      }
      if (pid === 88) {
        const err = new Error('EPERM') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
    },
    sleepSync: () => {
      sleepCalls++;
      if (!procsClearedOnReap && subProcsPath) {
        procsClearedOnReap = true;
        writeFileSync(subProcsPath, '');
      }
    },
  });
  if (!r.ok) throw new Error(r.reason);
  const jobs = r.value;
  writeFileSync(join(jobs.path, 'cgroup.subtree_control'), '');
  const sub = jobs.createJobCgroup('job-1');
  if (!sub.ok) throw new Error(sub.reason);
  expect(sub.value.path).toBe(join(jobs.path, 'job-1'));
  expect(jobs.createJobCgroup('../escape').ok).toBe(false);

  subProcsPath = join(sub.value.path, 'cgroup.procs');
  writeFileSync(subProcsPath, '77\n');
  // Cannot remove while a process is still present.
  expect(sub.value.remove().ok).toBe(false);
  expect(sub.value.killAll()).toEqual({ ok: true });
  expect(sleepCalls).toBeGreaterThan(0);
  expect(sub.value.remove()).toEqual({ ok: true });
  expect(existsSync(sub.value.path)).toBe(false);

  // EPERM reports clear error message for cross-UID processes.
  const sub2 = jobs.createJobCgroup('job-2');
  if (!sub2.ok) throw new Error(sub2.reason);
  subProcsPath = join(sub2.value.path, 'cgroup.procs');
  writeFileSync(subProcsPath, '88\n');
  const kr = sub2.value.killAll();
  expect(kr.ok).toBe(false);
  if (!kr.ok) expect(kr.reason).toContain('EPERM');
});

test('F-020: createLimitedJobCgroup enforces required limits fail-closed with cleanup and treats cpu failure as warning', () => {
  let removed = 0;
  let failRequired = true;
  const cpuWarns: string[] = [];
  const sub: JobCgroup = {
    path: '/tmp/cg/job-1',
    controllers: ['memory', 'pids'],
    setLimits: lim => {
      if (lim.memoryBytes !== undefined || lim.pids !== undefined) {
        return failRequired ? { ok: false, reason: 'memory.max EACCES' } : { ok: true };
      }
      if (lim.cpu !== undefined) {
        return { ok: false, reason: 'cpu unavailable' };
      }
      return { ok: true };
    },
    addProcess: () => ({ ok: true }),
    pids: () => [],
    killAll: () => ({ ok: true }),
    createJobCgroup: () => ({ ok: false, reason: 'nested' }),
    remove: () => { removed++; return { ok: true }; },
  };
  const parent: JobCgroup = {
    path: '/tmp/cg',
    controllers: ['memory', 'pids'],
    setLimits: () => ({ ok: true }),
    addProcess: () => ({ ok: true }),
    pids: () => [],
    killAll: () => ({ ok: true }),
    createJobCgroup: () => ({ ok: true, value: sub }),
    remove: () => ({ ok: true }),
  };

  const failRes = createLimitedJobCgroup(
    parent,
    'job-1',
    { memoryBytes: 1024, pids: 16, cpu: { quotaUs: 50_000, periodUs: 100_000 } },
    r => cpuWarns.push(r),
  );
  expect(failRes.ok).toBe(false);
  if (!failRes.ok) expect(failRes.reason).toContain('Cannot set per-job cgroup limits (fail-closed): memory.max EACCES');
  expect(removed).toBe(1);
  expect(cpuWarns).toEqual([]);

  failRequired = false;
  const okRes = createLimitedJobCgroup(
    parent,
    'job-2',
    { memoryBytes: 1024, pids: 16, cpu: { quotaUs: 50_000, periodUs: 100_000 } },
    r => cpuWarns.push(r),
  );
  expect(okRes.ok).toBe(true);
  expect(cpuWarns).toEqual(['cpu unavailable']);
});

test('M2: readPidsResult distinguishes ENOENT from real read errors and fails closed in killAll/remove', () => {
  fakeTree();
  let failCode: string | null = null;
  const r = prepareJobCgroup({
    root,
    selfCgroupFile,
    readFile: (path, enc) => {
      if (failCode && path.endsWith('jobs\\cgroup.procs') || (failCode && path.endsWith('jobs/cgroup.procs'))) {
        throw Object.assign(new Error(`injected ${failCode}`), { code: failCode });
      }
      return readFileSync(path, enc);
    },
    kill: () => {},
  });
  if (!r.ok) throw new Error(r.reason);
  const jobs = r.value;

  // ENOENT returns ok empty array.
  failCode = 'ENOENT';
  expect(jobs.readPidsResult!()).toEqual({ ok: true, value: [] });
  expect(jobs.pids()).toEqual([]);

  // EACCES fails closed in readPidsResult, killAll, and remove.
  failCode = 'EACCES';
  const readErr = jobs.readPidsResult!();
  expect(readErr.ok).toBe(false);
  if (!readErr.ok) expect(readErr.reason).toContain('EACCES');
  expect(jobs.killAll().ok).toBe(false);
  expect(jobs.remove().ok).toBe(false);

  // cgroup.kill branch also fails closed when readPidsResult fails with EIO.
  writeFileSync(join(jobs.path, 'cgroup.kill'), '');
  failCode = 'EIO';
  const kr = jobs.killAll();
  expect(kr.ok).toBe(false);
  if (!kr.ok) expect(kr.reason).toContain('EIO');
});

test('killAllAsync uses sleepAsync on cgroup.kill path and fails on remaining PIDs or read errors', async () => {
  fakeTree();
  let syncCalls = 0;
  const asyncDelays: number[] = [];
  let procsPath = '';
  const r = prepareJobCgroup({
    root,
    selfCgroupFile,
    kill: () => { throw new Error('not used'); },
    sleepSync: () => { syncCalls++; },
    sleepAsync: async ms => {
      asyncDelays.push(ms);
      if (procsPath) writeFileSync(procsPath, '');
    },
  });
  if (!r.ok) throw new Error(r.reason);
  procsPath = join(r.value.path, 'cgroup.procs');
  writeFileSync(join(r.value.path, 'cgroup.kill'), '');
  writeFileSync(procsPath, '1234\n');
  expect(await r.value.killAllAsync!()).toEqual({ ok: true });
  expect(readFileSync(join(r.value.path, 'cgroup.kill'), 'utf8')).toBe('1');
  expect(syncCalls).toBe(0);
  expect(asyncDelays).toEqual([25]);

  // A PID that stays for the whole wait (3 s) returns ok: false naming the PID.
  const stuckDelays: number[] = [];
  const r2 = prepareJobCgroup({
    root,
    selfCgroupFile,
    kill: () => { throw new Error('not used'); },
    sleepSync: () => { syncCalls++; },
    sleepAsync: async ms => { stuckDelays.push(ms); },
  });
  if (!r2.ok) throw new Error(r2.reason);
  writeFileSync(procsPath, '5678\n');
  const kr = await r2.value.killAllAsync!();
  expect(kr.ok).toBe(false);
  if (!kr.ok) expect(kr.reason).toContain('5678');
  expect(syncCalls).toBe(0);
  expect(stuckDelays).toEqual(Array(120).fill(25));

  // Write failure returns ok: false without sleeping.
  const writeFailDelays: number[] = [];
  const r3 = prepareJobCgroup({
    root,
    selfCgroupFile,
    writeFile: (path, data) => {
      if (path.endsWith('cgroup.kill')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      writeFileSync(path, data);
    },
    sleepAsync: async ms => { writeFailDelays.push(ms); },
  });
  if (!r3.ok) throw new Error(r3.reason);
  const wkr = await r3.value.killAllAsync!();
  expect(wkr.ok).toBe(false);
  if (!wkr.ok) expect(wkr.reason).toContain('cgroup.kill');
  expect(writeFailDelays).toEqual([]);

  // Read failure during cgroup.kill fails closed.
  const r4 = prepareJobCgroup({
    root,
    selfCgroupFile,
    readFile: (path, enc) => {
      if (path.endsWith('jobs\\cgroup.procs') || path.endsWith('jobs/cgroup.procs')) {
        throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
      }
      return readFileSync(path, enc);
    },
    sleepAsync: async () => {},
  });
  if (!r4.ok) throw new Error(r4.reason);
  const rkr = await r4.value.killAllAsync!();
  expect(rkr.ok).toBe(false);
  if (!rkr.ok) expect(rkr.reason).toContain('EIO');
});

test('killAllAsync fallback PID-kill path handles reap delay, EPERM, remaining PIDs, and createJobCgroup inheritance', async () => {
  fakeTree();
  let syncCalls = 0;
  let asyncCalls = 0;
  let cleared = false;
  let subProcsPath = '';
  const killed: number[] = [];
  const r = prepareJobCgroup({
    root,
    selfCgroupFile,
    kill: pid => {
      killed.push(pid);
      if (pid === 88) {
        const err = new Error('EPERM') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      if (pid === 91) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    },
    sleepSync: () => { syncCalls++; },
    sleepAsync: async () => {
      asyncCalls++;
      if (!cleared && subProcsPath) {
        cleared = true;
        writeFileSync(subProcsPath, '');
      }
    },
  });
  if (!r.ok) throw new Error(r.reason);
  const jobs = r.value;
  writeFileSync(join(jobs.path, 'cgroup.subtree_control'), '');

  // createJobCgroup inherits sleepAsync instead of falling back to sleepSync.
  const sub = jobs.createJobCgroup('async-job-1');
  if (!sub.ok) throw new Error(sub.reason);
  subProcsPath = join(sub.value.path, 'cgroup.procs');
  writeFileSync(subProcsPath, '77\n91\n');
  expect(await sub.value.killAllAsync!()).toEqual({ ok: true });
  expect(killed).toEqual([77, 91]);
  expect(syncCalls).toBe(0);
  expect(asyncCalls).toBe(1);

  // EPERM reports clear error on inherited sub-cgroup.
  const sub2 = jobs.createJobCgroup('async-job-2');
  if (!sub2.ok) throw new Error(sub2.reason);
  subProcsPath = join(sub2.value.path, 'cgroup.procs');
  writeFileSync(subProcsPath, '88\n');
  const epermRes = await sub2.value.killAllAsync!();
  expect(epermRes.ok).toBe(false);
  if (!epermRes.ok) expect(epermRes.reason).toContain('EPERM');
  expect(syncCalls).toBe(0);

  // Remaining PIDs after fallback reap polls fail with PID in reason.
  const sub3 = jobs.createJobCgroup('async-job-3');
  if (!sub3.ok) throw new Error(sub3.reason);
  subProcsPath = join(sub3.value.path, 'cgroup.procs');
  writeFileSync(subProcsPath, '99\n');
  const remRes = await sub3.value.killAllAsync!();
  expect(remRes.ok).toBe(false);
  if (!remRes.ok) expect(remRes.reason).toContain('99');
  expect(syncCalls).toBe(0);
});
