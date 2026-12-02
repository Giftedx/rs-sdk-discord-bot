// The text files of the repository hold no invisible characters. A format character (\p{Cf}) or
// another default-ignorable code point renders as nothing, so a reviewer cannot see it in a diff,
// yet it changes what a string holds or what a regular expression matches. Write one as an escape
// (\u{200b}) instead. The one exception is an emoji sequence: U+FE0F (variation selector-16) right
// after an emoji, and U+200D (zero-width joiner) between two emoji, stay literal, as in the status
// card. The test reads the files from disk, not through git, so that it runs on every CI platform.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..', '..');

/**
 * Directories whose text files are checked, walked recursively. At the root, the Markdown files,
 * .env.example and the config text files present are checked.
 */
const DIRS = ['src', 'scripts', 'deploy', 'docs', 'knowledge', 'seed', '.github'];
const ROOT_TEXT_FILES = new Set([
  '.env.example', 'package.json', 'tsconfig.json', 'bunfig.toml', '.gitignore', '.gitattributes', '.editorconfig',
  '.dependency-cruiser.cjs', '.gitmodules',
]);
const isRootFile = (name: string) => name.endsWith('.md') || ROOT_TEXT_FILES.has(name);

/**
 * What .gitignore ignores (dependencies, secrets, logs, data), so that a local copy is never read.
 * These lists copy .gitignore by hand (plus .git itself): change them in the same commit as .gitignore.
 */
const IGNORED_DIRS = new Set(['node_modules', 'secrets', 'measurements', 'coverage', 'data', '.git', '.vscode', '.idea']);
const IGNORED_FILE = /^(?:\.env(?:\..*)?|.*\.env|.*\.(?:pem|key|log)|id_rsa.*|id_ed25519.*|.*\.sqlite(?:-wal|-shm)?|\.DS_Store|Thumbs\.db)$/;
const isIgnoredFile = (name: string) => name !== '.env.example' && IGNORED_FILE.test(name);
/** Binary formats, skipped. Every other file must be UTF-8 text (.editorconfig). */
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz)$/i;

const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const SKIN_TONE = /^\p{Emoji_Modifier}$/u;
const VS16 = 0xfe0f;
const ZWJ = 0x200d;

interface Hit { path: string; line: number; column: number; codePoint: number; before: string }

/**
 * Literal invisible characters that a file still holds, each named by its file, its code point and
 * the text right before it on its line. Write the character as an escape and remove its entry in the
 * same change: an entry that no longer matches fails the test.
 */
const PENDING: { path: string; codePoint: number; after: string }[] = [];

const hex = (cp: number) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
const show = (h: Hit) => `${h.path}:${h.line}:${h.column} ${hex(h.codePoint)}`;
const matches = (p: typeof PENDING[number], h: Hit) => p.path === h.path && p.codePoint === h.codePoint && h.before.endsWith(p.after);
const isPending = (h: Hit) => PENDING.some((p) => matches(p, h));
const is = (re: RegExp, cp: number | undefined) => cp !== undefined && re.test(String.fromCodePoint(cp));

/** The code point that ends right before UTF-16 index `i`, and the index where it starts. */
function codePointBefore(text: string, i: number): [number | undefined, number] {
  if (i <= 0) return [undefined, 0];
  const low = text.charCodeAt(i - 1);
  const pair = i >= 2 && low >= 0xdc00 && low <= 0xdfff && (text.charCodeAt(i - 2) & 0xfc00) === 0xd800;
  const start = pair ? i - 2 : i - 1;
  return [text.codePointAt(start), start];
}

/** U+FE0F right after an emoji, or U+200D between two emoji (the first may end in U+FE0F or a skin tone). */
function inEmojiSequence(text: string, i: number, cp: number): boolean {
  let [prev, start] = codePointBefore(text, i);
  if (cp === VS16) return is(PICTOGRAPHIC, prev);
  if (cp !== ZWJ) return false;
  if (prev === VS16 || is(SKIN_TONE, prev)) [prev] = codePointBefore(text, start);
  return is(PICTOGRAPHIC, prev) && is(PICTOGRAPHIC, text.codePointAt(i + 1));
}

/** Each invisible character of `text` outside an emoji sequence. Lines and columns count from 1, columns in code points. */
function invisibleChars(path: string, text: string): Hit[] {
  const out: Hit[] = [];
  for (const m of text.matchAll(INVISIBLE)) {
    const i = m.index!;
    const codePoint = m[0].codePointAt(0)!;
    if (inEmojiSequence(text, i, codePoint)) continue;
    const lineStart = text.lastIndexOf('\n', i - 1) + 1;
    const before = text.slice(lineStart, i);
    out.push({ path, line: text.slice(0, i).split('\n').length, column: Array.from(before).length + 1, codePoint, before });
  }
  return out;
}

/** The text files under DIRS and at the root, as paths relative to the root with '/' separators. */
function textFiles(): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(ROOT, rel), { withFileTypes: true })) {
      const path = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name)) walk(path);
      } else if (e.isFile() && !isIgnoredFile(e.name) && !BINARY.test(e.name)) {
        out.push(path);
      }
    }
  };
  for (const dir of DIRS) walk(dir);
  for (const e of readdirSync(ROOT, { withFileTypes: true })) if (e.isFile() && isRootFile(e.name)) out.push(e.name);
  return out.sort();
}

// ignoreBOM keeps a byte order mark in the text, so that the scan reports it (U+FEFF).
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface Scan { files: string[]; readErrors: string[]; notUtf8: string[]; hits: Hit[] }

/** The code of a failed read (ENOENT, EACCES), never its message or what the file holds. */
const errorCode = (err: unknown): string => {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'no error code';
};

/**
 * Reads and scans `files`, paths relative to `root` with '/' separators. A file that cannot be read
 * is reported as `path: code`, apart from a file that is read but is not UTF-8.
 */
function scanFiles(root: string, files: string[]): Scan {
  const readErrors: string[] = [];
  const notUtf8: string[] = [];
  const hits: Hit[] = [];
  for (const path of files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(root, path));
    } catch (err) {
      readErrors.push(`${path}: ${errorCode(err)}`);
      continue;
    }
    let text: string;
    try {
      text = utf8.decode(bytes);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;   // the fatal decoder throws a TypeError on bytes that are not UTF-8
      notUtf8.push(path);
      continue;
    }
    hits.push(...invisibleChars(path, text));
  }
  return { files, readErrors, notUtf8, hits };
}

let tree: Scan | undefined;

/** Reads and scans every text file once per run. */
function scanTree(): Scan {
  tree ??= scanFiles(ROOT, textFiles());
  return tree;
}

const cp = (...codePoints: number[]) => String.fromCodePoint(...codePoints);

describe('invisible characters in source text', () => {
  test('an invisible character is reported by file, line, column and code point', () => {
    const scan = (text: string) => invisibleChars('a.ts', text).map(show);
    expect(scan(`ok\nx${cp(0x200b)}y`)).toEqual(['a.ts:2:2 U+200B']);
    // Format characters and the other default-ignorable code points; a column counts an astral code point once.
    expect(scan(`a${cp(0xad)}b${cp(0x2060)}c${cp(0x202e)}d${cp(0xe0020)}e${cp(0x3164)}`)).toEqual([
      'a.ts:1:2 U+00AD', 'a.ts:1:4 U+2060', 'a.ts:1:6 U+202E', 'a.ts:1:8 U+E0020', 'a.ts:1:10 U+3164',
    ]);
    // A byte order mark at the start of a file.
    expect(scan(`${cp(0xfeff)}// x`)).toEqual(['a.ts:1:1 U+FEFF']);
  });

  test('U+FE0F after an emoji and U+200D between two emoji stay literal, and nowhere else', () => {
    const scan = (text: string) => invisibleChars('a.ts', text).map(show);
    const vs16 = cp(VS16);
    const zwj = cp(ZWJ);
    // Heavy multiplication x and a dagger with U+FE0F; a family, a rainbow flag and a technologist with a skin tone.
    expect(scan(`'${cp(0x2716)}${vs16}' ${cp(0x1f5e1)}${vs16}`)).toEqual([]);
    expect(scan(`${cp(0x1f468)}${zwj}${cp(0x1f469)}${zwj}${cp(0x1f467)}`)).toEqual([]);
    expect(scan(`${cp(0x1f3f3)}${vs16}${zwj}${cp(0x1f308)} ${cp(0x1f469, 0x1f3fd)}${zwj}${cp(0x1f4bb)}`)).toEqual([]);
    // U+FE0F after a regular expression quantifier, U+200D between letters, after an emoji at the
    // end of a line, at the start of a file, and two U+FE0F in a row.
    expect(scan(`]?${vs16}$`)).toEqual(['a.ts:1:3 U+FE0F']);
    expect(scan(`a${zwj}b`)).toEqual(['a.ts:1:2 U+200D']);
    expect(scan(`${cp(0x1f468)}${zwj}\n`)).toEqual(['a.ts:1:2 U+200D']);
    expect(scan(`${zwj}${cp(0x1f468)}`)).toEqual(['a.ts:1:1 U+200D']);
    expect(scan(`${cp(0x2716)}${vs16}${vs16}`)).toEqual(['a.ts:1:3 U+FE0F']);
  });

  test('a file that cannot be read is reported by its path and error code, apart from a file that is not UTF-8', () => {
    const root = mkdtempSync(join(tmpdir(), 'source-text-'));
    try {
      // Latin-1 text: its last byte is not UTF-8. Neither report holds what the file holds.
      writeFileSync(join(root, 'latin1.txt'), Buffer.concat([Buffer.from('do-not-print caf'), Buffer.from([0xe9])]));
      const scan = scanFiles(root, ['latin1.txt', 'missing.ts']);
      expect({ readErrors: scan.readErrors, notUtf8: scan.notUtf8 }).toEqual({ readErrors: ['missing.ts: ENOENT'], notUtf8: ['latin1.txt'] });
      expect(JSON.stringify(scan)).not.toContain('do-not-print');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the scan covers the source, script, deploy and document trees and the root config files, and skips binary files', () => {
    const { files } = scanTree();
    for (const path of [
      'src/bot/guild.test.ts', 'src/deploy/source-text.test.ts', 'scripts/server-backup.sh', 'scripts/backup-pull.ps1',
      'deploy/systemd/rs-discord-bot.service', 'deploy/apparmor/rsbot-chrome-for-testing', 'docs/design.md',
      'knowledge/runecrafting.md', 'seed/walk-to.ts', '.github/workflows/ci.yml', 'README.md', 'AGENTS.md', '.env.example',
      'package.json', 'tsconfig.json', 'bunfig.toml', '.gitignore', '.gitattributes', '.editorconfig',
      '.dependency-cruiser.cjs', '.gitmodules',
    ]) expect({ path, scanned: files.includes(path) }).toEqual({ path, scanned: true });
    expect(files.filter((f) => BINARY.test(f) || f.includes('node_modules/'))).toEqual([]);
  });

  test('text files hold no invisible characters outside emoji sequences', () => {
    const { readErrors, notUtf8, hits } = scanTree();
    expect(readErrors).toEqual([]);
    expect(notUtf8).toEqual([]);
    expect(hits.filter((h) => !isPending(h)).map(show)).toEqual([]);
  });

  test('each pending literal still exists, so that its entry is removed with the fix', () => {
    const { hits } = scanTree();
    const stale = PENDING.filter((p) => !hits.some((h) => matches(p, h)));
    expect(stale).toEqual([]);
  });
});
