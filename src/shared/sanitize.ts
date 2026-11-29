// Cleans text before it goes to Discord. Text from the AI, the box and the game is untrusted.
export const DISCORD_MAX = 2_000;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Secrets match in any letter case: the game shows the account name as "Name" or "NAME", and
// hiding a case variant of a password or token costs nothing.
export function sanitizeForDiscord(text: string, secrets: string[], max = DISCORD_MAX): string {
  let out = text;
  // Sort longest-first and deduplicate so a shorter secret cannot partially strip a longer one.
  const ordered = [...new Set(secrets.filter(s => s.length >= 4))].sort((a, b) => b.length - a.length);
  for (const s of ordered) out = out.replace(new RegExp(escapeRe(s), 'gi'), '<secret>');
  // Break mass mentions and user, role and channel mentions with a zero-width space.
  out = out.replace(/@(everyone|here)/gi, '@​$1');
  out = out.replace(/<(@[!&]?|#)(\d+)>/g, '<​$1$2>');
  if (out.length > max) {
    out = max <= 15 ? out.slice(0, Math.max(0, max)) : `${out.slice(0, max - 15)}\n[... cut ...]`;
  }
  return out;
}

// Replaces each name in any letter case, as a whole word. The game shows the account name with
// a capital letter, so a plain match would miss it.
export function redactNames(text: string, names: string[], replacement: string): string {
  let out = text;
  for (const n of names) {
    // Account names match ^[a-z0-9]{1,12}$ (src/shared/config.ts), so they need no escape.
    if (n.length < 3 || !/^[a-z0-9]+$/i.test(n)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_])${n}(?![A-Za-z0-9_])`, 'gi');
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * Redacts literal secrets longest-first BEFORE whole-word name replacement (so a short account
 * name like "ant" cannot mutate an API key like "sk-ant-..." before secret matching runs).
 * Optionally strips embedded account substrings (`embedNames`) afterward so forms like `bot_1`
 * never leak while standalone occurrences still read as `replacement`.
 */
export function sanitizeDiscordText(
  text: string,
  secrets: string[],
  names: string[] = [],
  replacement = 'my character',
  max = DISCORD_MAX,
  embedNames = false,
): string {
  // First pass: strip literal secrets without truncating yet.
  let out = sanitizeForDiscord(text, secrets, Number.MAX_SAFE_INTEGER);
  // Second pass: replace standalone account names cleanly.
  out = redactNames(out, names, replacement);
  // Third pass (when requested): strip any remaining embedded account substrings and truncate.
  const finalSecrets = embedNames ? [...secrets, ...names] : secrets;
  return sanitizeForDiscord(out, finalSecrets, max);
}
