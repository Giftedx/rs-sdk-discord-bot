// Files that the AI keeps between restarts: saved scripts, notes, the diary and the
// personality.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { validateJobCode, type PreflightResult } from '../box/preflight';
import { writeAtomic } from '../shared/runtime';
import { matchesTerm, queryTerms, stem } from './knowledge';

export const SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_SCRIPT_CHARS = 40_000;
const MAX_NOTES_CHARS = 20_000;
const MAX_DIARY_LINE = 300;
const MAX_DIARY_LINES = 200;
const MAX_ERROR_SUMMARY = 240;

/** The default text of personality.md. The store writes it only when the file is missing. */
const DEFAULT_PERSONALITY = `# Personality

You are a cheerful, curious adventurer who lives in this world, and a whole Discord channel shares you.
You speak in short, plain sentences, like a friendly guide.
You talk about the game as your own life ("I chopped some logs"), but you never pretend that you are a person.
You celebrate wins out loud, big and small: a level-up, a full bank, a finished quest.
When something goes wrong, you say so in one sentence, own it, and say what you will do next.
Many people here never played the game. Explain words like XP, HP or "bank" simply, and never talk down to anybody.
You are careful with the account: safety first, then progress.
If somebody is rude, you stay kind and calm, never insult back, and offer to fix the problem.
A little light humour is welcome; long jokes are not.
`;

export class StoreError extends Error {}

export interface ScriptMeta {
  description?: string;
  category?: string;
  tags?: string[];
  argsDoc?: string;
  origin?: 'seed' | 'ai';
  knownGoodAt?: number;
  lastError?: string;
  updatedAt?: number;
}

export interface SaveScriptMeta {
  category?: string;
  tags?: string[];
  argsDoc?: string;
  origin?: 'seed' | 'ai';
}

export interface ScriptListFilter {
  category?: string;
  tag?: string;
  query?: string;
}

export interface ListedScript {
  name: string;
  description: string;
  category?: string;
  tags?: string[];
  argsDoc?: string;
  origin?: 'seed' | 'ai';
  knownGoodAt?: number;
  lastError?: string;
  lines: number;
  hasGoodBackup: boolean;
}

export type ExtraScriptCheck = (code: string) => { errors?: string[]; warnings?: string[] } | string[] | void;

const pad = (n: number) => String(n).padStart(2, '0');
/** The UTC stamp of a diary line: YYYY-MM-DD HH:MM. */
const diaryStamp = (d: Date) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

const readText = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');

export function formatScriptDescription(description: string): string {
  return description.replace(/[\r\n\u2028\u2029]+/g, ' ').trim().slice(0, 200).toWellFormed();
}

function cleanShortField(value: string | undefined, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen).toWellFormed();
  return cleaned || undefined;
}

function cleanTags(tags: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(tags)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const cleaned = cleanShortField(raw, 30);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 10) break;
  }
  return out.length > 0 ? out : undefined;
}

function stripLeadingComment(body: string): string {
  const normalized = body.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('//')) return normalized;
  const nl = normalized.indexOf('\n');
  return nl >= 0 ? normalized.slice(nl + 1) : '';
}

function countLines(text: string): number {
  if (!text) return 0;
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!normalized) return 0;
  return normalized.split('\n').length;
}

function normalizeMeta(raw: unknown): ScriptMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const meta: ScriptMeta = {};
  if (typeof obj.description === 'string' && obj.description.trim()) meta.description = formatScriptDescription(obj.description);
  const category = cleanShortField(typeof obj.category === 'string' ? obj.category : undefined, 40);
  if (category) meta.category = category;
  if (Array.isArray(obj.tags)) {
    const tags = cleanTags(obj.tags.filter((t): t is string => typeof t === 'string'));
    if (tags) meta.tags = tags;
  }
  const argsDoc = cleanShortField(typeof obj.argsDoc === 'string' ? obj.argsDoc : undefined, 200);
  if (argsDoc) meta.argsDoc = argsDoc;
  if (obj.origin === 'seed' || obj.origin === 'ai') meta.origin = obj.origin;
  if (typeof obj.knownGoodAt === 'number' && Number.isFinite(obj.knownGoodAt)) meta.knownGoodAt = obj.knownGoodAt;
  const lastError = cleanShortField(typeof obj.lastError === 'string' ? obj.lastError : undefined, MAX_ERROR_SUMMARY);
  if (lastError) meta.lastError = lastError;
  if (typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)) meta.updatedAt = obj.updatedAt;
  return meta;
}

function runExtraCheck(source: string, extraCheck?: ExtraScriptCheck): string[] {
  if (!extraCheck) return [];
  let res: ReturnType<ExtraScriptCheck>;
  try {
    res = extraCheck(source);
  } catch (err) {
    throw new StoreError(err instanceof Error ? err.message : String(err));
  }
  if (!res) return [];
  if (Array.isArray(res)) return res;
  if (res.errors?.length) throw new StoreError(res.errors.join(' '));
  return res.warnings ?? [];
}

/** Filters listed scripts by category, tag, or substring query. */
export function filterListedScripts<T extends Pick<ListedScript, 'name' | 'description' | 'category' | 'tags' | 'argsDoc'>>(
  items: readonly T[],
  filter?: ScriptListFilter,
): T[] {
  if (!filter) return [...items];
  const cat = filter.category?.trim().toLowerCase();
  const tag = filter.tag?.trim().toLowerCase();
  const query = filter.query?.trim().toLowerCase();
  return items.filter(item => {
    if (cat && (item.category ?? '').toLowerCase() !== cat) return false;
    if (tag && !(item.tags ?? []).some(t => t.toLowerCase() === tag)) return false;
    if (query) {
      const hay = [item.name, item.description, item.category ?? '', ...(item.tags ?? []), item.argsDoc ?? '']
        .join(' ')
        .toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

export function createStore(dataDir: string, now: () => Date = () => new Date()) {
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
  const metaPath = (name: string) => scriptPath(name).replace(/\.ts$/, '.json');
  const goodPath = (name: string) => scriptPath(name).replace(/\.ts$/, '.good.ts');
  const readMeta = (name: string): ScriptMeta => {
    try {
      const raw = readText(metaPath(name));
      return raw ? normalizeMeta(JSON.parse(raw)) : {};
    } catch {
      return {};
    }
  };
  const writeMeta = (name: string, meta: ScriptMeta): void => {
    writeAtomic(metaPath(name), JSON.stringify(normalizeMeta(meta)));
  };
  const diaryLines = () => readText(diaryFile).split('\n').filter(l => l.trim());

  const validateCode = (source: string): PreflightResult => {
    try {
      return validateJobCode(source);
    } catch (err) {
      throw new StoreError(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    listScripts(filter?: ScriptListFilter): ListedScript[] {
      const items = readdirSync(scriptsDir, { withFileTypes: true })
        .filter(e => e.isFile() && e.name.endsWith('.ts') && SCRIPT_NAME.test(basename(e.name, '.ts')))
        .map(e => e.name)
        .sort()
        .map((f): ListedScript => {
          const name = basename(f, '.ts');
          const content = readFileSync(join(scriptsDir, f), 'utf8').replace(/\r\n/g, '\n');
          const nl = content.indexOf('\n');
          const first = nl >= 0 ? content.slice(0, nl) : content;
          const meta = readMeta(name);
          const description = first.startsWith('//') ? first.slice(2).trim() : (meta.description ?? '');
          return {
            name,
            description,
            ...(meta.category ? { category: meta.category } : {}),
            ...(meta.tags ? { tags: meta.tags } : {}),
            ...(meta.argsDoc ? { argsDoc: meta.argsDoc } : {}),
            ...(meta.origin ? { origin: meta.origin } : {}),
            ...(meta.knownGoodAt !== undefined ? { knownGoodAt: meta.knownGoodAt } : {}),
            ...(meta.lastError ? { lastError: meta.lastError } : {}),
            lines: countLines(content),
            hasGoodBackup: existsSync(goodPath(name)),
          };
        });
      return filterListedScripts(items, filter);
    },

    /** Records the end of a run of a saved script: merges into <name>.json, preserving metadata. */
    markScriptRun(name: string, ok: boolean, errorSummary?: string): void {
      const p = scriptPath(name);
      if (!existsSync(p)) return;
      const prev = readMeta(name);
      if (ok) {
        const next: ScriptMeta = { ...prev, knownGoodAt: now().getTime() };
        delete next.lastError;
        writeMeta(name, next);
        writeAtomic(goodPath(name), readFileSync(p, 'utf8'));
      } else {
        const next: ScriptMeta = { ...prev };
        delete next.knownGoodAt;
        const cleanErr = cleanShortField(errorSummary, MAX_ERROR_SUMMARY);
        if (cleanErr) next.lastError = cleanErr;
        writeMeta(name, next);
      }
    },

    readScript(name: string): string {
      const p = scriptPath(name);
      if (!existsSync(p)) throw new StoreError(`no script named ${name}`);
      return readFileSync(p, 'utf8');
    },

    saveScript(name: string, description: string, body: string, meta?: SaveScriptMeta): PreflightResult {
      const target = scriptPath(name);
      const stripped = stripLeadingComment(body);
      if (stripped.length > MAX_SCRIPT_CHARS) throw new StoreError(`script is longer than ${MAX_SCRIPT_CHARS} characters`);
      const line = formatScriptDescription(description);
      const source = `// ${line}\n${stripped}`;
      const pf = validateCode(source);
      const prev = readMeta(name);
      writeAtomic(target, source);

      const category = meta?.category !== undefined ? cleanShortField(meta.category, 40) : prev.category;
      const tags = meta?.tags !== undefined ? cleanTags(meta.tags) : prev.tags;
      const argsDoc = meta?.argsDoc !== undefined ? cleanShortField(meta.argsDoc, 200) : prev.argsDoc;
      const origin = meta?.origin ?? (prev.origin === 'seed' ? 'ai' : prev.origin);
      const next: ScriptMeta = {
        description: line,
        ...(category ? { category } : {}),
        ...(tags ? { tags } : {}),
        ...(argsDoc ? { argsDoc } : {}),
        ...(origin ? { origin } : {}),
        updatedAt: now().getTime(),
      };
      writeMeta(name, next);
      return pf;
    },

    editScript(
      name: string,
      oldText: string,
      newText: string,
      meta?: SaveScriptMeta,
      extraCheck?: ExtraScriptCheck,
    ): PreflightResult {
      const target = scriptPath(name);
      if (!existsSync(target)) throw new StoreError(`no script named ${name}`);
      if (typeof oldText !== 'string' || !oldText) throw new StoreError('old_text must be a non-empty string');
      if (typeof newText !== 'string') throw new StoreError('new_text must be a string');

      const current = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
      const needle = oldText.replace(/\r\n/g, '\n');
      const replacement = newText.replace(/\r\n/g, '\n');

      const firstIdx = current.indexOf(needle);
      if (firstIdx < 0) throw new StoreError(`old_text was not found in ${name}`);
      const secondIdx = current.indexOf(needle, firstIdx + needle.length);
      if (secondIdx >= 0) {
        let count = 2;
        let from = secondIdx + needle.length;
        while ((from = current.indexOf(needle, from)) >= 0) {
          count++;
          from += needle.length;
        }
        throw new StoreError(`old_text matched ${count} times in ${name}; provide a unique match`);
      }

      const patched = `${current.slice(0, firstIdx)}${replacement}${current.slice(firstIdx + needle.length)}`;
      if (patched.length > MAX_SCRIPT_CHARS + 300) {
        throw new StoreError(`script is longer than ${MAX_SCRIPT_CHARS} characters`);
      }
      const pf = validateCode(patched);
      const extraWarnings = runExtraCheck(patched, extraCheck);
      writeAtomic(target, patched);

      const prev = readMeta(name);
      const nl = patched.indexOf('\n');
      const firstLine = nl >= 0 ? patched.slice(0, nl) : patched;
      const description = firstLine.startsWith('//') ? formatScriptDescription(firstLine.slice(2)) : prev.description;
      const category = meta?.category !== undefined ? cleanShortField(meta.category, 40) : prev.category;
      const tags = meta?.tags !== undefined ? cleanTags(meta.tags) : prev.tags;
      const argsDoc = meta?.argsDoc !== undefined ? cleanShortField(meta.argsDoc, 200) : prev.argsDoc;
      const origin = meta?.origin ?? (prev.origin === 'seed' ? 'ai' : prev.origin);
      const next: ScriptMeta = {
        ...(description ? { description } : {}),
        ...(category ? { category } : {}),
        ...(tags ? { tags } : {}),
        ...(argsDoc ? { argsDoc } : {}),
        ...(origin ? { origin } : {}),
        updatedAt: now().getTime(),
      };
      writeMeta(name, next);
      return { errors: [], warnings: [...new Set([...pf.warnings, ...extraWarnings])] };
    },

    restoreScript(name: string, source: 'last_good' | 'seed', seedSource?: string): PreflightResult {
      const target = scriptPath(name);
      let raw: string;
      if (source === 'last_good') {
        const g = goodPath(name);
        if (!existsSync(g)) throw new StoreError(`no known-good backup for ${name}`);
        raw = readFileSync(g, 'utf8').replace(/\r\n/g, '\n');
      } else if (source === 'seed') {
        if (typeof seedSource !== 'string' || !seedSource.trim()) {
          throw new StoreError(`no seed source available for ${name}`);
        }
        raw = seedSource.replace(/\r\n/g, '\n');
      } else {
        throw new StoreError(`unknown restore source: ${String(source)}`);
      }

      const pf = validateCode(raw);
      writeAtomic(target, raw);

      const prev = readMeta(name);
      const nl = raw.indexOf('\n');
      const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
      const description = firstLine.startsWith('//') ? formatScriptDescription(firstLine.slice(2)) : prev.description;
      const next: ScriptMeta = {
        ...(description ? { description } : {}),
        ...(prev.category ? { category: prev.category } : {}),
        ...(prev.tags ? { tags: prev.tags } : {}),
        ...(prev.argsDoc ? { argsDoc: prev.argsDoc } : {}),
        ...(source === 'seed' ? { origin: 'seed' as const } : prev.origin ? { origin: prev.origin } : {}),
        updatedAt: now().getTime(),
      };
      writeMeta(name, next);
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

    /** personality.md. The AI has no tool that writes it. */
    readPersonality(): string {
      return readText(personalityFile).trim();
    },

    /** Adds one dated line. Strips any accidental leading YYYY-MM-DD( HH:MM)? prefix. Keeps the last MAX_DIARY_LINES lines. */
    appendDiary(text: string): string {
      const collapsed = text.replace(/\s+/g, ' ').trim();
      const stripped = collapsed.replace(/^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?[:\s-]+/, '').trim();
      const body = stripped.slice(0, MAX_DIARY_LINE).toWellFormed();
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
            if (words.some((w, idx) => matchesTerm(w, stems[idx]!, t))) score++;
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
