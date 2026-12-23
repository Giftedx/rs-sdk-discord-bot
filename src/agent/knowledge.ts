// Read-only knowledge: the rs-sdk learnings, the repository knowledge/ pages, the rs-sdk wiki
// index, and server-derived item/wield rules.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { bounded } from '../shared/runtime';
import { armourPages, foodPages } from './catalog';
import { meleeWeaponPages, readWieldRules, weaponCatalogPages, wieldNote, type WieldRules } from './wield';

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

function knowledgeFiles(rootDir: string): string[] {
  const learnings = join(rootDir, 'vendor', 'rs-sdk', 'learnings');
  const files = existsSync(learnings) ? readdirSync(learnings).filter(f => f.endsWith('.md')).map(f => join(learnings, f)) : [];
  return files.sort();
}

/** The pages of this repository's knowledge/ folder: facts checked against the server code. */
function ownKnowledgeFiles(rootDir: string): string[] {
  const dir = join(rootDir, 'knowledge');
  return existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')).map(f => join(dir, f)).sort() : [];
}

const STOP_WORDS = new Set(['by', 'to', 'in', 'at', 'of', 'is', 'an', 'do', 'me', 'my', 'the', 'and', 'for', 'how', 'who', 'what', 'where', 'which', 'can', 'get', 'buy', 'sell', 'sells', 'find', 'with', 'from', 'are', 'any', 'does', 'near', 'best', 'its', 'you', 'there', 'about', 'tell', 'just', 'came', 'come', 'out', 'now', 'has', 'have', 'had', 'been', 'was', 'were', 'did', 'will', 'would', 'could', 'should', 'that', 'this', 'these', 'those', 'they', 'them', 'their', 'then', 'than', 'also', 'still', 'really', 'please', 'know', 'want', 'need', 'got', 'some', 'here', 'like', 'your', 'our', 'but', 'not', 'when', 'why', 'too', 'very', 'already']);
// A plural is cut so that "axes" finds "axe", "bodies" finds "body" and "potatoes" finds "potato".
export const stem = (t: string) => (t.length > 4 && t.endsWith('ies') ? `${t.slice(0, -3)}y`
  : t.length > 5 && t.endsWith('oes') ? t.slice(0, -2)
  : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);
/** True when a word's stem matches `term` or (`term.length >= 4`) the word starts with `term`. */
export const matchesTerm = (word: string, wordStem: string, term: string): boolean =>
  wordStem === term || (term.length >= 4 && word.startsWith(term));
// Lower case words without stop words. When only stop words remain, all words stay.
export function queryTerms(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1);
  const kept = words.filter(t => !STOP_WORDS.has(t));
  return [...new Set(kept.length ? kept : words)];
}

/** One wiki page in the compact index: the path and the words of its file name. */
interface WikiEntry { source: string; file: string; dir: string; words: string[]; }

/** A wiki page for the index. `body` is the short text of its body lines (see wikiBodyText). */
export interface WikiPage { source: string; file: string; body?: string; headings?: string }

const LINK_TEXT = /\[([^\]]+)\]/g;
/**
 * The text of the body lines of one wiki page that a title search misses: the names in the
 * "- Sold by:" and "- Dropped by:" lines of an item page, and the Location and Owner rows of a
 * shop page. Other lines (drop tables, spawn areas, stats) are not indexed.
 */
function wikiBodyText(text: string): string {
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
function wikiHeadingText(text: string): string {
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

const textWords = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);

const addToIndex = (index: Map<string, number[]>, i: number, text: string) => {
  for (const w of new Set(textWords(text))) {
    const list = index.get(w);
    if (!list) index.set(w, [i]);
    else if (list[list.length - 1] !== i) list.push(i);
  }
};

const countIndexHits = (index: Map<string, number[]>, terms: readonly string[]): Map<number, number> => {
  const hits = new Map<number, number>();
  for (const t of terms) for (const i of index.get(t) ?? []) hits.set(i, (hits.get(i) ?? 0) + 1);
  return hits;
};

/**
 * A compact index of the wiki: paths, file-name words and a word -> page map of the body
 * lines stay in memory. A search reads only the pages that it returns. The file names are the
 * page titles (items, npcs, shops, quests, skills); an item page lists the shops that sell it
 * and the NPCs that drop it, and a shop page names its town.
 */
export function createWikiIndex(pages: WikiPage[], read: (file: string) => string = f => readFileSync(f, 'utf8')) {
  const entries: WikiEntry[] = pages.map(p => ({
    source: p.source,
    file: p.file,
    dir: p.source.split('/')[1] ?? '',
    words: textWords(basename(p.file, '.md')),
  }));
  const titles = new Map<string, number[]>();
  const body = new Map<string, number[]>();
  const heads = new Map<string, number[]>();
  const bySource = new Map(entries.map(e => [e.source, e.file]));
  entries.forEach((e, i) => {
    for (const w of new Set(e.words)) {
      const list = titles.get(w);
      if (!list) titles.set(w, [i]);
      else if (list[list.length - 1] !== i) list.push(i);
    }
  });
  pages.forEach((p, i) => { if (p.body) addToIndex(body, i, p.body); if (p.headings) addToIndex(heads, i, p.headings); });
  return {
    size: entries.length,
    /** The number of distinct words in the body index. */
    get bodyWords() { return body.size; },
    /** Adds the body text (see wikiBodyText) of page number i, in the order of `pages`. */
    addBody(i: number, text: string): void { if (i >= 0 && i < entries.length && text) addToIndex(body, i, text); },
    /** Adds the heading words (see wikiHeadingText) of page number i, in the order of `pages`. */
    addHeadings(i: number, text: string): void { if (i >= 0 && i < entries.length && text) addToIndex(heads, i, text); },
    /** Reads one wiki page by its source path (e.g. "wiki/skills/crafting.md"). */
    get(source: string): string | null {
      const file = bySource.get(source);
      if (!file) return null;
      try { return read(file); } catch { return null; }
    },
    sources(): string[] { return entries.map(e => e.source); },
    /** The best pages for the query with scores, most specific first. When `minScore > 0`, weak matches below threshold are filtered out. */
    searchScored(query: string, limit = 3, minScore = 0): (KnowledgeChunk & { score: number; titled?: boolean })[] {
      if (limit <= 0) return [];
      let terms = [...new Set(queryTerms(query).map(stem))];
      const asked = new Set(terms);
      // A category word ("shops in port sarim") picks the folder and is not a title word.
      const dirs = new Set(terms.flatMap(t => (Object.hasOwn(CATEGORY, t) ? CATEGORY[t]! : [])));
      if (dirs.size > 0 && terms.some(t => !Object.hasOwn(CATEGORY, t))) terms = terms.filter(t => !Object.hasOwn(CATEGORY, t));
      else dirs.clear();
      if (terms.length === 0) return [];
      const termSet = new Set(terms);
      const titleCandidates = countIndexHits(titles, terms);
      const bodyHits = countIndexHits(body, terms);
      const headHits = countIndexHits(heads, terms);
      const candidateIndices = new Set<number>([...titleCandidates.keys(), ...bodyHits.keys(), ...headHits.keys()]);
      const scored: { e: WikiEntry; score: number; titled: boolean }[] = [];
      for (const i of candidateIndices) {
        const e = entries[i]!;
        let hit = 0;
        if (titleCandidates.has(i)) {
          for (const w of e.words) if (termSet.has(w)) hit++;
        }
        const b = bodyHits.get(i) ?? 0;
        const h = headHits.get(i) ?? 0;
        if (hit === 0 && b === 0 && h === 0) continue;
        // All words of the title are in the query: an exact page, such as "bronze axe". Less
        // when the query has more words: "fishing net" is not the Fishing skill page.
        // A category word counts here: "Waterfall Quest" is the whole title of that page.
        // The query has no stop words, so the "of" of "Shield of Arrav" does not count.
        const title = e.words.filter(w => !STOP_WORDS.has(w));
        const titled = hit > 0 && title.every(w => asked.has(w));
        const exact = titled ? (title.length === asked.size || hit === terms.length ? 15 : 5) : 0;
        const inDir = dirs.size > 0 && dirs.has(e.dir) ? 6 : 0;
        // A body word counts less than a title word. A skill-page heading word ("axe" on the
        // Woodcutting page) counts more than one title word plus one body word ("axe" in
        // "bronze axe", sold by "Bob's Brilliant Axes"): that page has the table of all the axes.
        // An exact title ("bronze axe") still comes first.
        const score = hit * 10 + exact - (hit > 0 ? e.words.length : 0) + b * 4 + h * 15 + inDir;
        if (minScore > 0 && score < minScore) continue;
        scored.push({ e, score, titled: titled && (e.words.length > 1 || e.dir === 'quests') });
      }
      scored.sort((a, b) => b.score - a.score || a.e.source.localeCompare(b.e.source));
      const out: (KnowledgeChunk & { score: number; titled?: boolean })[] = [];
      for (const { e, score, titled } of scored.slice(0, limit)) {
        try { out.push({ source: e.source, text: read(e.file), score, ...(titled ? { titled } : {}) }); } catch { /* the page was removed */ }
      }
      return out;
    },
    /** The best pages for the query, most specific first. When `minScore > 0`, weak matches below threshold are filtered out. */
    search(query: string, limit = 3, minScore = 0): KnowledgeChunk[] {
      return this.searchScored(query, limit, minScore).map(({ source, text }) => ({ source, text }));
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

const BOLD_ENTITY_RE = /\*\*([^*]+)\*\*/g;
const GENERIC_QUEST_CELL = new Set(['npc / location', 'where to find', 'detail', 'info', 'npc', 'location', 'difficulty', 'length', 'quest points']);
/**
 * The entity words of a quest wiki page: bolded NPCs, items and locations plus the rows of the
 * "## Key NPCs & Locations" table, so searches naming quest characters or locations find the quest.
 */
function wikiQuestBodyText(text: string): string {
  const out: string[] = [];
  let inKeyTable = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^##\s+/.test(line)) {
      inKeyTable = /^##\s+Key NPCs/i.test(line);
      continue;
    }
    if (inKeyTable && line.startsWith('|')) {
      if (/^\|[\s|:-]+\|$/.test(line)) continue;
      for (const cell of line.split('|').map(c => c.trim()).filter(Boolean)) {
        if (!GENERIC_QUEST_CELL.has(cell.toLowerCase())) out.push(cell);
      }
      continue;
    }
    for (const m of line.matchAll(BOLD_ENTITY_RE)) {
      const entity = m[1]!.trim();
      if (entity && !GENERIC_QUEST_CELL.has(entity.toLowerCase())) out.push(entity);
    }
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Reads the item, shop, and quest pages in parallel and adds their body lines to the index. Also
 * reads the skill pages and adds their heading words. Returns the number of pages with body lines.
 */
async function loadWikiBodies(wiki: WikiIndex, pages: WikiPage[], read: (file: string) => Promise<string> = f => readFile(f, 'utf8'), concurrency = 32): Promise<number> {
  const todo = pages.map((p, i) => ({ p, i })).filter(({ p }) => /^wiki\/(items|shops|skills|quests)\//.test(p.source));
  let next = 0;
  let found = 0;
  const worker = async () => {
    while (next < todo.length) {
      const { p, i } = todo[next++]!;
      const skill = p.source.startsWith('wiki/skills/');
      const quest = p.source.startsWith('wiki/quests/');
      let text = '';
      try {
        const raw = await read(p.file);
        text = skill ? wikiHeadingText(raw) : quest ? wikiQuestBodyText(raw) : wikiBodyText(raw);
      } catch { /* the page was removed */ }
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

// The words of a learning chunk, their stems, and filename words, made once per chunk.
const wordCache = new WeakMap<KnowledgeChunk, { words: string[]; stems: string[]; fileWords: string[]; partFactor: number; isRepoKnowledge: boolean }>();
function chunkWords(c: KnowledgeChunk) {
  let w = wordCache.get(c);
  if (!w) {
    const words = c.text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const part = Number(/-part(\d+)\.md$/.exec(c.source)?.[1] ?? 1);
    w = {
      words,
      stems: words.map(stem),
      fileWords: textWords(basename(c.source, '.md')),
      // At least 0.5: a part past 7 must stay findable.
      partFactor: Math.max(0.5, 1 - 0.08 * (part - 1)),
      isRepoKnowledge: c.source.startsWith('knowledge/'),
    };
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
      if (hWords.some(w => matchesTerm(w, w, t))) score += 5;
      if (bWords.some(w => matchesTerm(w, w, t))) score += 1;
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
  if (!isPack(knowledge)) return 0;
  return (await bounded(knowledge.bodyReady, timeoutMs)) ?? 0;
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
      for (let i = 0; i < words.length; i++) if (matchesTerm(words[i]!, stems[i]!, t)) n++;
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
      const { fileWords, partFactor, isRepoKnowledge } = chunkWords(c);
      let score = 0;
      counts[i]!.forEach((n, k) => {
        const t = stemmed[k]!;
        if (n === 0) return;
        const inName = fileWords.some(w => matchesTerm(w, w, t));
        score += (n * 2.2 / (n + 1.2)) * weight[k]! + (inName ? 2 * weight[k]! : 0);
      });
      // A long generated page splits into parts, best items first: on a near tie, part 1 wins.
      const rawScore = score * partFactor;
      // Repo-verified knowledge/*.md pages take precedence over vendor/rs-sdk/learnings/*.md.
      const rankScore = rawScore * (isRepoKnowledge ? 2.0 : 1.0);
      return { c, rawScore, rankScore };
    })
    .filter(s => s.rawScore > minScore)
    .sort((a, b) => b.rankScore - a.rankScore);

  const wikiMinScore = minScore > 0 ? Math.max(7, minScore * 2.8) : 0;
  const wikiLimit = Math.min(3, limit);
  const wikiHits = isPack(knowledge)
    ? (typeof knowledge.wiki.searchScored === 'function'
        ? knowledge.wiki.searchScored(query, wikiLimit, wikiMinScore)
        : knowledge.wiki.search(query, wikiLimit, wikiMinScore).map(r => ({ ...r, score: 15 })))
    : [];
  const wikiEntries = wikiHits.map(r => {
    const withWield = attachWieldNote(r.source, r.text, wield);
    return { source: r.source, text: selectWikiSections(withWield, stemmed, maxChars), rankScore: r.score * 0.65, titled: 'titled' in r && r.titled === true };
  });
  const learningEntries = scored.slice(0, limit).map(s => ({
    source: s.c.source,
    text: clipText(s.c.text, maxChars),
    rankScore: s.rankScore,
    titled: false,
  }));
  const all = [...learningEntries, ...wikiEntries]
    .sort((a, b) => b.rankScore - a.rankScore || (b.source.startsWith('knowledge/') ? 1 : 0) - (a.source.startsWith('knowledge/') ? 1 : 0));
  const results = all.slice(0, limit);
  // The page that the query names by its full title always has a place.
  const named = all.find(r => r.titled);
  if (named && !results.includes(named)) results[results.length - 1] = named;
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
