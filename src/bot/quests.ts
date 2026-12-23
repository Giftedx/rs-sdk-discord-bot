// The quests of the account. The game keeps a quest list and a journal page per quest. The bot reads
// both, saves what it read in the "seen" table, and builds the Quests card, the status and the facts
// for the AI from it. Without a read (an old gamelink, never logged in) the finished quests that the
// database holds are all that it knows.
import type { BotWorldState } from '../../vendor/rs-sdk/sdk/types';
import type { QuestEntry, QuestsCard } from '../cards/schema';
import type { GameEvent } from '../events/diff';
import type { GuildLink } from '../gamelink/link';
import type { InstructionRow, OrchestratorDb } from '../orchestrator/db';
import { bounded, errText } from '../shared/runtime';
import { hasVisible } from '../shared/sanitize';
import { readQuestJournal, readQuestLog, type QuestJournal, type QuestLogEntry, type QuestState } from '../shared/quest-log';
import { questByName, questKey, worldKnowledge, type WorldQuest } from '../shared/world-knowledge';
import { ago } from './info-cards';
import { playerOf } from './story';

type QuestMeta = Pick<WorldQuest, 'name' | 'alias' | 'qp'>;
type Finished = readonly { name: string; at: number }[];

export interface ActiveQuest {
  name: string;
  /** The journal steps, and when the bot read them. Absent when the bot did not read the page yet. */
  journal?: { done: string[]; next: string[]; at: number };
}

export interface QuestView {
  finished: Finished;
  active: ActiveQuest[];
  notStarted: string[];
  /** When the bot read the quest list, or null when it never did. */
  readAt: number | null;
}

/** The name in the quest data, so that one quest has one name in the database and on the cards. */
const known = (name: string): string => questByName(name)?.name ?? name;
const same = (a: string, b: string): boolean => questKey(known(a)) === questKey(known(b));

export interface QuestBook {
  /** Reads the quest list and records the newly finished quests. Null when the game gives no list. */
  sync(): Promise<QuestLogEntry[] | null>;
  /** After `n` "Quest complete!" messages: records the quests, then sends one event with the name of each. */
  completed(n: number): Promise<string[]>;
  /** Opens the journal page of a quest. Falls back to the last page that the bot read. */
  journal(name: string): Promise<{ journal: QuestJournal; at: number; live: boolean } | null>;
  /** Reads the pages of the quests in progress while the account does nothing. */
  refresh(): Promise<void>;
  /** Where a quest stands in the last list. With `fresh` false, only a finished quest counts: it stays finished. */
  state(name: string, fresh?: boolean): QuestState | null;
  view(): QuestView;
}

/** The pages that one refresh() opens. One page takes about a second. */
const REFRESH_PAGES = 4;
/** A "Quest complete!" message names a quest that turned green at most this long ago. */
const NAME_FRESH_MS = 60_000;

/** The parts of the guild context that the quest book reads. */
export interface QuestBookContext {
  db: OrchestratorDb;
  link: Pick<GuildLink, 'quests' | 'journal'>;
  log(line: string): void;
  guildCfg: { name: string };
  /** The running request. */
  current: { row: InstructionRow; startedAt: number; questCompletions?: string[] } | null;
  stopping: boolean;
  emit(e: GameEvent): void;
  freshState(): BotWorldState | null;
}

export function createQuestBook(ctx: QuestBookContext): QuestBook {
  const { db, link, log } = ctx;
  const guild = ctx.guildCfg.name;
  const pageKey = (name: string) => `journal:${questKey(known(name))}`;
  let lastError = '';
  let named: { name: string; at: number }[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };

  function saved(): { time: number; list: QuestLogEntry[] } | null {
    const row = db.getSeen(guild, 'quests');
    const list = row && readQuestLog(row.value);
    return list ? { time: row.time, list } : null;
  }

  async function readList(): Promise<QuestLogEntry[] | null> {
    const list = await link.quests?.().catch(err => {
      // The poller asks again every few seconds, for example while an older gamelink runs.
      const why = errText(err);
      if (why !== lastError) log(`quest list not read: ${why}`);
      lastError = why;
      return null;
    });
    if (!list) return null;
    lastError = '';
    const before = saved();
    const now = Date.now();
    const cur = ctx.current;
    const have = new Map(db.finishedQuests(guild).map(q => [questKey(known(q.name)), q]));
    for (const q of list) {
      if (q.state !== 'done') continue;
      const name = known(q.name);
      const old = have.get(questKey(name));
      const was = before?.list.find(b => b.name === q.name)?.state;
      const changed = was !== undefined && was !== 'done';
      // A record from before the last read was wrong when that list showed the quest unfinished.
      if (old && !(changed && old.at < before!.time)) continue;
      // The list was read at the start of each request. So a change after that read belongs to the request.
      const inRequest = changed && cur !== null && before!.time >= cur.startedAt;
      // Nobody knows when an older quest ended. Time 0 keeps it off the calendar.
      if (old) db.redoQuest(guild, old.name, inRequest ? cur.row.id : null, now);
      else db.recordQuest(guild, name, inRequest ? cur.row.id : null, changed ? now : 0);
      log(`quest recorded from the quest list: ${name}`);
      if (!changed) continue;
      db.addFeat(guild, { kind: 'quest', name }, inRequest ? playerOf(cur.row) : null);
      named.push({ name, at: now });
      if (inRequest) (cur.questCompletions ??= []).push(name);
    }
    db.setSeen(guild, 'quests', list, now);
    return list;
  }

  const sync = () => inOrder(readList);

  async function openPage(name: string): Promise<{ journal: QuestJournal; at: number; live: boolean } | null> {
    const list = saved()?.list ?? await sync();
    const entry = list?.find(q => same(q.name, name));
    if (!entry) return null;
    const live = await link.journal?.(entry.name).catch(err => { log(`quest journal not read: ${errText(err)}`); return null; });
    if (live) {
      const at = Date.now();
      db.setSeen(guild, pageKey(entry.name), live, at);
      return { journal: live, at, live: true };
    }
    const row = db.getSeen(guild, pageKey(entry.name));
    const journal = row && readQuestJournal(row.value);
    return journal ? { journal, at: row.time, live: false } : null;
  }

  const idle = (): boolean => {
    const p = ctx.freshState()?.player;
    return ctx.current === null && !ctx.stopping && !!p && p.animId === -1 && !p.combat?.inCombat;
  };

  return {
    sync,
    completed: n => inOrder(async () => {
      await bounded(readList(), 6_000);
      named = named.filter(q => Date.now() - q.at < NAME_FRESH_MS);
      const names = named.splice(0, n).map(q => q.name);
      for (let i = 0; i < n; i++) ctx.emit({ kind: 'quest', ...(names[i] ? { name: names[i] } : {}) });
      return names;
    }),
    journal: openPage,
    async refresh() {
      if (!link.journal || !idle()) return;
      const list = await sync();
      const age = (name: string) => db.getSeen(guild, pageKey(name))?.time ?? 0;
      const open = (list ?? []).filter(q => q.state === 'started').sort((a, b) => age(a.name) - age(b.name));
      for (const q of open.slice(0, REFRESH_PAGES)) {
        if (!idle()) return;
        await openPage(q.name);
      }
    },
    state(name, fresh = true) {
      const state = saved()?.list.find(q => same(q.name, name))?.state ?? null;
      return fresh || state === 'done' ? state : null;
    },
    view() {
      const rows = db.finishedQuests(guild);
      const s = saved();
      if (!s) return { finished: rows, active: [], notStarted: [], readAt: null };
      const at = new Map(rows.map(q => [questKey(known(q.name)), q.at]));
      const names = (state: QuestState) => s.list.filter(q => q.state === state).map(q => known(q.name));
      return {
        finished: names('done').map(name => ({ name, at: at.get(questKey(name)) ?? 0 })).sort((a, b) => b.at - a.at),
        active: names('started').map((name): ActiveQuest => {
          const row = db.getSeen(guild, pageKey(name));
          const j = row && readQuestJournal(row.value);
          return j ? { name, journal: { done: j.lines.filter(l => l.done).map(l => l.text), next: j.lines.filter(l => !l.done).map(l => l.text), at: row.time } } : { name };
        }).sort((a, b) => (b.journal?.at ?? 0) - (a.journal?.at ?? 0)),
        notStarted: names('new'),
        readAt: s.time,
      };
    },
  };
}

function entriesOf(finished: Finished, catalog: readonly QuestMeta[] | null): QuestEntry[] {
  return finished
    .filter(q => hasVisible(q.name))
    .map(q => {
      const meta = questByName(q.name, catalog ?? []);
      const entry: QuestEntry = { name: meta?.name ?? q.name };
      if (meta && Number.isFinite(meta.qp) && meta.qp >= 0) entry.qp = meta.qp;
      if (Number.isFinite(q.at) && q.at > 0) entry.date = new Date(q.at).toISOString().slice(0, 10);
      return entry;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function catalogOf(given?: readonly QuestMeta[]): readonly QuestMeta[] | null {
  if (given) return given;
  try {
    return worldKnowledge().quests();
  } catch {
    return null;
  }
}

/** The quests that the card shows with their steps, and the steps of each. The card says how many more there are. */
const CARD_QUESTS = 3;
const CARD_DONE = 2;
const CARD_NEXT = 6;

/** The Quests card: the open quests with their next steps, and every finished quest. */
export function questsData(v: Pick<QuestView, 'finished'> & Partial<QuestView>, now: number, clean: (text: string) => string = t => t, catalog?: readonly QuestMeta[]): QuestsCard {
  const list = catalogOf(catalog);
  const completed = entriesOf(v.finished, list);
  const active = (v.active ?? []).map(q => ({
    name: clean(q.name),
    ...(q.journal ? {
      done: q.journal.done.slice(-CARD_DONE).map(clean),
      doneCount: q.journal.done.length,
      next: q.journal.next.slice(0, CARD_NEXT).map(clean),
      read: ago(now - q.journal.at),
    } : {}),
  }));
  return {
    completed,
    ...(active.length > 0 ? { active: active.slice(0, CARD_QUESTS) } : {}),
    ...(active.length > CARD_QUESTS ? { moreActive: active.slice(CARD_QUESTS).map(q => q.name) } : {}),
    ...(v.readAt ? { read: ago(now - v.readAt), notStarted: v.notStarted?.length ?? 0 } : {}),
    ...(list ? {
      questPoints: completed.reduce((sum, e) => sum + (e.qp ?? 0), 0),
      totalQuests: list.length,
      totalQp: list.reduce((sum, q) => sum + (Number.isFinite(q.qp) ? q.qp : 0), 0),
    } : {}),
  };
}

/** The quest facts for the answer prompt and for a reply without a picture. */
export function questsText(v: Pick<QuestView, 'finished'> & Partial<QuestView>, now: number, catalog?: readonly QuestMeta[]): string {
  const d = questsData(v, now, undefined, catalog);
  const n = d.completed.length;
  const head = d.totalQuests !== undefined ? `Finished quests (${n} of ${d.totalQuests}, ${d.questPoints}/${d.totalQp} QP)` : `Finished quests (${n})`;
  return [
    ...(v.active ?? []).map(q => `In progress: ${q.name}${q.journal ? `. Next step (journal, ${ago(now - q.journal.at)}): ${q.journal.next.join(' ') || 'none given'}` : ''}`),
    n === 0 ? 'Finished quests: none yet.' : `${head}: ${d.completed.map(e => (e.qp ? `${e.name} (${e.qp} QP)` : e.name)).join(', ')}.`,
  ].join('\n');
}
