import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Only fixed paths from the card catalogs. The source ZIP has no game content.
export function readContent(path: string): string {
  try { return readFileSync(join(import.meta.dir, '../../vendor/rs-sdk/server/content', path), 'utf8'); }
  catch { return ''; }
}

let ids: Map<string, number> | undefined;
export function objectIds(): ReadonlyMap<string, number> {
  if (!ids) {
    ids = new Map();
    for (const [, id, name] of readContent('pack/obj.pack').matchAll(/^(\d+)=([\w+]+)$/gm)) ids.set(name, Number(id));
  }
  return ids;
}
