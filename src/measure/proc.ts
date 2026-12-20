// Linux /proc readers for the RAM and CPU of a process tree.
// The parsers are pure. processTree, sampleTree and readMeminfoKb read /proc and work on Linux only.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

export interface Sample {
  pssMb: number;                // sum of Pss at the end of the window
  cpuPercentOfOneCore: number;  // 100 = one core busy for the whole window
  processes: number;            // processes in the tree at the end of the window (the Pss count)
  cpuProcesses: number;         // processes in the tree at the end of the window with a readable stat, new ones included (the CPU count)
  processesAtStart: number;
  pssUnreadable: number;        // end processes without a readable smaps_rollup (ended or no access)
  windowMs: number;             // measured length of the window
}

export function parsePssKb(smapsRollup: string): number {
  const m = /^Pss:\s+(\d+)\s+kB/m.exec(smapsRollup);
  if (!m) throw new Error('smaps_rollup has no Pss line');
  return Number(m[1]);
}

// Fields after the last ')' start at field 3 (state). utime and stime are fields 14 and 15.
function statFields(stat: string): string[] {
  const close = stat.lastIndexOf(')');
  if (close < 0) throw new Error('stat has no process name');
  return stat.slice(close + 1).trim().split(/\s+/);
}

export function parseCpuTicks(stat: string): number {
  const f = statFields(stat);
  const utime = Number(f[14 - 3]);
  const stime = Number(f[15 - 3]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) throw new Error('stat has no utime or stime');
  const cutime = Number(f[16 - 3]);
  const cstime = Number(f[17 - 3]);
  const childTicks = (Number.isFinite(cutime) ? cutime : 0) + (Number.isFinite(cstime) ? cstime : 0);
  return utime + stime + childTicks;
}

// Field 22 (starttime) tells a reused PID from the process that had it before.
export function parseStartTime(stat: string): number {
  const start = Number(statFields(stat)[22 - 3]);
  if (!Number.isFinite(start)) throw new Error('stat has no starttime');
  return start;
}

export function parseChildPids(childrenFile: string): number[] {
  return childrenFile
    .split(/\s+/)
    .filter(s => s !== '')
    .map(Number)
    .filter(n => Number.isInteger(n) && n > 0);
}

export function parseMeminfoKb(meminfo: string, key: string): number {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${escaped}:\\s+(\\d+)\\s+kB`, 'm').exec(meminfo);
  if (!m) throw new Error(`meminfo has no ${key} line`);
  return Number(m[1]);
}

const readProcFile = (p: string): string => {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
};

function listProcTasks(pid: number): number[] {
  try { return readdirSync(`/proc/${pid}/task`).map(Number); } catch { return []; }
}

// The kernel lists a child in the children file of the thread that forked it,
// so the walk reads the file of every thread. With an injected reader and no
// task lister, each process has one thread with its own PID.
export function processTree(
  rootPid: number,
  readFile: (p: string) => string = readProcFile,
  listTasks: (pid: number) => number[] = readFile === readProcFile ? listProcTasks : pid => [pid],
): number[] {
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const tid of listTasks(pid)) {
      for (const child of parseChildPids(readFile(`/proc/${pid}/task/${tid}/children`))) {
        if (!seen.has(child)) { seen.add(child); queue.push(child); }
      }
    }
  }
  return [...seen];
}

function requireLinux(what: string): void {
  if (process.platform !== 'linux') throw new Error(`${what} reads /proc and works on Linux only (this is ${process.platform})`);
}

let cachedClockTicks: number | null = null;
export function clockTicksPerSecond(): number {
  if (cachedClockTicks !== null) return cachedClockTicks;
  let ticks = 100;
  try {
    const r = Bun.spawnSync(['getconf', 'CLK_TCK']);
    const n = Number(r.stdout.toString().trim());
    if (r.exitCode === 0 && Number.isInteger(n) && n > 0) ticks = n;
  } catch { /* keep the Linux default */ }
  cachedClockTicks = ticks;
  return ticks;
}

export interface CpuReading { ticks: number; start: number; }

export interface SampleDeltaOptions {
  // The tree roots. A process outside the tree reaps them, so their ticks never reach a tree member.
  roots?: Iterable<number>;
  // True when a process that left the tree still runs (a double fork reparented it), so no tree member reaped it.
  stillRunning?: (pid: number, start: number) => boolean;
}

/** The CPU ticks the tree used inside the window, from a reading at each end.
 *  Every process of `before` that is gone from `after` counts as reaped by a tree member, so its
 *  `before` ticks come off (a reaping parent's cutime and cstime gained its lifetime ticks). Pass
 *  `roots` and `stillRunning` to exempt the processes that no tree member reaps: with the default
 *  `{}`, a tree root that ended inside the window takes its ticks off as well, so the delta comes
 *  out too low. Pass disjoint trees: a root nested in another root's tree is reaped inside that
 *  tree, so exempting it overcounts. */
export function computeSampleDelta(
  before: ReadonlyMap<number, CpuReading>,
  after: ReadonlyMap<number, CpuReading>,
  opts: SampleDeltaOptions = {},
): { deltaTicks: number; cpuProcesses: number } {
  let deltaTicks = 0;
  let cpuProcesses = 0;
  for (const [pid, a] of after) {
    const b = before.get(pid);
    if (b && a.start === b.start) {
      deltaTicks += Math.max(0, a.ticks - b.ticks);
    } else {
      // New child spawned (or PID reused) inside the window: its entire tick total accrued in-window.
      deltaTicks += a.ticks;
    }
    cpuProcesses++;
  }
  // A tree member that reaps a child adds the child's lifetime ticks to its own
  // cutime and cstime. The ticks the child had used before the window are
  // already in `before`, so they come off again.
  const roots = new Set(opts.roots ?? []);
  for (const [pid, b] of before) {
    const a = after.get(pid);
    if ((a && a.start === b.start) || roots.has(pid) || opts.stillRunning?.(pid, b.start)) continue;
    deltaTicks -= b.ticks;
  }
  return { deltaTicks: Math.max(0, deltaTicks), cpuProcesses };
}

export const cleanExePath = (link: string): string =>
  link.endsWith(' (deleted)') ? link.slice(0, -' (deleted)'.length) : link;

function readCpu(pids: number[]): Map<number, CpuReading> {
  const out = new Map<number, CpuReading>();
  for (const pid of pids) {
    const stat = readProcFile(`/proc/${pid}/stat`);
    if (stat === '') continue;  // the process ended
    try {
      out.set(pid, { ticks: parseCpuTicks(stat), start: parseStartTime(stat) });
    } catch { /* malformed or truncated stat */ }
  }
  return out;
}

// The process with this PID and starttime still exists (it did not end, and the PID was not reused).
function isRunning(pid: number, start: number): boolean {
  const stat = readProcFile(`/proc/${pid}/stat`);
  if (stat === '') return false;
  try { return parseStartTime(stat) === start; } catch { return false; }
}

function trees(rootPids: number[]): number[] {
  return [...new Set(rootPids.flatMap(pid => processTree(pid)))];
}

export interface ProcInfo { pid: number; argv0: string; startTicks: number; }

const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const SHARED_BIN_DIRS = new Set(['/bin/', '/usr/bin/', '/usr/local/bin/', '/sbin/', '/usr/sbin/']);
const isSharedCompanionBase = (base: string, browserBase: string): boolean =>
  base.includes('crashpad')
  || (browserBase !== '' && base.startsWith(browserBase))
  || (browserBase.includes('chrom') && base.startsWith('chrom'));

// Chromium starts chrome_crashpad_handler with a double fork, so it leaves the
// browser tree. A companion runs a program from the browser's directory, is not
// in the tree, and started no earlier than the browser and at most maxGapTicks later.
// Several gamelinks of one user (rs-gamelink@) run the same browser executable.
// A process outside the tree that runs that executable belongs to a sibling
// browser, and so does every candidate that started at or after that process.
// cgroupOf, when given, reads /proc/<pid>/cgroup ('' when unreadable). Each rs-gamelink@
// unit has its own cgroup, which a double-forked crashpad keeps, so a process in another
// cgroup than the browser is no companion and marks no sibling, whenever it started. It
// is read only for the processes inside the window. When the browser's own cgroup cannot
// be read, the start times alone decide.
export function findCompanions(
  browser: ProcInfo,
  all: ProcInfo[],
  tree: ReadonlySet<number>,
  maxGapTicks: number,
  cgroupOf?: (pid: number) => string,
): number[] {
  const dir = dirOf(browser.argv0);
  if (dir === '') return [];
  const browserBase = baseOf(browser.argv0);
  const shared = SHARED_BIN_DIRS.has(dir);
  // Only a process that starts inside the window can be a companion or end the window early.
  let inWindow = all.filter(p => !tree.has(p.pid) && dirOf(p.argv0) === dir
    && p.startTicks >= browser.startTicks && p.startTicks - browser.startTicks <= maxGapTicks);
  const browserCgroup = cgroupOf?.(browser.pid) ?? '';
  if (cgroupOf && browserCgroup !== '') inWindow = inWindow.filter(p => cgroupOf(p.pid) === browserCgroup);
  const firstSiblingStart = inWindow.reduce(
    (first, p) => (p.argv0 === browser.argv0 ? Math.min(first, p.startTicks) : first),
    Infinity,
  );
  return inWindow
    .filter(p => (!shared || isSharedCompanionBase(baseOf(p.argv0), browserBase)) && p.startTicks < firstSiblingStart)
    .map(p => p.pid);
}

// argv0 is the executable path from /proc/<pid>/exe. Chromium rewrites its
// cmdline as one string with spaces, so the cmdline is not usable for this.
export function readProcInfo(pid: number): ProcInfo | null {
  const stat = readProcFile(`/proc/${pid}/stat`);
  if (stat === '') return null;
  let startTicks: number;
  try { startTicks = parseStartTime(stat); } catch { return null; }
  let argv0 = '';
  try { argv0 = cleanExePath(readlinkSync(`/proc/${pid}/exe`)); } catch { /* another user's process, or it ended */ }
  return { pid, argv0, startTicks };
}

// The companions of a running browser process, found from all processes in /proc.
export function browserCompanions(browserPid: number, maxGapMs = 5_000): number[] {
  requireLinux('browserCompanions');
  const browser = readProcInfo(browserPid);
  if (!browser) return [];
  const all = readdirSync('/proc').filter(d => /^\d+$/.test(d)).map(Number)
    .map(readProcInfo).filter((p): p is ProcInfo => p !== null);
  const cgroupOf = (pid: number) => readProcFile(`/proc/${pid}/cgroup`).trim();
  return findCompanions(browser, all, new Set(processTree(browserPid)), Math.round(maxGapMs / 1000 * clockTicksPerSecond()), cgroupOf);
}

// Pss now, over the trees of the given roots.
export function readTreesPss(rootPids: number[]): { pssMb: number; processes: number } {
  requireLinux('readTreesPss');
  let kb = 0;
  let processes = 0;
  for (const pid of trees(rootPids)) {
    const text = readProcFile(`/proc/${pid}/smaps_rollup`);
    if (text === '') continue;
    try {
      kb += parsePssKb(text);
      processes++;
    } catch { /* process ended or smaps_rollup unreadable */ }
  }
  return { pssMb: kb / 1024, processes };
}

export function sampleTree(rootPid: number, windowMs: number): Promise<Sample> {
  return sampleTrees([rootPid], windowMs);
}

// One sample over the union of the trees of the given roots.
export async function sampleTrees(rootPids: number[], windowMs: number): Promise<Sample> {
  requireLinux('sampleTree');
  const hz = clockTicksPerSecond();
  const before = readCpu(trees(rootPids));
  const t0 = performance.now();
  await new Promise(r => setTimeout(r, windowMs));
  const endPids = trees(rootPids);
  const after = readCpu(endPids);
  const elapsedMs = performance.now() - t0;

  const { deltaTicks, cpuProcesses } = computeSampleDelta(before, after, { roots: rootPids, stillRunning: isRunning });

  let pssKb = 0;
  let processes = 0;
  let pssUnreadable = 0;
  for (const pid of endPids) {
    const text = readProcFile(`/proc/${pid}/smaps_rollup`);
    if (text === '') { pssUnreadable++; continue; }
    try {
      pssKb += parsePssKb(text);
      processes++;
    } catch {
      pssUnreadable++;
    }
  }

  return {
    pssMb: pssKb / 1024,
    cpuPercentOfOneCore: elapsedMs > 0 ? (deltaTicks / hz) / (elapsedMs / 1000) * 100 : 0,
    processes,
    cpuProcesses,
    processesAtStart: before.size,
    pssUnreadable,
    windowMs: Math.round(elapsedMs),
  };
}

export function readMeminfoKb(): { memTotalKb: number; memAvailableKb: number } {
  requireLinux('readMeminfoKb');
  const text = readFileSync('/proc/meminfo', 'utf8');
  return { memTotalKb: parseMeminfoKb(text, 'MemTotal'), memAvailableKb: parseMeminfoKb(text, 'MemAvailable') };
}
