// Preload plugin for box jobs (--preload src/box/collision-lazy.ts).
// vendor/rs-sdk/sdk/pathfinding.ts imports collision-data.json and rsmod-pathfinder.js at module level,
// holding ~300 MB of tile arrays for the process lifetime even when a job only queries doors or never
// pathfinds. This plugin parses collision-data.json lazily and drops the parsed object on the next
// timer turn, defers rsmod_bg.wasm instantiation until first use, and indexes doors from the tail
// of collision-data.json without initPathfinding() when only door helpers are called.
// Fails open safely (returns original source) if upstream file shapes differ.
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function lazyCollisionSource(file: string): string {
  return `import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
let parsed, doors;
const doorsFromTail = () => {
  let fd;
  try {
    fd = openSync(${JSON.stringify(file)}, 'r');
    const size = fstatSync(fd).size;
    for (let want = 1 << 16; ; want *= 4) {
      const length = Math.min(want, size);
      const bytes = Buffer.alloc(length);
      if (readSync(fd, bytes, 0, length, size - length) !== length) return undefined;
      const text = bytes.toString('utf8');
      const at = text.lastIndexOf('"doors":');
      if (at >= 0) {
        const body = text.slice(at + 8).trimEnd();
        try { return body.endsWith('}') ? JSON.parse(body.slice(0, -1)) : undefined; } catch { return undefined; }
      }
      if (length === size) return undefined;
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
};
const full = () => {
  if (!parsed) {
    parsed = JSON.parse(readFileSync(${JSON.stringify(file)}, 'utf8'));
    setTimeout(() => { parsed = undefined; }, 0);
  }
  return parsed;
};
const restored = () => globalThis.__rsPathRestored === true;
export default {
  get zones() { globalThis.__rsPathEnsure?.(); return restored() ? [] : full().zones; },
  get tiles() { return restored() ? [] : full().tiles; },
  get doors() {
    if (!doors) {
      doors = doorsFromTail() ?? full().doors;
      setTimeout(() => { doors = undefined; }, 0);
    }
    return doors;
  },
};`;
}

const RSMOD_EAGER_RE = /const path = require\('path'\)\.join\(__dirname, 'rsmod_bg\.wasm'\);\r?\nconst bytes = require\('fs'\)\.readFileSync\(path\);\r?\n\r?\nconst wasmModule = new WebAssembly\.Module\(bytes\);\r?\nconst wasmInstance = new WebAssembly\.Instance\(wasmModule, imports\);\r?\nwasm = wasmInstance\.exports;\r?\nmodule\.exports\.__wasm = wasm;\r?\n\r?\nwasm\.__wbindgen_start\(\);/;

export function lazyRsmodSource(source: string, filePath: string): string {
  if (!RSMOD_EAGER_RE.test(source)) return source;
  const wasmFile = join(dirname(filePath), 'rsmod_bg.wasm');
  const exportsList: string[] = [];
  for (const m of source.matchAll(/^module\.exports\.([A-Za-z0-9_$]+)\s*=/gm)) {
    const name = m[1]!;
    if (!name.startsWith('__wbg') && name !== '__wasm' && !exportsList.includes(name)) exportsList.push(name);
  }
  const replacement = `function __rsmodEnsure() {
    if (wasm) return wasm;
    const bytes = require('fs').readFileSync(${JSON.stringify(wasmFile)});
    const wasmModule = new WebAssembly.Module(bytes);
    const wasmInstance = new WebAssembly.Instance(wasmModule, imports);
    wasm = wasmInstance.exports;
    __wasm = wasm;
    Object.defineProperty(module.exports, '__wasm', { value: wasm, enumerable: true, configurable: true, writable: true });
    wasm.__wbindgen_start();
    return wasm;
}
module.exports.__ensureWasm = __rsmodEnsure;
Object.defineProperty(module.exports, '__wasm', { enumerable: false, configurable: true, get() { return __rsmodEnsure(); } });
for (const k of Object.keys(module.exports)) {
    if (k.startsWith('__wbg') || k === '__wasm' || k === '__ensureWasm') continue;
    const fn = module.exports[k];
    if (typeof fn === 'function') {
        module.exports[k] = function(...args) { if (!wasm) __rsmodEnsure(); return fn.apply(this, args); };
    }
}`;
  const body = source.replace(RSMOD_EAGER_RE, replacement);
  const namedExports = exportsList.map(k => `export const ${k} = module.exports.${k};`).join('\n');
  return `const module = { exports: {} };\nconst exports = module.exports;\nexport let __wasm;\n${body}\nexport const __ensureWasm = __rsmodEnsure;\n${namedExports}\nexport default module.exports;\n`;
}

const DOOR_KEY_RE = /function doorKey\(level: number, x: number, z: number\): string \{\r?\n    return `\$\{level\},\$\{x\},\$\{z\}`;\r?\n\}/;
const FIND_DOORS_RE = /export function findDoorsAlongPath\(\r?\n    waypoints: Array<\{ x: number; z: number; level: number \}>\r?\n\): DoorInfo\[\] \{/;
const GET_DOOR_RE = /export function getDoorAt\(level: number, x: number, z: number\): DoorInfo \| undefined \{\r?\n    if \(!initialized\) initPathfinding\(\);\r?\n    return doorIndex\.get\(doorKey\(level, x, z\)\);\r?\n\}/;

export function lazyPathfindingDoorsSource(source: string): string {
  if (!DOOR_KEY_RE.test(source) || !FIND_DOORS_RE.test(source) || !GET_DOOR_RE.test(source)) return source;
  const helper = `$&\n\nlet doorsIndexed = false;\nfunction ensureDoorIndex(): void {\n    if (doorsIndexed) return;\n    doorsIndexed = true;\n    const data = collisionData as CollisionData;\n    if (!data.doors) return;\n    for (const [level, x, z, shape, angle, blockrange] of data.doors) {\n        const key = doorKey(level, x, z);\n        if (ONE_WAY_DOORS.has(key)) continue;\n        doorIndex.set(key, { level, x, z, shape, angle, blockrange: !!blockrange });\n    }\n}`;
  return source
    .replace(DOOR_KEY_RE, helper)
    .replace(FIND_DOORS_RE, '$&\n    ensureDoorIndex();')
    .replace(GET_DOOR_RE, 'export function getDoorAt(level: number, x: number, z: number): DoorInfo | undefined {\n    ensureDoorIndex();\n    return doorIndex.get(doorKey(level, x, z));\n}');
}

plugin({
  name: 'collision-lazy',
  setup(build) {
    build.onLoad({ filter: /[\\/]sdk[\\/]collision-data\.json$/ }, args => ({
      contents: lazyCollisionSource(args.path),
      loader: 'js',
    }));
    build.onLoad({ filter: /[\\/]rsmod-pathfinder[\\/]rsmod-pathfinder\.js$/ }, args => ({
      contents: lazyRsmodSource(readFileSync(args.path, 'utf8'), args.path),
      loader: 'js',
    }));
    build.onLoad({ filter: /[\\/]sdk[\\/]pathfinding\.ts$/ }, args => ({
      contents: lazyPathfindingDoorsSource(readFileSync(args.path, 'utf8')),
      loader: 'ts',
    }));
  },
});
