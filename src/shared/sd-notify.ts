// Systemd sd_notify helper for READY=1 / WATCHDOG=1. Safe no-op when NOTIFY_SOCKET is unset.
// Sends directly from the main process PID via AF_UNIX SOCK_DGRAM (libc over bun:ffi) so
// systemd's default NotifyAccess=main accepts the datagram; falls back to systemd-notify only
// when FFI fails to load/invoke.
import { dlopen, FFIType, ptr, type Pointer } from 'bun:ffi';

export const AF_UNIX = 1;
export const SOCK_DGRAM = 2;
export const SOCK_CLOEXEC = 0x80000;
export const SUN_PATH_MAX = 108;

export interface LibcNotifySymbols {
  socket(domain: number, type: number, protocol: number): number;
  sendto(fd: number, buf: Pointer, len: number | bigint, flags: number, destAddr: Pointer, addrlen: number): number | bigint;
  close(fd: number): number;
}

export interface SdNotifyOptions {
  env?: Record<string, string | undefined>;
  send?: (socketPath: string, state: string) => boolean;
  platform?: NodeJS.Platform;
  loadLibc?: () => LibcNotifySymbols;
  fallbackSpawn?: (socketPath: string, state: string) => boolean;
}

export interface WatchdogOptions extends SdNotifyOptions {
  onTick?: () => boolean;
}

export interface WatchdogHandle {
  stop(): void;
}

/** Encodes a Linux `struct sockaddr_un` for a filesystem path (`/run/...`) or `@`-abstract socket. */
export function encodeSockaddrUn(socketPath: string): { addr: Uint8Array; addrlen: number } | null {
  if (!socketPath || socketPath.includes('\0')) return null;
  const isAbstract = socketPath.startsWith('@');
  if (!isAbstract && !socketPath.startsWith('/')) return null;
  const raw = isAbstract ? socketPath.slice(1) : socketPath;
  if (!raw) return null;
  const nameBytes = new TextEncoder().encode(raw);
  // Both filesystem (`<path>\0`) and abstract (`\0<name>`) require <= SUN_PATH_MAX - 1 name bytes.
  if (nameBytes.length > SUN_PATH_MAX - 1) return null;
  const addr = new Uint8Array(2 + SUN_PATH_MAX);
  new Uint16Array(addr.buffer, 0, 1)[0] = AF_UNIX;
  if (isAbstract) {
    addr[2] = 0;
    addr.set(nameBytes, 3);
  } else {
    addr.set(nameBytes, 2);
    addr[2 + nameBytes.length] = 0;
  }
  return { addr, addrlen: 2 + 1 + nameBytes.length };
}

let cachedLibc: LibcNotifySymbols | null = null;

function defaultLoadLibc(): LibcNotifySymbols {
  if (cachedLibc) return cachedLibc;
  const lib = dlopen('libc.so.6', {
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    sendto: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });
  cachedLibc = lib.symbols as unknown as LibcNotifySymbols;
  return cachedLibc;
}

function defaultSpawnFallback(socketPath: string, state: string): boolean {
  try {
    const res = Bun.spawnSync(['systemd-notify', state], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NOTIFY_SOCKET: socketPath },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

function sendViaFfi(
  socketPath: string,
  state: string,
  loadLibc: () => LibcNotifySymbols,
): { sent: boolean; ffiFailed: boolean } {
  const encoded = encodeSockaddrUn(socketPath);
  if (!encoded) return { sent: false, ffiFailed: false };
  const payload = new TextEncoder().encode(state);
  if (payload.byteLength === 0) return { sent: false, ffiFailed: false };

  let libc: LibcNotifySymbols;
  try {
    libc = loadLibc();
  } catch {
    return { sent: false, ffiFailed: true };
  }

  let fd = -1;
  try {
    fd = libc.socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return { sent: false, ffiFailed: false };
    const sent = libc.sendto(fd, ptr(payload), payload.byteLength, 0, ptr(encoded.addr), encoded.addrlen);
    return { sent: Number(sent) === payload.byteLength, ffiFailed: false };
  } catch {
    return { sent: false, ffiFailed: true };
  } finally {
    if (fd >= 0) {
      try { libc.close(fd); } catch { /* ignore close errors */ }
    }
  }
}

function defaultSend(socketPath: string, state: string, platform: NodeJS.Platform, opts: SdNotifyOptions): boolean {
  if (platform !== 'linux') return false;
  const ffi = sendViaFfi(socketPath, state, opts.loadLibc ?? defaultLoadLibc);
  if (!ffi.ffiFailed) return ffi.sent;
  return (opts.fallbackSpawn ?? defaultSpawnFallback)(socketPath, state);
}

export function sdNotify(state: string, opts: SdNotifyOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const socket = env.NOTIFY_SOCKET;
  if (!socket || (!socket.startsWith('/') && !socket.startsWith('@'))) return false;
  if (opts.send) {
    try { return opts.send(socket, state); } catch { return false; }
  }
  return defaultSend(socket, state, opts.platform ?? process.platform, opts);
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
