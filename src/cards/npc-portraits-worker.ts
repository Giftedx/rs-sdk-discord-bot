// One static image per NPC type. The only input from the game is a list of type IDs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { content, modelScene, pack, read } from './model-scene';

type Definition = Record<string, string>;
type Scene = Awaited<ReturnType<typeof modelScene>>;

function definitions(kind: 'npc' | 'seq', names: Set<string>) {
  const found = new Map<string, Definition>();
  for (const path of new Bun.Glob('scripts/**/*.' + kind).scanSync({ cwd: content })) {
    for (const block of read(path).split(/^\[/m)) {
      const key = block.split(']', 1)[0];
      if (!names.has(key)) continue;
      found.set(key, Object.fromEntries([...block.matchAll(/^(\w+)=([\w-]+)\s*$/gm)].map(m => [m[1], m[2]])));
    }
    if (found.size === names.size) break;
  }
  return found;
}

// The client assigns frame numbers independently of the files that contain them.
// Only load animations when a creature needs a standing pose.
function idleFrames(scene: Scene, defs: Map<string, Definition>) {
  const ready = new Set([...defs.values()].filter(d => !d.head1 && d.readyanim).map(d => d.readyanim));
  const frames = new Map<string, number>();
  const byName = new Map([...pack('anim')].map(([id, name]) => [name, id]));
  scene.Frames.init(byName.size);
  if ([...defs.values()].some(d => d.head1)) {
    scene.Frames.unpack(new Uint8Array(readFileSync(join(content, 'models/_animset/anim_166.anim'))));
  }
  if (!ready.size) return frames;
  for (const [name, seq] of definitions('seq', ready)) {
    const frame = byName.get(seq.frame1);
    if (frame !== undefined) frames.set(name, frame);
  }
  const wanted = [...frames.values()];
  for (const path of new Bun.Glob('models/_animset/*.anim').scanSync({ cwd: content })) {
    if (wanted.every(id => scene.Frames.list[id])) break;
    scene.Frames.unpack(new Uint8Array(readFileSync(join(content, path))));
  }
  return frames;
}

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
  // Fit the model before projecting it, then crop only the visible pixels.
  let radius = 0, top = Infinity, bottom = -Infinity;
  for (let i = 0; i < m.numPoints; i++) {
    radius = Math.max(radius, Math.hypot(m.pointX[i], m.pointZ[i]));
    top = Math.min(top, m.pointY[i]);
    bottom = Math.max(bottom, m.pointY[i]);
  }
  const distance = Math.ceil(Math.max(radius * 4, (bottom - top) * 1.8, 80));
  const w = 512;
  const pixels = new Int32Array(w * w);
  scene.Pix2D.setPixels(pixels, w, w);
  scene.Pix3D.setRenderClipping();
  m.calculateNormals(64, 768, -50, -10, -50, true);
  m.objRender(head ? 0 : 105, head ? 1992 : 1890, 0, 0, 0, Math.round(-(top + bottom) / 2), distance);
  let x0 = w, y0 = w, x1 = -1, y1 = -1;
  for (let i = 0; i < pixels.length; i++) if (pixels[i]) {
    const x = i % w, y = Math.floor(i / w);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (x1 < x0 || x0 === 0 || y0 === 0 || x1 === w - 1 || y1 === w - 1) throw new Error('Missing or clipped NPC');
  const size = 96, step = Math.max(x1 - x0 + 1, y1 - y0 + 1) / (size - 2);
  const png = new PNG({ width: size, height: size, fill: true });
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const x = Math.round((x0 + x1) / 2 + (i - (size - 1) / 2) * step);
    const y = Math.round((y0 + y1) / 2 + (j - (size - 1) / 2) * step);
    const c = pixels[y * w + x];
    if (c) png.data.writeUInt32BE(((c << 8) | 255) >>> 0, 4 * (j * size + i));
  }
  return PNG.sync.write(png);
}

self.onmessage = async (event: MessageEvent<number[]>) => {
  const images: Record<number, Uint8Array> = {};
  try {
    const names = pack('npc');
    const ids = event.data.filter(id => names.has(id));
    const defs = definitions('npc', new Set(ids.map(id => names.get(id)!)));
    const scene = await modelScene();
    const frames = idleFrames(scene, defs);
    for (const id of ids) {
      const def = defs.get(names.get(id)!);
      if (!def) continue;
      try { images[id] = portrait(scene, def, frames.get(def.readyanim)); }
      catch { /* A missing model should leave only this row as text. */ }
    }
    postMessage(images);
  } catch { postMessage(null); }
};
