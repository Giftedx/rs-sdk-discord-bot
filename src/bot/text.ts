// Pure Unicode-safe text helpers for Discord cards, receipts, and message previews.

/** Match validateCardData() emptiness check without stripping sanitizeForDiscord's zero-width spaces. */
export const hasVisible = (s: string): boolean =>
  s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().length > 0;

/** Slices `text` to at most `max` Unicode code points without splitting surrogate pairs. */
export function sliceCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  return Array.from(well).slice(0, max).join('');
}

/** Caps `text` to at most `max` Unicode code points, appending `ellipsis` when truncated. */
export function capCodePoints(text: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return '';
  const well = text.toWellFormed();
  if (well.length <= max) return well;
  const cps = Array.from(well);
  return cps.length > max ? `${cps.slice(0, Math.max(0, max - ellipsis.length)).join('')}${ellipsis}` : cps.join('');
}
