// Read-only lazy rev-289 game-data lookup and script name verification derived from vendor/rs-sdk/server/content.
// Zero disk writes; falls back gracefully to empty indices when contentDir is missing.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Spells } from '../../vendor/rs-sdk/sdk/spells';
import { regionName } from '../shared/regions';
import { parseDbrowFile, parseIniBlocks, readCachedDbrows, readMergedObjFiles } from './content-parser';
import { createDropScriptReader, DEATH_DROP } from './drop-scripts';
import type { DropItem, DropTableKind, DropTableRef, ScriptDrops, SharedTableKind } from './drop-scripts';

export type LookupKind = 'all' | 'item' | 'npc' | 'loc' | 'shop' | 'spell';

export interface WorldTile {
  x: number;
  z: number;
  level: number;
}

export interface ShopSource {
  name: string; id: number; x: number; z: number; title: string;
  products: { name: string; id: number; stock: number; ceiling: number; stackable: boolean }[];
}

export interface WorldData {
  npcSpawns?(query: string, near?: { x: number; z: number }): string[];
  shopCatalog?(): readonly ShopSource[];
  searchScripts?(query: string): string;
  checkRev289Names(code: string): string[];
  lookupGameData(query: string, kind?: LookupKind): string;
  findItemSource(itemQuery: string, nearPos?: { x: number; z: number }): string;
  inspectNpc(npcQuery: string, playerCombatLevel?: number): string;
  describeGroundItems?(items: ReadonlyArray<{ id: number; name: string; count: number; distance: number; reachable?: boolean | null }>): string | null;
  npcLootSummary?(npcName: string, npcId?: number): string | null;
  /** The longest run of words in `text` that is a rev-289 item or NPC name, or null. */
  findNameIn?(kind: 'item' | 'npc', text: string): string | null;
}

interface ObjEntry {
  debug: string;
  id?: number;
  name: string;
  normName: string;
  cost: number;
  members: boolean;
  stackable: boolean;
  noted?: boolean;
  wearpos?: string;
  edible: boolean;
  heals?: number;
  bonuses: string[];
  iops: string[];
}

interface NpcEntry {
  debug: string;
  id?: number;
  name: string;
  normName: string;
  combatLevel?: number;
  hitpoints?: number;
  attack: number;
  strength: number;
  defence: number;
  magic: number;
  ranged: number;
  strengthBonus: number;
  rangeBonus?: number;
  attackBonus: number;
  attackRate: number;
  meleeMaxHit: number;
  rangedMaxHit: number;
  magicMaxHit: number;
  maxHit: number;
  huntMode?: string;
  huntRange: number;
  wanderRange: number;
  aggressive: boolean;
  tooStrong: boolean;
  category?: string;
  ops: string[];
  ownedShop?: string;
  shopTitle?: string;
  shopSell?: number;
  shopDelta?: number;
  deathDrop?: string;
}

interface LocEntry {
  debug: string;
  id?: number;
  name: string;
  normName: string;
  ops: string[];
}

interface ShopStock {
  itemDebug: string;
  count: number;
}

interface ShopEntry {
  inv: string;
  title?: string;
  allStock: boolean;
  stock: ShopStock[];
  owners: { npcDebug: string; npcName: string; npcId?: number }[];
}

interface SpellEntry {
  debug: string;
  constKey?: string;
  componentId?: number;
  name: string;
  normName: string;
  level: number;
  members: boolean;
  runes: string[];
  maxHit?: number;
  xp?: number;
  teleCoord?: WorldTile;
}

const SHARED_TABLE_LABELS: Record<DropTableKind, string> = {
  herb: 'Herb table (unidentified herbs)',
  jewel: 'Gem/Rare table',
  ultrarare: 'Rare drop table (dragon med, rune gear, dragonstone)',
  clue_easy: 'Easy clue scroll',
  clue_medium: 'Medium clue scroll',
  clue_hard: 'Hard clue scroll',
};

const SHARED_TABLE_SOURCE_LABELS: Record<SharedTableKind, string> = {
  herb: 'Herb table (~randomherb)',
  jewel: 'Gem/Rare table (~randomjewel)',
  ultrarare: 'Rare drop table (~ultrarare_getitem)',
};

/** Items with an "Eat" option that hurt the player. The box never eats them either (src/box/protections.ts). */
const HARMFUL_FOOD = new Set(['nightshade', 'rockcake', 'tbwt_poorly_cooked_karambwan']);
const CLUE_TABLES = ['clue_easy', 'clue_medium', 'clue_hard'] as const;
/** A fixed line of each item answer: without it "Shops: none" reads as if nobody can get the item. */
const NOT_LISTED = '- Gathering spots (rocks, trees, fishing, picking) are not listed here.';

const SHORT_TABLE_LABELS: Record<DropTableKind, string> = {
  herb: 'Herbs',
  jewel: 'Gems/Rare',
  ultrarare: 'RDT',
  clue_easy: 'Easy clue',
  clue_medium: 'Medium clue',
  clue_hard: 'Hard clue',
};

const HERBLORE_SECONDARY_DEBUGS = new Set([
  'limpwurt_root', 'snape_grass', 'white_berries', 'red_spiders_eggs',
  'unicorn_horn_dust', 'wine_of_zamorak', 'eye_of_newt',
]);

const isHerbDebug = (d: string) => d.startsWith('unidentified_');
const isRuneDebug = (d: string) => /^[a-z]+rune$/.test(d) && d !== 'blankrune';
const isEssenceDebug = (d: string) => d === 'blankrune' || d === 'cert_blankrune';
const isGemDebug = (d: string) => /^uncut_|^(?:dragonstone|diamond|ruby|emerald|sapphire)$/.test(d);
const isAmmoDebug = (d: string) => /(?:arrow|bolt|dart|javelin|knife)(?:_p)?$/.test(d);
const isBarOrOreDebug = (d: string) => /(?:_bar|_ore|^coal)$/.test(d);
const isValuableBoneDebug = (d: string) => d === 'big_bones' || d === 'dragon_bones' || d === 'babydragon_bones';
const isKeyOrTalismanDebug = (d: string) => /^keyhalf|talisman$/.test(d);
const isClueDebug = (d: string) => d.startsWith('trail_clue_');

function formatGp(gp: number): string {
  if (gp >= 1000) return `${(gp / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(gp);
}

function formatQtyRange(minQty: number, maxQty: number, fallbackQty: string): string {
  if (minQty > 0 && maxQty > 0) {
    if (minQty === maxQty) return minQty > 1 ? `x${minQty}` : '';
    return `x${minQty}-${maxQty}`;
  }
  return fallbackQty && fallbackQty !== '1' ? `x${fallbackQty}` : '';
}

function formatProb(weight: number | undefined, denom: number | undefined): string | null {
  if (!weight || !denom || weight <= 0 || denom <= 0) return null;
  if (weight === 1 || denom <= 1_024) return `${weight === 1 ? '' : '~'}${weight}/${denom}`;
  // Rolls inside rolls give large denominators, which are hard to compare.
  const of128 = weight * 128 / denom;
  return of128 >= 1 ? `~${Math.round(of128)}/128` : `~1/${Math.round(denom / weight)}`;
}

function displayObjName(o: ObjEntry | undefined, fallback: string): string {
  if (!o) return fallback;
  return o.noted ? `${o.name} (noted)` : o.name;
}

function scoreDropValue(itemDebug: string, o: ObjEntry | undefined, maxQty: number, weight?: number, denom?: number): number {
  const unitCost = o?.cost ?? 0;
  const estMaxGp = itemDebug === 'coins' ? maxQty : unitCost * Math.max(1, maxQty);
  let score = Math.min(estMaxGp, 200_000) / 10;
  if (denom && denom >= 256 && weight === 1 && unitCost >= 500) score += 1000;
  if (unitCost >= 10_000) score += 600;
  else if (unitCost >= 1_000) score += 250;
  if (o?.edible) score += 180 + (o.heals ?? 0) * 5;
  if (isClueDebug(itemDebug)) score += 500;
  if (isKeyOrTalismanDebug(itemDebug)) score += 200;
  if (isHerbDebug(itemDebug) || HERBLORE_SECONDARY_DEBUGS.has(itemDebug)) score += 190;
  if (isRuneDebug(itemDebug)) score += 170 + Math.min(maxQty * 4, 80);
  if (isEssenceDebug(itemDebug)) score += o?.noted ? 180 : 60;
  if (isGemDebug(itemDebug)) score += 175;
  if (o?.noted && maxQty > 1) score += 150;
  if (isValuableBoneDebug(itemDebug)) score += 140;
  if (itemDebug.startsWith('dragonhide')) score += 160;
  if (isBarOrOreDebug(itemDebug)) score += 120;
  if (itemDebug === 'coins') score += 90 + Math.min(maxQty / 5, 60);
  if (isAmmoDebug(itemDebug)) score += (o?.stackable ? 75 : 20) + Math.min(maxQty * 2, 40);
  if (o?.stackable && score < 50) score += 35;
  if (itemDebug === 'bones' || itemDebug === 'ashes') score = Math.min(score, 10);
  return score;
}

function formatDropTags(itemDebug: string, o: ObjEntry | undefined, weight?: number, denom?: number, includeCommonOdds = false): string[] {
  const tags: string[] = [];
  const prob = formatProb(weight, denom);
  if (prob && (includeCommonOdds || (denom !== undefined && weight !== undefined && weight / denom <= 0.1))) {
    tags.push(prob);
  }
  if (o && itemDebug !== 'coins') {
    if (o.cost >= 500) {
      tags.push(`${formatGp(o.cost)} gp / alch ${formatGp(Math.floor(o.cost * 0.6))}`);
    } else if (o.cost >= 100) {
      tags.push(`${o.cost} gp`);
    }
    if (o.edible) tags.push(o.heals !== undefined ? `food +${o.heals} HP` : 'food');
    if (o.stackable && !o.noted) tags.push('stack');
  } else if (itemDebug === 'coins') {
    tags.push('stack');
  }
  return tags;
}

function parseSharedTableItems(procs: Map<string, string>): Map<SharedTableKind, Set<string>> {
  const out = new Map<SharedTableKind, Set<string>>();
  const scanProc = (procName: string): Set<string> => {
    const items = new Set<string>();
    const body = procs.get(procName) ?? '';
    for (const m of body.matchAll(/return\s*\(\s*([a-z0-9_]+)/g)) {
      const id = m[1]!;
      if (id !== 'null' && id !== 'coins' && id !== 'true' && id !== 'false') items.add(id);
    }
    for (const m of body.matchAll(/\$drop\s*=\s*([a-z0-9_]+)/g)) {
      const id = m[1]!;
      if (id !== 'null' && id !== 'coins') items.add(id);
    }
    return items;
  };
  const mega = scanProc('megararetable');
  const herbs = scanProc('randomherb');
  const jewels = scanProc('randomjewel');
  for (const x of mega) jewels.add(x);
  const ultra = scanProc('ultrarare_getitem');
  for (const x of jewels) ultra.add(x);
  for (const x of mega) ultra.add(x);
  out.set('herb', herbs);
  out.set('jewel', jewels);
  out.set('ultrarare', ultra);
  return out;
}

interface NamePool {
  exact: Set<string>;
  display: Map<string, string>;
  list: string[];
}

const DEFAULT_CONTENT_DIR = resolve(import.meta.dir, '..', '..', 'vendor', 'rs-sdk', 'server', 'content');
const MAX_OUTPUT_CHARS = 3_500;
const LEVEL_STEP = 40;

const NAME_CALLEE_POOL: Record<string, 'items' | 'npcs' | 'locs'> = {
  findInventoryItem: 'items',
  findGroundItem: 'items',
  buyFromShop: 'items',
  sellToShop: 'items',
  withdrawItem: 'items',
  depositItem: 'items',
  equipItem: 'items',
  eatFood: 'items',
  findNearbyNpc: 'npcs',
  findNearbyLoc: 'locs',
};

const OSRS_WORD_ALIASES: Record<string, string> = {
  hatchet: 'axe',
  shrimp: 'shrimps',
  anchovy: 'anchovies',
  scim: 'scimitar',
  baxe: 'battleaxe',
  pick: 'pickaxe',
};

const BONUS_KEYS: readonly [string, string][] = [
  ['stabattack', 'stab'],
  ['slashattack', 'slash'],
  ['crushattack', 'crush'],
  ['magicattack', 'magic'],
  ['rangeattack', 'range'],
  ['strengthbonus', 'str'],
  ['rangebonus', 'rng str'],
  ['prayerbonus', 'prayer'],
  ['stabdefence', 'stab def'],
  ['slashdefence', 'slash def'],
  ['crushdefence', 'crush def'],
  ['magicdefence', 'magic def'],
  ['rangedefence', 'range def'],
];

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'await', 'yield', 'else', 'do', 'of', 'export', 'default',
]);

const norm = (s: string): string => s.trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
const num = (v: string | undefined, fallback: number): number => {
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

function clipLines(lines: string[], maxChars = MAX_OUTPUT_CHARS): string {
  const out: string[] = [];
  let len = 0;
  for (const line of lines) {
    const add = (out.length > 0 ? 1 : 0) + line.length;
    if (len + add > maxChars - 24) {
      if (out.length === 0) return `${line.slice(0, maxChars - 20).toWellFormed()}\n[... truncated ...]`;
      out.push('[... truncated ...]');
      break;
    }
    out.push(line);
    len += add;
  }
  return out.join('\n').toWellFormed();
}

function walkExts(dir: string, exts: readonly string[], skipDirs: ReadonlySet<string>): Record<string, string[]> {
  const byExt: Record<string, string[]> = {};
  for (const ext of exts) byExt[ext] = [];
  if (!existsSync(dir)) return byExt;
  const walk = (d: string): void => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(join(d, ent.name));
        continue;
      }
      if (!ent.isFile()) continue;
      for (const ext of exts) {
        if (ent.name.endsWith(ext)) {
          byExt[ext]!.push(join(d, ent.name));
          break;
        }
      }
    }
  };
  walk(dir);
  return byExt;
}

function readPack(file: string): { byId: Map<number, string>; byDebug: Map<string, number> } {
  const byId = new Map<number, string>();
  const byDebug = new Map<string, number>();
  if (!existsSync(file)) return { byId, byDebug };
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const id = Number(line.slice(0, eq));
    const dbg = line.slice(eq + 1).trim();
    if (!Number.isSafeInteger(id) || id < 0 || !dbg) continue;
    byId.set(id, dbg);
    byDebug.set(dbg, id);
  }
  return { byId, byDebug };
}

function parseJm2Section(text: string, sectionHeader: string, baseX: number, baseZ: number, withCount: boolean, out: Map<number, WorldTile[]>): void {
  const at = text.indexOf(sectionHeader);
  if (at < 0) return;
  const nl0 = text.indexOf('\n', at);
  if (nl0 < 0) return;
  let pos = nl0 + 1;
  const len = text.length;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = len;
    const lineEnd = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    if (text.startsWith('====', pos)) break;
    let p = pos;
    let lvl = 0;
    let lx = 0;
    let lz = 0;
    let id = 0;
    let c = 0;
    if (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) {
      lvl = c;
      p++;
      while (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) { lvl = lvl * 10 + c; p++; }
      if (p < lineEnd && text.charCodeAt(p) === 32) {
        p++;
        if (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) {
          lx = c;
          p++;
          while (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) { lx = lx * 10 + c; p++; }
          if (p < lineEnd && text.charCodeAt(p) === 32) {
            p++;
            if (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) {
              lz = c;
              p++;
              while (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) { lz = lz * 10 + c; p++; }
              if (p + 1 < lineEnd && text.charCodeAt(p) === 58 && text.charCodeAt(p + 1) === 32) {
                p += 2;
                if (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) {
                  id = c;
                  p++;
                  while (p < lineEnd && (c = text.charCodeAt(p) - 48) >= 0 && c <= 9) { id = id * 10 + c; p++; }
                  // OBJ lines include "<id> <count>", NPC lines end after "<id>".
                  const validTail = withCount ? p < lineEnd && text.charCodeAt(p) === 32 : p === lineEnd;
                  if (validTail) {
                    const tile: WorldTile = { x: baseX + lx, z: baseZ + lz, level: lvl };
                    let list = out.get(id);
                    if (!list) { list = []; out.set(id, list); }
                    list.push(tile);
                  }
                }
              }
            }
          }
        }
      }
    }
    pos = nl + 1;
  }
}

/** Dungeons lie 6400 tiles north of the surface square above them. */
const UNDERGROUND_Z = 6_400;
const UNDERGROUND_STEP = 60;
const isUnderground = (z: number) => z >= UNDERGROUND_Z;

/** A rank for "nearest first". Between a dungeon and the surface it compares the squares above. */
function tileDistance(t: WorldTile, near: { x: number; z: number }): number {
  const sameLayer = isUnderground(t.z) === isUnderground(near.z);
  const dz = Math.abs(sameLayer ? t.z - near.z : t.z % UNDERGROUND_Z - near.z % UNDERGROUND_Z);
  return Math.max(Math.abs(t.x - near.x), dz) + LEVEL_STEP * t.level + (sameLayer ? 0 : UNDERGROUND_STEP);
}

function nearestTile(tiles: readonly WorldTile[], near: { x: number; z: number }): number {
  let min = Infinity;
  for (const t of tiles) min = Math.min(min, tileDistance(t, near));
  return min;
}

function formatTilesSummary(tiles: readonly WorldTile[], nearPos?: { x: number; z: number }, maxShown = 4): string {
  if (tiles.length === 0) return 'none known';
  const sorted = nearPos
    ? [...tiles].sort((a, b) => tileDistance(a, nearPos) - tileDistance(b, nearPos))
    : tiles;
  const deduped: WorldTile[] = [];
  for (const t of sorted) {
    if (deduped.some(d => d.level === t.level && Math.abs(d.x - t.x) <= 2 && Math.abs(d.z - t.z) <= 2)) continue;
    deduped.push(t);
    if (deduped.length >= maxShown) break;
  }
  const shown = deduped.map(t => {
    // No straight line joins the surface and a dungeon, so a tile count between them would mislead.
    const dist = nearPos && isUnderground(t.z) === isUnderground(nearPos.z)
      ? ` ~${Math.round(Math.hypot(t.x - nearPos.x, t.z - nearPos.z))} tiles` : '';
    return `${regionName(t.x, t.z, t.level)} (${t.x},${t.z},${t.level})${dist}`;
  }).join('; ');
  return tiles.length > deduped.length ? `${shown} (+${tiles.length - deduped.length} more)` : shown;
}

/** The number of single-letter edits from `a` to `b`, or `cap + 1` when it is more than `cap`. */
export function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let min = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j]! < min) min = cur[j]!;
    }
    if (min > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

function decodeStringLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\(['"`\\])/g, '$1');
}

/** Extracts plain string-literal first arguments to rev-289 name-taking SDK/bot calls. */
function extractNameCalls(code: string): { callee: string; text: string }[] {
  const out: { callee: string; text: string }[] = [];
  let i = 0;
  let canStartRegex = true;
  let lastWord = '';

  const skipWs = (pos: number) => {
    while (pos < code.length && /\s/.test(code[pos]!)) pos++;
    return pos;
  };

  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];

    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < code.length) {
        const c = code[j]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\' && j + 1 < code.length) { j += 2; continue; }
        if (c === '[') { inClass = true; j++; continue; }
        if (c === ']' && inClass) { inClass = false; j++; continue; }
        if (c === '/' && !inClass) {
          j++;
          while (j < code.length && /[a-z]/i.test(code[j]!)) j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        i = j;
        canStartRegex = false;
        lastWord = '';
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < code.length) {
        const c = code[j]!;
        if (c === '\\' && j + 1 < code.length) { j += 2; continue; }
        j++;
        if (c === quote) break;
      }
      i = j;
      canStartRegex = false;
      lastWord = '';
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let depth = 0;
      while (j < code.length) {
        const c = code[j]!;
        if (c === '\\' && j + 1 < code.length) { j += 2; continue; }
        if (c === '$' && code[j + 1] === '{') { depth++; j += 2; continue; }
        if (depth > 0 && c === '}') { depth--; j++; continue; }
        if (depth === 0 && c === '`') { j++; break; }
        j++;
      }
      i = j;
      canStartRegex = false;
      lastWord = '';
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < code.length && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
      const word = code.slice(start, i);
      if (Object.hasOwn(NAME_CALLEE_POOL, word) && lastWord !== 'function') {
        let p = skipWs(i);
        if (code[p] === '?' && code[p + 1] === '.') p = skipWs(p + 2);
        if (code[p] === '(') {
          const argStart = skipWs(p + 1);
          const q = code[argStart];
          if (q === "'" || q === '"' || q === '`') {
            let k = argStart + 1;
            let hasInterp = false;
            let closed = false;
            while (k < code.length) {
              const c = code[k]!;
              if (c === '\\' && k + 1 < code.length) { k += 2; continue; }
              if (q === '`' && c === '$' && code[k + 1] === '{') { hasInterp = true; break; }
              if (c === q) { closed = true; break; }
              k++;
            }
            if (closed && !hasInterp) {
              const after = skipWs(k + 1);
              if (code[after] === ',' || code[after] === ')') {
                out.push({ callee: word, text: decodeStringLiteral(code.slice(argStart + 1, k)) });
              }
            }
          }
        }
      }
      lastWord = word;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < code.length && /[0-9a-zA-Z._]/.test(code[i]!)) i++;
      canStartRegex = false;
      lastWord = '';
      continue;
    }
    canStartRegex = ch !== '.' && ch !== ')' && ch !== ']';
    lastWord = ch;
    i++;
  }
  return out;
}

function scoreMatch(queryNorm: string, terms: readonly string[], nameNorm: string, debug: string): number {
  const dbgNorm = norm(debug);
  if (nameNorm === queryNorm || dbgNorm === queryNorm) return 100;
  if (nameNorm.startsWith(queryNorm) || dbgNorm.startsWith(queryNorm)) return 60;
  const words = new Set([...nameNorm.split(' '), ...dbgNorm.split(' ')]);
  let hits = 0;
  let exactWordHits = 0;
  for (const t of terms) {
    if (words.has(t)) {
      hits++;
      exactWordHits++;
    } else if (nameNorm.includes(t) || dbgNorm.includes(t)) {
      hits++;
    }
  }
  if (hits === 0) return 0;
  if (hits === terms.length) return 30 + exactWordHits * 5 - nameNorm.length * 0.05;
  return hits * 8 + exactWordHits * 2;
}

interface Rs2Block {
  relPath: string;
  lowerPath: string;
  isQuest: boolean;
  startLine: number;
  endLine: number;
  header: string;
  lowerHeader: string;
  text: string;
  lowerText: string;
}

const QUOTED_PHRASE_RE = /"([^"]{3,})"|'([^']{3,})'/g;
const RS2_HEADER_RE = /^\[[^\]]+\]/;
const SCRIPT_STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'is', 'it', 'he', 'she', 'be', 'by', 'as',
  'or', 'and', 'for', 'not', 'no', 'do', 'does', 'did', 'my', 'me', 'we', 'us', 'you', 'your',
  'with', 'from', 'that', 'this', 'have', 'has', 'had', 'are', 'was', 'were',
]);

function extractQuotedPhrases(query: string): string[] {
  const out: string[] = [];
  for (const m of query.matchAll(QUOTED_PHRASE_RE)) {
    const p = norm(m[1] ?? m[2] ?? '');
    if (p) out.push(p);
  }
  return [...new Set(out)];
}

function splitRs2Blocks(file: string, scriptsDir: string): Rs2Block[] {
  const relPath = relative(scriptsDir, file).replace(/\\/g, '/');
  const lowerPath = relPath.toLowerCase();
  const isQuest = lowerPath.startsWith('quests/');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const blocks: Rs2Block[] = [];
  let startLine = -1;
  let header = '';
  let buf: string[] = [];

  const flush = (endLine: number) => {
    if (startLine < 0 || !header) return;
    while (buf.length > 0 && buf[buf.length - 1]!.trim() === '') buf.pop();
    const actualEnd = startLine + Math.max(0, buf.length - 1);
    const text = buf.join('\n');
    blocks.push({
      relPath,
      lowerPath,
      isQuest,
      startLine,
      endLine: Math.max(startLine, Math.min(endLine, actualEnd)),
      header,
      lowerHeader: header.toLowerCase(),
      text,
      lowerText: text.toLowerCase(),
    });
    startLine = -1;
    header = '';
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (RS2_HEADER_RE.test(line)) {
      flush(i);
      startLine = i + 1;
      header = line.trim();
      buf = [line];
    } else if (startLine >= 0) {
      buf.push(line);
    }
  }
  flush(lines.length);
  return blocks;
}

function queryTerms(query: string): { qNorm: string; terms: string[] } {
  const qNorm = norm(query);
  const terms = [...new Set(qNorm.split(/[^a-z0-9]+/).filter(Boolean))];
  return { qNorm, terms };
}

function addPoolName(pool: NamePool, rawName: string, debug: string): void {
  const displayName = (rawName || debug.replace(/_/g, ' ')).trim();
  const n = norm(displayName);
  if (n) {
    pool.exact.add(n);
    if (!pool.display.has(n)) pool.display.set(n, displayName);
  }
}

function finalizePool(pool: NamePool): NamePool {
  pool.list = [...pool.exact].sort();
  return pool;
}

function suggestName(rawText: string, pool: NamePool): string | null {
  const t = norm(rawText);
  if (t.length < 3) return null;

  // 1. Common OSRS-vs-2004 word aliases (e.g. "Bronze hatchet" -> "Bronze axe").
  const words = t.split(' ');
  const aliased = words.map(w => OSRS_WORD_ALIASES[w] ?? w).join(' ');
  if (aliased !== t && pool.exact.has(aliased)) {
    return pool.display.get(aliased) ?? aliased;
  }

  // 2. Simple plural/singular variants (e.g. "Raw shrimp" -> "Raw shrimps").
  const variants = [
    `${t}s`,
    `${t}es`,
    t.replace(/y$/, 'ies'),
    t.replace(/s$/, ''),
  ];
  for (const v of variants) {
    if (pool.exact.has(v)) return pool.display.get(v) ?? v;
  }

  // 3. Sorted word equality or bounded edit distance.
  const sortedWords = [...words].sort().join(' ');
  const cap = Math.min(3, Math.max(2, Math.floor(t.length / 3)));
  let bestNorm: string | null = null;
  let bestDist = cap + 1;
  for (const candidate of pool.list) {
    if (candidate.split(' ').sort().join(' ') === sortedWords) {
      return pool.display.get(candidate) ?? candidate;
    }
    const d = editDistance(t, candidate, cap);
    if (d < bestDist) {
      bestDist = d;
      bestNorm = candidate;
    }
  }
  return bestNorm ? (pool.display.get(bestNorm) ?? bestNorm) : null;
}

// One WorldData per content directory for the whole process. It reads only the fixed game content and
// keeps no guild state, so guilds can share it. Each warm copy costs about 12 MB of heap and 0.6 s of CPU.
const sharedByContentDir = new Map<string, WorldData>();
export function sharedWorldData(contentDir = DEFAULT_CONTENT_DIR): WorldData {
  const key = resolve(contentDir);
  let wd = sharedByContentDir.get(key);
  if (!wd) sharedByContentDir.set(key, (wd = createWorldData(key)));
  return wd;
}

// Attacks that a server script rolls itself, so no NPC field or spell names the damage. By debug name, or by
// _category. Sources: dragon.rs2, metal_dragon.rs2, elvarg.rs2, king_black_dragon.rs2, kalphite_queen.rs2 and
// skill_slayer/scripts/npcs. A gaze takes a part of the Hitpoints level, so its maximum is that of level 99.
const FIRE = { max: 50, text: 'dragonfire 50, or 5 with a Dragonfire shield' };
const gaze = (max: number, percent: number, gear: string) => ({ max, text: `${percent}% of the Hitpoints level without ${gear}` });
const SCRIPTED_HITS: Record<string, { max: number; text: string }> = {
  green_dragon: FIRE, blue_dragon: FIRE, red_dragon: FIRE, black_dragon: FIRE, bronze_dragon: FIRE, iron_dragon: FIRE, steel_dragon: FIRE,
  elvarg: { max: 70, text: 'dragonfire 70, or 10 with a Dragonfire shield' },
  king_dragon: { max: 65, text: 'dragonfire 65, or 15 with a Dragonfire shield' },
  kalphite_queen: { max: 31, text: 'magic and ranged 31' }, kalphite_flyingqueen: { max: 31, text: 'magic and ranged 31' },
  _slayer_aberrant_specter: { max: 14, text: 'always 14 without a Nose peg, or up to 8 with it' },
  slayer_banshee_1: gaze(9, 10, 'Earmuffs'), _slayer_basilisk: gaze(12, 13, 'a Mirror shield'), slayer_cockatrice: gaze(11, 12, 'a Mirror shield'),
};

export function createWorldData(contentDir = DEFAULT_CONTENT_DIR): WorldData {
  const hasContent = !!contentDir && existsSync(join(contentDir, 'pack'));
  const scriptsDir = join(contentDir, 'scripts');
  const mapsDir = join(contentDir, 'maps');

  let configFilesCache: Record<string, string[]> | undefined;
  const getConfigFiles = () => {
    if (configFilesCache) return configFilesCache;
    if (!hasContent) return (configFilesCache = { '.obj': [], '.npc': [], '.loc': [], '.inv': [], '.hunt': [] });
    configFilesCache = walkExts(scriptsDir, ['.obj', '.npc', '.loc', '.inv', '.hunt'], new Set(['_test']));
    return configFilesCache;
  };

  let rs2CombatDropCache: {
    magicAttacks: Map<string, number>;
    byNpc: Map<string, ScriptDrops>;
    byItem: Map<string, { npc: NpcEntry; drop: DropItem }[]>;
    byTable: Map<DropTableKind, { npc: NpcEntry; ref: DropTableRef }[]>;
    sharedTableItems: Map<SharedTableKind, Set<string>>;
  } | undefined;
  const getRs2CombatAndDrops = () => {
    if (rs2CombatDropCache) return rs2CombatDropCache;
    const magicAttacks = new Map<string, number>();
    const byNpc = new Map<string, ScriptDrops>();
    const byItem = new Map<string, { npc: NpcEntry; drop: DropItem }[]>();
    const byTable = new Map<DropTableKind, { npc: NpcEntry; ref: DropTableRef }[]>();
    const sharedTableItems = new Map<SharedTableKind, Set<string>>();
    rs2CombatDropCache = { magicAttacks, byNpc, byItem, byTable, sharedTableItems };
    if (!hasContent) return rs2CombatDropCache;

    const spellMax = new Map<string, number>();
    for (const s of getSpells()) {
      if (s.maxHit !== undefined) spellMax.set(s.debug, s.maxHit);
    }
    const procs = new Map<string, string>();
    const labels = new Map<string, string>();
    const rawAttacks = new Map<string, string[]>();
    const dropTriggers = new Map<string, string>();

    const skipRs2Dirs = new Set([
      '_test', 'tutorial', 'holidayevents', 'music', 'floors', 'interfaces',
      'interface_bank', 'interface_boat', 'interface_chat', 'interface_controls',
      'interface_options', 'interface_reportabuse', 'interface_trade', 'interface_welcomescreen',
      'doors', 'ladders+stairs', 'levelup', 'login_logout', 'player', 'shop',
      'skill_agility', 'skill_cooking', 'skill_crafting', 'skill_firemaking', 'skill_fishing',
      'skill_fletching', 'skill_herblore', 'skill_mining', 'skill_prayer', 'skill_runecraft',
      'skill_smithing', 'skill_thieving', 'skill_woodcutting',
    ]);
    const rs2Files = walkExts(scriptsDir, ['.rs2'], skipRs2Dirs)['.rs2'] ?? [];
    for (const file of rs2Files) {
      const text = readFileSync(file, 'utf8');
      const hasCombat = text.includes('ai_opplayer2') || text.includes('ai_applayer2') || text.includes('npc_cast_spell');
      const hasDrop = text.includes('[ai_queue3,') || text.includes('npc_param(death_drop)') || text.includes('obj_add(') || text.includes('obj_addall(') || text.includes('[proc,randomherb]') || text.includes('[proc,randomjewel]') || text.includes('[proc,ultrarare_getitem]') || text.includes('[proc,megararetable]');
      if (!hasCombat && !hasDrop) continue;
      const parts = text.split(/^\[([a-z0-9_]+),([^\]]+)\]/m);
      for (let i = 1; i < parts.length; i += 3) {
        const trig = parts[i]!;
        const subj = parts[i + 1]!;
        const body = parts[i + 2]!;
        if (trig === 'proc') procs.set(subj, body);
        else if (trig === 'label') labels.set(subj, body);
        else if (trig === 'ai_opplayer2' || trig === 'ai_applayer2') {
          rawAttacks.set(subj, [...(rawAttacks.get(subj) ?? []), body]);
        } else if (trig === 'ai_queue3') {
          dropTriggers.set(subj, body);
        }
      }
    }

    for (const [k, v] of parseSharedTableItems(procs)) sharedTableItems.set(k, v);

    for (const [subject, bodies] of rawAttacks) {
      let max = 0;
      const scan = (b: string) => {
        for (const m of b.matchAll(/npc_cast_spell_with_forced_max_hit\(\^(\w+),\s*\d+,\s*(\d+)\)/g)) {
          max = Math.max(max, num(m[2], 0));
        }
        for (const m of b.matchAll(/npc_cast_spell\(\^(\w+)/g)) {
          max = Math.max(max, spellMax.get(m[1]!) ?? 0);
        }
      };
      for (const b of bodies) {
        scan(b);
        for (const m of b.matchAll(/(?:~|@|gosub\(|jump\()\.?([a-z0-9_]+)/g)) {
          const next = procs.get(m[1]!) ?? labels.get(m[1]!);
          if (next && !/^npc_(cast|spell)/.test(m[1]!)) scan(next);
        }
      }
      if (max > 0) magicAttacks.set(subject, max);
    }

    // The server runs one death trigger: that of the NPC, else that of its category, else the default
    // one, which gives the death drop alone (ScriptProvider.getByTrigger).
    const reader = createDropScriptReader({ procs, labels });
    const shared = new Map<string, ScriptDrops>();
    for (const npc of getNpcs().values()) {
      const subject = dropTriggers.has(npc.debug) ? npc.debug
        : npc.category && dropTriggers.has(`_${npc.category}`) ? `_${npc.category}`
          : npc.ops.includes('Attack') && dropTriggers.has('_') ? '_' : null;
      if (!subject) continue;
      const body = dropTriggers.get(subject)!;
      let found = shared.get(subject);
      if (!found) {
        found = reader.read(body, npc);
        if (!reader.dependsOnNpc(body)) shared.set(subject, found);
      }
      const items = found.items.flatMap(d => {
        if (d.itemDebug !== DEATH_DROP) return [d];
        const itemDebug = npc.deathDrop ?? 'bones';
        return itemDebug === 'null' ? [] : [{ ...d, itemDebug }];
      });
      if (items.length === 0 && found.tables.length === 0) continue;
      byNpc.set(npc.debug, { items, tables: found.tables });
      for (const drop of items) {
        const list = byItem.get(drop.itemDebug);
        if (list) list.push({ npc, drop });
        else byItem.set(drop.itemDebug, [{ npc, drop }]);
      }
      for (const ref of found.tables) {
        const list = byTable.get(ref.kind);
        if (list) list.push({ npc, ref });
        else byTable.set(ref.kind, [{ npc, ref }]);
      }
    }
    return rs2CombatDropCache;
  };

  let packsCache: {
    obj: ReturnType<typeof readPack>;
    npc: ReturnType<typeof readPack>;
    loc: ReturnType<typeof readPack>;
  } | undefined;
  const getPacks = () => {
    if (packsCache) return packsCache;
    if (!hasContent) {
      const empty = { byId: new Map<number, string>(), byDebug: new Map<string, number>() };
      return (packsCache = { obj: empty, npc: empty, loc: empty });
    }
    const packDir = join(contentDir, 'pack');
    packsCache = {
      obj: readPack(join(packDir, 'obj.pack')),
      npc: readPack(join(packDir, 'npc.pack')),
      loc: readPack(join(packDir, 'loc.pack')),
    };
    return packsCache;
  };

  let healMapCache: Map<string, number> | undefined;
  const getHealMap = (): Map<string, number> => {
    if (healMapCache) return healMapCache;
    healMapCache = new Map();
    if (!hasContent) return healMapCache;
    const consDir = join(scriptsDir, 'player', 'configs', 'consumption');
    if (!existsSync(consDir)) return healMapCache;
    for (const row of readCachedDbrows(consDir)) {
      const hpRow = row.data.get('stat_heal')?.find(h => h[0] === 'hitpoints');
      const hp = num(hpRow?.[1], 0);
      if (hp <= 0) continue;
      for (const c of row.data.get('consumable') ?? []) {
        if (c[0]) healMapCache.set(c[0], hp);
      }
    }
    return healMapCache;
  };

  let objCache: Map<string, ObjEntry> | undefined;
  const getObjs = (): Map<string, ObjEntry> => {
    if (objCache) return objCache;
    objCache = new Map();
    if (!hasContent) return objCache;
    const pack = getPacks().obj;
    const heals = getHealMap();
    const merged = readMergedObjFiles(
      getConfigFiles()['.obj'] ?? [],
      (debug, file) => /[\\/](macro events|_test)[\\/]/.test(file) && !pack.byDebug.has(debug),
    );
    for (const [debug, o] of merged) {
      const finalName = o.name || debug.replace(/_/g, ' ');
      const bonuses: string[] = [];
      for (const [key, label] of BONUS_KEYS) {
        const v = num(o.params[key], 0);
        if (v !== 0) bonuses.push(`${label} ${v > 0 ? `+${v}` : v}`);
      }
      if (o.params.attackrate) bonuses.push(`speed ${o.params.attackrate}`);
      const heal = heals.get(debug);
      const edible = !HARMFUL_FOOD.has(debug) && (o.iops.some(op => op.toLowerCase() === 'eat') || heal !== undefined);
      objCache.set(debug, {
        debug,
        id: pack.byDebug.get(debug),
        name: finalName,
        normName: norm(finalName),
        cost: o.cost ?? 0,
        members: o.members === 'yes',
        stackable: o.stackable === 'yes',
        wearpos: o.wearpos,
        edible,
        heals: heal,
        bonuses,
        iops: o.iops,
      });
    }
    for (const [id, debug] of pack.byId) {
      if (!objCache.has(debug)) {
        if (debug.startsWith('cert_')) {
          const base = objCache.get(debug.slice(5));
          if (base) {
            objCache.set(debug, {
              debug,
              id,
              name: base.name,
              normName: base.normName,
              cost: base.cost,
              members: base.members,
              stackable: true,
              noted: true,
              edible: false,
              bonuses: [],
              iops: [],
            });
            continue;
          }
        }
        const display = debug.replace(/_/g, ' ');
        objCache.set(debug, { debug, id, name: display, normName: norm(display), cost: 0, members: false, stackable: false, edible: false, bonuses: [], iops: [] });
      }
    }
    return objCache;
  };

  let objsByIdCache: Map<number, ObjEntry> | undefined;
  const getObjsById = (): Map<number, ObjEntry> => {
    if (objsByIdCache) return objsByIdCache;
    objsByIdCache = new Map();
    for (const o of getObjs().values()) {
      if (o.id !== undefined) objsByIdCache.set(o.id, o);
    }
    return objsByIdCache;
  };

  let objsByNormNameCache: Map<string, ObjEntry> | undefined;
  const getObjsByNormName = (): Map<string, ObjEntry> => {
    if (objsByNormNameCache) return objsByNormNameCache;
    objsByNormNameCache = new Map();
    for (const o of getObjs().values()) {
      const prev = objsByNormNameCache.get(o.normName);
      if (!prev || (prev.noted && !o.noted)) objsByNormNameCache.set(o.normName, o);
    }
    return objsByNormNameCache;
  };

  let spellsCache: SpellEntry[] | undefined;
  const getSpells = (): SpellEntry[] => {
    if (spellsCache) return spellsCache;
    spellsCache = [];
    if (!hasContent) return spellsCache;
    const bySym = new Map<string, SpellEntry>();
    const seenNormNames = new Set<string>();
    const constMap = new Map<string, { key: string; id: number }>();
    for (const [k, id] of Object.entries(Spells)) {
      constMap.set(k.toLowerCase(), { key: k, id });
    }
    const dbrows = [
      join(scriptsDir, 'skill_combat', 'configs', 'magic', 'magic_combat_spells.dbrow'),
      join(scriptsDir, 'skill_magic', 'configs', 'magic_spells.dbrow'),
    ];
    for (const f of dbrows) {
      if (!existsSync(f)) continue;
      for (const row of parseDbrowFile(f)) {
        if (row.table !== 'magic_spell_table') continue;
        const sym = (row.data.get('spell')?.[0]?.[0] ?? '').replace(/^\^/, '');
        const name = row.data.get('name')?.[0]?.[0] ?? '';
        const level = num(row.data.get('levelrequired')?.[0]?.[0], 1);
        const memRaw = row.data.get('members')?.[0]?.[0];
        const members = memRaw === 'true' || memRaw === 'yes';
        const maxHitRaw = row.data.get('maxhit')?.[0]?.[0];
        const maxHit = maxHitRaw !== undefined ? num(maxHitRaw, 0) : undefined;
        const xpRaw = row.data.get('experience')?.[0]?.[0];
        const xp = xpRaw !== undefined ? num(xpRaw, 0) / 10 : undefined;
        let teleCoord: WorldTile | undefined;
        const teleRaw = row.data.get('tele_coord')?.[0]?.[0];
        if (teleRaw) {
          const m = /^(\d+)_(\d+)_(\d+)_(\d+)_(\d+)$/.exec(teleRaw);
          if (m) teleCoord = { level: Number(m[1]), x: Number(m[2]) * 64 + Number(m[4]), z: Number(m[3]) * 64 + Number(m[5]) };
        }
        const runes: string[] = [];
        for (const parts of row.data.get('runesrequired') ?? []) {
          for (let i = 0; i + 1 < parts.length; i += 2) {
            const r = parts[i]!;
            const c = parts[i + 1]!;
            if (r && r !== 'null' && c && c !== 'null') runes.push(`${c}x ${r.replace(/rune$/, ' rune').replace(/_/g, ' ')}`);
          }
        }
        const debug = sym || row.debug;
        const constInfo = constMap.get(debug) ?? constMap.get(`teleport_${debug}`) ?? constMap.get(debug.replace(/^teleport_(.+)$/, '$1_teleport'));
        const finalName = name || debug.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        const normName = norm(finalName);
        seenNormNames.add(normName);
        bySym.set(debug, {
          debug,
          constKey: constInfo?.key,
          componentId: constInfo?.id,
          name: finalName,
          normName,
          level,
          members,
          runes,
          maxHit,
          xp,
          teleCoord,
        });
      }
    }
    const magicIf = join(scriptsDir, 'skill_magic', 'interfaces', 'magic.if');
    if (existsSync(magicIf)) {
      for (const m of readFileSync(magicIf, 'utf8').matchAll(/^text=Level\s+(\d+)\s*:\s*(.+)$/gm)) {
        const level = Number(m[1]);
        const name = m[2]!.trim();
        const n = norm(name);
        if (!seenNormNames.has(n)) {
          seenNormNames.add(n);
          const key = n.replace(/\s+/g, '_');
          const constInfo = constMap.get(key);
          bySym.set(key, {
            debug: key,
            constKey: constInfo?.key,
            componentId: constInfo?.id,
            name,
            normName: n,
            level,
            members: false,
            runes: [],
          });
        }
      }
    }
    spellsCache = [...bySym.values()].sort((a, b) => a.level - b.level || a.name.localeCompare(b.name));
    return spellsCache;
  };

  let huntCache: Map<string, boolean> | undefined;
  const getHunts = (): Map<string, boolean> => {
    if (huntCache) return huntCache;
    huntCache = new Map();
    if (!hasContent) return huntCache;
    for (const file of getConfigFiles()['.hunt'] ?? []) {
      parseIniBlocks(file, (debug, lines) => {
        let isPlayer = false;
        let attacks = false;
        let tooStrong = false;
        for (const l of lines) {
          if (l === 'type=player') isPlayer = true;
          else if (l === 'find_newmode=opplayer2' || l === 'find_newmode=applayer2') attacks = true;
          else if (l === 'check_nottoostrong=outside_wilderness') tooStrong = true;
        }
        if (isPlayer && attacks) huntCache!.set(debug, tooStrong);
      });
    }
    return huntCache;
  };

  let npcCache: Map<string, NpcEntry> | undefined;
  const getNpcs = (): Map<string, NpcEntry> => {
    if (npcCache) return npcCache;
    npcCache = new Map();
    if (!hasContent) return npcCache;
    const pack = getPacks().npc;
    const hunts = getHunts();

    for (const file of getConfigFiles()['.npc'] ?? []) {
      const ignored = /[\\/](macro events|_test)[\\/]/.test(file);
      parseIniBlocks(file, (debug, lines) => {
        if (ignored && !pack.byDebug.has(debug)) return;
        const prev = npcCache!.get(debug);
        const params: Record<string, string> = {};
        let name = prev?.name ?? '';
        let combatLevel = prev?.combatLevel;
        let hitpoints = prev?.hitpoints;
        let attack = prev?.attack ?? 1;
        let strength = prev?.strength ?? 1;
        let defence = prev?.defence ?? 1;
        let magic = prev?.magic ?? 1;
        let ranged = prev?.ranged ?? 1;
        let huntMode = prev?.huntMode;
        let huntRange = prev?.huntRange ?? 0;
        let wanderRange = prev?.wanderRange ?? 5;
        let category = prev?.category;
        const ops = prev ? [...prev.ops] : [];

        for (const l of lines) {
          if (l.startsWith('name=')) name = l.slice(5).trim();
          else if (l.startsWith('vislevel=')) {
            const v = l.slice(9).trim();
            if (/^\d+$/.test(v)) combatLevel = Number(v);
          } else if (l.startsWith('hitpoints=')) hitpoints = num(l.slice(10).trim(), 1);
          else if (l.startsWith('attack=')) attack = num(l.slice(7).trim(), 1);
          else if (l.startsWith('strength=')) strength = num(l.slice(9).trim(), 1);
          else if (l.startsWith('defence=')) defence = num(l.slice(8).trim(), 1);
          else if (l.startsWith('magic=')) magic = num(l.slice(6).trim(), 1);
          else if (l.startsWith('ranged=')) ranged = num(l.slice(7).trim(), 1);
          else if (l.startsWith('huntmode=')) huntMode = l.slice(9).trim();
          else if (l.startsWith('huntrange=')) huntRange = num(l.slice(10).trim(), 0);
          else if (l.startsWith('wanderrange=')) wanderRange = num(l.slice(12).trim(), 5);
          else if (l.startsWith('category=')) category = l.slice(9).trim();
          else if (/^op[1-5]=/.test(l)) {
            const op = l.slice(4).trim();
            if (op && !ops.includes(op)) ops.push(op);
          } else if (l.startsWith('param=')) {
            const rest = l.slice(6);
            const comma = rest.indexOf(',');
            if (comma > 0) params[rest.slice(0, comma)] = rest.slice(comma + 1).trim();
          }
        }
        const strengthBonus = params.strengthbonus !== undefined ? num(params.strengthbonus, 0) : (prev?.strengthBonus ?? 0);
        const rangeBonus = params.rangebonus !== undefined ? num(params.rangebonus, 0) : prev?.rangeBonus;
        const attackBonus = params.attackbonus !== undefined ? num(params.attackbonus, 0) : (prev?.attackBonus ?? 0);
        const attackRate = params.attackrate !== undefined ? num(params.attackrate, 4) : (prev?.attackRate ?? 4);
        const ownedShop = params.owned_shop ?? prev?.ownedShop;
        const shopTitle = params.shop_title ?? prev?.shopTitle;
        const deathDrop = params.death_drop ?? prev?.deathDrop;

        const isCombat = ops.some(o => o.toLowerCase() === 'attack') || combatLevel !== undefined || hitpoints !== undefined;
        const meleeMaxHit = isCombat ? Math.floor(((strength + 9) * (strengthBonus + 64) + 320) / 640) : 0;
        const rangedMaxHit = isCombat && (rangeBonus !== undefined || ranged > 1)
          ? Math.floor(((ranged + 9) * ((rangeBonus ?? 0) + 64) + 320) / 640)
          : 0;
        const magicMaxHit = 0;
        const maxHit = Math.max(meleeMaxHit, rangedMaxHit);
        const tooStrongVal = huntMode !== undefined ? hunts.get(huntMode) : undefined;
        const aggressive = (tooStrongVal !== undefined && huntRange > 0) || /^aggressive/.test(huntMode ?? '');
        const finalName = name || debug.replace(/_/g, ' ');
        npcCache!.set(debug, {
          debug,
          id: pack.byDebug.get(debug),
          name: finalName,
          normName: norm(finalName),
          combatLevel,
          hitpoints,
          attack,
          strength,
          defence,
          magic,
          ranged,
          strengthBonus,
          rangeBonus,
          attackBonus,
          attackRate,
          meleeMaxHit,
          rangedMaxHit,
          magicMaxHit,
          maxHit,
          huntMode,
          huntRange,
          wanderRange,
          aggressive,
          tooStrong: tooStrongVal ?? false,
          category,
          ops,
          ownedShop,
          shopTitle,
          shopSell: params.shop_sell_multiplier === undefined ? prev?.shopSell : Number(params.shop_sell_multiplier),
          shopDelta: params.shop_delta === undefined ? prev?.shopDelta : Number(params.shop_delta),
          deathDrop,
        });
      });
    }
    return npcCache;
  };

  let locCache: Map<string, LocEntry> | undefined;
  const getLocs = (): Map<string, LocEntry> => {
    if (locCache) return locCache;
    locCache = new Map();
    if (!hasContent) return locCache;
    const pack = getPacks().loc;
    for (const file of getConfigFiles()['.loc'] ?? []) {
      const ignored = /[\\/](macro events|_test)[\\/]/.test(file);
      parseIniBlocks(file, (debug, lines) => {
        if (ignored && !pack.byDebug.has(debug)) return;
        const prev = locCache!.get(debug);
        let name = prev?.name ?? '';
        const ops = prev ? [...prev.ops] : [];
        for (const l of lines) {
          if (l.startsWith('name=')) name = l.slice(5).trim();
          else if (/^op[1-5]=/.test(l)) {
            const op = l.slice(4).trim();
            if (op && !ops.includes(op)) ops.push(op);
          }
        }
        const finalName = name || debug.replace(/_/g, ' ');
        locCache!.set(debug, { debug, id: pack.byDebug.get(debug), name: finalName, normName: norm(finalName), ops });
      });
    }
    return locCache;
  };

  let shopCache: Map<string, ShopEntry> | undefined;
  const getShops = (): Map<string, ShopEntry> => {
    if (shopCache) return shopCache;
    shopCache = new Map();
    if (!hasContent) return shopCache;
    const npcs = getNpcs();
    const ownersByShop = new Map<string, { npcDebug: string; npcName: string; npcId?: number; title?: string }[]>();
    for (const npc of npcs.values()) {
      if (!npc.ownedShop) continue;
      const list = ownersByShop.get(npc.ownedShop) ?? [];
      list.push({ npcDebug: npc.debug, npcName: npc.name, npcId: npc.id, title: npc.shopTitle });
      ownersByShop.set(npc.ownedShop, list);
    }
    for (const file of getConfigFiles()['.inv'] ?? []) {
      parseIniBlocks(file, (debug, lines) => {
        // inv.pack also indexes private inventories such as skill guide displays.
        const isShop = lines.includes('scope=shared') || ownersByShop.has(debug);
        let allStock = false;
        const stock: ShopStock[] = [];
        for (const l of lines) {
          if (l === 'allstock=yes') allStock = true;
          const m = /^stock\d+=([a-z0-9_]+),\s*(\d+)/.exec(l);
          if (m) {
            stock.push({ itemDebug: m[1]!, count: Number(m[2]) });
          }
        }
        if (!isShop || stock.length === 0) return;
        const owners = ownersByShop.get(debug) ?? [];
        const title = owners.find(o => o.title)?.title;
        shopCache!.set(debug, {
          inv: debug,
          title,
          allStock,
          stock,
          owners: owners.map(({ npcDebug, npcName, npcId }) => ({ npcDebug, npcName, npcId })),
        });
      });
    }
    return shopCache;
  };

  let rs2BlocksCache: Rs2Block[] | undefined;
  const getRs2Blocks = (): Rs2Block[] => {
    if (rs2BlocksCache) return rs2BlocksCache;
    rs2BlocksCache = [];
    if (!hasContent) return rs2BlocksCache;
    const files = walkExts(scriptsDir, ['.rs2'], new Set())['.rs2'] ?? [];
    for (const file of files) {
      try {
        rs2BlocksCache.push(...splitRs2Blocks(file, scriptsDir));
      } catch { /* skip unreadable file */ }
    }
    return rs2BlocksCache;
  };

  let spawnsCache: { obj: Map<number, WorldTile[]>; npc: Map<number, WorldTile[]> } | undefined;
  const getSpawns = () => {
    if (spawnsCache) return spawnsCache;
    const obj = new Map<number, WorldTile[]>();
    const npc = new Map<number, WorldTile[]>();
    spawnsCache = { obj, npc };
    if (!hasContent || !existsSync(mapsDir)) return spawnsCache;
    const files = readdirSync(mapsDir).filter(f => f.endsWith('.jm2')).sort();
    for (const f of files) {
      const sq = /^m(\d+)_(\d+)\.jm2$/.exec(f);
      if (!sq) continue;
      const baseX = Number(sq[1]) * 64;
      const baseZ = Number(sq[2]) * 64;
      const text = readFileSync(join(mapsDir, f), 'utf8');
      parseJm2Section(text, '==== NPC', baseX, baseZ, false, npc);
      parseJm2Section(text, '==== OBJ', baseX, baseZ, true, obj);
    }
    return spawnsCache;
  };

  const scriptedHit = (n: NpcEntry) => SCRIPTED_HITS[n.debug] ?? (n.category ? SCRIPTED_HITS[`_${n.category}`] : undefined);
  const getDrops = () => getRs2CombatAndDrops();
  const npcMagicMax = (n: NpcEntry) => {
    const attacks = getRs2CombatAndDrops().magicAttacks;
    return attacks.get(n.debug) ?? (n.category ? attacks.get(`_${n.category}`) : undefined) ?? n.magicMaxHit;
  };

  let namePoolsCache: { items: NamePool; npcs: NamePool; locs: NamePool; all: NamePool } | undefined;
  const getNamePools = () => {
    if (namePoolsCache) return namePoolsCache;
    const mk = (): NamePool => ({ exact: new Set(), display: new Map(), list: [] });
    const items = mk();
    const npcs = mk();
    const locs = mk();
    const all = mk();
    if (hasContent) {
      for (const o of getObjs().values()) {
        addPoolName(items, o.name, o.debug);
        addPoolName(all, o.name, o.debug);
      }
      for (const n of getNpcs().values()) {
        addPoolName(npcs, n.name, n.debug);
        addPoolName(all, n.name, n.debug);
      }
      for (const l of getLocs().values()) {
        addPoolName(locs, l.name, l.debug);
        addPoolName(all, l.name, l.debug);
      }
      for (const s of getSpells()) addPoolName(all, s.name, s.debug);
    }
    namePoolsCache = {
      items: finalizePool(items),
      npcs: finalizePool(npcs),
      locs: finalizePool(locs),
      all: finalizePool(all),
    };
    return namePoolsCache;
  };

  let sellersByItemCache: Map<string, { shop: ShopEntry; count: number; tiles: WorldTile[] }[]> | undefined;
  const getSellersByItem = () => {
    if (sellersByItemCache) return sellersByItemCache;
    sellersByItemCache = new Map();
    const shops = getShops();
    const spawns = getSpawns();
    for (const sh of shops.values()) {
      const tiles: WorldTile[] = [];
      for (const ow of sh.owners) {
        if (ow.npcId !== undefined) tiles.push(...(spawns.npc.get(ow.npcId) ?? []));
      }
      for (const st of sh.stock) {
        let list = sellersByItemCache.get(st.itemDebug);
        if (!list) { list = []; sellersByItemCache.set(st.itemDebug, list); }
        list.push({ shop: sh, count: st.count, tiles });
      }
    }
    return sellersByItemCache;
  };

  const npcTiles = (n: NpcEntry): readonly WorldTile[] => (n.id === undefined ? [] : getSpawns().npc.get(n.id) ?? []);

  /** NPCs that match a query, best first. An exact name match leaves out every other name. */
  const matchNpcs = (query: string): NpcEntry[] => {
    const { qNorm, terms } = queryTerms(query);
    const matched = [...getNpcs().values()]
      .map(n => ({ n, score: scoreMatch(qNorm, terms, n.normName, n.debug) }))
      .filter(x => x.score > 0)
      .sort((a, b) =>
        b.score - a.score
        || Number(npcTiles(b.n).length > 0) - Number(npcTiles(a.n).length > 0)
        || (a.n.combatLevel ?? 999) - (b.n.combatLevel ?? 999)
        || a.n.name.localeCompare(b.n.name),
      );
    if (matched[0]?.score !== 100) return matched.map(m => m.n);
    const name = matched[0].n.normName;
    const same = matched.filter(m => m.n.normName === name).map(m => m.n);
    const placed = same.filter(n => npcTiles(n).length > 0);
    return placed.length > 0 ? placed : same;
  };

  const rankDrops = (items: readonly DropItem[]) => {
    const objs = getObjs();
    return items
      .map(d => ({ d, o: objs.get(d.itemDebug), score: scoreDropValue(d.itemDebug, objs.get(d.itemDebug), d.maxQty, d.weight, d.denom) }))
      .sort((a, b) => b.score - a.score || (b.o?.cost ?? 0) - (a.o?.cost ?? 0) || a.d.itemDebug.localeCompare(b.d.itemDebug));
  };

  const describeDrops = (n: NpcEntry): string[] => {
    const found = getDrops().byNpc.get(n.debug);
    if (!found) return ['- Notable drops: none recorded'];
    const objs = getObjs();
    const lines: string[] = [];
    const always = found.items.filter(d => d.note === 'always');
    if (always.length > 0) {
      lines.push(`- Always drops: ${always.map(d => {
        const o = objs.get(d.itemDebug);
        const qtyStr = formatQtyRange(d.minQty, d.maxQty, d.qty);
        const val = o && o.cost >= 100 ? `, ${formatGp(o.cost)} gp` : '';
        return `${displayObjName(o, d.itemDebug)}${qtyStr ? ` ${qtyStr}` : ''} (always${val})`;
      }).join(', ')}`);
    }
    if (found.tables.length > 0) {
      lines.push(`- Drop tables: ${found.tables.map(t => {
        const meta = [t.multiRoll ? 'multi' : '', formatProb(t.weight, t.denom)].filter(Boolean).join(', ');
        return meta ? `${SHARED_TABLE_LABELS[t.kind]} (${meta})` : SHARED_TABLE_LABELS[t.kind];
      }).join(', ')}`);
    }
    const ranked = rankDrops(found.items.filter(d => d.note !== 'always'));
    if (ranked.length > 0) {
      lines.push(`- Notable drops: ${ranked.slice(0, 15).map(({ d, o }) => {
        const qtyStr = formatQtyRange(d.minQty, d.maxQty, d.qty);
        const tags = formatDropTags(d.itemDebug, o, d.weight, d.denom);
        if (d.conditional) tags.push('conditional');
        return `${displayObjName(o, d.itemDebug)}${qtyStr ? ` ${qtyStr}` : ''}${tags.length ? ` (${tags.join(', ')})` : ''}`;
      }).join(', ')}${ranked.length > 15 ? ` (+${ranked.length - 15} more)` : ''}`);
    }
    return lines;
  };

  const lootSummaryCache = new Map<string, string | null>();

  let catalog: ShopSource[] | undefined;
  return {
    npcSpawns(query, near) {
      const name = query.replace(/^npc\s+/i, '').trim().toLowerCase();
      if (!hasContent || !name) return [];
      const rows: string[] = [];
      for (const n of getNpcs().values()) {
        if (n.id === undefined || n.name.toLowerCase() !== name) continue;
        const tiles = getSpawns().npc.get(n.id);
        if (tiles?.length) rows.push(`- ${n.name} (id ${n.id}): ${formatTilesSummary(tiles, near)}`);
        if (rows.length === 5) break;
      }
      return rows;
    },
    shopCatalog() {
      if (catalog) return catalog;
      const rows: ShopSource[] = [];
      const objs = getObjs(), npcs = getNpcs(), spawns = getSpawns();
      for (const shop of getShops().values()) {
        for (const owner of shop.owners) {
          const n = npcs.get(owner.npcDebug);
          if (n?.id === undefined || !n.shopTitle || !n.ops.includes('Trade') ||
              !n.shopSell || n.shopDelta === undefined || !(n.shopDelta >= 0)) continue;
          const products: ShopSource['products'] = [];
          for (const line of shop.stock) {
            const item = objs.get(line.itemDebug);
            if (item?.id === undefined || line.count < 1 || item.id === 995) continue;
            // shop.rs2: at one remaining unit the stock penalty is greatest.
            // The client's buyPrice assumes full shelves and can understate cost.
            const multiplier = n.shopSell + Math.min(5000, (line.count - 1) * n.shopDelta);
            const ceiling = Math.max(1, Math.floor(Math.max(item.cost, 1) * multiplier / 1000));
            if (Number.isSafeInteger(ceiling)) products.push({
              id: item.id, name: item.name, stock: line.count, ceiling, stackable: item.stackable,
            });
          }
          for (const tile of spawns.npc.get(n.id) ?? []) {
            if (!tile.level && products.length) rows.push({ name: n.name, id: n.id, x: tile.x, z: tile.z, title: n.shopTitle, products });
          }
        }
      }
      return catalog = rows;
    },
    searchScripts(query: string): string {
      if (!hasContent) return 'Game data content directory is unavailable.';
      const { qNorm, terms: rawTerms } = queryTerms(query);
      if (rawTerms.length === 0) return 'Give a quest name, NPC name, or game dialogue/message to search in rev-289 .rs2 scripts.';
      const significantTerms = rawTerms.filter(t => !SCRIPT_STOP_WORDS.has(t));
      const terms = significantTerms.length > 0 ? significantTerms : rawTerms;
      const phrases = extractQuotedPhrases(query);
      const multiPhrase = rawTerms.length >= 2 && qNorm.length >= 6 && !phrases.includes(qNorm) ? qNorm : null;
      const rawWords = qNorm.split(/[^a-z0-9]+/).filter(Boolean);
      const bigrams: string[] = [];
      for (let i = 0; i + 1 < rawWords.length; i++) {
        const a = rawWords[i]!;
        const b = rawWords[i + 1]!;
        if (SCRIPT_STOP_WORDS.has(a) && SCRIPT_STOP_WORDS.has(b)) continue;
        bigrams.push(`${a} ${b}`);
      }
      const expandedDebugs = new Set<string>();
      const termSet = new Set(terms);
      for (const n of getNpcs().values()) {
        if (!n.normName || !n.debug) continue;
        if (n.normName === qNorm || (n.normName.length >= 3 && (termSet.has(n.normName) || phrases.includes(n.normName)))) {
          expandedDebugs.add(n.debug.toLowerCase());
        }
      }
      const blocks = getRs2Blocks();
      const scored: { b: Rs2Block; score: number }[] = [];
      for (const b of blocks) {
        let score = 0;
        for (const p of phrases) {
          if (b.lowerText.includes(p)) score += 120;
        }
        if (multiPhrase && b.lowerText.includes(multiPhrase)) score += 120;
        for (const bg of bigrams) {
          if (b.lowerText.includes(bg)) score += 45;
        }
        for (const dbg of expandedDebugs) {
          if (b.lowerHeader.includes(dbg)) score += 60;
        }
        let allTermsMatched = true;
        let matchedAnyTerm = false;
        for (const t of terms) {
          const inHeader = b.lowerHeader.includes(t);
          const inPath = b.lowerPath.includes(t);
          const inBody = b.lowerText.includes(t);
          if (inHeader) score += 25;
          if (inPath) score += 15;
          if (inBody) score += 8;
          if (inHeader || inPath || inBody) matchedAnyTerm = true;
          else allTermsMatched = false;
        }
        if (!matchedAnyTerm && score === 0) continue;
        if (score > 0 && b.isQuest) score += 5;
        if (allTermsMatched && terms.length > 0) score += 40;
        scored.push({ b, score });
      }
      if (scored.length === 0) return `No rev-289 server script match for "${query}".`;
      scored.sort((a, b) => b.score - a.score || a.b.relPath.localeCompare(b.b.relPath) || a.b.startLine - b.b.startLine);
      const lines: string[] = ['Source: vendor/rs-sdk/server/content/scripts (rev-289 .rs2 scripts)'];
      let used = lines[0]!.length;
      let included = 0;
      for (const { b } of scored.slice(0, 3)) {
        const heading = `=== ${b.relPath}:${b.startLine}-${b.endLine} ===`;
        const blockLen = heading.length + 1 + b.text.length + 1;
        if (included > 0 && used + blockLen > MAX_OUTPUT_CHARS - 24) {
          if (included < 2) {
            lines.push(heading);
            lines.push(...b.text.split('\n'));
          }
          break;
        }
        lines.push(heading);
        lines.push(...b.text.split('\n'));
        used += blockLen;
        included++;
      }
      return clipLines(lines);
    },
    checkRev289Names(code: string): string[] {
      if (!hasContent || !code) return [];
      const calls = extractNameCalls(code);
      if (calls.length === 0) return [];
      const pools = getNamePools();
      if (pools.all.exact.size === 0) return [];

      const warnings: string[] = [];
      const seen = new Set<string>();
      for (const { callee, text } of calls) {
        const t = norm(text);
        if (t.length < 3) continue;
        // Skip regex-like strings or dynamic tokens.
        if (/[\^$[\](){}*+?|\\]/.test(text)) continue;

        const poolKey = NAME_CALLEE_POOL[callee] ?? 'all';
        const pool = pools[poolKey];
        if (pool.exact.has(t) || pools.all.exact.has(t)) continue;

        // Single-word generic substrings that match >= 3 distinct names (e.g. "axe", "pickaxe", "ore") are intentional patterns.
        if (!t.includes(' ')) {
          let subMatches = 0;
          for (const candidate of pool.list) {
            if (candidate.includes(t) && ++subMatches >= 3) break;
          }
          if (subMatches >= 3) continue;
        }

        const dedupeKey = `${callee}:${t}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const suggestion = suggestName(text, pool) ?? suggestName(text, pools.all);
        const kindLabel = poolKey === 'items' ? 'item' : poolKey === 'npcs' ? 'NPC' : 'object';
        warnings.push(
          `"${text}" in ${callee}() is not an exact rev-289 ${kindLabel} name${suggestion ? ` — did you mean "${suggestion}"?` : '.'}`,
        );
      }
      return warnings;
    },

    lookupGameData(query: string, kind: LookupKind = 'all'): string {
      if (!hasContent) return 'Game data content directory is unavailable.';
      const { qNorm, terms } = queryTerms(query);
      if (terms.length === 0) return 'Give a search term (item, NPC, object, shop, or spell name).';

      const hits: { score: number; line: string }[] = [];

      if (kind === 'all' || kind === 'item') {
        for (const o of getObjs().values()) {
          const score = scoreMatch(qNorm, terms, o.normName, o.debug);
          if (score <= 0) continue;
          const parts = [
            `cost ${o.cost} gp`,
            o.members ? 'members' : 'F2P',
            o.stackable ? 'stackable' : 'non-stackable',
          ];
          if (o.wearpos) parts.push(`slot: ${o.wearpos}`);
          if (o.edible) parts.push(o.heals !== undefined ? `edible (+${o.heals} HP)` : 'edible');
          if (o.bonuses.length > 0) parts.push(`bonuses: ${o.bonuses.join(', ')}`);
          if (o.iops.length > 0) parts.push(`ops: ${o.iops.join('/')}`);
          hits.push({ score, line: `[Item] ${o.name} (id ${o.id ?? '?'}, ${o.debug}): ${parts.join(', ')}` });
        }
      }

      if (kind === 'all' || kind === 'npc') {
        for (const n of getNpcs().values()) {
          const score = scoreMatch(qNorm, terms, n.normName, n.debug);
          if (score <= 0) continue;
          const parts: string[] = [];
          if (n.combatLevel !== undefined) parts.push(`combat ${n.combatLevel}`);
          if (n.hitpoints !== undefined) parts.push(`HP ${n.hitpoints}`);
          const magicMax = npcMagicMax(n);
          const scripted = scriptedHit(n);
          const maxHit = Math.max(n.maxHit, magicMax, scripted?.max ?? 0);
          if (maxHit > 0) {
            const modes: string[] = [];
            if (n.meleeMaxHit > 0) modes.push(`melee ${n.meleeMaxHit}`);
            if (n.rangedMaxHit > 0) modes.push(`ranged ${n.rangedMaxHit}`);
            if (magicMax > 0) modes.push(`magic ${magicMax}`);
            if (scripted) modes.push(scripted.text);
            parts.push(`max hit ${maxHit} (${modes.join('/')})`);
          }
          if (n.aggressive) parts.push(`aggressive (range ${n.huntRange}${n.tooStrong ? ', skips >2x lvl' : ', always'})`);
          else parts.push('non-aggressive');
          parts.push(`wander ${n.wanderRange}`);
          if (n.ops.length > 0) parts.push(`ops: ${n.ops.join('/')}`);
          hits.push({ score, line: `[NPC] ${n.name} (id ${n.id ?? '?'}, ${n.debug}): ${parts.join(', ')}` });
        }
      }

      if (kind === 'all' || kind === 'loc') {
        const grouped = new Map<string, { name: string; ops: string[]; ids: number[]; debugs: string[]; score: number }>();
        for (const l of getLocs().values()) {
          const score = scoreMatch(qNorm, terms, l.normName, l.debug);
          if (score <= 0) continue;
          const key = `${l.normName}|${l.ops.join(',')}`;
          const g = grouped.get(key) ?? { name: l.name, ops: l.ops, ids: [], debugs: [], score };
          if (l.id !== undefined) g.ids.push(l.id);
          g.debugs.push(l.debug);
          g.score = Math.max(g.score, score);
          grouped.set(key, g);
        }
        for (const g of grouped.values()) {
          const idLabel = g.ids.length ? `id ${g.ids.slice(0, 4).join(',')}${g.ids.length > 4 ? ',…' : ''}` : g.debugs[0];
          const opsLabel = g.ops.length ? `ops: ${g.ops.join('/')}` : 'no ops';
          hits.push({ score: g.score, line: `[Loc] ${g.name} (${idLabel}, ${g.debugs[0]}): ${opsLabel}` });
        }
      }

      if (kind === 'all' || kind === 'shop') {
        const objs = getObjs();
        for (const s of getShops().values()) {
          const titleNorm = norm(s.title ?? s.inv);
          const ownerText = s.owners.map(o => o.npcName).join(' ');
          const stockNames = s.stock.map(st => objs.get(st.itemDebug)?.name ?? st.itemDebug).join(' ');
          const score = Math.max(
            scoreMatch(qNorm, terms, titleNorm, s.inv),
            scoreMatch(qNorm, terms, norm(ownerText), s.inv) * 0.8,
            scoreMatch(qNorm, terms, norm(stockNames), s.inv) * 0.6,
          );
          if (score <= 0) continue;
          const ownerLabel = s.owners.length ? `owner: ${s.owners.map(o => o.npcName).join(', ')}` : 'no mapped owner';
          const stockList = s.stock.slice(0, 8).map(st => {
            const obj = objs.get(st.itemDebug);
            return `${obj?.name ?? st.itemDebug} x${st.count}${obj?.cost ? ` (${obj.cost} gp)` : ''}`;
          }).join(', ');
          const more = s.stock.length > 8 ? ` (+${s.stock.length - 8} more)` : '';
          hits.push({ score, line: `[Shop] ${s.title ?? s.inv} (${s.inv}; ${ownerLabel}): ${stockList}${more}` });
        }
      }

      if (kind === 'all' || kind === 'spell') {
        for (const sp of getSpells()) {
          const score = scoreMatch(qNorm, terms, sp.normName, sp.debug);
          if (score <= 0) continue;
          const parts = [
            `Magic ${sp.level}`,
            sp.members ? 'members' : 'F2P',
            sp.runes.length ? `runes: ${sp.runes.join(', ')}` : 'runes: see magic.if',
          ];
          if (sp.maxHit !== undefined) parts.push(`max hit ${sp.maxHit}`);
          if (sp.xp !== undefined) parts.push(`${sp.xp} xp`);
          if (sp.teleCoord) parts.push(`dest (${sp.teleCoord.x},${sp.teleCoord.z},${sp.teleCoord.level})`);
          const idTag = sp.constKey ? `Spells.${sp.constKey} / ${sp.componentId}` : sp.debug;
          hits.push({ score, line: `[Spell] ${sp.name} (${idTag}): ${parts.join(', ')}` });
        }
      }

      if (hits.length === 0) return `No rev-289 ${kind === 'all' ? 'game data' : kind} match for "${query}".`;
      hits.sort((a, b) => b.score - a.score || a.line.localeCompare(b.line));
      return clipLines(hits.slice(0, 20).map(h => h.line));
    },

    findItemSource(itemQuery: string, nearPos?: { x: number; z: number }): string {
      if (!hasContent) return 'Game data content directory is unavailable.';
      const { qNorm, terms } = queryTerms(itemQuery);
      if (terms.length === 0) return 'Give an item name to look up sources for.';

      const objs = getObjs();
      const spawns = getSpawns();
      const drops = getDrops();
      const sellersByItem = getSellersByItem();
      const sourceCount = (o: ObjEntry): number =>
        (sellersByItem.get(o.debug)?.length ?? 0)
        + (o.id === undefined ? 0 : spawns.obj.get(o.id)?.length ?? 0)
        + (drops.byItem.get(o.debug)?.length ?? 0)
        + [...drops.sharedTableItems.values()].filter(set => set.has(o.debug)).length;
      const matched = [...objs.values()]
        .map(o => ({ o, score: scoreMatch(qNorm, terms, o.normName, o.debug) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score || Number(Boolean(a.o.noted)) - Number(Boolean(b.o.noted)) || a.o.name.localeCompare(b.o.name));

      if (matched.length === 0) return `No rev-289 item found matching "${itemQuery}".`;

      let selected = matched.slice(0, 3).map(m => m.o);
      if (matched[0]!.score >= 90) {
        // Quest copies share the name of a common item. Put the item that players can get first.
        const same = matched
          .filter(m => m.o.normName === matched[0]!.o.normName && !m.o.noted)
          .map(m => ({ o: m.o, sources: sourceCount(m.o) }))
          .sort((a, b) => b.sources - a.sources || (a.o.id ?? Infinity) - (b.o.id ?? Infinity));
        const useful = same.filter(m => m.sources > 0);
        if (same.length > 0) selected = (useful.length > 0 ? useful.slice(0, 2) : same.slice(0, 1)).map(m => m.o);
      }
      // Many items have the name "Clue scroll". An NPC drops one of a difficulty, so one of them stands for all.
      const clue = isClueDebug(matched[0]!.o.debug) ? matched.find(m => m.o.normName === 'clue scroll')?.o : undefined;
      if (clue) selected = [clue];
      const asked = CLUE_TABLES.filter(kind => terms.includes(kind.slice('clue_'.length)));

      const near = (tiles: readonly WorldTile[]) => (nearPos ? nearestTile(tiles, nearPos) : 0);
      /** The NPCs that use a drop table, the nearest first, else the best odds first: "Goblin (lvl 2, 1/128), ... (+3 more)". */
      const tableNpcs = (kind: DropTableKind): string => {
        const distinct = new Map<string, { n: NpcEntry; rank: number; rate: number; ref: DropTableRef }>();
        for (const { npc, ref } of drops.byTable.get(kind) ?? []) {
          const tiles = npcTiles(npc);
          if (tiles.length === 0) continue;
          const row = { n: npc, rank: near(tiles), rate: ref.weight && ref.denom ? ref.weight / ref.denom : 0, ref };
          const prev = distinct.get(npc.normName);
          if (!prev || row.rank < prev.rank || (row.rank === prev.rank && row.rate > prev.rate)) distinct.set(npc.normName, row);
        }
        const rows = [...distinct.values()].sort((a, b) =>
          a.rank - b.rank || b.rate - a.rate || (a.n.combatLevel ?? 999) - (b.n.combatLevel ?? 999) || a.n.name.localeCompare(b.n.name));
        return rows.slice(0, 5).map(x => {
          const facts = [x.n.combatLevel ? `lvl ${x.n.combatLevel}` : '', formatProb(x.ref.weight, x.ref.denom) ?? ''].filter(Boolean).join(', ');
          return `${x.n.name}${facts ? ` (${facts})` : ''}`;
        }).join(', ') + (rows.length > 5 ? ` (+${rows.length - 5} more)` : '');
      };
      const lines: string[] = [];
      for (const o of selected) {
        const notedTag = o.noted ? ', noted' : '';
        const alchTag = o.cost >= 500 ? `, high alch ${Math.floor(o.cost * 0.6)} gp` : '';
        lines.push(`=== ${o.name} (id ${o.id ?? '?'}, cost ${o.cost} gp${alchTag}${notedTag}${o.members ? ', members' : ''}) ===`);
        if (lines.length === 1) lines.push(NOT_LISTED);

        // 1. Shops. A shop that no placed NPC runs is not in the game world.
        const sellers = (sellersByItem.get(o.debug) ?? [])
          .filter(sel => sel.tiles.length > 0)
          .map(sel => ({ ...sel, rank: near(sel.tiles) + (sel.count > 0 ? 0 : 1e6) }))
          .sort((a, b) => a.rank - b.rank);
        for (const sel of sellers.slice(0, 5)) {
          const ownerName = [...new Set(sel.shop.owners.map(ow => ow.npcName))].join(', ');
          const sell = sel.shop.owners.map(ow => getNpcs().get(ow.npcDebug)?.shopSell).find(v => v !== undefined && v > 0);
          const price = sell === undefined ? o.cost : Math.max(1, Math.floor(o.cost * sell / 1000));
          const stock = sel.count > 0 ? `stock ${sel.count}` : 'stock 0 (only what players sell to it)';
          lines.push(`- Shop: ${sel.shop.title ?? sel.shop.inv} (${ownerName}) — ${stock}, price ~${price} gp @ ${formatTilesSummary(sel.tiles, nearPos, 2)}`);
        }
        if (sellers.length > 5) lines.push(`  (+${sellers.length - 5} more shops)`);
        if (sellers.length === 0) lines.push('- Shops: none');

        // 2. Ground spawns
        const objTiles = o.id !== undefined ? (spawns.obj.get(o.id) ?? []) : [];
        lines.push(objTiles.length > 0
          ? `- Ground spawns (${objTiles.length}): ${formatTilesSummary(objTiles, nearPos, 4)}`
          : '- Ground spawns: none');

        // 3. NPC drops, one line for each NPC name.
        const byName = new Map<string, { name: string; levels: Set<number>; tiles: Set<WorldTile>; drop: DropItem; best: number; noted: boolean }>();
        const direct = (debug: string, noted: boolean) => {
          for (const { npc, drop } of drops.byItem.get(debug) ?? []) {
            const key = `${npc.normName}|${noted}`;
            let g = byName.get(key);
            if (!g) byName.set(key, (g = { name: npc.name, levels: new Set(), tiles: new Set(), drop: { ...drop }, best: 0, noted }));
            if (npc.combatLevel !== undefined) g.levels.add(npc.combatLevel);
            for (const t of npcTiles(npc)) g.tiles.add(t);
            g.drop.minQty = Math.min(g.drop.minQty, drop.minQty);
            g.drop.maxQty = Math.max(g.drop.maxQty, drop.maxQty);
            const rate = drop.note === 'always' ? 1 : drop.weight && drop.denom ? drop.weight / drop.denom : 0;
            if (rate > g.best) {
              g.best = rate;
              g.drop = { ...drop, minQty: g.drop.minQty, maxQty: g.drop.maxQty };
            }
          }
        };
        direct(o.debug, Boolean(o.noted));
        if (!o.noted) direct(`cert_${o.debug}`, true);
        const all = [...byName.values()].map(g => ({ ...g, tiles: [...g.tiles] }));
        // An NPC with no spawn is a quest or event one. Show it only when nothing else drops the item.
        const placed = all.filter(g => g.tiles.length > 0);
        const npcDrops = (placed.length > 0 ? placed : all)
          .map(g => ({ ...g, rank: near(g.tiles) }))
          .sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank) || b.best - a.best || a.name.localeCompare(b.name));
        for (const g of npcDrops.slice(0, 6)) {
          const lv = [...g.levels].sort((a, b) => a - b);
          const qty = formatQtyRange(g.drop.minQty, g.drop.maxQty, g.drop.qty).replace(/^x/, '');
          const facts = [
            lv.length > 0 ? `lvl ${lv.length > 1 ? `${lv[0]}-${lv[lv.length - 1]}` : lv[0]}` : '',
            g.drop.note === 'always' ? 'always' : formatProb(g.drop.weight, g.drop.denom) ?? '',
            qty ? `qty ${qty}` : '',
            g.noted ? 'noted' : '',
            g.drop.conditional ? 'conditional' : '',
          ].filter(Boolean).join(', ');
          lines.push(`- Dropped by: ${g.name}${facts ? ` (${facts})` : ''}${g.tiles.length ? ` @ ${formatTilesSummary(g.tiles, nearPos, 2)}` : ''}`);
        }
        if (npcDrops.length > 6) lines.push(`  (+${npcDrops.length - 6} more NPCs)`);

        // 4. Shared drop tables
        let shared = 0;
        for (const [kind, itemSet] of drops.sharedTableItems) {
          if (!itemSet.has(o.debug)) continue;
          shared++;
          const npcs = tableNpcs(kind);
          lines.push(`- Shared drop table: ${SHARED_TABLE_SOURCE_LABELS[kind]}${npcs ? ` — e.g. ${npcs}` : ''}`);
        }
        for (const kind of clue ? (asked.length ? asked : CLUE_TABLES) : []) {
          const npcs = tableNpcs(kind);
          if (!npcs) continue;
          shared++;
          lines.push(`- ${SHARED_TABLE_LABELS[kind]}, dropped by: ${npcs}`);
        }
        if (npcDrops.length === 0 && shared === 0) lines.push('- Dropped by: no NPC');
      }

      return clipLines(lines);
    },

    inspectNpc(npcQuery: string, playerCombatLevel?: number): string {
      if (!hasContent) return 'Game data content directory is unavailable.';
      if (queryTerms(npcQuery).terms.length === 0) return 'Give an NPC name to inspect.';
      const matched = matchNpcs(npcQuery);
      if (matched.length === 0) return `No rev-289 NPC found matching "${npcQuery}".`;

      const lines: string[] = [];
      const dropsShown = new Map<string, NpcEntry>();
      for (const n of matched.slice(0, 3)) {
        const lvlStr = n.combatLevel !== undefined ? `combat ${n.combatLevel}` : 'non-combat';
        const hpStr = n.hitpoints !== undefined ? `, HP ${n.hitpoints}` : '';
        lines.push(`=== ${n.name} (id ${n.id ?? '?'}, ${n.debug}: ${lvlStr}${hpStr}) ===`);
        lines.push(`- Stats: Atk ${n.attack}, Str ${n.strength}, Def ${n.defence}, Ranged ${n.ranged}, Magic ${n.magic}; attack rate ${n.attackRate} ticks`);

        const magicMax = npcMagicMax(n);
        const scripted = scriptedHit(n);
        const maxHit = Math.max(n.maxHit, magicMax, scripted?.max ?? 0);
        if (maxHit > 0) {
          const modes: string[] = [];
          if (n.meleeMaxHit > 0) modes.push(`melee ${n.meleeMaxHit}`);
          if (n.rangedMaxHit > 0) modes.push(`ranged ${n.rangedMaxHit}`);
          if (magicMax > 0) modes.push(`magic ${magicMax}`);
          if (scripted) modes.push(scripted.text);
          lines.push(`- Est. max hit: ${maxHit} (${modes.join(', ')})`);
        } else {
          lines.push('- Est. max hit: 0');
        }

        if (!n.aggressive) {
          lines.push(`- Aggressive: No (wander range ${n.wanderRange})`);
        } else if (playerCombatLevel !== undefined) {
          if (n.tooStrong && n.combatLevel !== undefined && playerCombatLevel > n.combatLevel * 2) {
            lines.push(`- Aggressive: Normally yes (range ${n.huntRange}, wander ${n.wanderRange}), but SAFE for combat ${playerCombatLevel} outside Wilderness (> 2x lvl ${n.combatLevel})`);
          } else {
            const rule = n.tooStrong && n.combatLevel !== undefined ? `attacks up to combat ${n.combatLevel * 2}` : 'attacks regardless of combat level';
            lines.push(`- Aggressive: YES (range ${n.huntRange}, wander ${n.wanderRange}; ${rule} — dangerous at combat ${playerCombatLevel})`);
          }
        } else {
          const rule = n.tooStrong && n.combatLevel !== undefined ? `, skips > combat ${n.combatLevel * 2} outside Wilderness` : ', ignores combat level';
          lines.push(`- Aggressive: YES (huntmode ${n.huntMode ?? 'aggressive'}, range ${n.huntRange}, wander ${n.wanderRange}${rule})`);
        }

        const tiles = npcTiles(n);
        lines.push(`- Spawns (${tiles.length}): ${formatTilesSummary(tiles, undefined, 4)}`);

        const dropLines = describeDrops(n);
        const key = dropLines.join('\n');
        const same = dropsShown.get(key);
        if (same && key.length > 60) lines.push(`- Drops: the same as id ${same.id ?? same.debug}`);
        else {
          dropsShown.set(key, n);
          lines.push(...dropLines);
        }
      }
      const rest = matched.slice(3).filter(n => n.normName === matched[0]!.normName);
      if (rest.length > 0) {
        const levels = [...new Set(rest.map(n => n.combatLevel).filter(l => l !== undefined))].sort((a, b) => a - b);
        lines.push(`(+${rest.length} more "${matched[0]!.name}" variants${levels.length ? `, combat ${levels.slice(0, 8).join('/')}` : ''})`);
      }

      return clipLines(lines);
    },

    findNameIn(kind, text) {
      if (!hasContent) return null;
      const pool = getNamePools()[kind === 'item' ? 'items' : 'npcs'];
      const words = norm(text).replace(/[’]/g, "'").replace(/[^a-z0-9' -]+/g, ' ').split(' ').filter(Boolean).slice(0, 40);
      const known = (phrase: string): string | null => {
        const last = phrase.replace(/'s$/, '');
        for (const v of [phrase, last, last.replace(/s$/, ''), last.replace(/es$/, ''), last.replace(/ies$/, 'y'), last.replace(/men$/, 'man'), last.replace(/ves$/, 'f'), `${last}s`]) {
          if (v.length >= 3 && pool.exact.has(v)) return pool.display.get(v) ?? v;
        }
        return null;
      };
      for (let size = Math.min(5, words.length); size > 0; size--) {
        for (let i = 0; i + size <= words.length; i++) {
          if (size === 1 && SCRIPT_STOP_WORDS.has(words[i]!)) continue;
          const hit = known(words.slice(i, i + size).join(' '));
          if (hit) return hit;
        }
      }
      return null;
    },

    describeGroundItems(items) {
      if (!hasContent || !items.length) return null;
      const byId = getObjsById();
      const byName = getObjsByNormName();
      const notable: { label: string; score: number; distance: number }[] = [];
      for (const g of items) {
        if (g.reachable === false) continue;
        const o = byId.get(g.id) ?? byName.get(norm(g.name));
        const dbg = o?.debug ?? norm(g.name).replace(/ /g, '_');
        const unitCost = o?.cost ?? 0;
        const estValue = dbg === 'coins' ? g.count : unitCost * Math.max(1, g.count);
        const isNotable =
          estValue >= 100
          || (dbg === 'coins' && g.count >= 10)
          || isHerbDebug(dbg)
          || HERBLORE_SECONDARY_DEBUGS.has(dbg)
          || isRuneDebug(dbg)
          || isEssenceDebug(dbg)
          || isGemDebug(dbg)
          || isClueDebug(dbg)
          || isKeyOrTalismanDebug(dbg)
          || isValuableBoneDebug(dbg)
          || isBarOrOreDebug(dbg)
          || isAmmoDebug(dbg)
          || dbg.startsWith('dragonhide')
          || Boolean(o?.noted)
          || Boolean(o?.edible)
          || (Boolean(o?.stackable) && g.count >= 5);
        if (!isNotable) continue;
        const score = scoreDropValue(dbg, o, g.count);
        const tags: string[] = [];
        if (isHerbDebug(dbg)) tags.push('herb');
        if (isClueDebug(dbg)) tags.push('clue');
        if (isKeyOrTalismanDebug(dbg)) tags.push('key/talisman');
        if (dbg !== 'coins' && unitCost >= 500) {
          tags.push(`${formatGp(estValue)} gp / alch ${formatGp(Math.floor(unitCost * 0.6))}${g.count > 1 ? ' each' : ''}`);
        } else if (dbg !== 'coins' && estValue >= 100) {
          tags.push(`${formatGp(estValue)} gp`);
        }
        if (o?.edible) tags.push(o.heals !== undefined ? `food +${o.heals} HP` : 'food');
        if (o?.noted) tags.push('noted');
        else if (o?.stackable || dbg === 'coins') tags.push('stack');
        tags.push(`${g.distance}t`);
        const qtyStr = g.count > 1 ? ` x${g.count}` : '';
        notable.push({ label: `${o ? o.name : g.name}${qtyStr} (${tags.join(', ')})`, score, distance: g.distance });
      }
      if (notable.length === 0) return null;
      notable.sort((a, b) => b.score - a.score || a.distance - b.distance);
      const shown = notable.slice(0, 8).map(n => n.label);
      const more = notable.length > shown.length ? ` (+${notable.length - shown.length} more)` : '';
      const line = `Notable ground loot: ${shown.join(', ')}${more}`;
      return line.length > 350 ? `${line.slice(0, 346)}...` : line;
    },

    npcLootSummary(npcName: string, npcId?: number) {
      if (!hasContent || !npcName.trim()) return null;
      const cacheKey = `${npcId ?? ''}|${norm(npcName)}`;
      const cached = lootSummaryCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const summary = (): string | null => {
        // NPCs with one name can have different drops, so the id decides when the caller knows it.
        const debug = npcId === undefined ? undefined : getPacks().npc.byId.get(npcId);
        const byId = debug === undefined ? undefined : getNpcs().get(debug);
        const best = byId?.normName === norm(npcName) ? byId : matchNpcs(npcName).find(n => n.normName === norm(npcName));
        const found = best && getDrops().byNpc.get(best.debug);
        if (!found) return null;
        const label = (d: DropItem) => displayObjName(getObjs().get(d.itemDebug), d.itemDebug);
        const always = found.items.filter(d => d.note === 'always');
        const parts: string[] = [];
        if (always.length > 0) parts.push(`Always: ${always.map(label).join(', ')}`);
        if (found.tables.length > 0) parts.push(`Tables: ${found.tables.map(t => SHORT_TABLE_LABELS[t.kind]).join(', ')}`);
        const top = rankDrops(found.items.filter(d => d.note !== 'always')).slice(0, 5).map(({ d }) => {
          const qtyStr = formatQtyRange(d.minQty, d.maxQty, d.qty);
          return `${label(d)}${qtyStr ? ` ${qtyStr}` : ''}`;
        });
        if (top.length > 0) parts.push(`Notable: ${top.join(', ')}`);
        const line = `Drops for ${best.name}: ${parts.join('; ')}`;
        return line.length > 220 ? `${line.slice(0, 216)}...` : line;
      };
      const out = summary();
      if (lootSummaryCache.size >= 500) lootSummaryCache.clear();
      lootSummaryCache.set(cacheKey, out);
      return out;
    },
  };
}
