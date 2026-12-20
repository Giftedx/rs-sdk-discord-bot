// Shared recursive file walk, INI block parser, and .obj/.dbrow readers for rs-sdk server content.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Recursively collects files ending with `ext`, sorted deterministically. */
export function walkContentFiles(dir: string, ext: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkContentFiles(p, ext, out);
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

/** Parses `[section]` blocks from a content config file, skipping blank lines and `//` comments. */
export function parseIniBlocks(file: string, onBlock: (debug: string, lines: string[]) => void): void {
  let debug = '';
  let lines: string[] = [];
  const flush = () => {
    if (debug) onBlock(debug, lines);
    debug = '';
    lines = [];
  };
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('[') && line.endsWith(']') && line.length > 2) {
      flush();
      debug = line.slice(1, -1);
      continue;
    }
    if (debug) lines.push(line);
  }
  flush();
}

export interface ParsedObjConfig {
  name?: string;
  cost?: number;
  members?: string;
  stackable?: string;
  wearpos?: string;
  category?: string;
  iops: string[];
  params: Record<string, string>;
  file: string;
}

/** Reads `.obj` files with consistent section merging across repeated `[symbol]` blocks. */
export function readMergedObjFiles(
  files: readonly string[],
  shouldSkip?: (debug: string, file: string) => boolean,
): Map<string, ParsedObjConfig> {
  const objs = new Map<string, ParsedObjConfig>();
  for (const file of files) {
    parseIniBlocks(file, (debug, lines) => {
      if (shouldSkip?.(debug, file)) return;
      const existing = objs.get(debug);
      const cur: ParsedObjConfig = existing
        ? { ...existing, iops: [...existing.iops], params: { ...existing.params } }
        : { iops: [], params: {}, file };
      for (const l of lines) {
        if (l.startsWith('name=')) cur.name = l.slice(5).trim();
        else if (l.startsWith('cost=')) {
          const n = Number(l.slice(5).trim());
          cur.cost = Number.isFinite(n) ? n : 0;
        } else if (l.startsWith('members=')) cur.members = l.slice(8).trim();
        else if (l.startsWith('stackable=')) cur.stackable = l.slice(10).trim();
        else if (l.startsWith('wearpos=')) cur.wearpos = l.slice(8).trim();
        else if (l.startsWith('category=')) cur.category = l.slice(9).trim();
        else if (/^iop[1-5]=/.test(l)) {
          const op = l.slice(5).trim();
          if (op && !cur.iops.includes(op)) cur.iops.push(op);
        } else if (l.startsWith('param=')) {
          const rest = l.slice(6);
          const comma = rest.indexOf(',');
          if (comma > 0) cur.params[rest.slice(0, comma)] = rest.slice(comma + 1).trim();
        }
      }
      objs.set(debug, cur);
    });
  }
  return objs;
}

export interface ParsedDbrow {
  debug: string;
  table?: string;
  data: Map<string, string[][]>;
}

/** Parses all `[row]` entries from one `.dbrow` file, merging repeated `[debug]` blocks. */
export function parseDbrowFile(file: string): ParsedDbrow[] {
  const byDebug = new Map<string, ParsedDbrow>();
  const order: ParsedDbrow[] = [];
  if (!existsSync(file)) return order;
  parseIniBlocks(file, (debug, lines) => {
    let row = byDebug.get(debug);
    if (!row) {
      row = { debug, data: new Map() };
      byDebug.set(debug, row);
      order.push(row);
    }
    for (const l of lines) {
      if (l.startsWith('table=')) {
        row.table = l.slice(6).trim();
        continue;
      }
      const m = /^data=([a-z_]+),(.*)$/.exec(l);
      if (!m) continue;
      const key = m[1]!;
      const values = m[2]!.split(',').map(s => s.trim());
      let list = row.data.get(key);
      if (!list) { list = []; row.data.set(key, list); }
      list.push(values);
    }
  });
  return order;
}

const dbrowDirCache = new Map<string, ParsedDbrow[]>();

/** Reads and caches all `.dbrow` files under a directory. */
export function readCachedDbrows(dir: string): ParsedDbrow[] {
  const key = resolve(dir);
  const cached = dbrowDirCache.get(key);
  if (cached) return cached;
  const rows: ParsedDbrow[] = [];
  for (const file of walkContentFiles(key, '.dbrow')) {
    rows.push(...parseDbrowFile(file));
  }
  dbrowDirCache.set(key, rows);
  return rows;
}
