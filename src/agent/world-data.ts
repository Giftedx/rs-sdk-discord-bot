// Read-only lazy rev-289 game-data lookup and script name verification derived from vendor/rs-sdk/server/content.
// Zero disk writes; falls back gracefully to empty indices when contentDir is missing.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Spells } from '../../vendor/rs-sdk/sdk/spells';
import { regionName } from '../shared/regions';
import { parseDbrowFile, parseIniBlocks, readCachedDbrows, readMergedObjFiles } from './content-parser';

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
  npcLootSummary?(npcName: string): string | null;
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

type SharedTableKind = 'herb' | 'jewel' | 'ultrarare';
type DropTableKind = SharedTableKind | 'clue_easy' | 'clue_medium' | 'clue_hard';

interface DropItem {
  itemDebug: string;
  qty: string;
  minQty: number;
  maxQty: number;
  note?: string;
  weight?: number;
  denom?: number;
}

interface SharedDropTableRef {
  kind: DropTableKind;
  weight?: number;
  denom?: number;
  multiRoll?: boolean;
}

interface DropProb {
  weight: number;
  denom: number;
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

function formatProb(weight: number | undefined, denom: number | undefined, exact = false): string | null {
  if (!weight || !denom || weight <= 0 || denom <= 0) return null;
  if (weight === 1) return `${exact ? '' : ''}${weight}/${denom}`;
  return `${exact ? '' : '~'}${weight}/${denom}`;
}

function parseTopLevelArgs(callArgs: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < callArgs.length; i++) {
    const ch = callArgs[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      args.push(callArgs.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = callArgs.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

function parseObjAddCalls(line: string): { itemArg: string; qtyArg?: string }[] {
  const out: { itemArg: string; qtyArg?: string }[] = [];
  const re = /\bobj_add(?:all)?\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < line.length && depth > 0) {
      const ch = line[i]!;
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    if (depth !== 0) continue;
    const inner = line.slice(m.index + m[0].length, i - 1);
    const args = parseTopLevelArgs(inner);
    if (args.length < 2) continue;
    const itemArg = args[1]!;
    // obj_add(coord, ~randomherb, ^lootdrop_duration) has no explicit qty arg.
    const qtyArg = args.length >= 3 && !args[2]!.startsWith('^') ? args[2]! : undefined;
    out.push({ itemArg, qtyArg });
  }
  return out;
}

function normalizeDropQty(rawQty: string | undefined): { qty: string; minQty: number; maxQty: number } {
  if (!rawQty) return { qty: '1', minQty: 1, maxQty: 1 };
  const s = rawQty.trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return { qty: s, minQty: n, maxQty: n };
  }
  const range = /^~random_range\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    return { qty: `${lo}-${hi}`, minQty: lo, maxQty: hi };
  }
  const addInc = /^add\(\s*(\d+)\s*,\s*randominc\(\s*(\d+)\s*\)\s*\)$/.exec(s);
  if (addInc) {
    const a = Number(addInc[1]);
    const b = Number(addInc[2]);
    return { qty: `${a}-${a + b}`, minQty: a, maxQty: a + b };
  }
  const calcRand = /^calc\(\s*(\d+)\s*\+\s*random\(\s*(\d+)\s*\)\s*\)$/.exec(s);
  if (calcRand) {
    const a = Number(calcRand[1]);
    const b = Number(calcRand[2]);
    const hi = Math.max(a, a + b - 1);
    return { qty: `${a}-${hi}`, minQty: a, maxQty: hi };
  }
  return { qty: s, minQty: 1, maxQty: 1 };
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

function tileDistance(t: WorldTile, near: { x: number; z: number }): number {
  return Math.max(Math.abs(t.x - near.x), Math.abs(t.z - near.z)) + LEVEL_STEP * t.level;
}

function formatTilesSummary(tiles: readonly WorldTile[], nearPos?: { x: number; z: number }, maxShown = 4): string {
  if (tiles.length === 0) return 'none known';
  const sorted = nearPos
    ? [...tiles].sort((a, b) => tileDistance(a, nearPos) - tileDistance(b, nearPos))
    : [...tiles];
  const deduped: WorldTile[] = [];
  for (const t of sorted) {
    if (deduped.some(d => d.level === t.level && Math.abs(d.x - t.x) <= 2 && Math.abs(d.z - t.z) <= 2)) continue;
    deduped.push(t);
    if (deduped.length >= maxShown) break;
  }
  const shown = deduped.map(t => {
    const dist = nearPos ? ` ~${Math.round(Math.hypot(t.x - nearPos.x, t.z - nearPos.z))} tiles` : '';
    return `${regionName(t.x, t.z, t.level)} (${t.x},${t.z},${t.level})${dist}`;
  }).join('; ');
  return tiles.length > deduped.length ? `${shown} (+${tiles.length - deduped.length} more)` : shown;
}

function editDistance(a: string, b: string, cap: number): number {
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
    byNpc: Map<string, DropItem[]>;
    tablesByNpc: Map<string, SharedDropTableRef[]>;
    byItem: Map<string, { npcDebug: string; qty: string; note?: string }[]>;
    sharedTableItems: Map<SharedTableKind, Set<string>>;
  } | undefined;
  const getRs2CombatAndDrops = () => {
    if (rs2CombatDropCache) return rs2CombatDropCache;
    const magicAttacks = new Map<string, number>();
    const byNpc = new Map<string, DropItem[]>();
    const tablesByNpc = new Map<string, SharedDropTableRef[]>();
    const byItem = new Map<string, { npcDebug: string; qty: string; note?: string }[]>();
    const sharedTableItems = new Map<SharedTableKind, Set<string>>();
    rs2CombatDropCache = { magicAttacks, byNpc, tablesByNpc, byItem, sharedTableItems };
    if (!hasContent) return rs2CombatDropCache;

    const spellMax = new Map<string, number>();
    for (const s of getSpells()) {
      if (s.maxHit !== undefined) spellMax.set(s.debug, s.maxHit);
    }
    const procs = new Map<string, string>();
    const rawAttacks = new Map<string, string[]>();
    const dropTriggers: { subject: string; body: string }[] = [];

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
      const hasDrop = text.includes('ai_queue3') || text.includes('obj_add(') || text.includes('obj_addall(') || text.includes('[proc,randomherb]') || text.includes('[proc,randomjewel]') || text.includes('[proc,ultrarare_getitem]') || text.includes('[proc,megararetable]');
      if (!hasCombat && !hasDrop) continue;
      const parts = text.split(/^\[([a-z0-9_]+),([^\]]+)\]/m);
      for (let i = 1; i < parts.length; i += 3) {
        const trig = parts[i]!;
        const subj = parts[i + 1]!;
        const body = parts[i + 2]!;
        if (trig === 'proc' || trig === 'label') procs.set(subj, body);
        else if (trig === 'ai_opplayer2' || trig === 'ai_applayer2') {
          rawAttacks.set(subj, [...(rawAttacks.get(subj) ?? []), body]);
        } else if (trig === 'ai_queue3') {
          dropTriggers.push({ subject: subj, body });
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
          const next = procs.get(m[1]!);
          if (next && !/^npc_(cast|spell)/.test(m[1]!)) scan(next);
        }
      }
      if (max > 0) magicAttacks.set(subject, max);
    }

    const usesDeathDrop = new Set<string>();
    const addNpcDrop = (subject: string, itemDebug: string, qtyInfo: { qty: string; minQty: number; maxQty: number }, opts: { note?: string; prob?: DropProb } = {}) => {
      const npcList = byNpc.get(subject) ?? [];
      const existing = npcList.find(d => d.itemDebug === itemDebug && d.qty === qtyInfo.qty && d.note === opts.note);
      if (!existing) {
        npcList.push({
          itemDebug,
          qty: qtyInfo.qty,
          minQty: qtyInfo.minQty,
          maxQty: qtyInfo.maxQty,
          ...(opts.note ? { note: opts.note } : {}),
          ...(opts.prob ? { weight: opts.prob.weight, denom: opts.prob.denom } : {}),
        });
        byNpc.set(subject, npcList);
      } else if (opts.prob && existing.denom === opts.prob.denom && existing.weight !== undefined) {
        existing.weight += opts.prob.weight;
      }
      const itemList = byItem.get(itemDebug) ?? [];
      if (!itemList.some(d => d.npcDebug === subject && d.qty === qtyInfo.qty)) {
        itemList.push({ npcDebug: subject, qty: qtyInfo.qty, ...(opts.note ? { note: opts.note } : {}) });
        byItem.set(itemDebug, itemList);
      }
    };

    const addTableRef = (subject: string, kind: DropTableKind, prob?: DropProb, branchSeen?: Set<DropTableKind>) => {
      const list = tablesByNpc.get(subject) ?? [];
      const existing = list.find(t => t.kind === kind);
      if (branchSeen?.has(kind)) {
        if (existing) existing.multiRoll = true;
        return;
      }
      branchSeen?.add(kind);
      if (!existing) {
        list.push({ kind, ...(prob ? { weight: prob.weight, denom: prob.denom } : {}) });
        tablesByNpc.set(subject, list);
      } else if (prob && existing.denom === prob.denom && existing.weight !== undefined) {
        existing.weight += prob.weight;
      }
    };

    const extractFromBody = (subject: string, body: string, seen: Set<string>, inheritedProb?: DropProb) => {
      // Track brace depth, active random(N) ladders per depth, and active branch probabilities.
      let depth = 0;
      let topLevelConditional = false;
      const probStack: (DropProb | undefined)[] = [];
      const branchTableSeenStack: Set<DropTableKind>[] = [];
      const ladders = new Map<number, { varName: string; denom: number; prev: number }>();

      const currentProb = (): DropProb | undefined => {
        for (let i = probStack.length - 1; i >= 0; i--) {
          if (probStack[i]) return probStack[i];
        }
        return inheritedProb;
      };

      const currentBranchTables = (): Set<DropTableKind> | undefined => branchTableSeenStack[branchTableSeenStack.length - 1];

      const handleObjAdds = (stmt: string, overrideProb: DropProb | undefined, isAlwaysHere: boolean, branchTables?: Set<DropTableKind>) => {
        for (const call of parseObjAddCalls(stmt)) {
          const itemArg = call.itemArg;
          if (itemArg === 'npc_param(death_drop)' || itemArg === 'npc_param') {
            usesDeathDrop.add(subject);
            continue;
          }
          if (itemArg === '~randomherb') {
            addTableRef(subject, 'herb', overrideProb, branchTables);
            continue;
          }
          if (itemArg === '~randomjewel') {
            addTableRef(subject, 'jewel', overrideProb, branchTables);
            continue;
          }
          if (itemArg === '~ultrarare_getitem') {
            addTableRef(subject, 'ultrarare', overrideProb, branchTables);
            continue;
          }
          if (!/^[a-z0-9_]+$/.test(itemArg) || itemArg === 'null') continue;
          const qtyInfo = normalizeDropQty(call.qtyArg);
          addNpcDrop(subject, itemArg, qtyInfo, {
            ...(isAlwaysHere ? { note: 'always' } : {}),
            ...(!isAlwaysHere && overrideProb ? { prob: overrideProb } : {}),
          });
        }
      };

      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.replace(/\/\/.*$/, '').trim();
        if (!line) continue;

        // Clue scroll tertiary drop procs: ~trail_easycluedrop(128, npc_coord);
        for (const cm of line.matchAll(/~trail_(easy|medium|hard)cluedrop\(\s*(\d+)/g)) {
          const tier = cm[1] as 'easy' | 'medium' | 'hard';
          addTableRef(subject, `clue_${tier}`, { weight: 1, denom: Number(cm[2]) });
        }

        // Handle leading closing braces (e.g. `} else if (...) {` or `}`).
        let rest = line;
        let closedBranch = false;
        while (rest.startsWith('}')) {
          rest = rest.slice(1).trim();
          if (depth > 0) {
            ladders.delete(depth);
            depth--;
            probStack.pop();
            branchTableSeenStack.pop();
            closedBranch = true;
          }
        }
        if (!rest) continue;

        // Ignore the standard npc_findhero guard so unconditional drops below it stay "always".
        if (/^if\s*\(\s*npc_findhero\s*=\s*\^false\s*\)/.test(rest)) {
          const opens = (rest.match(/\{/g) ?? []).length;
          const closes = (rest.match(/\}/g) ?? []).length;
          for (let i = 0; i < opens - closes; i++) {
            depth++;
            probStack.push(undefined);
            branchTableSeenStack.push(new Set());
          }
          continue;
        }

        // Detect random roll assignment: def_int $r = random(128); or $r = random(26);
        const randAssign = /^(?:def_int\s+)?(\$[a-z0-9_]+)\s*=\s*random\(\s*(\d+)\s*\)\s*;/.exec(rest);
        if (randAssign) {
          ladders.set(depth, { varName: randAssign[1]!, denom: Number(randAssign[2]), prev: 0 });
          if (depth === 0) topLevelConditional = true;
          continue;
        }

        // Match if / else if / else branch headers.
        const directProbIf = /^(?:else\s+)?if\s*\(\s*random\(\s*(\d+)\s*\)\s*=\s*0\s*\)\s*(.*)$/.exec(rest);
        const varLtIf = /^(else\s+)?if\s*\(\s*(\$[a-z0-9_]+)\s*<\s*(\d+)\s*\)\s*(.*)$/.exec(rest);
        const bareElse = /^else\s*(.*)$/.exec(rest);
        const otherIf = /^(?:else\s+)?if\s*\(/.exec(rest);

        if (directProbIf || varLtIf || bareElse) {
          let branchProb: DropProb | undefined;
          let tail = '';
          if (directProbIf) {
            branchProb = { weight: 1, denom: Number(directProbIf[1]) };
            tail = directProbIf[2]!;
          } else if (varLtIf) {
            const isElseIf = Boolean(varLtIf[1]);
            const varName = varLtIf[2]!;
            const bound = Number(varLtIf[3]);
            tail = varLtIf[4]!;
            const lad = ladders.get(depth);
            if (lad && lad.varName === varName) {
              const prev = isElseIf || closedBranch ? lad.prev : 0;
              if (bound > prev && bound <= lad.denom) {
                branchProb = { weight: bound - prev, denom: lad.denom };
              }
              lad.prev = bound;
            }
          } else if (bareElse) {
            tail = bareElse[1]!;
            const lad = ladders.get(depth);
            if (lad && lad.prev < lad.denom) {
              branchProb = { weight: lad.denom - lad.prev, denom: lad.denom };
              lad.prev = lad.denom;
            }
          }

          if (depth === 0) topLevelConditional = true;
          if (tail.startsWith('{')) {
            const afterBrace = tail.slice(1).trim();
            depth++;
            probStack.push(branchProb ?? currentProb());
            branchTableSeenStack.push(new Set());
            if (afterBrace) {
              const closeIdx = afterBrace.indexOf('}');
              if (closeIdx >= 0) {
                const inner = afterBrace.slice(0, closeIdx).trim();
                handleObjAdds(inner, currentProb(), false, currentBranchTables());
                ladders.delete(depth);
                depth--;
                probStack.pop();
                branchTableSeenStack.pop();
              } else {
                handleObjAdds(afterBrace, currentProb(), false, currentBranchTables());
              }
            }
          } else if (tail) {
            // Single-line unbraced if/else if/else statement.
            handleObjAdds(tail, branchProb ?? currentProb(), false, new Set());
          }
          continue;
        }

        if (otherIf || /^switch_/.test(rest)) {
          if (depth === 0) topLevelConditional = true;
          const opens = (rest.match(/\{/g) ?? []).length;
          const closes = (rest.match(/\}/g) ?? []).length;
          for (let i = 0; i < opens - closes; i++) {
            depth++;
            probStack.push(undefined);
            branchTableSeenStack.push(new Set());
          }
          continue;
        }

        const isAlwaysHere = depth === 0 && !topLevelConditional;
        handleObjAdds(rest, isAlwaysHere ? undefined : currentProb(), isAlwaysHere, currentBranchTables());

        for (const m of rest.matchAll(/(?:@|gosub\()([a-z0-9_]+)/g)) {
          const procName = m[1]!;
          if (seen.has(procName) || /^npc_death$/.test(procName) || /^trail_check/.test(procName)) continue;
          const sub = procs.get(procName);
          if (!sub) continue;
          seen.add(procName);
          extractFromBody(subject, sub, seen, isAlwaysHere ? undefined : currentProb());
        }

        const opens = (rest.match(/\{/g) ?? []).length;
        const closes = (rest.match(/\}/g) ?? []).length;
        if (opens > closes) {
          for (let i = 0; i < opens - closes; i++) {
            depth++;
            probStack.push(undefined);
            branchTableSeenStack.push(new Set());
          }
        } else if (closes > opens) {
          for (let i = 0; i < closes - opens && depth > 0; i++) {
            ladders.delete(depth);
            depth--;
            probStack.pop();
            branchTableSeenStack.pop();
          }
        }
      }
    };

    for (const t of dropTriggers) {
      extractFromBody(t.subject, t.body, new Set());
    }
    for (const npc of getNpcs().values()) {
      if (npc.deathDrop === 'null') continue;
      const defaultDrop = npc.deathDrop
        ?? (usesDeathDrop.has(npc.debug) || (npc.category && usesDeathDrop.has(`_${npc.category}`)) ? 'bones' : undefined);
      if (!defaultDrop) continue;
      const npcList = byNpc.get(npc.debug) ?? [];
      if (!npcList.some(d => d.itemDebug === defaultDrop)) {
        npcList.unshift({ itemDebug: defaultDrop, qty: '1', minQty: 1, maxQty: 1, note: 'always' });
        byNpc.set(npc.debug, npcList);
      }
      const itemList = byItem.get(defaultDrop) ?? [];
      if (!itemList.some(d => d.npcDebug === npc.debug)) {
        itemList.push({ npcDebug: npc.debug, qty: '1', note: 'always' });
        byItem.set(defaultDrop, itemList);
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
      const edible = o.iops.some(op => op.toLowerCase() === 'eat') || heal !== undefined;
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

  let npcsByCategoryCache: Map<string, NpcEntry[]> | undefined;
  const getNpcsByCategory = () => {
    if (npcsByCategoryCache) return npcsByCategoryCache;
    npcsByCategoryCache = new Map();
    for (const n of getNpcs().values()) {
      if (!n.category) continue;
      let list = npcsByCategoryCache.get(n.category);
      if (!list) { list = []; npcsByCategoryCache.set(n.category, list); }
      list.push(n);
    }
    return npcsByCategoryCache;
  };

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
          const maxHit = Math.max(n.maxHit, magicMax);
          if (maxHit > 0) {
            const modes: string[] = [];
            if (n.meleeMaxHit > 0) modes.push(`melee ${n.meleeMaxHit}`);
            if (n.rangedMaxHit > 0) modes.push(`ranged ${n.rangedMaxHit}`);
            if (magicMax > 0) modes.push(`magic ${magicMax}`);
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
      const matched = [...objs.values()]
        .map(o => ({ o, score: scoreMatch(qNorm, terms, o.normName, o.debug) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score || Number(Boolean(a.o.noted)) - Number(Boolean(b.o.noted)) || a.o.name.localeCompare(b.o.name));

      if (matched.length === 0) return `No rev-289 item found matching "${itemQuery}".`;

      const spawns = getSpawns();
      const drops = getDrops();
      const npcs = getNpcs();
      const sellersByItem = getSellersByItem();
      const npcsByCategory = getNpcsByCategory();

      const lines: string[] = [];
      const top = matched[0]!.score >= 90
        ? matched.filter(m => m.o.normName === matched[0]!.o.normName && !m.o.noted).slice(0, 2)
        : matched.slice(0, 3);
      const selected = top.length > 0 ? top : matched.slice(0, 2);

      for (const { o } of selected) {
        const notedTag = o.noted ? ', noted' : '';
        const alchTag = o.cost >= 500 ? `, high alch ${Math.floor(o.cost * 0.6)} gp` : '';
        lines.push(`=== ${o.name} (id ${o.id ?? '?'}, cost ${o.cost} gp${alchTag}${notedTag}${o.members ? ', members' : ''}) ===`);

        // 1. Shops
        const sellers = sellersByItem.get(o.debug) ?? [];
        if (sellers.length > 0) {
          const sortedSellers = nearPos
            ? [...sellers].sort((a, b) => {
                const da = a.tiles.length ? Math.min(...a.tiles.map(t => tileDistance(t, nearPos))) : Infinity;
                const db = b.tiles.length ? Math.min(...b.tiles.map(t => tileDistance(t, nearPos))) : Infinity;
                return da - db;
              })
            : sellers;
          for (const sel of sortedSellers.slice(0, 5)) {
            const ownerName = sel.shop.owners.map(ow => ow.npcName).join(', ') || sel.shop.inv;
            const loc = formatTilesSummary(sel.tiles, nearPos, 2);
            lines.push(`- Shop: ${sel.shop.title ?? sel.shop.inv} (${ownerName}) — stock ${sel.count}, price ~${o.cost} gp @ ${loc}`);
          }
        } else {
          lines.push('- Shops: none');
        }

        // 2. Ground spawns
        const objTiles = o.id !== undefined ? (spawns.obj.get(o.id) ?? []) : [];
        if (objTiles.length > 0) {
          lines.push(`- Ground spawns (${objTiles.length}): ${formatTilesSummary(objTiles, nearPos, 4)}`);
        } else {
          lines.push('- Ground spawns: none');
        }

        // 3. NPC drops (direct + shared drop tables)
        const rawDrops = drops.byItem.get(o.debug) ?? [];
        const npcDrops: { label: string; tiles: WorldTile[] }[] = [];
        for (const d of rawDrops) {
          if (d.npcDebug.startsWith('_')) {
            const cat = d.npcDebug.slice(1);
            for (const n of npcsByCategory.get(cat) ?? []) {
              const t = n.id !== undefined ? (spawns.npc.get(n.id) ?? []) : [];
              npcDrops.push({ label: `${n.name} (qty ${d.qty}${d.note ? `, ${d.note}` : ''})`, tiles: t });
            }
          } else {
            const n = npcs.get(d.npcDebug);
            const t = n?.id !== undefined ? (spawns.npc.get(n.id) ?? []) : [];
            npcDrops.push({ label: `${n?.name ?? d.npcDebug} (qty ${d.qty}${d.note ? `, ${d.note}` : ''})`, tiles: t });
          }
        }
        if (npcDrops.length > 0) {
          const sortedDrops = nearPos
            ? [...npcDrops].sort((a, b) => {
                const da = a.tiles.length ? Math.min(...a.tiles.map(t => tileDistance(t, nearPos))) : Infinity;
                const db = b.tiles.length ? Math.min(...b.tiles.map(t => tileDistance(t, nearPos))) : Infinity;
                return da - db;
              })
            : npcDrops;
          for (const nd of sortedDrops.slice(0, 6)) {
            const loc = nd.tiles.length ? ` @ ${formatTilesSummary(nd.tiles, nearPos, 2)}` : '';
            lines.push(`- Dropped by: ${nd.label}${loc}`);
          }
          if (sortedDrops.length > 6) lines.push(`  (+${sortedDrops.length - 6} more NPCs)`);
        }

        const sharedSources: string[] = [];
        for (const [kind, itemSet] of drops.sharedTableItems) {
          if (!itemSet.has(o.debug)) continue;
          const matchingNpcs: { n: NpcEntry; tiles: WorldTile[]; rate: number }[] = [];
          const seenNpc = new Set<string>();
          const seenName = new Set<string>();
          for (const [subj, refs] of drops.tablesByNpc) {
            const hit = refs.find(r => r.kind === kind);
            if (!hit) continue;
            const rate = hit.weight && hit.denom ? hit.weight / hit.denom : 0;
            const list = subj.startsWith('_') ? (npcsByCategory.get(subj.slice(1)) ?? []) : [npcs.get(subj)].filter((x): x is NpcEntry => Boolean(x));
            for (const n of list) {
              if (seenNpc.has(n.debug)) continue;
              const tiles = n.id !== undefined ? (spawns.npc.get(n.id) ?? []) : [];
              if (tiles.length === 0) continue;
              seenNpc.add(n.debug);
              matchingNpcs.push({ n, tiles, rate });
            }
          }
          matchingNpcs.sort((a, b) => {
            if (nearPos) {
              const da = Math.min(...a.tiles.map(t => tileDistance(t, nearPos)));
              const db = Math.min(...b.tiles.map(t => tileDistance(t, nearPos)));
              if (da !== db) return da - db;
            }
            return b.rate - a.rate || (a.n.combatLevel ?? 999) - (b.n.combatLevel ?? 999) || a.n.name.localeCompare(b.n.name);
          });
          const distinct = matchingNpcs.filter(x => {
            if (seenName.has(x.n.normName)) return false;
            seenName.add(x.n.normName);
            return true;
          });
          const sample = distinct.slice(0, 5).map(x => `${x.n.name}${x.n.combatLevel ? ` (lvl ${x.n.combatLevel})` : ''}`).join(', ');
          sharedSources.push(`${SHARED_TABLE_SOURCE_LABELS[kind]}${sample ? ` — e.g. ${sample}${distinct.length > 5 ? ` (+${distinct.length - 5} more)` : ''}` : ''}`);
        }
        for (const s of sharedSources) {
          lines.push(`- Shared drop table: ${s}`);
        }
        if (npcDrops.length === 0 && sharedSources.length === 0) {
          lines.push('- Dropped by: none found in drop scripts');
        }
      }

      return clipLines(lines);
    },

    inspectNpc(npcQuery: string, playerCombatLevel?: number): string {
      if (!hasContent) return 'Game data content directory is unavailable.';
      const { qNorm, terms } = queryTerms(npcQuery);
      if (terms.length === 0) return 'Give an NPC name to inspect.';

      const npcs = getNpcs();
      const spawns = getSpawns();
      const drops = getDrops();
      const objs = getObjs();
      const hasSpawns = (n: NpcEntry) => n.id !== undefined && (spawns.npc.get(n.id)?.length ?? 0) > 0;

      const matched = [...npcs.values()]
        .map(n => ({ n, score: scoreMatch(qNorm, terms, n.normName, n.debug) }))
        .filter(x => x.score > 0)
        .sort((a, b) =>
          b.score - a.score
          || Number(hasSpawns(b.n)) - Number(hasSpawns(a.n))
          || (a.n.combatLevel ?? 999) - (b.n.combatLevel ?? 999)
          || a.n.name.localeCompare(b.n.name),
        );

      if (matched.length === 0) return `No rev-289 NPC found matching "${npcQuery}".`;

      const mergeDropsForNpc = (n: NpcEntry) => {
        const rawDrops = [
          ...(drops.byNpc.get(n.debug) ?? []),
          ...(n.category ? (drops.byNpc.get(`_${n.category}`) ?? []) : []),
        ];
        const merged = new Map<string, DropItem>();
        for (const d of rawDrops) {
          const prev = merged.get(d.itemDebug);
          if (!prev) {
            merged.set(d.itemDebug, { ...d });
          } else {
            prev.minQty = Math.min(prev.minQty, d.minQty);
            prev.maxQty = Math.max(prev.maxQty, d.maxQty);
            prev.qty = prev.minQty === prev.maxQty ? String(prev.maxQty) : `${prev.minQty}-${prev.maxQty}`;
            if (d.note === 'always') prev.note = 'always';
            if (d.weight !== undefined && d.denom !== undefined) {
              if (prev.denom === d.denom && prev.weight !== undefined) prev.weight += d.weight;
              else if (prev.denom === undefined) { prev.weight = d.weight; prev.denom = d.denom; }
            }
          }
        }
        const rawTables = [
          ...(drops.tablesByNpc.get(n.debug) ?? []),
          ...(n.category ? (drops.tablesByNpc.get(`_${n.category}`) ?? []) : []),
        ];
        const mergedTables = new Map<DropTableKind, SharedDropTableRef>();
        for (const t of rawTables) {
          const prev = mergedTables.get(t.kind);
          if (!prev) {
            mergedTables.set(t.kind, { ...t });
          } else {
            if (t.multiRoll) prev.multiRoll = true;
            if (t.weight !== undefined && t.denom !== undefined) {
              if (prev.denom === t.denom && prev.weight !== undefined) prev.weight += t.weight;
              else if (prev.denom === undefined) { prev.weight = t.weight; prev.denom = t.denom; }
            }
          }
        }
        return { drops: [...merged.values()], tables: [...mergedTables.values()] };
      };

      const lines: string[] = [];
      for (const { n } of matched.slice(0, 3)) {
        const lvlStr = n.combatLevel !== undefined ? `combat ${n.combatLevel}` : 'non-combat';
        const hpStr = n.hitpoints !== undefined ? `, HP ${n.hitpoints}` : '';
        lines.push(`=== ${n.name} (id ${n.id ?? '?'}, ${n.debug}: ${lvlStr}${hpStr}) ===`);
        lines.push(`- Stats: Atk ${n.attack}, Str ${n.strength}, Def ${n.defence}, Ranged ${n.ranged}, Magic ${n.magic}; attack rate ${n.attackRate} ticks`);

        const magicMax = npcMagicMax(n);
        const maxHit = Math.max(n.maxHit, magicMax);
        if (maxHit > 0) {
          const modes: string[] = [];
          if (n.meleeMaxHit > 0) modes.push(`melee ${n.meleeMaxHit}`);
          if (n.rangedMaxHit > 0) modes.push(`ranged ${n.rangedMaxHit}`);
          if (magicMax > 0) modes.push(`magic ${magicMax}`);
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

        const tiles = n.id !== undefined ? (spawns.npc.get(n.id) ?? []) : [];
        lines.push(`- Spawns (${tiles.length}): ${formatTilesSummary(tiles, undefined, 4)}`);

        const { drops: npcDrops, tables } = mergeDropsForNpc(n);
        const alwaysDrops = npcDrops.filter(d => d.note === 'always');
        const otherDrops = npcDrops.filter(d => d.note !== 'always');

        if (alwaysDrops.length === 0 && tables.length === 0 && otherDrops.length === 0) {
          lines.push('- Notable drops: none recorded');
        } else {
          if (alwaysDrops.length > 0) {
            const formatted = alwaysDrops.map(d => {
              const o = objs.get(d.itemDebug);
              const qtyStr = formatQtyRange(d.minQty, d.maxQty, d.qty);
              const val = o && o.cost >= 100 ? `, ${formatGp(o.cost)} gp` : '';
              return `${displayObjName(o, d.itemDebug)}${qtyStr ? ` ${qtyStr}` : ''} (always${val})`;
            });
            lines.push(`- Always drops: ${formatted.join(', ')}`);
          }
          if (tables.length > 0) {
            const formatted = tables.map(t => {
              const label = SHARED_TABLE_LABELS[t.kind];
              const prob = formatProb(t.weight, t.denom, t.kind.startsWith('clue_'));
              const multi = t.multiRoll ? 'multi' : '';
              const meta = [multi, prob].filter(Boolean).join(', ');
              return meta ? `${label} (${meta})` : label;
            });
            lines.push(`- Drop tables: ${formatted.join(', ')}`);
          }
          if (otherDrops.length > 0) {
            const ranked = otherDrops
              .map(d => ({ d, o: objs.get(d.itemDebug), score: scoreDropValue(d.itemDebug, objs.get(d.itemDebug), d.maxQty, d.weight, d.denom) }))
              .sort((a, b) => b.score - a.score || (b.o?.cost ?? 0) - (a.o?.cost ?? 0) || a.d.itemDebug.localeCompare(b.d.itemDebug));
            const formatted = ranked.slice(0, 15).map(({ d, o }) => {
              const qtyStr = formatQtyRange(d.minQty, d.maxQty, d.qty);
              const tags = formatDropTags(d.itemDebug, o, d.weight, d.denom);
              return `${displayObjName(o, d.itemDebug)}${qtyStr ? ` ${qtyStr}` : ''}${tags.length ? ` (${tags.join(', ')})` : ''}`;
            });
            lines.push(`- Notable drops: ${formatted.join(', ')}${ranked.length > 15 ? ` (+${ranked.length - 15} more)` : ''}`);
          }
        }
      }

      return clipLines(lines);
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
          tags.push(`${formatGp(estValue)} gp / alch ${formatGp(Math.floor(unitCost * 0.6))}`);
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

    npcLootSummary(npcName: string) {
      if (!hasContent || !npcName.trim()) return null;
      const { qNorm, terms } = queryTerms(npcName);
      if (terms.length === 0) return null;
      const npcs = getNpcs();
      const spawns = getSpawns();
      const drops = getDrops();
      const objs = getObjs();
      const hasSpawns = (n: NpcEntry) => n.id !== undefined && (spawns.npc.get(n.id)?.length ?? 0) > 0;
      const best = [...npcs.values()]
        .map(n => ({ n, score: scoreMatch(qNorm, terms, n.normName, n.debug) }))
        .filter(x => x.score >= 80)
        .sort((a, b) =>
          b.score - a.score
          || Number(hasSpawns(b.n)) - Number(hasSpawns(a.n))
          || (a.n.combatLevel ?? 999) - (b.n.combatLevel ?? 999),
        )[0]?.n;
      if (!best) return null;
      const rawDrops = [
        ...(drops.byNpc.get(best.debug) ?? []),
        ...(best.category ? (drops.byNpc.get(`_${best.category}`) ?? []) : []),
      ];
      const rawTables = [
        ...(drops.tablesByNpc.get(best.debug) ?? []),
        ...(best.category ? (drops.tablesByNpc.get(`_${best.category}`) ?? []) : []),
      ];
      if (rawDrops.length === 0 && rawTables.length === 0) return null;

      const merged = new Map<string, DropItem>();
      for (const d of rawDrops) {
        const prev = merged.get(d.itemDebug);
        if (!prev) merged.set(d.itemDebug, { ...d });
        else {
          prev.minQty = Math.min(prev.minQty, d.minQty);
          prev.maxQty = Math.max(prev.maxQty, d.maxQty);
          prev.qty = prev.minQty === prev.maxQty ? String(prev.maxQty) : `${prev.minQty}-${prev.maxQty}`;
          if (d.note === 'always') prev.note = 'always';
        }
      }
      const always = [...merged.values()].filter(d => d.note === 'always');
      const other = [...merged.values()].filter(d => d.note !== 'always');
      const parts: string[] = [];
      if (always.length > 0) parts.push(`Always: ${always.map(d => displayObjName(objs.get(d.itemDebug), d.itemDebug)).join(', ')}`);
      if (rawTables.length > 0) {
        const seenKind = new Set<DropTableKind>();
        const tLabels: string[] = [];
        for (const t of rawTables) {
          if (seenKind.has(t.kind)) continue;
          seenKind.add(t.kind);
          const short = t.kind === 'herb' ? 'Herbs'
            : t.kind === 'jewel' ? 'Gems/Rare'
              : t.kind === 'ultrarare' ? 'RDT'
                : t.kind === 'clue_easy' ? 'Easy clue'
                  : t.kind === 'clue_medium' ? 'Medium clue'
                    : 'Hard clue';
          tLabels.push(short);
        }
        parts.push(`Tables: ${tLabels.join(', ')}`);
      }
      if (other.length > 0) {
        const top = other
          .map(d => ({ d, o: objs.get(d.itemDebug), score: scoreDropValue(d.itemDebug, objs.get(d.itemDebug), d.maxQty, d.weight, d.denom) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 5)
          .map(({ d, o }) => {
            const qtyStr = formatQtyRange(d.minQty, d.maxQty, d.qty);
            return `${displayObjName(o, d.itemDebug)}${qtyStr ? ` ${qtyStr}` : ''}`;
          });
        parts.push(`Notable: ${top.join(', ')}`);
      }
      const line = `Drops for ${best.name}: ${parts.join('; ')}`;
      return line.length > 220 ? `${line.slice(0, 216)}...` : line;
    },
  };
}
