import { contentIndex } from './model-scene';
import { isCardGif, type DialogueCard } from './schema';
import { renderWorker } from './render-worker';

export interface DialogueAnimation {
  png: Uint8Array;
  card: DialogueCard;
  portraits: ({ x: number; y: number; size: number } | null)[];
}

// The Chromium screenshot is also the fallback if the game files are missing,
// the client supplies an unknown sequence or the encoder exceeds its budget.
export async function animateDialogue(input: DialogueAnimation, signal?: AbortSignal): Promise<Uint8Array> {
  const bytes = await renderWorker<Uint8Array>(() => new Worker(new URL('./dialogue-worker.ts', import.meta.url).href),
    { ...input, assets: contentIndex() }, 6500, 'Cannot animate dialogue', signal).catch(() => null);
  return bytes && isCardGif(bytes) ? bytes : input.png;
}
