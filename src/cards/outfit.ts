import { readOutfit, type Outfit } from '../shared/outfit';
import { isCardFrame } from './schema';

export function isOutfitGif(bytes: Uint8Array) {
  return bytes.length > 12 && bytes.length <= 6_000_000 && bytes.at(-1) === 0x3b
    && Buffer.from(bytes.subarray(0, 6)).toString() === 'GIF89a';
}

export function renderOutfit(outfit: Outfit, background?: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const input = readOutfit(outfit);
    if (!input) return reject(new Error('Invalid outfit'));
    const worker = new Worker(new URL('./outfit-worker.ts', import.meta.url).href);
    const timer = setTimeout(() => finish(), background ? 6500 : 2500);
    function finish(png?: Uint8Array) {
      clearTimeout(timer);
      worker.terminate();
      if (png && (background ? isOutfitGif(png) : isCardFrame(png))) resolve(png);
      else reject(new Error('Cannot render the outfit'));
    }
    worker.onerror = () => finish();
    worker.onmessage = (event: MessageEvent<Uint8Array>) => finish(event.data);
    worker.postMessage({ outfit: input, background });
  });
}
