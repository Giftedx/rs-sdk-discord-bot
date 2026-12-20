// Each card worker sends one result. Dispose it on success, deadline, cancellation or a failed send.
export async function renderWorker<T>(
  start: () => Worker,
  payload: unknown,
  budgetMs: number,
  error: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error(error);
  const worker = start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void = () => {};
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => reject(new Error(error));
      timer = setTimeout(cancel, budgetMs);
      signal?.addEventListener('abort', cancel, { once: true });
      worker.onerror = cancel;
      worker.onmessageerror = cancel;
      worker.onmessage = event => event.data == null ? cancel() : resolve(event.data);
      worker.postMessage(payload);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    worker.terminate();
  }
}
