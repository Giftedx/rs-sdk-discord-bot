import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { PNG } from 'pngjs';
import { bannerView, renderMapPicture, renderRouteMap, type MapPoint } from '../cards/route-map';
import { bannerSync, type BannerRecord, type Route } from './banner';

function fixture() {
  const f = {
    now: 1_000_000,
    id: null as number | null,
    age: 0,
    online: true,
    stopped: false,
    player: { worldX: 2791, worldZ: 3182, level: 0 },
    views: [] as MapPoint[][],
    logs: [] as string[],
    saves: [] as BannerRecord[],
    route: undefined as Route | undefined,
    fail: false,
  };
  const opts = {
    now: () => f.now,
    stopped: () => f.stopped,
    instruction: () => f.id,
    read: () => (f.online ? { state: { player: f.player }, at: f.now - f.age } : null),
    render: async (points: MapPoint[]) => {
      f.views.push(points);
      return new TextEncoder().encode(JSON.stringify(points));
    },
    upload: async () => {
      if (f.fail) throw { status: 429, message: 'private' };
      return { banner: 'banner' };
    },
    save: (r: BannerRecord) => f.saves.push(r),
    checkpoint: (r: Route) => {
      f.route = structuredClone(r);
    },
    log: (s: string) => f.logs.push(s),
  };
  return { f, opts, tick: bannerSync(opts) };
}

function limits(left: number, seconds: number) {
  return new Headers({ 'X-RateLimit-Remaining': String(left), 'X-RateLimit-Reset-After': String(seconds) });
}

test('profile collects movement across requests and starts the next trail at the last published tile', async () => {
  const { f, opts } = fixture();
  const tick = bannerSync({ ...opts, upload: async () => ({ banner: 'ok', headers: limits(4, 5) }) });
  await tick();
  for (const id of [1, 2]) {
    f.id = id;
    await tick();
    for (let i = 0; i < 30; i++) {
      f.now += 1000;
      f.player.worldX++;
      await tick();
    }
    f.id = null;
    await tick();
    expect(f.route!.points).toHaveLength(31);
  }
  expect(f.saves).toHaveLength(1);
  const restart = bannerSync({ ...opts, saved: f.saves[0], route: f.route });
  f.now = f.saves[0].at + 599_999;
  await restart();
  expect(f.saves).toHaveLength(1);
  f.now++;
  await restart();
  expect(f.views[1]).toHaveLength(61);
  expect(f.route?.travel?.points).toEqual(f.views[1].slice(-1));
  f.now += 1000;
  f.player.worldX++;
  await restart();
  f.now += 600_000;
  await restart();
  expect(f.views[2].map(p => p.x)).toEqual([2851, 2852]);
  f.now += 600_000;
  await restart();
  expect(f.saves).toHaveLength(3);
});

test('an exhausted Discord window delays even a scheduled banner across restarts', async () => {
  const { f, opts } = fixture();
  const tick = bannerSync({ ...opts, upload: async () => ({ banner: 'ok', headers: limits(0, 720.5) }) });
  await tick();
  f.now += 1000;
  f.player.worldX++;
  f.id = 1;
  await tick();
  f.id = null;
  await tick();
  const restart = bannerSync({ ...opts, saved: f.saves[0], route: f.route });
  f.now = f.saves[0].at + 721_499;
  await restart();
  expect(f.saves).toHaveLength(1);
  f.now++;
  await restart();
  expect(f.saves).toHaveLength(2);
});

test('HTTP 400 and long rate delays keep unpublished steps through restart and log no private text', async () => {
  for (const status of [400, 429]) {
    const { f, opts } = fixture();
    const tick = bannerSync({ ...opts, upload: async () => {
      if (f.saves.length) throw { status, retryAfter: 125_000, code: 50035, message: 'private' };
      return { banner: 'ok', headers: limits(3, 5) };
    } });
    await tick();
    f.now += 1000;
    f.player.worldX++;
    await tick();
    f.now += 599_000;
    await tick();
    expect(f.logs.at(-1)).toBe('Cannot upload the route banner (HTTP ' + status + ') Discord 50035. The bot will retry.');
    const restart = bannerSync({ ...opts, route: f.route, saved: f.saves.at(-1) });
    await restart();
    f.now += 1000;
    f.player.worldX++;
    await restart();
    f.now += 123_999;
    await restart();
    expect(f.views).toHaveLength(2);
    f.now++;
    await restart();
    expect(f.views.at(-1)?.map(p => p.x)).toEqual([2791, 2792, 2793]);
  }
});

test('upgrade recognises a published legacy trail during cooldown and begins at its endpoint', async () => {
  const { f, opts, tick } = fixture();
  f.id = 1;
  await tick();
  f.player.worldX++;
  f.now += 1000;
  f.id = null;
  await tick();
  const route = { instruction: null, points: f.route!.points };
  const restart = bannerSync({ ...opts, route, saved: f.saves[0] });
  await restart();
  expect(f.saves).toHaveLength(1);
  expect(f.route!.travel?.points).toEqual(route.points.slice(-1));
  f.now += 1000;
  f.player.worldX++;
  await restart();
  f.now += 600_000;
  await restart();
  expect(f.views.at(-1)?.map(p => p.x)).toEqual([2792, 2793]);
});

test('movement during upload belongs to the following profile update', async () => {
  const { f, opts } = fixture();
  const tick = bannerSync({ ...opts, upload: async () => {
    if (!f.saves.length) {
      f.now += 1000;
      f.player.worldX++;
      await tick();
    }
    return { banner: 'ok' };
  } });
  await tick();
  f.now += 600_000;
  await tick();
  expect(f.views[1].map(p => p.x)).toEqual([2791, 2792]);
});

test('an instruction without movement preserves the finished route and its upload budget', async () => {
  const { f, opts } = fixture();
  const tick = bannerSync({ ...opts, upload: async () => ({ banner: 'ok', headers: limits(3, 5) }) });
  f.id = 1;
  await tick();
  f.now += 1000;
  f.player.worldX++;
  f.id = null;
  await tick();
  const trail = f.route!.points;
  expect(trail).toHaveLength(2);
  f.now += 640_000;
  f.id = 2;
  await tick();
  expect(f.route!.points).toHaveLength(1);
  f.now += 16_000;
  await tick();
  f.id = null;
  await tick();
  expect(f.route!.travel!.points).toEqual(trail.slice(-1));
  expect(f.saves).toHaveLength(1);
});

test('Nearby can read movement before the banner cooldown or next database checkpoint', async () => {
  const { f, opts } = fixture();
  const lengths: number[] = [];
  const tick = bannerSync({ ...opts, observe: r => lengths.push(r.points.length) });
  f.id = 15;
  await tick();
  f.now += 600;
  f.player.worldX++;
  await tick();
  expect(lengths).toEqual([1, 2]);
  expect(f.saves).toHaveLength(0);
  expect(f.route?.points).toHaveLength(1);
});

test('walks during cooldown, retains the finish, resets at the next instruction and skips duplicate uploads', async () => {
  const { f, tick, opts } = fixture();
  await tick();
  f.id = 10;
  await tick();
  for (let i = 0; i < 5; i++) {
    f.now += 1000;
    f.player.worldX++;
    await tick();
  }
  f.id = null;
  await tick();
  expect(f.route?.points.map((p) => p.x)).toEqual([2791, 2792, 2793, 2794, 2795, 2796]);
  expect(f.views.length).toBe(1);
  f.now += 600_000;
  await tick();
  expect(f.views[1]).toEqual(f.route!.points);
  const restart = bannerSync({ ...opts, route: f.route, saved: f.saves.at(-1) });
  f.now += 600_000;
  await restart();
  expect(f.saves).toHaveLength(2);
  f.id = 11;
  await restart();
  expect(f.route?.points).toHaveLength(1);
  f.now += 2000;
  f.player.worldZ++;
  await restart();
  f.now += 15_000;
  await restart();
  expect(f.views.at(-1)?.map((p) => p.z)).toEqual([3182, 3183]);
  expect(f.saves).toHaveLength(3);
});

test('finishing during a rate limit waits for the retry and sends the last tile', async () => {
  const { f, tick } = fixture();
  f.id = 5;
  await tick();
  f.now += 15000;
  f.fail = true;
  await tick();
  f.fail = false;
  f.now += 1000;
  f.player.worldZ++;
  f.id = null;
  await tick();
  expect(f.views).toHaveLength(1);
  f.now += 59000;
  await tick();
  expect(f.saves).toHaveLength(1);
  expect(f.views.at(-1)?.at(-1)?.z).toBe(f.player.worldZ);
});

test('no line across a jump, change of floor or missing state', async () => {
  for (const change of ['jump', 'floor', 'delay']) {
    const { f, tick } = fixture();
    f.id = 1;
    await tick();
    f.now += change === 'delay' ? 12_000 : 1000;
    f.player.worldX += change === 'jump' ? 14 : 2;
    if (change === 'floor') f.player.level++;
    await tick();
    f.id = null;
    await tick();
    expect(f.route?.points).toHaveLength(1);
    expect(f.views[0][0].x).toBe(f.player.worldX);
  }
});

test('ignores stale or invalid data and retries a failed upload with the latest position', async () => {
  const { f, tick } = fixture();
  f.age = 15_000;
  await tick();
  f.age = 0;
  f.player.level = 4;
  await tick();
  f.player.level = 0;
  f.online = false;
  await tick();
  expect(f.views).toHaveLength(0);
  f.online = true;
  f.fail = true;
  await tick();
  f.fail = false;
  f.player.worldX++;
  await tick();
  expect(f.saves).toHaveLength(0);
  expect(f.logs).toEqual(['Cannot upload the route banner (HTTP 429). The bot will retry.']);
  f.now += 60_000;
  await tick();
  expect(f.saves).toHaveLength(1);
  expect(f.views.at(-1)).toEqual([{ x: 2791, z: 3182, level: 0 }, { x: 2792, z: 3182, level: 0 }]);
});

test('drops a render from a different instruction, after logout or at shutdown', async () => {
  for (const action of ['request', 'logout', 'stop']) {
    const { f, opts } = fixture();
    const tick = bannerSync({
      ...opts,
      render: async (points) => {
        if (action === 'request') f.id = 3;
        if (action === 'logout') f.online = false;
        if (action === 'stop') f.stopped = true;
        return opts.render(points);
      },
    });
    await tick();
    expect(f.saves).toHaveLength(0);
  }
});

test('limits a long trail to 512 points and keeps the start, turn and finish', async () => {
  const { f, tick } = fixture();
  f.id = 5;
  for (let i = 0; i < 550; i++) {
    f.now += 600;
    if (i < 275) f.player.worldX++;
    else f.player.worldZ++;
    await tick();
  }
  f.id = null;
  await tick();
  expect(f.route?.points).toHaveLength(512);
  expect(f.route?.points[0]).toEqual({ x: 2792, z: 3182, level: 0 });
  expect(f.route?.points).toContainEqual({ x: 3066, z: 3182, level: 0 });
  expect(f.route?.points.at(-1)).toEqual({ x: 3066, z: 3457, level: 0 });
});

test('banner zooms out for a long detour even when the finish is near the start', () => {
  const start = { x: 2802, z: 3155, level: 0 };
  const end = { ...start, x: 2812 };
  const short = bannerView([start, end]);
  expect(short.scale).toBeGreaterThan(9);
  expect(short.cx - 5 * short.scale).toBe(480);
  const route = [start, { ...start, x: 2500, z: 3080 }, { ...start, x: 3200, z: 3350 }, end];
  const { scale, cx, cy } = bannerView(route);
  expect(scale).toBeLessThan(1);
  expect(scale).toBeGreaterThan(0.6);
  for (const p of route) {
    const x = cx + (p.x - end.x) * scale;
    const y = cy - (p.z - end.z) * scale;
    expect(x).toBeGreaterThanOrEqual(y > 164 ? 359 : 55);
    expect(x).toBeLessThanOrEqual(y < 165 ? 803 : 905);
    expect(y).toBeWithin(44, 316);
  }
});

test('a northeast finish leaves the entire pin clear of the Discord menu', () => {
  const points = [[2787, 3155], [2795, 3147], [2821, 3147], [2833, 3158], [2843, 3168]]
    .map(([x, z]) => ({ x, z, level: 0 }));
  const { cx, cy } = bannerView(points);
  // The desktop menu has a 51 px radius on the source image. The pin has a 22 px radius.
  expect(Math.hypot(cx - 870, cy - 32 - 89)).toBeGreaterThan(73);
});

test('banner centres the shop walk and keeps the northbound pin clear of the crop', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/maps/m43_49.jm2', import.meta.url))) return;
  const shop = { x: 2802, z: 3155, level: 0 };
  const road = { x: 2801, z: 3194, level: 0 };
  const cart = { x: 2779, z: 3211, level: 0 };
  const south = PNG.sync.read(Buffer.from(await renderRouteMap([cart, road, shop])));
  const north = PNG.sync.read(Buffer.from(await renderRouteMap([shop, road, cart])));
  const pixel = (img: PNG, x: number, y: number) => img.data.readUInt32BE(4 * (y * img.width + x)) >>> 8;
  expect(pixel(south, 424, 45)).toBe(0x49341e);
  expect(pixel(south, 535, 295)).toBe(0xc32f22);
  expect(pixel(north, 433, 32)).toBe(0x291915);
  expect(pixel(north, 527, 315)).toBe(0x49341e);
  expect(pixel(north, 480, 300)).not.toBe(0x273b40);
}, 30_000);

test('Nearby keeps the exact tile dot when a shop shares it and lists only local landmarks on this floor', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/maps/m43_49.jm2', import.meta.url))) return;
  const end = { x: 2797, z: 3155, level: 0 };
  const shop = { x: 2803, z: 3152 };
  const { png, landmarks } = await renderMapPicture([end], 'nearby', [{ ...shop, kind: 'npc' }]);
  expect(landmarks).toEqual([
    { icon: 31, distance: 3, bearing: 270 },
    { icon: 7, distance: 6, bearing: 117 },
    { icon: 40, distance: 17, bearing: 68 },
  ]);
  const map = PNG.sync.read(Buffer.from(png));
  expect(map.data.readUInt32BE(4 * (240 * map.width + 640)) >>> 8).toBe(0xeded00);
  expect((await renderMapPicture([{ ...end, level: 1 }], 'nearby')).landmarks).toEqual([]);
  expect((await renderMapPicture([end], 'banner')).landmarks).toEqual([]);
  const city = await renderMapPicture([{ x: 3253, z: 3420, level: 0 }], 'nearby');
  expect(city.landmarks[0]).toEqual({ icon: 5, distance: 1, bearing: 90 });
  expect(new Set(city.landmarks.map(l => l.icon)).size).toBe(6);
  expect(city.landmarks).toHaveLength(6);
}, 30_000);

test('map workers reuse only symbols across views and keep route PNGs compact', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/maps/m43_49.jm2', import.meta.url))) return;
  const route = [{ x: 2797, z: 3155, level: 0 }, { x: 2801, z: 3194, level: 0 }, { x: 2779, z: 3211, level: 0 }];
  const first = await renderMapPicture(route, 'banner');
  const nearby = await renderMapPicture([route[0]], 'nearby');
  expect(nearby.landmarks.length).toBeGreaterThan(0);
  expect(Object.keys(nearby).sort()).toEqual(['landmarks', 'png']);
  const second = await renderMapPicture(route, 'banner');
  expect(second.landmarks).toEqual([]);
  expect(Buffer.from(second.png).equals(Buffer.from(first.png))).toBe(true);
  // The original adaptive filter with run-length compression used 154,192 bytes here.
  expect(second.png.byteLength).toBeLessThan(120_000);
}, 30_000);

test('the Nearby map keeps the player centred and draws a north-up trail only on observed movement', async () => {
  if (!existsSync(new URL('../../vendor/rs-sdk/server/content/maps/m43_49.jm2', import.meta.url))) return;
  const end = { x: 2791, z: 3182, level: 0 };
  const read = async (points: MapPoint[]) => PNG.sync.read(Buffer.from(await renderRouteMap(points, 'nearby')));
  const idle = await read([end]);
  const path = await read([{ ...end, x: 2781, z: 3172 }, end]);
  const pixel = (img: PNG, x: number, y: number) => img.data.readUInt32BE(4 * (y * img.width + x)) >>> 8;
  expect([idle.width, idle.height]).toEqual([960, 360]);
  expect(pixel(idle, 520, 160)).toBe(0xc32f22);
  expect(pixel(path, 430, 270)).toBe(0x49341e);
  expect(pixel(path, 430, 90)).toBe(pixel(idle, 430, 90));
  expect(pixel(path, 450, 250)).toBe(0xffdb51);
  expect(pixel(idle, 450, 250)).not.toBe(0xffdb51);
  const dots = PNG.sync.read(Buffer.from(await renderRouteMap([end], 'nearby', [
    { kind: 'player', x: 2795, z: 3182 },
    { kind: 'npc', x: 2795, z: 3182 },
    { kind: 'npc', x: 2787, z: 3186 },
    { kind: 'item', x: 2791, z: 3178 },
    { kind: 'item', x: 2791, z: 3182 },
  ])));
  expect(pixel(dots, 600, 180)).toBe(0xececec); // White player above the NPC.
  expect(pixel(dots, 440, 100)).toBe(0xeded00);
  expect(pixel(dots, 520, 260)).toBe(0xf10000);
  expect(pixel(dots, 520, 180)).toBe(0x291915);
  await expect(renderRouteMap([{ ...end, x: 1, z: 1 }])).rejects.toThrow('Cannot draw');
}, 30_000);

test('stop during upload returns quietly without failure backoff or spurious error log, saving last if uploaded', async () => {
  const { f, opts } = fixture();
  const savedTick = bannerSync({
    ...opts,
    upload: async () => {
      f.stopped = true;
      return { banner: 'uploaded-before-stop' };
    },
  });
  await savedTick();
  expect(f.saves).toHaveLength(1);
  expect(f.saves[0]!.banner).toBe('uploaded-before-stop');
  expect(f.logs).toEqual([]);

  const f2 = fixture();
  const failedTick = bannerSync({
    ...f2.opts,
    upload: async () => {
      f2.f.stopped = true;
      throw { status: 500, message: 'boom' };
    },
  });
  await failedTick();
  expect(f2.f.saves).toHaveLength(0);
  expect(f2.f.logs).toEqual([]);
  expect(f2.f.route?.travel?.retryAt ?? 0).toBe(0);

  const f3 = fixture();
  const emptyTick = bannerSync({
    ...f3.opts,
    upload: async () => {
      f3.f.stopped = true;
      return { banner: null };
    },
  });
  await emptyTick();
  expect(f3.f.saves).toHaveLength(0);
  expect(f3.f.logs).toEqual([]);
});
