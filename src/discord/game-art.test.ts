import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { GameArt } from './game-art';
import { cardChannel, postChannel } from './adapters';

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
  expect(entries.length).toBe(26);
  expect(art.tag('Bank')).toStartWith('<:cp_bank:');
  expect(art.id('unrelated')).toBeUndefined();
  expect(art.reaction({ kind: 'level_up', skill: 'Mining', from: 9, level: 10 })).toBe('<:cp_mining:123456789012345678>');
  expect(art.tag('Coins')).toStartWith('<:cp_coins:');
  expect(art.tag('Logs')).toBe('');
  expect(art.id('skills')).toBeDefined();
  await art.sync(api, icons, () => false, () => {});
  expect(entries.length).toBe(26);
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
