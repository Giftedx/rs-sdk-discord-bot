import { describe, expect, test } from 'bun:test';
import { addDeeds, createDeedsWatcher, type Deeds } from './deeds';

type State = NonNullable<Parameters<ReturnType<typeof createDeedsWatcher>['observe']>[0]>;
const NPC_PAGE = 4882;
const state = (o: { x?: number; z?: number; level?: number; life?: number; npcs?: [number, string, number, number?][]; hits?: [number, number][]; pages?: [number, string, number?][] } = {}): State => ({
  player: { worldX: o.x ?? 3200, worldZ: o.z ?? 3200, level: o.level ?? 0, lifeId: o.life ?? 1 },
  nearbyNpcs: (o.npcs ?? []).map(([index, name, x, healthPercent]) => ({ index, name, x, z: 3200, healthPercent: healthPercent ?? null })),
  combatEvents: (o.hits ?? []).map(([tick, targetIndex]) => ({ tick, type: 'damage_dealt', targetType: 'npc', targetIndex })),
  recentDialogs: (o.pages ?? []).map(([tick, speaker, interfaceId]) => ({ tick, interfaceId: interfaceId ?? NPC_PAGE, text: [speaker, 'Hello.'] })),
}) as unknown as State;

describe('createDeedsWatcher', () => {
  test('counts an NPC that disappears near us after our hit, and no other', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    w.observe(state({ hits: [[1, 5]] }), null);
    w.observe(state({ npcs: [[5, 'Cow', 3201], [6, 'Cow', 3202], [7, 'Cow', 3203]] }), run);
    w.observe(state({ npcs: [[5, 'Cow', 3201], [6, 'Cow', 3202], [7, 'Cow', 3203]], hits: [[1, 5], [3, 5], [4, 6]] }), run);
    // Cow 6 lives on. Cow 7 walks away without a hit.
    w.observe(state({ npcs: [[6, 'Cow', 3202]], hits: [[3, 5], [4, 6]] }), run);
    expect(run.deeds!.felled).toEqual({ Cow: 1 });
    expect(run.deeds!.hit).toEqual({ Cow: 2 });
    // We leave: cow 6 is out of view, not dead.
    w.observe(state({ x: 3260 }), run);
    expect(run.deeds!.felled).toEqual({ Cow: 1 });
  });

  test('an empty health bar counts at once, and only once', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    w.observe(state({ npcs: [[5, 'Cow', 3201]], hits: [[1, 5]] }), null);
    w.observe(state({ npcs: [[5, 'Cow', 3201, 40]], hits: [[2, 5]] }), run);
    w.observe(state({ npcs: [[5, 'Cow', 3201, 0]], hits: [[3, 5]] }), run);
    expect(run.deeds!.felled).toEqual({ Cow: 1 });
    w.observe(state({ npcs: [[5, 'Cow', 3201, 0]] }), run);
    w.observe(state(), run);
    // The next cow gets the same index. Nobody hit it.
    w.observe(state({ npcs: [[5, 'Cow', 3201]] }), run);
    w.observe(state(), run);
    expect(run.deeds!.felled).toEqual({ Cow: 1 });
  });

  test('stairs in a fight are no kill', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    w.observe(state({ npcs: [[5, 'Guard', 3201]], hits: [[1, 5]] }), null);
    w.observe(state({ npcs: [[5, 'Guard', 3201]], hits: [[2, 5]] }), run);
    w.observe(state({ level: 1 }), run);
    w.observe(state(), run);
    expect(run.deeds!.felled).toEqual({});
  });

  test('old pages and hits belong to nobody, also after a new login', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    w.observe(state({ pages: [[10, 'Bob']], npcs: [[5, 'Goblin', 3201]], hits: [[9, 5]] }), run);
    expect(run.deeds).toMatchObject({ talked: [], hit: {} });
    w.observe(state({ pages: [[10, 'Bob'], [12, 'Hans'], [13, 'Bob is a liar', 968]] }), run);
    expect(run.deeds!.talked).toEqual(['Hans']);
    w.observe(state({ life: 2, pages: [[2, 'Aubury']], npcs: [[5, 'Man', 3201]] }), run);
    expect(run.deeds!.talked).toEqual(['Hans']);
    expect(run.deeds!.felled).toEqual({});
  });

  test('the trail keeps far apart tiles, in order, with a limit', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    for (let i = 0; i < 4_000; i++) w.observe(state({ x: 3000 + i }), run);
    expect(run.deeds!.trail).toHaveLength(600);
    expect(run.deeds!.trail.at(-1)!.x).toBe(6996);
    expect(run.deeds!.trail[1]!.x - run.deeds!.trail[0]!.x).toBe(4);
  });

  test('the trail marks the tiles where XP came in during the request', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    const at = (x: number, ...xp: number[]): State => ({ ...state({ x }), skills: xp.map(experience => ({ name: 'Mining', level: 1, baseLevel: 1, experience })) });
    w.observe(at(3000, 1, 10), null);
    // This XP came in before the request, and the first look after a login knows no skill, or only one.
    w.observe(at(3000, 5, 10), null);
    for (const look of [at(3000, 5, 10), at(3010, 5, 10), at(3011, 6, 10), at(3020), at(3030, 6), at(3040, 6, 10), at(3050, 6, 11)]) w.observe(look, run);
    expect(run.deeds!.trail.map(s => [s.x, s.worked])).toEqual([[3000, undefined], [3010, true], [3020, undefined], [3030, undefined], [3040, undefined], [3050, true]]);
  });

  test('the trail marks the tiles where the account used the bank, also after a visit that no look saw', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    const at = (x: number, isOpen: boolean, ...counts: number[]): State => ({ ...state({ x }), bank: { isOpen, items: counts.map((count, i) => ({ slot: i, id: 1511 + i, name: 'Logs', count })) } }) as unknown as State;
    w.observe(at(3000, false, 7), null);
    for (const look of [
      at(3000, false, 7), at(3010, true, 7), at(3020, false, 7), at(3030, false, 12), at(3040, false, 12),
      // A login empties the list. The next visit shows the same counts, so nothing moved.
      at(3050, false), at(3060, false, 12), at(3070, false, 12, 1),
    ]) w.observe(look, run);
    expect(run.deeds!.trail.filter(s => s.banked).map(s => s.x)).toEqual([3010, 3030, 3070]);
  });

  test('the trail marks the tiles where the poller found a new item', () => {
    const w = createDeedsWatcher();
    const run: { deeds?: Deeds } = {};
    // This item came in before the request.
    w.observe(state({ x: 3000 }), null, true);
    for (const [x, got] of [[3000, false], [3010, true], [3011, false], [3020, false]] as const) w.observe(state({ x }), run, got);
    expect(run.deeds!.trail.map(s => [s.x, s.got])).toEqual([[3000, undefined], [3010, true], [3020, undefined]]);
  });

  test('an NPC name is never read as an object property', () => {
    expect(addDeeds({ trail: [], talked: [], hit: {}, felled: {} }, { trail: [], talked: [], hit: { constructor: 1 }, felled: {} }).hit.constructor as unknown).toBe(1);
  });
});
