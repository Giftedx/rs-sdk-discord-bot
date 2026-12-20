import { readOutfit, type Outfit } from '../shared/outfit';
import { isCardFrame, isCardGif } from './schema';
import { contentIndex } from './model-scene';
import { renderWorker } from './render-worker';

export async function renderOutfit(outfit: Outfit, background?: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  const input = readOutfit(outfit);
  if (!input) throw new Error('Invalid outfit');
  const png = await renderWorker<Uint8Array>(() => new Worker(new URL('./outfit-worker.ts', import.meta.url).href),
    { outfit: input, background, assets: contentIndex() }, background ? 6500 : 2500, 'Cannot render the outfit', signal);
  if (!(background ? isCardGif(png) : isCardFrame(png))) throw new Error('Cannot render the outfit');
  return png;
}
