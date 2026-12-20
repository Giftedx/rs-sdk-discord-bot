import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { npcPortraits } from './npc-portraits';

test('overlapping inspections share work, only missing types render and failures can retry', async () => {
  const batches: number[][] = [];
  const load = npcPortraits(async ids => {
    batches.push(ids);
    if (batches.length === 3) throw new Error('temporarily unavailable');
    return {};
  });
  const rows = (...ids: number[]) => ids.map(npcId => ({ npcId }));
  await Promise.all([load(rows(0, 0, 62)), load(rows(62, 510))]);
  await load(rows(0, -1, NaN, 65536));
  expect(await load(rows(799))).toEqual({});
  await load(rows(799));
  expect(batches).toEqual([[0, 62], [510], [799], [799]]);
});

test('client models give distinct transparent dialogue heads and standing creatures', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/npc.pack', import.meta.url))) return;
  const load = npcPortraits();
  const icons = await load([0, 510, 799, 62, 99, 65535].map(npcId => ({ npcId })));
  expect(icons['npc:65535']).toBeUndefined();
  expect(new Set(Object.values(icons)).size).toBe(5);
  for (const id of [0, 510, 799, 62, 99]) {
    const png = PNG.sync.read(Buffer.from(icons['npc:' + id].split(',')[1], 'base64'));
    expect([png.width, png.height]).toEqual([96, 96]);
    expect(png.data[3]).toBe(0);
    expect(png.data.some((v, i) => i % 4 === 3 && v === 255)).toBeTrue();
  }
}, 15_000);

test('pre-aborted signal skips rendering and cache hits refresh LRU order', async () => {
  const batches: number[][] = [];
  const load = npcPortraits(async ids => {
    batches.push(ids);
    return {};
  });
  // Pre-aborted signal must skip queueing and rendering completely.
  const abortedLoad = npcPortraits(async ids => {
    batches.push(ids);
    return {};
  }, AbortSignal.abort());
  expect(await abortedLoad([{ npcId: 1 }])).toEqual({});
  expect(batches).toEqual([]);

  // Fill cache with 128 entries (0..127), in batches of 8.
  for (let start = 0; start < 128; start += 8) {
    await load(Array.from({ length: 8 }, (_, i) => ({ npcId: start + i })));
  }
  const before = batches.length;
  // Touch entry 0 so it becomes most recently used; entry 1 is now LRU.
  await load([{ npcId: 0 }]);
  expect(batches.length).toBe(before);
  // Insert entry 128, evicting entry 1 (not entry 0).
  await load([{ npcId: 128 }]);
  expect(batches.length).toBe(before + 1);
  // Entry 0 must still be cached; entry 1 must trigger a re-render.
  await load([{ npcId: 0 }]);
  expect(batches.length).toBe(before + 1);
  await load([{ npcId: 1 }]);
  expect(batches.length).toBe(before + 2);
  expect(batches.at(-1)).toEqual([1]);
});
