import { describe, expect, test } from 'bun:test';
import { type FetchLike, IconCache, iconOrigin, itemIconUrl } from './icons';
import { isPng } from './schema';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function fakeFetch(handler: (url: string) => { ok?: boolean; status?: number; type?: string; body?: Uint8Array } | Error) {
  const calls: string[] = [];
  const fn: FetchLike = async url => {
    calls.push(url);
    const r = handler(url);
    if (r instanceof Error) throw r;
    const body = r.body ?? PNG;
    const ok = r.ok ?? true;
    return {
      ok,
      status: r.status ?? (ok ? 200 : 404),
      headers: { get: (n: string) => (n === 'content-type' ? (r.type ?? 'image/png') : null) },
      arrayBuffer: async () => body.slice().buffer,
    };
  };
  return { fn, calls };
}

describe('icon helpers', () => {
  test('builds the sprite URL and checks the origin', () => {
    expect(itemIconUrl(iconOrigin('http://localhost:8888/bot?x=1'), 995)).toBe('http://localhost:8888/sprite/item/995.png');
    expect(() => iconOrigin('file:///etc/passwd')).toThrow(/http/);
    expect(() => itemIconUrl('http://h', -1)).toThrow(/bad item id/);
    expect(() => itemIconUrl('http://h', 1.5)).toThrow(/bad item id/);
  });

  test('isPng checks the magic bytes', () => {
    expect(isPng(PNG)).toBe(true);
    expect(isPng(new Uint8Array([1, 2, 3]))).toBe(false);
  });
});

describe('IconCache', () => {
  test('returns null without an icon host and makes no fetch', async () => {
    const f = fakeFetch(() => ({}));
    const c = new IconCache({ fetch: f.fn });
    expect(await c.get(1)).toBeNull();
    expect(f.calls).toEqual([]);
  });

  test('fetches once, then serves from memory', async () => {
    const f = fakeFetch(() => ({}));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    const [a, b] = await Promise.all([c.get(995), c.get(995)]);
    expect(a).toStartWith('data:image/png;base64,');
    expect(b).toBe(a);
    expect(await c.get(995)).toBe(a);
    expect(f.calls).toEqual(['http://game:8888/sprite/item/995.png']);
  });

  test('rejects a non-PNG body, a wrong type, a large body and a failed response', async () => {
    const big = new Uint8Array(70_000);
    big.set(PNG);
    const f = fakeFetch(url => {
      if (url.includes('/1.png')) return { body: new Uint8Array([60, 104]) };
      if (url.includes('/2.png')) return { type: 'text/html' };
      if (url.includes('/3.png')) return { body: big };
      if (url.includes('/4.png')) return { ok: false };
      return new Error('network down');
    });
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    for (const id of [1, 2, 3, 4, 5]) expect(await c.get(id)).toBeNull();
    expect(c.size).toBe(0);
  });

  test('waits before it asks for a failed id again', async () => {
    let now = 0;
    let fail = true;
    const f = fakeFetch(() => (fail ? new Error('down') : {}));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn, retryAfterMs: 1000, now: () => now });
    expect(await c.get(7)).toBeNull();
    fail = false;
    expect(await c.get(7)).toBeNull();
    expect(f.calls.length).toBe(1);
    now = 1000;
    expect(await c.get(7)).not.toBeNull();
    expect(f.calls.length).toBe(2);
  });

  test('drops the least recently used entry above the limit', async () => {
    const f = fakeFetch(() => ({}));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn, maxEntries: 2 });
    await c.get(1);
    await c.get(2);
    await c.get(1);
    await c.get(3);
    expect(c.size).toBe(2);
    await c.get(1);
    expect(f.calls.length).toBe(3);
    await c.get(2);
    expect(f.calls.length).toBe(4);
  });

  test('getMany leaves out the ids without an icon', async () => {
    const f = fakeFetch(url => (url.includes('/2.png') ? { ok: false } : {}));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    expect(Object.keys(await c.getMany([1, 2, 3])).sort()).toEqual(['1', '3']);
  });

  test('rejects responses whose content-length or streamed body exceeds maxBytes, and disables redirects', async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const fn: FetchLike = async (url, init) => {
      redirects.push(init?.redirect);
      if (url.includes('/10.png')) {
        return {
          ok: true,
          headers: { get: n => (n === 'content-type' ? 'image/png' : n === 'content-length' ? '999999' : null) },
          arrayBuffer: async () => { throw new Error('should not buffer'); },
        };
      }
      return {
        ok: true,
        headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
        body: new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(PNG);
            ctrl.enqueue(new Uint8Array(70_000));
            ctrl.close();
          },
        }),
        arrayBuffer: async () => { throw new Error('should stream'); },
      };
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn });
    expect(await c.get(10)).toBeNull();
    expect(await c.get(11)).toBeNull();
    expect(redirects).toEqual(['error', 'error']);
  });

  test('getMany caps concurrent fetches to 8', async () => {
    let active = 0;
    let maxActive = 0;
    const fn: FetchLike = async () => {
      active++;
      if (active > maxActive) maxActive = active;
      await Bun.sleep(10);
      active--;
      return {
        ok: true,
        headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => PNG.slice().buffer,
      };
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn });
    const ids = Array.from({ length: 24 }, (_, i) => i + 1);
    const out = await c.getMany(ids);
    expect(Object.keys(out)).toHaveLength(24);
    expect(maxActive).toBeLessThanOrEqual(8);
    expect(maxActive).toBeGreaterThan(1);
  });

  test('cancels response body on non-ok, wrong content-type, and oversized content-length', async () => {
    let canceled = 0;
    const makeStream = () => new ReadableStream<Uint8Array>({
      cancel() { canceled++; },
    });
    const fn: FetchLike = async url => {
      if (url.includes('/1.png')) {
        return { ok: false, headers: { get: () => null }, body: makeStream(), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      if (url.includes('/2.png')) {
        return { ok: true, headers: { get: n => (n === 'content-type' ? 'text/plain' : null) }, body: makeStream(), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return { ok: true, headers: { get: n => (n === 'content-type' ? 'image/png' : n === 'content-length' ? '999999' : null) }, body: makeStream(), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn });
    expect(await c.get(1)).toBeNull();
    expect(await c.get(2)).toBeNull();
    expect(await c.get(3)).toBeNull();
    expect(canceled).toBe(3);
  });

  test('getMany short-circuits remaining waves when a full wave fails', async () => {
    const f = fakeFetch(() => new Error('ECONNREFUSED'));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    const ids = Array.from({ length: 24 }, (_, i) => i + 1);
    const out = await c.getMany(ids);
    expect(out).toEqual({});
    expect(f.calls).toHaveLength(8);
  });

  test('getMany respects budgetMs without poisoning failedAt on caller-budget abort', async () => {
    let calls = 0;
    const fn: FetchLike = async (_url, init) => {
      calls++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            ok: true,
            headers: { get: (n) => (n === 'content-type' ? 'image/png' : null) },
            arrayBuffer: async () => PNG.slice().buffer,
          });
        }, 80);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn, timeoutMs: 3_000 });
    const t0 = Date.now();
    const out = await c.getMany(Array.from({ length: 16 }, (_, i) => i + 1), { budgetMs: 25 });
    const elapsed = Date.now() - t0;
    expect(out).toEqual({});
    expect(calls).toBe(8);
    expect(elapsed).toBeLessThan(200);

    // Caller-budget abort did not poison failedAt: a subsequent get() with normal timeout succeeds.
    expect(await c.get(1)).toStartWith('data:image/png;base64,');
  });

  test('F-023: does not poison failedAt when body ReadableStream stalls and is aborted by budgetMs', async () => {
    let calls = 0;
    const fn: FetchLike = async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: true,
          headers: { get: (n) => (n === 'content-type' ? 'image/png' : null) },
          body: new ReadableStream<Uint8Array>({
            start() {
              // Stalls indefinitely after headers resolve.
            },
          }),
          arrayBuffer: async () => { throw new Error('should stream'); },
        };
      }
      return {
        ok: true,
        headers: { get: (n) => (n === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => PNG.slice().buffer,
      };
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn, timeoutMs: 3_000 });
    const out = await c.getMany([1], { budgetMs: 25 });
    expect(out).toEqual({});
    expect(calls).toBe(1);

    expect(await c.get(1)).toStartWith('data:image/png;base64,');
    expect(calls).toBe(2);
  });

  test('F-027: accepts uppercase or parameter-suffixed image/png Content-Type headers', async () => {
    const f = fakeFetch((url) => (url.includes('/1.png') ? { type: 'IMAGE/PNG' } : { type: '  Image/Png; charset=utf-8 ' }));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    expect(await c.get(1)).toStartWith('data:image/png;base64,');
    expect(await c.get(2)).toStartWith('data:image/png;base64,');
  });

  test('F-015: 8 HTTP 404 items in first wave do not short-circuit remaining waves; 9th 200 icon succeeds', async () => {
    const f = fakeFetch((url) => (url.includes('/9.png') ? {} : { ok: false, status: 404 }));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    const out = await c.getMany([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(f.calls).toHaveLength(9);
    expect(Object.keys(out)).toEqual(['9']);
    expect(out['9']).toStartWith('data:image/png;base64,');
  });

  test('F-015: 8 HTTP 5xx items in first wave short-circuits remaining waves', async () => {
    const f = fakeFetch(() => ({ ok: false, status: 503 }));
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn });
    const out = await c.getMany([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(f.calls).toHaveLength(8);
    expect(out).toEqual({});
  });

  test('F-015: null response body still enforces maxBytes and respects signal abort', async () => {
    let calls = 0;
    const big = new Uint8Array(70_000);
    big.set(PNG);
    const fn: FetchLike = async (url) => {
      calls++;
      if (url.includes('/1.png')) {
        return {
          ok: true,
          status: 200,
          headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
          body: null,
          arrayBuffer: async () => big.slice().buffer,
        };
      }
      if (url.includes('/2.png')) {
        return {
          ok: true,
          status: 200,
          headers: { get: n => (n === 'content-type' ? 'image/png' : n === 'content-length' ? '999999' : null) },
          body: null,
          arrayBuffer: async () => { throw new Error('should not buffer oversized content-length'); },
        };
      }
      if (calls === 3) {
        return {
          ok: true,
          status: 200,
          headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
          body: null,
          arrayBuffer: () => new Promise<ArrayBuffer>(() => {}), // stalls indefinitely
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
        body: null,
        arrayBuffer: async () => PNG.slice().buffer,
      };
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn, timeoutMs: 3_000 });
    expect(await c.get(1)).toBeNull();
    expect(await c.get(2)).toBeNull();
    expect(await c.getMany([3], { budgetMs: 25 })).toEqual({});
    // Stalled null-body fetch aborted by budgetMs did not poison failedAt.
    expect(await c.get(3)).toStartWith('data:image/png;base64,');
  });

  test('F-008: invalid item IDs do not poison failedAt or count as serverDown in getMany()', async () => {
    const f = fakeFetch((url) => {
      if (url.includes('/10.png') || url.includes('/20.png')) return { ok: false, status: 404 };
      return {};
    });
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: f.fn, maxEntries: 2, retryAfterMs: 60_000 });

    // Fill failedAt to maxEntries with valid failing IDs 10 and 20.
    expect(await c.get(10)).toBeNull();
    expect(await c.get(20)).toBeNull();
    expect(f.calls).toHaveLength(2);

    // 8 invalid IDs followed by valid ID 995 must not count as serverDown or evict 10/20 from failedAt.
    const invalidIds = [-1, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1_000_000, 2_000_000];
    const out = await c.getMany([...invalidIds, 995]);
    expect(Object.keys(out)).toEqual(['995']);
    expect(out['995']).toStartWith('data:image/png;base64,');
    expect(f.calls).toEqual([
      'http://game:8888/sprite/item/10.png',
      'http://game:8888/sprite/item/20.png',
      'http://game:8888/sprite/item/995.png',
    ]);

    // Direct get() on invalid IDs must also skip fetch and leave failedAt untouched.
    expect(await c.get(-3)).toBeNull();
    expect(await c.get(1_000_000)).toBeNull();
    expect(await c.get(10)).toBeNull();
    expect(await c.get(20)).toBeNull();
    expect(f.calls).toHaveLength(3);

    // Boundary valid IDs 0 and 999_999 remain accepted.
    expect(await c.get(0)).toStartWith('data:image/png;base64,');
    expect(await c.get(999_999)).toStartWith('data:image/png;base64,');
    expect(f.calls).toHaveLength(5);
  });

  test('short-budget caller never poisons a concurrent full-timeout get()', async () => {
    let calls = 0;
    const fn: FetchLike = async (_url, init) => {
      calls++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            ok: true,
            headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
            arrayBuffer: async () => PNG.slice().buffer,
          });
        }, 80);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    };
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn, timeoutMs: 3_000 });
    const [shortOut, fullOut] = await Promise.all([
      c.getMany([42], { budgetMs: 25 }),
      c.get(42),
    ]);
    expect(shortOut).toEqual({});
    expect(fullOut).toStartWith('data:image/png;base64,');
    expect(calls).toBe(2);
  });

  test('aborted stream whose cancel() hangs does not stall readLimited()', async () => {
    const fn: FetchLike = async () => ({
      ok: true,
      headers: { get: n => (n === 'content-type' ? 'image/png' : null) },
      body: new ReadableStream<Uint8Array>({
        start() {},
        cancel: () => new Promise<void>(() => {}),
      }),
      arrayBuffer: async () => { throw new Error('should stream'); },
    });
    const c = new IconCache({ iconHost: 'http://game:8888', fetch: fn, timeoutMs: 3_000 });
    const t0 = Date.now();
    expect(await c.getMany([7], { budgetMs: 25 })).toEqual({});
    expect(Date.now() - t0).toBeLessThan(250);
  });
});
