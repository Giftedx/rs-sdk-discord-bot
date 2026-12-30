// Build one small in-memory atlas from the pinned quest scripts. No player data
// or file names come from Discord. Model drawing uses worker-local client buffers.
import { worldKnowledge } from '../shared/world-knowledge';
import { content, definitions, draw, modelScene, read, toPng, type ContentIndex } from './model-scene';

const root = 'scripts/quests/';
const scrollModels = (suffix = '') => read(root + 'interfaces/questscroll' + suffix + '.if').split(/^\[/m);

function scrollObjects() {
  // The shared scroll sets the telescope in general/scripts/quests.rs2.
  // Roving Elves passes a variable. Use its default bow for the catalog.
  const objects = new Map<string, string>([
    ['itgronigen', 'telescope_dummy'],
    ['roving', 'roving_crystal_bow_200'],
  ]);
  const ids = new Map([['fortress', 'blackknight'], ['creatureoffenkenstrain', 'fenk'], ['ahoy', 'ghostsahoy']]);
  // The Feud completes in Ali Morrisane's area script.
  const quests = new Bun.Glob(root + '**/*.rs2').scanSync({ cwd: content });
  for (const file of [...quests, 'scripts/areas/area_alkharid/scripts/ali_morrisane.rs2']) {
    const calls = read(file).matchAll(/^\s*~send_quest_complete2?\(questlist:(\w+),\s*(\w+),/gm);
    for (const [, component, obj] of calls) {
      const id = ids.get(component) ?? component;
      if (obj !== 'null') objects.set(id, obj);
    }
  }
  return objects;
}

async function render(sealOnly: boolean, assets?: ContentIndex) {
  const sealAssets: ContentIndex | undefined = sealOnly
    ? { models: new Map([['if_rosette', 'models/interface/if_rosette.ob2']]), defs: { npc: [], seq: [], idk: [], obj: [] }, anims: [] }
    : assets;
  const scene = await modelScene(sealAssets);
  const images: Record<string, Uint8Array> = {};
  function paint(key: string, def: Record<string, string>, pitch: number, yaw: number, distance: number) {
    const model = scene.assemble([{ def, models: [def.model] }]);
    model.calculateNormals(64, 768, -50, -10, -50, true);
    const y = (scene.Pix3D.sinTable[pitch] * distance) >> 16;
    const z = (scene.Pix3D.cosTable[pitch] * distance) >> 16;
    images[key] = toPng(draw(scene, () => model.objRender(0, yaw, 0, pitch, 0, y, z)), 64);
  }
  function custom(key: string, block: string) {
    const def = Object.fromEntries([...block.matchAll(/^(\w+)=(\w+)$/gm)].map(m => [m[1], m[2]]));
    if (def.model) paint(key, def, Number(def.xan ?? 0), Number(def.yan ?? 0), Number(def.zoom));
  }
  try { custom('seal', scrollModels().find(b => b.includes('model=if_rosette')) ?? ''); } catch { /* optional */ }
  if (sealOnly) return images;
  const quests = worldKnowledge().quests();
  const objects = scrollObjects();
  const defs = definitions('obj', new Set(objects.values()), assets);
  for (const { id, name } of quests) {
    try {
      // These custom interfaces show the cat and the octopus.
      if (id === 'fluffs' || id === 'tbwt') {
        const slot = id === 'tbwt' ? 'com_12]' : 'com_4]';
        custom(name, scrollModels('_' + id).find(b => b.startsWith(slot)) ?? '');
        continue;
      }
      const def = defs.get(objects.get(id) ?? '');
      if (def?.model) paint(name, def, Number(def['2dxan'] ?? 0), Number(def['2dyan'] ?? 0), Number(def['2dzoom'] ?? 2000));
    } catch { /* One absent model must not hide the rest of the journal. */ }
  }
  return images;
}

type QuestArtRequest = boolean | { sealOnly: boolean; assets?: ContentIndex };
self.onmessage = async (event: MessageEvent<QuestArtRequest>) => {
  const sealOnly = typeof event.data === 'boolean' ? event.data : Boolean(event.data.sealOnly);
  const assets = typeof event.data === 'boolean' ? undefined : event.data.assets;
  postMessage(await render(sealOnly, assets).catch(() => null));
};
