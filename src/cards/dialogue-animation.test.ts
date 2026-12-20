import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { animateDialogue } from './dialogue-animation';
import { CARD_SIZES, type DialogueCard } from './schema';

const bare = { gender: 0, hat: 0, cape: 0, hair: 263, jaw: 268, hairColour: 11, skinColour: 0 };

interface GifFrameRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function parseGifFrames(bytes: Uint8Array): GifFrameRect[] {
  const buf = Buffer.from(bytes);
  expect(buf.subarray(0, 6).toString('ascii')).toBe('GIF89a');
  let pos = 13;
  const packed = buf[10]!;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  const frames: GifFrameRect[] = [];
  while (pos < buf.length) {
    const tag = buf[pos++]!;
    if (tag === 0x3b) break;
    if (tag === 0x21) {
      pos++; // extension label
      while (buf[pos] !== 0) pos += 1 + buf[pos]!;
      pos++; // block terminator
      continue;
    }
    if (tag !== 0x2c) throw new Error(`unexpected GIF block 0x${tag.toString(16)} at ${pos - 1}`);
    const left = buf.readUInt16LE(pos);
    const top = buf.readUInt16LE(pos + 2);
    const width = buf.readUInt16LE(pos + 4);
    const height = buf.readUInt16LE(pos + 6);
    const imgPacked = buf[pos + 8]!;
    pos += 9;
    if (imgPacked & 0x80) pos += 3 * (1 << ((imgPacked & 0x07) + 1));
    pos++; // LZW minimum code size
    while (buf[pos] !== 0) pos += 1 + buf[pos]!;
    pos++; // block terminator
    frames.push({ left, top, width, height });
  }
  expect(buf.at(-1)).toBe(0x3b);
  return frames;
}

function makeParchmentPng(width: number, height: number): Uint8Array {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      png.data[i] = 220;
      png.data[i + 1] = 205 - Math.floor((y / height) * 15);
      png.data[i + 2] = 170;
      png.data[i + 3] = 255;
    }
  }
  return new Uint8Array(PNG.sync.write(png));
}

test('animates dialogue speakers as sub-rect GIF89a patches and falls back on unknown seq, bad rect, or abort', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/seq.pack', import.meta.url))) return;
  const width = CARD_SIZES.dialogue.width;
  const height = 260;
  const png = makeParchmentPng(width, height);
  const card: DialogueCard = {
    chathead: bare,
    lines: [
      { player: false, speaker: 'Hans', npcId: 0, sequence: 588, text: 'Welcome to Lumbridge.' },
      { player: true, speaker: 'Adventurer', sequence: 567, text: 'Hello!' },
    ],
  };
  const portraits = [
    { x: 16, y: 12, size: 78 },
    { x: width - 94, y: 120, size: 78 },
  ];

  const out = await animateDialogue({ png, card, portraits });
  const frames = parseGifFrames(out);
  expect(frames.length).toBeGreaterThan(2);
  expect(frames[0]).toEqual({ left: 0, top: 0, width, height });
  const subRects = frames.slice(1);
  expect(subRects.every(f => f.width === 78 && f.height === 78)).toBe(true);
  expect(subRects.some(f => f.left === portraits[0]!.x && f.top === portraits[0]!.y)).toBe(true);
  expect(subRects.some(f => f.left === portraits[1]!.x && f.top === portraits[1]!.y)).toBe(true);

  const unknownSeq: DialogueCard = {
    chathead: bare,
    lines: [{ player: true, speaker: 'Adventurer', sequence: 65534, text: 'No such anim.' }],
  };
  expect(await animateDialogue({ png, card: unknownSeq, portraits: [portraits[0]!] })).toEqual(png);

  const aborted = AbortSignal.abort();
  expect(await animateDialogue({ png, card, portraits }, aborted)).toEqual(png);

  const outOfBounds = [{ x: 0, y: 12, size: 78 }, null];
  expect(await animateDialogue({ png, card, portraits: outOfBounds })).toEqual(png);
}, 20_000);
