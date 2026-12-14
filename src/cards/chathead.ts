import { readChathead, type Chathead } from '../shared/chathead';

export interface AvatarImages { gif: Uint8Array; png: Uint8Array }

export function renderChathead(head: Chathead): Promise<AvatarImages> {
  return new Promise((resolve, reject) => {
    if (!readChathead(head)) return reject(new Error('Invalid appearance'));
    const worker = new Worker(new URL('./chathead-worker.ts', import.meta.url).href);
    const timer = setTimeout(fail, 30_000);
    function stop() { clearTimeout(timer); worker.terminate(); }
    function fail() { stop(); reject(new Error('Cannot render the chathead')); }
    worker.onerror = fail;
    worker.onmessage = (e: MessageEvent<AvatarImages | null>) => {
      if (!e.data?.gif?.length || !e.data.png?.length) return fail();
      stop();
      resolve(e.data);
    };
    worker.postMessage(head);
  });
}
