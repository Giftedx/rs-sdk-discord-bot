import { asBuffer } from '../shared/runtime';
import { isPng } from './schema';
import { renderWorker } from './render-worker';

type Images = Record<number, Uint8Array>;

function renderBatch(ids: number[], signal?: AbortSignal): Promise<Images> {
  return renderWorker<Images>(() => new Worker(new URL('./npc-portraits-worker.ts', import.meta.url).href),
    ids, 2500, 'Cannot render NPC portraits', signal);
}

// Cache by type, never by name or world slot. One model worker per card tab at a time.
export function npcPortraits(render = renderBatch, signal?: AbortSignal) {
  const cache = new Map<number, string | null>();
  let pending = Promise.resolve();
  return async (rows: readonly { npcId?: number }[]) => {
    const ids = [...new Set(rows.map(n => n.npcId).filter((id): id is number =>
      id !== undefined && Number.isInteger(id) && id >= 0 && id < 65536))].slice(0, 8);
    if (ids.some(id => !cache.has(id))) {
      const limit = AbortSignal.timeout(2500);
      const deadline = signal ? AbortSignal.any([signal, limit]) : limit;
      pending = pending.then(async () => {
        const missing = ids.filter(id => !cache.has(id));
        if (!missing.length) return;
        const images = await render(missing, deadline);
        for (const id of missing) {
          const png = images[id];
          cache.set(id, png && isPng(png) ? 'data:image/png;base64,' + asBuffer(png).toString('base64') : null);
          if (cache.size > 128) cache.delete(cache.keys().next().value!);
        }
      }).catch(() => {}); // A failed worker can retry on the next inspection.
      await pending;
    }
    const icons: Record<string, string> = {};
    for (const id of ids) {
      const src = cache.get(id);
      if (src) icons['npc:' + id] = src;
    }
    return icons;
  };
}
