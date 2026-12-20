import { asBuffer } from '../shared/runtime';
import { contentIndex } from './model-scene';
import { isPng, type QuestEntry } from './schema';
import { renderWorker } from './render-worker';

type Images = Record<string, Uint8Array>;

function render(sealOnly = false, signal?: AbortSignal): Promise<Images> {
  return renderWorker<Images>(() => new Worker(new URL('./quest-art-worker.ts', import.meta.url).href),
    sealOnly ? { sealOnly: true } : { sealOnly: false, assets: contentIndex() }, 8_000, 'Cannot render quest art', signal);
}

export async function questSeal() {
  const { seal } = await render(true);
  return seal && isPng(seal) ? asBuffer(seal) : null;
}

// Share one cold render across callers. Send only requested images to the card page.
export function questArt(load = render, signal?: AbortSignal) {
  let pending: Promise<Map<string, string>> | undefined;
  return async (entries: readonly QuestEntry[]) => {
    if (!entries.length) return {};
    pending ??= load(false, signal).then(images => {
      const icons = new Map<string, string>();
      for (const [name, png] of Object.entries(images)) {
        if (isPng(png)) icons.set(name, 'data:image/png;base64,' + asBuffer(png).toString('base64'));
      }
      return icons;
    }).catch(() => {
      pending = undefined;
      return new Map<string, string>();
    });
    const icons = await pending;
    const out: Record<string, string> = {};
    for (const key of ['seal', ...entries.map(q => q.name)]) {
      const src = icons.get(key);
      if (src) out[key === 'seal' ? 'rosette' : 'quest:' + key] = src;
    }
    return out;
  };
}
