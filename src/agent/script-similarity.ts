// Similarity between saved scripts, and category inference for the script catalog. A new
// script that looks like an old one gets a note, so the AI edits or replaces instead of
// adding a near-duplicate.

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'then', 'from', 'until', 'into', 'near', 'at', 'to', 'of', 'in', 'on', 'a', 'an',
  'it', 'its', 'by', 'or', 'as', 'is', 'be', 'all', 'each', 'when', 'repeat', 'loop', 'args', 'default',
  'timeout', 'minutes', 'mins', 'min', 'script', 'run', 'runs', 'job', 'using', 'use', 'via', 'v2', 'v3',
  'new', 'old', 'timed', 'full', 'inv', 'inventory', 'return', 'const', 'await', 'let', 'true', 'false',
]);

/** Lower-case word tokens of at least 3 letters (or digits), without stop words. */
export function wordTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    // "bench2" is a variant of "bench".
    const raw = word.replace(/(?<=[a-z]{3})\d+$/, '');
    if (raw.length < 3 || STOP_WORDS.has(raw) || /^\d+$/.test(raw)) continue;
    // A light plural stem, so "sharks" matches "shark".
    out.add(raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw);
  }
  return out;
}

/** World coordinates written as `x, z` pairs with 4-digit values (for example 2817, 3443). */
export function coordinates(code: string): { x: number; z: number }[] {
  const out: { x: number; z: number }[] = [];
  for (const m of code.matchAll(/\b([1-4]\d{3})\s*,\s*([1-9]\d{3})\b/g)) {
    out.push({ x: Number(m[1]), z: Number(m[2]) });
    if (out.length >= 200) break;
  }
  return out;
}

/** Words inside string literals and regex literals: NPC, item and object names. */
export function literalNames(code: string): Set<string> {
  const parts: string[] = [];
  for (const m of code.matchAll(/'([^'\n]{2,60})'|"([^"\n]{2,60})"|`([^`\n]{2,60})`|\/\^?([A-Za-z][A-Za-z |()\\-]{1,60})\$?\/[gimsuy]*/g)) {
    parts.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
  }
  return wordTokens(parts.join(' ').replace(/\\[a-z]/gi, ' '));
}

const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): { score: number; shared: string[] } => {
  if (a.size === 0 || b.size === 0) return { score: 0, shared: [] };
  const shared = [...a].filter(x => b.has(x));
  return { score: shared.length / (a.size + b.size - shared.length), shared };
};

export interface ScriptProfile {
  name: string;
  description: string;
  code: string;
}

export interface SimilarScript {
  name: string;
  score: number;
  reasons: string[];
}

const COORD_TOLERANCE = 3;

interface ScriptFeatures {
  name: string;
  nameTokens: Set<string>;
  descTokens: Set<string>;
  uniqueCoords: { x: number; z: number; key: string }[];
  litTokens: Set<string>;
}

function extractFeatures(p: ScriptProfile): ScriptFeatures {
  const seen = new Set<string>();
  const uniqueCoords: { x: number; z: number; key: string }[] = [];
  for (const c of coordinates(p.code)) {
    const key = `${c.x},${c.z}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCoords.push({ x: c.x, z: c.z, key });
  }
  return {
    name: p.name,
    nameTokens: wordTokens(p.name),
    descTokens: wordTokens(p.description),
    uniqueCoords,
    litTokens: literalNames(p.code),
  };
}

function scoreFeatures(a: ScriptFeatures, b: ScriptFeatures): SimilarScript {
  const reasons: string[] = [];
  const nameSim = jaccard(a.nameTokens, b.nameTokens);
  if (nameSim.shared.length > 0) reasons.push(`name shares ${nameSim.shared.slice(0, 4).join(', ')}`);
  const descSim = jaccard(a.descTokens, b.descTokens);
  if (descSim.shared.length >= 2) reasons.push(`description shares ${descSim.shared.slice(0, 4).join(', ')}`);

  const ca = a.uniqueCoords;
  const cb = b.uniqueCoords;
  const uniqueShared: string[] = [];
  if (ca.length > 0 && cb.length > 0) {
    for (const p of ca) {
      if (cb.some(q => Math.abs(p.x - q.x) <= COORD_TOLERANCE && Math.abs(p.z - q.z) <= COORD_TOLERANCE)) {
        uniqueShared.push(p.key);
      }
    }
  }
  const coordScore = ca.length === 0 || cb.length === 0 ? 0 : Math.min(1, uniqueShared.length / Math.min(ca.length, 3));
  if (uniqueShared.length > 0) reasons.push(`same coordinates ${uniqueShared.slice(0, 3).map(c => `(${c.replace(',', ', ')})`).join(' ')}`);

  const litSim = jaccard(a.litTokens, b.litTokens);
  if (litSim.shared.length >= 2) reasons.push(`same names in code: ${litSim.shared.slice(0, 5).join(', ')}`);

  const score = 0.3 * nameSim.score + 0.2 * descSim.score + 0.25 * coordScore + 0.25 * litSim.score;
  return { name: b.name, score: Math.round(score * 100) / 100, reasons };
}

/** Scores how much `a` looks like `b`, from 0 to 1, with readable reasons. */
export function scriptSimilarity(a: ScriptProfile, b: ScriptProfile): SimilarScript {
  return scoreFeatures(extractFeatures(a), extractFeatures(b));
}

export const SIMILARITY_THRESHOLD = 0.3;

/** The existing scripts that look like `candidate`, most similar first (at most `limit`). */
export function findSimilarScripts(candidate: ScriptProfile, existing: readonly ScriptProfile[], limit = 3): SimilarScript[] {
  const candFeatures = extractFeatures(candidate);
  return existing
    .filter(e => e.name !== candidate.name)
    .map(e => scoreFeatures(candFeatures, extractFeatures(e)))
    .filter(s => s.score >= SIMILARITY_THRESHOLD && s.reasons.length > 0)
    .sort((x, y) => y.score - x.score || x.name.localeCompare(y.name))
    .slice(0, limit);
}

export const SCRIPT_CATEGORIES = ['fishing', 'cooking', 'woodcutting', 'mining', 'smithing', 'thieving', 'combat', 'travel', 'banking', 'quest', 'other'] as const;

const CATEGORY_WORDS: [string, RegExp][] = [
  ['quest', /\bquests?\b|tutorial/],
  ['thieving', /thie|pickpocket|steal|stall/],
  ['cooking', /\bcook/],
  ['fishing', /fish|shark|lobster|shrimp|trout|salmon|tuna|harpoon|anchov|swordfish/],
  ['woodcutting', /chop|\blogs?\b|woodcut|\btrees?\b|\boaks?\b|willow|\byews?\b|magic-chop/],
  ['mining', /\bmine\b|mining|\bores?\b|pickaxe/],
  ['smithing', /smelt|smith|\bbars?\b|anvil|furnace/],
  ['combat', /kill|fight|attack|combat|melee|slay|\bmen\b|chicken|goblin|\bcows?\b/],
  ['travel', /walk|travel|teleport|\bgo-to\b|route/],
  ['banking', /\bbank|deposit|withdraw/],
];

/** A catalog category for a script: the saved one when it is a known name, else one inferred from its name and description. */
export function inferCategory(name: string, description: string, saved?: string): string {
  const s = saved?.trim().toLowerCase();
  if (s) return s;
  // The name decides first ("cook-sharks-catherby" is cooking), then the description. A combined
  // script such as "fish and cook" falls into the first category of the list.
  const nameHay = name.replace(/[-_]/g, ' ').toLowerCase();
  for (const [cat, re] of CATEGORY_WORDS) if (re.test(nameHay)) return cat;
  const descHay = description.toLowerCase();
  for (const [cat, re] of CATEGORY_WORDS) if (re.test(descHay)) return cat;
  return 'other';
}
