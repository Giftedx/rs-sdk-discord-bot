// Equipment uses the client's appearance codes. Zero means that the server hid this part.
// Only the head, cape (two hoods), hair and jaw contribute models in this revision.
export interface Chathead {
  gender: number;
  hat: number;
  cape: number;
  hair: number;
  jaw: number;
  hairColour: number;
  skinColour: number;
}

export function readChathead(raw: unknown): Chathead | null {
  if (!raw || typeof raw !== 'object') return null;
  const { gender, hat, cape, hair, jaw, hairColour, skinColour } = raw as Chathead;
  const fields = { gender, hat, cape, hair, jaw, hairColour, skinColour };
  if (!Object.values(fields).every(n => Number.isInteger(n) && n >= 0 && n < 65535)) return null;
  if (gender > 1 || hairColour > 11 || skinColour > 7 || !(hair || hat || cape)) return null;
  if ([hat, cape].some(n => n && n < 512) || [hair, jaw].some(n => n && (n < 256 || n >= 512))) return null;
  return fields;
}
