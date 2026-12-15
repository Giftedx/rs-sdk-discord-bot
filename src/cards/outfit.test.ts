import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { readOutfit } from '../shared/outfit';
import { renderOutfit } from './outfit';

const outfit = { gender: 0, parts: [586,0,1064,2914,587,0,0,1585,0,1571,298,271],
  colours: [54193,38430,12,4626,8076,38802], ready: 808 };

test('accept only fixed size numeric outfits and reject the NPC transformation sentinel', () => {
  expect(readOutfit({ ...outfit, extra: 'ignored' })).toEqual(outfit);
  for (const change of [{ gender: 2 }, { ready: -1 }, { parts: [256] }, { colours: Array(6) },
    { parts: [65535, ...outfit.parts.slice(1)] }, { colours: [0,0,0,0,0,NaN] }]) {
    expect(readOutfit({ ...outfit, ...change })).toBeNull();
  }
});

test('player models honour kit and worn parts, item colours and idle pose', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/idk.pack', import.meta.url))) return;
  const png = PNG.sync.read(Buffer.from(await renderOutfit(outfit)));
  expect(png.height).toBeGreaterThan(png.width);
  expect(png.data[3]).toBe(0);
  // The still shares the turn's opening angle. Both boots must touch the
  // same row, with clear space between them even in the asymmetric idle pose.
  const floor = Array.from({ length: png.width }, (_, x) => png.data[((png.height - 1) * png.width + x) * 4 + 3]);
  const contacts = floor.filter((alpha, x) => alpha && !floor[x - 1]);
  expect(contacts).toHaveLength(2);
  // Adamant platelegs use the same geometry as other metals. This catches a missing RGB15 conversion.
  let green = 0;
  for (let i = Math.ceil(png.height * 0.55) * png.width * 4; i < png.data.length; i += 4) {
    if (png.data[i+1] > png.data[i] + 10 && png.data[i+1] > png.data[i+2] + 10) green++;
  }
  expect(green).toBeGreaterThan(500);
  const other = await renderOutfit({ ...outfit, gender: 1, parts: [0,0,0,2914,312,0,317,326,302,324,335,0] });
  expect(other.length).toBeGreaterThan(1000);
  await expect(renderOutfit({ ...outfit, ready: 65534 })).rejects.toThrow();
}, 15_000);
