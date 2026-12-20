import { createHash } from 'node:crypto';
import { type MapPoint, renderRouteMap } from '../cards/route-map';

const MAX_POINTS = 512;
// The member PATCH budget does not describe how often Discord will accept a banner.
const BANNER_INTERVAL = 10 * 60_000;
const MAX_AGE = 10_000;

export interface Route {
  instruction: number | null;
  points: MapPoint[];
  travel?: { points: MapPoint[]; pending: boolean; retryAt: number };
}

export interface BannerRecord {
  image: string;
  banner: string;
  at: number;
  finishAt?: number;
}

function resetAfter(headers: Pick<Headers, 'get'>, now: number) {
  if (headers.get('x-ratelimit-remaining') !== '0') return;
  const seconds = Number(headers.get('x-ratelimit-reset-after'));
  if (Number.isFinite(seconds) && seconds > 0) return now + Math.ceil(seconds * 1000) + 1000;
}

interface Options {
  read(): { state: unknown; at: number } | null;
  instruction(): number | null;
  stopped(): boolean;
  render?(points: MapPoint[]): Promise<Uint8Array>;
  upload(image: Uint8Array): Promise<{ banner: string | null; headers?: Pick<Headers, 'get'> }>;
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
  let retryAt = o.route?.travel?.retryAt ?? 0;
  let busy = false, unsaved = false;
  let failures = 0, checkpointAt = 0, previousAt = 0, collectUntil = 0;
  let instruction = o.route?.instruction ?? null;
  let points = o.route?.points.slice(-MAX_POINTS) ?? [];
  // The channel follows one instruction. The profile follows travel across instructions.
  // On upgrade, compare the saved route with the last image before spending an upload.
  let trail = (o.route?.travel?.points ?? points).slice(-MAX_POINTS);
  let pending = !last || (o.route?.travel?.pending ?? true);
  let compareSaved = !!last && !o.route?.travel && trail.length > 0;

  function checkpoint() {
    o.checkpoint({ instruction, points, travel: { points: trail, pending, retryAt } });
    checkpointAt = clock() + 30_000;
    unsaved = false;
  }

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
      const elapsed = sample.at - previousAt;
      // A player can run two tiles per game tick. Allow a tick of sampling jitter.
      const reach = Math.min(20, 2 * (1 + Math.ceil(elapsed / 600)));
      const gap = !prev || prev.level !== point.level || elapsed > MAX_AGE || distance(prev, point) > reach;
      if (started && (!pending || !last)) collectUntil = now + 15_000;
      if (started || (moved && (gap || (request === null && !changed)))) points = [point];
      else if (moved) {
        points.push(point);
        if (points.length > MAX_POINTS) trimTrail(points);
      }
      if (moved) {
        if (gap) trail = [point];
        else {
          trail.push(point);
          if (trail.length > MAX_POINTS) trimTrail(trail);
        }
        pending = unsaved = true;
      }
      const first = !previousAt;
      previousAt = sample.at;
      instruction = request;
      if (changed || moved || request !== null || first) o.observe?.({ instruction, points });
      if (changed || (unsaved && now >= checkpointAt)) checkpoint();

      const next = last ? Math.max(last.at + BANNER_INTERVAL, last.finishAt ?? 0) : 0;
      if (!pending || busy || (!compareSaved && now < next) || now < retryAt ||
        (request !== null && now < collectUntil)) return;
      busy = true;
      try {
        stage = 'draw';
        const endpoint = trail.at(-1)!;
        const image = await (o.render ?? renderRouteMap)(trail.slice());
        compareSaved = false;
        const fresh = position(o.read(), clock());
        if (o.stopped() || !fresh || o.instruction() !== request || fresh.level !== point.level ||
          distance(point, fresh) > 4) return;
        const digest = createHash('sha256').update(image).digest('hex');
        if (last?.image !== digest) {
          if (now < next) return;
          stage = 'upload';
          const { banner, headers } = await o.upload(image);
          if (!banner) {
            if (o.stopped()) return;
            throw new Error('No banner');
          }
          const at = clock();
          last = { image: digest, banner, at, finishAt: headers && resetAfter(headers, at) };
          o.save(last);
          if (o.stopped()) return;
          o.log('Discord saved the route banner');
        }
        retryAt = failures = 0;
        // Samples can arrive while rendering or uploading. Retain every step after
        // the published endpoint, even if the player has since changed floors.
        const index = trail.indexOf(endpoint);
        if (index >= 0) trail = trail.slice(index);
        pending = index < 0 || trail.length > 1;
        checkpoint();
      } finally {
        busy = false;
      }
    } catch (error) {
      if (o.stopped()) return;
      const failure = error as { status?: number; retryAfter?: number; code?: number;
        rawError?: { errors?: { banner?: { _errors?: { code?: string }[] } } } } | null;
      const status = failure?.status;
      if (clock() >= retryAt) {
        const delay = failure?.retryAfter;
        retryAt = clock() + Math.max(delay && Number.isFinite(delay) ? delay : 0,
          Math.min(30 * 60_000, 60_000 * 2 ** Math.min(failures++, 5)));
        if (stage === 'upload') {
          // Leave a refused image pending even if the checkpoint store is unavailable.
          try { checkpoint(); } catch { unsaved = true; }
        }
        const field = failure?.rawError?.errors?.banner?._errors?.[0]?.code;
        o.log(
          'Cannot ' +
            stage +
            ' the route banner' +
            (Number.isInteger(status) ? ' (HTTP ' + status + ')' : '') +
            (Number.isInteger(failure?.code) ? ' Discord ' + failure?.code : '') +
            (field && /^[A-Z0-9_]{1,64}$/.test(field) ? ' ' + field : '') +
            '. The bot will retry.',
        );
      }
    }
  };
}
