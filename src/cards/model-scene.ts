// Import only inside an isolated card worker. Model, Pix2D and Pix3D use global buffers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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

export async function modelScene() {
  const Model = await client('dash3d/Model');
  const Pix2D = await client('graphics/Pix2D');
  const Pix3D = await client('dash3d/Pix3D');
  const Frames = await client('dash3d/AnimFrame');
  const paths = new Map<string, string>();
  for (const path of new Bun.Glob('models/**/*.ob2').scanSync({ cwd: content })) {
    paths.set(path.split(/[\\/]/).pop()!.slice(0, -4), path);
  }
  // The client adds random jitter to brightness. Keep colours stable on every render.
  const random = Math.random;
  try {
    Math.random = () => 0.5;
    Pix3D.initColourTable(0.8);
  } finally { Math.random = random; }
  Pix3D.lowDetail = false;
  function assemble(parts: { def: Record<string, string>; models: string[] }[]) {
    let id = 0;
    Model.init(parts.reduce((n, p) => n + p.models.length, 0), {});
    const pieces = parts.flatMap(({ def, models }) => models.map(name => {
      const path = paths.get(name);
      if (!path) throw new Error('Missing model');
      Model.unpack(id, new Uint8Array(readFileSync(join(content, path))));
      const piece = Model.load(id++);
      for (let i = 1; def['recol' + i + 's']; i++) {
        piece.recolour(Number(def['recol' + i + 's']), Number(def['recol' + i + 'd']));
      }
      return piece;
    }));
    if (!pieces.length) throw new Error('No model');
    return Model.combineForAnim(pieces, pieces.length);
  }
  return { Model, Pix2D, Pix3D, Frames, assemble };
}
