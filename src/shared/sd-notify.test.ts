import { describe, expect, test } from 'bun:test';
import type { Pointer } from 'bun:ffi';
import { AF_UNIX, encodeSockaddrUn, sdNotify, SOCK_CLOEXEC, SOCK_DGRAM, SUN_PATH_MAX, type LibcNotifySymbols } from './sd-notify';

describe('sd-notify', () => {
  test('sdNotify is a safe no-op when NOTIFY_SOCKET is unset or invalid', () => {
    expect(sdNotify('READY=1', { env: {} })).toBe(false);
    expect(sdNotify('READY=1', { env: { NOTIFY_SOCKET: '' } })).toBe(false);
    expect(sdNotify('READY=1', { env: { NOTIFY_SOCKET: 'relative/path.sock' } })).toBe(false);
    expect(sdNotify('READY=1', { env: { NOTIFY_SOCKET: 'udp://127.0.0.1:9999' } })).toBe(false);
  });

  test('encodeSockaddrUn encodes filesystem and @abstract sockets accurately and rejects invalid paths', () => {
    const fsSock = encodeSockaddrUn('/run/systemd/notify');
    expect(fsSock).not.toBeNull();
    expect(fsSock!.addr.byteLength).toBe(2 + SUN_PATH_MAX);
    expect(new Uint16Array(fsSock!.addr.buffer, 0, 1)[0]).toBe(AF_UNIX);
    const fsPathBytes = Buffer.from('/run/systemd/notify', 'utf8');
    expect(fsSock!.addrlen).toBe(2 + fsPathBytes.length + 1);
    expect(Buffer.from(fsSock!.addr.subarray(2, 2 + fsPathBytes.length)).toString('utf8')).toBe('/run/systemd/notify');
    expect(fsSock!.addr[2 + fsPathBytes.length]).toBe(0);

    const absSock = encodeSockaddrUn('@org.freedesktop.systemd1.notify');
    expect(absSock).not.toBeNull();
    expect(absSock!.addr.byteLength).toBe(2 + SUN_PATH_MAX);
    expect(new Uint16Array(absSock!.addr.buffer, 0, 1)[0]).toBe(AF_UNIX);
    const absNameBytes = Buffer.from('org.freedesktop.systemd1.notify', 'utf8');
    expect(absSock!.addrlen).toBe(2 + 1 + absNameBytes.length);
    expect(absSock!.addr[2]).toBe(0);
    expect(Buffer.from(absSock!.addr.subarray(3, 3 + absNameBytes.length)).toString('utf8')).toBe('org.freedesktop.systemd1.notify');

    // Boundary: 107 bytes is the max name length (plus NUL/leading NUL = 108 sun_path bytes).
    expect(encodeSockaddrUn(`/${'a'.repeat(106)}`)).not.toBeNull();
    expect(encodeSockaddrUn(`/${'a'.repeat(107)}`)).toBeNull();
    expect(encodeSockaddrUn(`@${'b'.repeat(107)}`)).not.toBeNull();
    expect(encodeSockaddrUn(`@${'b'.repeat(108)}`)).toBeNull();

    expect(encodeSockaddrUn('')).toBeNull();
    expect(encodeSockaddrUn('@')).toBeNull();
    expect(encodeSockaddrUn('relative.sock')).toBeNull();
    expect(encodeSockaddrUn('/run/bad\0sock')).toBeNull();
  });

  test('sdNotify sends datagram directly via libc FFI on Linux and closes fd', () => {
    const calls: string[] = [];
    let closedFd = -1;
    let capturedLen = 0;
    let capturedAddrLen = 0;
    let fallbackCalled = false;

    const fakeLibc: LibcNotifySymbols = {
      socket: (domain, type, protocol) => {
        calls.push(`socket(${domain},${type},${protocol})`);
        expect(domain).toBe(AF_UNIX);
        expect(type).toBe(SOCK_DGRAM | SOCK_CLOEXEC);
        expect(protocol).toBe(0);
        return 42;
      },
      sendto: (fd, _buf, len, flags, _addr, addrlen) => {
        calls.push(`sendto(${fd})`);
        expect(fd).toBe(42);
        expect(flags).toBe(0);
        capturedLen = Number(len);
        capturedAddrLen = addrlen;
        return BigInt(capturedLen);
      },
      close: (fd) => {
        calls.push(`close(${fd})`);
        closedFd = fd;
        return 0;
      },
    };

    const ok = sdNotify('READY=1', {
      platform: 'linux',
      env: { NOTIFY_SOCKET: '@systemd.test.notify' },
      loadLibc: () => fakeLibc,
      fallbackSpawn: () => { fallbackCalled = true; return true; },
    });

    expect(ok).toBe(true);
    expect(fallbackCalled).toBe(false);
    expect(calls).toEqual([`socket(${AF_UNIX},${SOCK_DGRAM | SOCK_CLOEXEC},0)`, 'sendto(42)', 'close(42)']);
    expect(closedFd).toBe(42);
    expect(capturedLen).toBe(Buffer.byteLength('READY=1', 'utf8'));
    expect(capturedAddrLen).toBe(2 + 1 + Buffer.byteLength('systemd.test.notify', 'utf8'));
  });

  test('sdNotify handles invalid/unreachable sockets safely without throwing or spawning fallback', () => {
    let fallbackCalled = false;
    let closedFd = -1;

    // 1. Socket path too long -> returns false immediately without calling libc or fallback.
    expect(sdNotify('WATCHDOG=1', {
      platform: 'linux',
      env: { NOTIFY_SOCKET: `/${'x'.repeat(200)}` },
      loadLibc: () => { throw new Error('should not load libc'); },
      fallbackSpawn: () => { fallbackCalled = true; return true; },
    })).toBe(false);
    expect(fallbackCalled).toBe(false);

    // 2. Unreachable socket (sendto returns -1n) -> closes fd, returns false, does not throw or fallback.
    const unreachableLibc: LibcNotifySymbols = {
      socket: () => 9,
      sendto: () => -1n,
      close: (fd) => { closedFd = fd; return 0; },
    };
    expect(sdNotify('WATCHDOG=1', {
      platform: 'linux',
      env: { NOTIFY_SOCKET: '/run/does-not-exist/notify' },
      loadLibc: () => unreachableLibc,
      fallbackSpawn: () => { fallbackCalled = true; return true; },
    })).toBe(false);
    expect(closedFd).toBe(9);
    expect(fallbackCalled).toBe(false);

    // 3. socket() returns -1 -> returns false without fallback.
    expect(sdNotify('READY=1', {
      platform: 'linux',
      env: { NOTIFY_SOCKET: '/run/systemd/notify' },
      loadLibc: () => ({ socket: () => -1, sendto: () => -1n, close: () => 0 }),
      fallbackSpawn: () => { fallbackCalled = true; return true; },
    })).toBe(false);
    expect(fallbackCalled).toBe(false);
  });

  test('sdNotify falls back to systemd-notify only when FFI itself fails', () => {
    const fallbackCalls: [string, string][] = [];
    const ok = sdNotify('READY=1', {
      platform: 'linux',
      env: { NOTIFY_SOCKET: '/run/systemd/notify' },
      loadLibc: () => { throw new Error('dlopen failed'); },
      fallbackSpawn: (sock, state) => { fallbackCalls.push([sock, state]); return true; },
    });
    expect(ok).toBe(true);
    expect(fallbackCalls).toEqual([['/run/systemd/notify', 'READY=1']]);

    // Ensure Pointer type import stays used for strict TS checks.
    const _unused: Pointer | null = null;
    expect(_unused).toBeNull();
  });
});
