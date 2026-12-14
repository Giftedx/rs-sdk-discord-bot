import { PNG } from 'pngjs';
import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { CARD_DEVICE_SCALE, CARD_SIZES } from './schema';
import type { Outfit } from '../shared/outfit';
import { idleFrames, modelScene, pack, playerParts, project, raster } from './model-scene';

async function render({ gender, parts, colours, ready }: Outfit, background?: Uint8Array) {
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
  const sequence: number[] = [];
  const frame = idleFrames(scene, new Map([['player', { readyanim: seq }]]), background ? sequence : undefined).get(seq);
  if (frame === undefined || !scene.Frames.list[frame]) throw new Error('Missing standing pose');
  if (background) {
    const poses = sequence.filter(id => scene.Frames.list[id]);
    const views = Array.from({ length: 40 }, (_, i) => {
      const copy = scene.Model.copyForAnim(m, false, false, false);
      copy.prepareAnim();
      copy.calculateNormals(64, 850, -30, -50, -30, true);
      copy.animate(poses[Math.floor(i * poses.length * 2 / 40) % poses.length]);
      return raster(scene, copy, 28, (145 + Math.round(i * 2048 / 40)) % 2048);
    });
    return turntable(background, views);
  }
  m.prepareAnim();
  m.calculateNormals(64, 850, -30, -50, -30, true);
  m.animate(frame);
  return project(scene, m, 28, 145, null);
}

// Use a single camera scale and palette for the whole turn. Only the model area
// changes after the first frame. The rest of the card stays sharp and still.
function turntable(background: Uint8Array, views: ReturnType<typeof raster>[]) {
  const scale = CARD_DEVICE_SCALE;
  const bytes = Buffer.from(background);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (width !== CARD_SIZES.equipment.width * scale || height < 360 * scale || height > CARD_SIZES.equipment.height * scale) {
    throw new Error('Unexpected equipment card dimensions');
  }
  const { data } = PNG.sync.read(bytes);
  const w = views[0].w;
  const widest = Math.max(...views.map(v => v.x1 - v.x0 + 1));
  const top = Math.min(...views.map(v => v.y0)), bottom = Math.max(...views.map(v => v.y1));
  const span = 150 * scale, tall = 280 * scale;
  const step = Math.max(widest / span, (bottom - top + 1) / tall);
  const origin = Math.floor((height - tall) / 2 + 16 * scale) * width + (width - span) / 2;
  const samples = new Uint8Array(data.length + views.length * w * w / 4);
  samples.set(data);
  let n = data.length;
  for (const { pixels } of views) for (let i = 0; i < pixels.length; i += 16) {
    const c = pixels[i];
    if (!c) continue;
    samples[n++] = c >> 16; samples[n++] = c >> 8; samples[n++] = c; samples[n++] = 255;
  }
  const palette = quantize(samples.subarray(0, n), 255);
  const base = applyPalette(data, palette);
  const blank = palette.length;
  const table = [...palette, [0,0,0]];
  const gif = GIFEncoder();
  const patch = new Uint8Array(span * tall * 4);
  for (const [index, { pixels, x0, x1 }] of views.entries()) {
    const centre = Math.max(x1 + 1 - span * step / 2, Math.min(w/2, x0 + span * step / 2));
    for (let y = 0; y < tall; y++) {
      const sy = Math.round((top + bottom)/2 + (y - (tall-1)/2) * step);
      for (let x = 0; x < span; x++) {
        const sx = Math.floor(centre + (x - (span-1)/2) * step);
        const c = sy >= 0 && sy < w && sx >= 0 && sx < w ? pixels[sy*w + sx] : 0;
        const i = (y*span + x) * 4;
        patch[i] = c >> 16; patch[i+1] = c >> 8; patch[i+2] = c; patch[i+3] = c ? 255 : 0;
      }
    }
    const paint = applyPalette(patch, palette);
    const frame = index ? new Uint8Array(base.length).fill(blank) : base.slice();
    for (let y = 0; y < tall; y++) for (let x = 0; x < span; x++) {
      const i = y*span + x, at = origin + y*width + x;
      frame[at] = patch[i*4+3] ? paint[i] : base[at];
    }
    gif.writeFrame(frame, width, height, { palette: index ? undefined : table, delay: index ? 100 : 850,
      transparent: true, transparentIndex: blank, dispose: 1, repeat: 0 });
  }
  gif.finish();
  return gif.bytes();
}

self.onmessage = async (event: MessageEvent<{ outfit: Outfit; background?: Uint8Array }>) => {
  try { postMessage(await render(event.data.outfit, event.data.background)); }
  catch { postMessage(null); }
};
