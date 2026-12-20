export interface MapPoint {
  x: number;
  z: number;
  level: number;
  gap?: boolean;
}

// The client's minimap draws ground items first, then NPCs, then other players.
export const MAP_DOTS = { item: 0, npc: 1, player: 2 } as const;
export type NearbyMarker = { kind: keyof typeof MAP_DOTS; x: number; z: number };

// mapfunction.png cells in the order specified by the pinned .loc definitions.
// Cell 53 is blank. Keep the gap so the makeover mage remains at its game index.
export const MAP_FUNCTIONS = [
  'General store', 'Sword shop', 'Magic shop', 'Axe shop', 'Helmet shop', 'Bank', 'Quest start',
  'Amulet shop', 'Mining site', 'Furnace', 'Anvil', 'Combat training', 'Dungeon entrance',
  'Staff shop', 'Platebody shop', 'Platelegs shop', 'Scimitar shop', 'Archery shop', 'Shield shop',
  'Altar', 'Herbalist', 'Jewellery shop', 'Gem shop', 'Crafting shop', 'Candle shop', 'Fishing shop',
  'Fishing spot', 'Clothes shop', 'Potion shop', 'Silk stall', 'Kebab shop', 'Pub', 'Mace shop',
  'Tanner', 'Rare trees', 'Spinning wheel', 'Food shop', 'Cooking shop', 'Minigame', 'Water source',
  'Cooking range', 'Skirt shop', 'Pottery', 'Flour mill', 'Mining shop', 'Chainbody shop',
  'Silver stall', 'Fur stall', 'Spice stall', 'Agility course',
  'Vegetable stall', 'Slayer master', 'Hairdresser', '', 'Makeover mage',
] as const;
export const MAX_LANDMARKS = 6;
export const LANDMARK_RADIUS = 32;
export interface Landmark { icon: number; distance: number; bearing?: number }
export interface MapPicture { png: Uint8Array; landmarks: Landmark[]; area?: string }

// Share only the pinned location definitions across short-lived map workers.
// Each worker still reads its own region tiles and receives a fresh route.
export interface MapSymbols { scenes: Map<number, number>; icons: Map<number, number> }
let symbols: MapSymbols | undefined;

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

export async function renderRouteMap(points: MapPoint[], view: 'banner' | 'nearby' = 'banner', markers: NearbyMarker[] = []): Promise<Uint8Array> {
  return (await renderMapPicture(points, view, markers)).png;
}

export function renderMapPicture(points: MapPoint[], view: 'banner' | 'nearby', markers: NearbyMarker[] = []): Promise<MapPicture> {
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
    worker.onmessage = (e: MessageEvent<(MapPicture & { symbols?: MapSymbols }) | null>) => {
      if (!e.data?.png.length) return fail();
      stop();
      symbols ??= e.data.symbols;
      resolve({ png: e.data.png, landmarks: e.data.landmarks });
    };
    worker.postMessage({ points, view, markers, symbols });
  });
}
