import { expect, test } from 'bun:test';
import { renderWorker } from './render-worker';

test('a closed tab cancels active work and never starts queued art', async () => {
  let starts = 0, stops = 0;
  const start = () => {
    starts++;
    return { terminate() { stops++; }, postMessage() {} } as unknown as Worker;
  };
  const tab = new AbortController();
  const job = renderWorker(start, {}, 500, 'stopped', tab.signal);
  tab.abort();
  await expect(job).rejects.toThrow('stopped');
  await expect(renderWorker(start, {}, 500, 'stopped', tab.signal)).rejects.toThrow('stopped');
  expect([starts, stops]).toEqual([1, 1]);
});

test('workers terminate once on failure, bad data, timeout and successful response', async () => {
  let stops = 0;
  for (const mode of ['error', 'clone', 'bad', 'timeout', 'ok']) {
    const start = () => {
      const worker = {
        terminate() { stops++; },
        postMessage() {
          if (mode === 'clone') throw new Error('clone');
          if (mode === 'error') worker.onerror?.(new Event('error') as ErrorEvent);
          if (mode === 'bad') worker.onmessageerror?.(new MessageEvent('messageerror'));
          if (mode === 'ok') worker.onmessage?.(new MessageEvent('message', { data: 42 }));
        },
      } as unknown as Worker;
      return worker;
    };
    const job = renderWorker(start, {}, 20, 'failed');
    if (mode === 'ok') expect(await job).toBe(42);
    else await expect(job).rejects.toThrow();
  }
  expect(stops).toBe(5);
});
