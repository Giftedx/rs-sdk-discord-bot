export interface MapPoint {
  x: number;
  z: number;
  level: number;
  gap?: boolean;
}

// The client's minimap draws ground items first, then NPCs, then other players.
export const MAP_DOTS = { item: 0, npc: 1, player: 2 } as const;
export type NearbyMarker = { kind: keyof typeof MAP_DOTS; x: number; z: number };

// Discord crops the top and bottom of the banner. Its avatar and menu cover opposite corners.
export function bannerView(points: MapPoint[]) {
  const end = points.at(-1)!;
  const xs = points.map(p => p.x);
  const zs = points.map(p => p.z);
  const west = Math.min(...xs), east = Math.max(...xs);
  const north = Math.max(...zs), south = Math.min(...zs);
  if (east === west && north === south) return { scale: 9, cx: 520, cy: 180 };

  // Leave 32 pixels above and below the markers. The pin rises 54 pixels above its tile.
  const mid = (west + east) / 2;
  const maxScale = Math.min(18, 848 / (east - west), 270 / (north - south), 229 / (end.z - south));
  // Reduce the zoom only if the trail cannot slide clear of both profile overlays.
  // At half scale even the widest trail fits between them (424 of 426 pixels).
  for (let percent = 100; percent >= 50; percent -= 2) {
    const scale = maxScale * percent / 100;
    const top = Math.min(-13, (north - end.z) * scale - 54);
    const bottom = (north - south) * scale + 13;
    const y = (360 - top - bottom) / 2;
    let left = 0, right = 960;
    for (const p of points) {
      const dx = (p.x - mid) * scale;
      const py = y + (north - p.z) * scale;
      left = Math.max(left, (py > 164 ? 360 : 56) - dx);
      const menuEdge = p === end && py < 206 ? 786 : py < 165 ? 802 : 904;
      right = Math.min(right, menuEdge - dx);
    }
    if (left <= right) {
      const x = Math.max(left, Math.min(right, 480));
      return { scale, cx: Math.round(x + (end.x - mid) * scale), cy: Math.round(y + (north - end.z) * scale) };
    }
  }
  throw new Error('Cannot frame the route');
}

export function renderRouteMap(points: MapPoint[], view: 'banner' | 'nearby' = 'banner', markers: NearbyMarker[] = []): Promise<Uint8Array> {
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
    worker.postMessage({ points, view, markers });
  });
}
