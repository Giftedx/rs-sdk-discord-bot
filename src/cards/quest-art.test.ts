import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { worldKnowledge } from '../shared/world-knowledge';
import { questArt } from './quest-art';

test('one render serves the whole catalog including the special scrolls and the seal', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/models/interface/if_rosette.ob2', import.meta.url))) return;
  const art = questArt();
  const quests = worldKnowledge().quests();
  const images = await art(quests);
  expect(quests).toHaveLength(69);
  expect(images.rosette).toStartWith('data:image/png;base64,');
  const hasFenk = existsSync(new URL('../../vendor/rs-sdk/server/content/scripts/quests/quest_fenk', import.meta.url));
  for (const q of quests) {
    const icon = images['quest:' + q.name];
    if (q.id === 'fenk' && !hasFenk) expect(icon).toBeUndefined();
    else expect(icon).toStartWith('data:image/png;base64,');
  }
  const custom = ["Gertrude's Cat", 'Observatory Quest', 'Tai Bwo Wannai Trio'];
  expect(new Set(custom.map(k => images['quest:' + k])).size).toBe(3);
  expect(Object.keys(await art([{ name: 'Imp Catcher' }, { name: 'unlisted' }])).sort()).toEqual(['quest:Imp Catcher', 'rosette']);
});

test('empty entries skip work, concurrent draws share a worker and a failure can retry', async () => {
  let calls = 0;
  const art = questArt(async () => {
    calls++;
    if (calls === 1) throw new Error('unavailable');
    return { 'Imp Catcher': new Uint8Array([1]) };
  });
  const list = [{ name: 'Imp Catcher' }];
  expect(await art([])).toEqual({});
  expect(calls).toBe(0);
  expect(await Promise.all([art(list), art(list)])).toEqual([{}, {}]);
  expect(calls).toBe(1);
  expect(await art(list)).toEqual({});
  await art(list);
  expect(calls).toBe(2);
});
