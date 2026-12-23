import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { errText } from '../shared/runtime';

// Job limits through cgroup v2 delegation. The systemd unit of the bot has Delegate=yes, so the
// bot owns the subtree of its own cgroup:
//
//   <own>/            subtree_control: +memory +pids (+cpu)
//   <own>/main/       the processes of the bot (cgroup v2 forbids processes in an inner node)
//   <own>/jobs/       the parent cgroup of jobs (or per-job sub-cgroups <own>/jobs/<name>/)
//
// Every function returns { ok: false, reason } and does not throw when cgroup v2 or the
// delegation is not there (Windows, WSL, a unit without Delegate=yes).

export type Unavailable = { ok: false; reason: string };
export type CgroupResult<T = undefined> = ({ ok: true } & (T extends undefined ? {} : { value: T })) | Unavailable;

export interface CgroupOptions {
  root?: string;            // default /sys/fs/cgroup
  selfCgroupFile?: string;  // default /proc/self/cgroup
  kill?: (pid: number) => void; // fallback when cgroup.kill is missing (kernel < 5.14)
  readFile?: (path: string, enc: BufferEncoding) => string; // injectable for tests
  writeFile?: (path: string, data: string) => void; // injectable for tests
  sleepSync?: (ms: number) => void; // injectable reap delay for fallback killAll tests
  sleepAsync?: (ms: number) => Promise<void>; // injectable async reap delay for killAllAsync
}

export interface JobLimits {
  memoryBytes?: number | 'max';
  pids?: number | 'max';
  // cpu.max: quotaUs of CPU time in each periodUs. 50_000 of 100_000 is half of one CPU.
  cpu?: { quotaUs: number | 'max'; periodUs: number };
}

export interface JobCgroup {
  readonly path: string;
  readonly controllers: readonly string[];
  setLimits(limits: JobLimits): CgroupResult;
  addProcess(pid: number): CgroupResult;
  pids(): number[];
  readPidsResult?(): CgroupResult<number[]>;
  killAll(): CgroupResult;
  killAllAsync?(): Promise<CgroupResult>;
  createJobCgroup(name: string): CgroupResult<JobCgroup>;
  remove(): CgroupResult;
}

/**
 * Creates a per-job sub-cgroup and applies resource limits, failing closed (and removing the
 * sub-cgroup) if creation or required limits (`memoryBytes`/`pids`) fail, while reporting `cpu`
 * limit failures via `onCpuLimitFailure` as non-fatal warnings.
 */
export function createLimitedJobCgroup(
  parent: JobCgroup,
  name: string,
  limits?: JobLimits,
  onCpuLimitFailure?: (reason: string) => void,
): CgroupResult<JobCgroup> {
  const created = parent.createJobCgroup(name);
  if (!created.ok) {
    return no(`Cannot create per-job cgroup (fail-closed): ${created.reason}`);
  }
  const sub = created.value;
  if (limits) {
    if (limits.memoryBytes !== undefined || limits.pids !== undefined) {
      const reqLim = sub.setLimits({
        ...(limits.memoryBytes !== undefined ? { memoryBytes: limits.memoryBytes } : {}),
        ...(limits.pids !== undefined ? { pids: limits.pids } : {}),
      });
      if (!reqLim.ok) {
        const rm = sub.remove();
        if (!rm.ok) {
          return no(`Cannot set per-job cgroup limits (fail-closed): ${reqLim.reason} (cleanup failed: ${rm.reason})`);
        }
        return no(`Cannot set per-job cgroup limits (fail-closed): ${reqLim.reason}`);
      }
    }
    if (limits.cpu !== undefined) {
      const cpuLim = sub.setLimits({ cpu: limits.cpu });
      if (!cpuLim.ok) onCpuLimitFailure?.(cpuLim.reason);
    }
  }
  return { ok: true, value: sub };
}

const REQUIRED = ['memory', 'pids'];
const SUB_CGROUP_NAME = /^[a-zA-Z0-9._-]{1,64}$/;
const REAP_POLLS = 3;
const REAP_DELAY_MS = 25;
// The kernel ends a killed process only when it gets CPU time. Many busy children of a job share its CPU limit,
// so the last of them can need far longer than the synchronous wait. This wait ends as soon as none is left.
const ASYNC_REAP_POLLS = 3_000 / REAP_DELAY_MS;

const defaultSleepSync = (ms: number) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const defaultSleepAsync = (ms: number) =>
  ms > 0 ? new Promise<void>(r => setTimeout(r, ms)) : Promise.resolve();

function no(reason: string): Unavailable {
  return { ok: false, reason };
}

function readPids(file: string, readFile: (path: string, enc: BufferEncoding) => string = readFileSync): number[] {
  return readFile(file, 'utf8').split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0);
}

function readPidsSafe(file: string, readFile: (path: string, enc: BufferEncoding) => string = readFileSync): CgroupResult<number[]> {
  try {
    return { ok: true, value: readPids(file, readFile) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { ok: true, value: [] };
    }
    return no(`Cannot read ${file}: ${errText(err)}`);
  }
}

function enableSubtreeControllers(
  dir: string,
  wanted: readonly string[],
  writeFile: (path: string, data: string) => void,
): string[] {
  const result = [...wanted];
  const subtreeControl = join(dir, 'cgroup.subtree_control');
  const enabled = readFileSync(subtreeControl, 'utf8').split(/\s+/).filter(Boolean);
  const toEnable = result.filter(c => !enabled.includes(c));
  if (toEnable.length > 0) {
    try {
      writeFile(subtreeControl, toEnable.map(c => `+${c}`).join(' '));
    } catch (err) {
      if (!toEnable.includes('cpu')) throw err;
      const requiredToEnable = REQUIRED.filter(c => !enabled.includes(c));
      if (requiredToEnable.length > 0) {
        writeFile(subtreeControl, requiredToEnable.map(c => `+${c}`).join(' '));
      }
      const cpuIdx = result.indexOf('cpu');
      if (cpuIdx !== -1) result.splice(cpuIdx, 1);
    }
  }
  return result;
}

// The cgroup v2 path of this process, from the "0::<path>" line of /proc/self/cgroup.
export function detectOwnCgroup(opts: CgroupOptions = {}): CgroupResult<string> {
  const root = opts.root ?? '/sys/fs/cgroup';
  const selfFile = opts.selfCgroupFile ?? '/proc/self/cgroup';
  let text: string;
  try {
    text = readFileSync(selfFile, 'utf8');
  } catch {
    return no(`${selfFile} is missing: no cgroup support on this system.`);
  }
  const line = text.split('\n').find(l => l.startsWith('0::'));
  if (!line) return no('No cgroup v2 entry in /proc/self/cgroup (a cgroup v1 or hybrid system).');
  const rel = line.slice(3).trim();
  if (!rel.startsWith('/') || rel.split('/').includes('..')) return no(`An unexpected cgroup path: ${rel}`);
  // A process in the root cgroup has no delegated subtree.
  if (rel === '/' || rel === '/main') return no('The bot runs in the root cgroup: no delegated subtree.');
  // After prepareJobCgroup, the bot itself is in <own>/main.
  const own = rel.endsWith('/main') ? rel.slice(0, -'/main'.length) : rel;
  const path = join(root, own);
  if (!existsSync(join(path, 'cgroup.controllers'))) return no(`${path} is not a cgroup v2 directory.`);
  return { ok: true, value: path };
}

export function prepareJobCgroup(opts: CgroupOptions = {}): CgroupResult<JobCgroup> {
  const own = detectOwnCgroup(opts);
  if (!own.ok) return own;
  const base = own.value;
  let available: string[];
  try {
    available = readFileSync(join(base, 'cgroup.controllers'), 'utf8').split(/\s+/).filter(Boolean);
  } catch (err) {
    return no(`Cannot read the controllers of ${base}: ${errText(err)}`);
  }
  const missing = REQUIRED.filter(c => !available.includes(c));
  if (missing.length > 0) return no(`The controllers ${missing.join(', ')} are not delegated to ${base} (Delegate=yes?).`);
  let wanted = [...REQUIRED, ...(available.includes('cpu') ? ['cpu'] : [])];

  const main = join(base, 'main');
  const jobs = join(base, 'jobs');
  const readFile = opts.readFile ?? readFileSync;
  const writeFile = opts.writeFile ?? writeFileSync;
  try {
    mkdirSync(main, { recursive: true });
    // New processes can start while the old ones move, so repeat until the parent is empty.
    for (let i = 0; i < 5; i++) {
      const left = readPids(join(base, 'cgroup.procs'), readFile);
      if (left.length === 0) break;
      for (const pid of left) {
        try {
          writeFile(join(main, 'cgroup.procs'), String(pid));
        } catch (err) {
          // ESRCH: the process stopped between the read and the move.
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        }
      }
    }
    wanted = enableSubtreeControllers(base, wanted, writeFile);
    mkdirSync(jobs, { recursive: true });
  } catch (err) {
    return no(`Cannot prepare the job cgroup under ${base}: ${errText(err)}`);
  }
  return {
    ok: true,
    value: jobCgroupAt(
      jobs,
      wanted,
      opts.kill ?? (pid => process.kill(pid, 'SIGKILL')),
      readFile,
      writeFile,
      opts.sleepSync ?? defaultSleepSync,
      opts.sleepAsync ?? defaultSleepAsync,
    ),
  };
}

function jobCgroupAt(
  path: string,
  controllers: string[],
  kill: (pid: number) => void,
  readFile: (path: string, enc: BufferEncoding) => string,
  writeFile: (path: string, data: string) => void,
  sleepSync: (ms: number) => void,
  sleepAsync: (ms: number) => Promise<void> = defaultSleepAsync,
): JobCgroup {
  const readProcsResult = (): CgroupResult<number[]> => readPidsSafe(join(path, 'cgroup.procs'), readFile);
  const write = (file: string, value: string): CgroupResult => {
    try {
      writeFile(join(path, file), value);
      return { ok: true };
    } catch (err) {
      return no(`Cannot write ${file} of ${path}: ${errText(err)}`);
    }
  };
  const writeCgroupKill = (): CgroupResult => write('cgroup.kill', '1');
  const finishCgroupKill = (cur: CgroupResult<number[]>): CgroupResult => {
    if (!cur.ok) return cur;
    if (cur.value.length > 0) {
      return { ok: false, reason: `Processes still in ${path} after cgroup.kill: ${cur.value.join(', ')}` };
    }
    return { ok: true };
  };
  const signalFallbackPids = (): { attemptedSize: number; errors: string[] } => {
    const attempted = new Set<number>();
    const errors: string[] = [];
    for (let pass = 0; pass < 5; pass++) {
      const cur = readProcsResult();
      if (!cur.ok) {
        errors.push(cur.reason);
        break;
      }
      const next = cur.value.filter(pid => !attempted.has(pid));
      if (next.length === 0) break;
      for (const pid of next) {
        attempted.add(pid);
        try {
          kill(pid);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          const msg = errText(err);
          if (code === 'ESRCH' || msg === 'ESRCH') continue;
          if (code === 'EPERM' || msg === 'EPERM' || msg.includes('EPERM')) {
            errors.push(`kill(${pid}) failed (EPERM: process owned by another user; cgroup.kill unavailable)`);
            continue;
          }
          errors.push(`kill(${pid}) failed: ${msg}`);
        }
      }
    }
    return { attemptedSize: attempted.size, errors };
  };
  const finishFallbackKill = (errors: string[]): CgroupResult => {
    if (errors.length > 0) return { ok: false, reason: errors.join('; ') };
    const remaining = readProcsResult();
    if (!remaining.ok) return remaining;
    if (remaining.value.length > 0) {
      return { ok: false, reason: `Processes still in ${path} after killAll: ${remaining.value.join(', ')}` };
    }
    return { ok: true };
  };
  const self: JobCgroup = {
    path,
    controllers,
    setLimits(limits) {
      const errors: Unavailable[] = [];
      if (limits.memoryBytes !== undefined) {
        const r = write('memory.max', String(limits.memoryBytes));
        if (!r.ok) errors.push(r);
        // Without this, a job past memory.max goes to swap instead of the OOM killer. The file is
        // there only when the kernel counts swap.
        if (existsSync(join(path, 'memory.swap.max'))) {
          const s = write('memory.swap.max', limits.memoryBytes === 'max' ? 'max' : '0');
          if (!s.ok) errors.push(s);
        }
      }
      if (limits.pids !== undefined) {
        const r = write('pids.max', String(limits.pids));
        if (!r.ok) errors.push(r);
      }
      if (limits.cpu !== undefined) {
        if (!controllers.includes('cpu')) {
          errors.push(no('The cpu controller is not delegated: cpu.max is not set.'));
        } else {
          const r = write('cpu.max', `${limits.cpu.quotaUs} ${limits.cpu.periodUs}`);
          if (!r.ok) errors.push(r);
        }
      }
      return errors.length === 0 ? { ok: true } : { ok: false, reason: errors.map(e => e.reason).join('; ') };
    },
    addProcess(pid) {
      if (!Number.isInteger(pid) || pid <= 0) return no(`Not a process id: ${pid}`);
      return write('cgroup.procs', String(pid));
    },
    readPidsResult() {
      return readProcsResult();
    },
    pids() {
      const res = readProcsResult();
      return res.ok ? res.value : [];
    },
    killAll() {
      if (existsSync(join(path, 'cgroup.kill'))) {
        const wr = writeCgroupKill();
        if (!wr.ok) return wr;
        let cur = readProcsResult();
        for (let r = 0; r < REAP_POLLS && cur.ok && cur.value.length > 0; r++) {
          sleepSync(REAP_DELAY_MS);
          cur = readProcsResult();
        }
        return finishCgroupKill(cur);
      }
      const { attemptedSize, errors } = signalFallbackPids();
      // Give the kernel a brief window to reap signaled processes before checking remaining PIDs.
      if (attemptedSize > 0) {
        let cur = readProcsResult();
        for (let r = 0; r < REAP_POLLS && cur.ok && cur.value.length > 0; r++) {
          sleepSync(REAP_DELAY_MS);
          cur = readProcsResult();
        }
        if (!cur.ok) errors.push(cur.reason);
      }
      return finishFallbackKill(errors);
    },
    async killAllAsync() {
      if (existsSync(join(path, 'cgroup.kill'))) {
        const wr = writeCgroupKill();
        if (!wr.ok) return wr;
        let cur = readProcsResult();
        for (let r = 0; r < ASYNC_REAP_POLLS && cur.ok && cur.value.length > 0; r++) {
          await sleepAsync(REAP_DELAY_MS);
          cur = readProcsResult();
        }
        return finishCgroupKill(cur);
      }
      const { attemptedSize, errors } = signalFallbackPids();
      // Give the kernel a brief window to reap signaled processes before checking remaining PIDs.
      if (attemptedSize > 0) {
        let cur = readProcsResult();
        for (let r = 0; r < ASYNC_REAP_POLLS && cur.ok && cur.value.length > 0; r++) {
          await sleepAsync(REAP_DELAY_MS);
          cur = readProcsResult();
        }
        if (!cur.ok) errors.push(cur.reason);
      }
      return finishFallbackKill(errors);
    },
    createJobCgroup(name) {
      if (!SUB_CGROUP_NAME.test(name) || name === '.' || name === '..') {
        return no(`Invalid job cgroup name: ${name}`);
      }
      let subControllers = [...controllers];
      try {
        if (existsSync(join(path, 'cgroup.subtree_control'))) {
          subControllers = enableSubtreeControllers(path, subControllers, writeFile);
        }
        const subPath = join(path, name);
        mkdirSync(subPath, { recursive: true });
        return { ok: true, value: jobCgroupAt(subPath, subControllers, kill, readFile, writeFile, sleepSync, sleepAsync) };
      } catch (err) {
        return no(`Cannot create sub-cgroup ${name} under ${path}: ${errText(err)}`);
      }
    },
    remove() {
      const remaining = readProcsResult();
      if (!remaining.ok) {
        return no(`Cannot remove cgroup ${path}: ${remaining.reason}`);
      }
      if (remaining.value.length > 0) {
        return no(`Cannot remove cgroup ${path}: processes still alive (${remaining.value.join(', ')})`);
      }
      try {
        rmdirSync(path);
        return { ok: true };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return { ok: true };
        // In unit tests backed by a real tmpdir (not kernel cgroupfs), fake control files prevent rmdirSync.
        if (code === 'ENOTEMPTY') {
          try {
            const entries = readdirSync(path, { withFileTypes: true });
            const onlyFakeControlFiles = entries.every(e => e.isFile() && /^(cgroup|memory|pids|cpu)\./.test(e.name));
            if (onlyFakeControlFiles) {
              rmSync(path, { recursive: true, force: true });
              return { ok: true };
            }
          } catch { /* fall through */ }
        }
        return no(`Cannot remove cgroup ${path}: ${errText(err)}`);
      }
    },
  };
  return self;
}
