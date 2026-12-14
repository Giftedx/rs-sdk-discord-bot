import type { Outfit } from '../shared/outfit';
import { idleFrames, modelScene, pack, playerParts, project } from './model-scene';

async function render({ gender, parts, colours, ready }: Outfit) {
  const scene = await modelScene();
  const m = scene.assemble(playerParts(parts).map(({ item, def }) => {
    const key = gender ? 'womanwear' : 'manwear';
    if (!(item ? def[key] : def.model1)) throw new Error('Missing outfit model');
    const [first, offset] = item ? def[key].split(',') : [def.model1];
    const models = [first];
    for (let i = 2; def[(item ? key : 'model') + i]; i++) models.push(def[(item ? key : 'model') + i]);
    return { def, models, offset: Number(offset ?? 0) };
  }));
  // ClientPlayer.recol1d and recol2d base colours in revision 289.
  const base = [6798, 8741, 9104, 25238, 4626, 4574];
  [0, 1, 5, 2, 3, 4].forEach((index, i) => m.recolour(base[i], colours[index]));
  const seq = pack('seq').get(ready);
  if (!seq) throw new Error('Unknown standing pose');
  const frame = idleFrames(scene, new Map([['player', { readyanim: seq }]])).get(seq);
  if (frame === undefined || !scene.Frames.list[frame]) throw new Error('Missing standing pose');
  m.prepareAnim();
  m.calculateNormals(64, 850, -30, -50, -30, true);
  m.animate(frame);
  return project(scene, m, 28, 145, null);
}

self.onmessage = async (event: MessageEvent<Outfit>) => {
  try { postMessage(await render(event.data)); }
  catch { postMessage(null); }
};
