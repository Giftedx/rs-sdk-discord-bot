import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser } from 'puppeteer';
import { launchBrowser, type BrowserLaunchOpts } from './game-tab';

export interface PidAliveRuntime {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: 0) => void;
  readCmdline?: (path: string) => string;
}

export function createPidAlive(rt: PidAliveRuntime = {}): (pid: number) => boolean {
  const platform = rt.platform ?? process.platform;
  const kill = rt.kill ?? ((pid: number, signal: 0) => { process.kill(pid, signal); });
  const readCmdline = rt.readCmdline ?? ((path: string) => readFileSync(path, 'utf8'));
  return (pid: number): boolean => {
    try {
      kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') {
        // On Linux gamelink runs under its own dedicated UID, so EPERM means a different UID's process.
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

const defaultPidAlive = createPidAlive();

// Removes the rs-chrome-* profiles that an earlier run of this user left after a crash or a
// SIGKILL. Call it at start, before the first launch. Returns the number removed.
export function sweepStaleProfiles(
  roots: string[] = ['/dev/shm', tmpdir()],
  uid: number | null = process.getuid?.() ?? null,
  isPidAlive: (pid: number) => boolean = defaultPidAlive,
): number {
  let removed = 0;
  for (const root of roots) {
    let names: string[];
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith('rs-chrome-')) continue;
      const m = /^rs-chrome-(\d+)-/.exec(name);
      if (m) {
        const pid = Number(m[1]);
        if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) continue;
      }
      const path = join(root, name);
      try {
        const st = lstatSync(path);
        if (!st.isDirectory() || (uid !== null && st.uid !== uid)) continue;
        rmSync(path, { recursive: true, force: true });
        removed++;
      } catch { /* gone or not ours */ }
    }
  }
  return removed;
}

export const SHM_MIN_FREE_BYTES = 256 * 1024 * 1024;

export interface ProfileDir {
  readonly path: string;
  // True when the directory is on /dev/shm (tmpfs): cookies and cache never touch a disk.
  readonly onTmpfs: boolean;
  readonly shmWarning?: string;
  dispose(): void;
}

export interface ProfileDirDeps {
  shmRoot?: string;  // default /dev/shm
  tmpRoot?: string;  // default os.tmpdir()
  minShmFreeBytes?: number; // default 256 MiB
  statfs?: (path: string) => { bavail: number | bigint; bsize: number | bigint };
  warn?: (line: string) => void;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function rmProfileDir(dir: string): void {
  for (let i = 0; i < 4; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'ENOTEMPTY' || code === 'EBUSY' || code === 'EPERM') && i < 3) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
        continue;
      }
      return;
    }
  }
}

// A fresh Chromium profile directory, mode 700. Each launch gets its own, so no state of an old
// session (cookies, local storage) carries over.
export function createProfileDir(deps: ProfileDirDeps = {}): ProfileDir {
  const shmRoot = deps.shmRoot ?? '/dev/shm';
  const tmpRoot = deps.tmpRoot ?? tmpdir();
  const minFree = deps.minShmFreeBytes ?? SHM_MIN_FREE_BYTES;
  const statfs = deps.statfs ?? statfsSync;
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  let path: string | null = null;
  let onTmpfs = false;
  let shmWarning: string | undefined;
  if (isDir(shmRoot)) {
    try {
      const st = statfs(shmRoot);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (Number.isFinite(freeBytes) && freeBytes >= minFree) {
        path = mkdtempSync(join(shmRoot, `rs-chrome-${process.pid}-`));
        onTmpfs = true;
      } else {
        const freeMb = Number.isFinite(freeBytes) ? Math.floor(freeBytes / (1024 * 1024)) : 0;
        shmWarning = `WARNING: ${shmRoot} has ${freeMb} MB free (< ${Math.round(minFree / (1024 * 1024))} MB); using temp dir`;
        warn(shmWarning);
      }
    } catch {
      path = null;
    }
  }
  if (path === null) path = mkdtempSync(join(tmpRoot, `rs-chrome-${process.pid}-`));
  chmodSync(path, 0o700);
  const dir = path;
  let disposed = false;
  return {
    path: dir,
    onTmpfs,
    ...(shmWarning ? { shmWarning } : {}),
    dispose() {
      if (disposed) return;
      disposed = true;
      rmProfileDir(dir);
    },
  };
}

export interface ProfiledBrowser {
  browser: Browser;
  profile: ProfileDir;
  // Closes the browser, then removes its profile.
  close(): Promise<void>;
  // Immediately sends SIGKILL to the browser process, waits briefly (<= 500ms), and disposes the profile.
  forceKill?(): Promise<void>;
  // Calls cb when the browser disconnects (a crash, an OOM kill), but not after close().
  onGone(cb: () => void): void;
}

async function waitProcessExit(proc: ReturnType<Browser['process']> | undefined, waitMs: number): Promise<void> {
  if (!proc) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (typeof proc.once !== 'function') return;
  await new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.removeListener?.('exit', finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    proc.once('exit', finish);
  });
}

export async function launchBrowserWithProfile(
  opts: Omit<BrowserLaunchOpts, 'userDataDir'> = {},
  deps: ProfileDirDeps & { launch?: (o: BrowserLaunchOpts) => Promise<Browser>; closeTimeoutMs?: number; killWaitMs?: number } = {},
): Promise<ProfiledBrowser> {
  const profile = createProfileDir(deps);
  const closeTimeoutMs = deps.closeTimeoutMs ?? 5_000;
  const killWaitMs = deps.killWaitMs ?? 500;
  let browser: Browser;
  try {
    browser = await (deps.launch ?? launchBrowser)({ ...opts, userDataDir: profile.path });
  } catch (err) {
    profile.dispose();
    throw err;
  }
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let forceKillPromise: Promise<void> | null = null;
  return {
    browser,
    profile,
    onGone(cb) {
      browser.on('disconnected', () => { if (!closing) cb(); });
    },
    forceKill() {
      if (forceKillPromise) return forceKillPromise;
      closing = true;
      forceKillPromise = (async () => {
        try {
          const proc = browser.process?.();
          try { proc?.kill('SIGKILL'); } catch { /* already gone */ }
          await waitProcessExit(proc, Math.min(killWaitMs, 500));
        } finally {
          profile.dispose();
        }
      })();
      return forceKillPromise;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const closingBrowser = browser.close();
        closingBrowser.catch(() => {});
        try {
          await Promise.race([
            closingBrowser,
            new Promise<void>(resolve => {
              timer = setTimeout(() => { timedOut = true; resolve(); }, closeTimeoutMs);
            }),
          ]);
          if (timedOut) {
            const proc = browser.process?.();
            try { proc?.kill('SIGKILL'); } catch { /* already gone */ }
            await waitProcessExit(proc, killWaitMs);
          }
        } catch {
          const proc = browser.process?.();
          try { proc?.kill('SIGKILL'); } catch { /* already gone */ }
          await waitProcessExit(proc, killWaitMs);
        } finally {
          clearTimeout(timer);
          profile.dispose();
        }
      })();
      return closePromise;
    },
  };
}
