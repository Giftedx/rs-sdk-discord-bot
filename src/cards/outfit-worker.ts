import { PNG } from 'pngjs';
import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { CARD_DEVICE_SCALE, CARD_SIZES } from './schema';
import type { Outfit } from '../shared/outfit';
import { idleFrames, modelScene, outfitViews, pack, playerParts, toPng, type ContentIndex } from './model-scene';

async function render({ gender, parts, colours, ready }: Outfit, background?: Uint8Array, assets?: ContentIndex) {
  const scene = await modelScene(assets);
  const m = scene.assemble(playerParts(parts, assets).map(({ item, def }) => {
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
  const frame = idleFrames(scene, new Map([['player', { readyanim: seq }]]), background ? sequence : undefined, assets).get(seq);
  if (frame === undefined || !scene.Frames.list[frame]) throw new Error('Missing standing pose');
  const poses = background ? sequence.filter(id => scene.Frames.list[id]) : [frame];
  const count = background ? 40 : 1;
  const models = Array.from({ length: count }, (_, i) => {
    const copy = scene.Model.copyForAnim(m, false, false, false);
    copy.prepareAnim();
    copy.calculateNormals(64, 850, -30, -50, -30, true);
    copy.animate(poses[Math.floor(i * poses.length * 2 / count) % poses.length]);
    // The shared human skeleton assigns toes and heels 28–31 and lower legs 18–19. The
    // standing pose lifts one boot. Keep the bind height at the soles and
    // blend back to the animated pose up the shins, preserving the stance.
    for (let v = 0; v < m.numPoints; v++) {
      const label = m.vertexLabel[v];
      if (label !== 18 && label !== 19 && (label < 28 || label > 31)) continue;
      const weight = Math.min(1, Math.max(0, (m.pointY[v] + 40) / 30));
      copy.pointY[v] += Math.round((m.pointY[v] - copy.pointY[v]) * weight);
    }
    return copy;
  });
  const views = outfitViews(scene, models);
  return background ? turntable(background, views) : toPng(views[0], null);
}

// Use a single camera scale and palette for the whole turn. Only the model area
// changes after the first frame. The rest of the card stays sharp and still.
function turntable(background: Uint8Array, views: ReturnType<typeof outfitViews>) {
  const scale = CARD_DEVICE_SCALE;
  const bytes = Buffer.from(background);
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (width !== CARD_SIZES.equipment.width * scale || height < 360 * scale || height > CARD_SIZES.equipment.height * scale) {
    throw new Error('Unexpected equipment card dimensions');
  }
  const { data } = PNG.sync.read(bytes);
  const w = views[0].w;
  const centre = w / 2;
  const radius = Math.max(...views.map(v => Math.max(centre - v.x0, v.x1 + 1 - centre)));
  const top = Math.min(...views.map(v => v.y0)), bottom = Math.max(...views.map(v => v.y1));
  const span = 150 * scale, tall = 280 * scale;
  const step = Math.max(2 * radius / span, (bottom - top + 1) / (tall - 12 * scale));
  const origin = Math.floor((height - tall) / 2 + 16 * scale) * width + (width - span) / 2;
  // A soft, stationary contact shadow gives the boots a visible ground plane.
  const floor = (tall - 1) / 2 + (bottom - top) / (2 * step);
  const shadowWidth = Math.min(span / 2, (bottom - top) / (3 * step));
  for (let y = Math.floor(floor - 5 * scale); y <= floor + 5 * scale; y++) {
    for (let x = 0; x < span; x++) {
      const r2 = ((x - span / 2) / shadowWidth) ** 2 + ((y - floor) / (5 * scale)) ** 2;
      if (r2 >= 1) continue;
      const at = (origin + y * width + x) * 4;
      for (let c = 0; c < 3; c++) data[at+c] *= 1 - 0.55 * (1 - r2) ** 2;
    }
  }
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
  const left = origin % width, topY = Math.floor(origin / width);
  const patch = new Uint8Array(span * tall * 4);
  const rect = new Uint8Array(span * tall);
  for (const [index, { pixels }] of views.entries()) {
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
    for (let y = 0; y < tall; y++) for (let x = 0; x < span; x++) {
      const i = y * span + x;
      rect[i] = patch[i * 4 + 3] ? paint[i] : base[origin + y * width + x];
    }
    if (index === 0) {
      const frame = base.slice();
      for (let y = 0; y < tall; y++) frame.set(rect.subarray(y * span, (y + 1) * span), origin + y * width);
      gif.writeFrame(frame, width, height, { palette: table, delay: 850,
        transparent: true, transparentIndex: blank, dispose: 1, repeat: 0 });
    } else {
      const offset = gif.bytesView().length + 8;
      gif.writeFrame(rect, span, tall, { delay: 100, transparent: false, transparentIndex: 0, dispose: 1, repeat: 0 });
      const out = gif.bytesView();
      if (out[offset] !== 0x2c) throw new Error('Missing GIF image descriptor');
      const descriptor = new DataView(out.buffer, out.byteOffset + offset);
      descriptor.setUint16(1, left, true);
      descriptor.setUint16(3, topY, true);
    }
  }
  gif.finish();
  return gif.bytes();
}

self.onmessage = async (event: MessageEvent<{ outfit: Outfit; background?: Uint8Array; assets?: ContentIndex }>) => {
  try { postMessage(await render(event.data.outfit, event.data.background, event.data.assets)); }
  catch { postMessage(null); }
};
