import { createHash } from 'node:crypto';
import { type MapPoint, renderRouteMap } from '../cards/route-map';

const MAX_POINTS = 512;
const COOLDOWN = 6 * 60_000;
const FINISH_SPACING = 8_000;
const MAX_AGE = 10_000;

export interface Route {
  instruction: number | null;
  points: MapPoint[];
}

export interface BannerRecord {
  image: string;
  banner: string;
  at: number;
  previousAt?: number;
}

interface Options {
  read(): { state: unknown; at: number } | null;
  instruction(): number | null;
  stopped(): boolean;
  render?(points: MapPoint[]): Promise<Uint8Array>;
  upload(image: Uint8Array): Promise<string | null>;
  saved?: BannerRecord;
  route?: Route;
  save(record: BannerRecord): void;
  checkpoint(route: Route): void;
  observe?(route: Route): void;
  log(line: string): void;
  now?(): number;
}

function position(sample: ReturnType<Options['read']>, now: number): MapPoint | null {
  if (!sample || !(now - sample.at >= 0 && now - sample.at <= MAX_AGE)) return null;
  const p = (sample.state as { player?: { worldX: number; worldZ: number; level: number } } | null)?.player;
  if (!p) return null;
  const { worldX: x, worldZ: z, level } = p;
  if (![x, z, level].every(Number.isInteger) || x <= 0 || z <= 0 || x >= 16384 || z >= 16384 || level < 0 || level > 3)
    return null;
  return { x, z, level };
}

function distance(a: MapPoint, b: MapPoint) {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z));
}

// Keep both endpoints. Remove a straight section's middle tile first, then the smallest bend.
function trimTrail(points: MapPoint[]) {
  let remove = 1, best = Infinity;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    const dx = c.x - a.x, dz = c.z - a.z;
    const t = Math.max(0, Math.min(1, ((b.x - a.x) * dx + (b.z - a.z) * dz) / (dx * dx + dz * dz || 1)));
    const error = Math.hypot(b.x - a.x - t * dx, b.z - a.z - t * dz);
    if (error < best) {
      best = error;
      remove = i;
      if (!error) break;
    }
  }
  points.splice(remove, 1);
}

export function bannerSync(o: Options) {
  const clock = o.now ?? Date.now;
  let last = o.saved;
  let retryAt = 0;
  let busy = false,
    dirty = true,
    unsaved = false;
  let failures = 0,
    checkpointAt = 0,
    previousAt = 0,
    collectUntil = 0;
  let instruction = o.route?.instruction ?? null;
  let points = o.route?.points.slice(-MAX_POINTS) ?? [];

  return async function check() {
    const now = clock();
    if (o.stopped()) return;
    let stage = 'sample';
    try {
      const sample = o.read();
      const point = position(sample, now);
      if (!point || !sample) return;
      const request = o.instruction();
      const prev = points.at(-1);
      const changed = request !== instruction;
      const moved = !prev || prev.level !== point.level || distance(prev, point) > 0;
      const started = changed && request !== null;
      if (started) collectUntil = now + 15_000;
      // Preserve the last route while parked. Do not join separate requests or idle movement.
      if (!prev || started || (moved && request === null && !changed)) {
        points = [point];
        dirty = unsaved = true;
      } else if (moved) {
        const elapsed = sample.at - previousAt;
        // A player can run two tiles per game tick. Allow a tick of sampling jitter.
        const reach = Math.min(20, 2 * (1 + Math.ceil(elapsed / 600)));
        if (prev.level !== point.level || elapsed > MAX_AGE || distance(prev, point) > reach) {
          points = [point];
        } else {
          points.push(point);
          if (points.length > MAX_POINTS) trimTrail(points);
        }
        dirty = unsaved = true;
      }
      previousAt = sample.at;
      instruction = request;
      if (changed || moved || dirty) o.observe?.({ instruction, points });
      if (changed || (unsaved && now >= checkpointAt)) {
        o.checkpoint({ instruction, points });
        checkpointAt = now + 30_000;
        unsaved = false;
      }
      // Reserve a second upload for a completed trail. Never bypass a failed
      // upload's backoff, including when the instruction ends during a retry.
      const finished = request === null && points.length > 1;
      const next = !last ? 0 : finished
        ? Math.max(last.at + FINISH_SPACING, (last.previousAt ?? -Infinity) + COOLDOWN)
        : last.at + COOLDOWN;
      if (!dirty || busy || now < next || now < retryAt || (request !== null && now < collectUntil)) return;
      busy = true;
      dirty = false;
      try {
        stage = 'draw';
        const image = await (o.render ?? renderRouteMap)(points.slice());
        const fresh = position(o.read(), clock());
        if (
          o.stopped() ||
          !fresh ||
          o.instruction() !== request ||
          fresh.level !== point.level ||
          distance(point, fresh) > 4
        ) {
          dirty = true;
          return;
        }
        const digest = createHash('sha256').update(image).digest('hex');
        if (last?.image === digest) return;
        stage = 'upload';
        const banner = await o.upload(image);
        if (!banner || o.stopped()) throw new Error('No banner');
        last = { image: digest, banner, at: clock(), previousAt: last?.at };
        retryAt = 0;
        failures = 0;
        o.save(last);
        o.log('Discord saved the route banner');
      } finally {
        busy = false;
      }
    } catch (error) {
      dirty = true;
      const status = (error as { status?: number } | null)?.status;
      if (clock() >= retryAt) {
        retryAt = clock() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(failures++, 5));
        o.log(
          'Cannot ' +
            stage +
            ' the route banner' +
            (Number.isInteger(status) ? ' (HTTP ' + status + ')' : '') +
            '. The bot will retry.',
        );
      }
    }
  };
}
