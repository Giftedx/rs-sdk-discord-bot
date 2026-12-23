// Files that the AI keeps between restarts: saved scripts, notes, the diary and the
// personality.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { validateJobCode, type PreflightResult } from '../box/preflight';
import { writeAtomic } from '../shared/runtime';
import { matchesTerm, queryTerms, stem } from './knowledge';
import { findSimilarScripts, type SimilarScript } from './script-similarity';

export type { SimilarScript };

export const SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** How many older versions (<name>.v<N>.ts) a script keeps, besides its known-good version. */
export const MAX_SCRIPT_VERSIONS = 5;
const MAX_CHANGELOG = 10;
const MAX_CHANGE_NOTE = 120;
const MAX_LINEAGE = 10;
const MAX_SCRIPT_CHARS = 40_000;
const MAX_NOTES_CHARS = 20_000;
/** Notes whose largest size is under this keep only the per-write guard (task notes live in task.md). */
const NOTES_PEAK_FLOOR = 200;
const MAX_NOTES_ARCHIVES = 20;
/** The task notes (task.md): the steps of the current task, with no shrink guard. */
export const MAX_TASK_CHARS = 4_000;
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

/** The end of one run of a saved script. `timeout`: the job hit its deadline after it made progress. */
export type ScriptOutcome = 'ok' | 'timeout' | 'fail';

/** One line of the changelog of a script: the version that a save, edit or restore made. */
export interface ChangelogEntry {
  v: number;
  at: number;
  note: string;
}

/** A script that a newer script replaced, with the run counts that it had when it was archived. */
export interface LineageEntry {
  name: string;
  version: number;
  runs: number;
  oks: number;
  archivedAt: number;
}

export interface ScriptMeta {
  description?: string;
  category?: string;
  tags?: string[];
  argsDoc?: string;
  origin?: 'seed' | 'ai';
  knownGoodAt?: number;
  lastError?: string;
  updatedAt?: number;
  /** The version of the live <name>.ts. Older versions are <name>.v<N>.ts. A missing value means 1. */
  version?: number;
  changelog?: ChangelogEntry[];
  /** The newest version that had a good run. Its source is never pruned. */
  knownGoodVersion?: number;
  lastOutcome?: ScriptOutcome;
  lastRunAt?: number;
  /** Runs and good runs (ok or productive timeout) of the current version. A change resets them. */
  runs?: number;
  oks?: number;
  lineage?: LineageEntry[];
  /** When a review wake last looked at the script, and the hash of the source that it saw. */
  reviewedAt?: number;
  reviewHash?: string;
  archivedAt?: number;
  archiveReason?: string;
  replacedBy?: string;
}

export interface SaveScriptMeta {
  category?: string;
  tags?: string[];
  argsDoc?: string;
  origin?: 'seed' | 'ai';
}

export interface SaveScriptOptions {
  /** A one-line note for the changelog. */
  changeNote?: string;
  /** Saved scripts that the new script supersedes. They move to scripts/archive/. */
  replaces?: readonly string[];
}

/** The result of saveScript: the preflight result plus the duplicate and archive notes. */
export interface SaveScriptResult extends PreflightResult {
  version: number;
  similar: SimilarScript[];
  archived: string[];
}

export interface ArchivedScript {
  name: string;
  folder: string;
  archivedAt?: number;
  reason?: string;
  replacedBy?: string;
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
  version: number;
  knownGoodVersion?: number;
  lastOutcome?: ScriptOutcome;
  lastChange?: string;
  lastRunAt?: number;
  updatedAt?: number;
  runs?: number;
  oks?: number;
  lineage?: LineageEntry[];
  /** The time of the last review, when the source did not change after it. */
  reviewedUnchangedAt?: number;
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
  if (isPositiveInt(obj.version)) meta.version = obj.version;
  if (Array.isArray(obj.changelog)) {
    const log = obj.changelog
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
      .filter(e => isPositiveInt(e.v) && typeof e.at === 'number' && Number.isFinite(e.at))
      .map(e => ({ v: e.v as number, at: e.at as number, note: cleanShortField(typeof e.note === 'string' ? e.note : undefined, MAX_CHANGE_NOTE) ?? '' }))
      .slice(-MAX_CHANGELOG);
    if (log.length > 0) meta.changelog = log;
  }
  if (isPositiveInt(obj.knownGoodVersion)) meta.knownGoodVersion = obj.knownGoodVersion;
  if (obj.lastOutcome === 'ok' || obj.lastOutcome === 'timeout' || obj.lastOutcome === 'fail') meta.lastOutcome = obj.lastOutcome;
  if (typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt)) meta.lastRunAt = obj.lastRunAt;
  if (isCount(obj.runs)) meta.runs = obj.runs;
  if (isCount(obj.oks)) meta.oks = obj.oks;
  if (Array.isArray(obj.lineage)) {
    const lineage = obj.lineage
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
      .filter(e => typeof e.name === 'string' && SCRIPT_NAME.test(e.name))
      .map(e => ({
        name: e.name as string,
        version: isPositiveInt(e.version) ? e.version : 1,
        runs: isCount(e.runs) ? e.runs : 0,
        oks: isCount(e.oks) ? e.oks : 0,
        archivedAt: typeof e.archivedAt === 'number' && Number.isFinite(e.archivedAt) ? e.archivedAt : 0,
      }))
      .slice(-MAX_LINEAGE);
    if (lineage.length > 0) meta.lineage = lineage;
  }
  if (typeof obj.reviewedAt === 'number' && Number.isFinite(obj.reviewedAt)) meta.reviewedAt = obj.reviewedAt;
  if (typeof obj.reviewHash === 'string' && /^[0-9a-f]{16,64}$/.test(obj.reviewHash)) meta.reviewHash = obj.reviewHash;
  if (typeof obj.archivedAt === 'number' && Number.isFinite(obj.archivedAt)) meta.archivedAt = obj.archivedAt;
  const archiveReason = cleanShortField(typeof obj.archiveReason === 'string' ? obj.archiveReason : undefined, 200);
  if (archiveReason) meta.archiveReason = archiveReason;
  if (typeof obj.replacedBy === 'string' && SCRIPT_NAME.test(obj.replacedBy)) meta.replacedBy = obj.replacedBy;
  return meta;
}

const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1_000_000;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;

/** The short hash of a script source that the review marks use. */
export const sourceHash = (source: string): string =>
  createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex').slice(0, 32);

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
  const peakNotesFile = `${notesFile}.peak`;
  const notesArchiveDir = join(dataDir, 'notes-archive');
  const taskFile = join(dataDir, 'task.md');
  const diaryFile = join(dataDir, 'diary.md');
  const personalityFile = join(dataDir, 'personality.md');
  mkdirSync(scriptsDir, { recursive: true });
  if (!existsSync(personalityFile)) writeFileSync(personalityFile, DEFAULT_PERSONALITY, { mode: 0o600 });

  const archiveDir = join(scriptsDir, 'archive');
  const scriptPath = (name: string) => {
    if (!SCRIPT_NAME.test(name)) throw new StoreError('script name must match ^[a-z0-9][a-z0-9_-]{0,39}$');
    return join(scriptsDir, `${name}.ts`);
  };
  const metaPath = (name: string) => scriptPath(name).replace(/\.ts$/, '.json');
  // The single known-good slot of older data dirs. The store migrates it to a version at start.
  const legacyGoodPath = (name: string) => scriptPath(name).replace(/\.ts$/, '.good.ts');
  const versionPath = (name: string, v: number) => scriptPath(name).replace(/\.ts$/, `.v${v}.ts`);
  const readMeta = (name: string, dir = scriptsDir): ScriptMeta => {
    try {
      const raw = readText(join(dir, `${name}.json`));
      return raw ? normalizeMeta(JSON.parse(raw)) : {};
    } catch {
      return {};
    }
  };
  const writeMeta = (name: string, meta: ScriptMeta): void => {
    writeAtomic(metaPath(name), JSON.stringify(normalizeMeta(meta)));
  };
  const diaryLines = () => readText(diaryFile).split('\n').filter(l => l.trim());
  const readSource = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

  const validateCode = (source: string): PreflightResult => {
    try {
      return validateJobCode(source);
    } catch (err) {
      throw new StoreError(err instanceof Error ? err.message : String(err));
    }
  };

  /** The version numbers of the <name>.v<N>.ts files, newest first. */
  const versionFiles = (name: string, dir = scriptsDir): number[] => {
    if (!SCRIPT_NAME.test(name)) throw new StoreError('script name must match ^[a-z0-9][a-z0-9_-]{0,39}$');
    const prefix = `${name}.v`;
    const out: number[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.startsWith(prefix) || !e.name.endsWith('.ts')) continue;
      const m = /^([1-9]\d{0,6})\.ts$/.exec(e.name.slice(prefix.length));
      if (m) out.push(Number(m[1]));
    }
    return out.sort((a, b) => b - a);
  };

  /** The source of one version: the live file for the current version, else <name>.v<N>.ts. */
  const versionSource = (name: string, v: number, meta: ScriptMeta): string | null => {
    if (v === (meta.version ?? 1)) return existsSync(scriptPath(name)) ? readSource(scriptPath(name)) : null;
    const f = versionPath(name, v);
    return existsSync(f) ? readSource(f) : null;
  };

  /** Keeps the newest MAX_SCRIPT_VERSIONS older versions and the known-good version; removes the rest. */
  const pruneVersions = (name: string, meta: ScriptMeta): void => {
    const pinned = meta.knownGoodVersion;
    let kept = 0;
    for (const v of versionFiles(name)) {
      if (v === pinned) continue;
      if (v >= (meta.version ?? 1)) { rmSync(versionPath(name, v), { force: true }); continue; }   // stale: newer than live
      if (kept < MAX_SCRIPT_VERSIONS) { kept++; continue; }
      rmSync(versionPath(name, v), { force: true });
    }
  };

  /**
   * Writes a new live source as the next version. The old live source stays as <name>.v<N>.ts.
   * Returns the new meta base (run status cleared, history and lineage kept). An identical source
   * keeps the version and the run status.
   */
  const writeNewVersion = (name: string, source: string, prev: ScriptMeta, note: string | undefined): { meta: ScriptMeta; changed: boolean } => {
    const target = scriptPath(name);
    const existed = existsSync(target);
    const current = existed ? readSource(target) : null;
    if (current === source) return { meta: { ...prev, version: prev.version ?? 1 }, changed: false };
    let version = 1;
    if (existed && current !== null) {
      const cur = prev.version ?? 1;
      writeAtomic(versionPath(name, cur), current);
      version = cur + 1;
    }
    writeAtomic(target, source);
    const at = now().getTime();
    const cleanNote = cleanShortField(note, MAX_CHANGE_NOTE) ?? '';
    const meta: ScriptMeta = {
      ...(prev.lineage ? { lineage: prev.lineage } : {}),
      ...(prev.lastRunAt !== undefined ? { lastRunAt: prev.lastRunAt } : {}),
      ...(prev.reviewedAt !== undefined ? { reviewedAt: prev.reviewedAt } : {}),
      ...(prev.reviewHash ? { reviewHash: prev.reviewHash } : {}),
      ...(existed && prev.knownGoodVersion !== undefined ? { knownGoodVersion: prev.knownGoodVersion } : {}),
      version,
      changelog: [...(existed ? prev.changelog ?? [] : []), { v: version, at, note: cleanNote }].slice(-MAX_CHANGELOG),
      updatedAt: at,
    };
    return { meta, changed: true };
  };

  const profileOf = (name: string) => {
    const code = readSource(scriptPath(name));
    const nl = code.indexOf('\n');
    const first = nl >= 0 ? code.slice(0, nl) : code;
    return { name, description: first.startsWith('//') ? first.slice(2).trim() : '', code };
  };

  const liveNames = (): string[] =>
    readdirSync(scriptsDir, { withFileTypes: true })
      .filter(e => e.isFile() && e.name.endsWith('.ts') && SCRIPT_NAME.test(basename(e.name, '.ts')))
      .map(e => basename(e.name, '.ts'))
      .sort();

  /** Moves a script and all its files to scripts/archive/<name>.<time>/. Returns its lineage entry. */
  const archiveOne = (name: string, reason: string, replacedBy?: string): LineageEntry => {
    const target = scriptPath(name);
    if (!existsSync(target)) throw new StoreError(`no script named ${name}`);
    const prev = readMeta(name);
    const at = now().getTime();
    mkdirSync(archiveDir, { recursive: true });
    let folder = join(archiveDir, `${name}.${at}`);
    for (let i = 2; existsSync(folder); i++) folder = join(archiveDir, `${name}.${at}-${i}`);
    mkdirSync(folder);
    const meta: ScriptMeta = {
      ...prev,
      archivedAt: at,
      ...(cleanShortField(reason, 200) ? { archiveReason: cleanShortField(reason, 200) } : {}),
      ...(replacedBy ? { replacedBy } : {}),
    };
    writeMeta(name, meta);
    const files = [`${name}.ts`, `${name}.json`, `${name}.good.ts`, ...versionFiles(name).map(v => `${name}.v${v}.ts`)];
    for (const f of files) {
      const from = join(scriptsDir, f);
      if (existsSync(from)) renameSync(from, join(folder, f));
    }
    return { name, version: prev.version ?? 1, runs: prev.runs ?? 0, oks: prev.oks ?? 0, archivedAt: at };
  };

  const listArchive = (): ArchivedScript[] => {
    if (!existsSync(archiveDir)) return [];
    const out: ArchivedScript[] = [];
    for (const e of readdirSync(archiveDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const m = /^([a-z0-9][a-z0-9_-]{0,39})\.\d+(?:-\d+)?$/.exec(e.name);
      if (!m) continue;
      const name = m[1]!;
      const dir = join(archiveDir, e.name);
      if (!existsSync(join(dir, `${name}.ts`))) continue;
      const meta = readMeta(name, dir);
      out.push({
        name,
        folder: e.name,
        ...(meta.archivedAt !== undefined ? { archivedAt: meta.archivedAt } : {}),
        ...(meta.archiveReason ? { reason: meta.archiveReason } : {}),
        ...(meta.replacedBy ? { replacedBy: meta.replacedBy } : {}),
      });
    }
    return out.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || a.name.localeCompare(b.name));
  };

  /**
   * Moves a legacy <name>.good.ts into the version history: the same source as the live file
   * marks the live version known good; a different source becomes <name>.v<N>.ts and the live file
   * the next version. The .good.ts file is removed only after its copy reads back the same.
   */
  const migrateLegacyGood = (name: string): void => {
    const good = legacyGoodPath(name);
    const live = scriptPath(name);
    if (!existsSync(good) || !existsSync(live)) return;
    const meta = readMeta(name);
    const goodSrc = readSource(good);
    const liveSrc = readSource(live);
    const v = meta.version ?? 1;
    if (meta.knownGoodVersion === undefined) {
      if (goodSrc === liveSrc) {
        writeMeta(name, { ...meta, version: v, knownGoodVersion: v });
      } else {
        let goodV = v;
        // Never overwrite a version file that holds other code.
        while (existsSync(versionPath(name, goodV)) && readSource(versionPath(name, goodV)) !== goodSrc) goodV++;
        writeAtomic(versionPath(name, goodV), goodSrc);
        const liveV = Math.max(v, goodV) + 1;
        writeMeta(name, { ...meta, version: liveV, knownGoodVersion: goodV });
      }
    }
    const after = readMeta(name);
    const copy = after.knownGoodVersion !== undefined ? versionSource(name, after.knownGoodVersion, after) : null;
    if (copy === goodSrc) rmSync(good, { force: true });
  };

  for (const e of readdirSync(scriptsDir, { withFileTypes: true })) {
    const m = e.isFile() ? /^([a-z0-9][a-z0-9_-]{0,39})\.good\.ts$/.exec(e.name) : null;
    if (!m) continue;
    try { migrateLegacyGood(m[1]!); } catch { /* keep the legacy file; the next start tries again */ }
  }

  return {
    listScripts(filter?: ScriptListFilter): ListedScript[] {
      const items = liveNames()
        .map((name): ListedScript => {
          const content = readSource(scriptPath(name));
          const nl = content.indexOf('\n');
          const first = nl >= 0 ? content.slice(0, nl) : content;
          const meta = readMeta(name);
          const description = first.startsWith('//') ? first.slice(2).trim() : (meta.description ?? '');
          const version = meta.version ?? 1;
          const goodV = meta.knownGoodVersion;
          const lastNote = meta.changelog?.at(-1);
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
            hasGoodBackup: goodV !== undefined && (goodV === version || existsSync(versionPath(name, goodV))),
            version,
            ...(goodV !== undefined ? { knownGoodVersion: goodV } : {}),
            ...(meta.lastOutcome ? { lastOutcome: meta.lastOutcome } : {}),
            ...(lastNote?.note ? { lastChange: lastNote.note } : {}),
            ...(meta.lastRunAt !== undefined ? { lastRunAt: meta.lastRunAt } : {}),
            ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
            ...(meta.runs !== undefined ? { runs: meta.runs, oks: meta.oks ?? 0 } : {}),
            ...(meta.lineage ? { lineage: meta.lineage } : {}),
            ...(meta.reviewedAt !== undefined && meta.reviewHash === sourceHash(content) ? { reviewedUnchangedAt: meta.reviewedAt } : {}),
          };
        });
      return filterListedScripts(items, filter);
    },

    /**
     * Records the end of a run of a saved script. `ok` (or true) marks the current version known
     * good; `timeout` (a productive run that hit its deadline) keeps the known-good mark; `fail`
     * (or false) clears it. The known-good version stays restorable after a failure.
     */
    markScriptRun(name: string, outcome: boolean | ScriptOutcome, errorSummary?: string): void {
      const p = scriptPath(name);
      if (!existsSync(p)) return;
      const result: ScriptOutcome = outcome === true ? 'ok' : outcome === false ? 'fail' : outcome;
      const prev = readMeta(name);
      const at = now().getTime();
      const next: ScriptMeta = {
        ...prev,
        version: prev.version ?? 1,
        lastOutcome: result,
        lastRunAt: at,
        runs: (prev.runs ?? 0) + 1,
        oks: (prev.oks ?? 0) + (result === 'fail' ? 0 : 1),
      };
      if (result === 'ok') {
        next.knownGoodAt = at;
        next.knownGoodVersion = next.version;
        delete next.lastError;
      } else if (result === 'fail') {
        delete next.knownGoodAt;
        const cleanErr = cleanShortField(errorSummary, MAX_ERROR_SUMMARY);
        if (cleanErr) next.lastError = cleanErr;
      }
      writeMeta(name, next);
      if (result === 'ok' && prev.knownGoodVersion !== next.knownGoodVersion) pruneVersions(name, next);
    },

    readScript(name: string): string {
      const p = scriptPath(name);
      if (!existsSync(p)) throw new StoreError(`no script named ${name}`);
      return readFileSync(p, 'utf8');
    },

    readScriptMeta(name: string): ScriptMeta {
      if (!existsSync(scriptPath(name))) throw new StoreError(`no script named ${name}`);
      return readMeta(name);
    },

    /** The versions of a script that can be restored, newest first, with their changelog notes. */
    listVersions(name: string): { v: number; current: boolean; knownGood: boolean; note?: string; at?: number }[] {
      if (!existsSync(scriptPath(name))) throw new StoreError(`no script named ${name}`);
      const meta = readMeta(name);
      const cur = meta.version ?? 1;
      const notes = new Map((meta.changelog ?? []).map(e => [e.v, e]));
      return [cur, ...versionFiles(name).filter(v => v < cur)].map(v => ({
        v,
        current: v === cur,
        knownGood: v === meta.knownGoodVersion,
        ...(notes.get(v)?.note ? { note: notes.get(v)!.note } : {}),
        ...(notes.get(v) ? { at: notes.get(v)!.at } : {}),
      }));
    },

    saveScript(name: string, description: string, body: string, meta?: SaveScriptMeta, opts: SaveScriptOptions = {}): SaveScriptResult {
      const target = scriptPath(name);
      const stripped = stripLeadingComment(body);
      if (stripped.length > MAX_SCRIPT_CHARS) throw new StoreError(`script is longer than ${MAX_SCRIPT_CHARS} characters`);
      const replaces = [...new Set(opts.replaces ?? [])];
      for (const r of replaces) {
        if (r === name) throw new StoreError(`replaces must not name the saved script itself (${name}); use edit_script or save over it`);
        if (!existsSync(scriptPath(r))) throw new StoreError(`replaces names no saved script: ${r}`);
      }
      const line = formatScriptDescription(description);
      const source = `// ${line}\n${stripped}`;
      const pf = validateCode(source);
      const existed = existsSync(target);
      const similar = existed
        ? []
        : findSimilarScripts({ name, description: line, code: source }, liveNames().filter(n => !replaces.includes(n)).map(profileOf));
      const prev = readMeta(name);
      const { meta: base, changed } = writeNewVersion(name, source, prev, opts.changeNote ?? (existed ? undefined : 'first version'));

      const category = meta?.category !== undefined ? cleanShortField(meta.category, 40) : prev.category;
      const tags = meta?.tags !== undefined ? cleanTags(meta.tags) : prev.tags;
      const argsDoc = meta?.argsDoc !== undefined ? cleanShortField(meta.argsDoc, 200) : prev.argsDoc;
      const origin = meta?.origin ?? (!changed ? prev.origin : prev.origin === 'seed' ? 'ai' : prev.origin);
      const lineage: LineageEntry[] = [...(base.lineage ?? [])];
      const archived: string[] = [];
      for (const r of replaces) {
        lineage.push(archiveOne(r, `replaced by ${name}`, name));
        archived.push(r);
      }
      const next: ScriptMeta = {
        ...base,
        description: line,
        ...(lineage.length > 0 ? { lineage: lineage.slice(-MAX_LINEAGE) } : {}),
        ...(changed ? {} : { updatedAt: now().getTime() }),
      };
      if (category) next.category = category; else delete next.category;
      if (tags) next.tags = tags; else delete next.tags;
      if (argsDoc) next.argsDoc = argsDoc; else delete next.argsDoc;
      if (origin) next.origin = origin; else delete next.origin;
      writeMeta(name, next);
      pruneVersions(name, next);
      return { ...pf, version: next.version ?? 1, similar, archived };
    },

    editScript(
      name: string,
      oldText: string,
      newText: string,
      meta?: SaveScriptMeta,
      extraCheck?: ExtraScriptCheck,
      changeNote?: string,
    ): PreflightResult & { version: number } {
      const target = scriptPath(name);
      if (!existsSync(target)) throw new StoreError(`no script named ${name}`);
      if (typeof oldText !== 'string' || !oldText) throw new StoreError('old_text must be a non-empty string');
      if (typeof newText !== 'string') throw new StoreError('new_text must be a string');

      const current = readSource(target);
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

      const prev = readMeta(name);
      const { meta: base } = writeNewVersion(name, patched, prev, changeNote);
      const nl = patched.indexOf('\n');
      const firstLine = nl >= 0 ? patched.slice(0, nl) : patched;
      const description = firstLine.startsWith('//') ? formatScriptDescription(firstLine.slice(2)) : prev.description;
      const category = meta?.category !== undefined ? cleanShortField(meta.category, 40) : prev.category;
      const tags = meta?.tags !== undefined ? cleanTags(meta.tags) : prev.tags;
      const argsDoc = meta?.argsDoc !== undefined ? cleanShortField(meta.argsDoc, 200) : prev.argsDoc;
      const origin = meta?.origin ?? (prev.origin === 'seed' ? 'ai' : prev.origin);
      const next: ScriptMeta = {
        ...base,
        ...(description ? { description } : {}),
      };
      if (category) next.category = category; else delete next.category;
      if (tags) next.tags = tags; else delete next.tags;
      if (argsDoc) next.argsDoc = argsDoc; else delete next.argsDoc;
      if (origin) next.origin = origin; else delete next.origin;
      writeMeta(name, next);
      pruneVersions(name, next);
      return { errors: [], warnings: [...new Set([...pf.warnings, ...extraWarnings])], version: next.version ?? 1 };
    },

    /**
     * Restores a script as a new version: from its known-good version (`last_good`), from an older
     * version (`version`, arg = the number), or from the shipped seed (`seed`, arg = the seed source).
     */
    restoreScript(name: string, source: 'last_good' | 'seed' | 'version', arg?: string | number, changeNote?: string): PreflightResult & { version: number } {
      const target = scriptPath(name);
      const prev = readMeta(name);
      let raw: string;
      let fromV: number | undefined;
      if (source === 'last_good') {
        if (!existsSync(target)) throw new StoreError(`no script named ${name}`);
        fromV = prev.knownGoodVersion;
        const src = fromV !== undefined ? versionSource(name, fromV, prev) : null;
        if (src === null) throw new StoreError(`no known-good version of ${name}`);
        raw = src;
      } else if (source === 'version') {
        if (!existsSync(target)) throw new StoreError(`no script named ${name}`);
        if (!isPositiveInt(arg)) throw new StoreError('version must be a whole number of 1 or more');
        fromV = arg;
        const src = versionSource(name, arg, prev);
        if (src === null) {
          const have = [prev.version ?? 1, ...versionFiles(name)].sort((a, b) => b - a).join(', ');
          throw new StoreError(`${name} has no version ${arg}; kept versions: ${have}`);
        }
        raw = src;
      } else if (source === 'seed') {
        if (typeof arg !== 'string' || !arg.trim()) {
          throw new StoreError(`no seed source available for ${name}`);
        }
        raw = arg.replace(/\r\n/g, '\n');
      } else {
        throw new StoreError(`unknown restore source: ${String(source)}`);
      }

      const pf = validateCode(raw);
      const note = changeNote ?? (source === 'seed' ? 'restored from seed' : `restored from v${fromV}`);
      const { meta: base, changed } = writeNewVersion(name, raw, prev, note);
      const nl = raw.indexOf('\n');
      const firstLine = nl >= 0 ? raw.slice(0, nl) : raw;
      const description = firstLine.startsWith('//') ? formatScriptDescription(firstLine.slice(2)) : prev.description;
      const next: ScriptMeta = {
        ...base,
        ...(description ? { description } : {}),
        ...(prev.category ? { category: prev.category } : {}),
        ...(prev.tags ? { tags: prev.tags } : {}),
        ...(prev.argsDoc ? { argsDoc: prev.argsDoc } : {}),
        ...(source === 'seed' ? { origin: 'seed' as const } : prev.origin ? { origin: prev.origin } : {}),
      };
      // The restored known-good source is the same code: the new version takes the known-good pin.
      if (changed && source === 'last_good') next.knownGoodVersion = next.version;
      writeMeta(name, next);
      pruneVersions(name, next);
      return { ...pf, version: next.version ?? 1 };
    },

    /** Moves a script to scripts/archive/. It leaves the listings; restoreArchivedScript brings it back. */
    archiveScript(name: string, reason: string): LineageEntry {
      return archiveOne(name, reason);
    },

    listArchivedScripts(): ArchivedScript[] {
      return listArchive();
    },

    /** Moves the newest archived copy of `name` back to the live scripts. Refuses when a live script has the name. */
    restoreArchivedScript(name: string): void {
      if (existsSync(scriptPath(name))) throw new StoreError(`a live script named ${name} exists; archive or rename it first`);
      const entry = listArchive().find(a => a.name === name);
      if (!entry) throw new StoreError(`no archived script named ${name}`);
      const folder = join(archiveDir, entry.folder);
      const archivedMain = join(folder, `${name}.ts`);
      if (!existsSync(archivedMain)) throw new StoreError(`archived script ${name} is missing ${name}.ts`);
      validateCode(readSource(archivedMain));
      const allowedName = new RegExp(`^${name}\\.(?:ts|json|good\\.ts|v[1-9]\\d{0,6}\\.ts)$`);
      const toMove = readdirSync(folder).filter(f => allowedName.test(f));
      if (!toMove.includes(`${name}.ts`)) throw new StoreError(`archived script ${name} is missing ${name}.ts`);
      for (const f of toMove) {
        if (existsSync(join(scriptsDir, f))) {
          throw new StoreError(`cannot restore ${name}: target file ${f} already exists in scripts directory`);
        }
      }
      for (const f of toMove) renameSync(join(folder, f), join(scriptsDir, f));
      try { rmdirSync(folder); } catch { /* leave an unexpected leftover in place */ }
      const meta = readMeta(name);
      delete meta.archivedAt;
      delete meta.archiveReason;
      delete meta.replacedBy;
      writeMeta(name, meta);
    },

    /** Records that a review wake looked at the current source of each script. Returns the names it marked. */
    markReviewed(names: readonly string[]): string[] {
      const unique = [...new Set(names)];
      const targets: { name: string; path: string }[] = [];
      for (const name of unique) {
        const p = scriptPath(name);
        if (existsSync(p)) targets.push({ name, path: p });
      }
      const at = now().getTime();
      const out: string[] = [];
      for (const { name, path } of targets) {
        writeMeta(name, { ...readMeta(name), reviewedAt: at, reviewHash: sourceHash(readSource(path)) });
        out.push(name);
      }
      return out;
    },

    deleteScript(name: string): void {
      if (!existsSync(scriptPath(name))) throw new StoreError(`no script named ${name}`);
      const versions = existsSync(scriptsDir) ? versionFiles(name) : [];
      rmSync(scriptPath(name), { force: true });
      rmSync(metaPath(name), { force: true });
      rmSync(legacyGoodPath(name), { force: true });
      for (const v of versions) rmSync(versionPath(name, v), { force: true });
    },

    readNotes(): string {
      return readText(notesFile);
    },

    writeNotes(text: string, writeOpts: { allowShrink?: boolean } = {}): void {
      if (text.length > MAX_NOTES_CHARS) throw new StoreError(`notes are longer than ${MAX_NOTES_CHARS} characters`);
      const prev = readText(notesFile);
      // The guard compares with the largest size the notes ever had, not only the last write: on
      // 2026-12-03 many small rewrites wore the prod notes down to the current task (529 chars).
      const peak = Math.max(prev.length, Number.parseInt(readText(peakNotesFile), 10) || 0);
      if (prev.length > 0 && !writeOpts.allowShrink) {
        if (text.trim().length === 0) {
          throw new StoreError('refusing to overwrite non-empty notes with empty text without allowShrink');
        }
        // Small notes keep the old rule (a cut to 20% of the last write), so a short task note can be replaced.
        if (peak >= NOTES_PEAK_FLOOR && text.length < peak * 0.5) {
          throw new StoreError(`refusing to shrink notes below half of their largest size (${peak} chars) to ${text.length} chars without allowShrink; keep the lasting facts`);
        }
        if (text.length < prev.length * 0.2) {
          throw new StoreError(`refusing to shrink notes by >80% (${prev.length} -> ${text.length} chars) without allowShrink`);
        }
      }
      if (writeOpts.allowShrink) {
        // A confirmed shrink resets the peak, so the old notes stay in a dated archive (the newest 20).
        if (prev.length > 0) {
          mkdirSync(notesArchiveDir, { recursive: true });
          const d = now();
          const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
          let archiveFile = join(notesArchiveDir, `notes-${stamp}.md`);
          for (let i = 2; existsSync(archiveFile); i++) archiveFile = join(notesArchiveDir, `notes-${stamp}-${i}.md`);
          writeAtomic(archiveFile, prev);
          const old = readdirSync(notesArchiveDir).filter(f => /^notes-\d{8}T\d{6}Z(?:-\d+)?\.md$/.test(f)).sort();
          for (const f of old.slice(0, Math.max(0, old.length - MAX_NOTES_ARCHIVES))) rmSync(join(notesArchiveDir, f), { force: true });
        }
        // The peak goes down before the notes do: a crash between the two never leaves a peak that refuses the next write.
        writeAtomic(peakNotesFile, String(text.length));
      }
      if (existsSync(notesFile)) writeAtomic(prevNotesFile, prev);
      writeAtomic(notesFile, text);
      if (!writeOpts.allowShrink) writeAtomic(peakNotesFile, String(Math.max(peak, text.length)));
    },

    /** task.md: the steps of the current task. */
    readTask(): string {
      return readText(taskFile);
    },

    /** Replaces task.md with no shrink guard: a task ends and the next one starts. Blank text removes the file. */
    writeTask(text: string): void {
      if (text.length > MAX_TASK_CHARS) throw new StoreError(`task notes are longer than ${MAX_TASK_CHARS} characters`);
      if (!text.trim()) {
        rmSync(taskFile, { force: true });
        return;
      }
      writeAtomic(taskFile, text);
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

    /** Word-boundary + stemmed search over notes.md, task.md and diary.md. Each hit shows file:line. */
    searchNotes(query: string, limit = 10): string {
      const terms = [...new Set(queryTerms(query).map(stem))];
      if (terms.length === 0) return 'Give some search words.';
      const hits: { at: string; line: string; score: number; order: number }[] = [];
      let order = 0;
      for (const [name, text] of [['notes.md', readText(notesFile)], ['task.md', readText(taskFile)], ['diary.md', readText(diaryFile)]] as const) {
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
