// Item icons come at run time from the sprite route of the rs-sdk engine web server
// (GET /sprite/item/{id}.png, the same origin that serves the webclient). They stay in memory
// only: the repo holds no game art.
import { asBuffer } from '../shared/runtime';
import { isPng } from './schema';
export { isPng };

export type FetchLike = (url: string, init?: { signal?: AbortSignal; redirect?: RequestRedirect }) => Promise<{
  ok: boolean;
  status?: number;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

interface LoadResult {
  url: string | null;
  serverDown: boolean;
}

async function readArrayBufferWithSignal(
  res: { arrayBuffer(): Promise<ArrayBuffer> },
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  abortPromise?.catch(() => {});
  try {
    const ab = await (abortPromise ? Promise.race([res.arrayBuffer(), abortPromise]) : res.arrayBuffer());
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    if (ab.byteLength > maxBytes) return null;
    return new Uint8Array(ab);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

async function readLimited(body: ReadableStream<Uint8Array>, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          void reader.cancel().catch(() => {});
          reject(signal.reason ?? new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  abortPromise?.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await (abortPromise ? Promise.race([reader.read(), abortPromise]) : reader.read());
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  } catch (err) {
    if (signal?.aborted) {
      void reader.cancel().catch(() => {});
      throw err;
    }
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

export interface IconCacheOptions {
  // Origin of the game host, for example "http://localhost:8888". Without it, cards have no icons.
  iconHost?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Default total time budget for getMany() across all waves. Default 10_000 ms. */
  budgetMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  // A failed id is not asked for again until this time passes.
  retryAfterMs?: number;
  now?: () => number;
}

export function iconOrigin(iconHost: string): string {
  const u = new URL(iconHost);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`icon host must be http or https: ${u.protocol}`);
  return u.origin;
}

function isValidItemId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id <= 999_999;
}

export function itemIconUrl(origin: string, id: number): string {
  if (!isValidItemId(id)) throw new Error(`bad item id: ${id}`);
  return `${origin}/sprite/item/${id}.png`;
}

export class IconCache {
  private readonly origin: string | null;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly defaultBudgetMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly retryAfterMs: number;
  private readonly now: () => number;
  private readonly hits = new Map<number, string>();
  private readonly failedAt = new Map<number, number>();
  private readonly inflight = new Map<number, Promise<LoadResult>>();

  constructor(opts: IconCacheOptions = {}) {
    this.origin = opts.iconHost ? iconOrigin(opts.iconHost) : null;
    this.fetchFn = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = opts.timeoutMs ?? 3_000;
    this.defaultBudgetMs = opts.budgetMs ?? 10_000;
    this.maxEntries = opts.maxEntries ?? 512;
    this.maxBytes = opts.maxBytes ?? 64 * 1024;
    this.retryAfterMs = opts.retryAfterMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.hits.size;
  }

  // A data: URL of the PNG, or null when there is no icon host or the fetch failed.
  async get(id: number): Promise<string | null> {
    return (await this.getWithBudget(id, this.timeoutMs, true)).url;
  }

  private async getWithBudget(id: number, maxWaitMs: number, poisonOnAbort: boolean): Promise<LoadResult> {
    if (!this.origin || !isValidItemId(id)) return { url: null, serverDown: false };
    const hit = this.hits.get(id);
    if (hit !== undefined) {
      // Refresh the order of the Map, so the oldest entry is the least recently used.
      this.hits.delete(id);
      this.hits.set(id, hit);
      return { url: hit, serverDown: false };
    }
    const failed = this.failedAt.get(id);
    if (failed !== undefined && this.now() - failed < this.retryAfterMs) return { url: null, serverDown: false };
    const isFullTimeout = maxWaitMs >= this.timeoutMs;
    let p = this.inflight.get(id);
    if (!p) {
      const effectiveTimeout = Math.max(1, Math.min(this.timeoutMs, maxWaitMs));
      p = this.load(id, effectiveTimeout, poisonOnAbort);
      if (isFullTimeout) {
        p = p.finally(() => this.inflight.delete(id));
        this.inflight.set(id, p);
      }
      return p;
    }
    if (isFullTimeout) return p;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<LoadResult>((resolve) => {
          timer = setTimeout(() => resolve({ url: null, serverDown: true }), Math.max(1, maxWaitMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async getMany(ids: readonly number[], opts?: { budgetMs?: number }): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!this.origin || ids.length === 0) return out;
    const toFetch: number[] = [];
    const seen = new Set<number>();
    for (const id of ids) {
      if (!isValidItemId(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const hit = this.hits.get(id);
      if (hit !== undefined) {
        this.hits.delete(id);
        this.hits.set(id, hit);
        out[String(id)] = hit;
        continue;
      }
      const failed = this.failedAt.get(id);
      if (failed !== undefined && this.now() - failed < this.retryAfterMs) continue;
      toFetch.push(id);
    }

    const budgetMs = opts?.budgetMs ?? this.defaultBudgetMs;
    const startedAt = this.now();
    const CONCURRENCY = 8;
    for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
      const elapsed = this.now() - startedAt;
      if (elapsed >= budgetMs) break;
      const remaining = Math.max(1, budgetMs - elapsed);
      const wave = toFetch.slice(i, i + CONCURRENCY);
      const poisonOnAbort = remaining >= this.timeoutMs;
      const results = await Promise.all(wave.map((id) => this.getWithBudget(id, remaining, poisonOnAbort)));
      let allServerDown = wave.length >= CONCURRENCY;
      for (let j = 0; j < wave.length; j++) {
        const r = results[j]!;
        if (r.url) {
          out[String(wave[j]!)] = r.url;
        }
        if (!r.serverDown) allServerDown = false;
      }
      // Short-circuit remaining waves only when every fetch in a full wave failed due to transport/5xx/timeout.
      if (allServerDown) break;
    }
    return out;
  }

  private async load(id: number, timeoutMs: number, poisonOnAbort: boolean): Promise<LoadResult> {
    if (!isValidItemId(id)) return { url: null, serverDown: false };
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    try {
      const res = await this.fetchFn(itemIconUrl(this.origin!, id), { signal: ctrl.signal, redirect: 'error' });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        this.fail(id);
        return { url: null, serverDown: res.status !== undefined && res.status >= 500 };
      }
      const type = (res.headers.get('content-type') ?? '').trim().toLowerCase();
      if (!type.startsWith('image/png')) {
        await res.body?.cancel().catch(() => {});
        return { url: this.fail(id), serverDown: false };
      }
      const len = res.headers.get('content-length');
      if (len !== null) {
        const n = Number(len);
        if (Number.isFinite(n) && n > this.maxBytes) {
          await res.body?.cancel().catch(() => {});
          return { url: this.fail(id), serverDown: false };
        }
      }
      const bytes = res.body
        ? await readLimited(res.body, this.maxBytes, ctrl.signal)
        : await readArrayBufferWithSignal(res, this.maxBytes, ctrl.signal);
      if (timedOut && !poisonOnAbort) return { url: null, serverDown: true };
      if (!bytes || bytes.length > this.maxBytes || !isPng(bytes)) return { url: this.fail(id), serverDown: false };
      const url = `data:image/png;base64,${asBuffer(bytes).toString('base64')}`;
      this.failedAt.delete(id);
      this.hits.set(id, url);
      while (this.hits.size > this.maxEntries) this.hits.delete(this.hits.keys().next().value!);
      return { url, serverDown: false };
    } catch {
      if (timedOut && !poisonOnAbort) return { url: null, serverDown: true };
      return { url: this.fail(id), serverDown: true };
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(id: number): null {
    const now = this.now();
    if (this.failedAt.size >= this.maxEntries) {
      const cutoff = now - this.retryAfterMs;
      for (const [k, at] of this.failedAt) {
        if (at <= cutoff) this.failedAt.delete(k);
      }
    }
    this.failedAt.delete(id);
    this.failedAt.set(id, now);
    while (this.failedAt.size > this.maxEntries) this.failedAt.delete(this.failedAt.keys().next().value!);
    return null;
  }
}
