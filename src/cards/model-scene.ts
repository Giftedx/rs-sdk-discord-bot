// Import only inside an isolated card worker. Model, Pix2D and Pix3D use global buffers.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { Chathead } from '../shared/chathead';

const server = join(import.meta.dir, '../../vendor/rs-sdk/server');
export const content = join(server, 'content');
export const read = (file: string) => readFileSync(join(content, file), 'utf8');
export const pack = (kind: string) => new Map(read('pack/' + kind + '.pack').trim().split(/\r?\n/).map(line => {
  const [id, name] = line.split('=');
  return [Number(id), name] as const;
}));

// The webclient has its own TS path aliases. Load it at run time like the other vendor modules.
async function client(name: string) {
  return (await import(join(server, 'webclient/src', name + '.ts'))).default;
}

type DefKind = 'npc' | 'seq' | 'idk' | 'obj';
export interface ContentIndex {
  models: Map<string, string>;
  defs: Record<DefKind, string[]>;
  anims: string[];
  animByFrame?: Map<number, string>;
}

let cachedIndex: ContentIndex | undefined;

function indexAnimFrames(bytes: Uint8Array, path: string, animByFrame: Map<number, string>) {
  if (bytes.length < 10) return;
  const headLength = (bytes[bytes.length - 8]! << 8) | bytes[bytes.length - 7]!;
  const total = (bytes[0]! << 8) | bytes[1]!;
  if (headLength + 10 > bytes.length || 2 + total * 3 > headLength + 2) return;
  for (let i = 0; i < total; i++) {
    const off = 2 + i * 3;
    const id = (bytes[off]! << 8) | bytes[off + 1]!;
    if (!animByFrame.has(id)) animByFrame.set(id, path);
  }
}

export function contentIndex(): ContentIndex {
  if (cachedIndex) return cachedIndex;
  const models = new Map<string, string>();
  const defs: Record<DefKind, string[]> = { npc: [], seq: [], idk: [], obj: [] };
  const anims: string[] = [];
  const animByFrame = new Map<number, string>();
  if (existsSync(content)) {
    for (const path of new Bun.Glob('models/**/*.ob2').scanSync({ cwd: content })) {
      models.set(path.split(/[\\/]/).pop()!.slice(0, -4), path);
    }
    for (const path of new Bun.Glob('scripts/**/*.*').scanSync({ cwd: content })) {
      if (path.endsWith('.npc')) defs.npc.push(path);
      else if (path.endsWith('.seq')) defs.seq.push(path);
      else if (path.endsWith('.idk')) defs.idk.push(path);
      else if (path.endsWith('.obj')) defs.obj.push(path);
    }
    for (const path of new Bun.Glob('models/_animset/*.anim').scanSync({ cwd: content })) {
      anims.push(path);
      indexAnimFrames(new Uint8Array(readFileSync(join(content, path))), path, animByFrame);
    }
  }
  return (cachedIndex = { models, defs, anims, animByFrame });
}

export async function modelScene(assets?: ContentIndex) {
  const colours = (await import(join(server, 'engine/src/util/ColorConversion.ts'))).default;
  const Model = await client('dash3d/Model');
  const Pix2D = await client('graphics/Pix2D');
  const Pix3D = await client('dash3d/Pix3D');
  const Frames = await client('dash3d/AnimFrame');
  let paths: Map<string, string>;
  if (assets) {
    paths = assets.models;
  } else {
    paths = new Map<string, string>();
    for (const path of new Bun.Glob('models/**/*.ob2').scanSync({ cwd: content })) {
      paths.set(path.split(/[\\/]/).pop()!.slice(0, -4), path);
    }
  }
  // The client adds random jitter to brightness. Keep colours stable on every render.
  const random = Math.random;
  try {
    Math.random = () => 0.5;
    Pix3D.initColourTable(0.8);
  } finally { Math.random = random; }
  Pix3D.lowDetail = false;
  function assemble(parts: { def: Record<string, string>; models: string[]; offset?: number }[]) {
    let id = 0;
    Model.init(parts.reduce((n, p) => n + p.models.length, 0), {});
    const pieces = parts.flatMap(({ def, models, offset }) => models.map(name => {
      const path = paths.get(name);
      if (!path) throw new Error('Missing model');
      Model.unpack(id, new Uint8Array(readFileSync(join(content, path))));
      const piece = Model.load(id++);
      for (let i = 1; def['recol' + i + 's']; i++) {
        // Match ObjConfig and NpcConfig. Small pairs are texture IDs, not RGB15.
        const from = Number(def['recol' + i + 's']), to = Number(def['recol' + i + 'd']);
        if (from >= 100 || to >= 100) piece.recolour(colours.rgb15toHsl16(from), colours.rgb15toHsl16(to));
        else piece.recolour(from, to);
      }
      if (offset) piece.translate(offset, 0, 0);
      return piece;
    }));
    if (!pieces.length) throw new Error('No model');
    return Model.combineForAnim(pieces, pieces.length);
  }
  return { Model, Pix2D, Pix3D, Frames, assemble };
}

type Definition = Record<string, string>;
type Scene = Awaited<ReturnType<typeof modelScene>>;

export function definitions(kind: DefKind, names: Set<string>, assets?: ContentIndex) {
  const found = new Map<string, Definition>();
  if (!names.size) return found;
  const files = assets ? assets.defs[kind] : new Bun.Glob('scripts/**/*.' + kind).scanSync({ cwd: content });
  for (const path of files) {
    for (const block of read(path).split(/^\[/m)) {
      const key = block.split(']', 1)[0];
      if (!names.has(key)) continue;
      found.set(key, Object.fromEntries([...block.matchAll(/^(\w+)=([\w-]+(?:,-?\d+)?)\s*$/gm)].map(m => [m[1], m[2]])));
    }
    if (found.size === names.size) break;
  }
  return found;
}

// The client assigns frame numbers independently of the files that contain them.
// Load the standing poses and optional player sequence in one pass.
export function idleFrames(scene: Scene, defs: Map<string, Definition>, sequence?: number[], assets?: ContentIndex) {
  const ready = new Set([...defs.values()].filter(d => !d.head1 && d.readyanim).map(d => d.readyanim));
  const frames = new Map<string, number>();
  const byName = new Map([...pack('anim')].map(([id, name]) => [name, id]));
  scene.Frames.init(byName.size);
  if ([...defs.values()].some(d => d.head1)) {
    scene.Frames.unpack(new Uint8Array(readFileSync(join(content, 'models/_animset/anim_166.anim'))));
  }
  if (!ready.size) return frames;
  for (const [name, seq] of definitions('seq', ready, assets)) {
    const frame = byName.get(seq.frame1);
    if (frame !== undefined) frames.set(name, frame);
    if (sequence) {
      for (let i = 1; i <= 48 && seq['frame' + i]; i++) {
        const id = byName.get(seq['frame' + i]);
        if (id !== undefined) sequence.push(id);
      }
    }
  }
  loadFrames(scene, [...frames.values(), ...(sequence ?? [])], assets);
  return frames;
}

export function loadFrames(scene: Scene, wanted: number[], assets?: ContentIndex) {
  const unpacked = new Set<string>();
  if (assets?.animByFrame?.size) {
    let missingFromIndex = false;
    for (const id of wanted) {
      if (scene.Frames.list[id]) continue;
      const path = assets.animByFrame.get(id);
      if (path) unpacked.add(path);
      else missingFromIndex = true;
    }
    for (const path of unpacked) {
      scene.Frames.unpack(new Uint8Array(readFileSync(join(content, path))));
    }
    if (!missingFromIndex && wanted.every(id => scene.Frames.list[id])) return;
  }
  const files = assets ? assets.anims : new Bun.Glob('models/_animset/*.anim').scanSync({ cwd: content });
  for (const path of files) {
    if (wanted.every(id => scene.Frames.list[id])) break;
    if (unpacked.has(path)) continue;
    scene.Frames.unpack(new Uint8Array(readFileSync(join(content, path))));
  }
}

type Model = ReturnType<Scene['assemble']>;

function bounds(poses: Model[]) {
  let radius = 0, top = Infinity, bottom = -Infinity;
  for (const m of poses) for (let i = 0; i < m.numPoints; i++) {
    radius = Math.max(radius, Math.hypot(m.pointX[i], m.pointZ[i]));
    top = Math.min(top, m.pointY[i]);
    bottom = Math.max(bottom, m.pointY[i]);
  }
  return { radius, top, bottom };
}

export function project(scene: Scene, m: Model, pitch: number, yaw: number) {
  const { radius, top, bottom } = bounds([m]);
  const distance = Math.ceil(Math.max(radius * 4, (bottom - top) * 1.8, 80));
  const view = draw(scene, () => m.objRender(pitch, yaw, 0, 0, 0, Math.round(-(top + bottom) / 2), distance));
  return toPng(view, 96);
}

// One level, orthographic view for the whole turn. Keep depth for the client's
// face sorting, but cancel its perspective divide so both boots meet the floor.
export function outfitViews(scene: Scene, poses: Model[]) {
  const { radius, top, bottom } = bounds(poses);
  const scale = 480 / Math.max(2 * radius, bottom - top);
  const centre = (top + bottom) / 2;
  return poses.map((m, index) => {
    const yaw = 2 * Math.PI * (145 / 2048 + index / poses.length);
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const distance = 2048;
    for (let i = 0; i < m.numPoints; i++) {
      const x = m.pointX[i], z = m.pointZ[i];
      const depth = Math.round(z * cos - x * sin);
      // objRender projects each coordinate as (coordinate << 9) / (distance + depth).
      // Aim at pixel centres because the client truncates towards zero.
      const units = (distance + depth) / 512;
      const px = Math.round((x * cos + z * sin) * scale);
      const py = Math.round((m.pointY[i] - centre) * scale);
      m.pointX[i] = Math.round((px + Math.sign(px) / 2) * units);
      m.pointY[i] = Math.round((py + Math.sign(py) / 2) * units);
      m.pointZ[i] = depth;
    }
    return draw(scene, () => m.objRender(0, 0, 0, 0, 0, 0, distance));
  });
}

export function draw(scene: Scene, render: () => void) {
  const w = 512;
  const pixels = new Int32Array(w * w);
  scene.Pix2D.setPixels(pixels, w, w);
  scene.Pix3D.setRenderClipping();
  render();
  let x0 = w, y0 = w, x1 = -1, y1 = -1;
  for (let i = 0; i < pixels.length; i++) if (pixels[i]) {
    const x = i % w, y = Math.floor(i / w);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (x1 < x0 || x0 === 0 || y0 === 0 || x1 === w - 1 || y1 === w - 1) throw new Error('Missing or clipped model');
  return { pixels, w, x0, x1, y0, y1 };
}

export function playerHead(scene: Scene, head: Chathead, assets?: ContentIndex) {
  const model = scene.assemble(playerParts([head.hat, head.cape, head.hair, head.jaw], assets).map(({ def }) => {
    const key = head.gender === 1 ? 'womanhead' : 'manhead';
    return { def, models: [def.head1, def[key], def[key + '2']].filter(Boolean) };
  }));
  // ClientPlayer.recol1d, hair and skin rows in revision 289.
  model.recolour(6798, [6798,107,10283,16,4797,7744,5799,4634,33697,22433,2983,54193][head.hairColour]);
  model.recolour(4574, [4574,4550,4537,5681,5673,5790,6806,8076][head.skinColour]);
  return model;
}

export function toPng({ pixels, w, x0, x1, y0, y1 }: ReturnType<typeof draw>, size: number | null) {
  const step = size === null ? 1 : Math.max(x1 - x0 + 1, y1 - y0 + 1) / (size - 2);
  const width = size ?? (x1 - x0 + 1), height = size ?? (y1 - y0 + 1);
  const png = new PNG({ width, height, fill: true });
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const x = Math.round((x0 + x1) / 2 + (i - (width - 1) / 2) * step);
    const y = Math.round((y0 + y1) / 2 + (j - (height - 1) / 2) * step);
    const c = x >= 0 && x < w && y >= 0 && y < w ? pixels[y * w + x] : 0;
    if (c) png.data.writeUInt32BE(((c << 8) | 255) >>> 0, 4 * (j * width + i));
  }
  return PNG.sync.write(png);
}

export function playerParts(parts: number[], assets?: ContentIndex) {
  const kits = pack('idk'), items = pack('obj');
  const pieces = parts.filter(Boolean).map(code => {
    const item = code >= 512;
    const name = item ? items.get(code - 512) : kits.get(code - 256);
    if (!name) throw new Error('Unknown outfit part');
    return { item, name };
  });
  const defs = (item: boolean) => definitions(item ? 'obj' : 'idk',
    new Set(pieces.filter(p => p.item === item).map(p => p.name)), assets);
  const worn = defs(true), body = defs(false);
  return pieces.map(({ item, name }) => {
    const def = (item ? worn : body).get(name);
    if (!def) throw new Error('Missing appearance definition');
    return { def, item };
  });
}
