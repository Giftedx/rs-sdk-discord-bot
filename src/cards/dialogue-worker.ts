import { GIFEncoder, applyPalette, quantize } from 'gifenc';
import { PNG } from 'pngjs';
import type { DialogueAnimation } from './dialogue-animation';
import { definitions, draw, loadFrames, modelScene, pack, playerHead, type ContentIndex } from './model-scene';

type Scene = Awaited<ReturnType<typeof modelScene>>;
type Rect = NonNullable<DialogueAnimation['portraits'][number]>;
type Pose = { primary: number; secondary?: number; delay: number };

// IfType.getTempModel applies the expression and then the mouth track. The
// interface advances after delay + 1 client cycles, each lasting 20 ms.
function sequences(scene: Scene, { lines }: DialogueAnimation['card'], assets?: ContentIndex) {
  const names = pack('seq');
  const speech = new Map<number, string>();
  for (const { sequence } of lines) {
    if (sequence === undefined) continue;
    const name = names.get(sequence);
    if (name && /^(?:short)?chat[a-z]+[1-4]$/.test(name)) speech.set(sequence, name);
  }
  const defs = definitions('seq', new Set(speech.values()), assets);
  const ids = new Map([...pack('anim')].map(([id, name]) => [name, id]));
  const tracks = new Map<number, Pose[]>();
  const wanted = new Set<number>();
  for (const [id, name] of speech) {
    const seq = defs.get(name);
    if (!seq) continue;
    const poses: Pose[] = [];
    for (let i = 1; i <= 128 && seq['frame' + i]; i++) {
      const primary = ids.get(seq['frame' + i]), secondary = ids.get(seq['iframe' + i]);
      if (primary === undefined || (seq['iframe' + i] && secondary === undefined)) break;
      wanted.add(primary);
      if (secondary !== undefined) wanted.add(secondary);
      poses.push({ primary, secondary, delay: Number(seq['delay' + i] ?? 0) });
    }
    if (poses.length && !seq['frame' + (poses.length + 1)]) tracks.set(id, poses);
  }
  scene.Frames.init(ids.size);
  loadFrames(scene, [...wanted], assets);
  for (const poses of tracks.values()) for (const pose of poses) {
    pose.delay = 20 * (1 + (pose.delay || scene.Frames.list[pose.primary]?.delay || 1));
  }
  return tracks;
}

function renderTrack(scene: Scene, model: ReturnType<Scene['assemble']>, player: boolean, poses: Pose[], size: number) {
  // chat1:com_0 and npcchat1:com_0 use opposite yaw, with the same tilt and zoom.
  const { Model, Frames, Pix3D } = scene;
  const eyeY = (Pix3D.sinTable[40] * 796) >> 16, eyeZ = (Pix3D.cosTable[40] * 796) >> 16;
  const cache = new Map<string, ReturnType<typeof draw>>();
  const views = poses.map(({ primary, secondary }) => {
    const key = primary + ':' + secondary;
    const cached = cache.get(key);
    if (cached) return cached;
    const copy = Model.copyForAnim(model, false, false, false);
    copy.prepareAnim();
    for (const frame of [primary, secondary]) {
      if (frame === undefined) continue;
      if (!Frames.list[frame]) throw new Error('Missing speech frame');
      copy.animate(frame);
    }
    copy.calculateNormals(64, 768, -50, -10, -50, true);
    const view = draw(scene, () => copy.objRender(0, player ? 166 : 1882, 0, 40, 0, eyeY, eyeZ));
    cache.set(key, view);
    return view;
  });
  // Fit once per line. Recentring individual frames would erase nods.
  const left = Math.min(...views.map(v => v.x0)), right = Math.max(...views.map(v => v.x1));
  const top = Math.min(...views.map(v => v.y0)), bottom = Math.max(...views.map(v => v.y1));
  const step = Math.max(right - left + 1, bottom - top + 1) / (size - 2);
  const frames = new Map<ReturnType<typeof draw>, Int32Array>();
  return views.map((view, i) => {
    let pixels = frames.get(view);
    if (!pixels) {
      pixels = new Int32Array(size * size);
      for (let j = 0; j < pixels.length; j++) {
        const x = Math.round((left + right) / 2 + (j % size - (size - 1) / 2) * step);
        const y = Math.round((top + bottom) / 2 + (Math.floor(j / size) - (size - 1) / 2) * step);
        pixels[j] = x >= 0 && x < view.w && y >= 0 && y < view.w ? view.pixels[y * view.w + x] : 0;
      }
      frames.set(view, pixels);
    }
    return { pixels, delay: poses[i].delay };
  });
}

// gifenc writes each image at (0,0). Set the image descriptor's left and top
// after its eight-byte graphics control extension. This keeps each later frame
// the size of one face, even on a six-page card.
function writeFace(gif: ReturnType<typeof GIFEncoder>, rect: Rect, pixels: Uint8Array, delay: number) {
  const offset = gif.bytesView().length + 8;
  gif.writeFrame(pixels, rect.size, rect.size, { delay, dispose: 1, repeat: 0, transparent: false, transparentIndex: 0 });
  const bytes = gif.bytesView();
  if (bytes[offset] !== 0x2c) throw new Error('Missing GIF image descriptor');
  const descriptor = new DataView(bytes.buffer, bytes.byteOffset + offset);
  descriptor.setUint16(1, rect.x, true);
  descriptor.setUint16(3, rect.y, true);
}

async function animate({ png, card, portraits, assets }: DialogueAnimation & { assets?: ContentIndex }) {
  const scene = await modelScene(assets);
  const tracks = sequences(scene, card, assets);
  if (!tracks.size) return null;
  const names = pack('npc');
  const npcs = definitions('npc', new Set(card.lines.flatMap(l => names.get(l.npcId ?? -1) ?? [])), assets);
  const { width, height, data } = PNG.sync.read(Buffer.from(png));
  const palette = quantize(data, 256);
  const base = applyPalette(data, palette);
  const clips: { rect: Rect; frames: { patch: Uint8Array; delay: number }[] }[] = [];
  let playerModel: ReturnType<Scene['assemble']> | undefined;
  const npcModels = new Map<number, ReturnType<Scene['assemble']>>();
  for (const [index, line] of card.lines.entries()) {
    const rect = portraits[index], poses = tracks.get(line.sequence ?? -1);
    if (!rect || !poses) continue;
    const { x, y, size } = rect;
    if (size <= 0 || size > 256 || x < 1 || y < 0 || x + size > width || y + size > height) continue;
    try {
      let model: ReturnType<Scene['assemble']> | undefined;
      if (line.player) {
        if (!card.chathead) continue;
        playerModel ??= playerHead(scene, card.chathead, assets);
        model = playerModel;
      } else {
        const npcId = line.npcId ?? -1;
        model = npcModels.get(npcId);
        if (!model) {
          const def = npcs.get(names.get(npcId) ?? '');
          if (!def?.head1) continue;
          model = scene.assemble([{
            def, models: Object.keys(def).filter(k => /^head\d+$/.test(k)).map(k => def[k]),
          }]);
          npcModels.set(npcId, model);
        }
      }
      const views = renderTrack(scene, model, line.player, poses, size);
      const patches = new Map<Int32Array, Uint8Array>();
      const frames = views.map(({ pixels, delay }) => {
        let patch = patches.get(pixels);
        if (!patch) {
          const rgba = Buffer.alloc(size * size * 4);
          for (let i = 0; i < pixels.length; i++) {
            // The chat parchment is a vertical gradient. Sample its clear
            // padding at this row to erase every pixel of the previous face.
            const bg = ((y + Math.floor(i / size)) * width + x - 1) * 4;
            rgba.writeUInt32BE(pixels[i] ? ((pixels[i] << 8) | 255) >>> 0 : data.readUInt32BE(bg), i * 4);
          }
          patch = applyPalette(rgba, palette);
          patches.set(pixels, patch);
        }
        return { patch, delay };
      });
      if (patches.size < 2) continue;
      const rest = frames.at(-1)!.patch;
      for (let j = 0; j < size; j++) base.set(rest.subarray(j * size, (j + 1) * size), (y + j) * width + x);
      clips.push({ rect, frames });
    } catch { /* Leave this speaker's still portrait in place. */ }
  }
  if (!clips.length) return null;
  const gif = GIFEncoder();
  gif.writeFrame(base, width, height, { palette, delay: 450, dispose: 1, repeat: 0, transparent: false, transparentIndex: 0 });
  for (const { rect, frames } of clips) {
    for (const { patch, delay } of frames) writeFace(gif, rect, patch, delay);
    if (gif.bytesView().length > 6_000_000) return null;
  }
  gif.finish();
  return gif.bytes();
}

self.onmessage = async (event: MessageEvent<DialogueAnimation & { assets?: ContentIndex }>) => {
  try { postMessage(await animate(event.data)); }
  catch { postMessage(null); }
};
