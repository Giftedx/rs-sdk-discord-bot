import { isCardGif, type DialogueCard } from './schema';

export interface DialogueAnimation {
  png: Uint8Array;
  card: DialogueCard;
  portraits: ({ x: number; y: number; size: number } | null)[];
}

// The Chromium screenshot is also the fallback if the game files are missing,
// the client supplies an unknown sequence or the encoder exceeds its budget.
export async function animateDialogue(input: DialogueAnimation): Promise<Uint8Array> {
  const worker = new Worker(new URL('./dialogue-worker.ts', import.meta.url).href);
  try {
    return await new Promise<Uint8Array>((resolve) => {
      const timer = setTimeout(() => finish(), 6500);
      function finish(bytes?: Uint8Array) {
        clearTimeout(timer);
        resolve(bytes && isCardGif(bytes) ? bytes : input.png);
      }
      worker.onmessage = event => finish(event.data);
      worker.onerror = () => finish();
      worker.postMessage(input);
    });
  } finally {
    worker.terminate();
  }
}
