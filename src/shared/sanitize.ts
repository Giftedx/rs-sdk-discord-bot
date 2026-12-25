// Cleans text before it goes to Discord or AI context. Text from the AI, the box and the game is untrusted.
export const DISCORD_MAX = 2_000;
export const DEFAULT_MIN_SECRET_LENGTH = 4;

export type SecretSource = readonly string[] | (() => readonly string[]);

export interface SecretRule {
  secret: string;
  replacement?: string;
}

/** Escapes regex metacharacters in `s` for literal matching inside `new RegExp(...)`. */
export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Resolves a static array or dynamic secret provider into non-empty secret strings. */
export function resolveSecrets(secrets: SecretSource): string[] {
  const raw = typeof secrets === 'function' ? secrets() : secrets;
  return raw.filter((s): s is string => typeof s === 'string' && s.length > 0);
}

const REGEX_CACHE_CAP = 64;
const secretRegexCache = new Map<string, RegExp>();
const xmlRegexCache = new Map<string, { closed: RegExp; opener: RegExp }>();

function cacheGetSet<V>(cache: Map<string, V>, key: string, build: () => V): V {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const val = build();
  if (cache.size >= REGEX_CACHE_CAP) cache.delete(cache.keys().next().value as string);
  cache.set(key, val);
  return val;
}

/**
 * Redacts secrets longest-first, deduplicated, and case-insensitively in a single pass so
 * shorter secrets cannot partially strip longer ones or re-match replacement markers.
 */
export function redactSecrets(
  text: string,
  secrets: SecretSource,
  opts?: { minLength?: number; replacement?: string },
): string {
  const minLength = opts?.minLength ?? DEFAULT_MIN_SECRET_LENGTH;
  const replacement = opts?.replacement ?? '<secret>';
  const ordered = [...new Set(resolveSecrets(secrets).filter(s => s.length >= minLength))]
    .sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return text;
  const key = JSON.stringify(ordered);
  const re = cacheGetSet(secretRegexCache, key, () => new RegExp(ordered.map(escapeRe).join('|'), 'gi'));
  return text.replace(re, () => replacement);
}

/**
 * Redacts secrets longest-first, deduplicated, and case-insensitively with per-secret
 * replacement labels (e.g. `<boot token>` vs `<game password>`).
 */
export function redactLabeledSecrets(
  text: string,
  rules: readonly SecretRule[],
  minLength = DEFAULT_MIN_SECRET_LENGTH,
): string {
  const byLower = new Map<string, { secret: string; replacement: string }>();
  for (const r of rules) {
    if (typeof r.secret !== 'string' || r.secret.length < minLength) continue;
    const key = r.secret.toLowerCase();
    if (!byLower.has(key)) {
      byLower.set(key, { secret: r.secret, replacement: r.replacement ?? '<secret>' });
    }
  }
  if (byLower.size === 0) return text;
  const ordered = [...byLower.values()].sort((a, b) => b.secret.length - a.secret.length);
  const re = new RegExp(ordered.map(r => escapeRe(r.secret)).join('|'), 'gi');
  return text.replace(re, m => byLower.get(m.toLowerCase())?.replacement ?? '<secret>');
}

/** Returns true when `s` contains visible characters beyond control, format, and separator code points. */
export const hasVisible = (s: string): boolean =>
  s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().length > 0;

/** Slices `text` to at most `max` Unicode code points without splitting surrogate pairs. */
export function sliceCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  return Array.from(well).slice(0, max).join('');
}

/** The text on one line, cut at `max` code points. */
export const oneLine = (text: string, max: number): string => capCodePoints(text.replace(/\s+/g, ' ').trim(), max);

/** Caps `text` to at most `max` Unicode code points, appending `ellipsis` when truncated. */
export function capCodePoints(text: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return '';
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  const cps = Array.from(well);
  if (cps.length <= max) return well;
  const ell = Array.from(ellipsis.toWellFormed());
  if (ell.length >= max) return ell.slice(0, max).join('');
  return `${cps.slice(0, max - ell.length).join('')}${ell.join('')}`;
}

/** Shortens `text` to `max` UTF-16 units: whole words and an ellipsis. A word that is longer than 20 units is cut. */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  // The cut can land inside an emoji. Drop the half that is left.
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  const word = cut.search(/\s\S*$/);
  return `${(word >= max - 20 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

// Invisible characters an AI skips: format characters (zero-width space, soft hyphen, direction
// marks, tag characters) and other default-ignorable code points (variation selectors, the
// combining grapheme joiner, Hangul fillers). With the u flag each matches as one code point.
const INVISIBLE = '\\p{Cf}\\p{Default_Ignorable_Code_Point}';

/**
 * Wraps untrusted text in XML-style data tags, neutralizing any embedded closing tag: closed or
 * unclosed, with attributes, with spaces or invisible characters around the slash, or with
 * invisible characters inside the tag name. An AI reads markup leniently, so a bare `</tag`
 * before a newline, `<U+200B/tag>` or `</ta<U+00AD>g>` must not read as the end of the data block.
 */
export function wrapXmlData(tag: string, content: string): string {
  const { closed, opener } = cacheGetSet(xmlRegexCache, tag, () => {
    // The tag name, with any run of invisible characters allowed between its code points.
    const t = Array.from(tag, escapeRe).join(`[${INVISIBLE}]*`);
    // Spaces and invisible characters around the slash.
    const gap = `[\\s${INVISIBLE}]*`;
    // Only an ASCII letter, digit, '_' or '-' makes it a different tag. The lookahead turns case
    // folding off: under the i and u flags [A-Za-z] (and \w) also match the Kelvin sign and long s.
    const end = '(?-i:(?![A-Za-z0-9_-]))';
    return {
      // A closing tag that ends on its own line becomes one escaped tag (attributes or junk dropped).
      closed: new RegExp(`<${gap}/${gap}${t}${end}[^>\\n]*>`, 'giu'),
      // Any opener left over (no '>' on its line, or at the end) is escaped and the text after it kept.
      opener: new RegExp(`<${gap}/${gap}${t}${end}`, 'giu'),
    };
  });
  const safe = content.replace(closed, () => `&lt;/${tag}&gt;`).replace(opener, () => `&lt;/${tag}`);
  return `<${tag}>\n${safe}\n</${tag}>`;
}

// Secrets match in any letter case: the game shows the account name as "Name" or "NAME", and
// hiding a case variant of a password or token costs nothing.
export function sanitizeForDiscord(text: string, secrets: SecretSource, max = DISCORD_MAX): string {
  // A name with a direction override would turn the words of the bot after it around.
  let out = redactSecrets(text.replace(/[\u202a-\u202e\u2066-\u2069]/g, ''), secrets);
  // Break mass mentions and user, role and channel mentions with a zero-width space.
  out = out.replace(/@(everyone|here)/gi, '@\u200b$1');
  out = out.replace(/<(@[!&]?|#)(\d+)>/g, '<\u200b$1$2>');
  return capDiscordText(out, max);
}

/** Cuts text to `max` UTF-16 units, Discord's message limit by default, marking the cut; never splits a surrogate pair. */
export function capDiscordText(text: string, max = DISCORD_MAX): string {
  if (text.length <= max) return text;
  return max <= 15
    ? text.slice(0, Math.max(0, max)).toWellFormed()
    : `${text.slice(0, max - 15).toWellFormed()}\n[... cut ...]`;
}

// A link already in <...> (Discord shows no preview for it), or a URL with an optional unclosed '<'
// before it. The URL ends before trailing punctuation, as Discord's own URL rule does, and before
// closing markdown marks (** __ ~~ || `): Discord parses those spans before links, so a mark taken
// into the <...> would leave the link unwrapped inside the span.
const LINK_RE = /<(?:https?|steam):\/\/[^\s<>]+>|<?((?:https?|steam):\/\/[^\s<>]*[^\s<>.,:;"')\]*_~|`])/gi;

/**
 * Makes text from the AI or the game safe to post as the bot: breaks masked links ("[text](url)",
 * whose shown text can name another site) with a zero-width space, and puts each bare URL in <...>
 * so Discord shows no preview. The URL itself stays visible and clickable. Idempotent.
 */
export function neutralizeLinks(text: string): string {
  return text.replace(/\]\(/g, ']\u200b(').replace(LINK_RE, (m, url: string | undefined) => (url === undefined ? m : `<${url}>`));
}

// Replaces each name in any letter case, as a whole word. The game shows the account name with
// a capital letter, so a plain match would miss it.
export function redactNames(text: string, names: readonly string[], replacement: string): string {
  // Account names match ^[a-z0-9]{1,12}$ (src/shared/config.ts), so they need no escape.
  const ordered = [...new Set(
    names.filter(n => n.length >= 3 && /^[a-z0-9]+$/i.test(n)).map(n => n.toLowerCase()),
  )].sort((a, b) => b.length - a.length);
  if (ordered.length === 0) return text;
  const re = new RegExp(`(?<![A-Za-z0-9_])(?:${ordered.join('|')})(?![A-Za-z0-9_])`, 'gi');
  return text.replace(re, () => replacement);
}

/**
 * Redacts literal secrets longest-first BEFORE whole-word name replacement (so a short account
 * name like "ant" cannot mutate an API key like "sk-ant-..." before secret matching runs).
 * Optionally strips embedded account substrings (`embedNames`, >= 3 chars) afterward so forms
 * like `bot_1` never leak while standalone occurrences still read as `replacement`.
 * `breakLinks` (for text from the AI or the game) applies neutralizeLinks after every secret and
 * name is gone, so no secret is split before it is matched, and keeps a URL cut at `max` wrapped.
 */
export function sanitizeDiscordText(
  text: string,
  secrets: SecretSource,
  names: readonly string[] = [],
  replacement = 'my character',
  max = DISCORD_MAX,
  embedNames = false,
  breakLinks = false,
): string {
  // First pass: strip literal secrets without truncating yet.
  let out = sanitizeForDiscord(text, secrets, Number.MAX_SAFE_INTEGER);
  // Second pass: replace standalone account names cleanly.
  out = redactNames(out, names, replacement);
  // Third pass (when requested): strip any remaining embedded account substrings (>= 3 chars)
  // without corrupting `replacement` itself, then re-sanitize mentions and truncate.
  if (embedNames && names.length > 0) {
    const validNames = names.filter(n => n.length >= 3 && /^[a-z0-9]+$/i.test(n));
    if (validNames.length > 0) {
      if (replacement && validNames.some(n => replacement.toLowerCase().includes(n.toLowerCase()))) {
        out = out.split(replacement).map(part => redactSecrets(part, validNames, { minLength: 3 })).join(replacement);
      } else {
        out = redactSecrets(out, validNames, { minLength: 3 });
      }
    }
  }
  if (!breakLinks) return sanitizeForDiscord(out, secrets, max);
  out = neutralizeLinks(out);
  // A cut can leave "<https://..." without its '>'. Wrapping again adds that one character, so on
  // overflow cut that much earlier.
  const res = neutralizeLinks(sanitizeForDiscord(out, secrets, max));
  return res.length <= max ? res : neutralizeLinks(sanitizeForDiscord(out, secrets, Math.max(0, max - (res.length - max))));
}
