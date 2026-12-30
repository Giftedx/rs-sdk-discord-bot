// Imports verified rev-289 world knowledge from an rs-sdk-bot checkout into knowledge/world/*.json.
//
// Usage: bun scripts/import-rs-sdk-bot-knowledge.ts <rs-sdk-bot path> [--content <server content dir>] [--out <dir>]
//
// Inputs (all read-only):
// - <rs-sdk-bot>/knowledge/ubermouse/world.json (MIT, Copyright (c) 2025 Lost City; see THIRD_PARTY_NOTICES.md)
// - <rs-sdk-bot>/knowledge/special-crossings.json (MIT, Copyright (c) 2026 N64Jive; see THIRD_PARTY_NOTICES.md)
// - <rs-sdk-bot>/knowledge/{npc-travel,banks,quests,skills,skill-tools}.json (generated from the server content)
// - <rs-sdk-bot>/scripts/generated/quest-*.ts header and step comments (quest step hints only, no code)
// - <content>/scripts/quests/*/scripts/*.rs2 (quest display names from ~quest_journal calls)
// - <content>/scripts/player/interfaces/questlist.if (fallback display names)
//
// The output is deterministic (sorted, no timestamps): run it again after an rs-sdk-bot knowledge rebuild and
// commit the diff. The files hold facts with source references, not game art.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { readMergedObjFiles, walkContentFiles } from '../src/agent/content-parser';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export interface ImportCliArgs {
  botRoot: string;
  contentDir: string;
  outDir: string;
}

export function parseImportArgs(
  args: readonly string[],
  defaultContentDir: string,
  defaultOutDir: string,
): ImportCliArgs | null {
  let botRoot: string | null = null;
  let contentDir = defaultContentDir;
  let outDir = defaultOutDir;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--content') {
      const val = args[i + 1];
      if (!val || val.startsWith('--')) return null;
      contentDir = resolve(val);
      i++;
    } else if (a === '--out') {
      const val = args[i + 1];
      if (!val || val.startsWith('--')) return null;
      outDir = resolve(val);
      i++;
    } else if (a.startsWith('--')) {
      return null;
    } else if (botRoot === null) {
      botRoot = resolve(a);
    } else {
      return null;
    }
  }
  if (!botRoot) return null;
  return { botRoot, contentDir, outDir };
}

export const pretty = (debug: string): string => {
  const s = debug.replace(/^_/, '').replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export function buildItemNameMap(contentDir: string): Map<string, string> {
  const scriptsDir = join(contentDir, 'scripts');
  const objFiles = walkContentFiles(scriptsDir, '.obj');
  const objs = readMergedObjFiles(objFiles);
  const out = new Map<string, string>();
  for (const [debug, cfg] of objs.entries()) {
    if (cfg.name) out.set(debug, cfg.name);
  }
  return out;
}

function disambiguateCollidingItem(debug: string, name: string): string {
  const d = debug.replace(/^_/, '');
  if (/vial$/.test(d) && name === 'Unfinished potion') {
    const base = d.slice(0, -4).replace(/_/g, ' ');
    return `${name} (${base})`;
  }
  if (d.startsWith('unfinished_') && name === 'Unfinished cocktail') {
    const base = d.slice('unfinished_'.length).replace(/_/g, ' ');
    return `${name} (${base})`;
  }
  if (d.startsWith('unstrung_')) {
    return `${name} (unstrung)`;
  }
  const leatherMatch = /^dragon_leather_([a-z]+)$/.exec(d);
  if (leatherMatch && name === 'Dragon leather') {
    return `${name} (${leatherMatch[1]})`;
  }
  const hideMatch = /^([a-z]+)_dragonhide_(body|chaps)$/.exec(d);
  if (hideMatch && /^Dragonhide (?:body|chaps)$/i.test(name)) {
    return `${name} (${hideMatch[1]})`;
  }
  const vambMatch = /^([a-z]+)_dragon_vambraces$/.exec(d);
  if (vambMatch && name === 'Dragon vambraces') {
    return `${name} (${vambMatch[1]})`;
  }
  return name;
}

export function resolveItemName(debug: string, objNames?: ReadonlyMap<string, string>): string {
  const clean = debug.replace(/^_/, '');
  const resolved = objNames?.get(debug) ?? objNames?.get(clean);
  if (resolved) return disambiguateCollidingItem(debug, resolved);
  return pretty(debug);
}

const QUEST_REWARD_OVERRIDES: Record<string, string> = {
  dragon: 'Reward: 2 QP, 18,650 Strength and 18,650 Defence XP.',
  druid: 'Reward: 4 QP, 250 Herblore XP.',
  gobdip: 'Reward: 5 QP, 200 Crafting XP and a gold bar.',
  grandtree: 'Reward: 5 QP, 7,900 Agility, 18,400 Attack and 2,150 Magic XP.',
  tree: 'Reward: 2 QP, 11,450 Attack XP.',
  desertrescue: 'Reward: 2 QP and 2 x 4,650 XP picks.',
};

const HARNESS_SENTENCE_RE = /Benches:|extra:sweep-|packages\/workers\/|sweep-plan\.ts|\broute run\b|\b(?:MM_FROM|UP_FROM|DRUID_FROM|DEMON_FROM|HAUNTED_FROM|GOBDIP_FROM|HM_STAGE)\b/i;

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

export function splitCompleteSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (parenDepth === 0 && (ch === '.' || ch === '!' || ch === '?')) {
      const next = text[i + 1];
      const afterSpace = text[i + 2];
      // Avoid splitting abbreviations like "e.g. " or "T. Hagg".
      if (next === ' ' && afterSpace && /[A-Z]/.test(afterSpace)) {
        const before = text.slice(Math.max(0, i - 3), i + 1);
        if (/\b(?:e\.g|i\.e|T|Mr|Mrs|Dr|St)\.$/.test(before)) continue;
        const piece = text.slice(start, i + 1).trim();
        if (piece) out.push(piece);
        start = i + 2;
      }
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

export function truncateSentences(sentences: readonly string[], maxLen = 700): string[] {
  const out: string[] = [];
  let total = 0;
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    if (!hasBalancedParens(s)) continue;
    const nextLen = total + (out.length > 0 ? 1 : 0) + s.length;
    if (nextLen > maxLen) {
      if (out.length === 0) {
        // Keep complete first sentence if it is reasonable, else trim cleanly at a semicolon boundary.
        out.push(s.endsWith('.') || s.endsWith('!') || s.endsWith('?') ? s : `${s}.`);
      }
      break;
    }
    out.push(s);
    total = nextLen;
  }
  return out;
}

export function normalizeQuestSummary(raw: string, questId?: string, maxLen = 700): string[] {
  let text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return [];
  text = text
    .replace(/ from preset quest_druid(?:\s+or\s+quest_[a-z0-9_]+)? \(beside Kaqemeex,[^)]*\)/, ' (beside Kaqemeex)')
    .replace(/ from preset quest_[a-z0-9_]+(?:\s+or\s+quest_[a-z0-9_]+)? \(([^;)]*)[^)]*\)/g, ' ($1)')
    .replace(/ from preset quest_[a-z0-9_]+(?:\s+or\s+quest_[a-z0-9_]+)?/g, '')
    .replace(/\bReward at 25x:/gi, 'Reward:')
    .replace(/\s*\(stat_advance\s+\d+\s+in tenths[^)]*\)/gi, '')
    .replace(/\s*before 25x\b/gi, '')
    .replace(/\s*at 25x\b/gi, '')
    .replace(/\s*\(MM_FROM=<[^>]+>[^)]*\)/g, '')
    .replace(/\s*\(UP_FROM=<[^>]+>[^)]*\)/g, '');

  const cleaned: string[] = [];
  for (const sentence of splitCompleteSentences(text)) {
    let s = sentence.trim();
    if (!s) continue;
    if (HARNESS_SENTENCE_RE.test(s)) continue;
    if (questId && QUEST_REWARD_OVERRIDES[questId] && /^Reward\b/i.test(s)) {
      s = QUEST_REWARD_OVERRIDES[questId]!;
    }
    // Fix unclosed trailing fragment left by an earlier hard slice.
    if (!hasBalancedParens(s)) continue;
    if (!/[.!?]$/.test(s)) continue;
    cleaned.push(s);
  }
  return truncateSentences(cleaned, maxLen);
}

function main() {
  const repoRoot = resolve(import.meta.dir, '..');
  const parsed = parseImportArgs(
    process.argv.slice(2),
    join(repoRoot, 'vendor', 'rs-sdk', 'server', 'content'),
    join(repoRoot, 'knowledge', 'world'),
  );
  if (!parsed) {
    console.error('usage: bun scripts/import-rs-sdk-bot-knowledge.ts <rs-sdk-bot path> [--content <dir>] [--out <dir>]');
    process.exit(2);
  }
  const { botRoot, contentDir, outDir } = parsed;
  const kDir = join(botRoot, 'knowledge');
  const genDir = join(botRoot, 'scripts', 'generated');
  const itemNames = buildItemNameMap(contentDir);
  const itemLabel = (debug: string): string => resolveItemName(debug, itemNames);

  const readJson = (file: string): Any => JSON.parse(readFileSync(file, 'utf8'));
  const REGENERATE = 'bun scripts/import-rs-sdk-bot-knowledge.ts <rs-sdk-bot path>';

  const world = readJson(join(kDir, 'ubermouse', 'world.json'));
  const WORLD_SOURCE = `rs-sdk-bot knowledge/ubermouse/world.json (UberMouse/rs-sdk wiki/world.json, MIT, Copyright (c) 2025 Lost City; built from LostCity content ${String(world.generatedFrom).slice(0, 8)})`;

  const about = (source: string, extra: Record<string, unknown> = {}) => ({
    generatedBy: 'scripts/import-rs-sdk-bot-knowledge.ts',
    regenerate: REGENERATE,
    source,
    contentRev: 289,
    ...extra,
  });

  // ---------- areas ----------

  interface Rect { x1: number; z1: number; x2: number; z2: number }
  interface Area { id: string; name: string; parent?: string; rects: Rect[]; notes?: string }
  const areas: Area[] = world.areas;
  const areaById = new Map(areas.map(a => [a.id, a]));

  const rectDist = (r: Rect, x: number, z: number): number => {
    const dx = x < r.x1 ? r.x1 - x : x > r.x2 ? x - r.x2 : 0;
    const dz = z < r.z1 ? r.z1 - z : z > r.z2 ? z - r.z2 : 0;
    return Math.hypot(dx, dz);
  };
  const rectArea = (r: Rect): number => (r.x2 - r.x1 + 1) * (r.z2 - r.z1 + 1);

  /** The nearest named sub-area (one with a parent) within maxDist tiles, for sites in a broad region. */
  function nearArea(x: number, z: number, maxDist = 40): string | undefined {
    let best: { name: string; d: number } | undefined;
    for (const a of areas) {
      if (!a.parent) continue;
      // Skip tiny sub-areas such as one bank booth row: the town is the better label.
      const size = Math.max(...a.rects.map(rectArea));
      if (size < 150) continue;
      const d = Math.min(...a.rects.map(r => rectDist(r, x, z)));
      if (d <= maxDist && (!best || d < best.d)) best = { name: a.name, d };
    }
    return best?.name;
  }

  const areaName = (path: string[]): string => {
    const id = path[path.length - 1];
    return (id && areaById.get(id)?.name) ?? id ?? 'unknown';
  };

  // ---------- fishing methods (skill-tools.json) ----------

  const skillTools = readJson(join(kDir, 'skill-tools.json'));
  interface FishMethod { op: string; tool: string[]; bait?: string[]; catches: [string, number][]; src: string }
  const fishBySpot = new Map<string, FishMethod[]>();
  for (const r of skillTools.records as Any[]) {
    if (r.skill !== 'fishing' || !r.option || !Array.isArray(r.catches)) continue;
    const spot = String(r.option.spot).replace(/^_/, '');
    const method: FishMethod = {
      op: r.option.name,
      tool: r.items.filter((i: Any) => i.role === 'tool').flatMap((i: Any) => i.anyOf.map(itemLabel)),
      catches: r.catches.map((c: Any) => [itemLabel(c.item), c.level] as [string, number]),
      src: r.src,
    };
    const bait = r.items.filter((i: Any) => i.role === 'bait').flatMap((i: Any) => i.anyOf.map(itemLabel));
    if (bait.length) method.bait = bait;
    const list = fishBySpot.get(spot) ?? [];
    list.push(method);
    fishBySpot.set(spot, list);
  }

// ---------- sites ----------

const KEEP_KINDS = new Set([
  'bank', 'fishing-spot', 'tree', 'rock', 'range', 'furnace', 'anvil', 'shop', 'altar', 'spinning-wheel',
  'tanner', 'pickpocket', 'stall', 'water-source', 'sand-pit', 'flax', 'pottery-oven', 'pottery-wheel',
  'rc-altar', 'rc-ruins', 'agility-course', 'thieving-chest',
]);

const reqText = (reach: Any): string[][] | undefined => {
  if (!Array.isArray(reach) || reach.length === 0) return undefined;
  if (reach.every((alt: Any) => Array.isArray(alt) && alt.length === 0)) return undefined;
  return reach.map((alt: Any) => (Array.isArray(alt) ? alt.map(String) : []));
};

interface SiteOut {
  kind: string;
  name: string;
  x: number;
  z: number;
  p: number;
  area: string;
  near?: string;
  f2p: boolean;
  wild: number;
  what: Record<string, number>;
  req?: string[][];
  fish?: FishMethod[];
  id: string;
}

const sitesOut: SiteOut[] = [];
const treeGroups = new Map<string, SiteOut>();
const treeBest = new Map<string, number>();
for (const s of world.sites as Any[]) {
  if (!KEEP_KINDS.has(s.kind)) continue;
  const stand = s.stand ?? s.centre;
  const area = areaName(s.areaPath);
  const top = areaById.get(s.areaPath[s.areaPath.length - 1]);
  const near = top && !top.parent ? nearArea(stand.x, stand.z) : undefined;
  const base: SiteOut = {
    kind: s.kind,
    name: '',
    x: stand.x,
    z: stand.z,
    p: stand.level ?? 0,
    area,
    ...(near && near !== area ? { near } : {}),
    f2p: Boolean(s.f2p),
    wild: s.wildernessLevel ?? 0,
    what: { ...s.counts },
    id: s.id,
  };
  const req = reqText(s.reach);
  if (req) base.req = req;
  const where = base.near ? `${area} (near ${base.near})` : area;

  if (s.kind === 'tree') {
    // One entry per area and tree type, at the stand of the cluster with the most trees of that type.
    for (const [type, count] of Object.entries(s.counts as Record<string, number>)) {
      if (type === 'burnt') continue;
      const key = `${s.areaPath.join('/')}|${base.near ?? ''}|${type}`;
      const prev = treeGroups.get(key);
      if (!prev) {
        treeGroups.set(key, { ...base, name: `${pretty(type)} trees, ${where}`, what: { [type]: count }, id: `${s.id}#${type}` });
        treeBest.set(key, count);
      } else {
        prev.what[type] = (prev.what[type] ?? 0) + count;
        if (count > (treeBest.get(key) ?? 0)) {
          treeBest.set(key, count);
          Object.assign(prev, { x: base.x, z: base.z, p: base.p, f2p: base.f2p, wild: base.wild, id: `${s.id}#${type}` });
        }
      }
    }
    continue;
  }
  if (s.kind === 'fishing-spot') {
    const spotTypes = Object.keys(s.counts).filter(k => fishBySpot.has(k));
    const methods = spotTypes.flatMap(k => fishBySpot.get(k)!);
    if (methods.length) base.fish = methods;
    const ops = spotTypes.map(k => fishBySpot.get(k)!.map(m => m.op).join('/')).join(' + ');
    base.name = `Fishing spot${ops ? ` ${ops}` : ''}, ${where}`;
  } else {
    const kindLabel = s.kind.replace(/-/g, ' ');
    base.name = `${kindLabel.charAt(0).toUpperCase()}${kindLabel.slice(1)}, ${where}`;
  }
  sitesOut.push(base);
}
sitesOut.push(...treeGroups.values());
sitesOut.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));

// ---------- NPC spawns ----------

const npcNames = new Map<string, string>();
for (const f of world.features as Any[]) {
  if (f.source === 'npc' && f.config && f.name && !npcNames.has(f.config)) npcNames.set(f.config, f.name);
}
const npcs: Record<string, [number, number, number, number, number][]> = {};
for (const sp of world.npcSpawns as Any[]) {
  const name = npcNames.get(sp.config) ?? pretty(sp.config);
  if (/^(null|fishing spot)$/i.test(name)) continue;
  const key = name.toLowerCase();
  const c = sp.centre;
  (npcs[key] ??= []).push([c.x, c.z, c.level ?? 0, sp.count ?? 1, sp.f2p ? 1 : 0]);
}
const npcsSorted: typeof npcs = {};
for (const k of Object.keys(npcs).sort()) {
  npcsSorted[k] = npcs[k]!.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

// ---------- banks ----------

const banksFile: Any[] = readJson(join(kDir, 'banks.json'));
const banksOut = sitesOut
  .filter(s => s.kind === 'bank')
  .map(s => {
    const id = s.id.replace(/^bank:/, '').replace(/:\d+$/, '');
    const extra = banksFile.find(b => b.site === s.id);
    const req = reqText(extra?.requires) ?? s.req;
    return {
      name: areaById.get(id)?.name ?? s.area,
      x: s.x,
      z: s.z,
      p: s.p,
      f2p: s.f2p,
      ...(req ? { req } : {}),
      id: s.id,
    };
  })
  .filter(b => !/tutorial/i.test(b.id))
  .sort((a, b) => a.name.localeCompare(b.name));

// ---------- area anchors ----------

const areasOut = areas.map(a => {
  const inArea = (s: SiteOut) => s.p === 0 && s.wild === 0 && a.rects.some(r => rectDist(r, s.x, s.z) === 0);
  const largest = [...a.rects].sort((r1, r2) => rectArea(r2) - rectArea(r1))[0]!;
  const cx = Math.round((largest.x1 + largest.x2) / 2);
  const cz = Math.round((largest.z1 + largest.z2) / 2);
  const banks = sitesOut.filter(s => s.kind === 'bank' && !s.req && inArea(s));
  const others = sitesOut.filter(s => s.kind !== 'bank' && s.kind !== 'tree' && !s.req && inArea(s));
  const pick = (list: SiteOut[]) => [...list].sort((s1, s2) => Math.hypot(s1.x - cx, s1.z - cz) - Math.hypot(s2.x - cx, s2.z - cz))[0];
  const anchorSite = pick(banks) ?? pick(others);
  const anchor = anchorSite
    ? { x: anchorSite.x, z: anchorSite.z, from: anchorSite.id }
    : { x: cx, z: cz, from: 'rect-centre' };
  return {
    id: a.id,
    name: a.name,
    ...(a.parent ? { parent: a.parent } : {}),
    rects: a.rects.map(r => [r.x1, r.z1, r.x2, r.z2]),
    anchor,
  };
}).sort((a, b) => a.id.localeCompare(b.id));

// ---------- crossings ----------

const special = readJson(join(kDir, 'special-crossings.json'));
const tollGates = (world.gates as Any[])
  .filter(g => /toll/.test(String(g.loc)))
  .map(g => ({ loc: g.loc, x: g.tile.x, z: g.tile.z, p: g.tile.level ?? 0, requires: g.requires, notes: g.notes, src: g.source }));
const crossingsOut = {
  _about: about(`${special.source}; toll gate rows from ${WORLD_SOURCE}`, { licence: 'MIT (see THIRD_PARTY_NOTICES.md)', note: special.note }),
  crossings: special.crossings.map((c: Any) => {
    // Dropping a prerequisite can turn a useful hint into a loop of failed attempts.
    if (c.item && (!c.item.item || !Number.isInteger(c.item.count) || c.item.count < 1)) throw new Error('Invalid crossing item for ' + c.label);
    if (c.reopen !== undefined && typeof c.reopen !== 'boolean') throw new Error('Invalid reopen flag for ' + c.label);
    return { ...c, src: special.source.split(' (')[0] };
  }),
  tollGates,
};

// ---------- travel ----------

const travel = readJson(join(kDir, 'npc-travel.json'));
const reqLabel = (q: Any): string => {
  if (typeof q === 'string') return q;
  if (q && typeof q === 'object') {
    if (q.varp) return `${q.varp} ${q.op ?? '='} ${q.constant ?? q.value}`;
    if (q.skill) return `${q.skill} ${q.level ?? ''}`.trim();
    if (q.text) return String(q.text);
  }
  return JSON.stringify(q);
};
const travelOut = {
  _about: about('rs-sdk-bot knowledge/npc-travel.json (generated from the rev-289 server content; src is content path:line)', { absent: travel.absent?.kinds }),
  trips: (travel.records as Any[]).map(r => {
    const notes = (r.notes ?? []).map((n: string) => (n.length > 240 ? `${n.slice(0, 237)}...` : n));
    return {
      id: r.id,
      kind: r.kind,
      to: r.destination,
      npc: r.npc?.name,
      op: r.op?.label,
      options: (r.options ?? []).map((o: Any) => o.text),
      from: (r.from ?? []).map((f: Any) => ({ x: f.x, z: f.z, p: f.level ?? 0 })),
      dest: r.to ? { x: r.to.x, z: r.to.z, p: r.to.level ?? 0 } : undefined,
      ...(r.fare?.coins ? { fare: r.fare.coins } : {}),
      ...((r.items ?? []).length ? { items: r.items.map((i: Any) => i.name ?? i.item ?? String(i)) } : {}),
      ...((r.requires ?? []).length ? { req: r.requires.map(reqLabel) } : {}),
      ...(notes.length ? { notes } : {}),
      src: r.op?.trigger ?? r.npc?.src,
    };
  }),
};

// ---------- quests ----------

function questNames(): Map<string, string> {
  const out = new Map<string, string>();
  const qdir = join(contentDir, 'scripts', 'quests');
  if (!existsSync(qdir)) return out;
  for (const folder of readdirSync(qdir).sort()) {
    const sdir = join(qdir, folder, 'scripts');
    if (!existsSync(sdir)) continue;
    for (const f of readdirSync(sdir).filter(n => n.endsWith('.rs2')).sort()) {
      const m = /~quest_journal\("([^"]+)"/.exec(readFileSync(join(sdir, f), 'utf8'));
      if (m) { out.set(folder, m[1]!); break; }
    }
  }
  return out;
}
const names = questNames();
const questTabNames = new Map<string, string>();
const questTab = join(contentDir, 'scripts/player/interfaces/questlist.if');
if (existsSync(questTab)) {
  for (const block of readFileSync(questTab, 'utf8').split(/^\[/m)) {
    const title = block.match(/^text=(.+)$/m)?.[1];
    if (title) questTabNames.set(block.split(']')[0]!, title);
  }
}

interface QuestHints { name?: string; file: string; summary: string[]; steps: string[]; tiles: Record<string, [number, number]>; itemIds?: Record<string, number[]> }
function questHints(): Map<string, QuestHints> {
  const out = new Map<string, QuestHints>();
  if (!existsSync(genDir)) return out;
  const files = readdirSync(genDir)
    .filter(f => /^quest-[a-z0-9]+\.ts$/.test(f) && f !== 'quest-lib.ts')
    .sort();
  for (const f of files) {
    const text = readFileSync(join(genDir, f), 'utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const summary: string[] = [];
    for (const line of lines) {
      if (!line.startsWith('//')) break;
      summary.push(line.replace(/^\/\/\s?/, ''));
    }
    // The arena run uses a range ("10-11.") and an unnumbered exit. Keep its route
    // together and use the west entrance that worked on the live server.
    const steps: string[] = [];
    const isArena = f === 'quest-arena.ts';
    const isSeaSlug = f === 'quest-seaslug.ts';
    if (isSeaSlug) {
      // Only two comments in this route have step numbers.
      steps.push(
        '1. Buy one swamp paste at the Port Khazard general store. Tell Caroline "I suppose so".',
        '2. Talk to Holgart twice. Give him the paste and agree to sail to the platform.',
        '3. Take damp sticks at (2784,3289). Open the door at (2765,3287). Take broken glass at (2765,3289). Use it on the sticks.',
        '4. Climb the ladder at (2784,3286). From (2764,3286), shout across wall 2519 to Kennith. Go downstairs.',
        '5. Sail with Holgart to the island. Talk to Kent at (2793,3321). Wait through the pause. Finish the dialogue and sail back.',
        '6. Get an unlit torch from Bailey at (2763,3276). Only then rub the dry sticks until the torch lights (594).',
        '7. Climb the ladder. Shout across the wall again. Kick loose panel 2518. Shout a third time.',
        '8. From (2769,3289), rotate crane 2520. Check that the game reports lowering Kennith. Go downstairs.',
        '9. Return to shore with Holgart. Talk to Caroline for the reward.'
      );
    } else if (isArena) {
      steps.push(
        '1. Ask Lady Servil "Can I help you?"',
        '2. Open the chest from the north. Search it. Wear the Khazard helmet and armour.',
        '3. In disguise, open the west door from (2584,3141) with a guard nearby. '
        + 'Continue past the locked door message. Check that you cross to (2585,3141). '
        + 'Go east through (2609,3143). Talk to guard 254 until he mentions Khali brew.',
        '4. Leave through the west door. Buy Khali brew from the Khazard barman.',
        '5. Return through the west door. Give the brew to guard 254 for the cell keys.',
        "6. Open the door at (2616,3147). Walk north along x=2617. Use the keys on Jeremy's cell door at (2617,3167).",
        '7. Defeat the Khazard ogre. Continue the dialogue with General Khazard until you reach the cells.',
        '8. In the cells, stop the combat loop. Talk to Hengrad until the guard takes you to the arena.',
        '9. Defeat the Khazard scorpion. Then defeat Bouncer. If a cage stays shut, talk to Jeremy. '
        + 'Stop the combat loop when the General speaks.',
        '10. Finish the dialogue with General Khazard to free the Servils. You can leave without defeating the General.',
        '11. Leave through ARENA_DOOR. Go east through (2613,3150). Follow x=2617 north to DOOR_N. '
        + 'Open it from inside. Return to Lady Servil for the reward.'
      );
    }
    // A step comment is "// 2. ..." plus the comment lines that continue it.
    for (let i = 0; !isArena && !isSeaSlug && i < lines.length; i++) {
      if (!/^\s*\/\/\s*\d+[a-z]?\.\s/.test(lines[i]!)) continue;
      let step = lines[i]!.trim().replace(/^\/\/\s*/, '');
      for (let j = i + 1; j < lines.length && /^\s*\/\/\s*(?!\d+[a-z]?\.\s)/.test(lines[j]!); j++) {
        step += ` ${lines[j]!.trim().replace(/^\/\/\s*/, '')}`;
      }
      // Omit private examples of a resumed run from the public step text.
      step = step.replace(/ \(e\.g\. [^)]+ live resume\)/g, '');
      if (f === 'quest-cog.ts' && step.startsWith('2. ')) {
        steps.push('2. Descend the tower ladder. Wear Ice Gloves to pick up the hot black cog, then use the black spindle by the ladder. The SDK has no useItemOnGroundItem for pouring water on the cog.');
      } else if (f === 'quest-elena.ts' && step.startsWith('1. ')) {
        steps.push('1. Open the house door (2570,3333) before talking to Edmond. Choose "What\'s happened to her?", then "Can I help find her?" (edmond.rs2).');
      } else if (f === 'quest-elena.ts' && step.startsWith('4. ')) {
        steps.push('4. Pour up to four buckets on the mud patch. Stop when soft, then dig into the sewer (mud_patch.rs2).');
      } else if (f === 'quest-elena.ts' && step.startsWith('10. ')) {
        steps.push('10. Clerk: "I need permission to enter a plague house.", "This is urgent though!" Keep Bravek within 7 tiles. If the clerk says "Bravek will see you now", continue to Bravek: "This is really important though!", "Do you know what is in the cure?" (clerk.rs2, bravek.rs2).');
      } else if (f === 'quest-blackknight.ts' && step.startsWith('3. ')) {
        steps.push(step);
        steps.push(
          "4. From the entrance push the wall from (3016,3516). "
          + "Climb up at (3015,3519), up at (3016,3519), then down at (3017,3516). "
          + "Open the level 1 doors at (3019,3515) and (3021,3515). Climb up at (3023,3513), then down at (3025,3513). "
          + "Cross the sturdy door (3025,3511) west. Climb down at (3021,3510) into the ground-floor grill corridor. "
          + "Listen at (3025,3507)."
        );
      } else if (f === 'quest-blackknight.ts' && step.startsWith('6. ')) {
        steps.push(
          "6. To leave the grill corridor, climb up at (3021,3510). Cross the sturdy door (3025,3511) east. "
          + "Check x >= 3026 before continuing. "
          + "Climb up at (3025,3513) to level 2, then down at (3023,3513) to level 1. "
          + "Pass the two level 1 doors as needed. "
          + "Climb up at (3017,3516), down at (3016,3519), then down at (3015,3519). "
          + "Push the wall (3016,3517) south into the entrance room. "
          + "To leave the fortress, use the guards' door south at (3016,3514). "
          + "For the cabbage hole, go east through the banquet hall door (3020,3515) and choose \"I don't care. "
          + "I'm going in anyway.\""
        );
      } else if (f === 'quest-ball.ts' && step.startsWith('7. ')) {
        steps.push(
          '7. The experiment alone does not finish the quest. After all four forms, open the shed normally. '
          + 'Pick up Ball 2407. Run back via (2933,3460) to (2901,3460), using short direct runs between hedges. '
          + 'Avoid the witch. Check for the Ball after leaving through the house. Give it to the boy at (2928,3456) and wait for Quest complete!'
        );
      } else if (f === 'quest-death.ts' && step.startsWith('4. ')) {
        steps.push(
          '4. Read the combination. Use each stone ball on its tile. Check IDs because all five names match. '
          + 'Blue 3110 (2894,3562), yellow 3111 (2895,3562), red 3109 (2894,3563), purple 3112 (2895,3563), green 3113 (2895,3564). '
          + 'Wait for the equipment room unlock message.'
        );
      } else if (f === 'quest-death.ts' && step.startsWith('5. ')) {
        steps.push(
          '5. Ask Saba about another way up Death Plateau. Continue until you ask where the sherpa lives. '
          + 'Stand at (2823,3555). Knock on door 3745 at (2822,3555). Continue past "No milk today" through the automatic '
          + '"I\'m not the milkman" reply. If the dialogue ends early, finish the conversation with Saba. Wait until x <= 2822.'
        );
      } else if (f === 'quest-death.ts' && step.startsWith('7. ')) {
        steps.push(
          '7. Bring 10 bread, 10 cooked trout and the spiked boots to Tenzing. Get his map. Cross the back door and stile. '
          + 'Scout via (2817,3586), (2830,3595), (2843,3606), (2864,3609) until the game reports no trolls on the secret path. '
          + 'Return over the stile through the hut.'
        );
      } else if (f === 'quest-totem.ts' && step.startsWith('1. ')) {
        steps.push(step.replace('1. ', '1. Sail with Captain Barnaby (2679,3275) to Brimhaven. '));
      } else if (f === 'quest-totem.ts' && step.startsWith('2. ')) {
        steps.push(
          '2. Return with the customs officer (2772,3231). '
          + 'Search crate 2707 at (2650,3273). Use the label on crate 2708 at (2650,3271). Ask the RPDT employee when they will deliver it.'
        );
      } else if (f === 'quest-totem.ts' && step.startsWith('4. ')) {
        steps.push(
          '4. Open the crate room door at (2636,3323). Open the lock at (2634,3323). Set K U R T from A A A A. '
          + 'Click component 765 ten times, 766 six times, 768 nine times and 770 seven times. Submit with 774.'
        );
      } else if (f === 'quest-biohazard.ts' && step.startsWith('7. ')) {
        steps.push(
          "7. Nurse's cupboard gives doctors' gown (doors.rs2). Upstairs sick mourner dies with key; unlock gate, search crate for distillator (7). Hut door loc_1530 at (2519,3275, maps/m39_51.jm2)."
        );
      } else if (f === 'quest-biohazard.ts' && step.startsWith('9. ')) {
        steps.push(
          '9. Walk to Rimmington (teleport destroys sample). Chemist door (2932,3213): "It\'s ok, I\'m Elena\'s friend.", "I just need some touch paper for a guy called Guidor." (12). '
          + 'Give boys (2933,3218): Chancy -> Liquid honey, DeVinci -> Ethenea, Hops -> Sulphuric broline.'
        );
      } else if (f === 'quest-biohazard.ts' && step.startsWith('10. ')) {
        steps.push(
          '10. Varrock east gate (3264,3405): guard confiscates carried vials (sample/touch paper pass). Collect vials at Dancing Donkey Inn (3271,3390). '
          + 'Wrong vial ruins it and locks dialogue: ask Elena "I\'m afraid I\'ve lost some of the stuff that you gave me..." (elena.rs2:31). '
          + 'Wear priest gown/robe past Guidor\'s wife (3282,3382); Guidor (3285,3381, 14).'
        );
      } else {
        if (step.length > 800) {
          const safe = truncateSentences(splitCompleteSentences(step), 800).join(' ');
          steps.push(safe || step.slice(0, 797).replace(/\s+\S*$/, ''));
        } else {
          steps.push(step);
        }
      }
    }
    // This route uses stage guards rather than numbered comments.
    if (f === 'quest-fenk.ts') {
      steps.push(
        '1. At (3551,3550) interview with Dr Fenkenstrain. Choose braindead and grave-digging.',
        '2. Search the upstairs bookcases at (3542,3558) and (3555,3558). Choose Joy of Gravedigging and Maggot Avoidance. Join the amulets.',
        '3. Dig at (3608,3491) with a spade. Use the star amulet on the memorial at (3578,3527). Defeat an experiment for the mausoleum key. Unlock the west door, climb out and dig the three graves near (3504,3577).',
        '4. Buy a brain at the Canifis inn (3492,3474) and put it in the head. Hand the body parts to the doctor. Bring thread for the stitches.',
        '5. Ask the gardener for the shed key. Take the brush from the cupboard and extend it with three canes. Sweep the upstairs west chimney at (3544,3555).',
        '6. Cast a conductor at a furnace using the mould and a silver bar. Take the balcony ladder and repair the conductor at (3548,3536).',
        '7. Get the tower key from the doctor. Talk to the monster upstairs, return and pickpocket the Ring of Charos from the doctor.',
      );
    }
    const tiles: Record<string, [number, number]> = {};
    for (const m of text.matchAll(/const ([A-Z][A-Z0-9_]*)\s*=\s*\{\s*(?:id:\s*\d+,\s*)?x:\s*(\d+),\s*z:\s*(\d+)/g)) {
      tiles[m[1]!] = [Number(m[2]), Number(m[3])];
    }
    const itemIds: Record<string, number[]> = {};
    for (const m of text.matchAll(/const ([A-Z][A-Z0-9_]*)\s*=\s*\[([\d,\s]+)\]/g)) {
      itemIds[m[1]!] = m[2]!.split(',').map(s => Number(s.trim())).filter(Number.isFinite);
    }
    const folder = /preset (quest_[a-z0-9_]+)/.exec(summary.join(' '))?.[1] ?? `quest_${basename(f, '.ts').slice(6)}`;
    const questId = folder.replace(/^quest_/, '');
    const summaryText = summary.join(' ');
    out.set(folder, {
      // A test note can come before the name in the comment: "MEASURED: ... section 1n. Sea Slug from preset".
      name: /^(?:MEASURED: .*\. )?(.+?) from preset /.exec(summary.join(' '))?.[1],
      file: `scripts/generated/${f}`,
      summary: f === 'quest-elena.ts'
        ? [
          'Start at Edmond’s house. Get dwellberries through the loose railing at McGrubor’s Wood.',
          'Before entering West Ardougne, collect snape grass 231 from the ground at (2906,3297), (2907,3295) or (2917,3274). Skip the locked druid tower. Buy chocolate from Wydin (3014,3204). Use a pestle and mortar on the bar and an empty bucket on a cow (m45_51.jm2, cakes.rs2, cow_milking.rs2).',
          'If already in West Ardougne, open and descend the manhole (2529,3303), then climb the mud pile (2561,9738). Return via the garden dig and sewer pipe with the mask on. The wall doors are not the route.',
        ]
        : f === 'quest-hero.ts' || f === 'quest-legends.ts'
        ? []
        : isSeaSlug
        ? ['Requires Firemaking 30. Light the torch after the island trip. Sailing puts it out.']
        : isArena
        ? ['Start beside Lady Servil. Wear both pieces of the Khazard disguise. Use Protect from Melee in the arena.']
        : normalizeQuestSummary(summaryText, questId, 700),
      steps,
      tiles,
      ...(Object.keys(itemIds).length ? { itemIds } : {}),
    });
  }
  return out;
}
const hints = questHints();
const questsFile: Any[] = readJson(join(kDir, 'quests.json'));
if (!questsFile.some(q => q.varp === 'fenk_quest')) {
  throw new Error('Use an rs-sdk-bot knowledge export that includes Creature of Fenkenstrain.');
}
const questsOut = {
  _about: about('rs-sdk-bot knowledge/quests.json (varps, quest points, XP from server content) + scripts/generated/quest-*.ts (route hints); names from the server quest journals', {
    note: 'hints.steps describe scripted routes. Tiles are [x, z] and can be stand tiles or interaction targets.',
  }),
  quests: questsFile
    .map(q => {
      const h = hints.get(q.folder);
      const hintName = h?.name;
      const id = q.folder.replace(/^quest_/, '');
      // fenk_castle.rs2 opens a letter ("Rologarric,") before fenk_journal.rs2 in file order.
      const title = id === 'fenk' ? 'Creature of Fenkenstrain' : names.get(q.folder) ?? hintName;
      return {
        id,
        name: title ?? questTabNames.get(id) ?? id,
        ...(!title && questTabNames.has(id) ? { alias: id } : {}),
        ...(hintName && names.get(q.folder) && hintName !== names.get(q.folder) ? { alias: hintName } : {}),
        varp: q.varp,
        complete: q.complete,
        qp: q.questPoints,
        // The source misses Sea Slug: caroline.rs2:45 gives the XP outside the completion script.
        xp: (id === 'seaslug' && !q.xp?.length ? [{ skill: 'fishing', xp: 7175 }] : q.xp ?? []).map((x: Any) => ({ skill: x.skill, xp: x.xp })),
        src: q.src,
        ...(h ? { hints: { ...h, name: undefined } } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name)),
};

// ---------- skills ----------

const skillsFile: Any[] = readJson(join(kDir, 'skills.json'));
const skillsOut = {
  _about: about('rs-sdk-bot knowledge/skills.json (skill dbtables) + knowledge/skill-tools.json (fishing spot options); src is content path:line', {
    note: 'xp is whole XP per action. Fishing rows list the spot option, tool and catches; the level is the catch level.',
  }),
  actions: [
    ...skillsFile.map(s => ({
      skill: s.skill,
      level: s.level,
      xp: s.xp,
      in: (s.inputs ?? []).map(itemLabel),
      out: (s.outputs ?? []).map(itemLabel),
      ...(s.at?.locs?.length ? { at: s.at.locs.slice(0, 6) } : {}),
      src: s.src?.level ?? s.src?.row,
    })),
    ...[...fishBySpot.entries()].flatMap(([spot, methods]) => methods.flatMap(m => m.catches.map(([item, level]) => ({
      skill: 'fishing',
      level,
      xp: null as number | null,
      in: m.bait ?? [],
      out: [item],
      tool: m.tool,
      spot: `${spot} (${m.op})`,
      src: m.src,
    })))),
  ].sort((a, b) => a.skill.localeCompare(b.skill) || a.level - b.level || a.out.join().localeCompare(b.out.join())),
};

// ---------- write ----------

mkdirSync(outDir, { recursive: true });
const write = (name: string, data: unknown) => {
  const text = `${JSON.stringify(data)}\n`;
  writeFileSync(join(outDir, name), text);
  console.log(`${name}: ${(text.length / 1024).toFixed(1)} KB`);
  return text.length;
};
let total = 0;
total += write('sites.json', { _about: about(WORLD_SOURCE, { licence: 'MIT (see THIRD_PARTY_NOTICES.md)', note: 'Filtered sites: x/z/p is the stand tile; trees are one row per area and tree type; what holds feature counts; req lists alternative requirement sets.' }), sites: sitesOut });
total += write('npcs.json', { _about: about(WORLD_SOURCE, { licence: 'MIT (see THIRD_PARTY_NOTICES.md)', note: 'NPC spawn clusters by lower-case name: [x, z, plane, count, f2p 1/0].' }), npcs: npcsSorted });
total += write('areas.json', { _about: about(WORLD_SOURCE, { licence: 'MIT (see THIRD_PARTY_NOTICES.md)', note: 'Named areas: rects are [x1, z1, x2, z2]; anchor is a walkable stand tile (a bank or site in the area, else the rect centre).' }), areas: areasOut });
total += write('banks.json', { _about: about(`${WORLD_SOURCE} + rs-sdk-bot knowledge/banks.json requirements`, { licence: 'MIT (see THIRD_PARTY_NOTICES.md)' }), banks: banksOut });
total += write('crossings.json', crossingsOut);
total += write('travel.json', travelOut);
total += write('quests.json', questsOut);
  total += write('skills.json', skillsOut);
  console.log(`total: ${(total / 1024).toFixed(1)} KB in ${outDir}`);
}

if (import.meta.main) {
  main();
}
