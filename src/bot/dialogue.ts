import type { DialogEntry } from '../../vendor/rs-sdk/sdk/types';
import type { DialogueCard } from '../cards/schema';
import { hasVisible } from '../shared/sanitize';

// Only the eight speech interfaces in interface.pack. Choices, bank prompts and chat
// messages are not spoken lines. History is newest first and can span several requests.
const playerPages = new Set([968, 973, 979, 986]);
const npcPages = new Set([4882, 4887, 4893, 4900]);

interface Source {
  recentDialogs?: (DialogEntry & { speechSeq?: number; speechNpc?: number })[];
  nearbyNpcs?: { name: string; id: number }[];
  revision?: number;
  tick: number;
}

export function dialogueData(state: Source, clean: (s: string) => string, start?: Pick<Source, 'revision' | 'tick'>): DialogueCard | null {
  if (!Array.isArray(state.recentDialogs)) return null;
  const lines: DialogueCard['lines'] = [];
  for (const page of state.recentDialogs.slice(0, 10)) {
    if (!page || !Array.isArray(page.text) || page.text.length < 2 || page.text.length > 5) continue;
    if (start) {
      const fresh = start.revision !== undefined && page.observationId !== undefined
        ? page.observationId > start.revision
        : page.tick > start.tick;
      if (!fresh) continue;
    }
    const player = playerPages.has(page.interfaceId);
    if (!player && !npcPages.has(page.interfaceId)) continue;
    if (!page.text.every(t => typeof t === 'string' && t.length <= 512)) continue;
    const [rawName, ...words] = page.text;
    const text = clean(words.join(' ').replace(/\s+/g, ' ').trim()).slice(0, 260);
    const speaker = player ? 'Adventurer' : clean(rawName).trim().slice(0, 40);
    if (!hasVisible(text) || !hasVisible(speaker)) continue;
    // Older clients only supply a name. Prefer the model on the original page.
    const types = new Set<number>();
    if (!player && Array.isArray(state.nearbyNpcs)) {
      for (const npc of state.nearbyNpcs) {
        if (npc?.name === rawName && Number.isInteger(npc.id) && npc.id >= 0 && npc.id < 65536) types.add(npc.id);
      }
    }
    const npcId = !player && validId(page.speechNpc) ? page.speechNpc : types.size === 1 ? [...types][0] : undefined;
    lines.push({ player, speaker, text, ...(npcId === undefined ? {} : { npcId }),
      ...(validId(page.speechSeq) ? { sequence: page.speechSeq } : {}) });
    if (lines.length === 6) break;
  }
  return lines.length ? { lines: lines.reverse() } : null;
}

function validId(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 0 && value < 65535;
}
