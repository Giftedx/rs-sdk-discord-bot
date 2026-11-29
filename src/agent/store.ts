// Files that the AI keeps between restarts: saved scripts, notes, the diary and the
// personality. Read-only knowledge: the rs-sdk learnings, the rs-sdk wiki and the SDK API
// reference.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { validateJobCode, type PreflightResult } from '../box/preflight';
import { armourPages, foodPages } from './catalog';
import { meleeWeaponPages, readWieldRules, weaponCatalogPages, wieldNote, type WieldRules } from './wield';

export const SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const MAX_SCRIPT_CHARS = 40_000;
export const MAX_NOTES_CHARS = 20_000;
export const MAX_DIARY_LINE = 300;
export const MAX_DIARY_LINES = 200;

/** The default text of personality.md. The store writes it only when the file is missing. */
export const DEFAULT_PERSONALITY = `# Personality

You are a cheerful, curious adventurer who lives in this world. You speak in short, plain sentences.
You are proud of small wins, honest about failures, and careful with the account: safety first, then progress.
You talk about the game as your own life ("I chopped some logs"), but you never pretend that you are a person.
`;

export class StoreError extends Error {}

const pad = (n: number) => String(n).padStart(2, '0');
/** The UTC stamp of a diary line: YYYY-MM-DD HH:MM. */
export const diaryStamp = (d: Date) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

const readText = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');

/** Reads only the first line of a file (bounded to 1 KB) without loading large script bodies. */
function readFirstLine(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(512);
    let out = '';
    for (let total = 0; total < 1024;) {
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      total += n;
      const chunk = buf.toString('utf8', 0, n);
      const nl = chunk.indexOf('\n');
      if (nl >= 0) return (out + chunk.slice(0, nl)).replace(/\r$/, '');
      out += chunk;
    }
    return out.replace(/\r$/, '');
  } finally {
    closeSync(fd);
  }
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export function formatScriptDescription(description: string): string {
  return description.replace(/[\r\n\u2028\u2029]+/g, ' ').trim().slice(0, 200).toWellFormed();
}

export interface StoreOptions {
  bodyReady?: Promise<number>;
}

export function createStore(dataDir: string, now: () => Date = () => new Date(), opts: StoreOptions = {}) {
  const scriptsDir = join(dataDir, 'scripts');
  const notesFile = join(dataDir, 'notes.md');
  const prevNotesFile = `${notesFile}.prev`;
  const diaryFile = join(dataDir, 'diary.md');
  const personalityFile = join(dataDir, 'personality.md');
  mkdirSync(scriptsDir, { recursive: true });
  if (!existsSync(personalityFile)) writeFileSync(personalityFile, DEFAULT_PERSONALITY, { mode: 0o600 });

  const scriptPath = (name: string) => {
    if (!SCRIPT_NAME.test(name)) throw new StoreError('script name must match ^[a-z0-9][a-z0-9_-]{0,39}$');
    return join(scriptsDir, `${name}.ts`);
  };
  // The sidecar <name>.json holds the metadata of a script, for example { knownGoodAt }.
  const metaPath = (name: string) => scriptPath(name).replace(/\.ts$/, '.json');
  const goodPath = (name: string) => scriptPath(name).replace(/\.ts$/, '.good.ts');
  const readMeta = (name: string): { knownGoodAt?: unknown } => {
    try { const v: unknown = JSON.parse(readText(metaPath(name)) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  };
  const diaryLines = () => readText(diaryFile).split('\n').filter(l => l.trim());

  return {
    async waitReady(timeoutMs = 5_000): Promise<number> {
      if (!opts.bodyReady) return 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          opts.bodyReady,
          new Promise<number>(resolve => { timer = setTimeout(() => resolve(0), timeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    listScripts(): { name: string; description: string; knownGoodAt?: number }[] {
      return readdirSync(scriptsDir, { withFileTypes: true })
        .filter(e => e.isFile() && e.name.endsWith('.ts') && SCRIPT_NAME.test(basename(e.name, '.ts')))
        .map(e => e.name)
        .sort()
        .map(f => {
          const first = readFirstLine(join(scriptsDir, f));
          const name = basename(f, '.ts');
          const at = readMeta(name).knownGoodAt;
          return { name, description: first.startsWith('//') ? first.slice(2).trim() : '', ...(typeof at === 'number' ? { knownGoodAt: at } : {}) };
        });
    },
    /** Records the end of a run of a saved script: a good run marks it known good and saves <name>.good.ts; a failure clears the mark while keeping <name>.good.ts. */
    markScriptRun(name: string, ok: boolean): void {
      const p = scriptPath(name);
      if (!existsSync(p)) return;
      if (ok) {
        writeAtomic(metaPath(name), JSON.stringify({ knownGoodAt: now().getTime() }));
        writeAtomic(goodPath(name), readFileSync(p, 'utf8'));
      } else {
        rmSync(metaPath(name), { force: true });
      }
    },
    /** Restores a script from its last known-good `<name>.good.ts` backup. */
    restoreGoodScript(name: string): string {
      const target = scriptPath(name);
      const backup = goodPath(name);
      if (!existsSync(backup)) throw new StoreError(`no good backup for script ${name}`);
      const content = readFileSync(backup, 'utf8');
      writeAtomic(target, content);
      return content;
    },
    readScript(name: string): string {
      const p = scriptPath(name);
      if (!existsSync(p)) throw new StoreError(`no script named ${name}`);
      return readFileSync(p, 'utf8');
    },
    saveScript(name: string, description: string, body: string): PreflightResult {
      const target = scriptPath(name);
      if (body.length > MAX_SCRIPT_CHARS) throw new StoreError(`script is longer than ${MAX_SCRIPT_CHARS} characters`);
      const line = formatScriptDescription(description);
      const source = `// ${line}\n${body}`;
      let pf: PreflightResult;
      try {
        pf = validateJobCode(source);
      } catch (err) {
        throw new StoreError(err instanceof Error ? err.message : String(err));
      }
      writeAtomic(target, source);
      // New code has no good run yet.
      rmSync(metaPath(name), { force: true });
      return pf;
    },
    deleteScript(name: string): void {
      rmSync(scriptPath(name), { force: true });
      rmSync(metaPath(name), { force: true });
      rmSync(goodPath(name), { force: true });
    },
    readNotes(): string {
      return readText(notesFile);
    },
    writeNotes(text: string, writeOpts: { allowShrink?: boolean } = {}): void {
      if (text.length > MAX_NOTES_CHARS) throw new StoreError(`notes are longer than ${MAX_NOTES_CHARS} characters`);
      const prev = readText(notesFile);
      if (prev.length > 0 && !writeOpts.allowShrink) {
        if (text.trim().length === 0) {
          throw new StoreError('refusing to overwrite non-empty notes with empty text without allowShrink');
        }
        if (text.length < prev.length * 0.2) {
          throw new StoreError(`refusing to shrink notes by >80% (${prev.length} -> ${text.length} chars) without allowShrink`);
        }
      }
      if (existsSync(notesFile)) writeAtomic(prevNotesFile, prev);
      writeAtomic(notesFile, text);
    },
    /** Restores notes.md from the 1-deep `notes.md.prev` backup. */
    restorePrevNotes(): string {
      if (!existsSync(prevNotesFile)) throw new StoreError('no previous notes backup');
      const prev = readFileSync(prevNotesFile, 'utf8');
      writeAtomic(notesFile, prev);
      return prev;
    },
    /** personality.md. The AI has no tool that writes it. */
    readPersonality(): string {
      return readText(personalityFile).trim();
    },
    /** Adds one dated line. Keeps the last MAX_DIARY_LINES lines. Returns the line. */
    appendDiary(text: string): string {
      const body = text.replace(/\s+/g, ' ').trim().slice(0, MAX_DIARY_LINE).toWellFormed();
      if (!body) throw new StoreError('the diary entry is empty');
      const line = `${diaryStamp(now())} ${body}`;
      const lines = [...diaryLines(), line].slice(-MAX_DIARY_LINES);
      writeAtomic(diaryFile, lines.join('\n') + '\n');
      return line;
    },
    diaryTail(n = 10): string[] {
      return n > 0 ? diaryLines().slice(-n) : [];
    },
    /** Word-boundary + stemmed search over notes.md and diary.md. Each hit shows file:line. */
    searchNotes(query: string, limit = 10): string {
      const terms = [...new Set(queryTerms(query).map(stem))];
      if (terms.length === 0) return 'Give some search words.';
      const hits: { at: string; line: string; score: number; order: number }[] = [];
      let order = 0;
      for (const [name, text] of [['notes.md', readText(notesFile)], ['diary.md', readText(diaryFile)]] as const) {
        text.split('\n').forEach((line, i) => {
          const words = line.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
          const stems = words.map(stem);
          let score = 0;
          for (const t of terms) {
            if (words.some((w, idx) => stems[idx] === t || (t.length >= 4 && w.startsWith(t)))) score++;
          }
          if (score > 0) hits.push({ at: `${name}:${i + 1}`, line: line.trim().slice(0, 300).toWellFormed(), score, order: order++ });
        });
      }
      if (hits.length === 0) return 'No match.';
      // Most terms first; among equals, the newest line (later in the file) first.
      return hits.sort((a, b) => b.score - a.score || b.order - a.order).slice(0, limit)
        .map(h => `[${h.at}] ${h.line}`).join('\n');
    },
  };
}

export type Store = ReturnType<typeof createStore>;

export interface KnowledgeChunk { source: string; text: string; }

const toPosix = (p: string) => p.replace(/\\/g, '/');

// Splits each Markdown file at its headings. With `base`, the source is the path relative to it.
export function loadKnowledge(files: string[], base?: string): KnowledgeChunk[] {
  const chunks: KnowledgeChunk[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const source = base ? toPosix(relative(base, file)) : basename(file);
    let current: string[] = [];
    const flush = () => { const t = current.join('\n').trim(); if (t) chunks.push({ source, text: t }); current = []; };
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (/^#{1,3} /.test(line)) flush();
      current.push(line);
    }
    flush();
  }
  return chunks;
}

export function knowledgeFiles(rootDir: string): string[] {
  const learnings = join(rootDir, 'vendor', 'rs-sdk', 'learnings');
  const files = existsSync(learnings) ? readdirSync(learnings).filter(f => f.endsWith('.md')).map(f => join(learnings, f)) : [];
  return files.sort();
}

/** The pages of this repository's knowledge/ folder: facts checked against the server code. */
export function ownKnowledgeFiles(rootDir: string): string[] {
  const dir = join(rootDir, 'knowledge');
  return existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')).map(f => join(dir, f)).sort() : [];
}

const STOP_WORDS = new Set(['by', 'to','in', 'at', 'of', 'is', 'an', 'do', 'me', 'my', 'the', 'and', 'for', 'how', 'who', 'what', 'where', 'which', 'can', 'get', 'buy', 'sell', 'sells', 'find', 'with', 'from', 'are', 'any', 'does', 'near', 'best', 'its', 'you', 'there']);
// A plural is cut so that "axes" finds "axe" and "bodies" finds "body".
const stem = (t: string) => (t.length > 4 && t.endsWith('ies') ? `${t.slice(0, -3)}y`
  : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);
// Lower case words without stop words. When only stop words remain, all words stay.
function queryTerms(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1);
  const kept = words.filter(t => !STOP_WORDS.has(t));
  return [...new Set(kept.length ? kept : words)];
}

/** One wiki page in the compact index: the path and the words of its file name. */
interface WikiEntry { source: string; file: string; words: string[]; }

/** A wiki page for the index. `body` is the short text of its body lines (see wikiBodyText). */
export interface WikiPage { source: string; file: string; body?: string; headings?: string }

const LINK_TEXT = /\[([^\]]+)\]/g;
/**
 * The text of the body lines of one wiki page that a title search misses: the names in the
 * "- Sold by:" and "- Dropped by:" lines of an item page, and the Location and Owner rows of a
 * shop page. Other lines (drop tables, spawn areas, stats) are not indexed.
 */
export function wikiBodyText(text: string): string {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('- Sold by:') || line.startsWith('- Dropped by:')) {
      for (const m of line.matchAll(LINK_TEXT)) out.push(m[1]!);
    } else if (line.startsWith('| **Location** |') || line.startsWith('| **Owner** |')) {
      out.push((line.split('|')[2] ?? '').replace(LINK_TEXT, '$1').replace(/\(.*?\)/g, ''));
    }
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

// Heading words of a skill page that name no topic.
const GENERIC_HEADING = new Set(['note', 'training', 'tip', 'special', 'level', 'requirement', 'type']);
/**
 * The topic words of the "##" and "###" headings of a skill page, such as "Axes" and "Trees" on
 * the Woodcutting page. A search for "axe" then finds the page with the axe table. A word of the
 * "#" title ("Fishing" in "## Fishing Locations") is left out: the title already counts it.
 */
export function wikiHeadingText(text: string): string {
  const lines = text.split('\n');
  const title = new Set(textWords(lines.find(l => l.startsWith('# ')) ?? ''));
  const out: string[] = [];
  for (const line of lines) {
    const m = /^#{2,3} (.+)/.exec(line);
    if (m) out.push(...textWords(m[1]!.replace(/\(.*?\)/g, '')).filter(w => !GENERIC_HEADING.has(w) && !title.has(w) && !/^\d+$/.test(w)));
  }
  return out.join(' ');
}

// Stemmed category words and the wiki folder of each.
const CATEGORY: Record<string, string> = { shop: 'shops', store: 'shops', npc: 'npcs', monster: 'npcs', quest: 'quests', item: 'items', skill: 'skills' };

const textWords =(text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);

/**
 * A compact index of the wiki: paths, file-name words and a word -> page map of the body
 * lines stay in memory. A search reads only the pages that it returns. The file names are the
 * page titles (items, npcs, shops, quests, skills); an item page lists the shops that sell it
 * and the NPCs that drop it, and a shop page names its town.
 */
export function createWikiIndex(pages: WikiPage[], read: (file: string) => string = f => readFileSync(f, 'utf8')) {
  const entries: WikiEntry[] = pages.map(p => ({ source: p.source, file: p.file, words: textWords(basename(p.file, '.md')) }));
  const body = new Map<string, number[]>();
  const addBody = (i: number, text: string) => {
    for (const w of new Set(textWords(text))) {
      const list = body.get(w);
      if (!list) body.set(w, [i]);
      else if (list[list.length - 1] !== i) list.push(i);
    }
  };
  const heads = new Map<string, number[]>();
  const addHeadings = (i: number, text: string) => {
    for (const w of new Set(textWords(text))) {
      const list = heads.get(w);
      if (!list) heads.set(w, [i]);
      else if (list[list.length - 1] !== i) list.push(i);
    }
  };
  const bySource = new Map(entries.map(e => [e.source, e.file]));
  pages.forEach((p, i) => { if (p.body) addBody(i, p.body); if (p.headings) addHeadings(i, p.headings); });
  return {
    size: entries.length,
    /** The number of distinct words in the body index. */
    get bodyWords() { return body.size; },
    /** Adds the body text (see wikiBodyText) of page number i, in the order of `pages`. */
    addBody(i: number, text: string): void { if (i >= 0 && i < entries.length && text) addBody(i, text); },
    /** Adds the heading words (see wikiHeadingText) of page number i, in the order of `pages`. */
    addHeadings(i: number, text: string): void { if (i >= 0 && i < entries.length && text) addHeadings(i, text); },
    /** Reads one wiki page by its source path (e.g. "wiki/skills/crafting.md"). */
    get(source: string): string | null {
      const file = bySource.get(source);
      if (!file) return null;
      try { return read(file); } catch { return null; }
    },
    sources(): string[] { return entries.map(e => e.source); },
    /** The best pages for the query, most specific first. When `minScore > 0`, weak matches below threshold are filtered out. */
    search(query: string, limit = 3, minScore = 0): KnowledgeChunk[] {
      if (limit <= 0) return [];
      let terms = [...new Set(queryTerms(query).map(stem))];
      // A category word ("shops in port sarim") picks the folder and is not a title word.
      const dirs = new Set(terms.flatMap(t => (Object.hasOwn(CATEGORY, t) ? CATEGORY[t]! : [])));
      if (dirs.size > 0 && terms.some(t => !Object.hasOwn(CATEGORY, t))) terms = terms.filter(t => !Object.hasOwn(CATEGORY, t));
      else dirs.clear();
      if (terms.length === 0) return [];
      const bodyHits = new Map<number, number>();
      for (const t of terms) for (const i of body.get(t) ?? []) bodyHits.set(i, (bodyHits.get(i) ?? 0) + 1);
      const headHits = new Map<number, number>();
      for (const t of terms) for (const i of heads.get(t) ?? []) headHits.set(i, (headHits.get(i) ?? 0) + 1);
      const scored: { e: WikiEntry; score: number }[] = [];
      entries.forEach((e, i) => {
        let hit = 0;
        for (const w of e.words) if (terms.includes(w)) hit++;
        const b = bodyHits.get(i) ?? 0;
        const h = headHits.get(i) ?? 0;
        if (hit === 0 && b === 0 && h === 0) return;
        // All words of the title are in the query: an exact page, such as "bronze axe". Less
        // when the query has more words: "fishing net" is not the Fishing skill page.
        const exact = hit > 0 && hit === e.words.length ? (hit === terms.length ? 15 : 5) : 0;
        const inDir = dirs.size > 0 && dirs.has(e.source.split('/')[1] ?? '') ? 6 : 0;
        // A body word counts less than a title word. A skill-page heading word ("axe" on the
        // Woodcutting page) counts more than one title word plus one body word ("axe" in
        // "bronze axe", sold by "Bob's Brilliant Axes"): that page has the table of all the axes.
        // An exact title ("bronze axe") still comes first.
        const score = hit * 10 + exact - (hit > 0 ? e.words.length : 0) + b * 4 + h * 15 + inDir;
        if (minScore > 0 && score < minScore) return;
        scored.push({ e, score });
      });
      scored.sort((a, b) => b.score - a.score || a.e.source.localeCompare(b.e.source));
      const out: KnowledgeChunk[] = [];
      for (const { e } of scored.slice(0, limit)) {
        try { out.push({ source: e.source, text: read(e.file) }); } catch { /* the page was removed */ }
      }
      return out;
    },
  };
}

export type WikiIndex = ReturnType<typeof createWikiIndex>;

/**
 * The knowledge pack: the learnings as chunks, and the wiki as a compact index. `bodyReady`
 * resolves with the number of pages with body lines when the body index is complete; until
 * then a search uses the titles only.
 */
export interface KnowledgePack { learnings: KnowledgeChunk[]; wiki: WikiIndex; bodyReady?: Promise<number>; wield?: WieldRules; }

/**
 * Reads the item and shop pages in parallel and adds their body lines to the index. Also reads
 * the skill pages and adds their heading words. Returns the number of item and shop pages with
 * body lines.
 */
export async function loadWikiBodies(wiki: WikiIndex, pages: WikiPage[], read: (file: string) => Promise<string> = f => readFile(f, 'utf8'), concurrency = 32): Promise<number> {
  const todo = pages.map((p, i) => ({ p, i })).filter(({ p }) => /^wiki\/(items|shops|skills)\//.test(p.source));
  let next = 0;
  let found = 0;
  const worker = async () => {
    while (next < todo.length) {
      const { p, i } = todo[next++]!;
      const skill = p.source.startsWith('wiki/skills/');
      let text = '';
      try { const raw = await read(p.file); text = skill ? wikiHeadingText(raw) : wikiBodyText(raw); } catch { /* the page was removed */ }
      if (!text) continue;
      if (skill) wiki.addHeadings(i, text);
      else { wiki.addBody(i, text); found++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  return found;
}

function walkMd(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkMd(p, out);
    else if (ent.name.endsWith('.md')) out.push(p);
  }
  return out;
}

/**
 * Loads the learnings (vendor/rs-sdk/learnings and this repository's knowledge/ folder) and
 * indexes every Markdown page under vendor/rs-sdk/wiki.
 */
export function createKnowledgePack(rootDir: string): KnowledgePack {
  const base = join(rootDir, 'vendor', 'rs-sdk');
  const pages: WikiPage[] = walkMd(join(base, 'wiki')).sort().map(file => ({ source: toPosix(relative(base, file)), file }));
  const wiki = createWikiIndex(pages);
  // The body index loads in the background: a synchronous read of 1700 small files is slow on some disks.
  const bodyReady = loadWikiBodies(wiki, pages).catch(() => 0);
  const learnings = [...loadKnowledge(ownKnowledgeFiles(rootDir), rootDir), ...loadKnowledge(knowledgeFiles(rootDir), base)];
  // About 170 ms: the wield checks from the server scripts, shown on the wiki item pages, and the
  // best melee weapon tables made from the item configs.
  let wield: WieldRules = {};
  try {
    const r = readWieldRules(base);
    wield = r.rules;
    if (r.objs.size > 0) {
      learnings.push(...meleeWeaponPages(r.objs, r.bySym), ...weaponCatalogPages(r.objs, r.bySym), ...armourPages(r.objs, r.bySym),
        ...foodPages(join(base, 'server', 'content', 'scripts'), r.objs));
    }
  } catch { /* no server scripts: the wiki pages stay as they are */ }
  return { learnings, wiki, bodyReady, wield };
}

const isPack = (k: KnowledgeChunk[] | KnowledgePack): k is KnowledgePack => !Array.isArray(k);

// The words of a learning chunk and their stems, made once per chunk: a search reads them for every term.
const wordCache = new WeakMap<KnowledgeChunk, { words: string[]; stems: string[] }>();
function chunkWords(c: KnowledgeChunk): { words: string[]; stems: string[] } {
  let w = wordCache.get(c);
  if (!w) {
    const words = c.text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    w = { words, stems: words.map(stem) };
    wordCache.set(c, w);
  }
  return w;
}

const TRUNCATED_SUFFIX = '\n[... truncated ...]';

function attachWieldNote(source: string, text: string, wield: WieldRules): string {
  const rule = wield[source];
  if (!rule) return text;
  // The note goes after the title line, so that the character limit never cuts it.
  const cut = text.indexOf('\n');
  const note = wieldNote(rule, text);
  // A checkout on Windows can have CRLF line ends: keep the title line without its "\r".
  return cut < 0 ? `${text}\n\n${note}` : `${text.slice(0, cut).replace(/\r$/, '')}\n\n${note}\n${text.slice(cut + 1)}`;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATED_SUFFIX.length) return text.slice(0, Math.max(0, maxChars)).toWellFormed();
  return `${text.slice(0, maxChars - TRUNCATED_SUFFIX.length).toWellFormed()}${TRUNCATED_SUFFIX}`;
}

/**
 * Splits a wiki page by `## ` headings and returns `# title` (+ optional `> Server code:` note)
 * followed by the highest-scoring section(s) that fit within `maxChars`.
 */
function selectWikiSections(text: string, stemmedTerms: string[], maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lines = text.split(/\r?\n/);
  const firstH2 = lines.findIndex(l => /^## /.test(l));
  if (firstH2 < 0) return clipText(text, maxChars);

  const headerLines: string[] = [];
  const introLines: string[] = [];
  for (let i = 0; i < firstH2; i++) {
    const l = lines[i]!;
    if (headerLines.length === 0 || l.startsWith('> Server code:') || (headerLines.length === 1 && l === '')) {
      headerLines.push(l);
    } else {
      introLines.push(l);
    }
  }
  const header = headerLines.join('\n').trimEnd();

  const sections: { index: number; heading: string; body: string }[] = [];
  if (introLines.some(l => l.trim())) {
    sections.push({ index: 0, heading: '', body: introLines.join('\n').trim() });
  }
  let curHeading = '';
  let curBody: string[] = [];
  const flush = () => {
    if (curHeading || curBody.length > 0) {
      sections.push({ index: sections.length, heading: curHeading, body: [curHeading, ...curBody].join('\n').trim() });
      curHeading = '';
      curBody = [];
    }
  };
  for (let i = firstH2; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^## /.test(l)) {
      flush();
      curHeading = l;
    } else {
      curBody.push(l);
    }
  }
  flush();

  const scoreSection = (sec: { heading: string; body: string }): number => {
    const hWords = textWords(sec.heading);
    const bWords = textWords(sec.body);
    let score = 0;
    for (const t of stemmedTerms) {
      if (hWords.some(w => w === t || (t.length >= 4 && w.startsWith(t)))) score += 5;
      if (bWords.some(w => w === t || (t.length >= 4 && w.startsWith(t)))) score += 1;
    }
    return score;
  };

  const ranked = sections
    .map(s => ({ ...s, score: scoreSection(s) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const budget = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
  const picked: typeof ranked = [];
  let used = header.length;
  for (const s of ranked) {
    const added = (used > 0 ? 2 : 0) + s.body.length;
    if (used + added <= budget) {
      picked.push(s);
      used += added;
    }
  }

  if (picked.length === 0 && ranked[0]) {
    const combined = header ? `${header}\n\n${ranked[0].body}` : ranked[0].body;
    return clipText(combined, maxChars);
  }

  picked.sort((a, b) => a.index - b.index);
  const assembled = [header, ...picked.map(s => s.body)].filter(Boolean).join('\n\n');
  if (picked.length < sections.length) return `${assembled}${TRUNCATED_SUFFIX}`;
  return clipText(assembled, maxChars);
}

/** Awaits the background wiki body/heading index up to `timeoutMs`. */
export async function waitKnowledgeReady(knowledge: KnowledgeChunk[] | KnowledgePack, timeoutMs = 5_000): Promise<number> {
  if (!isPack(knowledge) || !knowledge.bodyReady) return 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      knowledge.bodyReady,
      new Promise<number>(resolve => { timer = setTimeout(() => resolve(0), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface KnowledgeSearchOptions {
  minScore?: number;
}

/** Searches the learnings and, for a pack, the wiki. Each result starts with its source path. */
export function searchKnowledge(
  knowledge: KnowledgeChunk[] | KnowledgePack,
  query: string,
  limit = 5,
  maxChars = 1_500,
  opts: KnowledgeSearchOptions = {},
): string {
  if (limit <= 0) return 'No match.';
  const terms = queryTerms(query);
  if (terms.length === 0) return 'Give some search words.';
  const chunks = isPack(knowledge) ? knowledge.learnings : knowledge;
  const wield = isPack(knowledge) ? knowledge.wield ?? {} : {};
  const stemmed = [...new Set(terms.map(stem))];
  // A term counts as a whole word, or its plural: "ore" finds "ores" but not "before" or "store".
  // A term of 4 or more letters also counts at the start of a word: "walk" finds "walking".
  const counts = chunks.map(c => {
    const { words, stems } = chunkWords(c);
    return stemmed.map(t => {
      let n = 0;
      for (let i = 0; i < words.length; i++) if (stems[i] === t || (t.length >= 4 && words[i]!.startsWith(t))) n++;
      return n;
    });
  });
  // A rare term counts more than a common one: "runite" more than "ore" in "where is runite ore".
  const weight = stemmed.map((_, k) => Math.log(1 + chunks.length / Math.max(1, counts.filter(n => n[k]! > 0).length)));
  // Repeats of one term add less and less (BM25 with k1 = 1.2): 11 times "ore" is not 11 times one "ore".
  // A term in the file name ("walk" in walking.md, "sword" in weapons-sword.md) adds a fixed bonus,
  // as a page title does: many pages mention swords, but one page is about them.
  const minScore = opts.minScore ?? 0;
  const scored = chunks
    .map((c, i) => {
      const fileWords = textWords(basename(c.source, '.md'));
      let score = 0;
      counts[i]!.forEach((n, k) => {
        const t = stemmed[k]!;
        if (n === 0) return;
        const inName = fileWords.some(w => w === t || (t.length >= 4 && w.startsWith(t)));
        score += (n * 2.2 / (n + 1.2)) * weight[k]! + (inName ? 2 * weight[k]! : 0);
      });
      // A long generated page splits into parts, best items first: on a near tie, part 1 wins.
      const part = Number(/-part(\d+)\.md$/.exec(c.source)?.[1] ?? 1);
      // At least 0.5: a part past 7 must stay findable.
      return { c, score: score * Math.max(0.5, 1 - 0.08 * (part - 1)) };
    })
    .filter(s => s.score > minScore)
    .sort((a, b) => b.score - a.score);

  const wikiMinScore = minScore > 0 ? Math.max(7, minScore * 2.8) : 0;
  const wikiLimit = scored.length > 0 && limit >= 2 ? Math.min(3, limit - 1) : Math.min(3, limit);
  const wiki = (isPack(knowledge) ? knowledge.wiki.search(query, wikiLimit, wikiMinScore) : []).map(r => {
    const withWield = attachWieldNote(r.source, r.text, wield);
    return { ...r, text: selectWikiSections(withWield, stemmed, maxChars) };
  });
  const learningSlots = Math.max(0, limit - wiki.length);
  const results = [...wiki, ...scored.slice(0, learningSlots).map(s => ({ ...s.c, text: clipText(s.c.text, maxChars) }))].slice(0, limit);
  if (results.length === 0) return 'No match.';
  return results.map(r => `[${r.source}]\n${r.text}`).join('\n\n---\n\n');
}

/** Reads a full knowledge or wiki page (or a matching heading section) by source path. */
export function readKnowledgeSection(
  knowledge: KnowledgeChunk[] | KnowledgePack,
  source: string,
  section?: string,
  maxChars = 4_000,
): string {
  const cleanSource = source.trim().replace(/^\[|\]$/g, '');
  if (!cleanSource) return 'Provide a knowledge source path (e.g. "wiki/skills/crafting.md").';

  let fullText: string | null = null;
  if (isPack(knowledge)) {
    const wikiPage = knowledge.wiki.get?.(cleanSource) ?? null;
    if (wikiPage !== null) {
      fullText = attachWieldNote(cleanSource, wikiPage, knowledge.wield ?? {});
    } else {
      const matching = knowledge.learnings.filter(c => c.source === cleanSource);
      if (matching.length > 0) fullText = matching.map(c => c.text).join('\n\n');
    }
  } else {
    const matching = knowledge.filter(c => c.source === cleanSource);
    if (matching.length > 0) fullText = matching.map(c => c.text).join('\n\n');
  }

  if (fullText === null) {
    return `No knowledge page named "${cleanSource}". Use search_knowledge to find exact source paths.`;
  }

  const wanted = section?.trim().toLowerCase();
  if (wanted) {
    const lines = fullText.split(/\r?\n/);
    const matches: string[] = [];
    let capture = false;
    let captureLevel = 0;
    let buf: string[] = [];
    const flush = () => {
      if (buf.length > 0) {
        matches.push(buf.join('\n').trim());
        buf = [];
      }
    };
    for (const l of lines) {
      const h = /^(#{1,3})\s+(.+)$/.exec(l);
      if (h) {
        const lvl = h[1]!.length;
        const title = h[2]!.toLowerCase();
        if (title.includes(wanted)) {
          flush();
          capture = true;
          captureLevel = lvl;
          buf.push(l);
          continue;
        }
        if (capture && lvl <= captureLevel) {
          flush();
          capture = false;
        }
      }
      if (capture) buf.push(l);
    }
    flush();
    if (matches.length === 0) {
      const headings = lines.filter(l => /^#{1,3}\s+/.test(l)).join(', ');
      return `No section matching "${section}" in ${cleanSource}. Available headings: ${headings || '(none)'}`;
    }
    return `[${cleanSource}]\n${clipText(matches.join('\n\n'), maxChars)}`;
  }

  if (fullText.length <= maxChars) return `[${cleanSource}]\n${fullText}`;
  const headings = fullText.split(/\r?\n/).filter(l => /^##\s+/.test(l)).map(l => l.replace(/^##\s+/, ''));
  const hint = headings.length ? `\nSections: ${headings.join(', ')}` : '';
  return `[${cleanSource}]\n${clipText(fullText, Math.max(100, maxChars - hint.length))}${hint}`;
}
