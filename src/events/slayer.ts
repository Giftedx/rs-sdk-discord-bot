// The Slayer task from the words of the game. The state has no task field, so the speech of a Slayer Master
// and one system message are the only signals: vendor/rs-sdk/server/content/scripts/skill_slayer/scripts,
// slayer_master.rs2 (a new task), slayer_gem.rs2 (the kills left) and slayer_task.rs2 (the last kill).
import type { DialogEntry } from '../../vendor/rs-sdk/sdk/types';
import type { QuestMessage } from './quest';

export type SlayerEvent =
  | { kind: 'assigned' | 'left'; name: string; count: number }
  | { kind: 'done' | 'none' };

/** The last known task. `left` is the count when the game last gave it, and 0 after the last kill. */
export interface SlayerTask {
  name: string;
  left: number;
}

type Dialog = Pick<DialogEntry, 'text' | 'tick' | 'observationId' | 'interfaceId'>;

// npcchat1..4 in interface.pack. A player cannot write in these pages.
const NPC_PAGES = new Set([4882, 4887, 4893, 4900]);

/** The Slayer event of one page of NPC speech, or null. The first line is the speaker. */
export function slayerSpeech(d: Dialog): SlayerEvent | null {
  if (!NPC_PAGES.has(d.interfaceId) || !Array.isArray(d.text)) return null;
  const text = d.text.slice(1).join(' ').replace(/\s+/g, ' ').trim();
  const first = /\bstart you off hunting (.{1,40}?), you'll need to kill (\d{1,4}) of them\b/i.exec(text);
  if (first) return { kind: 'assigned', name: first[1]!, count: Number(first[2]) };
  const next = /\byour new task is to kill (\d{1,4}) (.{1,40}?)\.$/i.exec(text);
  if (next) return { kind: 'assigned', name: next[2]!, count: Number(next[1]) };
  const left = /\bcurrently assigned to kill (.{1,40}?); only (\d{1,4}) more to go\b/i.exec(text);
  if (left) return { kind: 'left', name: left[1]!, count: Number(left[2]) };
  return /^you need something new to hunt\./i.test(text) ? { kind: 'none' } : null;
}

/** True for the system message of the last kill. The same words in player chat do not count. */
export const isSlayerDoneMessage = (m: QuestMessage): boolean =>
  m.type === 0 && !m.sender && !m.fromSelf && /^You've completed your task, return to a Slayer Master\.$/i.test(m.text.trim());

const orderOf = (m: { tick: number; observationId?: number }): number => m.observationId ?? m.tick;

/**
 * Gives the new Slayer events across consecutive states, oldest first. The first state after a start or a
 * reset only sets the baseline, because the client still shows old pages and messages.
 */
export function createSlayerWatcher() {
  let mark: number | null = null;
  return {
    observe(messages: readonly QuestMessage[], dialogs: readonly Dialog[]): SlayerEvent[] {
      let newest = mark ?? Number.NEGATIVE_INFINITY;
      const found: { at: number; event: SlayerEvent }[] = [];
      const see = (at: number, event: () => SlayerEvent | null) => {
        if (!Number.isFinite(at)) return;
        if (at > newest) newest = at;
        if (mark === null || at <= mark) return;
        const e = event();
        if (e) found.push({ at, event: e });
      };
      for (const m of messages) see(orderOf(m), () => isSlayerDoneMessage(m) ? { kind: 'done' } : null);
      for (const d of dialogs) see(orderOf(d), () => slayerSpeech(d));
      mark = newest;
      return found.sort((a, b) => a.at - b.at).map(f => f.event);
    },
    reset(): void {
      mark = null;
    },
  };
}

/** The task after an event, or null when the account has no task. */
export function nextSlayerTask(task: SlayerTask | null, e: SlayerEvent): SlayerTask | null {
  if (e.kind === 'none') return null;
  if ('name' in e) return { name: e.name, left: e.count };
  return { name: task?.name ?? '', left: 0 };
}
