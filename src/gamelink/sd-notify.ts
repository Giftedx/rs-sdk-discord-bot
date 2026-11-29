// Systemd sd_notify helper for READY=1 / WATCHDOG=1. Safe no-op when NOTIFY_SOCKET is unset.

export interface SdNotifyOptions {
  env?: Record<string, string | undefined>;
  send?: (socketPath: string, state: string) => boolean;
  platform?: NodeJS.Platform;
}

export interface WatchdogOptions extends SdNotifyOptions {
  onTick?: () => boolean;
}

export interface WatchdogHandle {
  stop(): void;
}

function defaultSend(socketPath: string, state: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'linux') return false;
  try {
    const res = Bun.spawnSync(['systemd-notify', state], {
      env: { ...process.env, NOTIFY_SOCKET: socketPath },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

export function sdNotify(state: string, opts: SdNotifyOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const socket = env.NOTIFY_SOCKET;
  if (!socket || (!socket.startsWith('/') && !socket.startsWith('@'))) return false;
  if (opts.send) {
    try { return opts.send(socket, state); } catch { return false; }
  }
  return defaultSend(socket, state, opts.platform ?? process.platform);
}

export function startWatchdog(opts: WatchdogOptions = {}): WatchdogHandle | null {
  const env = opts.env ?? process.env;
  const socket = env.NOTIFY_SOCKET;
  const rawUsec = env.WATCHDOG_USEC;
  if (!socket || (!socket.startsWith('/') && !socket.startsWith('@')) || !rawUsec) return null;
  const usec = Number(rawUsec);
  if (!Number.isFinite(usec) || usec <= 0) return null;
  const intervalMs = Math.max(1_000, Math.floor(usec / 1000 / 2));
  const timer = setInterval(() => {
    if (!opts.onTick || opts.onTick()) sdNotify('WATCHDOG=1', opts);
  }, intervalMs);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
