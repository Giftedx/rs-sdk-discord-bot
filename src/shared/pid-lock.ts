// A pid lock file, so that a second process of the same kind (gamelink on one socket, the bot on
// one DATA_DIR) refuses to start while the first runs. A lock whose pid does not run (a crash or a
// SIGKILL) is stale and is taken over.
import { randomBytes } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export class LockError extends Error {}

export interface PidAliveRuntime {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: 0) => void;
  readCmdline?: (path: string) => string;
}

/** True when a process with this pid runs and, on Linux, is a gamelink or a bun process. */
export function createPidAlive(rt: PidAliveRuntime = {}): (pid: number) => boolean {
  const platform = rt.platform ?? process.platform;
  const kill = rt.kill ?? ((pid: number, signal: 0) => { process.kill(pid, signal); });
  const readCmdline = rt.readCmdline ?? ((path: string) => readFileSync(path, 'utf8'));
  return (pid: number): boolean => {
    try {
      kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        // On Linux each service runs under its own dedicated UID, so EPERM means a process of
        // another user, not one of ours.
        return platform !== 'linux';
      }
      return false;
    }
    if (platform === 'linux') {
      try {
        const cmd = readCmdline(`/proc/${pid}/cmdline`);
        return cmd.includes('gamelink') || cmd.includes('bun');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        return true;
      }
    }
    return true;
  };
}

export interface LockDeps {
  pid: number;
  // True when a process with this pid runs.
  alive(pid: number): boolean;
  // Creates the file only when it does not exist; throws an error with code EEXIST otherwise.
  create(path: string, text: string): void;
  read(path: string): string;
  remove(path: string): void;
  // Serializes stale-lock inspection and removal across competing processes.
  reclaim?(path: string, fn: () => void): void;
}

const RECLAIM_STALE_MS = 5_000;

export type DefaultLockRuntime = PidAliveRuntime;

/** The file system and process runtime of a lock. `label` names the kind of process in errors. */
export const defaultLockDeps = (rt: DefaultLockRuntime = {}, label = 'process'): LockDeps => {
  return {
    pid: process.pid,
    alive: createPidAlive(rt),
    create(path, text) {
      // Write to a unique sibling temp file and hardlink into place so there is no 0-byte window.
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      try {
        linkSync(tmp, path);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP') {
          writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
        } else {
          throw err;
        }
      } finally {
        rmSync(tmp, { force: true });
      }
    },
    read: path => readFileSync(path, 'utf8'),
    remove: path => rmSync(path, { force: true }),
    reclaim(path, fn) {
      const dir = `${path}.reclaim`;
      for (let i = 0; i < 2; i++) {
        try {
          mkdirSync(dir, { mode: 0o700 });
          try { fn(); } finally { rmSync(dir, { recursive: true, force: true }); }
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          try {
            if (Date.now() - lstatSync(dir).mtimeMs > RECLAIM_STALE_MS) {
              const trash = `${dir}.old.${process.pid}.${randomBytes(4).toString('hex')}`;
              renameSync(dir, trash);
              rmSync(trash, { recursive: true, force: true });
              continue;
            }
          } catch { continue; }
          throw new LockError(`another ${label} is taking the lock ${path}`);
        }
      }
      throw new LockError(`the lock ${path} cannot be taken`);
    },
  };
};

/** Takes the lock file, so that a second process of the same kind refuses to start. A lock whose
 *  pid does not run is stale and is taken over. `label` names the kind of process in errors.
 *  Returns the release function. */
export function acquireLock(path: string, deps: LockDeps = defaultLockDeps(), label = 'process'): () => void {
  const tryReclaim = () => {
    let text = '';
    try { text = deps.read(path).trim(); } catch { return; /* removed meanwhile */ }
    const pid = /^\d+$/.test(text) ? Number(text) : NaN;
    if (Number.isInteger(pid) && pid > 0 && pid !== deps.pid && deps.alive(pid)) {
      throw new LockError(`another ${label} runs (pid ${pid}, lock ${path})`);
    }
    deps.remove(path);
  };
  for (let i = 0; i < 2; i++) {
    try {
      deps.create(path, `${deps.pid}\n`);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { if (deps.read(path).trim() === String(deps.pid)) deps.remove(path); } catch { /* already gone */ }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (deps.reclaim) deps.reclaim(path, tryReclaim);
    else tryReclaim();
  }
  throw new LockError(`the lock ${path} cannot be taken`);
}
