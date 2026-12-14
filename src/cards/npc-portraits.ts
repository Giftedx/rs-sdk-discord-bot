import { asBuffer } from '../shared/runtime';
import { isPng } from './schema';

type Images = Record<number, Uint8Array>;

function renderBatch(ids: number[]): Promise<Images> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./npc-portraits-worker.ts', import.meta.url).href);
    const timer = setTimeout(() => finish(), 2500);
    function finish(images?: Images) {
      clearTimeout(timer);
      worker.terminate();
      if (images) resolve(images);
      else reject(new Error('Cannot render NPC portraits'));
    }
    worker.onerror = () => finish();
    worker.onmessage = (event: MessageEvent<Images>) => finish(event.data);
    worker.postMessage(ids);
  });
}

// Cache by type, never by name or world slot. One model worker per card tab at a time.
export function npcPortraits(render = renderBatch) {
  const cache = new Map<number, string | null>();
  let pending = Promise.resolve();
  return async (rows: readonly { npcId?: number }[]) => {
    const ids = [...new Set(rows.map(n => n.npcId).filter((id): id is number =>
      id !== undefined && Number.isInteger(id) && id >= 0 && id < 65536))].slice(0, 8);
    if (ids.some(id => !cache.has(id))) {
      pending = pending.then(async () => {
        const missing = ids.filter(id => !cache.has(id));
        if (!missing.length) return;
        const images = await render(missing);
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
