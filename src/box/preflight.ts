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
  'sendTradeRequest',
  'sendOfferItem',
  'sendRetractItem',
  'sendAcceptTrade',
  'sendDeclineTrade',
];

const SYNC_BOT_METHODS = new Set(['getEquipment', 'findEquippedItem']);

/**
 * Strips comments and optionally string/template contents so static pattern checks do not
 * trip on comments or unrelated string literals.
 */
function stripCode(code: string, keepStrings = false): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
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
    // Single, double, or template string
    if (ch === "'" || ch === '"' || ch === '`') {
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
      out += keepStrings ? lit : `${quote}${quote}`;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const BLOCKED_CALL_RE = new RegExp(
  `\\b(?:bot\\.(?:${BLOCKED_BOT_METHODS.join('|')})|sdk\\.(?:${BLOCKED_SDK_METHODS.join('|')}))\\s*\\(`,
  'g',
);

const COMMAND_CHAT_SAY_RE = /\b(?:sdk\.)?(?:sendSay|say)\s*\(\s*(['"`])\s*::/;
const COMMAND_CHAT_PM_RE = /\b(?:sdk\.)?(?:sendPrivateMessage|dm)\s*\([^,]+,\s*(['"`])\s*::/;

/**
 * Runs static preflight checks on AI job code.
 * - `errors` reject unsafe/blocked calls or provably unbounded loops.
 * - `warnings` highlight likely mistakes (such as unawaited async `bot.*` calls) without breaking valid code.
 */
export function preflightJobCode(code: string): PreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const noCommentsOrStrings = stripCode(code, false);
  const noCommentsKeepStrings = stripCode(code, true);

  // 1. Blocked PvP / trade calls
  const blocked = [...new Set([...noCommentsOrStrings.matchAll(BLOCKED_CALL_RE)].map(m => m[0].replace(/\s*\($/, '')))];
  if (blocked.length > 0) {
    errors.push(`Blocked PvP/trade API call(s): ${blocked.join(', ')}. Never attack or trade with other players.`);
  }

  // 2. Client command injection via chat ('::...')
  if (COMMAND_CHAT_SAY_RE.test(noCommentsKeepStrings) || COMMAND_CHAT_PM_RE.test(noCommentsKeepStrings)) {
    errors.push('Chat messages starting with "::" are blocked client commands.');
  }

  // 3. Unbounded infinite loop without deadline or exit statement
  if (/\bwhile\s*\(\s*true\s*\)|\bfor\s*\(\s*;\s*;\s*\)/.test(noCommentsOrStrings)) {
    const hasExit = /\b(?:break|return|throw|Date\.now|deadline|MAX_MS|timeout)\b/.test(noCommentsOrStrings);
    if (!hasExit) {
      errors.push('Infinite loop (`while (true)` / `for (;;)`) must include a deadline or `break`/`return` exit condition.');
    }
  }

  // 4. Obvious unawaited async `bot.*` statement (warning only)
  const stmtRe = /(?:^|[;{}\n])\s*bot\.([A-Za-z0-9_]+)\s*\(/g;
  for (const m of noCommentsOrStrings.matchAll(stmtRe)) {
    const method = m[1]!;
    if (SYNC_BOT_METHODS.has(method)) continue;
    warnings.push(`bot.${method}() returns a Promise and appears unawaited.`);
  }

  return { errors, warnings: [...new Set(warnings)] };
}
