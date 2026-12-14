import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { renderChathead } from '../cards/chathead';
import { readChathead } from '../shared/chathead';
import { avatarSync, type AvatarRecord } from './avatar';

const bare = { gender: 0, hat: 0, cape: 0, hair: 263, jaw: 268, hairColour: 11, skinColour: 0 };
const helm = { ...bare, hat: 512 + 3751, hair: 0 };
const images = { gif: Uint8Array.of(1), png: Uint8Array.of(2) };

test('only bounded appearance values cross the game link', () => {
  expect(readChathead({ ...bare, name: 'abc' })).toEqual(bare);
  for (const invalid of [null, { ...bare, jaw: NaN }, { ...bare, hat: 65535 },
    { ...bare, hair: 0 }, { ...bare, skinColour: 8 }, { ...bare, hairColour: -1 }]) {
    expect(readChathead(invalid)).toBeNull();
  }
});

test('equipment swaps, rest, cooldown, ordinary capes, haircuts, restart and stale renders', async () => {
  let now = 0, count = 0;
  let current: typeof bare | null = bare;
  let saved: AvatarRecord | null = null;
  let changeDuringRender = false;
  const start = () => avatarSync({
    now: () => now, read: async () => current, stopped: () => false, log() {},
    render: async h => {
      if (changeDuringRender) current = bare;
      return { ...images, gif: Uint8Array.of(h.hair, h.hat) };
    },
    upload: async data => { expect(data).toStartWith('data:image/gif;'); return 'a_' + ++count; },
    load: () => saved, save: value => { saved = value; },
  });
  let tick = start();
  await tick();
  current = helm;
  await tick();
  expect(count).toBe(0);
  await Promise.all([tick(), tick()]);
  expect(count).toBe(1);
  current = bare;
  await tick(); await tick();
  expect(count).toBe(1);
  now += 100_000;
  await tick(); await tick();
  expect(count).toBe(2);
  tick = start();
  now += 100_000;
  current = { ...bare, cape: 512 + 1007 };
  await tick(); await tick();
  expect(count).toBe(2);
  current = { ...bare, hairColour: 1 };
  await tick(); await tick();
  expect(count).toBe(2);
  current = { ...bare, hair: 258 };
  await tick();
  current = null;
  await tick();
  current = { ...bare, hair: 258 };
  await tick();
  expect(count).toBe(2);
  await tick();
  expect(count).toBe(3);
  now += 100_000;
  current = helm;
  changeDuringRender = true;
  await tick(); await tick();
  expect(count).toBe(3);
});

test('Discord rejects GIFs with 400, but rate limits do not trigger a PNG retry', async () => {
  for (const status of [400,429]) {
    const uploads: string[] = [];
    const tick = avatarSync({
      read: async () => bare, stopped: () => false, log() {}, render: async () => images,
      upload: async data => {
        uploads.push(data.split(';')[0]);
        if (uploads.length === 1) throw { status };
        return 'still';
      },
      load: () => null, save() {},
    });
    await tick(); await tick(); await tick();
    expect(uploads).toEqual(status === 400 ? ['data:image/gif','data:image/png'] : ['data:image/gif']);
  }
});

test('the pinned models produce distinct transparent portraits and looping GIFs', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/obj.pack', import.meta.url))) return;
  const a = await renderChathead(bare);
  const b = await renderChathead(helm);
  expect(Buffer.compare(a.gif,b.gif)).not.toBe(0);
  for (const { gif, png } of [a,b]) {
    const bytes = Buffer.from(gif);
    expect(bytes.subarray(0,6).toString()).toBe('GIF89a');
    expect(bytes.includes('NETSCAPE2.0')).toBe(true);
    expect(bytes.at(-1)).toBe(0x3b);
    const img = PNG.sync.read(Buffer.from(png));
    expect(img.width).toBe(256);
    expect(img.data[3]).toBe(0);
    expect(img.data[(128*256+128)*4+3]).toBe(255);
  }
}, 30_000);
