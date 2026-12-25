import { describe, expect, test } from 'bun:test';
import { CARD_PAGE_HTML, CARD_PAGE_SCRIPT, MAX_ICON_CACHE } from './renderer';
import { SAMPLE_CARDS } from './samples';
import { CARD_KINDS, CARD_SIZES, validateCardData } from './schema';

interface FakeNode {
  tagName: string;
  className: string;
  textContent: string;
  src?: string;
  alt?: string;
  style: { cssText: string; setProperty(k: string, v: string): void; [k: string]: unknown };
  children: FakeNode[];
  appendChild(child: FakeNode): FakeNode;
  replaceChildren(): void;
  classList: { add(cls: string): void };
  attributes: Record<string, string>;
  setAttribute(k: string, v: string): void;
  querySelectorAll(sel: string): FakeNode[];
  getBoundingClientRect(): { height: number };
  decode(): Promise<void>;
  readonly firstChild: FakeNode | null;
  readonly lastChild: FakeNode | null;
}

function makeFakeDom() {
  const mkNode = (tagName: string): FakeNode => {
    const node: FakeNode = {
      tagName,
      className: '',
      textContent: '',
      style: { cssText: '', setProperty() {} },
      children: [],
      appendChild(child: FakeNode) {
        node.children.push(child);
        return child;
      },
      replaceChildren() {
        node.children.length = 0;
      },
      classList: {
        add(cls: string) {
          node.className = node.className ? `${node.className} ${cls}` : cls;
        },
      },
      attributes: {},
      setAttribute(k: string, v: string) {
        node.attributes[k] = String(v);
      },
      querySelectorAll(sel: string) {
        const out: FakeNode[] = [];
        const walk = (n: FakeNode) => {
          for (const c of n.children) {
            if (c.tagName === sel) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return out;
      },
      getBoundingClientRect() {
        return { height: 320 };
      },
      decode() {
        return Promise.resolve();
      },
      get firstChild() {
        return node.children[0] ?? null;
      },
      get lastChild() {
        return node.children.at(-1) ?? null;
      },
    };
    return node;
  };
  const root = mkNode('div');
  const document = {
    createElement: (tag: string) => mkNode(tag),
    createElementNS: (_ns: string, tag: string) => mkNode(tag),
    createTextNode: (t: string) => {
      const n = mkNode('#text');
      n.textContent = t;
      return n;
    },
    getElementById: (id: string) => (id === 'root' ? root : null),
  };
  const window: Record<string, unknown> = {};
  const run = new Function('document', 'window', CARD_PAGE_SCRIPT) as (d: unknown, w: unknown) => void;
  run(document, window);
  const renderCard = window.renderCard as (kind: string, data: unknown, icons?: Record<string, string | 1>, frame?: string | null) => Promise<number>;
  const loadSkillIcons = window.loadSkillIcons as (...args: unknown[]) => Promise<number>;
  return { root, renderCard, loadSkillIcons };
}

function collectText(node: FakeNode): string[] {
  const out: string[] = [];
  if (node.textContent) out.push(node.textContent);
  for (const c of node.children) out.push(...collectText(c));
  return out;
}

function findByClass(node: FakeNode, cls: string): FakeNode[] {
  const out: FakeNode[] = [];
  if (node.className.split(/\s+/).includes(cls)) out.push(node);
  for (const c of node.children) out.push(...findByClass(c, cls));
  return out;
}

describe('card renderer', () => {
  test('never uses innerHTML or network loads and all sample cards remain valid', () => {
    for (const kind of CARD_KINDS) {
      expect(() => validateCardData(kind, SAMPLE_CARDS[kind])).not.toThrow();
    }
    expect(CARD_PAGE_HTML).toContain("default-src 'none'");
    expect(CARD_PAGE_SCRIPT).not.toContain('innerHTML');
  });

  test('inventory card sizes accommodate grid + readable summary panel and render item names + grouped counts via textContent', async () => {
    expect(CARD_SIZES.inventory.width).toBe(560);
    expect(CARD_SIZES.inventory.height).toBeGreaterThanOrEqual(800);

    const { root, renderCard } = makeFakeDom();
    const icons = {
      '1351': 'data:image/png;base64,AAAA',
      '995': 'data:image/png;base64,BBBB',
    };
    await renderCard('inventory', SAMPLE_CARDS.inventory, icons);

    const rows = findByClass(root, 'r');
    // SAMPLE_CARDS.inventory has 6 slots with 5 distinct items (2 slots of Oak logs merge to count 2).
    expect(rows).toHaveLength(5);
    const rowTexts = rows.map(r => collectText(r));
    expect(rowTexts).toEqual([
      ['Bronze axe'],
      ['Tinderbox'],
      ['Coins', '1,250'],
      ['Oak logs', '2'],
      ['Shrimps'],
    ]);
    // 28 slots still rendered in the 4x7 grid.
    expect(findByClass(root, 'slot')).toHaveLength(28);
  });

  test('inventory card handles empty state, 28 distinct items, __proto__ names, and HTML-like item names safely', async () => {
    const { root, renderCard } = makeFakeDom();
    await renderCard('inventory', { items: [] }, {});
    expect(collectText(root)).toContain('The inventory is empty.');

    const full = Array.from({ length: 28 }, (_, i) => ({
      slot: i,
      id: i + 1,
      name: i === 0 ? '<img src=x onerror=alert(1)>' : i === 1 ? '__proto__' : `Item ${i}`,
      count: i + 1,
    }));
    await renderCard('inventory', { items: full }, {});
    const rows = findByClass(root, 'r');
    expect(rows).toHaveLength(28);
    expect(collectText(rows[0]!)).toEqual(['<img src=x onerror=alert(1)>']);
    expect(collectText(rows[1]!)).toEqual(['__proto__', '2']);
  });

  test('instruction_receipt formats sub-minute durations in seconds and >= 60s in minutes/hours', async () => {
    const { root, renderCard } = makeFakeDom();
    const base = { ...SAMPLE_CARDS.instruction_receipt };

    await renderCard('instruction_receipt', { ...base, durationMs: 0 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toBe('1s');

    await renderCard('instruction_receipt', { ...base, durationMs: 14_600 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toBe('15s');

    await renderCard('instruction_receipt', { ...base, durationMs: 59_400 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toBe('59s');

    await renderCard('instruction_receipt', { ...base, durationMs: 60_000 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toBe('1 min');

    await renderCard('instruction_receipt', { ...base, durationMs: 4_320_000 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toBe('1h 12m');
  });

  test('a receipt shows turns and cost only when the operator shares them', async () => {
    const { root, renderCard } = makeFakeDom();
    const meta = async (data: object) => {
      await renderCard('instruction_receipt', validateCardData('instruction_receipt', { ...SAMPLE_CARDS.instruction_receipt, ...data }), {});
      return findByClass(root, 'meta')[0]!.textContent;
    };
    expect(await meta({})).toBe('12 min');
    expect(await meta({ showCost: 'yes' })).toBe('12 min');
    expect(await meta({ showCost: true })).toBe('12 min · 14 turns · $0.37');
  });

  test('a shop names each item with its stock and price', async () => {
    const { root, renderCard } = makeFakeDom();
    await renderCard('shop', SAMPLE_CARDS.shop, {});
    const rows = findByClass(root, 'ware').map(collectText);
    expect(rows).toContainEqual(['Bronze axe', '10 in stock', '16 gp']);
    expect(rows).toContainEqual(['Steel axe', 'Sold out', '200 gp']);
    expect(findByClass(root, 'out')).toHaveLength(1);
  });

  test('a death names the lost items, also without their icons', async () => {
    const { root, renderCard } = makeFakeDom();
    await renderCard('death', { place: 'Lumbridge', time: '2026-11-27 14:05 UTC', items: Array.from({ length: 8 }, (_, i) => ({ name: `Item ${i}`, count: i + 1 })) }, {});
    expect(findByClass(root, 'names')[0]!.textContent).toBe('Item 0, Item 1 x2, Item 2 x3, Item 3 x4, Item 4 x5, Item 5 x6 and 2 more');
    expect(findByClass(root, 'meta')[0]!.textContent).toBe('27 November 2026, 14:05 UTC');
  });

  test('the recap has one heading, wide tiles in a short last row, and short forms for huge numbers', async () => {
    const { root, renderCard } = makeFakeDom();
    await renderCard('daily_recap', { ...SAMPLE_CARDS.daily_recap, counts: [...SAMPLE_CARDS.daily_recap.counts, { label: 'Coins', value: 2_100_000_000 }, { label: 'Quests', value: 1 }] }, {});
    expect(findByClass(root, 'kicker')[0]!.textContent).toBe('Friday, 27 November 2026');
    const tiles = findByClass(root, 'stat').map(collectText);
    expect(tiles).toHaveLength(7);
    expect(tiles[0]).toEqual(['55,200', 'XP gained']);
    expect(tiles[5]).toEqual(['2100M', 'Coins']);
    expect(findByClass(root, 'fn').map(n => n.textContent)).toEqual(['Firemaking 34 → 36', 'Woodcutting 31', 'Total level 250']);
  });

  test('the XP chart draws one column for each hour with XP, and the skills beside the rest', async () => {
    const { root, renderCard } = makeFakeDom();
    await renderCard('xp_chart', { title: 't', labels: ['01', '02', '03', '04'], series: [{ name: 'Total', values: [0, 100, 700, 50] }, { name: 'Mining', values: [0, 100, 400, 0] }] }, {});
    const columns = root.querySelectorAll('path').map(n => n.attributes.fill);
    // Hour 2 is Mining alone, hour 3 is Mining under the rest, hour 4 is the rest alone.
    expect(columns).toHaveLength(4);
    expect(new Set(columns).size).toBe(2);
    const words = collectText(root);
    expect(words).toContain('850 XP');
    expect(words).toContain('Other skills');
    expect(words).toContain('700');
    expect(words).toContain('800');
  });

  test('only a finished request with nothing but proven facts gets the seal', async () => {
    const { root, renderCard } = makeFakeDom();
    const base = SAMPLE_CARDS.instruction_receipt, yes = { state: 'yes', text: 'At Falador' };
    for (const [over, seals] of [[{ proof: [yes] }, 1], [{ proof: [yes, { state: 'unknown', text: 'x' }] }, 0], [{ proof: [yes], ended: 'unverified' }, 0], [{ proof: undefined }, 0]] as const) {
      await renderCard('instruction_receipt', { ...base, ...over }, {});
      expect(findByClass(root, 'sealed')).toHaveLength(seals);
    }
    const parse = (proof: unknown) => validateCardData('instruction_receipt', { ...base, proof }).proof;
    expect(parse([yes])).toEqual([yes] as never);
    expect(parse([])).toBeUndefined();
    expect(() => parse([{ state: 'sure', text: 'x' }])).toThrow('unknown proof state');
    expect(() => validateCardData('board', { notes: [] })).toThrow('empty');
  });

  test('rejects non-PNG data URLs (such as SVG) across all icon reads and uses null-prototype lookup maps', async () => {
    const { root, renderCard } = makeFakeDom();
    const svg = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
    const png = 'data:image/png;base64,AAAA';

    // instruction_receipt: portrait, quest:*, rosette, and ended lookup safety
    await renderCard('instruction_receipt', {
      ...SAMPLE_CARDS.instruction_receipt,
      ended: '__proto__',
      questCompletions: [{ name: 'Imp Catcher', qp: 1 }],
    }, { portrait: svg, rosette: svg, 'quest:Imp Catcher': svg });
    expect(root.querySelectorAll('img')).toHaveLength(0);
    expect(findByClass(root, 'kicker')[0]!.textContent).toBe('Request complete');

    await renderCard('instruction_receipt', {
      ...SAMPLE_CARDS.instruction_receipt,
      ended: 'constructor',
      questCompletions: [{ name: 'Imp Catcher', qp: 1 }],
    }, { portrait: png, rosette: png, 'quest:Imp Catcher': png });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([png, png, png]);
    expect(findByClass(root, 'kicker')[0]!.textContent).toBe('Request complete');

    // dialogue: portrait and npc:*
    await renderCard('dialogue', {
      lines: [
        { player: true, speaker: 'You', text: 'Hi' },
        { player: false, speaker: 'Hans', npcId: 0, text: 'Hello' },
      ],
    }, { portrait: svg, 'npc:0': svg });
    expect(root.querySelectorAll('img')).toHaveLength(0);

    // quests: rosette and quest:*
    await renderCard('quests', {
      completed: [{ name: 'Imp Catcher', qp: 1 }],
      totalQuests: 1,
      questPoints: 1,
      totalQp: 1,
    }, { rosette: svg, 'quest:Imp Catcher': svg });
    expect(root.querySelectorAll('img')).toHaveLength(0);

    // live_status: STATE_LABELS lookup safety
    await renderCard('live_status', { state: 'constructor', headline: 'Checking' }, {});
    expect(collectText(findByClass(root, 'pill')[0]!)).toEqual(['Ready']);
  });

  test('loadSkillIcons drops unused defaultCols parameter', () => {
    const { loadSkillIcons } = makeFakeDom();
    expect(loadSkillIcons.length).toBe(3);
  });

  test('bounded in-page icon cache resolves sentinel 1, updates changed portrait, and matches LRU eviction order', async () => {
    const { root, renderCard } = makeFakeDom();
    const pngFor = (n: number | string) => `data:image/png;base64,ICON_${n}`;

    // Repeated icons resolve via sentinel 1; non-PNG does not poison cached PNG.
    await renderCard('inventory', { items: [{ slot: 0, id: 995, name: 'Coins', count: 1 }] }, { '995': pngFor(995) });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(995), pngFor(995)]);

    await renderCard('inventory', { items: [{ slot: 0, id: 995, name: 'Coins', count: 1 }] }, { '995': 1 });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(995), pngFor(995)]);

    await renderCard('inventory', { items: [{ slot: 0, id: 995, name: 'Coins', count: 1 }] }, { '995': 'data:image/svg+xml;base64,BAD' });
    expect(root.querySelectorAll('img')).toHaveLength(0);

    await renderCard('inventory', { items: [{ slot: 0, id: 995, name: 'Coins', count: 1 }] }, { '995': 1 });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(995), pngFor(995)]);

    // Changed portrait overwrites previous cached portrait.
    await renderCard('instruction_receipt', SAMPLE_CARDS.instruction_receipt, { portrait: pngFor('p1') });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor('p1')]);
    await renderCard('instruction_receipt', SAMPLE_CARDS.instruction_receipt, { portrait: 1 });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor('p1')]);
    await renderCard('instruction_receipt', SAMPLE_CARDS.instruction_receipt, { portrait: pngFor('p2') });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor('p2')]);
    await renderCard('instruction_receipt', SAMPLE_CARDS.instruction_receipt, { portrait: 1 });
    expect(root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor('p2')]);

    // Exact LRU eviction test with reversed display order so draw order cannot diverge from Object.keys order.
    const cacheDom = makeFakeDom();
    const fill: Record<string, string> = {};
    for (let i = 0; i < MAX_ICON_CACHE; i++) fill[String(i)] = pngFor(i);
    await cacheDom.renderCard('death', { place: 'Lumbridge', time: 'now', items: [] }, fill);

    // Draw items in reverse order while sending sentinels for all keys (0..255).
    const hitAll: Record<string, 1> = {};
    for (let i = 0; i < MAX_ICON_CACHE; i++) hitAll[String(i)] = 1;
    const revItems = Array.from({ length: MAX_ICON_CACHE }, (_, k) => ({
      id: MAX_ICON_CACHE - 1 - k, name: `Item ${k}`, count: 1,
    }));
    await cacheDom.renderCard('death', { place: 'Lumbridge', time: 'now', items: revItems }, hitAll);

    // Refresh '0' via sentinel and insert '256' -> must evict '1' (not '0' and not '255').
    await cacheDom.renderCard('death', {
      place: 'Lumbridge',
      time: 'now',
      items: [{ id: 0, name: 'Zero', count: 1 }, { id: 256, name: 'New', count: 1 }],
    }, { '0': 1, '256': pngFor(256) });
    expect(cacheDom.root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(0), pngFor(256)]);

    // '0' and '255' remain cached; '1' was evicted.
    await cacheDom.renderCard('death', {
      place: 'Lumbridge',
      time: 'now',
      items: [
        { id: 0, name: 'Zero', count: 1 },
        { id: 1, name: 'One', count: 1 },
        { id: 255, name: 'Last', count: 1 },
      ],
    }, { '0': 1, '1': 1, '255': 1 });
    expect(cacheDom.root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(0), pngFor(255)]);

    // Single draw with >256 valid icons ('0' sentinel + 256 new PNGs):
    // '0' must still render during this draw, then be evicted afterward.
    const overDom = makeFakeDom();
    await overDom.renderCard('death', { place: 'Lumbridge', time: 'now', items: [] }, { '0': pngFor(0) });
    const overIcons: Record<string, string | 1> = { '0': 1 };
    for (let i = 1; i <= MAX_ICON_CACHE; i++) overIcons[String(i)] = pngFor(i);
    await overDom.renderCard('death', {
      place: 'Lumbridge',
      time: 'now',
      items: [{ id: 0, name: 'Zero', count: 1 }, { id: MAX_ICON_CACHE, name: 'Newest', count: 1 }],
    }, overIcons);
    expect(overDom.root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(0), pngFor(MAX_ICON_CACHE)]);
    await overDom.renderCard('death', {
      place: 'Lumbridge',
      time: 'now',
      items: [{ id: 0, name: 'Zero', count: 1 }, { id: MAX_ICON_CACHE, name: 'Newest', count: 1 }],
    }, { '0': 1, [String(MAX_ICON_CACHE)]: 1 });
    expect(overDom.root.querySelectorAll('img').map(i => i.src)).toEqual([pngFor(MAX_ICON_CACHE)]);
  });
});
