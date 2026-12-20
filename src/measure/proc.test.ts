import { expect, test } from 'bun:test';
import type { Subprocess } from 'bun';
import { chmodSync, copyFileSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browserCompanions,
  cleanExePath,
  clockTicksPerSecond,
  computeSampleDelta,
  findCompanions,
  parseChildPids,
  parseCpuTicks,
  parseMeminfoKb,
  parsePssKb,
  parseStartTime,
  processTree,
  readMeminfoKb,
  readProcInfo,
  readTreesPss,
  sampleTree,
  sampleTrees,
} from './proc';

test('parsePssKb reads the Pss line', () => {
  expect(parsePssKb('Rss:  2000 kB\nPss:             1234 kB\nPss_Anon: 5 kB\n')).toBe(1234);
});
test('parseCpuTicks handles spaces and brackets and includes cutime+cstime (fields 16-17)', () => {
  const stat = '123 (Web Content (x)) S 1 1 1 0 -1 4194560 100 0 0 0 250 50 30 20 20 0 5 0 100 0 0';
  expect(parseCpuTicks(stat)).toBe(350);
});
test('parseChildPids reads a list, filters NaN/invalid entries, and handles an empty file', () => {
  expect(parseChildPids('12 34 56 \n')).toEqual([12, 34, 56]);
  expect(parseChildPids('12 bad 0 -5 34 NaN\n')).toEqual([12, 34]);
  expect(parseChildPids('')).toEqual([]);
});
test('computeSampleDelta counts new live children spawned during windowMs', () => {
  const before = new Map([[10, { ticks: 100, start: 1 }]]);
  const after = new Map([
    [10, { ticks: 140, start: 1 }],
    [11, { ticks: 25, start: 500 }],
  ]);
  expect(computeSampleDelta(before, after)).toEqual({ deltaTicks: 65, cpuProcesses: 2 });
});
// A stat line: the fields after ')' start at field 3. utime=14, stime=15, cutime=16, cstime=17, starttime=22.
function statLine(pid: number, utime: number, stime: number, cutime: number, cstime: number, start: number): string {
  return `${pid} (proc) S 1 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} ${cutime} ${cstime} 20 0 1 0 ${start}`;
}
const cpuReading = (stat: string) => ({ ticks: parseCpuTicks(stat), start: parseStartTime(stat) });

test('computeSampleDelta counts only the in-window ticks of a child that a tree member reaps inside the window', () => {
  // Before the window the parent has used 100 ticks and the child 1000.
  const before = new Map([
    [10, cpuReading(statLine(10, 80, 20, 0, 0, 1))],
    [11, cpuReading(statLine(11, 900, 100, 0, 0, 5))],
  ]);
  // In the window the parent uses 10 ticks and the child 5, then the child
  // exits. The parent reaps it, so the child's 1005 lifetime ticks move into
  // the parent's cutime and cstime.
  const after = new Map([[10, cpuReading(statLine(10, 88, 22, 905, 100, 1))]]);
  expect(computeSampleDelta(before, after).deltaTicks).toBe(15);
});

test('computeSampleDelta takes nothing off for a tree root that ended or a process that left the tree and still runs', () => {
  const before = new Map([
    [1, { ticks: 500, start: 1 }],  // tree root: ends in the window, reaped outside the tree
    [2, { ticks: 100, start: 2 }],  // stays in the tree
    [3, { ticks: 300, start: 3 }],  // double-forked out of the tree, still runs
  ]);
  const after = new Map([[2, { ticks: 140, start: 2 }]]);
  const stillRunning = (pid: number, start: number) => pid === 3 && start === 3;
  expect(computeSampleDelta(before, after, { roots: [1], stillRunning })).toEqual({ deltaTicks: 40, cpuProcesses: 1 });
});

test('computeSampleDelta without roots treats a tree root that ended as reaped inside the tree', () => {
  const before = new Map([
    [1, { ticks: 500, start: 1 }],  // tree root: ends in the window, reaped outside the tree
    [2, { ticks: 100, start: 2 }],
  ]);
  const after = new Map([[2, { ticks: 700, start: 2 }]]);
  expect(computeSampleDelta(before, after)).toEqual({ deltaTicks: 100, cpuProcesses: 1 });
  expect(computeSampleDelta(before, after, { roots: [1] })).toEqual({ deltaTicks: 600, cpuProcesses: 1 });
});

test('computeSampleDelta overcounts by the pre-window ticks of a root nested in another root\'s tree', () => {
  const before = new Map([
    [1, { ticks: 100, start: 1 }],  // tree root
    [2, { ticks: 50, start: 2 }],   // its child, also passed as a root: ends in the window
  ]);
  // In the window the root uses 10 ticks and the child 5; the root reaps the child, so the
  // child's 55 lifetime ticks move into the root's cutime and cstime.
  const after = new Map([[1, { ticks: 165, start: 1 }]]);
  expect(computeSampleDelta(before, after, { roots: [1] })).toEqual({ deltaTicks: 15, cpuProcesses: 1 });
  // Exempting the nested root keeps its 50 pre-window ticks in the delta: pass disjoint trees.
  expect(computeSampleDelta(before, after, { roots: [1, 2] })).toEqual({ deltaTicks: 65, cpuProcesses: 1 });
});

// A shell burns CPU with `yes` for about 1 s: `timeout` kills and reaps it, and the
// shell reaps `timeout`. The window starts about 0.9 s in and lasts 0.5 s, so at
// most about 0.1 s of the burn falls inside it. One `yes` cannot use more than one
// core in the window. `timeout`, not the shell, ends `yes`, so a slow shell that
// gets root.kill() before then leaves no `yes` burning a core after the test.
test.skipIf(process.platform !== 'linux')('sampleTrees does not count CPU that a reaped child used before the window', async () => {
  const root = Bun.spawn(['bash', '-c', 'timeout 1 yes > /dev/null; sleep 3'], { stdout: 'ignore', stderr: 'ignore' });
  try {
    await Bun.sleep(900);
    const sample = await sampleTrees([root.pid], 500);
    expect(sample.cpuPercentOfOneCore).toBeLessThan(150);
  } finally {
    root.kill();
    await root.exited;
  }
}, 10_000);

test('cleanExePath strips trailing (deleted) suffix', () => {
  expect(cleanExePath('/opt/chrome/chrome (deleted)')).toBe('/opt/chrome/chrome');
  expect(cleanExePath('/opt/chrome/chrome')).toBe('/opt/chrome/chrome');
});
test('processTree walks children with an injected reader', () => {
  const files: Record<string, string> = {
    '/proc/1/task/1/children': '2 3', '/proc/2/task/2/children': '4',
    '/proc/3/task/3/children': '', '/proc/4/task/4/children': '',
  };
  expect(processTree(1, p => files[p] ?? '').sort()).toEqual([1, 2, 3, 4]);
});
// Chromium starts some helpers from a launcher thread: the kernel lists them
// in that thread's children file, not in the main thread's file.
test('processTree reads the children file of every thread', () => {
  const files: Record<string, string> = {
    '/proc/1/task/1/children': '2', '/proc/1/task/7/children': '3',
    '/proc/2/task/2/children': '', '/proc/3/task/3/children': '',
  };
  const tasks: Record<number, number[]> = { 1: [1, 7] };
  expect(processTree(1, p => files[p] ?? '', pid => tasks[pid] ?? [pid]).sort()).toEqual([1, 2, 3]);
});
test('findCompanions picks programs from the browser directory that started with it, outside the tree', () => {
  const dir = '/home/u/.cache/puppeteer/chrome/linux-1/chrome-linux64';
  const browser = { pid: 10, argv0: `${dir}/chrome`, startTicks: 1000 };
  const all = [
    browser,
    { pid: 11, argv0: `${dir}/chrome`, startTicks: 1001 },                    // in the tree
    { pid: 12, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 1002 },   // companion
    { pid: 13, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 1003 },   // companion
    { pid: 14, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 999 },    // started before the browser
    { pid: 15, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 2000 },   // started too late
    { pid: 16, argv0: '/usr/bin/dbus-daemon', startTicks: 1002 },              // other directory
  ];
  expect(findCompanions(browser, all, new Set([10, 11]), 500)).toEqual([12, 13]);
});

test('findCompanions does not match unrelated processes in shared system bin directories', () => {
  const browser = { pid: 10, argv0: '/usr/bin/chromium', startTicks: 1000 };
  const all = [
    browser,
    { pid: 12, argv0: '/usr/bin/chrome_crashpad_handler', startTicks: 1002 },
    { pid: 13, argv0: '/usr/bin/chromium-sandbox', startTicks: 1003 },
    { pid: 14, argv0: '/usr/bin/python3', startTicks: 1002 },
    { pid: 15, argv0: '/usr/bin/bash', startTicks: 1004 },
  ];
  expect(findCompanions(browser, all, new Set([10]), 500)).toEqual([12, 13]);
});

// With rs-gamelink@ every guild's gamelink launches its own browser from the
// same Chrome directory under the same user, often within a few seconds.
test('findCompanions leaves out a sibling browser of another gamelink and that browser\'s own crashpad', () => {
  const dir = '/opt/rs-chrome/chrome-linux64';
  const alpha = { pid: 100, argv0: `${dir}/chrome`, startTicks: 10_000 };
  const all = [
    alpha,
    { pid: 101, argv0: `${dir}/chrome`, startTicks: 10_002 },                    // alpha zygote (in the tree)
    { pid: 150, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 10_003 },   // alpha crashpad (companion)
    { pid: 200, argv0: `${dir}/chrome`, startTicks: 10_120 },                    // beta browser, 1.2 s later
    { pid: 201, argv0: `${dir}/chrome`, startTicks: 10_122 },                    // beta zygote
    { pid: 250, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 10_123 },   // beta crashpad
  ];
  expect(findCompanions(alpha, all, new Set([100, 101]), 500)).toEqual([150]);
});

// systemd starts every rs-gamelink@ instance together, and each instance runs in its own cgroup.
// A sibling browser can start in the same clock tick as this one, or just before it so that its
// crashpad and renderers start inside this browser's window.
test('findCompanions tells a sibling gamelink\'s browser processes apart by cgroup when they start in the same tick or just before', () => {
  const dir = '/opt/rs-chrome/chrome-linux64';
  const alphaCg = '0::/system.slice/system-rs\\x2dgamelink.slice/rs-gamelink@alpha.service\n';
  const betaCg = '0::/system.slice/system-rs\\x2dgamelink.slice/rs-gamelink@beta.service\n';
  const alpha = { pid: 100, argv0: `${dir}/chrome`, startTicks: 10_000 };
  const tree = new Set([100, 101]);
  const alphaOwn = [
    alpha,
    { pid: 101, argv0: `${dir}/chrome`, startTicks: 10_002 },                    // alpha zygote (in the tree)
    { pid: 150, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 10_003 },   // alpha crashpad (companion)
  ];
  const cgroups: Record<number, string> = { 100: alphaCg, 101: alphaCg, 150: alphaCg };
  const cgroupOf = (pid: number) => cgroups[pid] ?? '';

  // Beta started 0.1 s before alpha; its crashpad and renderers start inside alpha's window.
  const before = [
    { pid: 200, argv0: `${dir}/chrome`, startTicks: 9_990 },                     // beta browser
    { pid: 250, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 10_001 },   // beta crashpad
    { pid: 201, argv0: `${dir}/chrome`, startTicks: 10_050 },                    // beta renderer
    { pid: 202, argv0: `${dir}/chrome`, startTicks: 10_052 },                    // beta renderer
  ];
  for (const p of before) cgroups[p.pid] = betaCg;
  expect(findCompanions(alpha, [...alphaOwn, ...before], tree, 500, cgroupOf)).toEqual([150]);

  // Gamma started in the same clock tick as alpha.
  const sameTick = [
    { pid: 300, argv0: `${dir}/chrome`, startTicks: 10_000 },                    // gamma browser
    { pid: 350, argv0: `${dir}/chrome_crashpad_handler`, startTicks: 10_004 },   // gamma crashpad
  ];
  for (const p of sameTick) cgroups[p.pid] = '0::/system.slice/system-rs\\x2dgamelink.slice/rs-gamelink@gamma.service\n';
  expect(findCompanions(alpha, [...alphaOwn, ...sameTick], tree, 500, cgroupOf)).toEqual([150]);
});

// Copies of sleep stand in for the browser and its crashpad handler. The test
// process starts the crashpad stand-ins, so they sit outside the browser tree
// like a double-forked chrome_crashpad_handler.
test.skipIf(process.platform !== 'linux')('browserCompanions and readTreesPss leave out a sibling browser started 1 s later from the same directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-companions-'));
  const procs: Subprocess[] = [];
  try {
    // The stand-ins are the Bun binary that runs this test, under the browser's file names: it is
    // always there and, unlike a multicall coreutils (uutils on Ubuntu 26.04, busybox), does not
    // pick its behaviour from its file name. /proc/<pid>/exe, which findCompanions reads, names the
    // link that was executed. A hard link costs nothing; a copy is the fallback across file systems.
    const bunBin = process.execPath;
    for (const name of ['chrome', 'chrome_crashpad_handler']) {
      const target = join(dir, name);
      try { linkSync(bunBin, target); } catch { copyFileSync(bunBin, target); chmodSync(target, 0o755); }
    }
    const start = (name: string) => {
      const p = Bun.spawn([join(dir, name), '-e', 'setTimeout(() => {}, 30_000)'], { stdout: 'ignore', stderr: 'ignore' });
      procs.push(p);
      return p;
    };
    const alpha = start('chrome');
    const alphaCrashpad = start('chrome_crashpad_handler');
    await Bun.sleep(1_000);
    start('chrome');                   // the browser of a sibling gamelink
    start('chrome_crashpad_handler');  // and its crashpad
    await Bun.sleep(100);
    for (const p of procs) {
      expect(p.exitCode, `stand-in ${readProcInfo(p.pid)?.argv0 ?? p.pid} ended early`).toBeNull();
    }
    expect(readProcInfo(alpha.pid)?.argv0).toBe(join(dir, 'chrome'));

    const companions = browserCompanions(alpha.pid);
    expect(companions).toEqual([alphaCrashpad.pid]);
    expect(readTreesPss([alpha.pid, ...companions]).processes).toBe(2);
  } finally {
    for (const p of procs) p.kill();
    await Promise.all(procs.map(p => p.exited));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseMeminfoKb escapes regex metacharacters in key', () => {
  const meminfo = 'MemXTotal: 1000 kB\nMem.Total: 2048 kB\n';
  expect(parseMeminfoKb(meminfo, 'Mem.Total')).toBe(2048);
  expect(() => parseMeminfoKb('MemXTotal: 1000 kB\n', 'Mem.Total')).toThrow(/meminfo has no Mem\.Total line/);
});

test('parseStartTime validates finite starttime', () => {
  const valid = '123 (node) S 1 1 1 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 5 0 12345 0 0';
  expect(parseStartTime(valid)).toBe(12345);
  expect(() => parseStartTime('123 (node) S 1 2 3')).toThrow(/starttime/);
  expect(() => parseStartTime('123 (node) S 1 1 1 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 5 0 NaN 0 0')).toThrow(/starttime/);
});

test('F-016: clockTicksPerSecond returns a positive integer and caches across calls', () => {
  const first = clockTicksPerSecond();
  const second = clockTicksPerSecond();
  expect(Number.isInteger(first)).toBe(true);
  expect(first).toBeGreaterThan(0);
  expect(second).toBe(first);
});

test('F-016: computeSampleDelta handles PID reuse and non-monotonic tick clamping', () => {
  const before = new Map([
    [10, { ticks: 200, start: 100 }],
    [11, { ticks: 500, start: 200 }],
  ]);
  const after = new Map([
    // Same start, slightly lower ticks -> clamped to 0
    [10, { ticks: 195, start: 100 }],
    // Reused PID (different starttime) -> counts new 30 ticks AND subtracts reaped old child's 500 ticks
    [11, { ticks: 30, start: 999 }],
  ]);
  expect(computeSampleDelta(before, after)).toEqual({ deltaTicks: 0, cpuProcesses: 2 });
  // When the old PID 11 was a root reaped outside the tree, its 500 pre-window ticks are not subtracted.
  expect(computeSampleDelta(before, after, { roots: [11] })).toEqual({ deltaTicks: 30, cpuProcesses: 2 });
  // When parent 10 reaps old child 11 (absorbing 500 pre-window ticks) and a new child reuses PID 11 (30 ticks), delta is 30.
  const afterWithReap = new Map([
    [10, { ticks: 700, start: 100 }],
    [11, { ticks: 30, start: 999 }],
  ]);
  expect(computeSampleDelta(before, afterWithReap)).toEqual({ deltaTicks: 30, cpuProcesses: 2 });
});

test('F-016: readProcInfo returns null for nonexistent PID and Linux-only helpers enforce platform or read /proc', async () => {
  expect(readProcInfo(999_999_999)).toBeNull();

  if (process.platform !== 'linux') {
    expect(() => browserCompanions(process.pid)).toThrow(/Linux only/);
    expect(() => readTreesPss([process.pid])).toThrow(/Linux only/);
    expect(() => readMeminfoKb()).toThrow(/Linux only/);
    await expect(sampleTrees([process.pid], 5)).rejects.toThrow(/Linux only/);
    await expect(sampleTree(process.pid, 5)).rejects.toThrow(/Linux only/);
    return;
  }

  const info = readProcInfo(process.pid);
  expect(info).not.toBeNull();
  expect(info!.pid).toBe(process.pid);
  expect(info!.startTicks).toBeGreaterThanOrEqual(0);

  expect(Array.isArray(browserCompanions(process.pid))).toBe(true);
  expect(browserCompanions(999_999_999)).toEqual([]);

  const pss = readTreesPss([process.pid]);
  expect(pss.processes).toBeGreaterThanOrEqual(1);
  expect(pss.pssMb).toBeGreaterThanOrEqual(0);
  expect(readTreesPss([999_999_999])).toEqual({ pssMb: 0, processes: 0 });

  const sample = await sampleTrees([process.pid], 15);
  expect(sample.processes).toBeGreaterThanOrEqual(1);
  expect(sample.cpuProcesses).toBeGreaterThanOrEqual(1);
  expect(sample.processesAtStart).toBeGreaterThanOrEqual(1);
  expect(sample.pssMb).toBeGreaterThanOrEqual(0);
  expect(sample.cpuPercentOfOneCore).toBeGreaterThanOrEqual(0);
  expect(sample.windowMs).toBeGreaterThanOrEqual(5);

  const single = await sampleTree(process.pid, 10);
  expect(single.processes).toBeGreaterThanOrEqual(1);

  const mem = readMeminfoKb();
  expect(mem.memTotalKb).toBeGreaterThan(0);
  expect(mem.memAvailableKb).toBeGreaterThanOrEqual(0);
});
