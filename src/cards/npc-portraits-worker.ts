// One static image per NPC type. The only input from the game is a list of type IDs.
import { definitions, idleFrames, modelScene, pack, project, type ContentIndex } from './model-scene';

type Definition = Record<string, string>;
type Scene = Awaited<ReturnType<typeof modelScene>>;

function portrait(scene: Scene, def: Definition, frame?: number): Uint8Array {
  const head = !!def.head1;
  const prefix = head ? 'head' : 'model';
  const models: string[] = [];
  for (let i = 1; def[prefix + i]; i++) models.push(def[prefix + i]);
  const m = scene.assemble([{ def, models }]);
  // Use the same open-eyed expression as the player portrait for human chat models.
  const pose = head ? (/^chat_(fe)?male_/.test(def.head1) ? 275 : undefined) : frame;
  if (pose !== undefined && scene.Frames.list[pose]) {
    m.prepareAnim();
    m.animate(pose);
  }
  if (!head) {
    if (def.resizeh || def.resizev) m.resize(+(def.resizeh ?? 128), +(def.resizev ?? 128), +(def.resizeh ?? 128));
  }
  m.calculateNormals(64, 768, -50, -10, -50, true);
  return project(scene, m, head ? 0 : 105, head ? 1992 : 1890);
}

self.onmessage = async (event: MessageEvent<number[] | { ids: number[]; assets?: ContentIndex }>) => {
  const images: Record<number, Uint8Array> = {};
  try {
    const payload = Array.isArray(event.data) ? { ids: event.data, assets: undefined } : event.data;
    const assets = payload.assets;
    const names = pack('npc');
    const ids = payload.ids.filter(id => names.has(id));
    const defs = definitions('npc', new Set(ids.map(id => names.get(id)!)), assets);
    const scene = await modelScene(assets);
    const frames = idleFrames(scene, defs, undefined, assets);
    for (const id of ids) {
      const def = defs.get(names.get(id)!);
      if (!def) continue;
      try { images[id] = portrait(scene, def, frames.get(def.readyanim)); }
      catch { /* A missing model should leave only this row as text. */ }
    }
    postMessage(images);
  } catch { postMessage(null); }
};
