export interface MapPoint {
  x: number;
  z: number;
  level: number;
  gap?: boolean;
}

export function renderRouteMap(points: MapPoint[]): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./route-map-worker.ts', import.meta.url).href);
    const timer = setTimeout(fail, 20_000);
    function stop() {
      clearTimeout(timer);
      worker.terminate();
    }
    function fail() {
      stop();
      reject(new Error('Cannot draw the route map'));
    }
    worker.onerror = fail;
    worker.onmessage = (e: MessageEvent<Uint8Array | null>) => {
      if (!e.data?.length) return fail();
      stop();
      resolve(e.data);
    };
    worker.postMessage(points);
  });
}
