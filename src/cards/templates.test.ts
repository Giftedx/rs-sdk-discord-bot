import { describe, expect, test } from 'bun:test';
import { CARD_PAGE_HTML, CARD_PAGE_SCRIPT } from './renderer';
import { CARD_FRAME_MAX_BYTES, CARD_KINDS, CARD_SIZES, CardDataError, cardIconIds, isCardFrame, isCardKind, levelProgress, validateCardData, xpForLevel } from './schema';
import { SAMPLE_CARDS } from './samples';

describe('validateCardData', () => {
  test('Nearby accepts only the supported landmark cells and tile range', () => {
    const near = (landmarks: unknown[]) => validateCardData('nearby', { ...SAMPLE_CARDS.nearby, landmarks });
    const place = { icon: 0, distance: 1, bearing: 270 };
    expect(near([{ ...place, distance: 0, name: 'ignored' }]).landmarks).toEqual([{ icon: 0, distance: 0 }]);
    for (const icon of [50, 51, 52, 54]) expect(near([{ ...place, icon }]).landmarks).toEqual([{ ...place, icon }]);
    for (const invalid of [{ icon: 53 }, { icon: 55 }, { distance: 33 }, { bearing: 360 }, { icon: -1 }, { bearing: undefined }]) {
      expect(() => near([{ ...place, ...invalid }])).toThrow(CardDataError);
    }
    expect(() => near(Array(7).fill(place))).toThrow(CardDataError);
  });

  test('accepts every sample card', () => {
    for (const kind of CARD_KINDS) expect(() => validateCardData(kind, SAMPLE_CARDS[kind])).not.toThrow();
  });

  test('rejects a non-object, a missing field and a wrong type', () => {
    expect(() => validateCardData('level_up', null)).toThrow(CardDataError);
    expect(() => validateCardData('level_up', [])).toThrow(CardDataError);
    expect(() => validateCardData('level_up', { skill: 'Attack', level: 2 })).toThrow(/xp/);
    expect(() => validateCardData('level_up', { skill: 'Attack', level: '2', xp: 1 })).toThrow(/level/);
    expect(() => validateCardData('death', { place: '', time: 'now' })).toThrow(/empty/);
  });

  test('rejects numbers out of range, fractions and NaN', () => {
    expect(() => validateCardData('level_up', { skill: 'A', level: 0, xp: 1 })).toThrow(/range/);
    expect(() => validateCardData('level_up', { skill: 'A', level: 2.5, xp: 1 })).toThrow(/integer/);
    expect(() => validateCardData('level_up', { skill: 'A', level: 2, xp: Number.NaN })).toThrow(/finite/);
    const live = (hp: number, maxHp: number) => validateCardData('live_status', { state: 'live', headline: 'h', queueLength: 0, hp: { hp, maxHp } }).hp?.hp;
    expect(live(11, 10)).toBe(11);
    expect(live(255, 99)).toBe(255);
    expect(() => live(256, 99)).toThrow(/hp/);
  });

  test('receipt: accepts only known request states', () => {
    const base = { instruction: 'i', summary: 's', turns: 3, costUsd: 0 };
    expect(validateCardData('instruction_receipt', { ...base, ended: 'failed' }).ended).toBe('failed');
    for (const ended of ['continuing', 'blocked', 'incomplete', 'unsuccessful', 'unverified', 'reply'] as const) {
      expect(validateCardData('instruction_receipt', { ...base, ended }).ended).toBe(ended);
    }
    expect(() => validateCardData('instruction_receipt', { ...base, ended: 'crashed' })).toThrow(/ended/);
  });

  test('isCardFrame takes only a PNG of at most CARD_FRAME_MAX_BYTES', () => {
    const png = (n: number) => { const b = new Uint8Array(n); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return b; };
    expect(isCardFrame(png(100))).toBe(true);
    expect(isCardFrame(png(CARD_FRAME_MAX_BYTES))).toBe(true);
    expect(isCardFrame(png(CARD_FRAME_MAX_BYTES + 1))).toBe(false);
    expect(isCardFrame(new Uint8Array([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0]))).toBe(false);
    expect(isCardFrame(new Uint8Array(3))).toBe(false);
  });

  test('accepts a fractional cost', () => {
    const r = validateCardData('instruction_receipt', { instruction: 'i', summary: 's', turns: 3, costUsd: 0.125 });
    expect(r.costUsd).toBe(0.125);
  });

  test('rejects too many entries', () => {
    const counts = Array.from({ length: 9 }, (_, i) => ({ label: `c${i}`, value: i }));
    expect(() => validateCardData('daily_recap', { date: 'd', counts })).toThrow(/more than 8/);
    const items = Array.from({ length: 29 }, (_, i) => ({ id: i, name: 'x', count: 1 }));
    expect(() => validateCardData('death', { place: 'p', time: 't', items })).toThrow(/more than 28/);
  });

  test('clamps long text and replaces control characters', () => {
    const r = validateCardData('level_up', { skill: `A${String.fromCharCode(0)}B${String.fromCharCode(0x202e)}c${'x'.repeat(100)}`, level: 2, xp: 1 });
    expect(r.skill.length).toBe(40);
    expect(r.skill.endsWith('…')).toBe(true);
    expect(r.skill.startsWith('A B')).toBe(true);
  });

  test('returns a copy without unknown fields', () => {
    const r = validateCardData('level_up', { skill: 'Attack', level: 2, xp: 83, extra: '<b>' }) as unknown as Record<string, unknown>;
    expect(Object.keys(r).sort()).toEqual(['level', 'progress', 'skill', 'xp']);
  });

  test('level card progress comes from the XP table, not from the input', () => {
    const r = validateCardData('level_up', { skill: 'Attack', level: 2, xp: 120, from: 1, totalLevel: 33, progress: { toNext: -1, pct: 999 } });
    // The rs-sdk client starts level 2 at 80 XP and level 3 at 167.
    expect(r.progress).toEqual({ toNext: 47, pct: 45 });
    expect(r.from).toBe(1);
    expect(r.totalLevel).toBe(33);
    expect(validateCardData('level_up', { skill: 'Attack', level: 99, xp: 13_034_431 }).progress).toBeUndefined();
  });

  test('death card killer, receipt rows and recap xp', () => {
    const d = validateCardData('death', { place: 'p', time: 't', killer: 'Goblin\u202e', items: [{ name: 'Logs', count: 2 }] });
    expect(d.killer).toBe('Goblin');
    expect(d.items).toEqual([{ name: 'Logs', count: 2 }]);
    expect(cardIconIds('death', d)).toEqual([]);
    const r = validateCardData('instruction_receipt', {
      instruction: 'i', summary: 's', turns: 1, costUsd: 0, durationMs: 4_320_000,
      skills: [{ name: 'Woodcutting', before: 39, after: 40, xp: 4100 }],
      inventory: [{ name: 'Logs', before: 0, after: 27 }],
    });
    expect(r.skills).toHaveLength(1);
    expect(r.inventory![0]!.after).toBe(27);
    expect(() => validateCardData('instruction_receipt', { instruction: 'i', summary: 's', turns: 1, costUsd: 0, skills: [{ name: 'A', before: 0, after: 1, xp: 0 }] })).toThrow(/range/);
    const recap = validateCardData('daily_recap', { date: 'd', counts: [], xp: [{ skill: 'Attack', xp: 500 }] });
    expect(recap.xp).toEqual([{ skill: 'Attack', xp: 500 }]);
  });

  test('keeps markup in names as plain text data', () => {
    const name = '<img src=x onerror=alert(1)>';
    const r = validateCardData('death', { place: name, time: 't', items: [{ id: 1, name, count: 1 }] });
    expect(r.place).toBe(name);
  });

  test('rejects an unknown kind', () => {
    expect(() => validateCardData('nope' as never, {})).toThrow(/unknown card kind/);
    expect(isCardKind('live_status')).toBe(true);
    expect(isCardKind('quests')).toBe(true);
    expect(isCardKind('nope')).toBe(false);
  });

  test('live_status card validates minimal, full, and invalid payloads', () => {
    expect(validateCardData('live_status', { state: 'idle', headline: 'Ready.', queueLength: 0 })).toEqual({
      state: 'idle',
      headline: 'Ready.',
      queueLength: 0,
    });
    const full = validateCardData('live_status', {
      ...SAMPLE_CARDS.live_status,
      prayer: { points: 12, level: 24, active: ['Rapid Heal'] },
      note: 'Allowance reached.',
      noteTone: 'warn',
      spend: { usedUsd: 5.54, capUsd: 10 },
    });
    expect(full.by).toBe('Robin');
    expect(full.spend).toEqual({ usedUsd: 5.54, capUsd: 10 });
    expect(full.noteTone).toBe('warn');
    expect(full.prayer).toEqual({ points: 12, level: 24, active: ['Rapid Heal'] });
    expect(full.runEnergy).toBe(62);
    expect(() => validateCardData('live_status', { ...full, runEnergy: 101 })).toThrow(/runEnergy/);
    expect(() => validateCardData('live_status', { ...full, prayer: { ...full.prayer, level: 0 } })).toThrow(/level/);
    expect(() => validateCardData('live_status', { ...full, prayer: { ...full.prayer, active: Array(16).fill('x') } })).toThrow(/active/);
    expect(() => validateCardData('live_status', { state: 'bogus', headline: 'x', queueLength: 0 })).toThrow(/state/);
    expect(() => validateCardData('live_status', { state: 'idle', headline: 'x', queueLength: 0, hp: { hp: 300, maxHp: 99 } })).toThrow(/hp/);
    expect(() => validateCardData('live_status', { state: 'idle', headline: 'x', queueLength: 0, goal: { title: 'g', pct: 101 } })).toThrow(/pct/);
    // set_goal accepts targets up to the largest item stack, and total XP can pass one billion.
    const bigGoal = { title: 'g', current: 1_300_000_000, target: 2_147_483_647 };
    expect(validateCardData('live_status', { state: 'idle', headline: 'x', queueLength: 0, goal: bigGoal }).goal).toEqual(bigGoal);
  });

  test('a receipt keeps only bounded quest completion data and never accepts art from the caller', () => {
    const entry = { name: 'Demon Slayer', qp: 3, src: 'https://example.org/icon' };
    const receipt = (questCompletions: unknown[]) => validateCardData('instruction_receipt', {
      ...SAMPLE_CARDS.instruction_receipt, questCompletions,
    });
    expect(receipt([entry]).questCompletions).toEqual([{ name: 'Demon Slayer', qp: 3 }]);
    expect(() => receipt([{ ...entry, qp: -1 }])).toThrow(/qp/);
    expect(() => receipt(Array(4).fill(entry))).toThrow(/more than 3/);
  });

  test('quests card allows empty completed list and rejects invalid qp', () => {
    expect(validateCardData('quests', { completed: [] })).toEqual({ completed: [] });
    const q = validateCardData('quests', {
      completed: [{ name: 'Imp Catcher', qp: 1, date: '2026-12-03' }],
      questPoints: 1,
      totalQuests: 68,
      totalQp: 145,
    });
    expect(q.completed).toEqual([{ name: 'Imp Catcher', qp: 1, date: '2026-12-03' }]);
    expect(() => validateCardData('quests', { completed: [{ name: 'Imp Catcher', qp: -1 }] })).toThrow(/qp/);
    expect(() => validateCardData('quests', { completed: [{ name: '' }] })).toThrow(/empty/);
  });
});

describe('cardIconIds', () => {
  test('returns unique item ids for cards with items only', () => {
    const d = validateCardData('death', { place: 'p', time: 't', items: [{ id: 5, name: 'a', count: 1 }, { id: 5, name: 'a', count: 2 }, { id: 7, name: 'b', count: 1 }] });
    expect(cardIconIds('death', d)).toEqual([5, 7]);
    expect(cardIconIds('level_up', validateCardData('level_up', SAMPLE_CARDS.level_up))).toEqual([]);
  });
  test('returns the item ids of the receipt rows', () => {
    expect(cardIconIds('instruction_receipt', validateCardData('instruction_receipt', SAMPLE_CARDS.instruction_receipt))).toEqual([1521, 995, 590]);
  });
  test('a death card takes a full inventory of 28 items', () => {
    const items = Array.from({ length: 28 }, (_, i) => ({ id: i, name: `item ${i}`, count: 1 }));
    expect(validateCardData('death', { place: 'p', time: 't', items }).items).toHaveLength(28);
  });
});

describe('card page', () => {
  test('the script never parses strings as HTML', () => {
    for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'Function(']) {
      expect(CARD_PAGE_SCRIPT.includes(bad)).toBe(false);
    }
  });

  test('the page has a CSP that blocks network loads and carries its own fonts', () => {
    expect(CARD_PAGE_HTML).toContain("default-src 'none'");
    expect(CARD_PAGE_HTML).toContain('img-src data:');
    // Booleans, so that a failure does not print the fonts.
    expect(/https?:\/\//.test(CARD_PAGE_HTML)).toBe(false);
    const fonts = CARD_PAGE_HTML.match(/@font-face\{[^}]{0,120}/g) ?? [];
    expect(fonts).toHaveLength(3);
    for (const f of fonts) expect(f).toContain('src:url(data:font/woff2;base64,');
  });

  test('CARD_SIZES bounds accommodate full-height cards and schema accepts prototype-named skills safely', () => {
    expect(CARD_SIZES.nearby.height).toBe(900);
    expect(CARD_SIZES.equipment.height).toBe(440);
    expect(CARD_SIZES.prayer.height).toBe(480);
    expect(CARD_SIZES.instruction_receipt.height).toBe(1180);
    const chart = validateCardData('xp_chart', {
      title: 'Last 24 hours, UTC',
      labels: ['00:00', '12:00'],
      series: [{ name: '__proto__', values: [0, 150_000] }, { name: 'constructor', values: [0, 0] }],
    });
    expect(chart.series.map(s => s.name)).toEqual(['__proto__', 'constructor']);
  });

  test('worst-case layout and Unicode stress: code-point slicing, surrogate safety, collapsed newlines', () => {
    const emojiSkill = '🗡️'.repeat(30);
    const lv = validateCardData('level_up', { skill: `${emojiSkill}\ud800`, level: 99, xp: 13_034_431 });
    expect(lv.skill.isWellFormed()).toBe(true);
    expect(Array.from(lv.skill).length).toBe(40);
    expect(lv.skill.endsWith('…')).toBe(true);

    const receipt = validateCardData('instruction_receipt', {
      by: 'Player\u{1f600}'.repeat(10),
      instruction: `\n\n\n  ${'Chop '.repeat(80)}\n\n\nend  \n\n`,
      summary: `\n\nLine 1\n\n\n   Line 2   \n\n${'word '.repeat(120)}`,
      turns: 999,
      costUsd: 12.34,
      skills: Array.from({ length: 12 }, (_, i) => ({ name: `Skill ${i}`, before: 1, after: 99, xp: 13_034_431 })),
      inventory: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: `Long Item Name ${i}`, before: 0, after: 1_000_000 })),
    });
    expect(receipt.instruction.startsWith('\n')).toBe(false);
    expect(receipt.summary).not.toContain('\n\n');
    expect(receipt.summary.startsWith('Line 1\nLine 2\n')).toBe(true);
    expect(receipt.skills).toHaveLength(12);
    expect(receipt.inventory).toHaveLength(12);
  });
});

describe('xpForLevel', () => {
  test('rs-sdk client thresholds at levels 1, 2, 50 and 99', () => {
    expect(xpForLevel(1)).toBe(0);
    expect(xpForLevel(2)).toBe(80);
    expect(xpForLevel(50)).toBe(32_619);
    expect(xpForLevel(99)).toBe(998_458);
    expect(() => xpForLevel(0)).toThrow(RangeError);
    expect(() => xpForLevel(1.5)).toThrow(RangeError);
  });

  test('levelProgress', () => {
    expect(levelProgress(1, 0)).toEqual({ toNext: 80, pct: 0 });
    expect(levelProgress(50, 32_619)).toEqual({ toNext: xpForLevel(51) - 32_619, pct: 0 });
    expect(levelProgress(55, 49_687)).toEqual({ toNext: 255, pct: 92 });
    expect(levelProgress(99, 13_034_431)).toBeNull();
  });

  test('levelProgress gives no progress for XP outside the level', () => {
    expect(levelProgress(50, 0)).toBeNull();
    expect(levelProgress(50, xpForLevel(51))).toBeNull();
  });
});

test('an emoji of several parts stays one emoji, and other format characters still go', () => {
  const by = (instruction: string) => validateCardData('instruction_receipt', { instruction, summary: 's', turns: 1, costUsd: 0 }).instruction;
  expect(by('hi \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f\u200d\u{1f525}')).toBe('hi \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f\u200d\u{1f525}');
  expect(by('a\u200db\u202ec')).toBe('a b c');
  expect(by('a\u{e0041}b')).toBe('a b');
  expect(() => by('\u{e0041}\u{e0042}')).toThrow('empty');
});
