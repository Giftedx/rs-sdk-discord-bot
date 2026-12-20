// Canonical rev-289 world region, Wilderness, Entrana, and bank coordinate helpers.
import { worldKnowledge } from './world-knowledge';

export interface BankLocation {
  readonly name: string;
  readonly x: number;
  readonly z: number;
  readonly plane: number;
  readonly members?: boolean;
}

export interface NearestBankResult {
  name: string;
  x: number;
  z: number;
  plane: number;
  distance: number;
}

// The coordinate hints and sandboxed helpers use the same stand tiles.
const banks = worldKnowledge().banks();
export const BANKS: readonly BankLocation[] = banks.map(b => ({
  name: b.name.replace(/ bank$/i, ''),
  x: b.x, z: b.z, plane: b.p, ...(!b.f2p ? { members: true } : {}),
}));

/** Server wilderness_zones.dbrow and wilderness_levels.rs2 use inclusive rectangles. */
export function wildernessLevel(x: number, z: number, plane = 0): number {
  if (x < 2944 || x > 3391 || plane < 0 || plane > 3) return 0;
  if (z >= 3520 && z < 6400) return Math.floor((z - 3520) / 8) + 1;
  if (plane === 0 && z >= 9920 && z < 12800) return Math.floor((z - 9920) / 8) + 1;
  return 0;
}

/** True when coordinates lie on Entrana (weapons/armour restricted). */
export function onEntrana(x: number, z: number): boolean {
  return x >= 2800 && x <= 2875 && z >= 3328 && z <= 3395;
}

interface RegionBox {
  readonly name: string;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

const SURFACE_REGIONS: readonly RegionBox[] = [
  { name: 'Slayer Tower', minX: 3400, maxX: 3455, minZ: 3520, maxZ: 3580 },
  { name: "Fenkenstrain's Castle", minX: 3536, maxX: 3576, minZ: 3530, maxZ: 3575 },
  { name: 'Canifis', minX: 3470, maxX: 3535, minZ: 3460, maxZ: 3519 },
  { name: 'Morytania', minX: 3440, maxX: 3775, minZ: 3136, maxZ: 3583 },
  { name: 'Rellekka', minX: 2610, maxX: 2699, minZ: 3640, maxZ: 3711 },
  { name: 'Shilo Village', minX: 2820, maxX: 2890, minZ: 2930, maxZ: 3000 },
  { name: 'Tutorial Island', minX: 3056, maxX: 3167, minZ: 3056, maxZ: 3135 },
  { name: "Wizards' Tower", minX: 3095, maxX: 3125, minZ: 3145, maxZ: 3175 },
  { name: 'Lumbridge Swamp', minX: 3136, maxX: 3260, minZ: 3136, maxZ: 3199 },
  { name: 'Lumbridge', minX: 3168, maxX: 3266, minZ: 3200, maxZ: 3308 },
  { name: 'Al Kharid', minX: 3267, maxX: 3340, minZ: 3136, maxZ: 3328 },
  { name: 'Draynor Manor', minX: 3085, maxX: 3135, minZ: 3328, maxZ: 3388 },
  { name: 'Draynor Village', minX: 3064, maxX: 3135, minZ: 3216, maxZ: 3280 },
  { name: 'Port Sarim', minX: 3008, maxX: 3063, minZ: 3180, maxZ: 3265 },
  { name: 'Rimmington', minX: 2925, maxX: 3007, minZ: 3185, maxZ: 3260 },
  // Brimhaven town and the northern shore up to the Ardougne ferry.
  { name: 'Brimhaven', minX: 2755, maxX: 2802, minZ: 3150, maxZ: 3234 },
  { name: 'Karamja', minX: 2750, maxX: 2960, minZ: 2880, maxZ: 3199 },
  { name: 'Falador', minX: 2930, maxX: 3068, minZ: 3300, maxZ: 3405 },
  { name: 'Barbarian Village', minX: 3069, maxX: 3118, minZ: 3390, maxZ: 3460 },
  { name: 'Edgeville', minX: 3065, maxX: 3135, minZ: 3461, maxZ: 3519 },
  { name: 'Varrock West', minX: 3136, maxX: 3205, minZ: 3380, maxZ: 3470 },
  { name: 'Varrock East', minX: 3235, maxX: 3300, minZ: 3350, maxZ: 3470 },
  { name: 'Varrock', minX: 3136, maxX: 3310, minZ: 3330, maxZ: 3519 },
  { name: 'Taverley', minX: 2865, maxX: 2935, minZ: 3405, maxZ: 3500 },
  { name: 'Burthorpe', minX: 2865, maxX: 2935, minZ: 3501, maxZ: 3585 },
  { name: 'Catherby', minX: 2785, maxX: 2864, minZ: 3415, maxZ: 3475 },
  { name: 'Camelot', minX: 2735, maxX: 2784, minZ: 3460, maxZ: 3525 },
  { name: "Seers' Village", minX: 2685, maxX: 2734, minZ: 3440, maxZ: 3515 },
  { name: 'East Ardougne', minX: 2560, maxX: 2690, minZ: 3255, maxZ: 3360 },
  { name: 'West Ardougne', minX: 2495, maxX: 2559, minZ: 3260, maxZ: 3350 },
  { name: 'Yanille', minX: 2520, maxX: 2635, minZ: 3070, maxZ: 3130 },
  { name: 'Gnome Stronghold', minX: 2368, maxX: 2500, minZ: 3380, maxZ: 3520 },
];

/** Returns a human-readable rev-289 region name for `(x, z, plane)`. */
export function regionName(x: number, z: number, plane = 0): string {
  const wildy = wildernessLevel(x, z, plane);
  if (wildy > 0) return `Wilderness (lvl ${wildy})`;
  if (z >= 6400) return 'Underground/Dungeon';
  if (onEntrana(x, z)) return 'Entrana';
  for (const r of SURFACE_REGIONS) {
    if (x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ) return r.name;
  }
  return 'Unknown';
}

/** Formats coordinates with region name and optional non-zero floor, e.g. `Lumbridge (3222, 3218)`. */
export function formatPlace(x: number, z: number, plane = 0): string {
  const rx = Math.round(x);
  const rz = Math.round(z);
  const wildy = wildernessLevel(x, z, plane);
  const label = wildy > 0 ? `Wilderness lvl ${wildy}` : regionName(x, z, plane);
  const floor = plane > 0 ? `, floor ${plane}` : '';
  return `${label}${floor} (${rx}, ${rz})`;
}

const inGnomeStronghold = (x: number, z: number): boolean =>
  x >= 2368 && x <= 2500 && z >= 3380 && z <= 3520;

const inAlKharid = (x: number, z: number): boolean =>
  (x >= 3267 && x <= 3391 && z <= 3330) || (x >= 3150 && x <= 3391 && z < 3136);

const onKaramja = (x: number, z: number): boolean =>
  x >= 2750 && x <= 2960 && z >= 2880 && z <= 3199;

/**
 * Returns the closest surface-reachable bank.
 * Prefers ground-floor banks outside Gnome Stronghold,
 * and avoids toll-gated / island-locked banks (Al Kharid, Shilo Village) when outside their area.
 */
export function nearestBank(x: number, z: number, plane = 0): NearestBankResult {
  const allowGnomeStronghold = inGnomeStronghold(x, z);
  const insideAlKharid = inAlKharid(x, z);
  const insideKaramja = onKaramja(x, z);

  const candidates = BANKS.filter((b, i) => {
    if (b.name === 'Grand Tree' || b.name === 'Gnome Stronghold south') return allowGnomeStronghold && (plane === 0 || b.plane === plane);
    if (b.plane !== 0 || b.z >= 4000) return false;
    if (banks[i]!.req?.length) {
      // Coordinates alone cannot prove a quest or skill. Only suggest a gated bank
      // if the player already stands inside the corresponding restricted area.
      return (b.name === 'Shilo Village' && insideKaramja && regionName(x, z) === 'Shilo Village')
        || (b.name === 'Canifis' && ['Canifis', 'Morytania', 'Slayer Tower', "Fenkenstrain's Castle"].includes(regionName(x, z)));
    }
    if (['Al Kharid', 'Shantay Pass bank chest', 'Duel Arena'].includes(b.name) && !insideAlKharid) return false;
    return true;
  });

  const pool = candidates.length > 0 ? candidates : BANKS.filter(b => b.plane === 0);
  let best = pool[0]!;
  let bestDist = Math.hypot(best.x - x, best.z - z);
  for (let i = 1; i < pool.length; i++) {
    const b = pool[i]!;
    const dist = Math.hypot(b.x - x, b.z - z);
    if (dist < bestDist) {
      best = b;
      bestDist = dist;
    }
  }
  return {
    name: best.name,
    x: best.x,
    z: best.z,
    plane: best.plane,
    distance: bestDist,
  };
}
