// Builds knowledge/world/links.json: every ladder, stair, trapdoor, cave mouth and similar object that joins
// two areas between which nobody can walk. helpers.planRoute and helpers.travelTo read the file.
//
// Usage: bun scripts/build-links.ts [--out <file>]
//
// Inputs (read-only, all in vendor/rs-sdk):
// - server/content/maps/*.jm2 (which object stands where)
// - server/content/scripts/**/*.{loc,constant,rs2} (object options, constants and scripts)
// - sdk/collision-data.json through sdk/pathfinding.ts (which tiles are walkable)
//
// Method: the walkable tiles outside the Wilderness are put in areas (one area = tiles that a player can walk
// between with the doors open). Then the option script of each object runs in a small interpreter, once for each
// tile from which a player can use it. The interpreter knows the coordinates, and it follows both ways of a
// condition that it cannot know (a skill, a quest stage) and writes that condition down. A run that ends in
// another area is a link. The output is deterministic: run it again after a vendor pin move and commit the diff.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseIniBlocks, walkContentFiles } from '../src/agent/content-parser';
import { wildernessLevel } from '../src/shared/regions';
import type { TravelTrip, WorldLink } from '../src/shared/world-knowledge';

export interface Coord { x: number; z: number; p: number }

// ---------- expressions ----------

type Expr =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'coord'; v: Coord }
  | { k: 'id'; v: string }
  | { k: 'var'; v: string }
  | { k: 'const'; v: string }
  | { k: 'call'; name: string; args: Expr[] }
  | { k: 'bin'; op: string; a: Expr; b: Expr };

/** A value that the interpreter cannot know is a `sym` with its source text. */
type Value =
  | { k: 'num'; v: number }
  | { k: 'bool'; v: boolean }
  | { k: 'str'; v: string }
  | { k: 'coord'; v: Coord }
  | { k: 'id'; v: string }
  | { k: 'choice'; replies: Map<number, string> }
  | { k: 'sym'; v: string };

const TOKEN = /\s*("(?:[^"\\]|\\.)*"|\d+_\d+_\d+_\d+_\d+|-?\d+(?![\w])|\.?~?[A-Za-z_][\w:]*|[$^%][A-Za-z_]\w*|<=|>=|[()=!<>&|+\-*/%,])/y;

export function parseExpr(source: string): Expr {
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.trimEnd().length) {
    const m = TOKEN.exec(source);
    if (!m) throw new Error(`Unreadable expression: ${source.slice(0, 80)}`);
    let token = m[1]!;
    // "$a -1" and "calc($a-1)": a minus after a value is an operator.
    const before = tokens.at(-1);
    if (/^-\d/.test(token) && before !== undefined && /[\w)"]$/.test(before)) {
      tokens.push('-');
      token = token.slice(1);
    }
    tokens.push(token);
  }
  let i = 0;
  const LEVELS = [['|'], ['&'], ['=', '!', '<', '>', '<=', '>='], ['+', '-'], ['*', '/', '%']];
  const atom = (): Expr => {
    const t = tokens[i++];
    if (t === undefined) throw new Error(`Expression ends early: ${source.slice(0, 80)}`);
    if (t === '(') {
      const inner = binary(0);
      if (tokens[i++] !== ')') throw new Error(`Missing ")": ${source.slice(0, 80)}`);
      return inner;
    }
    if (t.startsWith('"')) return { k: 'str', v: t.slice(1, -1) };
    const c = /^(\d+)_(\d+)_(\d+)_(\d+)_(\d+)$/.exec(t);
    if (c) return { k: 'coord', v: { p: +c[1]!, x: +c[2]! * 64 + +c[4]!, z: +c[3]! * 64 + +c[5]! } };
    if (/^-?\d+$/.test(t)) return { k: 'num', v: Number(t) };
    if (t.startsWith('$')) return { k: 'var', v: t.slice(1) };
    if (t.startsWith('^')) return { k: 'const', v: t.slice(1) };
    if (tokens[i] === '(') {
      i++;
      const args: Expr[] = [];
      while (tokens[i] !== ')') {
        args.push(binary(0));
        if (tokens[i] === ',') i++;
        else if (tokens[i] !== ')') throw new Error(`Bad arguments: ${source.slice(0, 80)}`);
      }
      i++;
      return { k: 'call', name: t, args };
    }
    if (/^\.?~/.test(t)) return { k: 'call', name: t, args: [] };
    return { k: 'id', v: t };
  };
  const binary = (level: number): Expr => {
    if (level === LEVELS.length) return atom();
    let a = binary(level + 1);
    while (LEVELS[level]!.includes(tokens[i] ?? '')) a = { k: 'bin', op: tokens[i++]!, a, b: binary(level + 1) };
    return a;
  };
  const out = binary(0);
  if (i !== tokens.length) throw new Error(`Unread text in expression: ${source.slice(0, 80)}`);
  return out;
}

// ---------- statements ----------

type Stmt =
  | { k: 'expr'; e: Expr }
  | { k: 'set'; name: string; e: Expr }
  | { k: 'jump'; name: string; args: Expr[] }
  | { k: 'return'; e?: Expr }
  | { k: 'if'; cond: Expr; then: Stmt[]; other: Stmt[] }
  | { k: 'while'; cond: Expr; body: Stmt[] }
  | { k: 'switch'; on: Expr; cases: { values: Expr[] | null; body: Stmt[] }[] }
  /** Text that the parser cannot read. A run that reaches it ends without a result. */
  | { k: 'unknown' };

const stripComments = (text: string): string =>
  text.replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, m => (m.startsWith('"') ? m : ' '));

export function parseBody(source: string): Stmt[] {
  const s = stripComments(source);
  let i = 0;
  const space = () => { while (i < s.length && /\s/.test(s[i]!)) i++; };
  /** Reads up to one of `stops` outside brackets and strings. */
  const until = (stops: string): string => {
    const from = i;
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; continue; }
      if (depth === 0 && stops.includes(c)) break;
      if (c === '(') depth++;
      else if (c === ')') depth--;
    }
    return s.slice(from, i);
  };
  const parens = (): string => {
    space();
    i++;
    const text = until(')');
    i++;
    return text;
  };
  const expr = (text: string): Expr | null => { try { return parseExpr(text); } catch { return null; } };
  const block = (): Stmt[] => {
    space();
    if (s[i] !== '{') return statement();
    i++;
    const out: Stmt[] = [];
    for (space(); i < s.length && s[i] !== '}'; space()) out.push(...statement());
    i++;
    return out;
  };
  const statement = (): Stmt[] => {
    space();
    const head = /^(?:if|while|switch_\w+|return)\b/.exec(s.slice(i, i + 40))?.[0];
    if (head === 'if' || head === 'while') {
      i += head.length;
      const cond = expr(parens());
      const body = block();
      if (head === 'while') return cond ? [{ k: 'while', cond, body }] : [{ k: 'unknown' }];
      space();
      let other: Stmt[] = [];
      if (/^else\b/.test(s.slice(i, i + 6))) { i += 4; other = block(); }
      return cond ? [{ k: 'if', cond, then: body, other }] : [{ k: 'unknown' }];
    }
    if (head?.startsWith('switch_')) {
      i += head.length;
      const on = expr(parens());
      space();
      i++;
      const cases: { values: Expr[] | null; body: Stmt[] }[] = [];
      let bad = on === null;
      for (space(); i < s.length && s[i] !== '}'; space()) {
        if (!/^case\b/.test(s.slice(i, i + 5))) { bad = true; until(';}'); if (s[i] === ';') i++; continue; }
        i += 4;
        const label = until(':').trim();
        i++;
        const values = label === 'default' ? null : splitArgs(label).map(expr);
        if (values?.some(v => v === null)) bad = true;
        const body: Stmt[] = [];
        for (space(); i < s.length && s[i] !== '}' && !/^case\b/.test(s.slice(i, i + 5)); space()) body.push(...statement());
        cases.push({ values: values as Expr[] | null, body });
      }
      i++;
      return bad || !on ? [{ k: 'unknown' }] : [{ k: 'switch', on, cases }];
    }
    const text = until(';').trim();
    i++;
    if (!text) return [];
    if (head === 'return') {
      const value = text.slice(6).trim().replace(/^\(([\s\S]*)\)$/, '$1').trim();
      if (!value) return [{ k: 'return' }];
      const e = expr(value);
      return [e ? { k: 'return', e } : { k: 'return', e: { k: 'call', name: 'several_values', args: [] } }];
    }
    const jump = /^@(\w+)\s*(\([\s\S]*\))?$/.exec(text);
    if (jump) {
      const call = expr(`x${jump[2] ?? '()'}`);
      return call?.k === 'call' ? [{ k: 'jump', name: jump[1]!, args: call.args }] : [{ k: 'unknown' }];
    }
    const def = /^(?:def_\w+\s+)?\$(\w+)\s*(?:=\s*([\s\S]+))?$/.exec(text);
    if (def) {
      const e = def[2] === undefined ? ({ k: 'id', v: 'null' } as const) : expr(def[2]);
      return [{ k: 'set', name: def[1]!, e: e ?? { k: 'call', name: 'unread', args: [] } }];
    }
    // "$x, $z = ~proc(...)": the interpreter does not follow several results.
    const many = /^((?:\$\w+\s*,\s*)+\$\w+)\s*=/.exec(text);
    if (many) return many[1]!.split(',').map(v => ({ k: 'set', name: v.trim().slice(1), e: { k: 'call', name: 'several_values', args: [] } }));
    const e = expr(text);
    // A command that the parser cannot read matters only when it moves the player.
    return e ? [{ k: 'expr', e }] : /p_tele|p_exactmove/.test(text) ? [{ k: 'unknown' }] : [];
  };
  const out: Stmt[] = [];
  for (space(); i < s.length; space()) out.push(...statement());
  return out;
}

function splitArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || (text[i] === ',' && depth === 0)) { out.push(text.slice(from, i)); from = i + 1; }
    else if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
  }
  return out;
}

// ---------- interpreter ----------

export interface Script { params: string[]; body: Stmt[]; source: string }

export interface Library {
  scripts: Map<string, Script>;
  constants: Map<string, string>;
  /** True when the tile has something in the way (the command map_blocked). */
  blocked?: (c: Coord) => boolean;
}

/** Reads the scripts and constants of `text` into `lib`. */
export function addScripts(lib: Library, text: string): void {
  const source = stripComments(text);
  const heads = [...source.matchAll(/^\[(\w+),([^\]\n]+)\]([^\n]*)/gm)];
  heads.forEach((h, n) => {
    const kind = h[1]!;
    if (!/^(?:oploc[1-5]|proc|label)$/.test(kind)) return;
    let rest = h[3]!;
    let params: string[] = [];
    if (kind === 'proc' || kind === 'label') {
      const sig = /^\s*\(([^)]*)\)(?:\s*\([^)]*\))?/.exec(rest);
      if (sig) {
        params = [...sig[1]!.matchAll(/\$(\w+)/g)].map(m => m[1]!);
        rest = rest.slice(sig[0].length);
      }
    }
    const body = rest + source.slice(h.index + h[0].length, heads[n + 1]?.index ?? source.length);
    lib.scripts.set(`${kind},${h[2]!.trim()}`, { params, body: parseBody(body), source: body });
  });
}

// Talk, message boxes and random events. The first two do not move the player, and nobody can plan with the third.
const QUIET_PROC = /^(?:macro_|chat|mesbox|objbox|displaymessage|doubleobjbox|p_choice)/;

/** Names of the scripts that can move the player or replace the object, also through the scripts that they call. */
export function movingScripts(lib: Library, walkThrough: (type: string) => boolean = () => false): Set<string> {
  const calls = new Map<string, string[]>();
  const moving = new Set<string>();
  for (const [name, { source }] of lib.scripts) {
    if (/(?<![.\w])(?:p_teleport|p_telejump|p_exactmove|p_walk)\b/.test(source)) moving.add(name);
    calls.set(name, [
      ...[...source.matchAll(/~(\w+)/g)].filter(m => !QUIET_PROC.test(m[1]!)).map(m => `proc,${m[1]}`),
      ...[...source.matchAll(/@(\w+)/g)].map(m => `label,${m[1]}`),
      ...[...source.matchAll(/p_oploc\((\d)\)/g)].map(m => name.replace(/^oploc\d/, `oploc${m[1]}`)),
    ]);
  }
  const spread = () => {
    for (let size = -1; size !== moving.size;) {
      size = moving.size;
      for (const [name, to] of calls) if (!moving.has(name) && to.some(t => moving.has(t))) moving.add(name);
    }
  };
  spread();
  // A closed trapdoor does not move the player, but the open one that takes its place does. A cut web lets the player through.
  for (const [name, { source }] of lib.scripts) {
    for (const m of source.matchAll(/(?<![.\w])loc_(?:change\(|add\([^,]+,)\s*(\w+)/g)) {
      if (walkThrough(m[1]!) || [1, 2, 3, 4, 5].some(n => moving.has(`oploc${n},${m[1]}`))) { moving.add(name); break; }
    }
  }
  spread();
  return moving;
}

interface State {
  pos: Coord | null;
  moved: boolean;
  /** The object that the script puts in place of the used one (an opened trapdoor). */
  opened?: string;
  needs: string[];
  choices: string[];
  vars: Map<string, Value>;
  result?: Value;
  /** The current procedure returned, or the whole script ended. */
  stop?: 'return' | 'end' | 'lost';
}

export interface LocUse { type: string; at: Coord; angle: number; shape: number; category?: string }

export interface Outcome { to: Coord; needs: string[]; choices: string[]; opened?: undefined }
export interface Opened { opened: string; needs: string[]; choices: string[] }

const REPLY = /^reply ("(?:[^"\\]|\\.)*")$/;
const MAX_STATES = 96;
const MAX_STEPS = 6_000;

const show = (v: Value): string =>
  v.k === 'coord' ? `(${v.v.x}, ${v.v.z}, floor ${v.v.p})` : v.k === 'choice' ? 'choice' : String(v.v);

/** Runs option `op` of an object for a player on `stand`. Returns each end in which the player moved or the object opened. */
export function runOption(lib: Library, use: LocUse, op: number, stand: Coord): (Outcome | Opened)[] {
  let steps = 0;
  const find = (n: number) =>
    lib.scripts.get(`oploc${n},${use.type}`) ?? (use.category ? lib.scripts.get(`oploc${n},_${use.category}`) : undefined);

  const evaluate = (e: Expr, st: State, depth: number): Value => {
    switch (e.k) {
      case 'num': case 'str': case 'coord': return e;
      case 'id':
        if (e.v === 'true' || e.v === 'false') return { k: 'bool', v: e.v === 'true' };
        if (/^(?:coord|loc_\w+)$/.test(e.v)) return command(e.v, [], st, depth);
        if (e.v === 'map_members') return { k: 'bool', v: true };
        return e.v.startsWith('%') ? { k: 'sym', v: e.v } : e;
      case 'var': return st.vars.get(e.v) ?? { k: 'sym', v: `$${e.v}` };
      case 'const': {
        const text = lib.constants.get(e.v);
        if (text === undefined) return { k: 'sym', v: `^${e.v}` };
        try { return evaluate(parseExpr(text), st, depth + 1); } catch { return { k: 'sym', v: `^${e.v}` }; }
      }
      case 'call': return command(e.name, e.args, st, depth);
      case 'bin': return combine(e.op, evaluate(e.a, st, depth), evaluate(e.b, st, depth));
    }
  };

  const combine = (op: string, a: Value, b: Value): Value => {
    if (op === '&' || op === '|') {
      const stopAt = op === '|';
      for (const [one, two] of [[a, b], [b, a]] as const) {
        if (one.k === 'bool') return one.v === stopAt ? one : two;
      }
      return { k: 'sym', v: `${show(a)} ${op} ${show(b)}` };
    }
    if (a.k === 'num' && b.k === 'num') {
      const [x, y] = [a.v, b.v];
      const math: Record<string, number> = { '+': x + y, '-': x - y, '*': x * y, '/': Math.trunc(x / y), '%': x % y };
      if (op in math) return { k: 'num', v: math[op]! };
      const test: Record<string, boolean> = { '=': x === y, '!': x !== y, '<': x < y, '>': x > y, '<=': x <= y, '>=': x >= y };
      return { k: 'bool', v: test[op]! };
    }
    if (op === '=' || op === '!') {
      let same: boolean | undefined;
      if (a.k === 'coord' && b.k === 'coord') same = a.v.x === b.v.x && a.v.z === b.v.z && a.v.p === b.v.p;
      else if (a.k === 'id' && b.k === 'id') same = a.v === b.v;
      else if (a.k === 'bool' && b.k === 'bool') same = a.v === b.v;
      else if (a.k === 'bool' && b.k === 'num') same = Number(a.v) === b.v;
      else if (a.k === 'choice' && b.k === 'num' && a.replies.has(b.v)) return { k: 'sym', v: `${op === '=' ? 'reply' : 'not reply'} ${JSON.stringify(a.replies.get(b.v))}` };
      if (same !== undefined) return { k: 'bool', v: same === (op === '=') };
    }
    return { k: 'sym', v: `${show(a)} ${op} ${show(b)}` };
  };

  const command = (name: string, args: Expr[], st: State, depth: number): Value => {
    const v = args.map(a => evaluate(a, st, depth));
    const sym = (): Value => ({ k: 'sym', v: `${name}(${v.map(show).join(', ')})` });
    const at = (n = 0): Coord | null => { const c = v[n]; return c?.k === 'coord' ? c.v : null; };
    const num = (n: number): number | null => { const c = v[n]; return c?.k === 'num' ? c.v : null; };
    const move = (to: Coord | null) => { st.pos = to; st.moved = true; };
    switch (name) {
      case 'calc': return v[0] ?? sym();
      case 'coord': return st.pos ? { k: 'coord', v: st.pos } : sym();
      case 'loc_coord': return { k: 'coord', v: use.at };
      case 'loc_angle': return { k: 'num', v: use.angle };
      case 'loc_shape': return sym();
      case 'loc_type': return { k: 'id', v: use.type };
      case 'loc_category': return use.category ? { k: 'id', v: use.category } : sym();
      case 'movecoord': {
        const [c, dx, dp, dz] = [at(), num(1), num(2), num(3)];
        return c && dx !== null && dp !== null && dz !== null ? { k: 'coord', v: { x: c.x + dx, z: c.z + dz, p: c.p + dp } } : sym();
      }
      case 'coordx': case 'coordy': case 'coordz': {
        const c = at();
        return c ? { k: 'num', v: name === 'coordx' ? c.x : name === 'coordy' ? c.p : c.z } : sym();
      }
      case 'add': case 'sub': case 'multiply': case 'divide': case 'modulo':
        return v[0] && v[1] ? combine({ add: '+', sub: '-', multiply: '*', divide: '/', modulo: '%' }[name], v[0], v[1]) : sym();
      case 'distance': {
        const [a, b] = [at(), at(1)];
        return a && b ? { k: 'num', v: Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z)) } : sym();
      }
      case 'inzone': {
        const [a, b, c] = [at(), at(1), at(2)];
        return a && b && c ? { k: 'bool', v: c.p >= a.p && c.p <= b.p && c.x >= a.x && c.x <= b.x && c.z >= a.z && c.z <= b.z } : sym();
      }
      // A player who walks around is alive.
      case 'stat': { const s = v[0]; return s?.k === 'id' && s.v === 'hitpoints' ? { k: 'num', v: 10 } : sym(); }
      case 'map_members': case 'p_finduid': return { k: 'bool', v: true };
      case 'map_blocked': { const c = at(); return c && lib.blocked ? { k: 'bool', v: lib.blocked(c) } : sym(); }
      case 'p_teleport': case 'p_telejump': move(at()); return sym();
      case 'p_exactmove': move(at(1)); return sym();
      case 'p_walk': move(at()); return sym();
      case 'loc_change': case 'loc_add': {
        const type = v[name === 'loc_add' ? 1 : 0];
        const here = name === 'loc_change' || (at() && at()!.x === use.at.x && at()!.z === use.at.z);
        if (type?.k === 'id' && here) st.opened = type.v;
        return sym();
      }
      case 'p_oploc': {
        const script = find(num(0) ?? -1);
        if (!script || depth > 60) { st.stop = 'lost'; return sym(); }
        single(script.body, st, new Map(), depth);
        st.stop ??= 'end';
        return sym();
      }
    }
    if (/^~p_choice\d(?:_header)?$/.test(name)) {
      const replies = new Map<number, string>();
      for (let n = 0; n + 1 < v.length; n += 2) {
        const [text, id] = [v[n]!, v[n + 1]!];
        if (text.k === 'str' && id.k === 'num') replies.set(id.v, text.v);
      }
      return { k: 'choice', replies };
    }
    // Talk and message boxes do not move the player. Leave them out to keep the runs short.
    if (name.startsWith('~') && !QUIET_PROC.test(name.slice(1))) {
      const proc = lib.scripts.get(`proc,${name.slice(1)}`);
      if (!proc || depth > 60) return sym();
      const inner = new Map(proc.params.map((p, n) => [p, v[n] ?? sym()] as const));
      return single(proc.body, st, inner, depth) ?? sym();
    }
    return sym();
  };

  /** Runs a procedure in the middle of an expression. It counts only when it has one way to go. */
  const single = (body: Stmt[], st: State, vars: Map<string, Value>, depth: number): Value | undefined => {
    const ends = run(body, { ...clone(st), vars, needs: [], choices: [], result: undefined, stop: undefined }, depth + 1);
    if (ends.length !== 1) {
      if (ends.some(e => e.moved !== st.moved || e.stop === 'lost')) st.stop = 'lost';
      return undefined;
    }
    const end = ends[0]!;
    Object.assign(st, { pos: end.pos, moved: end.moved, opened: end.opened });
    st.needs.push(...end.needs);
    st.choices.push(...end.choices);
    if (end.stop === 'end' || end.stop === 'lost') st.stop = end.stop;
    return end.result;
  };

  const clone = (st: State): State => ({ ...st, needs: [...st.needs], choices: [...st.choices], vars: new Map(st.vars) });

  /** Splits a state on a condition. A known condition gives one state. */
  const split = (cond: Expr, st: State, depth: number): { yes?: State; no?: State } => {
    const v = evaluate(cond, st, depth);
    if (st.stop) return { no: st };
    if (v.k === 'bool') return v.v ? { yes: st } : { no: st };
    const text = show(v);
    const yes = clone(st);
    const no = clone(st);
    const reply = REPLY.exec(text);
    if (reply) yes.choices.push(JSON.parse(reply[1]!) as string);
    else { yes.needs.push(text); no.needs.push(`not (${text})`); }
    return { yes, no };
  };

  /** Runs a list of statements and returns every state in which it can end. */
  const run = (body: Stmt[], start: State, depth: number): State[] => {
    let live = [start];
    const ended: State[] = [];
    for (const stmt of body) {
      const next: State[] = [];
      for (const st of live) {
        if (++steps > MAX_STEPS) { st.stop = 'lost'; next.push(st); continue; }
        next.push(...step(stmt, st, depth));
      }
      live = [];
      for (const st of next) (st.stop ? ended : live).push(st);
      if (live.length > MAX_STATES) live = live.slice(0, MAX_STATES);
      if (live.length === 0) break;
    }
    return [...ended, ...live];
  };

  const step = (stmt: Stmt, st: State, depth: number): State[] => {
    switch (stmt.k) {
      case 'unknown': st.stop = 'lost'; return [st];
      case 'return':
        if (stmt.e) st.result = evaluate(stmt.e, st, depth);
        st.stop ??= 'return';
        return [st];
      case 'set': st.vars.set(stmt.name, evaluate(stmt.e, st, depth)); return [st];
      case 'expr': {
        // A procedure as a statement can split.
        if (stmt.e.k === 'call' && stmt.e.name.startsWith('~')) {
          const proc = lib.scripts.get(`proc,${stmt.e.name.slice(1)}`);
          if (proc && !QUIET_PROC.test(stmt.e.name.slice(1))) {
            if (depth > 60) { st.stop = 'lost'; return [st]; }
            const args = stmt.e.args.map(a => evaluate(a, st, depth));
            const inner = new Map(proc.params.map((p, n) => [p, args[n] ?? { k: 'sym', v: p } as Value] as const));
            return run(proc.body, { ...clone(st), vars: inner }, depth + 1).map(end => ({
              ...end, vars: new Map(st.vars), result: undefined, stop: end.stop === 'return' ? undefined : end.stop,
            }));
          }
        }
        evaluate(stmt.e, st, depth);
        return [st];
      }
      case 'jump': {
        const label = lib.scripts.get(`label,${stmt.name}`);
        if (!label || depth > 60) { st.stop = 'lost'; return [st]; }
        const args = stmt.args.map(a => evaluate(a, st, depth));
        const inner = new Map(label.params.map((p, n) => [p, args[n] ?? { k: 'sym', v: p } as Value] as const));
        return run(label.body, { ...clone(st), vars: inner }, depth + 1)
          .map(end => ({ ...end, stop: end.stop === 'lost' ? 'lost' as const : 'end' as const }));
      }
      case 'if': {
        const { yes, no } = split(stmt.cond, st, depth);
        return [...(yes ? run(stmt.then, yes, depth) : []), ...(no ? (no.stop ? [no] : run(stmt.other, no, depth)) : [])];
      }
      case 'while': {
        let live = [st];
        for (let n = 0; n < 40 && live.length === 1 && !live[0]!.stop; n++) {
          const v = evaluate(stmt.cond, live[0]!, depth);
          if (v.k !== 'bool') { live[0]!.stop = 'lost'; break; }
          if (!v.v) return live;
          live = run(stmt.body, live[0]!, depth);
        }
        return live;
      }
      case 'switch': {
        const on = evaluate(stmt.on, st, depth);
        const out: State[] = [];
        const names: string[] = [];
        for (const c of stmt.cases) {
          if (c.values === null) continue;
          for (const value of c.values) {
            const test = combine('=', on, evaluate(value, st, depth));
            if (test.k === 'bool') {
              if (test.v) return run(c.body, st, depth);
              continue;
            }
            const text = show(test);
            const reply = REPLY.exec(text);
            const branch = clone(st);
            if (reply) branch.choices.push(JSON.parse(reply[1]!) as string);
            else branch.needs.push(text);
            names.push(text);
            out.push(...run(c.body, branch, depth));
          }
        }
        const other = stmt.cases.find(c => c.values === null);
        const rest = names.length > 0 ? clone(st) : st;
        if (names.length > 0) rest.needs.push(`not (${names.join(' | ')})`);
        return [...out, ...(other ? run(other.body, rest, depth) : [rest])];
      }
    }
  };

  const script = find(op);
  if (!script) return [];
  const ends = run(script.body, { pos: stand, moved: false, needs: [], choices: [], vars: new Map() }, 0);
  const out: (Outcome | Opened)[] = [];
  for (const end of ends) {
    if (end.stop === 'lost') continue;
    const needs = [...new Set(end.needs)];
    if (end.moved && end.pos) out.push({ to: end.pos, needs, choices: end.choices });
    else if (!end.moved && end.opened && end.opened !== use.type) out.push({ opened: end.opened, needs, choices: end.choices });
  }
  return dropSideIssues(out);
}

const opposite = (need: string): string => /^not \(([\s\S]*)\)$/.exec(need)?.[1] ?? `not (${need})`;

/** Two ends that differ in one condition only, once true and once false, do not depend on that condition. */
function dropSideIssues(ends: (Outcome | Opened)[]): (Outcome | Opened)[] {
  const groups = new Map<string, { end: Outcome | Opened; needs: Set<string> }[]>();
  for (const end of ends) {
    const k = JSON.stringify([end.opened ?? (end as Outcome).to, end.choices]);
    groups.set(k, [...(groups.get(k) ?? []), { end, needs: new Set(end.needs) }]);
  }
  const has = (all: Set<string>, some: Iterable<string>) => { for (const s of some) if (!all.has(s)) return false; return true; };
  for (const group of groups.values()) {
    for (let changed = true; changed;) {
      changed = false;
      for (const one of group) {
        for (const need of one.needs) {
          const rest = [...one.needs].filter(n => n !== need);
          if (!group.some(two => two !== one && two.needs.has(opposite(need)) && has(one.needs, [...two.needs].filter(n => n !== opposite(need))))) continue;
          one.needs = new Set(rest);
          changed = true;
          break;
        }
      }
    }
  }
  return [...groups.values()].flat().map(({ end, needs }) => ({ ...end, needs: [...needs] }));
}

// ---------- requirements ----------

export const LUCK = 'luck (the try can fail)';

/** Turns a condition of a script into a short requirement. */
export function needText(raw: string, itemName: (id: string) => string): string {
  let text = raw;
  let negated = false;
  for (let m = /^not \((.*)\)$/s.exec(text); m; m = /^not \((.*)\)$/s.exec(text)) { text = m[1]!; negated = !negated; }
  const flip: Record<string, string> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<', '=': '!', '!': '=' };
  const m = /^(\w+)\(([^()]*)\) (<=|>=|<|>|=|!) (-?\d+)$/.exec(text);
  if (m) {
    const op = negated ? flip[m[3]!]! : m[3]!;
    const n = Number(m[4]);
    const least = op === '>=' ? n : op === '>' ? n + 1 : op === '!' && n === 0 ? 1 : null;
    if (/^stat(?:_base)?$/.test(m[1]!)) return least !== null ? `${m[2]} level ${least}` : `${m[2]} level below ${op === '<' ? n : n + 1}`;
    const item = /^(inv|worn), (\w+)$/.exec(m[2]!);
    if (m[1] === 'inv_total' && item) {
      const name = itemName(item[2]!);
      if (least !== null) return `${least > 1 ? `${least} x ` : ''}${name}${item[1] === 'worn' ? ' (worn)' : ''}`;
      return `no ${name}`;
    }
  }
  if (/^~pickaxe_checker\(\) = null$/.test(text)) return negated ? 'a pickaxe' : 'no pickaxe';
  if (/^~slash_checker\(\) = null$/.test(text)) return negated ? 'a knife or another sharp blade' : 'no sharp blade';
  if (/\brandom|stat_random/.test(text)) return LUCK;
  return `${negated ? 'not: ' : ''}script check ${text}`.slice(0, 140);
}

// ---------- world ----------

interface LocConfig { name?: string; category?: string; width: number; length: number; approach: number; ops: (string | undefined)[]; walkThrough?: boolean }

const key = (x: number, z: number, p: number): number => (p * 16_384 + x) * 16_384 + z;

export interface LinksFile { links: WorldLink[]; voids: [number, number][] }

/** Reads the vendor content and returns the links and the made-up sea zones of the SDK map. */
export async function buildLinks(vendorDir: string, trips: readonly TravelTrip[]): Promise<LinksFile> {
  const contentDir = join(vendorDir, 'server', 'content');
  const scriptsDir = join(contentDir, 'scripts');
  const pathfinding = await import(join(vendorDir, 'sdk', 'pathfinding.ts')) as typeof import('../vendor/rs-sdk/sdk/pathfinding');
  const rsmod = await import(join(vendorDir, 'server', 'vendor', 'rsmod-pathfinder', 'rsmod-pathfinder.js')) as typeof import('../vendor/rs-sdk/server/vendor/rsmod-pathfinder/rsmod-pathfinder');
  pathfinding.initPathfinding();
  const zones = (JSON.parse(readFileSync(join(vendorDir, 'sdk', 'collision-data.json'), 'utf8')) as { zones: [number, number, number][] }).zones;
  const real = new Set(zones.map(([p, x, z]) => key(x & ~7, z & ~7, p)));

  // Maps: the objects, and the tiles of the upper floors. An upper tile without ground is air, but the SDK map shows it as open.
  const objects: { id: number; shape: number; angle: number; at: Coord }[] = [];
  const ground = new Set<number>();
  for (const file of readdirSync(join(contentDir, 'maps')).filter(f => f.endsWith('.jm2')).sort()) {
    const square = /^m(\d+)_(\d+)\.jm2$/.exec(file);
    if (!square) continue;
    const [baseX, baseZ] = [Number(square[1]) * 64, Number(square[2]) * 64];
    const bridges = new Set<string>();
    const floors: [number, number, number][] = [];
    let section = '';
    for (const line of readFileSync(join(contentDir, 'maps', file), 'utf8').split(/\r?\n/)) {
      if (line.startsWith('====')) { section = line.replaceAll('=', '').trim(); continue; }
      if (section !== 'MAP' && section !== 'LOC') continue;
      const m = /^(\d) (\d+) (\d+): (.+)$/.exec(line);
      if (!m) continue;
      const [level, lx, lz] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (section === 'MAP') {
        const flags = /(?:^| )f(\d+)/.exec(m[4]!);
        if (level === 1 && flags && (Number(flags[1]) & 2) !== 0) bridges.add(`${lx} ${lz}`);
        if (level > 0 && /(?:^| )[uo]\d/.test(m[4]!)) floors.push([level, lx, lz]);
        continue;
      }
      const [id, shape = 10, angle = 0] = m[4]!.trim().split(' ').map(Number) as [number, number?, number?];
      const p = bridges.has(`${lx} ${lz}`) ? level - 1 : level;
      if (p >= 0) objects.push({ id, shape, angle, at: { x: baseX + lx, z: baseZ + lz, p } });
    }
    for (const [level, lx, lz] of floors) {
      const p = bridges.has(`${lx} ${lz}`) ? level - 1 : level;
      if (p > 0) ground.add(key(baseX + lx, baseZ + lz, p));
    }
  }

  // Areas: a flood through the walkable tiles. A diagonal step needs both straight steps, so four directions do.
  const area = new Map<number, Int32Array>();
  const slot = (x: number, z: number) => ((x & 7) << 3) | (z & 7);
  const areaAt = (c: Coord): number => area.get(key(c.x & ~7, c.z & ~7, c.p))?.[slot(c.x, c.z)] ?? 0;
  const open = (x: number, z: number, p: number) =>
    real.has(key(x & ~7, z & ~7, p)) && wildernessLevel(x, z, p) === 0 && (p === 0 || ground.has(key(x, z, p))) && pathfinding.isTileWalkable(p, x, z);
  const mark = (x: number, z: number, p: number, id: number) => {
    const k = key(x & ~7, z & ~7, p);
    let tiles = area.get(k);
    if (!tiles) area.set(k, tiles = new Int32Array(64));
    tiles[slot(x, z)] = id;
  };
  let areas = 0;
  for (const [p, zx, zz] of zones) {
    for (let t = 0; t < 64; t++) {
      const x = (zx & ~7) + (t >> 3);
      const z = (zz & ~7) + (t & 7);
      if (areaAt({ x, z, p }) !== 0 || !open(x, z, p)) continue;
      const id = ++areas;
      mark(x, z, p, id);
      const stack = [x, z];
      while (stack.length > 0) {
        const cz = stack.pop()!;
        const cx = stack.pop()!;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const [nx, nz] = [cx + dx, cz + dz];
          if (areaAt({ x: nx, z: nz, p }) !== 0 || !rsmod.canTravel(p, cx, cz, dx, dz, 1, 0, 0) || !open(nx, nz, p)) continue;
          mark(nx, nz, p, id);
          stack.push(nx, nz);
        }
      }
    }
  }

  // Scripts, constants and configs. A file outside _unpack changes the unpacked config of the same name.
  const lib: Library = { scripts: new Map(), constants: new Map(), blocked: c => !pathfinding.isTileWalkable(c.p, c.x, c.z) };
  for (const file of walkContentFiles(scriptsDir, '.constant')) {
    for (const m of stripComments(readFileSync(file, 'utf8')).matchAll(/^\s*\^(\w+)\s*=\s*(.+?)\s*$/gm)) lib.constants.set(m[1]!, m[2]!);
  }
  for (const file of walkContentFiles(scriptsDir, '.rs2')) addScripts(lib, readFileSync(file, 'utf8'));
  const unpackedFirst = (ext: string) => {
    const files = walkContentFiles(scriptsDir, ext);
    const unpacked = (f: string) => /[\\/]_unpack[\\/]/.test(f);
    return [...files.filter(unpacked), ...files.filter(f => !unpacked(f))];
  };
  const locs = new Map<string, LocConfig>();
  for (const file of unpackedFirst('.loc')) {
    parseIniBlocks(file, (debug, lines) => {
      const c = locs.get(debug) ?? { width: 1, length: 1, approach: 0, ops: [] };
      for (const line of lines) {
        const eq = line.indexOf('=');
        const [k, v] = [line.slice(0, eq), line.slice(eq + 1).trim()];
        if (k === 'name') c.name = v;
        else if (k === 'category') c.category = v;
        else if (k === 'blockwalk') c.walkThrough = v === 'no';
        else if (k === 'width') c.width = Number(v);
        else if (k === 'length') c.length = Number(v);
        else if (k === 'forceapproach') c.approach = { top: 0b1110, right: 0b1101, bottom: 0b1011, left: 0b0111 }[v] ?? 0;
        else if (/^op[1-5]$/.test(k)) c.ops[Number(k[2])] = v === 'hidden' ? undefined : v;
      }
      locs.set(debug, c);
    });
  }
  const moving = movingScripts(lib, type => locs.get(type)?.walkThrough === true);
  const items = new Map<string, string>();
  for (const file of unpackedFirst('.obj')) {
    parseIniBlocks(file, (debug, lines) => {
      const name = lines.find(l => l.startsWith('name='))?.slice(5).trim();
      if (name) items.set(debug, name);
    });
  }
  const itemName = (id: string) => items.get(id) ?? id;
  const names = new Map<number, string>();
  for (const line of readFileSync(join(contentDir, 'pack', 'loc.pack'), 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) names.set(Number(line.slice(0, eq)), line.slice(eq + 1).trim());
  }

  const words = (raw: string[]) => [...new Set(raw.map(t => needText(t, itemName)))];

  const best = new Map<string, WorldLink>();
  const offer = (link: WorldLink) => {
    const k = `${link.id ?? link.trip}|${link.at?.join()}|${link.from[3]}|${link.to[3]}`;
    const old = best.get(k);
    const weight = (l: WorldLink) => (l.needs?.length ?? 0) * 10 + (l.choices?.length ?? 0) * 2 + l.ops.length;
    if (!old || weight(link) < weight(old)) best.set(k, link);
  };
  const place = (c: Coord): WorldLink['from'] => [c.x, c.z, c.p, areaAt(c)];

  for (const { id, shape, angle, at } of objects) {
    const type = names.get(id);
    const config = type === undefined ? undefined : locs.get(type);
    const { p } = at;
    if (!type || !config || !config.ops.some(Boolean)) continue;
    const use: LocUse = { type, at, angle, shape, ...(config.category ? { category: config.category } : {}) };
    const scripted = [1, 2, 3, 4, 5].filter(n => config.ops[n] && moving.has(lib.scripts.has(`oploc${n},${type}`) ? `oploc${n},${type}` : `oploc${n},_${config.category}`));
    if (scripted.length === 0) continue;
    const [w, l] = angle % 2 === 1 ? [config.length, config.width] : [config.width, config.length];
    const stands: Coord[] = [];
    const cleared: { stand: Coord; op: string; needs: string[]; choices: string[] }[] = [];
    for (let sx = at.x - 1; sx <= at.x + w; sx++) {
      for (let sz = at.z - 1; sz <= at.z + l; sz++) {
        const stand = { x: sx, z: sz, p };
        if (areaAt(stand) === 0 || !rsmod.reached(p, sx, sz, at.x, at.z, config.width, config.length, 1, angle, shape, config.approach)) continue;
        const follow = (current: LocUse, ops: string[], needs: string[], choices: string[]) => {
          const c = locs.get(current.type);
          for (let n = 1; n <= 5; n++) {
            if (!c?.ops[n]) continue;
            const ends = runOption(lib, current, n, stand);
            for (const end of ends) {
              const all = [...needs, ...end.needs];
              const replies = [...choices, ...end.choices];
              if ('opened' in end && end.opened) {
                if (locs.get(end.opened)?.walkThrough && !config.walkThrough && ops.length === 0) cleared.push({ stand, op: c.ops[n]!, needs: words(all), choices: replies });
                const { category, ...rest } = current;
                const next = locs.get(end.opened)?.category;
                if (ops.length === 0) follow({ ...rest, type: end.opened, ...(next ? { category: next } : {}) }, [c.ops[n]!], all, replies);
              } else if ('to' in end) {
                const to = areaAt(end.to);
                if (to === 0 || to === areaAt(stand)) continue;
                const texts = words(all);
                offer({
                  id, name: config.name ?? type, at: [at.x, at.z], ops: [...ops, c.ops[n]!],
                  from: place(stand), to: place(end.to),
                  ...(replies.length > 0 ? { choices: replies } : {}),
                  ...(texts.length > 0 ? { needs: texts } : {}),
                });
              }
            }
          }
        };
        follow(use, [], [], []);
        stands.push(stand);
      }
    }
    for (const { stand, op, needs, choices } of cleared) {
      for (const other of stands) {
        if (areaAt(other) === areaAt(stand)) continue;
        offer({
          id, name: config.name ?? type, at: [at.x, at.z], ops: [op], through: true, from: place(stand), to: place(other),
          ...(choices.length > 0 ? { choices } : {}), ...(needs.length > 0 ? { needs } : {}),
        });
      }
    }
  }

  // Boats, gliders and carts. The planner names them, and the agent pays and talks.
  const near = (c: Coord): Coord | null => {
    for (let r = 0; r <= 6; r++) {
      for (let x = c.x - r; x <= c.x + r; x++) for (let z = c.z - r; z <= c.z + r; z++) {
        if (Math.max(Math.abs(x - c.x), Math.abs(z - c.z)) === r && areaAt({ x, z, p: c.p }) !== 0) return { x, z, p: c.p };
      }
    }
    return null;
  };
  for (const trip of trips) {
    const to = trip.dest && near(trip.dest);
    if (!to || trip.kind === 'toll') continue;
    for (const start of trip.from) {
      const from = near(start);
      if (!from || areaAt(from) === areaAt(to)) continue;
      const needs = [
        ...(trip.fare ? [`${trip.fare} coins`] : []),
        ...(trip.items ?? []).map(i => `item: ${i.replaceAll('_', ' ')}`),
        ...(trip.req ?? []).map(q => `quest stage: ${q}`),
      ];
      offer({ trip: trip.id, name: `${trip.kind} to ${trip.to}${trip.npc ? ` (${trip.npc})` : ''}`, ops: [], from: place(from), to: place(to), ...(needs.length > 0 ? { needs } : {}) });
    }
  }

  // A portal with a random end is no way to a place.
  const ends = new Map<string, Set<number>>();
  const gamble = (l: WorldLink) => l.needs?.includes(LUCK) ? `${l.id}|${l.at?.join()}|${l.from[3]}` : null;
  for (const link of best.values()) {
    const k = gamble(link);
    if (k) ends.set(k, (ends.get(k) ?? new Set()).add(link.to[3]));
  }
  const links = [...best.values()].filter(l => (ends.get(gamble(l) ?? '')?.size ?? 0) <= 2).sort((a, b) =>
    a.from[2] - b.from[2] || a.from[0] - b.from[0] || a.from[1] - b.from[1] || (a.id ?? 0) - (b.id ?? 0) || a.to[0] - b.to[0] || a.to[1] - b.to[1] || a.to[2] - b.to[2]
    || (a.name < b.name ? -1 : 1));
  const ids = new Map<number, number>();
  const renumber = (n: number) => { if (!ids.has(n)) ids.set(n, ids.size + 1); return ids.get(n)!; };
  for (const link of links) { link.from[3] = renumber(link.from[3]); link.to[3] = renumber(link.to[3]); }

  const voids: [number, number][] = [];
  for (let x = 2304; x <= 3392; x += 8) for (let z = 2944; z <= 3584; z += 8) {
    if (!real.has(key(x, z, 0)) && pathfinding.isZoneAllocated(0, x, z)) voids.push([x, z]);
  }
  return { links, voids };
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const at = process.argv.indexOf('--out');
  const out = at > 0 ? resolve(process.argv[at + 1]!) : join(root, 'knowledge', 'world', 'links.json');
  const { trips } = JSON.parse(readFileSync(join(root, 'knowledge', 'world', 'travel.json'), 'utf8')) as { trips: TravelTrip[] };
  const { links, voids } = await buildLinks(join(root, 'vendor', 'rs-sdk'), trips);
  const about = {
    generatedBy: 'scripts/build-links.ts',
    regenerate: 'bun scripts/build-links.ts',
    source: 'vendor/rs-sdk server content (maps, object configs, scripts) and sdk/collision-data.json; boats and gliders from travel.json',
    contentRev: 289,
    note: 'Each link joins two areas between which nobody can walk. from and to are [x, z, floor, area]. Use the ops of the object at `at` in order, and give the replies of `choices`. `needs` lists the conditions of the script. voids are zones that the SDK map shows as open land and that are sea.',
  };
  writeFileSync(out, `{"_about":${JSON.stringify(about)},\n"voids":${JSON.stringify(voids)},\n"links":[\n${links.map(l => JSON.stringify(l)).join(',\n')}\n]}\n`);
  console.log(`${links.length} links, ${links.filter(l => !l.needs).length} without a condition, ${voids.length} sea zones -> ${out}`);
}
