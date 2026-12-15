import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// A source ZIP can draw samples without prayer icons. If the SDK is present,
// let import errors surface instead of hiding a broken checkout.
type Prayers = Pick<typeof import('../../vendor/rs-sdk/sdk/types'), 'PRAYER_NAMES' | 'PRAYER_LEVELS'>;
export const { PRAYER_NAMES, PRAYER_LEVELS }: Prayers = existsSync(new URL('../../vendor/rs-sdk/sdk/types.ts', import.meta.url))
  ? require('../../vendor/rs-sdk/sdk/types')
  : { PRAYER_NAMES: [], PRAYER_LEVELS: [] };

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
