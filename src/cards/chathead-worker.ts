// Each render gets its own client rasterizer. Its colour tables and pixel buffer are global.
// Read only the pinned model files. The game page supplies seven numbers, never paths or images.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { Chathead } from '../shared/chathead';
import { content, modelScene, playerHead, type ContentIndex } from './model-scene';

const SIZE = 256;
const W = 512;
// chathap1 opens with an open-eyed pose and a blink. Turn gently, pause, then return to the first pose.
const poses = [
  [275, -56, 1480], [330, -56, 100], [275, -56, 520],
  ...[-53,-46,-36,-24,-11,2,13,22,28,30,28,22,13,2,-11,-24,-36,-46,-53].map(y => [275,y,y === 30 ? 750 : 90]),
];

type ChatheadRequest = Chathead | { head: Chathead; pngOnly?: boolean; assets?: ContentIndex };

async function render(head: Chathead, pngOnly = false, assets?: ContentIndex) {
  const scene = await modelScene(assets);
  const { Model, Pix2D, Pix3D, Frames } = scene;
  const model = playerHead(scene, head, assets);
  Frames.init(356);
  Frames.unpack(new Uint8Array(readFileSync(join(content, 'models/_animset/anim_166.anim'))));
  const activePoses = pngOnly ? [poses[0]] : poses;
  let x0 = W, y0 = W, x1 = 0, y1 = 0;
  const pixelCache = new Map<string, Int32Array>();
  const frames = activePoses.map(([pose, yaw, delay]) => {
    const key = `${pose}:${yaw}`;
    let pixels = pixelCache.get(key);
    if (!pixels) {
      pixels = new Int32Array(W * W);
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
      pixelCache.set(key, pixels);
    }
    return { key, pixels, delay };
  });
  // Fit the entire sequence inside Discord's crop. Leave the square background transparent.
  const cx = (x0+x1)/2, cy = (y0+y1)/2;
  let radius = 0;
  for (const pixels of pixelCache.values()) {
    for (let i = 0; i < pixels.length; i++) if (pixels[i]) {
      radius = Math.max(radius, (i % W - cx)**2 + ((i >> 9) - cy)**2);
    }
  }
  const step = Math.sqrt(radius) / (SIZE * 0.47);
  const rgbaCache = new Map<string, Buffer>();
  const getRgba = (key: string, pixels: Int32Array) => {
    let data = rgbaCache.get(key);
    if (!data) {
      data = Buffer.alloc(SIZE * SIZE * 4);
      for (let i = 0; i < SIZE * SIZE; i++) {
        const x = Math.round(cx + (i % SIZE - SIZE/2) * step);
        const y = Math.round(cy + (Math.floor(i/SIZE) - SIZE/2) * step);
        const c = x >= 0 && x < W && y >= 0 && y < W ? pixels[y * W + x] : 0;
        if (c) data.writeUInt32BE(((c << 8) | 255) >>> 0, 4*i);
      }
      rgbaCache.set(key, data);
    }
    return data;
  };
  const firstRgba = getRgba(frames[0].key, frames[0].pixels);
  const png = PNG.sync.write({ width: SIZE, height: SIZE, data: firstRgba } as PNG);
  if (pngOnly) return { gif: new Uint8Array(0), png };
  const { GIFEncoder, quantize, applyPalette } = await import('gifenc');
  const gif = GIFEncoder();
  const palette = quantize(firstRgba, 255);
  palette.unshift([0,0,0]);
  const indexCache = new Map<string, Uint8Array>();
  for (const [i, { key, pixels, delay }] of frames.entries()) {
    let indices = indexCache.get(key);
    if (!indices) {
      const data = getRgba(key, pixels);
      indices = applyPalette(data, palette);
      for (let j=0; j<indices.length; j++) if (!data[4*j+3]) indices[j]=0;
      indexCache.set(key, indices);
    }
    gif.writeFrame(indices, SIZE, SIZE, { palette: i ? undefined : palette, delay,
      transparent: true, transparentIndex: 0, dispose: 2, repeat: 0 });
  }
  gif.finish();
  return { gif: gif.bytes(), png };
}

self.onmessage = async (event: MessageEvent<ChatheadRequest>) => {
  try {
    const data = event.data;
    const isReq = data != null && typeof data === 'object' && 'head' in data;
    const head = isReq ? data.head : data;
    const pngOnly = isReq ? Boolean(data.pngOnly) : false;
    const assets = isReq ? data.assets : undefined;
    postMessage(await render(head, pngOnly, assets));
  }
  catch { postMessage(null); }
};
