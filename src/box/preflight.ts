// Lightweight static preflight checks for AI-written job code before spawning rsbox or saving.

export interface PreflightResult {
  errors: string[];
  warnings: string[];
}

const BLOCKED_BOT_METHODS = [
  'attackPlayer',
  'castSpellOnPlayer',
  'tradeWith',
  'trade',
  'serveTrades',
  'offerTradeItems',
  'acceptTrade',
  'declineTrade',
];

const BLOCKED_SDK_METHODS = [
  'sendInteractPlayer',
  'sendSpellOnPlayer',
  'sendSpellOnTarget',
  'sendTradeRequest',
  'sendOfferItem',
  'sendRetractItem',
  'sendAcceptTrade',
  'sendDeclineTrade',
];

const BLOCKED_METHOD_SET = new Set([...BLOCKED_BOT_METHODS, ...BLOCKED_SDK_METHODS]);

const SYNC_BOT_METHODS = new Set(['getEquipment', 'findEquippedItem']);

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'await', 'yield', 'else', 'do', 'of', 'export', 'default',
]);

/**
 * Strips comments and optionally string/template contents (while respecting /regex/ literals
 * including character classes and `${ ... }` expressions inside template literals) so static
 * pattern checks do not trip on comments, regexes, or static text while still inspecting template expressions.
 */
function stripCode(code: string, keepStrings = false): string {
  let out = '';
  let i = 0;
  let canStartRegex = true;
  let inTemplate = false;
  let templateBuf = '';
  const templateInterpStack: boolean[] = [];
  const templateBraceStack: number[] = [];

  while (i < code.length) {
    if (inTemplate) {
      const c = code[i]!;
      const hadInterp = templateInterpStack[templateInterpStack.length - 1] ?? false;
      if (c === '\\' && i + 1 < code.length) {
        if (keepStrings) out += c + code[i + 1]!;
        else if (!hadInterp) templateBuf += c + code[i + 1]!;
        i += 2;
        continue;
      }
      if (c === '`') {
        templateInterpStack.pop();
        if (!keepStrings && !hadInterp && BLOCKED_METHOD_SET.has(templateBuf)) out += templateBuf;
        templateBuf = '';
        out += '`';
        i++;
        inTemplate = false;
        canStartRegex = false;
        continue;
      }
      if (c === '$' && code[i + 1] === '{') {
        templateInterpStack[templateInterpStack.length - 1] = true;
        templateBuf = '';
        out += '${';
        i += 2;
        templateBraceStack.push(1);
        inTemplate = false;
        canStartRegex = true;
        continue;
      }
      if (keepStrings) out += c;
      else if (!hadInterp) templateBuf += c;
      i++;
      continue;
    }

    const ch = code[i]!;
    const next = code[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    // Regex literal when '/' starts an expression (not division)
    if (ch === '/' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < code.length) {
        const c = code[j]!;
        if (c === '\n' || c === '\r') break;
        if (c === '\\' && j + 1 < code.length) {
          j += 2;
          continue;
        }
        if (c === '[') {
          inClass = true;
          j++;
          continue;
        }
        if (c === ']' && inClass) {
          inClass = false;
          j++;
          continue;
        }
        if (c === '/' && !inClass) {
          j++;
          while (j < code.length && /[a-z]/i.test(code[j]!)) j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        out += keepStrings ? code.slice(i, j) : '/(?:)/';
        i = j;
        canStartRegex = false;
        continue;
      }
    }
    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let lit = quote;
      i++;
      while (i < code.length) {
        const c = code[i]!;
        if (c === '\\' && i + 1 < code.length) {
          lit += c + code[i + 1]!;
          i += 2;
          continue;
        }
        lit += c;
        i++;
        if (c === quote) break;
      }
      const inner = lit.length >= 2 && lit.endsWith(quote) ? lit.slice(1, -1) : '';
      out += keepStrings || BLOCKED_METHOD_SET.has(inner) ? lit : `${quote}${quote}`;
      canStartRegex = false;
      continue;
    }
    // Template literal
    if (ch === '`') {
      out += '`';
      i++;
      inTemplate = true;
      templateInterpStack.push(false);
      templateBuf = '';
      continue;
    }
    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1]!++;
        out += ch;
        i++;
        canStartRegex = true;
        continue;
      }
      if (ch === '}') {
        const nextDepth = templateBraceStack[templateBraceStack.length - 1]! - 1;
        out += ch;
        i++;
        if (nextDepth === 0) {
          templateBraceStack.pop();
          inTemplate = true;
        } else {
          templateBraceStack[templateBraceStack.length - 1] = nextDepth;
          canStartRegex = false;
        }
        continue;
      }
    }
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < code.length && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
      const word = code.slice(start, i);
      out += word;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < code.length && /[0-9a-zA-Z._]/.test(code[i]!)) i++;
      out += code.slice(start, i);
      canStartRegex = false;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next;
      i += 2;
      canStartRegex = false;
      continue;
    }
    if (ch === ')' || ch === ']') {
      out += ch;
      i++;
      canStartRegex = false;
      continue;
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      out += '...';
      i += 3;
      canStartRegex = true;
      continue;
    }
    canStartRegex = ch !== '.';
    out += ch;
    i++;
  }
  return out;
}

const BLOCKED_CALL_RE = new RegExp(
  `\\b(?:bot\\s*\\??\\.\\s*(?:${BLOCKED_BOT_METHODS.join('|')})|sdk\\s*\\??\\.\\s*(?:${BLOCKED_SDK_METHODS.join('|')}))\\b` +
  `|\\b(?:bot\\s*(?:\\?\\.\\s*)?\\[\\s*['"\`](?:${BLOCKED_BOT_METHODS.join('|')})['"\`]\\s*\\]|sdk\\s*(?:\\?\\.\\s*)?\\[\\s*['"\`](?:${BLOCKED_SDK_METHODS.join('|')})['"\`]\\s*\\])`,
  'g',
);

const COMMAND_CHAT_SAY_RE = /\b(?:sdk\s*\??\.\s*)?(?:sendSay|say)\s*(?:\?\.)?\s*\(\s*(['"`])\s*::/;
const PM_CALL_START_RE = /\b(?:sdk\s*\??\.\s*)?(?:sendPrivateMessage|dm)\s*(?:\?\.)?\s*\(/g;
const INFINITE_LOOP_RE = /\bwhile\s*\(\s*(?:true|[1-9]\d*|0x[0-9a-fA-F]*[1-9a-fA-F][0-9a-fA-F]*|!\s*0|!\s*false|!!\s*true)\s*\)|\bfor\s*\([^;()]*;\s*(?:true|[1-9]\d*|0x[0-9a-fA-F]*[1-9a-fA-F][0-9a-fA-F]*|!\s*0|!\s*false|!!\s*true)?\s*;[^;()]*\)/g;
const LOOP_EXIT_RE = /\b(?:break|return|throw|Date\.now|deadline|MAX_MS|timeout)\b/;

function findMatchingOpenBrace(code: string, closeIdx: number): number {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = code[i]!;
    if (ch === '}') depth++;
    else if (ch === '{') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingCloseBrace(code: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return code.length - 1;
}

function extractLoopScope(code: string, matchStart: number, matchEnd: number): string {
  // Handle `do { ... } while (true)` where the body precedes `while (...)`.
  if (code.slice(matchStart).startsWith('while')) {
    let prev = matchStart - 1;
    while (prev >= 0 && /\s/.test(code[prev]!)) prev--;
    if (prev >= 0 && code[prev] === '}') {
      const openIdx = findMatchingOpenBrace(code, prev);
      if (openIdx >= 0 && /\bdo\s*$/.test(code.slice(0, openIdx))) {
        return code.slice(openIdx, matchEnd);
      }
    }
  }

  let pos = matchEnd;
  while (pos < code.length && /\s/.test(code[pos]!)) pos++;
  if (pos >= code.length) return code.slice(matchStart, matchEnd);
  if (code[pos] === ';') return code.slice(matchStart, pos + 1);
  if (code[pos] === '{') {
    const closeIdx = findMatchingCloseBrace(code, pos);
    return code.slice(matchStart, closeIdx + 1);
  }

  // Single-statement loop body without braces.
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = pos; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (braceDepth === 0) return code.slice(matchStart, i);
      braceDepth--;
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !/^\s*else\b/.test(code.slice(i + 1))) {
        return code.slice(matchStart, i + 1);
      }
    } else if (ch === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return code.slice(matchStart, i + 1);
    }
  }
  return code.slice(matchStart);
}

function hasPmCommandInjection(code: string): boolean {
  for (const m of code.matchAll(PM_CALL_START_RE)) {
    let i = m.index! + m[0].length;
    let depth = 0;
    let inQuote: string | null = null;
    const templateBraceStack: number[] = [];
    while (i < code.length) {
      const ch = code[i]!;
      if (inQuote) {
        if (ch === '\\' && i + 1 < code.length) {
          i += 2;
          continue;
        }
        if (inQuote === '`' && ch === '$' && code[i + 1] === '{') {
          templateBraceStack.push(1);
          inQuote = null;
          depth++;
          i += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        inQuote = ch;
        i++;
        continue;
      }
      if (ch === '{' && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]!++;
        depth++;
        i++;
        continue;
      }
      if (ch === '}' && templateBraceStack.length > 0) {
        const nextDepth = templateBraceStack[templateBraceStack.length - 1]! - 1;
        depth--;
        i++;
        if (nextDepth === 0) {
          templateBraceStack.pop();
          inQuote = '`';
        } else {
          templateBraceStack[templateBraceStack.length - 1] = nextDepth;
        }
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++;
        i++;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) break;
        depth--;
        i++;
        continue;
      }
      if (ch === ',' && depth === 0) {
        if (/^\s*(['"`])\s*::/.test(code.slice(i + 1))) return true;
        break;
      }
      i++;
    }
  }
  return false;
}

/**
 * Runs static preflight checks on AI job code.
 * Static preflight is a fast syntax and guardrail check; security is enforced at runtime by
 * `src/gamelink/policy.ts` and OS `BOX_USER`/firewall isolation.
 * - `errors` reject unsafe/blocked calls or provably unbounded loops.
 * - `warnings` highlight likely mistakes (such as unawaited async `bot.*` calls) without breaking valid code.
 */
export function preflightJobCode(code: string): PreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const noCommentsOrStrings = stripCode(code, false);
  const noCommentsKeepStrings = stripCode(code, true);

  // 1. Blocked PvP / trade calls
  const blocked = [...new Set([...noCommentsOrStrings.matchAll(BLOCKED_CALL_RE)].map(m => m[0].replace(/(?:\?\.)?\s*\($/, '').replace(/\s+/g, '')))];
  if (blocked.length > 0) {
    errors.push(`Blocked PvP/trade API call(s): ${blocked.join(', ')}. Never attack or trade with other players.`);
  }

  // 2. Client command injection via chat ('::...')
  if (COMMAND_CHAT_SAY_RE.test(noCommentsKeepStrings) || hasPmCommandInjection(noCommentsKeepStrings)) {
    errors.push('Chat messages starting with "::" are blocked client commands.');
  }

  // 3. Unbounded infinite loop without deadline or exit statement in that loop's header/body
  for (const m of noCommentsOrStrings.matchAll(INFINITE_LOOP_RE)) {
    const start = m.index!;
    const scope = extractLoopScope(noCommentsOrStrings, start, start + m[0].length);
    if (!LOOP_EXIT_RE.test(scope)) {
      errors.push('Infinite loop (`while (true)` / `for (;;)`) must include a deadline or `break`/`return` exit condition.');
      break;
    }
  }

  // 4. Obvious unawaited async `bot.*` statement (warning only)
  const stmtRe = /(?:^|[;{}\n])\s*bot\s*\??\.\s*([A-Za-z0-9_]+)\s*(?:\?\.)?\s*\(/g;
  const bracketStack: string[] = [];
  let scanIdx = 0;
  for (const m of noCommentsOrStrings.matchAll(stmtRe)) {
    const idx = m.index!;
    while (scanIdx < idx) {
      const ch = noCommentsOrStrings[scanIdx]!;
      if (ch === '(' || ch === '[' || ch === '{') {
        bracketStack.push(ch);
      } else if (ch === ')' || ch === ']' || ch === '}') {
        const expected = ch === ')' ? '(' : ch === ']' ? '[' : '{';
        if (bracketStack.at(-1) === expected) bracketStack.pop();
      }
      scanIdx++;
    }
    if (noCommentsOrStrings[idx] === '\n') {
      const top = bracketStack.at(-1);
      if (top === '(' || top === '[') continue;
      if (/\b(?:await|return)\s*$/.test(noCommentsOrStrings.slice(0, idx))) continue;
    }
    const method = m[1]!;
    if (SYNC_BOT_METHODS.has(method)) continue;
    warnings.push(`bot.${method}() returns a Promise and appears unawaited.`);
  }

  return { errors, warnings: [...new Set(warnings)] };
}

const jobTranspiler = new Bun.Transpiler({ loader: 'ts' });

/**
 * Validates TypeScript syntax (including brace-escape prevention with `bot`, `sdk`, `protections`,
 * `args`, and `helpers` bindings) and runs static preflight checks.
 */
export function validateJobCode(code: string, opts: { preflight?: boolean } = {}): PreflightResult {
  try {
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any, args: Record<string, any>, helpers: any) {\n${code}\n}`);
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any, args: Record<string, any>, helpers: any) {\ntry {\n${code}\n} finally {}\n}`);
    jobTranspiler.transformSync(`export async function __job(bot: any, sdk: any, protections: any, args: Record<string, any>, helpers: any) {\nif (true) {\n${code}\n} else {}\n}`);
  } catch (err) {
    throw new Error(`Invalid job code: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (opts.preflight === false) {
    return { errors: [], warnings: [] };
  }
  const pf = preflightJobCode(code);
  if (pf.errors.length > 0) {
    throw new Error(`Invalid job code: ${pf.errors.join(' ')}`);
  }
  return pf;
}
