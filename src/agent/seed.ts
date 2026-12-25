// Seed scripts: saved scripts that ship with the bot (seed/*.ts, store format: the first line
// is "// description", the rest is the body of an async function with bot and sdk).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writeAtomic } from '../shared/runtime';
import { formatScriptDescription, SCRIPT_NAME, type SaveScriptMeta } from './store';

export interface SeedStore {
  listScripts(): { name: string }[];
  saveScript(name: string, description: string, body: string, meta?: SaveScriptMeta): void;
}

export interface SeedScript { name: string; description: string; body: string; }

const SEED_META: Record<string, Omit<SaveScriptMeta, 'origin'>> = {
  'skip-tutorial': { category: 'starter', tags: ['tutorial', 'new-account'], argsDoc: 'none' },
  'walk-to': {
    category: 'travel',
    tags: ['walk', 'navigation', 'safe'],
    argsDoc: '{ place: string } or { x: number, z: number }, optional tolerance (0 for exact)',
  },
  'bank-deposit-all': {
    category: 'banking',
    tags: ['bank', 'deposit', 'inventory'],
    argsDoc: '{ bank?: string, keep?: string | RegExp | string[], replaceKeep?: boolean, depositFood?: boolean }',
  },
  'restock-tools': {
    category: 'shopping',
    tags: ['tools', 'shop', 'axe', 'pickaxe', 'net'],
    argsDoc: '{ tools?: string | string[] } (axe, pickaxe, small fishing net, hammer, tinderbox)',
  },
  'chop-and-bank': { category: 'woodcutting', tags: ['woodcutting', 'logs', 'bank'], argsDoc: 'none' },
  'fish-and-cook': { category: 'fishing', tags: ['fishing', 'cooking', 'food', 'shrimps'], argsDoc: 'none' },
  'mine-and-bank': { category: 'mining', tags: ['mining', 'ore', 'bank'], argsDoc: 'none' },
  'smelt-and-smith': {
    category: 'smithing',
    tags: ['smithing', 'smelting', 'bars', 'bronze'],
    argsDoc: '{ product?: string } (e.g. "bronze dagger", "bronze sword")',
  },
  'kill-chickens': { category: 'combat', tags: ['combat', 'feathers', 'chickens'], argsDoc: 'none' },
};

export function parseSeed(name: string, text: string): SeedScript {
  const nl = text.indexOf('\n');
  const first = nl < 0 ? text : text.slice(0, nl);
  if (!first.startsWith('//')) throw new Error(`seed ${name}: the first line must be "// description"`);
  return { name, description: first.slice(2).trim(), body: nl < 0 ? '' : text.slice(nl + 1) };
}

export function readSeedSource(seedDir: string, name: string): string | null {
  if (!SCRIPT_NAME.test(name) || !existsSync(seedDir)) return null;
  const file = join(seedDir, `${name}.ts`);
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

export function readSeeds(seedDir: string): SeedScript[] {
  if (!existsSync(seedDir)) return [];
  return readdirSync(seedDir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.ts'))
    .map(e => basename(e.name, '.ts'))
    .sort()
    .filter(name => SCRIPT_NAME.test(name))
    .map(name => parseSeed(name, readFileSync(join(seedDir, `${name}.ts`), 'utf8').replace(/\r\n/g, '\n')));
}

// The hashes of the seed versions that seedStore wrote, by name. With them, a later version of a
// seed replaces the stored script only while the AI or the owner did not change it.
export interface SeedRecord {
  get(name: string): string | undefined;
  set(name: string, hash: string): void;
}

const hashOf = (text: string) => new Bun.CryptoHasher('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

// The seed versions of November 2026 that seedStore wrote before it kept a record. A stored script with one
// of these hashes is a seed that nobody changed.
const SHIPPED_BEFORE_RECORD = new Set([
  '8e88df752bec9e84fce3dff5f20b4b9a392cdacaa28ef437a1beef2e2ab36675', // chop-and-bank
  '83537a855adf2fa2565e3fbcce306ee1b14b98a62f4be1740ce9d69ab75af722', // fish-and-cook
  'd00fbc871f15d57437bc050f7c39fa955edb84d428be511f51290a631696ef80', // kill-chickens
  '232843ba77f7461ff59c4f110be62eef4e27c76f192fdc745ba883acffb30e97', // mine-and-bank
  'fdceb7758deaac2956411ace55ac8291b4f0cd36ac61a9dbc0a05b15b050582f', // skip-tutorial
]);

// Copies each seed script into the store when the store has no script of that name, and, with a
// record, updates a stored seed that nobody changed. A seed that was written before and is gone stays
// gone: the AI archived or deleted it. Only a store without scripts gets them all again. Returns the
// names it added or updated.
export function seedStore(store: SeedStore & { readScript?(name: string): string }, seedDir: string, record?: SeedRecord): string[] {
  const have = new Set(store.listScripts().map(s => s.name));
  const changed: string[] = [];
  const write = (seed: SeedScript) => {
    const meta: SaveScriptMeta = { origin: 'seed', ...(SEED_META[seed.name] ?? {}) };
    store.saveScript(seed.name, seed.description, seed.body, meta);
    if (record && store.readScript) record.set(seed.name, hashOf(store.readScript(seed.name)));
    changed.push(seed.name);
  };
  for (const seed of readSeeds(seedDir)) {
    if (!have.has(seed.name)) {
      if (!have.size || record?.get(seed.name) === undefined) write(seed);
      continue;
    }
    if (!record || !store.readScript) continue;
    const stored = hashOf(store.readScript(seed.name));
    const last = record.get(seed.name);
    if (last === undefined ? !SHIPPED_BEFORE_RECORD.has(stored) : last !== stored) continue;   // unknown or changed by someone: keep it
    const next = `// ${formatScriptDescription(seed.description)}\n${seed.body}`;
    if (hashOf(next) !== stored) write(seed);
  }
  return changed;
}

// A SeedRecord in one JSON file.
export function fileSeedRecord(path: string): SeedRecord {
  let data: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = Object.create(null) as Record<string, string>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') data[k] = v;
      }
    }
  } catch { /* first run */ }
  return {
    get: name => (Object.hasOwn(data, name) ? data[name] : undefined),
    set(name, hash) {
      data[name] = hash;
      writeAtomic(path, JSON.stringify(data, null, 1));
    },
  };
}
