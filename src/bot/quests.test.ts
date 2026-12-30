import { describe, expect, test } from 'bun:test';
import { validateCardData } from '../cards/schema';
import type { GameEvent } from '../events/diff';
import { openDb } from '../orchestrator/db';
import type { QuestJournal, QuestLogEntry, QuestState } from '../shared/quest-log';
import type { GuildContext } from './guild-context';
import { createQuestBook, questsData, questsText } from './quests';

describe('the quest card and the quest facts', () => {
  test('old internal quest names resolve to the titles in the game quest list', () => {
    const data = questsData({ finished: [{ name: 'hero', at: 0 }, { name: 'itexam', at: 0 }] }, 0);
    expect(data.completed.map(q => q.name)).toEqual(['Digsite Quest', "Heroes Quest"]);
  });

  test('the previous journal title still credits the current quest', () => {
    const data = questsData({ finished: [{ name: "Hero's Quest", at: 0 }] }, 0);
    expect(data.completed).toEqual([{ name: 'Heroes Quest', qp: 1 }]);
  });

  test('questsData and questsText resolve quest points, sort A-Z, and validate as a quests card', () => {
    const catalog = [
      { name: "The Cook's Quest", alias: "Cook's Assistant", qp: 1 },
      { name: 'Demon Slayer', qp: 3 },
      { name: 'Imp Catcher', qp: 1 },
    ];
    expect(questsText({ finished: [] }, 0, catalog)).toBe('Finished quests: none yet.');
    expect(questsData({ finished: [] }, 0, undefined, catalog)).toEqual({ completed: [], questPoints: 0, totalQuests: 3, totalQp: 5 });

    const rows = [
      { name: 'Demon Slayer', at: Date.UTC(2026, 11, 6, 12, 45) },
      { name: "cook's assistant", at: Date.UTC(2026, 11, 3, 10, 0) },
    ];
    const card = questsData({ finished: rows }, 0, undefined, catalog);
    expect(card).toEqual({
      completed: [
        { name: 'Demon Slayer', qp: 3, date: '2026-12-06' },
        { name: "The Cook's Quest", qp: 1, date: '2026-12-03' },
      ],
      questPoints: 4,
      totalQuests: 3,
      totalQp: 5,
    });
    expect(() => validateCardData('quests', card)).not.toThrow();
    expect(questsText({ finished: rows }, 0, catalog)).toBe("Finished quests (2 of 3, 4/5 QP): Demon Slayer (3 QP), The Cook's Quest (1 QP).");
  });

  test('the public quest total includes Creature of Fenkenstrain once', () => {
    const row = { name: 'Creature of Fenkenstrain', at: Date.UTC(2026, 11, 6) };
    expect(questsData({ finished: [row] }, 0)).toMatchObject({ questPoints: 2, totalQuests: 77, totalQp: 161 });
  });

  test('open quests come first, with the last finished steps and the next ones', () => {
    const now = Date.UTC(2026, 11, 23, 12);
    const step = (n: number) => Array.from({ length: n }, (_, i) => 'step ' + (i + 1));
    const active = [
      { name: 'Biohazard', journal: { done: step(6), next: ['Go to Guidor.'], at: now - 3 * 60_000 } },
      { name: 'Sheep Shearer' }, { name: "Witch's House" }, { name: 'Doric\'s Quest' },
    ];
    const v = { finished: [], active, notStarted: ['Dragon Slayer'], readAt: now - 60_000 };
    const card = questsData(v, now, t => t.replace('Guidor', 'G.'));
    expect(card.active).toEqual([
      { name: 'Biohazard', done: ['step 5', 'step 6'], doneCount: 6, next: ['Go to G..'], read: '3 minutes ago' },
      { name: 'Sheep Shearer' }, { name: "Witch's House" },
    ]);
    expect(card).toMatchObject({ moreActive: ["Doric's Quest"], notStarted: 1, read: '1 minute ago' });
    expect(() => validateCardData('quests', card)).not.toThrow();
    expect(questsText(v, now)).toStartWith('In progress: Biohazard. Next step (journal, 3 minutes ago): Go to Guidor.\nIn progress: Sheep Shearer\n');
  });
});

describe('the quest book', () => {
  function fixture(states: Record<string, QuestState>) {
    const db = openDb(':memory:');
    const events: GameEvent[] = [];
    const opened: string[] = [];
    const player = { animId: -1, combat: { inCombat: false } };
    let page: QuestJournal | null = { name: 'x', lines: [{ text: 'one', done: true }, { text: 'two', done: false }] };
    let list: Record<string, QuestState> | null = states;
    const ctx = {
      db, guildCfg: { name: 'main' }, log: () => {}, current: null, stopping: false,
      emit: (e: GameEvent) => { events.push(e); },
      freshState: () => ({ player }),
      link: {
        quests: async (): Promise<QuestLogEntry[] | null> => list && Object.entries(list).map(([name, state]) => ({ name, state })),
        journal: async (name: string) => { opened.push(name); return page; },
      },
    } as unknown as GuildContext;
    const start = (id: number, user = 'alice') => {
      ctx.current = { row: { id, user, userId: 'u-' + user, wake: 'instruction' }, startedAt: Date.now(), agent: true } as unknown as GuildContext['current'];
      return ctx.current!;
    };
    return { db, ctx, events, opened, player, book: createQuestBook(ctx), start, setPage: (p: QuestJournal | null) => { page = p; }, setList: (l: typeof list) => { list = l; } };
  }
  const quests = (fx: ReturnType<typeof fixture>) => fx.db.story('main').feats.filter(f => f.kind === 'quest').map(f => [f.name, f.by]);

  test('quests finished before the first read are recorded with no date and thank nobody', async () => {
    const fx = fixture({ "Cook's Assistant": 'done', 'Rune Mysteries Quest': 'done', Biohazard: 'started' });
    fx.start(1);
    await fx.book.sync();
    expect(fx.db.finishedQuests('main').map(q => [q.name, q.at])).toEqual([['Rune Mysteries', 0], ["The Cooks' Quest", 0]]);
    expect(quests(fx)).toEqual([]);
    expect(questsData(fx.book.view(), Date.now()).completed[0]!.date).toBeUndefined();
    fx.db.close();
  });

  test('a quest that an old record called finished too early still thanks the player who finishes it', async () => {
    const fx = fixture({ 'Demon Slayer': 'started', Biohazard: 'started' });
    const day = Date.now() - 17 * 86_400_000;
    fx.db.recordQuest('main', 'Demon Slayer', 3, day);
    fx.db.addFeat('main', { kind: 'quest', name: 'Demon Slayer' }, { user: 'bob', userId: 'u-bob' });
    await Bun.sleep(2);
    fx.start(7);
    await fx.book.sync();
    expect(fx.book.view().finished).toEqual([]);
    // An AI that names a quest before the bot sees it green keeps its record.
    await Bun.sleep(2);
    fx.db.recordQuest('main', 'Biohazard', 7);
    fx.db.addFeat('main', { kind: 'quest', name: 'Biohazard' }, { user: 'alice', userId: 'u-alice' });
    fx.setList({ 'Demon Slayer': 'done', Biohazard: 'done' });
    expect(await fx.book.completed(1)).toEqual(['Demon Slayer']);
    expect(fx.events).toEqual([{ kind: 'quest', name: 'Demon Slayer' }]);
    expect(fx.ctx.current).toMatchObject({ questCompletions: ['Demon Slayer'] });
    expect(quests(fx).sort()).toEqual([['Biohazard', 'alice'], ['Demon Slayer', 'alice']]);
    const row = fx.db.finishedQuests('main').find(q => q.name === 'Demon Slayer')!;
    expect(row.instructionId).toBe(7);
    expect(row.at).toBeGreaterThan(day);
    await fx.book.sync();
    expect(quests(fx)).toHaveLength(2);
    fx.db.close();
  });

  test('a quest that turns green in a request is a feat of its player, and the event has its name', async () => {
    const fx = fixture({ Biohazard: 'started' });
    const cur = fx.start(7);
    await fx.book.sync();
    fx.setList({ Biohazard: 'done' });
    expect(await fx.book.completed(1)).toEqual(['Biohazard']);
    expect(fx.events).toEqual([{ kind: 'quest', name: 'Biohazard' }]);
    expect(cur).toMatchObject({ questCompletions: ['Biohazard'] });
    expect(quests(fx)).toEqual([['Biohazard', 'alice']]);
    expect(fx.book.state('the biohazard quest')).toBe('done');
    // The end of the request reads the list again. That counts nothing twice.
    await fx.book.sync();
    expect(cur.questCompletions).toEqual(['Biohazard']);
    fx.db.close();
  });

  test('a quest that ended between two requests does not go to the next player', async () => {
    const fx = fixture({ Biohazard: 'started' });
    await fx.book.sync();
    fx.setList({ Biohazard: 'done' });
    await Bun.sleep(2);
    const cur = fx.start(8, 'bob');
    await fx.book.sync();
    expect(cur.questCompletions).toBeUndefined();
    expect(quests(fx)).toEqual([['Biohazard', null]]);
    fx.db.close();
  });

  test('without a quest list the message still counts, and the known quests stay', async () => {
    const fx = fixture({});
    fx.setList(null);
    fx.db.recordQuest('main', 'Imp Catcher', null, 5);
    expect(await fx.book.completed(2)).toEqual([]);
    expect(fx.events).toEqual([{ kind: 'quest' }, { kind: 'quest' }]);
    expect(fx.book.view()).toEqual({ finished: [expect.objectContaining({ name: 'Imp Catcher', at: 5 })], active: [], notStarted: [], readAt: null } as never);
    expect(fx.book.state('Imp Catcher')).toBeNull();
    fx.db.close();
  });

  test('a page that does not open falls back to the last one, and refresh leaves a busy account alone', async () => {
    const fx = fixture({ Biohazard: 'started', 'Imp Catcher': 'started', 'Dragon Slayer': 'new' });
    fx.player.animId = 621;
    await fx.book.refresh();
    expect(fx.opened).toEqual([]);
    fx.player.animId = -1;
    await fx.book.refresh();
    expect(fx.opened).toEqual(['Biohazard', 'Imp Catcher']);
    expect(fx.book.view().active[0]!.journal).toMatchObject({ done: ['one'], next: ['two'] });
    fx.setPage(null);
    expect(await fx.book.journal('biohazard')).toMatchObject({ live: false, journal: { lines: [{ text: 'one' }, { text: 'two' }] } });
    expect(await fx.book.journal('Dragon Slayer')).toBeNull();
    expect(await fx.book.journal('No Such Quest')).toBeNull();
    fx.start(9);
    fx.opened.length = 0;
    await fx.book.refresh();
    expect(fx.opened).toEqual([]);
    fx.db.close();
  });
});
