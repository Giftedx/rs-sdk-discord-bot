// Quest completion from the game messages of the state. The server sends the system message
// "Congratulations! Quest complete!" (one quest adds a few words before "Quest complete!") when a quest
// ends: vendor/rs-sdk/server/content/scripts/general/scripts/quests.rs2, procs send_quest_complete and
// send_quest_complete2. The state has no quest points, so this message is the only signal.
import type { GameMessage } from '../../vendor/rs-sdk/sdk/types';

export type QuestMessage = Pick<GameMessage, 'type' | 'text' | 'sender' | 'tick' | 'observationId' | 'fromSelf'>;

const QUEST_COMPLETE_RE = /\bQuest complete!$/i;

/**
 * True for the server's quest-complete message. Only a system message (type 0, no sender, not sent by
 * this client) counts, so a player who types the same words in public chat does not trigger it.
 */
export function isQuestCompleteMessage(m: QuestMessage): boolean {
  return m.type === 0 && !m.sender && !m.fromSelf && QUEST_COMPLETE_RE.test(m.text.trim());
}

/** The order of a message: its observation id when the client gives one, else its game tick. */
const orderOf = (m: QuestMessage): number => (typeof m.observationId === 'number' ? m.observationId : m.tick);

/** The most quest completions that one state can report, so a flood of messages cannot flood the channel. */
export const MAX_QUESTS_PER_STATE = 3;

/**
 * Counts new quest-complete messages across consecutive states. The first state after a start or a
 * reset only sets the baseline, so the messages that the client still shows after a restart do not
 * count a second time.
 */
export function createQuestWatcher() {
  let mark: number | null = null;
  return {
    /** The number of quest completions in `messages` that are newer than the last state. */
    observe(messages: readonly QuestMessage[]): number {
      let newest = mark ?? Number.NEGATIVE_INFINITY;
      let count = 0;
      for (const m of messages) {
        const at = orderOf(m);
        if (!Number.isFinite(at)) continue;
        if (mark !== null && at > mark && isQuestCompleteMessage(m)) count++;
        if (at > newest) newest = at;
      }
      mark = newest;
      return Math.min(count, MAX_QUESTS_PER_STATE);
    },
    /** Forgets the baseline, for example after a logout. */
    reset(): void {
      mark = null;
    },
  };
}
