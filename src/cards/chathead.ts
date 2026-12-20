import { readChathead, type Chathead } from '../shared/chathead';
import { contentIndex } from './model-scene';
import { renderWorker } from './render-worker';

export interface AvatarImages { gif: Uint8Array; png: Uint8Array }

export async function renderChathead(head: Chathead, signal?: AbortSignal): Promise<AvatarImages> {
  if (!readChathead(head)) throw new Error('Invalid appearance');
  const images = await renderWorker<AvatarImages>(() => new Worker(new URL('./chathead-worker.ts', import.meta.url).href),
    { head, assets: contentIndex() }, 30_000, 'Cannot render the chathead', signal);
  if (!images.gif?.length || !images.png?.length) throw new Error('Cannot render the chathead');
  return images;
}

export async function renderChatheadPng(head: Chathead, signal?: AbortSignal): Promise<Uint8Array> {
  if (!readChathead(head)) throw new Error('Invalid appearance');
  const images = await renderWorker<AvatarImages>(() => new Worker(new URL('./chathead-worker.ts', import.meta.url).href),
    { head, pngOnly: true, assets: contentIndex() }, 30_000, 'Cannot render the chathead', signal);
  if (!images.png?.length) throw new Error('Cannot render the chathead');
  return images.png;
}
