import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  asBuffer,
  bounded,
  errText,
  EVENT_KINDS,
  isPlainObject,
  WAKE_KINDS,
  withDeadline,
  writeAtomic,
  type EventKind,
  type WakeKind,
} from './runtime';

const dirs: string[] = [];
const makeTmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'rs-runtime-test-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('errText', () => {
  test('extracts message from Error instances and stringifies other values', () => {
    expect(errText(new Error('boom'))).toBe('boom');
    expect(errText(new TypeError('bad type'))).toBe('bad type');
    expect(errText('plain string')).toBe('plain string');
    expect(errText(42)).toBe('42');
    expect(errText(null)).toBe('null');
  });
});

describe('asBuffer', () => {
  test('wraps a Uint8Array subview without copying extra bytes', () => {
    const backing = new Uint8Array([10, 20, 30, 40, 50]);
    const slice = backing.subarray(1, 4);
    const buf = asBuffer(slice);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect([...buf]).toEqual([20, 30, 40]);
    expect(buf.byteLength).toBe(3);
  });
});

describe('bounded', () => {
  test('returns undefined when work is undefined', async () => {
    expect(await bounded(undefined, 50)).toBeUndefined();
  });

  test('returns resolved value when work finishes before deadline', async () => {
    expect(await bounded(Promise.resolve('ok'), 100)).toBe('ok');
  });

  test('returns undefined when work rejects', async () => {
    expect(await bounded(Promise.reject(new Error('fail')), 100)).toBeUndefined();
  });

  test('returns undefined when work exceeds deadline', async () => {
    const never = new Promise<string>(() => {});
    const start = Date.now();
    expect(await bounded(never, 20)).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('writeAtomic', () => {
  test('writes and overwrites target without leaving temp files', () => {
    const dir = makeTmp();
    const target = join(dir, 'state.json');
    writeAtomic(target, '{"a":1}');
    expect(readFileSync(target, 'utf8')).toBe('{"a":1}');
    writeAtomic(target, '{"a":2}');
    expect(readFileSync(target, 'utf8')).toBe('{"a":2}');
    expect(readdirSync(dir)).toEqual(['state.json']);
  });

  test('cleans up temp file when rename target directory does not exist', () => {
    const dir = makeTmp();
    const missing = join(dir, 'no-such-dir', 'state.json');
    expect(() => writeAtomic(missing, 'x')).toThrow();
    expect(existsSync(`${missing}.tmp.${process.pid}`)).toBe(false);
  });
});

describe('isPlainObject', () => {
  test('accepts plain objects and rejects null, arrays, and primitives', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);

    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject([1, 2])).toBe(false);
    expect(isPlainObject('obj')).toBe(false);
    expect(isPlainObject(42)).toBe(false);
    expect(isPlainObject(true)).toBe(false);
    expect(isPlainObject(() => {})).toBe(false);
  });
});

describe('withDeadline', () => {
  test('resolves when work finishes before deadline', async () => {
    expect(await withDeadline(Promise.resolve(42), 100, 'timed out')).toBe(42);
  });

  test('propagates work rejection when work rejects before deadline', async () => {
    await expect(withDeadline(Promise.reject(new Error('work failed')), 100, 'timed out')).rejects.toThrow('work failed');
  });

  test('rejects with Error message when deadline elapses first and ignores late work rejection', async () => {
    let rejectLate!: (err: Error) => void;
    const late = new Promise<void>((_, reject) => { rejectLate = reject; });
    await expect(withDeadline(late, 15, 'took too long')).rejects.toThrow('took too long');
    rejectLate(new Error('late failure'));
    await Promise.resolve();
  });

  test('supports custom error factory on timeout', async () => {
    class CustomTimeoutError extends Error {}
    const never = new Promise<never>(() => {});
    await expect(withDeadline(never, 15, () => new CustomTimeoutError('custom'))).rejects.toBeInstanceOf(CustomTimeoutError);
  });
});

describe('WAKE_KINDS and EVENT_KINDS', () => {
  test('expose canonical wake and event kind lists matching loop/wakes/diff', () => {
    expect(WAKE_KINDS).toEqual(["instruction", "timer", "trigger", "trigger_urgent", "review", "autopilot", "continue"]);
    expect(EVENT_KINDS).toEqual(["level_up", "total_level", "death", "item_gain", "instruction_done", "quest"]);
    const wake: WakeKind = WAKE_KINDS[0];
    const event: EventKind = EVENT_KINDS[0];
    expect(wake).toBe('instruction');
    expect(event).toBe('level_up');
  });
});
