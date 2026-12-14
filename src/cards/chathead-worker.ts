// Each render gets its own client rasterizer. Its colour tables and pixel buffer are global.
// Read only the pinned model files. The game page supplies seven numbers, never paths or images.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { Chathead } from '../shared/chathead';
import { content, modelScene, pack, read } from './model-scene';

function parts(head: Chathead) {
  const kits = pack('idk');
  const items = pack('obj');
  const names = [head.hat, head.cape, head.hair, head.jaw].filter(Boolean).map(code => {
    const name = code >= 512 ? items.get(code - 512) : kits.get(code - 256);
    if (!name) throw new Error('Unknown appearance code');
    return name;
  });
  const defs = new Map<string, Record<string,string>>();
  for (const path of new Bun.Glob('scripts/**/*.{idk,obj}').scanSync({ cwd: content })) {
    const text = read(path);
    if (!names.some(name => text.includes('[' + name + ']'))) continue;
    for (const block of text.split(/^\[/m)) {
      const name = block.split(']', 1)[0];
      if (!names.includes(name)) continue;
      defs.set(name, Object.fromEntries([...block.matchAll(/^(\w+)=([\w-]+)\s*$/gm)].map(m => [m[1], m[2]])));
    }
  }
  return names.map(name => {
    const def = defs.get(name);
    if (!def) throw new Error('Missing appearance definition');
    const key = head.gender === 1 ? 'womanhead' : 'manhead';
    return { def, models: [def.head1, def[key], def[key + '2']].filter(Boolean) };
  });
}

const SIZE = 256;
const W = 512;
// chathap1 opens with an open-eyed pose and a blink. Turn gently, pause, then return to the first pose.
const poses = [
  [275, -56, 1480], [330, -56, 100], [275, -56, 520],
  ...[-53,-46,-36,-24,-11,2,13,22,28,30,28,22,13,2,-11,-24,-36,-46,-53].map(y => [275,y,y === 30 ? 750 : 90]),
];

async function render(head: Chathead) {
  const { Model, Pix2D, Pix3D, Frames, assemble } = await modelScene();
  const model = assemble(parts(head));
  // ClientPlayer.recol1d, hair and skin rows in revision 289.
  model.recolour(6798, [6798,107,10283,16,4797,7744,5799,4634,33697,22433,2983,54193][head.hairColour]);
  model.recolour(4574, [4574,4550,4537,5681,5673,5790,6806,8076][head.skinColour]);
  Frames.init(356);
  Frames.unpack(new Uint8Array(readFileSync(join(content, 'models/_animset/anim_166.anim'))));
  let x0 = W, y0 = W, x1 = 0, y1 = 0;
  const frames = poses.map(([pose, yaw, delay]) => {
    const pixels = new Int32Array(W * W);
    Pix2D.setPixels(pixels, W, W);
    Pix3D.setRenderClipping();
    const m = Model.copyForAnim(model, false, false, false);
    m.prepareAnim();
    m.animate(pose);
    m.calculateNormals(64, 768, -50, -10, -50, true);
    m.objRender(0, (2048 + yaw) % 2048, 0, 0, 0, 28, 490);
    let visible = 0;
    for (let i = 0; i < pixels.length; i++) if (pixels[i]) {
      visible++;
      const x = i % W, y = i >> 9;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    if (visible < 500 || !x0 || !y0 || x1 === W - 1 || y1 === W - 1) throw new Error('Invalid head');
    return { pixels, delay };
  });
  // Fit the entire sequence inside Discord's crop. Leave the square background transparent.
  const cx = (x0+x1)/2, cy = (y0+y1)/2;
  let radius = 0;
  for (const { pixels } of frames) {
    for (let i = 0; i < pixels.length; i++) if (pixels[i]) {
      radius = Math.max(radius, (i % W - cx)**2 + ((i >> 9) - cy)**2);
    }
  }
  const step = Math.sqrt(radius) / (SIZE * 0.47);
  const rgba = frames.map(({ pixels }) => {
    const data = Buffer.alloc(SIZE * SIZE * 4);
    for (let i = 0; i < SIZE * SIZE; i++) {
      const x = Math.round(cx + (i % SIZE - SIZE/2) * step);
      const y = Math.round(cy + (Math.floor(i/SIZE) - SIZE/2) * step);
      const c = pixels[y * W + x];
      if (c) data.writeUInt32BE(((c << 8) | 255) >>> 0, 4*i);
    }
    return data;
  });
  const png = PNG.sync.write({ width: SIZE, height: SIZE, data: rgba[0] } as PNG);
  const { GIFEncoder, quantize, applyPalette } = await import('gifenc');
  const gif = GIFEncoder();
  const palette = quantize(rgba[0], 255);
  palette.unshift([0,0,0]);
  for (const [i, data] of rgba.entries()) {
    const indices = applyPalette(data, palette);
    for (let j=0; j<indices.length; j++) if (!data[4*j+3]) indices[j]=0;
    gif.writeFrame(indices, SIZE, SIZE, { palette: i ? undefined : palette, delay: frames[i].delay,
      transparent: true, transparentIndex: 0, dispose: 2, repeat: 0 });
  }
  gif.finish();
  return { gif: gif.bytes(), png };
}

self.onmessage = async (event: MessageEvent<Chathead>) => {
  try { postMessage(await render(event.data)); }
  catch { postMessage(null); }
};
