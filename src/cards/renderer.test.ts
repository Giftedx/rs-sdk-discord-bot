import { describe, expect, test } from 'bun:test';
import { CARD_PAGE_HTML, CARD_PAGE_SCRIPT } from './renderer';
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
      setAttribute() {},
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
  const renderCard = window.renderCard as (kind: string, data: unknown, icons?: Record<string, string>, frame?: string | null) => Promise<number>;
  return { root, renderCard };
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
    expect(findByClass(root, 'meta')[0]!.textContent).toStartWith('1s · ');

    await renderCard('instruction_receipt', { ...base, durationMs: 14_600 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toStartWith('15s · ');

    await renderCard('instruction_receipt', { ...base, durationMs: 59_400 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toStartWith('59s · ');

    await renderCard('instruction_receipt', { ...base, durationMs: 60_000 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toStartWith('1 min · ');

    await renderCard('instruction_receipt', { ...base, durationMs: 4_320_000 }, {});
    expect(findByClass(root, 'meta')[0]!.textContent).toStartWith('1h 12m · ');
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
    expect(collectText(findByClass(root, 'pill')[0]!)).toEqual(['STATUS']);
  });
});
