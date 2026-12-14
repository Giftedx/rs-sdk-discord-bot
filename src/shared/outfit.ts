// ClientPlayer sends twelve visible parts. Ring and ammunition have no body models.
export interface Outfit {
  gender: number;
  parts: number[];
  colours: number[]; // Resolved hair, torso, legs, feet, skin and torso trim.
  ready: number;
}

export function readOutfit(raw: unknown): Outfit | null {
  if (!raw || typeof raw !== 'object') return null;
  const { gender, parts, colours, ready } = raw as Outfit;
  if (gender !== 0 && gender !== 1) return null;
  if (!Number.isInteger(ready) || ready < 0 || ready >= 65535) return null;
  if (!Array.isArray(parts) || parts.length !== 12 || !Array.isArray(colours) || colours.length !== 6) return null;
  if (![...parts, ...colours].every(n => Number.isInteger(n) && n >= 0 && n < 65535)) return null;
  if (parts.some(n => n !== 0 && n < 256) || !parts[4] || !parts[7]) return null;
  return { gender, parts: [...parts], colours: [...colours], ready };
}
