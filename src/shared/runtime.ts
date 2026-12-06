// Small shared runtime utilities used across bot, discord, gamelink, and agent modules.
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';

/** Extracts a readable message from an unknown thrown value. */
export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Views a Uint8Array slice as a Node Buffer without copying. */
export function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Awaits work up to ms, resolving to undefined on timeout or rejection. */
export async function bounded<T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!work) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => undefined),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Writes data to a sibling temp file and renames it into place atomically. */
export function writeAtomic(file: string, data: string, mode = 0o600): void {
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, data, { mode });
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

/** Returns true when `value` is a non-null, non-array object. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Races `work` against a timeout of `ms`, rejecting with `onTimeout` if the deadline elapses first. */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  onTimeout: string | (() => Error) = 'Operation timed out',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(typeof onTimeout === 'function' ? onTimeout() : new Error(onTimeout)), ms);
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Canonical agent wake kinds shared across agent loop and orchestrator wakes. A 'continue' wake is the
 * next step of a player instruction that the AI finished with status "more" (src/shared/continuation.ts).
 */
export const WAKE_KINDS = ['instruction', 'timer', 'trigger', 'trigger_urgent', 'review', 'autopilot', 'continue'] as const;
export type WakeKind = (typeof WAKE_KINDS)[number];

/** Canonical game event kinds emitted by state diffing and instruction completion. */
export const EVENT_KINDS = ['level_up', 'total_level', 'death', 'item_gain', 'instruction_done', 'quest'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
