import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { GameArt } from './game-art';
import { cardChannel, postChannel } from './adapters';

test('progress selects exact item art and highlights measured changes with a level-up first', async () => {
  const art = new GameArt();
  const line = '🚶 Walking to (2751, 3189) · 1/2';
  expect(art.progress(line)).toBe(line);
  const seeds = ['map', 'mining', 'smithing', 'gold_ore', 'steel_bar', 'coins', 'inventory', 'quests'];
  await art.sync({
    async list() { return seeds.map((name, i) => ({ name: 'cp_' + name, id: String(i + 1) })); },
    async create() { return { id: '99' }; },
  }, { get: async () => null }, () => false, () => {});
  expect(art.progress(line)).toBe('<:cp_map:1> Walking to (2751, 3189) · 1/2');
  expect(art.progress('🗺️ Working out where to get "Gold ore"…')).toBe('<:cp_gold_ore:4> Working out where to get "Gold ore"…');
  expect(art.progress('📖 Looking up "Gold ore locations" in the game data…')).toStartWith('<:cp_quests:8>');
  expect(art.progress('📋 Checking my health, bag and surroundings…')).toStartWith('<:cp_inventory:7>');
  expect(art.progress('I want Gold ore')).toBe('I want Gold ore');
  expect(art.highlights({
    skills: [{ name: 'Mining', xp: 2500, before: 50, after: 50 }, { name: 'Smithing', xp: 1200, before: 29, after: 30 }],
    inventory: [{ name: 'Coins', before: 3000, after: 1500 }, { name: 'Steel bar', before: 3, after: 13 },
      { name: 'Gold ore', before: 0, after: 2 }],
  })).toBe('<:cp_smithing:3> Smithing 29 → 30 +1,200 XP · <:cp_coins:6> Coins -1,500 · <:cp_steel_bar:5> Steel bar +10');
  expect(art.highlights({ inventory: [{ name: 'Unknown item', before: 0, after: 5 }] })).toBe('');
  expect(art.highlights({})).toBe('');
  expect(art.highlights({ inventory: [{ name: 'Bank · Gold ore', before: 1, after: 5 }] }))
    .toBe('<:cp_gold_ore:4> Bank · Gold ore +4');
});

test('reuse existing app emoji, import only missing sprites, skip failed items, and resolve event icons', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/sprites/staticons.png', import.meta.url))) return;
  const art = new GameArt();
  const entries = [{ name: 'cp_mining', id: '123456789012345678' }, { name: 'unrelated', id: '1' }];
  const api = {
    async list() { return entries; },
    async create(name: string, attachment: string) {
      const png = PNG.sync.read(Buffer.from(attachment.split(',')[1], 'base64'));
      expect([png.width,png.height]).toEqual([128,128]);
      const item = { name, id: String(entries.length) };
      entries.push(item);
      return item;
    },
  };
  const item = new PNG({ width: 32, height: 32 });
  item.data.fill(255);
  const icons = { get: async (id: number) => id === 995 ? 'data:image/png;base64,' + PNG.sync.write(item).toString('base64') : null };
  await art.sync(api, icons, () => false, () => {});
  expect(entries.length).toBe(28);
  expect(art.reaction({ kind: 'level_up', skill: 'Slayer', from: 4, level: 5 })).toStartWith('<:cp_slayer:');
  expect(art.reaction({ kind: 'quest' })).toStartWith('<:cp_quest_complete:');
  expect(art.highlights({ questCompletions: [{ name: 'Imp Catcher', qp: 1 }, { name: 'Sea Slug', qp: 1 }] }))
    .toBe(art.tag('quest_complete') + ' 2 quests complete +2 QP');
  expect(art.tag('Bank')).toStartWith('<:cp_bank:');
  expect(art.id('unrelated')).toBeUndefined();
  expect(art.reaction({ kind: 'level_up', skill: 'Mining', from: 9, level: 10 })).toBe('<:cp_mining:123456789012345678>');
  expect(art.tag('Coins')).toStartWith('<:cp_coins:');
  expect(art.tag('Logs')).toBe('');
  expect(art.id('skills')).toBeDefined();
  await art.sync(api, icons, () => false, () => {});
  expect(entries.length).toBe(28);
});

test('an unavailable rosette falls back to the quest tab for reactions', async () => {
  const art = new GameArt();
  await art.sync({
    async list() { return [{ name: 'cp_quests', id: '8' }]; },
    async create() { throw new Error('unavailable'); },
  }, { get: async () => null }, () => false, () => {});
  expect(art.reaction({ kind: 'quest' })).toBe('<:cp_quests:8>');
});

test('a deleted emoji cannot block the card or remove its action', async () => {
  const rows: unknown[] = [];
  const channel = cardChannel({ async send(m: { components: { toJSON(): unknown }[] }) {
    rows.push(m.components[0].toJSON());
    if (rows.length === 1) throw { code: 50035 };
    return { id: 'posted' };
  } } as never);
  const result = await channel.send({ content: 'Hello', buttons: [{ id: 'skills', label: 'Skills', emojiId: '123456789012345678' }] });
  expect(result).toBe('posted');
  expect(rows[0]).toMatchObject({ components: [{ custom_id: 'skills', emoji: { id: '123456789012345678' } }] });
  expect(rows[1]).toMatchObject({ components: [{ custom_id: 'skills', label: 'Skills' }] });
  expect(JSON.stringify(rows[1])).not.toContain('123456789012345678');
});

test('a failed reaction cannot duplicate or fail the milestone post', async () => {
  const sent: string[] = [];
  const channel = postChannel({ async send() {
    sent.push('sent');
    return { async react(value: string) { sent.push(value); throw new Error('Missing permission'); } };
  } } as never);
  await channel.send('Congratulations!', undefined, { reaction: '<:cp_mining:123456789012345678>' });
  expect(sent).toEqual(['sent','<:cp_mining:123456789012345678>']);
});
