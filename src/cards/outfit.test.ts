import { test, expect } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { readOutfit } from '../shared/outfit';
import { CARD_DEVICE_SCALE, CARD_SIZES } from './schema';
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

test('turntable emits frame 0 full-card and frames 1..39 as positioned sub-rectangles', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/idk.pack', import.meta.url))) return;
  const scale = CARD_DEVICE_SCALE;
  const width = CARD_SIZES.equipment.width * scale;
  const height = 400 * scale;
  const bg = new PNG({ width, height });
  for (let i = 0; i < bg.data.length; i += 4) {
    bg.data[i] = 48; bg.data[i + 1] = 42; bg.data[i + 2] = 34; bg.data[i + 3] = 255;
  }
  const gif = Buffer.from(await renderOutfit(outfit, new Uint8Array(PNG.sync.write(bg))));
  expect(gif.subarray(0, 6).toString('ascii')).toBe('GIF89a');
  let pos = 13;
  if (gif[10]! & 0x80) pos += 3 * (1 << ((gif[10]! & 0x07) + 1));
  const rects: { left: number; top: number; width: number; height: number }[] = [];
  while (pos < gif.length) {
    const tag = gif[pos++]!;
    if (tag === 0x3b) break;
    if (tag === 0x21) {
      pos++;
      while (gif[pos] !== 0) pos += 1 + gif[pos]!;
      pos++;
      continue;
    }
    expect(tag).toBe(0x2c);
    rects.push({
      left: gif.readUInt16LE(pos),
      top: gif.readUInt16LE(pos + 2),
      width: gif.readUInt16LE(pos + 4),
      height: gif.readUInt16LE(pos + 6),
    });
    const imgPacked = gif[pos + 8]!;
    pos += 9;
    if (imgPacked & 0x80) pos += 3 * (1 << ((imgPacked & 0x07) + 1));
    pos++;
    while (gif[pos] !== 0) pos += 1 + gif[pos]!;
    pos++;
  }
  expect(gif.at(-1)).toBe(0x3b);
  expect(rects).toHaveLength(40);
  const span = 150 * scale;
  const tall = 280 * scale;
  const origin = Math.floor((height - tall) / 2 + 16 * scale) * width + (width - span) / 2;
  const expectedLeft = origin % width;
  const expectedTop = Math.floor(origin / width);
  expect(rects[0]).toEqual({ left: 0, top: 0, width, height });
  for (const r of rects.slice(1)) {
    expect(r).toEqual({ left: expectedLeft, top: expectedTop, width: span, height: tall });
  }
}, 20_000);
