// Reads the drop tables of rev-289 RuneScript death triggers ([ai_queue3,...]).
// A small statement parser walks each script and keeps the exact values that each random roll can
// still have. So `if ($r < 5) {...; return;} if ($r < 9)`, else chains and nested rolls all give true odds.

export type SharedTableKind = 'herb' | 'jewel' | 'ultrarare';
export type DropTableKind = SharedTableKind | 'clue_easy' | 'clue_medium' | 'clue_hard';

/** Stands for `npc_param(death_drop)`: the item depends on the NPC, not on the script. */
export const DEATH_DROP = '@death_drop';

export interface DropItem {
  itemDebug: string;
  qty: string;
  minQty: number;
  maxQty: number;
  note?: 'always';
  /** The drop also needs a condition that is not a roll, such as a quest stage. */
  conditional?: boolean;
  weight?: number;
  denom?: number;
}

export interface DropTableRef {
  kind: DropTableKind;
  weight?: number;
  denom?: number;
  multiRoll?: boolean;
}

export interface ScriptDrops {
  items: DropItem[];
  tables: DropTableRef[];
}

export interface DropScriptSource {
  procs: ReadonlyMap<string, string>;
  labels: ReadonlyMap<string, string>;
}

export interface DropNpc {
  debug: string;
  category?: string;
}

type Stmt =
  | { k: 'if'; cond: string; then: Stmt[]; else: Stmt[] | null }
  | { k: 'block'; body: Stmt[] }
  | { k: 'while'; body: Stmt[] }
  | { k: 'switch'; cases: Stmt[][] }
  | { k: 'return' }
  | { k: 'expr'; text: string };

type Cond =
  | { k: 'and' | 'or'; parts: Cond[] }
  | { k: 'cmp'; op: string; left: string; right: string }
  | { k: 'unknown' };

interface Roll { n: number; vals: number[] }
interface Prob { weight: number; denom: number }
interface State {
  /** Probability of rolls that are no longer in `rolls`. */
  prob: Prob;
  rolls: Map<string, Roll>;
  /** Item variables, such as `def_namedobj $drop = npc_param(death_drop)`. */
  items: Map<string, string>;
  conditional: boolean;
}

/** Rolls above this size are treated as an unknown condition. */
const MAX_ROLL = 8_192;
const MAX_CALL_DEPTH = 12;
/** A branch that is this likely counts as certain: 511/512 before a 128-roll adds noise, not facts. */
const NEAR_CERTAIN = 0.98;

const TABLE_PROCS: Record<string, SharedTableKind> = {
  '~randomherb': 'herb',
  '~randomjewel': 'jewel',
  '~ultrarare_getitem': 'ultrarare',
};

/** The index after the bracket that closes the one at `open`. Skips quoted text. */
function closeIndex(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"') { i = quoteEnd(src, i); continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i + 1;
  }
  return src.length;
}

function quoteEnd(src: string, open: number): number {
  for (let i = open + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '"') return i;
  }
  return src.length;
}

function stripComments(src: string): string {
  return src.replace(/"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, m => (m[0] === '"' ? m : ' '));
}

function splitArgs(callArgs: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < callArgs.length; i++) {
    const ch = callArgs[i]!;
    if (ch === '"') i = quoteEnd(callArgs, i);
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      args.push(callArgs.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = callArgs.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/** Splits a script body into its parameter names and its statements. */
function parseBody(raw: string): { params: string[]; body: Stmt[] } {
  const src = stripComments(raw);
  let pos = 0;
  const ws = () => { while (pos < src.length && /\s/.test(src[pos]!)) pos++; };
  const wordAt = (): string => /^[a-z_0-9]+/i.exec(src.slice(pos, pos + 40))?.[0] ?? '';

  let params: string[] = [];
  ws();
  for (let group = 0; src[pos] === '('; group++) {
    const end = closeIndex(src, pos);
    // The first group is the parameters, the second is the return types.
    if (group === 0) params = splitArgs(src.slice(pos + 1, end - 1)).map(p => p.split(/\s+/).pop() ?? '');
    pos = end;
    ws();
  }

  const condition = (): string => {
    ws();
    if (src[pos] !== '(') return '';
    const start = pos;
    pos = closeIndex(src, pos);
    return src.slice(start + 1, pos - 1).trim();
  };

  const list = (stop: (word: string) => boolean): Stmt[] => {
    const out: Stmt[] = [];
    for (;;) {
      ws();
      if (pos >= src.length || src[pos] === '}' || stop(wordAt())) return out;
      if (src[pos] === ';') { pos++; continue; }
      out.push(statement());
    }
  };

  const nested = (): Stmt[] => {
    const s = statement();
    return s.k === 'block' ? s.body : [s];
  };

  const statement = (): Stmt => {
    ws();
    if (src[pos] === '{') {
      pos++;
      const body = list(() => false);
      if (src[pos] === '}') pos++;
      return { k: 'block', body };
    }
    const word = wordAt();
    if (word === 'if') {
      pos += 2;
      const cond = condition();
      const then = nested();
      ws();
      if (wordAt() !== 'else') return { k: 'if', cond, then, else: null };
      pos += 4;
      return { k: 'if', cond, then, else: nested() };
    }
    if (word === 'while') {
      pos += 5;
      condition();
      return { k: 'while', body: nested() };
    }
    if (word.startsWith('switch_')) {
      pos += word.length;
      condition();
      ws();
      const cases: Stmt[][] = [];
      if (src[pos] === '{') {
        pos++;
        for (;;) {
          ws();
          if (wordAt() !== 'case') break;
          while (pos < src.length && src[pos] !== ':') pos = src[pos] === '"' ? quoteEnd(src, pos) + 1 : pos + 1;
          pos++;
          cases.push(list(w => w === 'case'));
        }
        if (src[pos] === '}') pos++;
      }
      return { k: 'switch', cases };
    }
    const start = pos;
    while (pos < src.length && src[pos] !== ';' && src[pos] !== '}') {
      if (src[pos] === '"') pos = quoteEnd(src, pos) + 1;
      else if (src[pos] === '(') pos = closeIndex(src, pos);
      else pos++;
    }
    const text = src.slice(start, pos).trim();
    if (src[pos] === ';') pos++;
    // A stray character must still move the reader forward.
    if (pos === start) pos++;
    return word === 'return' ? { k: 'return' } : { k: 'expr', text };
  };

  const body: Stmt[] = [];
  while (pos < src.length) {
    body.push(...list(() => false));
    if (src[pos] === '}') pos++;
  }
  return { params, body };
}

function splitTop(src: string, sep: '|' | '&'): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '"') i = quoteEnd(src, i);
    else if (src[i] === '(') i = closeIndex(src, i) - 1;
    else if (src[i] === sep) { out.push(src.slice(start, i)); start = i + 1; }
  }
  out.push(src.slice(start));
  return out.map(s => s.trim());
}

function parseCond(src: string): Cond {
  const s = src.trim();
  const ors = splitTop(s, '|');
  if (ors.length > 1) return { k: 'or', parts: ors.map(parseCond) };
  const ands = splitTop(s, '&');
  if (ands.length > 1) return { k: 'and', parts: ands.map(parseCond) };
  if (s.startsWith('(') && closeIndex(s, 0) === s.length) return parseCond(s.slice(1, -1));
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"') i = quoteEnd(s, i);
    else if (s[i] === '(') i = closeIndex(s, i) - 1;
    else if (/[<>=!]/.test(s[i]!)) {
      const op = s[i + 1] === '=' ? s.slice(i, i + 2) : s[i]!;
      return { k: 'cmp', op, left: s.slice(0, i).trim(), right: s.slice(i + op.length).trim() };
    }
  }
  return { k: 'unknown' };
}

/** The `$roll` variables and inline `random(N)` calls that a condition compares. */
function rollTerms(c: Cond, out: Set<string>): Set<string> {
  if (c.k === 'and' || c.k === 'or') for (const p of c.parts) rollTerms(p, out);
  else if (c.k === 'cmp') {
    for (const side of [c.left, c.right]) if (/^\$\w+$|^random(?:inc)?\(\s*\d+\s*\)$/.test(side)) out.add(side);
  }
  return out;
}

function rollOf(expr: string): Roll | null {
  const m = /^random(inc)?\(\s*(\d+)\s*\)$/.exec(expr);
  if (!m) return null;
  const n = Number(m[2]) + (m[1] ? 1 : 0);
  return n > 0 && n <= MAX_ROLL ? { n, vals: Array.from({ length: n }, (_, i) => i) } : null;
}

const times = (a: Prob, b: Prob): Prob =>
  a.weight === a.denom ? b : b.weight === b.denom ? a : { weight: a.weight * b.weight, denom: a.denom * b.denom };

function rollProb(r: Roll): Prob {
  return r.vals.length >= r.n * NEAR_CERTAIN ? { weight: 1, denom: 1 } : { weight: r.vals.length, denom: r.n };
}

function stateProb(s: State): Prob {
  let p = s.prob;
  for (const r of s.rolls.values()) p = times(p, rollProb(r));
  return p;
}

const copy = (s: State): State => ({ ...s, rolls: new Map(s.rolls), items: new Map(s.items) });
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Adds the chance of one more way to get the same drop. The sum is the expected rate, at most 1. */
export function addProb(into: { weight?: number; denom?: number }, more: { weight?: number; denom?: number }): void {
  if (into.weight === undefined || into.denom === undefined) return;
  if (more.weight === undefined || more.denom === undefined) {
    delete into.weight;
    delete into.denom;
    return;
  }
  const denom = into.denom / gcd(into.denom, more.denom) * more.denom;
  into.weight = Math.min(denom, into.weight * (denom / into.denom) + more.weight * (denom / more.denom));
  into.denom = denom;
}

function normalizeDropQty(rawQty: string | undefined): { qty: string; minQty: number; maxQty: number } {
  const s = (rawQty ?? '1').replace(/\s+/g, '');
  const span = (lo: number, hi: number) => ({ qty: lo === hi ? String(lo) : `${lo}-${hi}`, minQty: lo, maxQty: hi });
  if (/^\d+$/.test(s)) return span(Number(s), Number(s));
  const range = /^~random_range\((\d+),(\d+)\)$/.exec(s);
  if (range) return span(Math.min(Number(range[1]), Number(range[2])), Math.max(Number(range[1]), Number(range[2])));
  // A base plus a roll, in either order: add(3, randominc(1)), calc(random(11) + 2).
  const sum = /^(?:add\((.+),(.+)\)|calc\((.+)\+(.+)\))$/.exec(s);
  if (sum) {
    const [a, b] = [sum[1] ?? sum[3]!, sum[2] ?? sum[4]!];
    const [base, roll] = /^\d+$/.test(a) ? [a, b] : [b, a];
    const m = /^random(inc)?\((\d+)\)$/.exec(roll);
    if (m && /^\d+$/.test(base)) return span(Number(base), Number(base) + Math.max(0, Number(m[2]) - (m[1] ? 0 : 1)));
  }
  return { qty: s, minQty: 1, maxQty: 1 };
}

export interface DropScriptReader {
  /** The drops of one trigger body. Give `npc` to settle `npc_type` and `npc_category` checks. */
  read(body: string, npc?: DropNpc): ScriptDrops;
  /** True when the drops of a trigger can differ between the NPCs that share it. */
  dependsOnNpc(body: string): boolean;
}

export function createDropScriptReader(src: DropScriptSource): DropScriptReader {
  const parsed = new Map<string, ReturnType<typeof parseBody>>();
  const bodyOf = (raw: string) => {
    let p = parsed.get(raw);
    if (!p) parsed.set(raw, (p = parseBody(raw)));
    return p;
  };
  const conds = new Map<string, Cond>();
  const condOf = (raw: string) => {
    let c = conds.get(raw);
    if (!c) conds.set(raw, (c = parseCond(raw)));
    return c;
  };
  /** `@name` jumps to a label. `gosub(name)` and `~name(...)` call a proc and come back. */
  const callOf = (text: string): { body: string; name: string; args: string[]; jump: boolean } | null => {
    const m = /^(?:gosub\(\s*(\w+)\s*\)|([@~])\.?(\w+)\s*(\([\s\S]*\))?)$/.exec(text);
    if (!m) return null;
    const name = m[1] ?? m[3]!;
    // Clue scroll procs need the clue state of a player. `emit` reads their odds from the call.
    if (name.startsWith('trail_')) return null;
    const jump = m[2] === '@';
    const body = jump ? src.labels.get(name) ?? src.procs.get(name) : src.procs.get(name) ?? src.labels.get(name);
    return body === undefined ? null : { body, name, args: m[4] ? splitArgs(m[4].slice(1, -1)) : [], jump };
  };

  function read(raw: string, npc?: DropNpc): ScriptDrops {
    const items = new Map<string, DropItem>();
    const tables = new Map<DropTableKind, DropTableRef>();

    const holds = (c: Cond, state: State, term: string | null, value: number): boolean | null => {
      if (c.k === 'unknown') return null;
      if (c.k !== 'cmp') {
        const parts = c.parts.map(p => holds(p, state, term, value));
        const decided = c.k === 'or';
        if (parts.includes(decided)) return decided;
        return parts.includes(null) ? null : !decided;
      }
      const { op, left, right } = c;
      if (left === term && /^\d+$/.test(right)) {
        const n = Number(right);
        if (op === '<') return value < n;
        if (op === '<=') return value <= n;
        if (op === '>') return value > n;
        if (op === '>=') return value >= n;
        return op === '=' ? value === n : value !== n;
      }
      if (op !== '=' && op !== '!') return null;
      const same = op === '=';
      // The questions these tables ask assume that a player on a members world made the kill.
      if (/^(?:npc_findhero|map_members|finduid\(.*\)|p_finduid\(.*\))$/.test(left)) {
        if (/^\^?true$/.test(right)) return same;
        if (/^\^?false$/.test(right)) return !same;
        return null;
      }
      if (npc && left === 'npc_type') return (npc.debug === right) === same;
      if (npc && left === 'npc_category') return (npc.category === right) === same;
      if (right === 'null' && state.items.has(left)) return !same;
      return null;
    };

    const branch = (cond: string, state: State): { yes: State | null; no: State | null } => {
      const c = condOf(cond);
      const terms = [...rollTerms(c, new Set())].filter(t => !t.startsWith('$') || state.rolls.has(t));
      const roll = terms.length === 1 ? state.rolls.get(terms[0]!) ?? rollOf(terms[0]!) : null;
      if (!roll) {
        const known = holds(c, state, null, 0);
        if (known === true) return { yes: copy(state), no: null };
        if (known === false) return { yes: null, no: copy(state) };
        return { yes: { ...copy(state), conditional: true }, no: { ...copy(state), conditional: true } };
      }
      const term = terms[0]!;
      const yes: number[] = [];
      const no: number[] = [];
      let unsure = false;
      for (const v of roll.vals) {
        const r = holds(c, state, term, v);
        if (r !== false) yes.push(v);
        if (r !== true) no.push(v);
        if (r === null) unsure = true;
      }
      const narrowed = (vals: number[]): State | null => {
        if (vals.length === 0) return null;
        const s = copy(state);
        if (term.startsWith('$')) s.rolls.set(term, { n: roll.n, vals });
        else s.prob = times(s.prob, rollProb({ n: roll.n, vals }));
        if (unsure) s.conditional = true;
        return s;
      };
      return { yes: narrowed(yes), no: narrowed(no) };
    };

    const addTable = (kind: DropTableKind, p: Prob, here: Set<DropTableKind>) => {
      const known = tables.get(kind);
      if (here.has(kind)) {
        if (known) known.multiRoll = true;
        return;
      }
      here.add(kind);
      if (known) addProb(known, p);
      else tables.set(kind, { kind, weight: p.weight, denom: p.denom });
    };

    const addItem = (itemDebug: string, rawQty: string | undefined, state: State) => {
      const p = stateProb(state);
      const always = p.weight === p.denom && !state.conditional;
      const q = normalizeDropQty(rawQty);
      const known = items.get(itemDebug);
      if (!known) {
        items.set(itemDebug, {
          itemDebug, ...q,
          ...(always ? { note: 'always' as const } : p.weight < p.denom ? { weight: p.weight, denom: p.denom } : {}),
          ...(state.conditional ? { conditional: true } : {}),
        });
        return;
      }
      known.minQty = Math.min(known.minQty, q.minQty);
      known.maxQty = Math.max(known.maxQty, q.maxQty);
      known.qty = known.minQty === known.maxQty ? String(known.maxQty) : `${known.minQty}-${known.maxQty}`;
      if (always) {
        known.note = 'always';
        delete known.weight;
        delete known.denom;
      } else if (known.note !== 'always') {
        addProb(known, p.weight < p.denom ? p : {});
      }
      if (!state.conditional) delete known.conditional;
    };

    const itemOf = (arg: string, state: State): string | undefined => {
      if (arg === 'npc_param(death_drop)') return DEATH_DROP;
      if (arg.startsWith('$')) return state.items.get(arg);
      if (TABLE_PROCS[arg]) return arg;
      return /^[a-z0-9_]+$/.test(arg) && arg !== 'null' ? arg : undefined;
    };

    const emit = (text: string, state: State, here: Set<DropTableKind>) => {
      const clue = /^~trail_(easy|medium|hard)cluedrop\(\s*(\d+)/.exec(text);
      if (clue) addTable(`clue_${clue[1] as 'easy' | 'medium' | 'hard'}`, times(stateProb(state), { weight: 1, denom: Number(clue[2]) }), here);

      const add = /^obj_add(?:all)?\(/.exec(text);
      if (add) {
        const args = splitArgs(text.slice(add[0].length, closeIndex(text, add[0].length - 1) - 1));
        const item = args[1] === undefined ? undefined : itemOf(args[1], state);
        if (item === undefined) return;
        const table = TABLE_PROCS[item];
        if (table) addTable(table, stateProb(state), here);
        // obj_add(coord, item, ^lootdrop_duration) has no amount.
        else addItem(item, args.length >= 3 && !args[2]!.startsWith('^') ? args[2] : undefined, state);
        return;
      }

      const assign = /^(?:def_\w+\s+)?(\$\w+)(?:\s*,\s*\$\w+)*\s*=\s*([\s\S]+)$/.exec(text);
      if (!assign) return;
      const [, name, value] = assign as unknown as [string, string, string];
      const old = state.rolls.get(name);
      if (old) state.prob = times(state.prob, rollProb(old));
      state.rolls.delete(name);
      state.items.delete(name);
      const roll = rollOf(value.trim());
      if (roll) state.rolls.set(name, roll);
      else {
        const item = itemOf(value.trim(), state);
        if (item !== undefined && !/^(?:true|false|\d+)$/.test(item)) state.items.set(name, item);
      }
    };

    /** Runs the statements. Returns the state after them, or null when no path gets there. */
    const run = (stmts: readonly Stmt[], start: State, calls: readonly string[]): State | null => {
      let state: State | null = start;
      const here = new Set<DropTableKind>();
      for (const s of stmts) {
        if (!state) return null;
        if (s.k === 'return') return null;
        if (s.k === 'block') state = run(s.body, state, calls);
        else if (s.k === 'if') {
          const { yes, no } = branch(s.cond, state);
          const a: State | null = yes && run(s.then, yes, calls);
          const b: State | null = no && (s.else ? run(s.else, no, calls) : no);
          if (a && b) {
            // Both sides go on, so the check no longer narrows anything after it. A variable that the
            // sides leave with different items is unknown from here.
            const before = copy(state);
            for (const name of new Set([...a.items.keys(), ...b.items.keys()])) {
              const item = a.items.get(name);
              if (item !== undefined && item === b.items.get(name)) before.items.set(name, item);
              else before.items.delete(name);
            }
            state = before;
          } else state = a ?? b;
        } else if (s.k === 'while') run(s.body, { ...copy(state), conditional: true }, calls);
        else if (s.k === 'switch') for (const c of s.cases) run(c, { ...copy(state), conditional: true }, calls);
        else {
          const call = callOf(s.text);
          if (!call) { emit(s.text, state, here); continue; }
          if (!calls.includes(call.name) && calls.length < MAX_CALL_DEPTH) {
            const { params, body } = bodyOf(call.body);
            const inner = copy(state);
            params.forEach((p, i) => {
              const item = call.args[i] === undefined ? undefined : itemOf(call.args[i]!, state!);
              if (item !== undefined) inner.items.set(p, item);
            });
            run(body, inner, [...calls, call.name]);
          }
          if (call.jump) return null;
        }
      }
      return state;
    };

    run(bodyOf(raw).body, { prob: { weight: 1, denom: 1 }, rolls: new Map(), items: new Map(), conditional: false }, []);
    for (const t of tables.values()) if (t.weight === t.denom) { delete t.weight; delete t.denom; }
    return { items: [...items.values()], tables: [...tables.values()] };
  }

  function dependsOnNpc(raw: string, seen = new Set<string>()): boolean {
    if (/\bnpc_(?:type|category)\b/.test(raw)) return true;
    for (const m of raw.matchAll(/(?:gosub\(|[@~]\.?)(\w+)/g)) {
      const name = m[1]!;
      if (seen.has(name) || name.startsWith('trail_')) continue;
      seen.add(name);
      if ([src.procs.get(name), src.labels.get(name)].some(b => b !== undefined && dependsOnNpc(b, seen))) return true;
    }
    return false;
  }

  return { read, dependsOnNpc: raw => dependsOnNpc(raw) };
}
