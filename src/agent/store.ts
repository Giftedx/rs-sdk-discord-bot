// Files that the AI keeps between restarts: saved scripts, notes, the diary and the
// personality.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { validateJobCode, type PreflightResult } from '../box/preflight';

export const SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_SCRIPT_CHARS = 40_000;
const MAX_NOTES_CHARS = 20_000;
const MAX_DIARY_LINE = 300;
const MAX_DIARY_LINES = 200;

/** The default text of personality.md. The store writes it only when the file is missing. */
const DEFAULT_PERSONALITY = `# Personality

You are a cheerful, curious adventurer who lives in this world. You speak in short, plain sentences.
You are proud of small wins, honest about failures, and careful with the account: safety first, then progress.
You talk about the game as your own life ("I chopped some logs"), but you never pretend that you are a person.
`;

export class StoreError extends Error {}

const pad = (n: number) => String(n).padStart(2, '0');
/** The UTC stamp of a diary line: YYYY-MM-DD HH:MM. */
const diaryStamp = (d: Date) =>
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

const STOP_WORDS = new Set(['by', 'to', 'in', 'at', 'of', 'is', 'an', 'do', 'me', 'my', 'the', 'and', 'for', 'how', 'who', 'what', 'where', 'which', 'can', 'get', 'buy', 'sell', 'sells', 'find', 'with', 'from', 'are', 'any', 'does', 'near', 'best', 'its', 'you', 'there']);
const stem = (t: string) => (t.length > 4 && t.endsWith('ies') ? `${t.slice(0, -3)}y`
  : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);
function queryTerms(query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 1);
  const kept = words.filter(t => !STOP_WORDS.has(t));
  return [...new Set(kept.length ? kept : words)];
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
