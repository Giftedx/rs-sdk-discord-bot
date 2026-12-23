// The quest list and the quest journal of the game client. The game state has no quest names, so
// these two pages are the only proof of where each quest stands. All text comes from the server.
export type QuestState = 'new' | 'started' | 'done';

export interface QuestLogEntry {
  name: string;
  state: QuestState;
}

export interface JournalLine {
  text: string;
  /** The game strikes a finished step out. */
  done: boolean;
}

export interface QuestJournal {
  name: string;
  lines: JournalLine[];
}

/** What the page gives for one line of the quest list: its text and its 24-bit colour. */
export interface RawQuest {
  name: string;
  colour: number;
}

/** The game has 69 quests. A longer list is not the quest list. */
const MAX_QUESTS = 200;
const MAX_NAME = 60;
/** The journal page has 50 lines of about 60 characters. */
export const MAX_JOURNAL_LINES = 50;
/** A page line and a whole step, in characters. */
const MAX_LINE = 160;
const MAX_STEP = 400;

const plain = (raw: string, max: number): string =>
  raw.replace(/@[a-z0-9]{3}@/gi, '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max).toWellFormed();

/** Red, yellow or green. The client keeps five bits of each colour, so 0xf800 is the full green. */
function stateOf(colour: number): QuestState | null {
  const red = (colour >> 16 & 0xff) >= 0x80;
  const green = (colour >> 8 & 0xff) >= 0x80;
  if ((colour & 0xff) >= 0x80 || (!red && !green)) return null;
  return red && green ? 'started' : green ? 'done' : 'new';
}

/** The quest list as the page read it, or null when it is not a full quest list. */
export function questLogOf(raw: unknown): QuestLogEntry[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_QUESTS) return null;
  const out: QuestLogEntry[] = [];
  for (const q of raw as RawQuest[]) {
    if (!q || typeof q.name !== 'string' || !Number.isInteger(q.colour)) return null;
    const name = plain(q.name, MAX_NAME);
    const state = stateOf(q.colour);
    // One unknown colour means that the page does not show what this file expects.
    if (!name || !state) return null;
    out.push({ name, state });
  }
  return out;
}

/** A quest list that came over the socket or from the database. */
export function readQuestLog(raw: unknown): QuestLogEntry[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_QUESTS) return null;
  const out: QuestLogEntry[] = [];
  for (const q of raw as QuestLogEntry[]) {
    if (!q || typeof q.name !== 'string' || !['new', 'started', 'done'].includes(q.state)) return null;
    const name = plain(q.name, MAX_NAME);
    if (!name) return null;
    out.push({ name, state: q.state });
  }
  return out;
}

// The page wraps a sentence over more lines. A line goes on with the sentence before it when it starts
// with a small letter or a digit, or when the line before it stops at a word such as "the".
const GOES_ON = /\b(?:a|an|and|about|at|by|for|from|her|his|in|into|is|my|of|on|or|that|the|their|to|with)$/i;

/** The page lines, in order, with the colour tags of the game: "@str@" strikes a finished step out. */
export function journalOf(name: string, raw: unknown): QuestJournal | null {
  if (!Array.isArray(raw)) return null;
  const lines: JournalLine[] = [];
  let open = false;
  for (const l of raw) {
    // The game fills 50 lines. The lines after them keep their own names as text.
    if (typeof l !== 'string' || /^qj\d+$/.test(l)) continue;
    const text = plain(l, MAX_LINE);
    const done = /^\s*@str@/i.test(l);
    const prev = lines.at(-1);
    if (!text) open = false;
    else if (open && prev && prev.done === done && prev.text.length + text.length < MAX_STEP && (/^[a-z\d]/.test(text) && !/[.!?]$/.test(prev.text) || GOES_ON.test(prev.text))) prev.text += ' ' + text;
    else {
      lines.push({ text, done });
      open = true;
    }
  }
  return checked(name, lines);
}

/** A journal that came over the socket or from the database. */
export function readQuestJournal(raw: unknown): QuestJournal | null {
  const j = raw as QuestJournal | null;
  if (!j || typeof j !== 'object' || typeof j.name !== 'string' || !Array.isArray(j.lines)) return null;
  return checked(j.name, j.lines
    .filter(l => l && typeof l.text === 'string' && typeof l.done === 'boolean')
    .map(l => ({ text: plain(l.text, MAX_STEP), done: l.done })));
}

function checked(rawName: string, all: JournalLine[]): QuestJournal | null {
  const name = plain(rawName, MAX_NAME);
  const lines = all.filter(l => l.text !== '').slice(0, MAX_JOURNAL_LINES);
  return name && lines.length > 0 ? { name, lines } : null;
}
