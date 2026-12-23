// The pages of NPC speech that the client shows. The history of the client gets a page one state after the
// page opens, and never while nothing else changes. The last page of a conversation is therefore often only
// in the open dialogue, for example the one in which a Slayer Master names the task.
import type { DialogEntry, DialogState } from '../../vendor/rs-sdk/sdk/types';

// npcchat1..4 in interface.pack. A player cannot write in these pages.
export const NPC_PAGES: ReadonlySet<number> = new Set([4882, 4887, 4893, 4900]);

export type Page = Pick<DialogEntry, 'text' | 'tick' | 'observationId' | 'interfaceId'>;
interface Source { tick: number; revision?: number; recentDialogs?: readonly Page[]; dialog?: DialogState }

const TEXT = 4;
const keyOf = (p: Pick<Page, 'interfaceId' | 'text'>): string => p.interfaceId + '|' + (Array.isArray(p.text) ? p.text.join(' ').replace(/\s+/g, ' ').trim() : '');
export const orderOf = (m: { tick: number; observationId?: number }): number => m.observationId ?? m.tick;

/** The open page of NPC speech, in the form of the history: the speaker first. */
export function openPage(d: DialogState | undefined): Pick<Page, 'interfaceId' | 'text'> | null {
  const root = d?.isOpen && d.pageId ? d.allComponents?.[0]?.id : undefined;
  if (root === undefined || !NPC_PAGES.has(root)) return null;
  const text = d!.allComponents!.filter(c => c.type === TEXT).map(c => String(c.text ?? '').replace(/@\w{3}@/g, '').trim())
    .filter(t => t && t !== 'Click here to continue' && t !== 'Please wait...');
  return text.length > 1 ? { interfaceId: root, text } : null;
}

/**
 * Gives the history with the open page in it. The page keeps its first place in the order when the history
 * gets it later, so a reader that remembers how far it read sees each page once.
 */
export function createPageReader() {
  let pageId: string | undefined;
  let last = Number.NEGATIVE_INFINITY;
  let open: (Page & { key: string }) | null = null;
  // The page of the state before. A click on "continue" gives the same page a new ID while the client waits.
  let shown: string | null = null;
  // The place of a page in the history, and its first place.
  const moved = new Map<number, Pick<Page, 'tick' | 'observationId'>>();
  return (s: Source): readonly Page[] => {
    const history = s.recentDialogs ?? [];
    const page = openPage(s.dialog);
    const key = page && keyOf(page);
    const clicked = s.dialog?.isWaiting === true && key === shown;
    shown = key;
    if (page && key && clicked) pageId = s.dialog!.pageId;
    if (page && key && s.dialog!.pageId !== pageId) {
      pageId = s.dialog!.pageId;
      // The history can have the page in the same state. Then there is nothing to add.
      const there = history.some(p => keyOf(p) === key && orderOf(p) > last);
      open = there ? null : { ...page, key, tick: s.tick, ...(s.revision !== undefined ? { observationId: s.revision } : {}) };
    }
    last = s.revision ?? s.tick;
    if (open) {
      const { key, ...first } = open;
      const copy = history.find(p => keyOf(p) === key && orderOf(p) > orderOf(first));
      if (copy) { moved.set(orderOf(copy), { tick: first.tick, observationId: first.observationId }); open = null; }
    }
    for (const at of moved.keys()) if (!history.some(p => orderOf(p) === at)) moved.delete(at);
    const pages = moved.size ? history.map(p => ({ ...p, ...moved.get(orderOf(p)) })) : history;
    if (!open) return pages;
    const { key: _, ...first } = open;
    return [first, ...pages];
  };
}
