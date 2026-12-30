import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { bannerView, LANDMARK_RADIUS, MAP_DOTS, MAP_FUNCTIONS, MAX_LANDMARKS, type Landmark, type MapPoint, type MapSymbols, type NearbyMarker } from './route-map';

const content = join(import.meta.dir, '../../vendor/rs-sdk/server/content');
const width = 960,
  height = 360;

// JM2 floor numbers start at 1. Use a muted palette so the path stays visible.
function colour(id: number) {
  switch (id) {
    case 6:
    case 39:
    case 41:
      return 0x347b92;
    case 7:
    case 53:
    case 54:
      return 0x46665a;
    case 5:
    case 35:
    case 45:
      return 0xb78558;
    case 10:
    case 12:
    case 34:
    case 44:
      return 0xc7b28a;
    case 19:
      return 0xc75a2b;
    case 21:
    case 61:
    case 62:
    case 68:
      return 0xd8bb79;
    case 30:
    case 58:
    case 59:
    case 60:
      return 0xb1ccd2;
    case 29:
    case 48:
    case 49:
    case 50:
    case 51:
    case 52:
    case 93:
      return 0x77894b;
    case 99:
    case 100:
      return 0x47794c;
    case 37:
    case 72:
      return 0x262c31;
    default:
      return (id >= 63 && id <= 71) || (id >= 14 && id <= 17) ? 0x94754f : 0x827e72;
  }
}

function nearbyView(points: MapPoint[], markers: NearbyMarker[]) {
  const end = points.at(-1)!;
  const trail = points.map(p => Math.max(Math.abs(p.x - end.x) / 340, Math.abs(p.z - end.z) / 126));
  const dots = markers.map(p => Math.max(Math.abs(p.x - end.x) / 420, Math.abs(p.z - end.z) / 166));
  const scale = Math.max(3, Math.min(markers.length ? 20 : 9, Math.floor(1 / Math.max(...trail, ...dots))));
  return { scale, cx: 520, cy: 180 };
}

function readSymbols(): MapSymbols {
  const ids = new Map<string, number>();
  for (const row of readFileSync(join(content, 'pack/loc.pack'), 'utf8').split('\n')) {
    const [id, name] = row.trim().split('=');
    if (name) ids.set(name, Number(id));
  }
  const scenes = new Map<number, number>(),
    icons = new Map<number, number>();
  for (const path of new Bun.Glob('scripts/**/*.loc').scanSync({ cwd: content })) {
    let id: number | undefined;
    for (const line of readFileSync(join(content, path), 'utf8').split(/\r?\n/)) {
      if (line.startsWith('[')) id = ids.get(line.slice(1, -1));
      if (id === undefined) continue;
      if (line.startsWith('mapscene=')) scenes.set(id, Number(line.slice(9)));
      if (line.startsWith('mapfunction=')) icons.set(id, Number(line.slice(12)));
    }
  }
  return { scenes, icons };
}

function draw(points: MapPoint[], view: 'banner' | 'nearby', markers: NearbyMarker[], symbols?: MapSymbols) {
  const end = points.at(-1)!;
  const plane = end.level;
  const { scale, cx, cy } = view === 'nearby' ? nearbyView(points, markers) : bannerView(points);
  const px = (x: number) => Math.round(cx + (x - end.x) * scale);
  const py = (z: number) => Math.round(cy - (z - end.z) * scale);
  const png = new PNG({ width, height });
  const rect = (x: number, y: number, w: number, h: number, c: number) => {
    for (let j = Math.max(y, 0); j < Math.min(height, y + h); j++)
      for (let i = Math.max(x, 0); i < Math.min(width, x + w); i++)
        png.data.writeUInt32BE(c * 256 + 255, 4 * (j * width + i));
  };
  const disk = (x: number, y: number, r: number, c: number) => {
    for (let j = -r; j <= r; j++) {
      const d = Math.floor(Math.sqrt(r * r - j * j));
      rect(x - d, y + j, 2 * d + 1, 1, c);
    }
  };
  rect(0, 0, width, height, 0x273b40);
  const { scenes, icons } = symbols ?? readSymbols();
  const scene = PNG.sync.read(readFileSync(join(content, 'sprites/mapscene.png')));
  const icon = PNG.sync.read(readFileSync(join(content, 'sprites/mapfunction.png')));
  function sprite(sheet: PNG, index: number, size: number, zoom: number, x: number, y: number, h = size) {
    const cols = sheet.width / size;
    const left = x - Math.floor((size * zoom) / 2),
      top = y - Math.floor((h * zoom) / 2);
    for (let j = 0; j < h; j++)
      for (let i = 0; i < size; i++) {
        const pixel = sheet.data.readUInt32BE(
          4 * ((Math.floor(index / cols) * h + j) * sheet.width + (index % cols) * size + i),
        );
        if (pixel & 255 && pixel >>> 8 !== 0xff00ff) rect(left + i * zoom, top + j * zoom, zoom, zoom, pixel >>> 8);
      }
  }
  const half = Math.floor(scale / 2);
  const details: Array<() => void> = [];
  const landmarks: Array<() => void> = [];
  const places: Array<{ icon: number; x: number; y: number; dx: number; dz: number; distance: number }> = [];
  let mapped = false;
  for (
    let mx = Math.floor((end.x - cx / scale - 1) / 64);
    mx <= Math.floor((end.x + (width - cx) / scale + 1) / 64);
    mx++
  ) {
    const south = end.z - (height - cy) / scale;
    for (let mz = Math.floor((south - 1) / 64); mz <= Math.floor((end.z + cy / scale + 1) / 64); mz++) {
      const file = join(content, 'maps', 'm' + mx + '_' + mz + '.jm2');
      if (!existsSync(file)) continue;
      const [, floors, locs] = readFileSync(file, 'utf8').split(/==== \w+ ====/);
      if (!floors) continue;
      for (const line of floors.split('\n')) {
        const tile = /^(\d) (\d+) (\d+): (.+)/.exec(line);
        if (!tile || (+tile[1] !== plane && +tile[1] !== 0)) continue;
        const x = 64 * mx + Number(tile[2]),
          z = 64 * mz + Number(tile[3]);
        // Adjacent tiles share rounded edges even at fractional zoom.
        const i = px(x - 0.5), j = py(z + 0.5);
        const w = px(x + 0.5) - i, h = py(z - 0.5) - j;
        if (i >= width || j >= height || i + w <= 0 || j + h <= 0) continue;
        const top = Number(/o(\d+)/.exec(tile[4])?.[1]);
        const base = Number(/u(\d+)/.exec(tile[4])?.[1]);
        const id = top && top !== 42 && top !== 43 ? top : base;
        if (!id) continue;
        if (end.x === x && end.z === z) mapped = true;
        const shade = (Math.imul(x, 73856093) ^ Math.imul(z, 19349663)) >>> 0;
        const c = colour(id) + ((shade % 9) - 4) * 0x010101;
        rect(i, j, w, h, c);
        if (id === 6 && shade % 17 === 0 && h) rect(i, j + half, w, 1, 0x5499a7);
        if (+tile[1] !== plane) rect(i, j, w, h, Math.floor((c & 0xfefefe) / 2));
      }
      if (scale < 1.5) continue;
      for (const line of (locs ?? '').split('\n')) {
        const loc = /^(\d) (\d+) (\d+): (\d+) (\d+)(?: (\d))?/.exec(line);
        if (!loc || +loc[1] !== plane) continue;
        const tx = 64 * mx + Number(loc[2]), tz = 64 * mz + Number(loc[3]);
        const x = px(tx), y = py(tz);
        if (x < -16 || x > width + 16 || y < -16 || y > height + 16) continue;
        const shape = Number(loc[5]),
          rotation = Number(loc[6] ?? 0);
        if (shape === 0 || shape === 2) {
          const wall = (side: number) => {
            const w = Math.ceil(scale / 4);
            const left = px(tx - 0.5), right = px(tx + 0.5);
            const top = py(tz + 0.5), bottom = py(tz - 0.5);
            rect(
              side === 2 ? right - w : left,
              side === 3 ? bottom - w : top,
              side % 2 ? right - left : w,
              side % 2 ? w : bottom - top,
              0x362e28,
            );
          };
          wall(rotation);
          if (shape === 2) wall((rotation + 1) % 4);
        }
        const s = scenes.get(+loc[4]),
          m = icons.get(+loc[4]);
        if (s !== undefined) details.push(() => sprite(scene, s, 8, Math.round(scale / 3), x + half, y - half));
        if (m !== undefined && view === 'nearby') {
          const dx = tx - end.x, dz = tz - end.z;
          const distance = Math.max(Math.abs(dx), Math.abs(dz));
          if (MAP_FUNCTIONS[m] && distance <= LANDMARK_RADIUS && x >= 0 && y >= 0 && x < width && y < height) {
            places.push({ icon: m, x, y, dx, dz, distance });
          }
        } else if (m !== undefined && (Math.abs(x - cx) > 38 || y < cy - 70 || y > cy + 16)) {
          landmarks.push(() => sprite(icon, m, 15, 2, x, y));
        }
      }
    }
  }
  if (!mapped) return null;
  for (const paint of details) paint();
  for (const paint of landmarks) paint();

  const legend: Landmark[] = [];
  if (places.length) {
    // Leave the pin, actual tile dots and trail unobstructed. A short leader
    // links a displaced symbol to its tile. The arrow always uses the real tile.
    const blocked = markers.map(p => ({ x: px(p.x), y: py(p.z), radius: 10 }));
    blocked.push({ x: cx, y: cy - 30, radius: 26 }, { x: cx, y: cy - 4, radius: 8 });
    const trail: Array<(x: number, y: number) => boolean> = [];
    for (let k = 1; k < points.length; k++) {
      const a = points[k - 1], b = points[k];
      if (b.gap || a.level !== plane || b.level !== plane) continue;
      const x = px(a.x), y = py(a.z), dx = px(b.x) - x, dy = py(b.z) - y;
      const lengthSq = dx * dx + dy * dy;
      if (!lengthSq) continue;
      trail.push((i, j) => {
        const t = Math.max(0, Math.min(1, ((i - x) * dx + (j - y) * dy) / lengthSq));
        return Math.hypot(i - x - dx * t, j - y - dy * t) < 28;
      });
    }
    if (points.length > 1 && points[0].level === plane && !points[0].gap) {
      blocked.push({ x: px(points[0].x), y: py(points[0].z), radius: 14 });
    }
    const offsets = [[0,0], [0,-38], [38,0], [0,38], [-38,0], [30,-30], [30,30], [-30,30], [-30,-30]];
    const badges: Array<() => void> = [];
    for (const place of places.sort((a, b) => a.distance - b.distance || a.icon - b.icon)) {
      if (legend.length === MAX_LANDMARKS) break;
      if (legend.some(l => l.icon === place.icon)) continue;
      const { icon: index, x, y, dx, dz, distance } = place;
      for (const [mx, my] of offsets) {
        const i = x + mx, j = y + my;
        if (i < 21 || j < 21 || i >= width - 21 || j >= height - 21) continue;
        if (blocked.some(b => Math.hypot(i - b.x, j - b.y) < b.radius + 21)) continue;
        if (trail.some(overlaps => overlaps(i, j))) continue;
        blocked.push({ x: i, y: j, radius: 21 });
        if (mx || my) {
          for (const r of [3, 1]) {
            for (let n = 0; n <= 40; n++) disk(x + Math.round(mx * n / 40), y + Math.round(my * n / 40), r, r === 3 ? 0x251e17 : 0xffe4a5);
          }
          disk(x, y, 4, 0xffe4a5);
        }
        badges.push(() => {
          disk(i, j, 19, 0x211a12);
          disk(i, j, 17, 0xd6bc83);
          disk(i, j, 15, 0x534634);
          sprite(icon, index, 15, 2, i, j);
        });
        const bearing = (Math.round(Math.atan2(dx, dz) * 180 / Math.PI) + 360) % 360;
        legend.push({ icon: index, distance, ...(distance ? { bearing } : {}) });
        break;
      }
    }
    for (const paint of badges) paint();
  }
  // Outline the full trail first. The bright dashes then stay legible at intersections.
  for (const outline of [true, false]) {
    let length = 0;
    for (let k = 1; k < points.length; k++) {
      const a = points[k - 1],
        b = points[k];
      if (b.gap || a.level !== plane || b.level !== plane) continue;
      const dx = px(b.x) - px(a.x),
        dy = py(b.z) - py(a.z);
      const n = Math.ceil(Math.hypot(dx, dy));
      for (let i = 0; i < n; i++, length++) {
        if (!outline && length % 24 >= 15) continue;
        disk(
          px(a.x) + Math.round((dx * i) / n),
          py(a.z) + Math.round((dy * i) / n),
          outline ? 6 : 3,
          outline ? 0x362319 : 0xffdb51,
        );
      }
    }
  }
  const start = points[0];
  if (start.level === plane && !start.gap && Math.hypot(px(start.x) - cx, py(start.z) - cy) > 40) {
    disk(px(start.x), py(start.z), 13, 0x2a211d);
    disk(px(start.x), py(start.z), 9, 0xffdc64);
    disk(px(start.x), py(start.z), 5, 0x49341e);
  }
  // The tip of the pin marks the exact tile.
  for (const [inset, c] of [
    [0, 0x291915],
    [3, 0xffefae],
    [6, 0xc32f22],
  ]) {
    disk(cx, cy - 32, 22 - inset, c);
    for (let y = 0; y < 24; y++) {
      const w = Math.floor(y * 0.85) - inset;
      if (w >= 0) rect(cx - w, cy - y, 2 * w + 1, 1, c);
    }
  }
  disk(cx, cy - 32, 8, 0xffedbb);
  if (view === 'nearby' && markers.length) {
    const file = join(content, 'sprites/mapdots.png');
    if (existsSync(file)) {
      const dots = PNG.sync.read(readFileSync(file));
      if (dots.width % 4 === 0 && dots.width / 4 > Math.max(...Object.values(MAP_DOTS)) && dots.height === 5) {
        // Use the client draw order for overlapping tiles. Keep the player's own tile clear.
        for (const { kind, x, z } of markers.sort((a, b) => MAP_DOTS[a.kind] - MAP_DOTS[b.kind])) {
          if (x === end.x && z === end.z) continue;
          const i = px(x), j = py(z);
          if (i < 10 || i >= width - 10 || j < 10 || j >= height - 10) continue;
          disk(i, j, 9, 0x191610);
          sprite(dots, MAP_DOTS[kind], 4, 4, i, j, 5);
        }
      }
    }
  }
  // Rows of a tile repeat. The PNG Up filter keeps those runs cheap to encode
  // without testing all five filters on every row or changing any pixels.
  const bytes = PNG.sync.write(png, { filterType: 2, deflateStrategy: 0, deflateLevel: 6 });
  return { png: bytes, landmarks: legend, symbols: symbols ? undefined : { scenes, icons } };
}

self.onmessage = (e: MessageEvent<{ points: MapPoint[]; view: 'banner' | 'nearby'; markers: NearbyMarker[]; symbols?: MapSymbols }>) => {
  try {
    postMessage(draw(e.data.points, e.data.view, e.data.markers, e.data.symbols));
  } catch {
    postMessage(null);
  }
};
