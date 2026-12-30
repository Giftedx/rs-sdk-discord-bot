import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { Browser } from 'puppeteer';
import { renderOutfit } from '../cards/outfit';
import { isCardGif } from '../cards/schema';
import { SAMPLE_CARDS } from '../cards/samples';
import { cardUnlocks } from '../cards/skill-unlocks';
import { inventorySupplies } from '../cards/inventory-supplies';
import { CARD_DEVICE_SCALE, CARD_KINDS, CARD_MIN_HEIGHT, CARD_SIZES, EQUIP_SLOTS, CardDataError, cardIconIds, validateCardData } from '../cards/schema';
import { CARD_PAGE_HTML, MAX_ICON_CACHE } from '../cards/renderer';
import { allowCardRequest, cardHeight, MAX_PENDING_DRAWS, packWireIcons, type CardTab, openCardTab } from './card-tab';
import { launchBrowser } from './game-tab';

const T = 60_000;

describe('allowCardRequest', () => {
  test('allows only about:blank and data: URLs', () => {
    expect(allowCardRequest('about:blank')).toBe(true);
    expect(allowCardRequest('data:image/png;base64,AAAA')).toBe(true);
    expect(allowCardRequest('http://localhost:8888/sprite/item/1.png')).toBe(false);
    expect(allowCardRequest('https://example.com/font.woff2')).toBe(false);
    expect(allowCardRequest('file:///etc/passwd')).toBe(false);
  });
});

// The same switch as src/gamelink/game-tab.test.ts: RS_SKIP_BROWSER_TESTS=1 skips the tests
// that launch Chromium.
const SKIP_BROWSER = process.env.RS_SKIP_BROWSER_TESTS === '1';
const browserTest = SKIP_BROWSER ? test.skip : test;
// CARD_PNG_DIR, when set, receives one PNG per card for a look by eye.
const PNG_DIR = process.env.CARD_PNG_DIR;
// CARD_ICON_HOST, when set, takes icons from a real game host instead of the test server.
const LIVE_ICON_HOST = process.env.CARD_ICON_HOST;

// Keep sample item slots neutral when the preview has no game art.
const EMPTY_ICON = new Uint8Array(PNG.sync.write(new PNG({ width: 1, height: 1 })));
const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let tab: CardTab | undefined;
const seen: string[] = [];

function pngSize(b: Uint8Array): { width: number; height: number } {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

beforeAll(async () => {
  if (SKIP_BROWSER) return;
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push(path);
      if (/^\/sprite\/item\/\d+\.png$/.test(path)) return new Response(EMPTY_ICON, { headers: { 'content-type': 'image/png' } });
      return new Response('no', { status: 404 });
    },
  });
  browser = await launchBrowser();
  tab = await openCardTab(browser, { iconHost: LIVE_ICON_HOST ?? `http://127.0.0.1:${server.port}` });
}, T);

afterAll(async () => {
  await tab?.close();
  await browser?.close();
  await server?.stop(true);
}, T);

describe('card tab', () => {
  browserTest('draws each card at its width and at most its largest height', async () => {
    if (PNG_DIR) mkdirSync(PNG_DIR, { recursive: true });
    for (const kind of CARD_KINDS) {
      const png = await tab!.draw(kind, SAMPLE_CARDS[kind] as never);
      expect(png[0]).toBe(0x89);
      const { width, height } = CARD_SIZES[kind];
      const size = pngSize(png);
      expect(size.width).toBe(width * CARD_DEVICE_SCALE);
      expect(size.height).toBeGreaterThanOrEqual(CARD_MIN_HEIGHT * CARD_DEVICE_SCALE);
      expect(size.height).toBeLessThanOrEqual(height * CARD_DEVICE_SCALE);
      if (PNG_DIR) writeFileSync(join(PNG_DIR, `${kind}.png`), png);
    }
    if (!LIVE_ICON_HOST) {
      const want = new Set(CARD_KINDS.flatMap(k => {
        const data = validateCardData(k, SAMPLE_CARDS[k]);
        return [...cardIconIds(k, data), ...cardUnlocks(k, data).flatMap(u => u.items)];
      }));
      expect(seen.filter(p => p.startsWith('/sprite/item/')).sort()).toEqual([...want].map(id => `/sprite/item/${id}.png`).sort());
    }
  }, T);

  browserTest('a full inventory keeps all food, spell icons and requirements inside the card', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/obj.pack', import.meta.url))) return;
    const ids = [1891, 373, 554, 555, 556, 557, 563];
    const items = Array.from({ length: 28 }, (_, slot) => ({
      slot, id: ids[slot] ?? 600 + slot, name: 'Item ' + slot, count: slot >= 2 && slot <= 6 ? 2_147_483_647 : 1,
    }));
    const data = { items, magic: 61, health: { hp: 60, maxHp: 99 }, rightHandId: 3054 };
    const png = await tab!.draw('inventory', data);
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const layout = await page.evaluate(async payload => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object): Promise<number>; clearCard(): void };
      const height = await w.renderCard('inventory', payload, {});
      const icons = document.querySelectorAll('.teleports img').length;
      const clipped = Array.from(document.querySelectorAll('.teleports .more,.supply-title,.r .nm')).some(e => e.scrollWidth > e.clientWidth);
      const body = document.body.textContent;
      w.clearCard();
      return { height, icons, clipped, body };
    }, { ...data, supplies: inventorySupplies(data) });
    expect(layout.height).toBeLessThanOrEqual(CARD_SIZES.inventory.height);
    expect(pngSize(png).height).toBe(layout.height * CARD_DEVICE_SCALE);
    expect(layout.icons).toBe(7);
    expect(layout.clipped).toBe(false);
    expect(layout.body).toContain('4 bites');
    expect(layout.body).toContain('26 HP');
    expect(layout.body).toContain('39 HP missing');
  }, T);

  browserTest('receipt headings distinguish a completed step from a completed request', async () => {
    await tab!.draw('instruction_receipt', { ...SAMPLE_CARDS.instruction_receipt, ended: 'continuing' });
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const headings = await page.evaluate(async data => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object): Promise<number>; clearCard(): void };
      const result = [];
      for (const ended of ['continuing', 'blocked', 'incomplete', 'unsuccessful', 'unverified', 'reply', 'stopped', 'failed', undefined]) {
        await w.renderCard('instruction_receipt', { ...data, ended }, {});
        result.push(document.querySelector('.head .kicker')?.textContent);
      }
      w.clearCard();
      return result;
    }, SAMPLE_CARDS.instruction_receipt);
    expect(headings).toEqual(['Continuing', 'Needs your input', 'Unfinished', 'Unsuccessful', 'Unverified', 'Reply', 'Request stopped', 'Request failed', 'Request complete']);
  }, T);

  browserTest('receipts match the current chathead and keep long replies full width', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/obj.pack', import.meta.url))) return;
    const data = { ...SAMPLE_CARDS.instruction_receipt, summary: 'Banked 27 oak logs.' };
    const head = { gender: 0, hat: 0, cape: 0, hair: 263, jaw: 268, hairColour: 11, skinColour: 0 };
    const draw = (chathead?: typeof head, summary = data.summary) =>
      tab!.draw('instruction_receipt', { ...data, chathead, summary }, ONE_PIXEL_PNG);
    const plain = await draw();
    const face = await draw(head);
    expect(pngSize(face).height).toBeGreaterThan(pngSize(plain).height);
    expect(Buffer.compare(face, await draw({ ...head, hat: 512 + 3751, hair: 0 }))).not.toBe(0);
    expect(Buffer.compare(plain, await draw({ ...head, hat: -1 }))).toBe(0);
    const long = 'I walked back to the bank. '.repeat(20);
    expect(Buffer.compare(await draw(head, long), await draw(undefined, long))).toBe(0);
  }, T);

  browserTest('the receipt card shows the game view at its own size', async () => {
    // CARD_FRAME, when set, is a real game frame for the PNG in CARD_PNG_DIR. Any PNG fills the view.
    const frame = new Uint8Array(process.env.CARD_FRAME ? readFileSync(process.env.CARD_FRAME) : ONE_PIXEL_PNG);
    const without = pngSize(await tab!.draw('instruction_receipt', SAMPLE_CARDS.instruction_receipt));
    const png = await tab!.draw('instruction_receipt', SAMPLE_CARDS.instruction_receipt, frame);
    const size = pngSize(png);
    // The view is 334 CSS pixels high, plus its frame.
    expect(size.height - without.height).toBeGreaterThanOrEqual(340 * CARD_DEVICE_SCALE);
    expect(size.height).toBeLessThanOrEqual(CARD_SIZES.instruction_receipt.height * CARD_DEVICE_SCALE);
    // live_status also renders with or without a live game frame at width 548.
    const liveWithout = pngSize(await tab!.draw('live_status', SAMPLE_CARDS.live_status));
    const liveWith = pngSize(await tab!.draw('live_status', SAMPLE_CARDS.live_status, frame));
    expect(liveWith.width).toBe(CARD_SIZES.live_status.width * CARD_DEVICE_SCALE);
    // Its view is a wide cut of the frame, 288 CSS pixels high.
    expect(liveWith.height - liveWithout.height).toBe(288 * CARD_DEVICE_SCALE);
    expect(liveWith.height).toBeLessThanOrEqual(CARD_SIZES.live_status.height * CARD_DEVICE_SCALE);
    // A level card has no frame.
    const level = await tab!.draw('level_up', SAMPLE_CARDS.level_up, frame);
    expect(pngSize(level)).toEqual(pngSize(await tab!.draw('level_up', SAMPLE_CARDS.level_up)));
    if (PNG_DIR) writeFileSync(join(PNG_DIR, 'instruction_receipt-frame.png'), png);
  }, T);

  browserTest('the pinned card fits the game meters, active prayers and a full queue with a frame', async () => {
    const data = validateCardData('live_status', {
      ...SAMPLE_CARDS.live_status,
      headline: 'long request '.repeat(18), detail: 'Starting a step. '.repeat(15),
      inventory: { used: 28, max: 28 }, hp: { hp: 15, maxHp: 99 }, runEnergy: 0,
      opponent: { name: 'Jungle spider', level: 44, npcId: 62, hpPct: 65 },
      prayer: { points: 10, level: 87, active: ['Rapid Heal', 'Protect Items', 'Protect from Melee'] },
      queueLength: 3, queue: Array(3).fill({ text: 'Next request' }), note: 'A long note. '.repeat(22),
    });
    await tab!.draw('live_status', data, ONE_PIXEL_PNG);
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const check = await page.evaluate(async (payload, frame) => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object, v?: string): Promise<number>; clearCard(): void };
      const height = await w.renderCard('live_status', payload, {}, frame);
      const icons = (selector: string) => Array.from(document.querySelectorAll<HTMLImageElement>(selector + ' img'), im => im.alt);
      const gauges = icons('.gauge');
      const facts = icons('.facts');
      const opponent = document.querySelector('.opponent')?.textContent;
      const warnings = Array.from(document.querySelectorAll('.gauge.warning'), t => t.textContent);
      const wide = () => Array.from(document.querySelectorAll('.gauge, .facts, .goal .bar, .pill')).some(el => el.scrollWidth > el.clientWidth);
      const crowded = wide();
      await w.renderCard('live_status', { ...payload, prayer: undefined, runEnergy: undefined, inventory: { used: 6, max: 28 }, queue: [], queueLength: 0 }, {});
      const text = document.querySelector('.live_status')!.textContent;
      const cropped = crowded || wide();
      w.clearCard();
      return { height, gauges, facts, warnings, text, cropped, opponent };
    }, data, 'data:image/png;base64,' + ONE_PIXEL_PNG.toString('base64'));
    expect(check.height).toBeLessThanOrEqual(CARD_SIZES.live_status.height);
    expect(check.opponent).toContain('Jungle spider (level 44)');
    expect(check.opponent).toContain('65% HP');
    expect(check.warnings.map(w => w!.match(/(15\/99|0%|Full)$/)?.[0])).toEqual(['15/99', '0%', 'Full']);
    expect(check.text).toContain('22 free');
    expect(check.text).not.toMatch(/Next|Then|waiting|Rapid Heal|\d%$/);
    expect(check.cropped).toBeFalse();
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/sprites/sideicons.png', import.meta.url))) return;
    expect(check.gauges).toEqual(['Health', 'Prayer', 'Run', 'Bag']);
    // Two prayers by name, then the number of the others.
    expect(check.facts.filter(name => data.prayer!.active.includes(name))).toEqual(['Rapid Heal', 'Protect Items']);
  }, T);

  browserTest('unlock rows use the spellbook and prayer sheets, and keep the caption when item art is missing', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/sprites/magicon2.png', import.meta.url))) return;
    const data = validateCardData('skills', { skills: [
      { name: 'Magic', level: 49, base: 49, xp: 32600 },
      { name: 'Prayer', level: 0, base: 42, xp: 19650 },
      { name: 'Fishing', level: 39, base: 39, xp: 15730 },
    ] });
    await tab!.draw('skills', data);
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const check = await page.evaluate(async payload => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object): Promise<number>; clearCard(): void };
      const height = await w.renderCard('skills', payload, {});
      const rows = Array.from(document.querySelectorAll('.unlock'), r => ({
        text: r.textContent, art: r.querySelector<HTMLImageElement>('.art img')?.naturalWidth,
      }));
      w.clearCard();
      return { height, rows };
    }, { ...data, unlocks: cardUnlocks('skills', data) });
    expect(check.height).toBeLessThanOrEqual(CARD_SIZES.skills.height);
    expect(check.rows).toHaveLength(3);
    expect(check.rows.map(r => r.art)).toEqual([20, 30, 25]);
    expect(check.rows[0].text).toContain('19 XP left');
    expect(check.rows[0].text).toContain('Snare');
    expect(check.rows[1].text).toContain('Protect From Melee');
    expect(check.rows[2].text).toContain('Catch Lobsters');
  }, T);

  browserTest('Skills shows the least XP left among trained skills and fits 24 rows of data', async () => {
    const sample = validateCardData('skills', { skills: [
      { name: 'Attack', level: 1, base: 1, xp: 0 },
      { name: 'Fishing', level: 5, base: 2, xp: 84 },
      { name: 'Mining', level: 99, base: 99, xp: 14_000_000 },
      ...Array(21).fill({ name: 'Cooking', level: 10, base: 10, xp: 1010 }),
    ] });
    await tab!.draw('skills', sample);
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const check = await page.evaluate(async data => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object): Promise<number>; clearCard(): void };
      const height = await w.renderCard('skills', data, {});
      const goal = document.querySelector('.next')?.textContent;
      const bars = document.querySelectorAll('.skt .bar').length;
      await w.renderCard('skills', { skills: [data.skills[0], data.skills[2]] }, {});
      const hidden = !document.querySelector('.next');
      w.clearCard();
      return { height, goal, bars, hidden };
    }, sample);
    expect(check.height).toBeLessThanOrEqual(CARD_SIZES.skills.height);
    expect(check.goal).toContain('Fishing 3');
    expect(check.goal).toContain('83 XP left');
    expect(check.bars).toBe(23);
    expect(check.hidden).toBeTrue();
  }, T);

  browserTest('a full equipment turn keeps the card dimensions and loops in Discord', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/idk.pack', import.meta.url))) return;
    const bg = await tab!.draw('equipment', { worn: [] }, ONE_PIXEL_PNG);
    const gif = Buffer.from(await renderOutfit({ gender: 0, parts: [0,0,0,0,274,0,282,292,263,290,298,268],
      colours: [54193,38430,12,4626,8076,38802], ready: 808 }, bg));
    expect(isCardGif(gif)).toBeTrue();
    expect(isCardGif(bg)).toBeFalse();
    expect(gif.includes('NETSCAPE2.0')).toBeTrue();
    expect({ width: gif.readUInt16LE(6), height: gif.readUInt16LE(8) }).toEqual(pngSize(bg));
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    expect(await page.evaluate(async src => {
      const img = new Image();
      img.src = src;
      await img.decode();
      return img.naturalWidth;
    }, 'data:image/gif;base64,' + gif.toString('base64'))).toBe(pngSize(bg).width);
  }, T);

  browserTest('dialogue renders the speaker and adventurer portraits with literal game text', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/idk.pack', import.meta.url))) return;
    const data = { lines: [{ player: false, speaker: 'Customs officer', npcId: 380, text: 'Can I help you?' },
      { player: true, speaker: 'Adventurer', text: '<b>Thank you</b>' }] };
    const withArt = await tab!.draw('dialogue', { ...data,
      chathead: { gender: 0, hat: 586, cape: 0, hair: 0, jaw: 271, hairColour: 5, skinColour: 6 } });
    const plain = await tab!.draw('dialogue', { lines: data.lines.map(({ player, speaker, text }) => ({ player, speaker, text })) });
    expect(withArt.length).toBeGreaterThan(plain.length);
    expect(pngSize(withArt).height).toBeGreaterThan(pngSize(plain).height);
  }, T);

  browserTest('the two speakers animate in their own rectangles and unknown sequences keep the PNG', async () => {
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/idk.pack', import.meta.url))) return;
    const lines = [{ player: false, speaker: 'Customs officer', npcId: 380, text: 'Hello', sequence: 588 },
      { player: true, speaker: 'Adventurer', text: 'What?', sequence: 554 }];
    const chathead = { gender: 0, hat: 586, cape: 0, hair: 0, jaw: 271, hairColour: 5, skinColour: 6 };
    const still = await tab!.draw('dialogue', { lines: lines.map(l => ({ ...l, sequence: 808 })), chathead });
    expect(isCardGif(still)).toBeFalse();
    const gif = Buffer.from(await tab!.draw('dialogue', { lines, chathead }));
    expect(isCardGif(gif)).toBeTrue();
    expect({ width: gif.readUInt16LE(6), height: gif.readUInt16LE(8) }).toEqual(pngSize(still));
    // Subsequent image descriptors must only cover the active speaker.
    const positions: string[] = [];
    let pos = 13 + 3 * (2 << (gif[10] & 7));
    while (pos < gif.length && gif[pos] !== 0x3b) {
      if (gif[pos] === 0x21) pos += 2;
      else {
        expect(gif[pos]).toBe(0x2c);
        const x = gif.readUInt16LE(pos + 1), y = gif.readUInt16LE(pos + 3);
        if (x || y) {
          expect(gif.readUInt16LE(pos + 5)).toBe(78 * CARD_DEVICE_SCALE);
          expect(gif.readUInt16LE(pos + 7)).toBe(78 * CARD_DEVICE_SCALE);
          positions.push(x < pngSize(still).width / 2 ? 'npc' : 'player');
        }
        pos += 11; // image descriptor and LZW code size, no local palette
      }
      while (gif[pos]) pos += 1 + gif[pos];
      pos++;
    }
    expect(positions).toEqual([...Array(40).fill('npc'), ...Array(40).fill('player')]);
    expect(gif[pos]).toBe(0x3b);
  }, T);

  browserTest('the player model leaves room for all eleven slots, names and stack counts', async () => {
    await tab!.draw('equipment', SAMPLE_CARDS.equipment, ONE_PIXEL_PNG);
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const layout = await page.evaluate(async (slots, png) => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object, v: string): Promise<number>; clearCard(): void };
      const worn = slots.map(slot => ({ slot, name: 'W'.repeat(40), count: slot === 'ammo' ? 1234567 : 1 }));
      const height = await w.renderCard('equipment', { worn, style: 'Accurate (Slash)' }, {}, png);
      const model = document.querySelector('.figure')!.getBoundingClientRect();
      const rows = Array.from(document.querySelectorAll('.gear'));
      const rects = rows.map(row => row.getBoundingClientRect());
      const ok = rows.every((row, i) => {
        const item = row.querySelector('.item')!.getBoundingClientRect();
        const r = rects[i];
        return item.left >= r.left - 1 && item.right <= r.right + 1 && (r.right <= model.left || r.left >= model.right);
      });
      const count = document.querySelector('.rack.right')!.textContent!.includes('1,234,567');
      w.clearCard();
      return { height, ok, count, slots: rows.length };
    }, EQUIP_SLOTS, 'data:image/png;base64,' + ONE_PIXEL_PNG.toString('base64'));
    expect(layout.height).toBeLessThanOrEqual(CARD_SIZES.equipment.height);
    expect(layout).toMatchObject({ ok: true, count: true, slots: 11 });
  }, T);

  browserTest('equipment, prayer and nearby cards show the matching game art and keep all rows visible', async () => {
    const frame = new Uint8Array(ONE_PIXEL_PNG);
    const plain = await tab!.draw('equipment', SAMPLE_CARDS.equipment);
    const face = await tab!.draw('equipment', SAMPLE_CARDS.equipment, frame);
    expect(pngSize(face).height).toBeGreaterThan(pngSize(plain).height);
    const full = {
      npcs: Array(8).fill({ ...SAMPLE_CARDS.nearby.npcs[0], service: 'Talk-to' }),
      players: Array(8).fill(SAMPLE_CARDS.nearby.players[0]),
      items: Array(8).fill(SAMPLE_CARDS.nearby.items[0]),
      landmarks: [5, 12, 11, 7, 35, 40].map(icon => ({ icon, distance: 32, bearing: 315 })),
    };
    const area = await tab!.draw('nearby', full, frame);
    expect(pngSize(area).height).toBeGreaterThan(pngSize(await tab!.draw('nearby', full)).height);
    if (!existsSync(new URL('../../vendor/rs-sdk/server/content/sprites/prayeron.png', import.meta.url))) return;
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const check = await page.evaluate(async (sample, png) => {
      const w = window as unknown as {
        renderCard(k: string, d: unknown, i: object, v?: string): Promise<number>;
        clearCard(): void;
      };
      const nearbyHeight = await w.renderCard('nearby', sample, {}, png);
      const dots = document.querySelectorAll('.nearby .label img').length;
      const places = document.querySelectorAll('.places img').length;
      const clipped = Array.from(document.querySelectorAll('.places .nm,.places .d')).some(e => e.scrollWidth > e.clientWidth);
      await w.renderCard('nearby', sample, {});
      const noMap = document.querySelectorAll('.nearby .label img').length;
      const noPlaces = !document.querySelector('.places');
      await w.renderCard('equipment', { worn: [] }, {}, png);
      const empty = document.querySelectorAll('.slot.empty img').length;
      const portrait = document.querySelectorAll('.portrait').length;
      const prayers = ['Protect from Melee', 'Thick Skin', 'Rapid Heal'].map((name,i) =>
        ({ name, active: i === 1, level: [43,1,22][i] }));
      await w.renderCard('prayer', { points: 15, level: 25, prayers }, {});
      const icons = Array.from(document.querySelectorAll<HTMLImageElement>('.pt img'), im => im.alt);
      const locked = document.querySelector('.pt.lock')?.textContent;
      const active = document.querySelector('.pt.on')?.textContent;
      w.clearCard();
      return { nearbyHeight, dots, places, clipped, noMap, noPlaces, empty, portrait, icons, locked, active };
    }, full, 'data:image/png;base64,' + ONE_PIXEL_PNG.toString('base64'));
    expect(check.nearbyHeight).toBeLessThanOrEqual(CARD_SIZES.nearby.height);
    expect(check).toMatchObject({ dots: 3, places: 6, clipped: false, noMap: 0, noPlaces: true });
    expect(check).toMatchObject({ empty: 11, portrait: 1, icons: ['Protect from Melee', 'Thick Skin', 'Rapid Heal'] });
    expect(check.locked).toContain('Unlock at 43');
    expect(check.active).toContain('Thick SkinActive');
  }, T);

  browserTest('Discord previews keep the map, eight NPCs and 27 quest names legible without cropping full lists', async () => {
    const npcs = Array(8).fill(SAMPLE_CARDS.nearby.npcs[0]);
    const nearby = await tab!.draw('nearby', { ...SAMPLE_CARDS.nearby, npcs }, ONE_PIXEL_PNG);
    expect(pngSize(nearby).height).toBeLessThanOrEqual(480 * CARD_DEVICE_SCALE);
    const withFaces = npcs.map(n => ({ ...n, name: 'Hajedy', service: 'Talk-to', npcId: 510 }));
    const pictured = await tab!.draw('nearby', { ...SAMPLE_CARDS.nearby, npcs: withFaces }, ONE_PIXEL_PNG);
    expect(pngSize(pictured).height).toBeLessThanOrEqual(480 * CARD_DEVICE_SCALE);
    const quest = { name: 'The Rescue Of Prince Ali', qp: 3 };
    const quests = await tab!.draw('quests', { ...SAMPLE_CARDS.quests, active: undefined, moreActive: undefined, completed: Array(27).fill(quest) });
    expect(pngSize(quests).height).toBeLessThanOrEqual(410 * CARD_DEVICE_SCALE);
    // Three full journal pages and every quest of the game still fit in one picture.
    const steps = Array(6).fill('Some words of a long step. '.repeat(9));
    const page3 = { name: quest.name, done: steps.slice(0, 2), doneCount: 9, next: steps, read: '2 hours ago' };
    const full = await tab!.draw('quests', { ...SAMPLE_CARDS.quests, active: Array(3).fill(page3), completed: Array(SAMPLE_CARDS.quests.totalQuests! - 3).fill(quest) });
    if (PNG_DIR) writeFileSync(join(PNG_DIR, 'quests-full.png'), full);
    expect(pngSize(full).height).toBeLessThan(CARD_SIZES.quests.height * CARD_DEVICE_SCALE);
    const page = (await browser!.pages()).find(p => p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    const sizes = await page.evaluate(async entry => {
      const w = window as unknown as { renderCard(k: string, d: unknown, i: object): Promise<number>; clearCard(): void };
      const results = [];
      for (const count of [27, 68, 77, 100]) {
        const height = await w.renderCard('quests', { completed: Array(count).fill(entry), totalQuests: count }, {});
        const names = document.querySelectorAll<HTMLElement>('.qn');
        const name = names[0]!;
        results.push({ height, rows: names.length, font: parseFloat(getComputedStyle(name).fontSize), clipped: name.scrollWidth > name.clientWidth });
      }
      w.clearCard();
      return results;
    }, quest);
    expect(sizes.map(s => s.rows)).toEqual([27, 68, 77, 100]);
    expect(sizes[0]!.clipped).toBe(false);
    expect(sizes[2]!.clipped).toBe(false);
    expect(sizes[3]!.clipped).toBe(false);
    expect(sizes[0]!.font).toBeGreaterThanOrEqual(15);
    expect(sizes.every(s => s.height <= CARD_SIZES.quests.height)).toBe(true);
  }, T);

  browserTest('draws markup in names as text and loads nothing it names', async () => {
    const before = seen.length;
    const evil = `<img src="http://127.0.0.1:${server!.port}/evil" onerror="fetch('/evil2')">`;
    const png = await tab!.draw('death', { place: evil, time: evil, items: [{ id: 42, name: evil, count: 3 }] });
    expect(png.length).toBeGreaterThan(100);
    expect(seen.slice(before).filter(p => p.includes('evil'))).toEqual([]);
    if (PNG_DIR) writeFileSync(join(PNG_DIR, 'death-markup.png'), png);
  }, T);

  browserTest('the card page cannot reach the network', async () => {
    const page = (await browser!.pages()).find(p => p.url() === 'about:blank' && p.viewport()?.deviceScaleFactor === CARD_DEVICE_SCALE)!;
    expect(page).toBeDefined();
    const before = seen.length;
    const r = await page.evaluate(async (u: string) => {
      try {
        await fetch(u);
        return 'reached';
      } catch {
        return 'blocked';
      }
    }, `http://127.0.0.1:${server!.port}/leak`);
    expect(r).toBe('blocked');
    expect(seen.slice(before)).toEqual([]);
  }, T);

  browserTest('rejects bad data before it draws', async () => {
    await expect(tab!.draw('level_up', { skill: 'A', level: 0, xp: 1 })).rejects.toThrow(CardDataError);
    await expect(tab!.draw('nope' as never, {} as never)).rejects.toThrow(/unknown card kind/);
    // The tab still draws after a rejected card.
    expect((await tab!.draw('level_up', SAMPLE_CARDS.level_up)).length).toBeGreaterThan(100);
  }, T);

  // The game tab opens a new page when it starts and each time it parks. That page takes the
  // front. On Linux, a card tab that is not at the front makes no new picture, so its
  // screenshot never finishes.
  browserTest('draws again after another tab takes the front', async () => {
    for (let round = 0; round < 2; round++) {
      const other = await browser!.newPage();
      try {
        await other.goto('about:blank');
        for (let i = 0; i < 3; i++) {
          const png = await tab!.draw('live_status', SAMPLE_CARDS.live_status, new Uint8Array(ONE_PIXEL_PNG));
          expect(png[0]).toBe(0x89);
        }
      } finally {
        await other.close();
      }
    }
  }, T);
});

describe('cardHeight', () => {
  test('keeps the content height between the minimum and the largest height', () => {
    expect(cardHeight(250.2, 400)).toBe(251);
    expect(cardHeight(10, 400)).toBe(CARD_MIN_HEIGHT);
    expect(cardHeight(900, 400)).toBe(400);
    expect(cardHeight('x', 400)).toBe(400);
    expect(cardHeight(Number.NaN, 400)).toBe(400);
  });
});

describe('card tab timeout recovery', () => {
  function stubCardEvaluate(renderHeight = 120) {
    return async (fn: (...args: unknown[]) => unknown) => {
      const src = fn.toString();
      if (src.includes('typeof')) return true;
      if (src.includes('loadSkillIcons')) return 19;
      if (src.includes('getBoundingClientRect')) return [{ x: 10, y: 20, size: 32 }];
      if (src.includes('renderCard')) return renderHeight;
      if (src.includes('clearCard')) return undefined;
      throw new Error(`unexpected evaluate fn: ${src}`);
    };
  }

  function fakeBrowser(screenshotImpl: (pageIndex: number) => Promise<Uint8Array>) {
    let created = 0;
    const closedPages: number[] = [];
    const browser = {
      async newPage() {
        const idx = ++created;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {},
          async setContent() {},
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot: () => screenshotImpl(idx),
          async close() { closedPages.push(idx); },
        };
      },
    } as unknown as Browser;
    return { browser, getCreated: () => created, closedPages };
  }

  const sheets = { staticons: 'data:image/png;base64,AA==', staticons2: 'data:image/png;base64,AA==' };

  test('another draw can use Chromium while a dialogue encodes and close cancels the encoder', async () => {
    const { browser, getCreated } = fakeBrowser(async () => new Uint8Array(ONE_PIXEL_PNG));
    const started = Promise.withResolvers<void>();
    const tab = await openCardTab(browser, {
      skillSheets: sheets,
      encodeDialogue: async ({ png }, signal) => {
        started.resolve();
        return new Promise(resolve => signal!.addEventListener('abort', () => resolve(png), { once: true }));
      },
    });
    const dialogue = tab.draw('dialogue', { lines: [{ player: false, speaker: 'Guide', text: 'Hello.', sequence: 588 }] });
    try {
      await started.promise;
      const next = await tab.draw('level_up', SAMPLE_CARDS.level_up);
      expect(next[0]).toBe(0x89);
      expect(getCreated()).toBe(1);
    } finally {
      await tab.close();
    }
    expect((await dialogue)[0]).toBe(0x89);
  });

  test('a capture that hangs again fails the card, and the next card draws on a fresh page', async () => {
    const { browser, getCreated } = fakeBrowser(idx =>
      idx <= 2 ? new Promise<Uint8Array>(() => {}) : Promise.resolve(new Uint8Array(ONE_PIXEL_PNG)),
    );
    const ct = await openCardTab(browser, { drawTimeoutMs: 40, skillSheets: sheets });
    await expect(ct.draw('level_up', SAMPLE_CARDS.level_up)).rejects.toThrow(/timed out/);
    expect(getCreated()).toBe(3);
    expect((await ct.draw('level_up', SAMPLE_CARDS.level_up))[0]).toBe(0x89);
    await ct.close();
  });

  test('draws the card again on a fresh page after a hung screenshot', async () => {
    const { browser, getCreated, closedPages } = fakeBrowser(idx =>
      idx === 1 ? new Promise<Uint8Array>(() => {}) : Promise.resolve(new Uint8Array(ONE_PIXEL_PNG)),
    );
    const ct = await openCardTab(browser, { drawTimeoutMs: 40, skillSheets: sheets });
    expect((await ct.draw('level_up', SAMPLE_CARDS.level_up))[0]).toBe(0x89);
    expect(closedPages).toEqual([1]);
    expect(getCreated()).toBe(2);
    const png = await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(png[0]).toBe(0x89);
    await ct.close();
    expect(closedPages).toEqual([1, 2]);
  });

  test('brings the card page to the front before it renders a card', async () => {
    const calls: string[] = [];
    const evaluate = stubCardEvaluate();
    const browser = {
      async newPage() {
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {},
          async setContent() {},
          async setViewport() {},
          async bringToFront() { calls.push('front'); },
          async evaluate(fn: (...args: unknown[]) => unknown) {
            if (fn.toString().includes('renderCard(')) calls.push('render');
            return evaluate(fn);
          },
          async screenshot() { calls.push('screenshot'); return new Uint8Array(ONE_PIXEL_PNG); },
          async close() {},
        };
      },
    } as unknown as Browser;
    const ct = await openCardTab(browser, { skillSheets: sheets });
    await ct.draw('level_up', SAMPLE_CARDS.level_up);
    await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(calls).toEqual(['front', 'render', 'screenshot', 'front', 'render', 'screenshot']);
    await ct.close();
  });

  test('a hung screenshot does not block the replacement page', async () => {
    // puppeteer holds one lock for the whole browser while page.screenshot() runs.
    // browser.newPage() and page.close() wait for that lock. This fake has the same lock.
    // Only the CDP command Page.close ends the hung screenshot.
    let created = 0;
    let lock: Promise<void> = Promise.resolve();
    const browser = {
      async newPage() {
        await lock;
        const idx = ++created;
        let failShot: ((err: Error) => void) | null = null;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {},
          async setContent() {},
          async setViewport() {},
          async bringToFront() {},
          evaluate: stubCardEvaluate(),
          screenshot() {
            if (idx !== 1) return Promise.resolve(new Uint8Array(ONE_PIXEL_PNG));
            const shot = new Promise<Uint8Array>((_, reject) => { failShot = reject; });
            lock = shot.then(() => {}, () => {});
            return shot;
          },
          async createCDPSession() {
            return {
              async send(method: string) { if (method === 'Page.close') failShot?.(new Error('Target closed')); },
              async detach() {},
            };
          },
          async close() { await lock; },
        };
      },
    } as unknown as Browser;
    const ct = await openCardTab(browser, { drawTimeoutMs: 40, skillSheets: sheets });
    const png = await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(png[0]).toBe(0x89);
    expect(created).toBe(2);
    await ct.close();
  });

  test('queued draws get their own full timeout window', async () => {
    const { browser } = fakeBrowser(async () => {
      await Bun.sleep(30);
      return new Uint8Array(ONE_PIXEL_PNG);
    });
    const ct = await openCardTab(browser, { drawTimeoutMs: 50, skillSheets: sheets });
    const [a, b] = await Promise.all([
      ct.draw('level_up', SAMPLE_CARDS.level_up),
      ct.draw('level_up', SAMPLE_CARDS.level_up),
    ]);
    expect(a[0]).toBe(0x89);
    expect(b[0]).toBe(0x89);
    await ct.close();
  });

  test('close() during timeout-recovery initPage closes the late-resolved page', async () => {
    let created = 0;
    const closedPages: number[] = [];
    let releaseRecovery!: () => void;
    const recoveryGate = new Promise<void>(r => { releaseRecovery = r; });
    const browser = {
      async newPage() {
        const idx = ++created;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {},
          async setContent() { if (idx === 2) await recoveryGate; },
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot: () => new Promise<Uint8Array>(() => {}),
          async close() { closedPages.push(idx); },
        };
      },
    } as unknown as Browser;
    const ct = await openCardTab(browser, { drawTimeoutMs: 40, skillSheets: sheets });
    const drawPromise = ct.draw('level_up', SAMPLE_CARDS.level_up).catch(e => e as Error);
    // Wait until page 1 times out and recovery creates page 2.
    await Bun.sleep(60);
    expect(created).toBe(2);
    await ct.close();
    releaseRecovery();
    const err = await drawPromise;
    expect(err).toBeInstanceOf(Error);
    await Bun.sleep(10);
    expect(closedPages).toContain(1);
    expect(closedPages).toContain(2);
  });

  test('timeout while lazy initPage is pending closes stale page without overwriting replacement', async () => {
    let created = 0;
    const closedPages: number[] = [];
    let releaseStaleInit!: () => void;
    const staleInitGate = new Promise<void>(r => { releaseStaleInit = r; });
    const browser = {
      async newPage() {
        const idx = ++created;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {
            // Page 2 is the recovery attempt after page 1 times out; fail it synchronously so page stays null.
            if (idx === 2) throw new Error('transient newPage fail');
          },
          async setContent() {
            // Page 3 is lazy initPage() inside drawNow() of the 2nd draw; stall it past timeout.
            if (idx === 3) await staleInitGate;
          },
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot: () => idx === 1
            ? new Promise<Uint8Array>(() => {})
            : Promise.resolve(new Uint8Array(ONE_PIXEL_PNG)),
          async close() { closedPages.push(idx); },
        };
      },
    } as unknown as Browser;
    const ct = await openCardTab(browser, { drawTimeoutMs: 30, skillSheets: sheets });
    // Draw 1: page 1 hangs on screenshot -> times out; recovery page 2 fails fast -> page is null.
    await expect(ct.draw('level_up', SAMPLE_CARDS.level_up)).rejects.toThrow(/timed out/);
    // Draw 2: lazy initPage creates page 3 -> hangs on setContent -> times out; recovery page 4 succeeds and draws the card.
    expect((await ct.draw('level_up', SAMPLE_CARDS.level_up))[0]).toBe(0x89);
    expect(created).toBe(4);
    // Unblock stale page 3; it must close itself and not overwrite page 4.
    releaseStaleInit();
    await Bun.sleep(10);
    expect(closedPages).toContain(3);
    const png = await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(png[0]).toBe(0x89);
    expect(created).toBe(4);
    await ct.close();
    expect(closedPages).toContain(4);
  });

  test('recovers on a fresh page after a non-timeout renderer error and ignores rejected req.continue', async () => {
    let created = 0;
    const reqHandlers: Array<(req: unknown) => void> = [];
    const browser = {
      async newPage() {
        const idx = ++created;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on(ev: string, fn: (arg: unknown) => void) { if (ev === 'request') reqHandlers.push(fn); },
          isClosed: () => false,
          async goto() {},
          async setContent() {},
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot: async () => {
            if (idx === 1) throw new Error('Target crashed');
            return new Uint8Array(ONE_PIXEL_PNG);
          },
          async close() {},
        };
      },
    } as unknown as Browser;
    const ct = await openCardTab(browser, { drawTimeoutMs: 50, skillSheets: sheets });
    reqHandlers[0]?.({
      isInterceptResolutionHandled: () => false,
      url: () => 'about:blank',
      continue: () => Promise.reject(new Error('Target closed')),
      abort: () => Promise.reject(new Error('Target closed')),
    });
    await expect(ct.draw('level_up', SAMPLE_CARDS.level_up)).rejects.toThrow(/Target crashed/);
    const png = await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(png[0]).toBe(0x89);
    expect(created).toBe(2);
    await ct.close();
  });

  test('initial initPage() times out via withTimeout and closes late-resolving page', async () => {
    let releaseInit!: () => void;
    const gate = new Promise<void>(r => { releaseInit = r; });
    const closedPages: number[] = [];
    const browser = {
      async newPage() {
        let closed = false;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          isClosed: () => closed,
          async goto() {},
          async setContent() { await gate; },
          async evaluate() { return true; },
          async close() { if (!closed) { closed = true; closedPages.push(1); } },
        };
      },
    } as unknown as Browser;
    await expect(openCardTab(browser, { drawTimeoutMs: 30, skillSheets: sheets })).rejects.toThrow(/timed out/);
    releaseInit();
    await Bun.sleep(15);
    expect(closedPages).toEqual([1]);
  });

  test('fetches icons before starting drawTimeoutMs so slow icons do not time out Chromium draw', async () => {
    const { browser } = fakeBrowser(async () => new Uint8Array(ONE_PIXEL_PNG));
    const slowIconsServer = Bun.serve({
      port: 0,
      async fetch() {
        await Bun.sleep(70);
        return new Response(ONE_PIXEL_PNG, { headers: { 'content-type': 'image/png' } });
      },
    });
    try {
      const ct = await openCardTab(browser, {
        drawTimeoutMs: 40,
        iconHost: `http://127.0.0.1:${slowIconsServer.port}`,
        skillSheets: sheets,
      });
      const png = await ct.draw('death', {
        place: 'Lumbridge',
        time: 'now',
        items: [{ id: 995, name: 'Coins', count: 100 }],
      });
      expect(png[0]).toBe(0x89);
      await ct.close();
    } finally {
      await slowIconsServer.stop(true);
    }
  });

  test('enforces max pending queue depth of 16 and rejects excess draws', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });
    let count = 0;
    const { browser } = fakeBrowser(async () => {
      count++;
      if (count === 1) await firstGate;
      return new Uint8Array(ONE_PIXEL_PNG);
    });
    const ct = await openCardTab(browser, { drawTimeoutMs: 5_000, skillSheets: sheets });
    const pending: Promise<Uint8Array>[] = [];
    for (let i = 0; i < MAX_PENDING_DRAWS; i++) {
      pending.push(ct.draw('level_up', SAMPLE_CARDS.level_up));
    }
    await expect(ct.draw('level_up', SAMPLE_CARDS.level_up)).rejects.toThrow(/queue full/);
    releaseFirst();
    const results = await Promise.all(pending);
    expect(results).toHaveLength(MAX_PENDING_DRAWS);
    // Queue has drained; another draw succeeds.
    const next = await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(next[0]).toBe(0x89);
    await ct.close();
  });

  test('concurrent close() calls both await page.close() completion and close the page once', async () => {
    let pageCloseCalls = 0;
    let releasePageClose!: () => void;
    const pageCloseGate = new Promise<void>(r => { releasePageClose = r; });
    const browser = {
      async newPage() {
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {},
          async setContent() {},
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot: async () => new Uint8Array(ONE_PIXEL_PNG),
          async close() {
            pageCloseCalls++;
            await pageCloseGate;
          },
        };
      },
    } as unknown as Browser;
    const ct = await openCardTab(browser, { drawTimeoutMs: 5_000, skillSheets: sheets });
    const settled: string[] = [];
    const c1 = ct.close().then(() => { settled.push('c1'); });
    const c2 = ct.close().then(() => { settled.push('c2'); });
    await Bun.sleep(20);
    expect(settled).toEqual([]);
    expect(pageCloseCalls).toBe(1);
    releasePageClose();
    await Promise.all([c1, c2]);
    expect(settled.sort()).toEqual(['c1', 'c2']);
    expect(pageCloseCalls).toBe(1);
  });

  test('rejects invalid card data synchronously without consuming a pending slot', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(r => { releaseFirst = r; });
    let count = 0;
    const { browser } = fakeBrowser(async () => {
      count++;
      if (count === 1) await firstGate;
      return new Uint8Array(ONE_PIXEL_PNG);
    });
    const ct = await openCardTab(browser, { drawTimeoutMs: 5_000, skillSheets: sheets });
    const pending: Promise<Uint8Array>[] = [];
    for (let i = 0; i < MAX_PENDING_DRAWS; i++) {
      pending.push(ct.draw('level_up', SAMPLE_CARDS.level_up));
    }
    await expect(ct.draw('nope' as never, {} as never)).rejects.toThrow(/unknown card kind/);
    await expect(ct.draw('level_up', { skill: 'A', level: 0, xp: 1 })).rejects.toThrow(CardDataError);
    releaseFirst();
    const results = await Promise.all(pending);
    expect(results).toHaveLength(MAX_PENDING_DRAWS);
    await ct.close();
  });

  test('runs icons.getMany before acquiring chain and caches setViewport per Page', async () => {
    const viewports: { width: number; height: number }[] = [];
    const browser = {
      async newPage() {
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          async goto() {},
          async setContent() {},
          async setViewport(v: { width: number; height: number }) { viewports.push({ width: v.width, height: v.height }); },
          evaluate: stubCardEvaluate(),
          screenshot: async () => new Uint8Array(ONE_PIXEL_PNG),
          async close() {},
        };
      },
    } as unknown as Browser;
    let releaseSlowIcon!: () => void;
    const slowIconGate = new Promise<void>(r => { releaseSlowIcon = r; });
    const iconServer = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === '/sprite/item/999.png') await slowIconGate;
        return new Response(ONE_PIXEL_PNG, { headers: { 'content-type': 'image/png' } });
      },
    });
    try {
      const ct = await openCardTab(browser, {
        drawTimeoutMs: 5_000,
        iconHost: `http://127.0.0.1:${iconServer.port}`,
        skillSheets: sheets,
      });
      const slowDraw = ct.draw('death', { place: 'Lumbridge', time: 'now', items: [{ id: 999, name: 'Slow', count: 1 }] });
      await Bun.sleep(20);
      const fast1 = await ct.draw('level_up', SAMPLE_CARDS.level_up);
      const fast2 = await ct.draw('level_up', SAMPLE_CARDS.level_up);
      expect(fast1[0]).toBe(0x89);
      expect(fast2[0]).toBe(0x89);
      expect(viewports).toHaveLength(1);
      releaseSlowIcon();
      expect((await slowDraw)[0]).toBe(0x89);
      await ct.close();
    } finally {
      await iconServer.stop(true);
    }
  });

  test('recycles page after recycleAfterDraws, skips recycling when 0, and calls clearCard after screenshot', async () => {
    const events: string[] = [];
    let created = 0;
    const closedPages: number[] = [];
    const browser = {
      async pages() {
        return [{ url: 'https://example.com/bot' }, { url: 'about:blank' }];
      },
      async newPage() {
        const idx = ++created;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          isClosed: () => false,
          async goto() {},
          async setContent() {},
          async setViewport() {},
          async evaluate(fn: (...args: unknown[]) => unknown) {
            const src = fn.toString();
            if (src.includes('typeof')) return true;
            if (src.includes('loadSkillIcons')) return 19;
            if (src.includes('renderCard')) { events.push(`render:${idx}`); return 120; }
            if (src.includes('clearCard')) { events.push(`clear:${idx}`); return undefined; }
            throw new Error(`unexpected evaluate fn: ${src}`);
          },
          async screenshot() {
            events.push(`shot:${idx}`);
            return new Uint8Array(ONE_PIXEL_PNG);
          },
          async close() { closedPages.push(idx); },
        };
      },
    } as unknown as Browser;

    const ct = await openCardTab(browser, { drawTimeoutMs: 5_000, recycleAfterDraws: 2, skillSheets: sheets });
    await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(closedPages).toEqual([]);
    await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(closedPages).toEqual([1]);
    expect(created).toBe(1);
    await ct.draw('level_up', SAMPLE_CARDS.level_up);
    expect(created).toBe(2);
    expect(events).toEqual([
      'render:1', 'shot:1', 'clear:1',
      'render:1', 'shot:1', 'clear:1',
      'render:2', 'shot:2', 'clear:2',
    ]);
    await ct.close();
    expect(closedPages).toEqual([1, 2]);

    // recycleAfterDraws: 0 reuses the same page across multiple draws.
    created = 0;
    closedPages.length = 0;
    const ctNoRecycle = await openCardTab(browser, { drawTimeoutMs: 5_000, recycleAfterDraws: 0, skillSheets: sheets });
    await ctNoRecycle.draw('level_up', SAMPLE_CARDS.level_up);
    await ctNoRecycle.draw('level_up', SAMPLE_CARDS.level_up);
    await ctNoRecycle.draw('level_up', SAMPLE_CARDS.level_up);
    expect(created).toBe(1);
    expect(closedPages).toEqual([]);
    await ctNoRecycle.close();
    expect(closedPages).toEqual([1]);
  });

  test('M7: recycle initPage late resolution closes stale page, and close() sends CDP Page.close during active draw', async () => {
    // 1. Late-resolving recycle initPage closes its fresh page instead of leaking it.
    let created = 0;
    const closedPages: number[] = [];
    let releaseRecycle!: () => void;
    const recycleGate = new Promise<void>(r => { releaseRecycle = r; });
    const recycleBrowser = {
      async pages() { return [{ url: 'about:blank' }]; },
      async newPage() {
        const idx = ++created;
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          isClosed: () => false,
          async goto() {},
          async setContent() { if (idx === 2) await recycleGate; },
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot: async () => new Uint8Array(ONE_PIXEL_PNG),
          async close() { closedPages.push(idx); },
        };
      },
    } as unknown as Browser;
    const ct1 = await openCardTab(recycleBrowser, { drawTimeoutMs: 40, recycleAfterDraws: 1, skillSheets: sheets });
    // Draw succeeds, then recycle times out while page 2 is still initializing.
    const png = await ct1.draw('level_up', SAMPLE_CARDS.level_up);
    expect(png[0]).toBe(0x89);
    expect(created).toBe(2);
    releaseRecycle();
    await Bun.sleep(15);
    expect(closedPages).toContain(2);
    await ct1.close();

    // 2. close() sends CDP Page.close when a draw is active so it does not deadlock on the screenshot lock.
    let lock: Promise<void> = Promise.resolve();
    let failShot: ((err: Error) => void) | null = null;
    const cdpMethods: string[] = [];
    const lockBrowser = {
      async newPage() {
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          isClosed: () => false,
          async goto() {},
          async setContent() {},
          async setViewport() {},
          evaluate: stubCardEvaluate(),
          screenshot() {
            const shot = new Promise<Uint8Array>((_, reject) => { failShot = reject; });
            lock = shot.then(() => {}, () => {});
            return shot;
          },
          async createCDPSession() {
            return {
              async send(method: string) {
                cdpMethods.push(method);
                if (method === 'Page.close') failShot?.(new Error('Target closed'));
              },
            };
          },
          async close() { await lock; },
        };
      },
    } as unknown as Browser;
    const ct2 = await openCardTab(lockBrowser, { drawTimeoutMs: 5_000, skillSheets: sheets });
    const pendingDraw = ct2.draw('level_up', SAMPLE_CARDS.level_up).catch(e => e as Error);
    await Bun.sleep(15);
    const t0 = Date.now();
    await ct2.close();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(cdpMethods).toEqual(['Page.close']);
    expect(await pendingDraw).toBeInstanceOf(Error);
  });

  test('packWireIcons and openCardTab send sentinel 1 for cached icons, resend changed portrait and evicted icons, and call loadSkillIcons with 3 args', async () => {
    const pngFor = (k: string | number) => `data:image/png;base64,PNG_${k}`;
    const cache = new Map<string, string>();

    const first = packWireIcons(cache, { '10': pngFor(10), portrait: pngFor('p1'), bad: 'data:image/svg+xml;base64,X' });
    expect(first).toEqual({ '10': pngFor(10), portrait: pngFor('p1') });
    expect(cache.has('bad')).toBe(false);

    const second = packWireIcons(cache, { '10': pngFor(10), portrait: pngFor('p2') });
    expect(second).toEqual({ '10': 1, portrait: pngFor('p2') });

    // Fill cache to MAX_ICON_CACHE, keeping '10' warm and inserting 'new' to evict oldest ('portrait').
    const rest: Record<string, string> = {};
    for (let i = 0; i < MAX_ICON_CACHE - 2; i++) rest[String(100 + i)] = pngFor(100 + i);
    packWireIcons(cache, rest);
    expect(cache.size).toBe(MAX_ICON_CACHE);
    const keep10AndEvict = packWireIcons(cache, { '10': pngFor(10), '999': pngFor(999) });
    expect(keep10AndEvict).toEqual({ '10': 1, '999': pngFor(999) });
    expect(cache.size).toBe(MAX_ICON_CACHE);

    // 'portrait' was evicted -> must resend full PNG.
    const resentPortrait = packWireIcons(cache, { portrait: pngFor('p2') });
    expect(resentPortrait).toEqual({ portrait: pngFor('p2') });

    // Verify openCardTab passes 3 args to loadSkillIcons and uses wire sentinel 1 across repeated draws on the same Page.
    const loadSkillArgs: unknown[][] = [];
    const wireIconsSeen: Array<Record<string, unknown>> = [];
    const iconServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(ONE_PIXEL_PNG, { headers: { 'content-type': 'image/png' } });
      },
    });
    const browser = {
      async newPage() {
        return {
          async setJavaScriptEnabled() {},
          async setRequestInterception() {},
          on() {},
          isClosed: () => false,
          async goto() {},
          async setContent() {},
          async setViewport() {},
          async evaluate(fn: (...args: unknown[]) => unknown, ...args: unknown[]) {
            const src = fn.toString();
            if (src.includes('typeof')) return true;
            if (src.includes('loadSkillIcons')) { loadSkillArgs.push(args); return 19; }
            if (src.includes('renderCard')) { wireIconsSeen.push(args[2] as Record<string, unknown>); return 120; }
            if (src.includes('clearCard')) return undefined;
            throw new Error(`unexpected evaluate fn: ${src}`);
          },
          async screenshot() { return new Uint8Array(ONE_PIXEL_PNG); },
          async close() {},
        };
      },
    } as unknown as Browser;
    try {
      const ct = await openCardTab(browser, { iconHost: `http://127.0.0.1:${iconServer.port}`, skillSheets: sheets, recycleAfterDraws: 0 });
      const death = { place: 'Lumbridge', time: 'now', items: [{ id: 995, name: 'Coins', count: 1 }] };
      await ct.draw('death', death);
      await ct.draw('death', death);
      await ct.close();
      expect(CARD_PAGE_HTML).toContain('MAX_ICON_CACHE = 256');
      expect(loadSkillArgs).toHaveLength(1);
      expect(loadSkillArgs[0]).toHaveLength(3);
      const fullPng = 'data:image/png;base64,' + ONE_PIXEL_PNG.toString('base64');
      expect(wireIconsSeen).toEqual([{ '995': fullPng }, { '995': 1 }]);
    } finally {
      await iconServer.stop(true);
    }
  });
});
