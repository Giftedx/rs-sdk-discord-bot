// Lightweight static preflight checks for AI-written job code before spawning rsbox or saving.
import * as helpersModule from './helpers';

export interface PreflightResult {
  errors: string[];
  warnings: string[];
}

export interface ValidateOptions {
  preflight?: boolean;
  extraCheck?: (code: string) => string[];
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

const AsyncFunction = (async () => {}).constructor;
const ASYNC_HELPER_METHODS = new Set(
  Object.entries(helpersModule)
    .filter(([, value]) => value instanceof AsyncFunction)
    .map(([key]) => key),
);

const KNOWN_HELPER_KEYS = new Set(Object.keys(helpersModule));

const CURRENT_ANTI_PATTERN_RE = /\b(?:hp|hitpoints|skill)\s*\??\.\s*current\b/i;
const HELPER_ACCESS_RE = /(?<![A-Za-z0-9_$.])helpers\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'new', 'await', 'yield', 'else', 'do', 'of', 'export', 'default',
]);

/**
 * Strips comments and optionally string/template contents (while respecting /regex/ literals
 * including character classes and `${ ... }` expressions inside template literals) so static
 * pattern checks do not trip on comments, regexes, or static text while still inspecting template expressions.
 * With `keepStrings` and `literals`, it also records where the output holds literal text: each string literal with
 * its quotes, each run of template text (from a backtick or the `}` that closes a `${ ... }` up to the next `${` or
 * closing backtick) and each regex literal, as [start, end) pairs of output offsets in order. A later scan can then
 * skip literal text with the same reading of quotes and regexes, without lexing the job again.
 */
function stripCodeBoth(code: string): {
  noCommentsOrStrings: string;
  noCommentsKeepStrings: string;
  literals: number[];
} {
  let stripped = '';
  let kept = '';
  const literals: number[] = [];
  let i = 0;
  let canStartRegex = true;
  let inTemplate = false;
  let templateBuf = '';
  // Where the current run of template text starts in `kept`.
  let templateTextStart = 0;
  const templateInterpStack: boolean[] = [];
  const templateBraceStack: number[] = [];
  const recordLiteral = (start: number) => {
    if (kept.length > start) literals.push(start, kept.length);
  };

  while (i < code.length) {
    if (inTemplate) {
      const c = code[i]!;
      const hadInterp = templateInterpStack[templateInterpStack.length - 1] ?? false;
      if (c === '\\' && i + 1 < code.length) {
        kept += c + code[i + 1]!;
        if (!hadInterp) templateBuf += c + code[i + 1]!;
        i += 2;
        continue;
      }
      if (c === '`') {
        templateInterpStack.pop();
        if (!hadInterp && BLOCKED_METHOD_SET.has(templateBuf)) stripped += templateBuf;
        templateBuf = '';
        stripped += '`';
        kept += '`';
        recordLiteral(templateTextStart);
        i++;
        inTemplate = false;
        canStartRegex = false;
        continue;
      }
      if (c === '$' && code[i + 1] === '{') {
        templateInterpStack[templateInterpStack.length - 1] = true;
        templateBuf = '';
        recordLiteral(templateTextStart);
        stripped += '${';
        kept += '${';
        i += 2;
        templateBraceStack.push(1);
        inTemplate = false;
        canStartRegex = true;
        continue;
      }
      kept += c;
      if (!hadInterp) templateBuf += c;
      i++;
      continue;
    }

    const ch = code[i]!;
    const next = code[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      stripped += ' ';
      kept += ' ';
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      stripped += ' ';
      kept += ' ';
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
        const start = kept.length;
        kept += code.slice(i, j);
        stripped += '/(?:)/';
        recordLiteral(start);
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
      const start = kept.length;
      kept += lit;
      stripped += BLOCKED_METHOD_SET.has(inner) ? lit : `${quote}${quote}`;
      recordLiteral(start);
      canStartRegex = false;
      continue;
    }
    // Template literal
    if (ch === '`') {
      templateTextStart = kept.length;
      stripped += '`';
      kept += '`';
      i++;
      inTemplate = true;
      templateInterpStack.push(false);
      templateBuf = '';
      continue;
    }
    if (templateBraceStack.length > 0) {
      if (ch === '{') {
        templateBraceStack[templateBraceStack.length - 1]!++;
        stripped += ch;
        kept += ch;
        i++;
        canStartRegex = true;
        continue;
      }
      if (ch === '}') {
        const nextDepth = templateBraceStack[templateBraceStack.length - 1]! - 1;
        stripped += ch;
        kept += ch;
        i++;
        if (nextDepth === 0) {
          templateBraceStack.pop();
          inTemplate = true;
          templateTextStart = kept.length;
        } else {
          templateBraceStack[templateBraceStack.length - 1] = nextDepth;
          canStartRegex = false;
        }
        continue;
      }
    }
    if (/\s/.test(ch)) {
      stripped += ch;
      kept += ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < code.length && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
      const word = code.slice(start, i);
      stripped += word;
      kept += word;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < code.length && /[0-9a-zA-Z._]/.test(code[i]!)) i++;
      const num = code.slice(start, i);
      stripped += num;
      kept += num;
      canStartRegex = false;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      const op = ch + next;
      stripped += op;
      kept += op;
      i += 2;
      canStartRegex = false;
      continue;
    }
    if (ch === ')' || ch === ']') {
      stripped += ch;
      kept += ch;
      i++;
      canStartRegex = false;
      continue;
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      stripped += '...';
      kept += '...';
      i += 3;
      canStartRegex = true;
      continue;
    }
    canStartRegex = ch !== '.';
    stripped += ch;
    kept += ch;
    i++;
  }
  // A template left open at the end of the job is literal text up to there.
  if (inTemplate) recordLiteral(templateTextStart);
  return { noCommentsOrStrings: stripped, noCommentsKeepStrings: kept, literals };
}

function receiverPattern(name: 'bot' | 'sdk'): string {
  return `(?:(?<![A-Za-z0-9_$.])(?:\\(\\s*)+${name}\\b(?:\\s*!)?(?:\\s*\\))+|\\b${name}\\b)(?:\\s*!)?`;
}

const BOT_RECEIVER = receiverPattern('bot');
const SDK_RECEIVER = receiverPattern('sdk');

const BLOCKED_CALL_RE = new RegExp(
  `(?:${BOT_RECEIVER}\\s*\\??\\.\\s*(?:${BLOCKED_BOT_METHODS.join('|')})|${SDK_RECEIVER}\\s*\\??\\.\\s*(?:${BLOCKED_SDK_METHODS.join('|')}))\\b` +
  `|(?:${BOT_RECEIVER}\\s*(?:\\?\\.\\s*)?\\[\\s*['"\`](?:${BLOCKED_BOT_METHODS.join('|')})['"\`]\\s*\\]|${SDK_RECEIVER}\\s*(?:\\?\\.\\s*)?\\[\\s*['"\`](?:${BLOCKED_SDK_METHODS.join('|')})['"\`]\\s*\\])`,
  'g',
);

const COMMAND_CHAT_SAY_RE = /(?:\b(?:sendSay|say)\b|\[\s*(['"`])(?:sendSay|say)\1\s*\])\s*(?:!\s*)?(?:\?\.\s*)?\(\s*(['"`])\s*::/g;
const PM_CALL_START_RE = /(?:\b(?:sendPrivateMessage|dm)\b|\[\s*(['"`])(?:sendPrivateMessage|dm)\1\s*\])\s*(?:!\s*)?(?:\?\.\s*)?\(/g;
// A private-message argument that starts with `::` after any white space, read from just after the comma before it.
const PM_COMMAND_ARG_RE = /\s*(['"`])\s*::/y;
const INFINITE_LOOP_RE = /\bwhile\s*\(\s*(?:true|[1-9]\d*|0x[0-9a-fA-F]*[1-9a-fA-F][0-9a-fA-F]*|!\s*0|!\s*false|!!\s*true)\s*\)|\bfor\s*\([^;()]*;\s*(?:true|[1-9]\d*|0x[0-9a-fA-F]*[1-9a-fA-F][0-9a-fA-F]*|!\s*0|!\s*false|!!\s*true)?\s*;[^;()]*\)/g;
const INNER_LOOP_KEYWORDS = new Set(['for', 'while', 'switch']);
const CONTROL_BLOCK_KEYWORDS = new Set(['if', 'catch', 'with']);
// Tokens after which a `{` inside a return type opens an object type literal (`): {`, `| {`, `<{`, `, {`, `[{`,
// and `=> {` after the parameters of a function type).
const TYPE_LITERAL_PREV_TOKENS = new Set([':', '|', '&', '<', ',', '[', '=>']);
// Words after which a `(` inside a return type still opens a type (`new (x: T) => U`, `keyof (A | B)`,
// `T extends (A | B) ? X : Y`).
const TYPE_PAREN_PREV_WORDS = new Set(['new', 'keyof', 'readonly', 'extends']);

// The most characters the loop-exit check may read in one preflightJobCode call (D-249). Each infinite loop's scope
// is read to find its end and again for an exit, so nested infinite loops read the same text twice per level, and
// the type-list and label-chain look-aheads read ahead of the scan. A loop counts twice its scope's length, plus the
// block read back to find a `do` before `while`; each look-ahead counts the characters it reads. A 40 000-character
// job with six nested infinite loops reads under 0.5M; the D-212 test's 8000 comparisons read about 4.2M. Past the
// budget, preflight fails closed instead of blocking the bot process for seconds.
const MAX_LOOP_SCAN_CHARS = 6_000_000;

// What is left of MAX_LOOP_SCAN_CHARS in one preflightJobCode call; below zero, the check stops.
interface ScanBudget { left: number }

// The label right after `break` or `continue` on the same line (a newline ends the statement by ASI), or null.
function breakLabelAt(code: string, from: number): string | null {
  let j = from;
  while (j < code.length && (code[j] === ' ' || code[j] === '\t')) j++;
  if (!/[A-Za-z_$]/.test(code[j] ?? '')) return null;
  const start = j;
  while (j < code.length && /[A-Za-z0-9_$]/.test(code[j]!)) j++;
  return code.slice(start, j);
}

function nextNonWsChar(code: string, from: number): string {
  let j = from;
  while (j < code.length && /\s/.test(code[j]!)) j++;
  return code[j] ?? '';
}

// Statements a `break <label>` can sit inside, so a label written before one of them can be a break target.
const LABELLED_STATEMENT_RE = /\s*:\s*(?:\{|(?:for|while|do|switch|if|try|with)(?![A-Za-z0-9_$]))/y;
const LABEL_CHAIN_RE = /\s*:\s*[A-Za-z_$][A-Za-z0-9_$]*(?=\s*:)/y;

// Whether the word ending at wordEnd is a label (`lbl: for ...`, `a: b: while ...`). The caller excludes
// `obj.key:`, `cond ? x :` and `case x:`. An object key or type annotation followed by `{` can still
// match; that only makes a break to an enclosing label of the same name count as no exit. Each label of
// the chain read past counts against the budget: every word of a chain reads the rest of it.
function isLabelDeclAt(code: string, wordEnd: number, budget: ScanBudget): boolean {
  let pos = wordEnd;
  for (;;) {
    LABELLED_STATEMENT_RE.lastIndex = pos;
    if (LABELLED_STATEMENT_RE.test(code)) return true;
    LABEL_CHAIN_RE.lastIndex = pos;
    const chained = LABEL_CHAIN_RE.exec(code);
    if (!chained) return false;
    budget.left -= chained[0].length;
    pos += chained[0].length;
  }
}

// The labels written directly before the loop that starts at `start` (`a: b: while ...` gives a and b).
// A `case x:` right before the loop is read as a label too, which only makes `continue x` count as no exit.
function ownLabelsBefore(code: string, start: number): Set<string> {
  const labels = new Set<string>();
  let k = start - 1;
  for (;;) {
    while (k >= 0 && /\s/.test(code[k]!)) k--;
    if (code[k] !== ':') return labels;
    k--;
    while (k >= 0 && /\s/.test(code[k]!)) k--;
    const end = k + 1;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(code[k]!)) k--;
    const word = code.slice(k + 1, end);
    if (!/^[A-Za-z_$]/.test(word)) return labels;
    labels.add(word);
  }
}

// `break <label>` leaves the scanned loop from any inner loop, switch or block unless the label is
// declared inside the loop (then it leaves only that inner statement). The loop's own labels and those
// of enclosing loops and blocks are outside the scope, so a break to them always leaves the loop.
// `continue <label>` leaves it in the same way, except for its own labels (`ownLabels`): continuing the
// scanned loop itself stays in it. Once the look-aheads have used up the budget, the scan stops and returns
// false; the caller then reports the budget, not this loop.
function hasLoopExit(scope: string, ownLabels: ReadonlySet<string>, budget: ScanBudget): boolean {
  let i = 0;
  // Advance past the outer loop header (`do`, `while (...)`, or `for (...)`) into its body.
  if (scope.startsWith('do') && /\s|\{/.test(scope[2] ?? '')) {
    i = 2;
  } else {
    const openParen = scope.indexOf('(');
    if (openParen !== -1) {
      let depth = 0;
      for (i = openParen; i < scope.length; i++) {
        if (scope[i] === '(') depth++;
        else if (scope[i] === ')') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
    }
  }

  type BraceKind = 'block' | 'fn' | 'inner_loop';
  const braceStack: BraceKind[] = [];
  const parenStack: Array<'fn' | 'inner_loop' | 'control' | 'expr'> = [];
  // Whether each open paren is the parameter list of a `function` or generator (its `):` is always a return type).
  const parenDeclStack: boolean[] = [];
  // Whether each open paren is the parameter list of an async arrow (`async (x): T => ...`), whose return
  // type ends at its own `=>`.
  const parenArrowStack: boolean[] = [];
  // Open `?` of ternaries outside parens, per brace level, so `c ? pick() : x` is not a return type.
  const ternaryStack: number[] = [0];
  let lastParenDecl = false;
  let lastParenArrow = false;
  // Whether the last `*` followed `function`, so `function* g(` and `function *g(` open a generator's parameters.
  let starAfterFunction = false;
  let fnDepth = 0;
  let innerLoopDepth = 0;
  let pendingInnerStmt = false;
  // Whether a token of that one-statement loop body was read already.
  let innerStmtStarted = false;
  // Whether that body stands right after `if (...)` or `else`, so the next word still belongs to it.
  let innerStmtOpen = false;
  let prevToken = '';
  let prevPrevToken = '';
  let afterArrow = false;
  let lastParenKind: 'fn' | 'inner_loop' | 'control' | 'expr' | null = null;
  let inReturnType = false;
  // The brace depth of the switch body whose `case` label is still open (up to its own `:`), or -1.
  let caseLabelDepth = -1;
  let outerBodyStarted = false;
  // Labels declared inside the scanned loop outside nested functions (each function has its own labels).
  const innerLabels = new Set<string>();
  // Whether each open brace is a class body, the only place where `m?(` is an optional method, not a ternary.
  const classBodyStack: boolean[] = [];
  // The paren depth of a `class` keyword whose body has not opened yet, or -1.
  let classHeaderParenDepth = -1;

  const pushBrace = (kind: BraceKind) => {
    braceStack.push(kind);
    if (kind === 'fn') fnDepth++;
    else if (kind === 'inner_loop') innerLoopDepth++;
  };

  while (i < scope.length) {
    if (budget.left < 0) return false;
    const ch = scope[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '=' && scope[i + 1] === '>') {
      if (inReturnType && prevToken === ')' && !lastParenArrow) {
        // `(x: number) => void` inside a return type: a function type, so the return type goes on. An
        // async arrow's `=>` ends its return type, and its body follows the last `=>` either way.
        prevPrevToken = prevToken;
        prevToken = '=>';
        i += 2;
        continue;
      }
      afterArrow = true;
      lastParenKind = null;
      inReturnType = false;
      prevPrevToken = prevToken;
      prevToken = '=>';
      i += 2;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < scope.length && /[A-Za-z0-9_$]/.test(scope[i]!)) i++;
      const word = scope.slice(start, i);
      if (pendingInnerStmt && parenStack.length === 0) {
        // `for (const x of xs) await f(x)\nif (done) break`: a statement word on a new line ends a loop body
        // without braces and semicolon, except after the header of an `if` or `else` in that body.
        if (innerStmtStarted && NEW_STATEMENT_WORDS.has(word) && /\n\s*$/.test(scope.slice(Math.max(0, start - 200), start)) &&
            !innerStmtOpen && !/^[=+\-*/%<>&|?:,.([]$|^=>$/.test(prevToken)) {
          pendingInnerStmt = false;
        }
        innerStmtStarted = true;
        innerStmtOpen = CONTROL_BLOCK_KEYWORDS.has(word) || INNER_LOOP_KEYWORDS.has(word) || word === 'else' || word === 'do';
      }
      if (
        fnDepth === 0 &&
        parenStack.length === 0 &&
        prevToken !== '.' &&
        prevToken !== '?' &&
        prevToken !== 'case' &&
        ternaryStack[ternaryStack.length - 1] === 0 &&
        isLabelDeclAt(scope, i, budget)
      ) {
        innerLabels.add(word);
      }
      if (
        parenStack.length === 0 &&
        !inReturnType &&
        !afterArrow &&
        prevToken !== '.' &&
        prevToken !== '#' &&
        nextNonWsChar(scope, i) !== ':'
      ) {
        if ((word === 'return' || word === 'throw') && fnDepth === 0) return true;
        if (word === 'break' && fnDepth === 0) {
          const label = breakLabelAt(scope, i);
          if (label !== null ? !innerLabels.has(label) : innerLoopDepth === 0 && !pendingInnerStmt) return true;
        }
        if (word === 'continue' && fnDepth === 0) {
          const label = breakLabelAt(scope, i);
          if (label !== null && !innerLabels.has(label) && !ownLabels.has(label)) return true;
        }
      }
      if (word === 'do' && parenStack.length === 0 && outerBodyStarted) {
        pendingInnerStmt = true;
        innerStmtStarted = true;
        innerStmtOpen = true;
      }
      if (
        word === 'case' &&
        parenStack.length === 0 &&
        prevToken !== '.' &&
        prevToken !== '#' &&
        braceStack[braceStack.length - 1] === 'inner_loop'
      ) {
        // A case label opens directly in a switch body (a method named `case` sits in a class or object brace;
        // `o.case` and `this.#case` are no labels). No ternary spans a `case` keyword, so a `?` counted
        // earlier at this level (`let t: [A, B?] = v` without a semicolon) cannot keep the label open.
        caseLabelDepth = braceStack.length;
        ternaryStack[ternaryStack.length - 1] = 0;
      }
      if (word === 'class' && prevToken !== '.' && prevToken !== '#') classHeaderParenDepth = parenStack.length;
      if (word !== 'async' && word !== 'await' && !inReturnType) {
        lastParenKind = null;
      }
      prevPrevToken = prevToken;
      prevToken = word;
      afterArrow = false;
      continue;
    }
    if (ch === '(' && inReturnType && parenStack.length === 0 && (!/^[A-Za-z_$]/.test(prevToken) || TYPE_PAREN_PREV_WORDS.has(prevToken))) {
      // `function f(): (A | B) { ... }`, `Array<(x: number) => void>`: a parenthesised type or the
      // parameters of a function type, not a call. Skip it whole, so the body `{` that follows is
      // still read as the function brace. A word before it (`if (`, `g(`) means no type goes on.
      i = findMatchingCloseParen(scope, i) + 1;
      prevPrevToken = prevToken;
      prevToken = ')';
      continue;
    }
    if (
      ch === '<' &&
      parenStack.length === 0 &&
      !inReturnType &&
      (/^[A-Za-z_$]/.test(prevToken) || (prevToken === '*' && prevPrevToken === 'function'))
    ) {
      // `function f<T>(`, `m<T>(`, `f<T>(x)`: skip the type parameters or arguments, so the parameter list
      // and body that follow read as those of `function f(`, `m(` and `f(x)`.
      const end = typeParamsEndBeforeParen(scope, i, budget);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (ch === '(') {
      let kind: 'fn' | 'inner_loop' | 'control' | 'expr' = 'expr';
      if (prevToken === 'function' || (prevToken === '*' && prevPrevToken === 'function')) {
        kind = 'fn';
      } else if (INNER_LOOP_KEYWORDS.has(prevToken) || (prevToken === 'await' && prevPrevToken === 'for')) {
        kind = 'inner_loop';
      } else if (CONTROL_BLOCK_KEYWORDS.has(prevToken)) {
        kind = 'control';
      } else if (/^[A-Za-z_$]/.test(prevToken) && prevPrevToken !== '.' && prevPrevToken !== 'new') {
        kind = 'fn';
      }
      parenStack.push(kind);
      parenDeclStack.push(
        prevToken === 'function' ||
          prevPrevToken === 'function' ||
          (prevToken === '*' && prevPrevToken === 'function') ||
          (prevPrevToken === '*' && starAfterFunction && /^[A-Za-z_$]/.test(prevToken)),
      );
      parenArrowStack.push(prevToken === 'async');
      lastParenKind = null;
      inReturnType = false;
      afterArrow = false;
      prevPrevToken = prevToken;
      prevToken = '(';
      i++;
      continue;
    }
    if (ch === ')') {
      const popped = parenStack.pop() ?? 'expr';
      const poppedDecl = parenDeclStack.pop() ?? false;
      const poppedArrow = parenArrowStack.pop() ?? false;
      if (parenStack.length === 0) {
        lastParenKind = popped;
        lastParenDecl = poppedDecl;
        lastParenArrow = poppedArrow;
        inReturnType = false;
        if (popped === 'inner_loop') {
          pendingInnerStmt = true;
          innerStmtStarted = false;
        }
      }
      afterArrow = false;
      prevPrevToken = prevToken;
      prevToken = ')';
      i++;
      continue;
    }
    if (ch === '?' && parenStack.length === 0) {
      if (scope[i + 1] === '?') {
        // `??` and `??=`: not a ternary.
        prevPrevToken = prevToken;
        prevToken = '??';
        lastParenKind = null;
        afterArrow = false;
        i += 2;
        continue;
      }
      if (classBodyStack.at(-1) === true && /^[A-Za-z_$]/.test(prevToken) && /^[(<]$/.test(nextNonWsChar(scope, i + 1))) {
        // `m?(): T { ... }` and `m?<T>(` in a class body: an optional method, whose `?` is no ternary. Skip it,
        // so the parameter list and body read as those of `m()`.
        i++;
        continue;
      }
      // `?.` is optional chaining unless a digit follows (`c ?.5 : x`). In a return type, `?` belongs to a
      // conditional or optional type (`T extends A ? B : C`, `[A, B?]`), so its `:` keeps the type going.
      if (!inReturnType && (scope[i + 1] !== '.' || /[0-9]/.test(scope[i + 2] ?? ''))) ternaryStack[ternaryStack.length - 1]!++;
    }
    if (ch === ':' && parenStack.length === 0) {
      const level = ternaryStack.length - 1;
      // The `:` that ends a case label is never a return type, so a call in the label (`case f():`,
      // `case await f():`, `case a + f():`) does not turn the case body into a function body. The
      // parameters of a `function` written in the label still take a return type.
      const endsCaseLabel = caseLabelDepth === braceStack.length && ternaryStack[level] === 0;
      if (lastParenKind === 'fn' && (lastParenDecl || (ternaryStack[level] === 0 && !endsCaseLabel))) {
        inReturnType = true;
        prevPrevToken = prevToken;
        prevToken = ':';
        i++;
        continue;
      }
      if (endsCaseLabel) {
        caseLabelDepth = -1;
        lastParenKind = null;
      }
      if (ternaryStack[level]! > 0) {
        ternaryStack[level]!--;
        lastParenKind = null;
      }
    }
    if (ch === '{' && inReturnType && TYPE_LITERAL_PREV_TOKENS.has(prevToken)) {
      // `function f(): { a: number } { ... }`: this brace opens a type literal, not the function body.
      i = findMatchingCloseBrace(scope, i) + 1;
      prevPrevToken = prevToken;
      prevToken = '}';
      // The type then goes on (`| null`, `[]`, `>`) or the body `{` follows. A word next means the `:` was
      // no return type (`case f(): { ... } return;`), so the skipped braces were a plain block.
      if (/[A-Za-z_$]/.test(nextNonWsChar(scope, i))) {
        inReturnType = false;
        lastParenKind = null;
      }
      continue;
    }
    if (ch === '{') {
      outerBodyStarted = true;
      let kind: BraceKind = 'block';
      if (afterArrow || (lastParenKind === 'fn' && parenStack.length === 0)) {
        kind = 'fn';
      } else if (
        (lastParenKind === 'inner_loop' && parenStack.length === 0) ||
        prevToken === 'do'
      ) {
        kind = 'inner_loop';
      }
      if (braceStack.length === 0 && kind === 'inner_loop' && prevToken === 'do') {
        kind = 'block';
      }
      pendingInnerStmt = false;
      afterArrow = false;
      lastParenKind = null;
      inReturnType = false;
      ternaryStack.push(0);
      classBodyStack.push(classHeaderParenDepth === parenStack.length);
      if (classHeaderParenDepth === parenStack.length) classHeaderParenDepth = -1;
      pushBrace(kind);
      prevPrevToken = prevToken;
      prevToken = '{';
      i++;
      continue;
    }
    if (ch === '}') {
      const popped = braceStack.pop();
      if (popped === 'fn') fnDepth--;
      else if (popped === 'inner_loop') innerLoopDepth--;
      if (braceStack.length < caseLabelDepth) caseLabelDepth = -1;
      if (ternaryStack.length > 1) ternaryStack.pop();
      classBodyStack.pop();
      pendingInnerStmt = false;
      afterArrow = false;
      lastParenKind = null;
      inReturnType = false;
      prevPrevToken = prevToken;
      prevToken = '}';
      i++;
      continue;
    }
    if (ch === ';' && parenStack.length === 0) {
      // A statement ends here, so nothing before it can still be a return type or an open ternary.
      pendingInnerStmt = false;
      inReturnType = false;
      lastParenKind = null;
      ternaryStack[ternaryStack.length - 1] = 0;
      // A class header has no `;`, so the `class` before it was a key (`{ class: 1 }`) or a name (`o.class`).
      classHeaderParenDepth = -1;
    }
    if (ch !== ':' && !inReturnType) {
      lastParenKind = null;
    }
    if (ch === '*') starAfterFunction = prevToken === 'function';
    afterArrow = false;
    prevPrevToken = prevToken;
    prevToken = ch;
    i++;
  }
  return false;
}

// Words that start a new statement. `else` and `while` can go on with the statement before.
const NEW_STATEMENT_WORDS = new Set(['if', 'for', 'break', 'continue', 'return', 'throw', 'const', 'let', 'var', 'switch', 'try']);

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

function findMatchingCloseParen(code: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return code.length - 1;
}

// The longest `<...>` span read as a type-parameter list. Real lists are far shorter; a longer span keeps its body
// visible to the loop-exit check, as before the type-list skip existed.
const MAX_TYPE_LIST_CHARS = 512;
// Words that start or end a statement and never appear in a type list, so a `<...>` holding one spans statements.
const STATEMENT_WORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'try', 'let', 'var', 'break', 'continue', 'return', 'throw',
]);
// Words after which a type list goes on with another word (`const T`, `in out T`, `keyof typeof x`, `T extends U`).
const TYPE_PREFIX_WORDS = new Set([
  'const', 'in', 'out', 'keyof', 'typeof', 'infer', 'readonly', 'unique', 'extends', 'is', 'asserts', 'new', 'abstract',
]);

// The index just past the `<...>` that opens at `openIdx` when a `(` follows it (`f<T>(`, `m<T extends (A | B)>(`),
// or -1 (a comparison such as `a < b;`, or type arguments before something else such as `class K<T> {`). A span
// that crosses a statement boundary is no type list either: a statement word (`a < b\nif (c) break\nd > (e)`),
// a word or `{` right after a complete operand (`a < b\nconst w = c > (d)`, `a < b\n{ ... }`), or `++`, `--`
// or `!`, which no type holds. A span longer than MAX_TYPE_LIST_CHARS is taken as no type list either (D-212):
// the scan runs for every `<` after a word, so without the bound a job of many comparisons costs quadratic time.
function typeParamsEndBeforeParen(code: string, openIdx: number, budget: ScanBudget): number {
  let angleDepth = 0;
  let nestDepth = 0;
  // Whether the last token at nesting depth 0 ends a complete operand (`b`, `10`, `)`, `]`, `}`, a string).
  let afterOperand = false;
  const limit = Math.min(code.length, openIdx + MAX_TYPE_LIST_CHARS);
  let i = openIdx;
  // Every way out counts the characters read so far against the loop-exit budget.
  const done = (end: number): number => {
    budget.left -= i - openIdx + 1;
    return end;
  };
  for (; i < limit; i++) {
    const ch = code[i]!;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      while (i + 1 < code.length && /[A-Za-z0-9_$]/.test(code[i + 1]!)) i++;
      const word = code.slice(start, i + 1);
      if (STATEMENT_WORDS.has(word)) return done(-1);
      if (nestDepth === 0) {
        if (afterOperand && word !== 'extends' && word !== 'is') return done(-1);
        afterOperand = !TYPE_PREFIX_WORDS.has(word);
      }
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '!' || ((ch === '+' || ch === '-') && code[i + 1] === ch)) return done(-1);
    if (ch === '=' && code[i + 1] === '>') {
      i++;
      afterOperand = false;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      if (ch === '{' && nestDepth === 0 && afterOperand) return done(-1);
      nestDepth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (--nestDepth < 0) return done(-1);
      afterOperand = nestDepth === 0;
    } else if (nestDepth === 0) {
      if (ch === ';') return done(-1);
      afterOperand = ch === "'" || ch === '"' || ch === '`';
      if (ch === '<') angleDepth++;
      else if (ch === '>' && --angleDepth === 0) {
        let next = i + 1;
        while (next < code.length && /\s/.test(code[next]!)) next++;
        return done(code[next] === '(' ? i + 1 : -1);
      }
    }
  }
  return done(-1);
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

// Whether the character at `i` can end an identifier: an ASCII letter, digit, `_` or `$`, a non-ASCII character
// other than white space (JavaScript has no non-ASCII operators or punctuation), or the `}` that closes a
// `\u{...}` escape inside a name (`x\u{41}do` is `xAdo`; the escape may have any number of leading zeros, D-308).
// It reads back over the hex digits of such an escape, a run that ends at this one `}`.
function endsIdentifierAt(code: string, i: number): boolean {
  const c = code[i]!;
  if (/[A-Za-z0-9_$]/.test(c)) return true;
  if (c >= '\u0080') return !/\s/.test(c);
  if (c !== '}') return false;
  let j = i - 1;
  while (j >= 0 && /[0-9A-Fa-f]/.test(code[j]!)) j--;
  return j < i - 1 && j >= 2 && code[j] === '{' && code[j - 1] === 'u' && code[j - 2] === '\\';
}

// The index of the `do` keyword that ends, after any white space, right before `end`, or -1. It reads back only
// over that white space and the word, and over the white space before the word and the hex digits of an escape that
// ends at the `d` (a run that belongs to this `do` alone), never the rest of the job (D-262): a regex over everything
// before `end` cost the number of loops times the job length. A `d` right after a character that can end an
// identifier (see endsIdentifierAt) makes `do` part of a longer name (`undo`, `_do`, `$do`, `\u00e9do`, `\u{41}do`;
// D-302), and so does a `#` (`this.#do`; D-308). A `do` after a `.` (`x.do`, `x?.do`, `x . do`, `1.5.do`) is a
// property name, not the keyword (D-272). That includes the dot that ends a decimal literal, as in `let n = 1.`, a
// newline, then `do { ... } while (true)`, where ASI ends the statement after `1.`: such a do-while is refused (fail
// closed), since telling that dot from the one after `1e+5` or `x\u{41}1` needs a lexer (D-301). On one line, `1.do`
// and `1. do` are syntax errors that the transpile step of validateJobCode refuses.
function doKeywordEndingAt(code: string, end: number): number {
  let k = end - 1;
  while (k >= 0 && /\s/.test(code[k]!)) k--;
  if (k < 1 || code[k] !== 'o' || code[k - 1] !== 'd') return -1;
  // A `#` right before `do` makes it a private name (`this.#do`, D-308).
  if (k >= 2 && (endsIdentifierAt(code, k - 2) || code[k - 2] === '#')) return -1;
  let before = k - 2;
  while (before >= 0 && /\s/.test(code[before]!)) before--;
  if (before >= 0 && code[before] === '.') return -1;
  return k - 1;
}

// True when the word `await` or `return` ends, after any white space, right before `end`. Like doKeywordEndingAt,
// it reads back only over that white space and the word (D-271): the regex /\b(?:await|return)\s*$/ over
// everything before `end` cost the number of such statements times the job length. As with that \b, a letter,
// digit or `_` before the word makes it part of a longer identifier.
function awaitOrReturnEndingAt(code: string, end: number): boolean {
  let k = end - 1;
  while (k >= 0 && /\s/.test(code[k]!)) k--;
  for (const word of ['await', 'return']) {
    const start = k - word.length + 1;
    if (start >= 0 && code.startsWith(word, start) && (start === 0 || !/[A-Za-z0-9_]/.test(code[start - 1]!))) return true;
  }
  return false;
}

// Where the loop statement starts: at `do` for `do { ... } while (true)`, whose body precedes the match.
// `readFrom` is the first index read back to find out: a `while` right after a `}` reads back to that block's `{`.
// The look-back for `do` before that `{` is not counted against the budget: it reads the white space before the
// `{`, the word, the white space before the word, the hex digits of an escape that ends at the `d`, and the `.` before
// it, runs that end at a different `{` or `do` for each loop, so all of them together read the job at most once, plus a
// few characters per loop.
function loopStart(code: string, matchStart: number): { start: number; readFrom: number } {
  if (code.startsWith('while', matchStart)) {
    let prev = matchStart - 1;
    while (prev >= 0 && /\s/.test(code[prev]!)) prev--;
    if (prev >= 0 && code[prev] === '}') {
      const openIdx = findMatchingOpenBrace(code, prev);
      const doStart = openIdx >= 0 ? doKeywordEndingAt(code, openIdx) : -1;
      if (doStart !== -1) return { start: doStart, readFrom: doStart };
      return { start: matchStart, readFrom: Math.max(0, openIdx) };
    }
  }
  return { start: matchStart, readFrom: matchStart };
}

function hasWordAfterWs(code: string, from: number, word: string): boolean {
  let j = from;
  while (j < code.length && /\s/.test(code[j]!)) j++;
  if (!code.startsWith(word, j)) return false;
  const next = code[j + word.length];
  return next === undefined || !/[A-Za-z0-9_$]/.test(next);
}

function hasContinuationAfterCloseBrace(code: string, from: number): boolean {
  let j = from;
  while (j < code.length && /\s/.test(code[j]!)) j++;
  for (const word of ['else', 'catch', 'finally', 'while']) {
    if (code.startsWith(word, j)) {
      const next = code[j + word.length];
      if (next === undefined || !/[A-Za-z0-9_$]/.test(next)) return true;
    }
  }
  return false;
}

// The loop statement from `start` (see loopStart) through the end of its body.
function extractLoopScope(code: string, start: number, matchStart: number, matchEnd: number): string {
  // Handle `do { ... } while (true)` where the body precedes `while (...)`. The scope starts at `do`,
  // so hasLoopExit scans the whole body instead of skipping its first parenthesised group as a header.
  if (start !== matchStart) return code.slice(start, matchEnd);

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
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !hasContinuationAfterCloseBrace(code, i + 1)) {
        return code.slice(matchStart, i + 1);
      }
    } else if (ch === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (!hasWordAfterWs(code, i + 1, 'else')) {
        return code.slice(matchStart, i + 1);
      }
    }
  }
  return code.slice(matchStart);
}

function hasSayCommandInjection(code: string, literals: readonly number[]): boolean {
  COMMAND_CHAT_SAY_RE.lastIndex = 0;
  let lit = 0;
  for (;;) {
    const m = COMMAND_CHAT_SAY_RE.exec(code);
    if (!m) return false;
    const idx = m.index;
    while (lit < literals.length && literals[lit + 1]! <= idx) lit += 2;
    if (lit < literals.length && literals[lit]! <= idx) {
      COMMAND_CHAT_SAY_RE.lastIndex = literals[lit + 1]!;
      continue;
    }
    return true;
  }
}

// True when a `dm(` or `sendPrivateMessage(` call passes a second argument that starts with `::` (`dm(to, '::bank')`).
// `code` has its comments stripped and its strings kept; `literals` holds where stripCode found literal text in it.
// One walk over the job keeps a stack of the open parens, brackets and braces and steps over literal text, so a
// `dm(` inside a string literal, template text or a regex literal is no call, while one inside a `${ ... }`
// substitution is. Each call reads only the argument after the first comma at its own nesting level, and ends at the
// first closer at that level. The call starts come from one run of PM_CALL_START_RE, and the check after a comma reads
// only the white space, quote and white space that follow it, so the cost is linear in the job length. A fresh scan
// from each `dm(` (D-278) read on to the end of the job from a `dm(` inside a string literal, and to its closing paren
// from each call of a nest: the cost grew with the number of calls times the job length.
function hasPmCommandInjection(code: string, literals: readonly number[]): boolean {
  // Per open paren, bracket or brace: whether it opens the arguments of a call whose first argument is still open.
  const open: boolean[] = [];
  const calls = code.matchAll(PM_CALL_START_RE);
  let call = calls.next();
  let lit = 0;
  let i = 0;
  while (i < code.length) {
    while (lit < literals.length && literals[lit + 1]! <= i) lit += 2;
    if (lit < literals.length && literals[lit]! <= i) {
      i = literals[lit + 1]!;
      continue;
    }
    // A call that starts before `i` starts inside literal text.
    while (!call.done && call.value.index < i) call = calls.next();
    if (!call.done && call.value.index === i) {
      open.push(true);
      i += call.value[0].length;
      call = calls.next();
      continue;
    }
    const ch = code[i]!;
    if (ch === '(' || ch === '[' || ch === '{') {
      open.push(false);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      open.pop();
    } else if (ch === ',' && open.at(-1) === true) {
      PM_COMMAND_ARG_RE.lastIndex = i + 1;
      if (PM_COMMAND_ARG_RE.test(code)) return true;
      open[open.length - 1] = false;
    }
    i++;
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
  const { noCommentsOrStrings, noCommentsKeepStrings, literals } = stripCodeBoth(code);

  // 1. Blocked PvP / trade calls
  const blocked = [...new Set([...noCommentsOrStrings.matchAll(BLOCKED_CALL_RE)].map(m => m[0].replace(/(?:\?\.)?\s*\($/, '').replace(/\s+/g, '')))];
  if (blocked.length > 0) {
    errors.push(`Blocked PvP/trade API call(s): ${blocked.join(', ')}. Never attack or trade with other players.`);
  }

  // 2. Client command injection via chat ('::...')
  if (hasSayCommandInjection(noCommentsKeepStrings, literals) || hasPmCommandInjection(noCommentsKeepStrings, literals)) {
    errors.push('Chat messages starting with "::" are blocked client commands.');
  }

  // 3. Unbounded infinite loop without deadline or exit statement in that loop's header/body
  const budget: ScanBudget = { left: MAX_LOOP_SCAN_CHARS };
  for (const m of noCommentsOrStrings.matchAll(INFINITE_LOOP_RE)) {
    const matchStart = m.index!;
    const { start, readFrom } = loopStart(noCommentsOrStrings, matchStart);
    const scope = extractLoopScope(noCommentsOrStrings, start, matchStart, matchStart + m[0].length);
    budget.left -= 2 * scope.length + (matchStart - readFrom);
    const exits = budget.left >= 0 && hasLoopExit(scope, ownLabelsBefore(noCommentsOrStrings, start), budget);
    if (budget.left < 0) {
      errors.push(
        'Infinite loops (`while (true)` / `for (;;)`) are nested too deeply or too long to check for an exit: ' +
        'flatten or simplify the nested loops (fewer infinite loops inside one another, each with a shorter body).',
      );
      break;
    }
    if (!exits) {
      errors.push(
        'Infinite loop (`while (true)` / `for (;;)`) must include a deadline or `break`/`return` exit condition: ' +
        'no `break`, `return` or `throw` that leaves this loop was found (a `break` inside an inner loop or `switch` ' +
        'leaves only that one; use `break <label>` or `return`).',
      );
      break;
    }
  }

  // 4. Obvious unawaited async `bot.*`, `sdk.*`, and `helpers.*` statements (warning only)
  // A run of blank lines is one start: a newline right after another one (white space between) is skipped,
  // since the \s* after the first one reads the run already (D-315: each newline of the run used to be a start,
  // and 80 000 blank lines took seconds). The lookbehind is lazy, so it stops at the nearest newline.
  const stmtRe = /(?:^|[;{}]|(?<!\n\s*?)\n)\s*(bot|sdk|helpers)\s*\??\.\s*([A-Za-z0-9_]+)\s*(?:\?\.)?\s*\(/g;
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
      if (awaitOrReturnEndingAt(noCommentsOrStrings, idx)) continue;
    }
    const receiver = m[1]!;
    const method = m[2]!;
    if (receiver === 'bot') {
      if (SYNC_BOT_METHODS.has(method)) continue;
      warnings.push(`bot.${method}() returns a Promise and appears unawaited.`);
    } else if (receiver === 'sdk') {
      if (/^(?:send|waitFor)/.test(method) || method === 'scanNearbyLocs' || method === 'scanGroundItems') {
        warnings.push(`sdk.${method}() returns a Promise and appears unawaited.`);
      }
    } else if (receiver === 'helpers') {
      if (ASYNC_HELPER_METHODS.has(method)) {
        warnings.push(`helpers.${method}() returns a Promise and appears unawaited.`);
      }
    }
  }

  // 5. Common rs-sdk `.current` anti-pattern on hp/hitpoints/skill
  if (CURRENT_ANTI_PATTERN_RE.test(noCommentsOrStrings)) {
    warnings.push('Use player.hp / player.maxHp or skill.level / skill.baseLevel instead of .current (undefined in rs-sdk).');
  }

  // 6. Unknown `helpers.<name>` references
  for (const m of noCommentsOrStrings.matchAll(HELPER_ACCESS_RE)) {
    const name = m[1]!;
    if (!KNOWN_HELPER_KEYS.has(name)) {
      warnings.push(`helpers.${name} is not an exported helper.`);
    }
  }

  // 7. A home-made deadline from Date.now() + minutes, with no check of the job's own time limit
  if (OWN_DEADLINE_RE.test(noCommentsOrStrings) && !TIME_RAIL_RE.test(noCommentsOrStrings)) {
    warnings.push(
      'The code builds its own deadline from Date.now() + minutes but never calls helpers.timeLeftMs() or helpers.shouldWrapUp(). '
      + 'The job is killed at timeout_s, even in the middle of a final bank step. Loop with `while (!helpers.shouldWrapUp(90_000)) { ... }` and bank after the loop.',
    );
  }

  return { errors, warnings: [...new Set(warnings)] };
}

// `Date.now() + args.minutes * 60_000`, `Date.now() + (mins || 13) * 60 * 1000`, `Date.now() + 14 * 60000`.
const OWN_DEADLINE_RE = /Date\s*\.\s*now\s*\(\s*\)\s*\+[^;\n]*?(?:\b(?:minutes|mins|args)\b|\*\s*60\b|60_?000)/;
const TIME_RAIL_RE = /helpers\s*\??\.\s*(?:timeLeftMs|shouldWrapUp)\b/;

const jobTranspiler = new Bun.Transpiler({ loader: 'ts' });

/**
 * Validates TypeScript syntax (including brace-escape prevention with `bot`, `sdk`, `protections`,
 * `args`, and `helpers` bindings) and runs static preflight checks.
 */
export function validateJobCode(code: string, opts: ValidateOptions = {}): PreflightResult {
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
  if (opts.extraCheck) {
    const extra = opts.extraCheck(code);
    if (extra.length > 0) {
      pf.warnings = [...new Set([...pf.warnings, ...extra])];
    }
  }
  return pf;
}
