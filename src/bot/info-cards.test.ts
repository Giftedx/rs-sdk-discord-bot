import { describe, expect, test } from 'bun:test';
import { CardDataError, cardIconIds, validateCardData } from '../cards/schema';
import {
  ago, bankData, bankSeen, bankText, equipmentData, equipmentText, geData, geSeen, inventoryData, inventoryText, nearbyData, nearbyText, npcOpponent, pickInfoCard, prayerData, prayerText, shopData, shopSeen, shopText,
  showCardKind, skillsData, skillsText, slayerLine, tradeData, tradeSeen, tradeText, type InfoState,
} from './info-cards';

const state = (over: Partial<InfoState> = {}): InfoState => ({
  player: { combatLevel: 21 },
  skills: [{ name: 'Attack', level: 5, baseLevel: 5 }, { name: 'Hitpoints', level: 7, baseLevel: 12 }],
  inventory: [{ slot: 0, id: 1351, name: 'Bronze axe', count: 1 }, { slot: 27, id: 995, name: 'Coins', count: 120 }],
  equipment: [{ slot: 3, id: 1353, name: 'Steel axe', count: 1 }, { slot: 13, id: 882, name: 'Bronze arrow', count: 150 }, { slot: 6, id: 1, name: 'Arms', count: 1 }],
  ...over,
});

describe('showCardKind', () => {
  test('a show request gets its card', () => {
    expect(showCardKind('show bank')).toBe('bank');
    expect(showCardKind('Show me the bank')).toBe('bank');
    expect(showCardKind('check your inventory')).toBe('inventory');
    expect(showCardKind("what's in the bank")).toBe('bank');
    expect(showCardKind('please show your stats')).toBe('skills');
    expect(showCardKind('open the bank')).toBe('bank');
    expect(showCardKind('show me where you are')).toBe('frame');
  });

  test('other instructions get no card', () => {
    expect(showCardKind('buy a weapon')).toBeNull();
    expect(showCardKind('go to the bank and deposit everything')).toBeNull();
    expect(showCardKind('train your skills')).toBeNull();
  });
});

describe('pickInfoCard', () => {
  test('picks the card that the question asks for', () => {
    expect(pickInfoCard("what's in the bank?")).toBe('bank');
    expect(pickInfoCard('what are you wearing')).toBe('equipment');
    expect(pickInfoCard('what gear do we have equipped')).toBe('equipment');
    expect(pickInfoCard('what is in your inventory')).toBe('inventory');
    expect(pickInfoCard('show me your stats')).toBe('skills');
    expect(pickInfoCard('any GE offers done?')).toBe('ge');
    expect(pickInfoCard('how is the grand exchange going')).toBe('ge');
    expect(pickInfoCard('where are you?')).toBe('frame');
    expect(pickInfoCard('what do you see right now')).toBe('frame');
    expect(pickInfoCard('how much xp today')).toBe('xp_chart');
    expect(pickInfoCard('give me a progress recap')).toBe('xp_chart');
    expect(pickInfoCard('what is your woodcutting level?')).toBe('skills');
    expect(pickInfoCard('how much gp do you have?')).toBe('inventory');
    expect(pickInfoCard('what axe are you using')).toBe('equipment');
    expect(pickInfoCard('check what quests you have completed already')).toBe('quests');
    expect(pickInfoCard('how many quest points do we have?')).toBe('quests');
    expect(pickInfoCard('what is our qp?')).toBe('quests');
  });

  test('picks nothing for other questions, and does not match inside words', () => {
    expect(pickInfoCard('how does smithing work in general?')).toBe('skills');
    expect(pickInfoCard('how do minigames work?')).toBeNull();
    expect(pickInfoCard('are you in a general area')).toBeNull();
    expect(pickInfoCard('are the bankers nice')).toBeNull();
  });
});

test('slayerLine says when the count was seen, and that a finished task is no task', () => {
  const now = 10 * 3_600_000;
  expect(slayerLine(null, now)).toBeNull();
  expect(slayerLine({ time: 0, value: null }, now)).toBeNull();
  expect(slayerLine({ time: now - 7_200_000, value: { name: 'Bats', left: 20 } }, now))
    .toBe('Slayer task: Bats, 20 to kill when the game last said it, 2 hours ago. The enchanted gem tells how many are left now.');
  expect(slayerLine({ time: now - 300_000, value: { name: 'Bats', left: 0 } }, now))
    .toBe('Slayer task: none. The last one (Bats) was finished 5 minutes ago.');
  expect(slayerLine({ time: now - 300_000, value: { name: '', left: 0 } }, now)).toContain('The last one was finished');
});

describe('the words of a card', () => {
  test('say what the card shows, for the picture description and the facts of an answer', () => {
    const s = state({
      skills: [{ name: 'Attack', level: 5, baseLevel: 5, experience: 1_234 }, { name: 'Hitpoints', level: 7, baseLevel: 12 }],
      combatStyle: { currentStyle: 0, known: true, styles: [{ index: 0, name: 'Chop', type: 'Accurate' }] },
      player: { combatLevel: 21, hp: 7, maxHp: 12 },
      prayers: { prayerPoints: 3, prayerLevel: 5, activePrayers: [true] },
      nearbyNpcs: [{ name: 'Banker', combatLevel: 0, healthPercent: null, distance: 1, options: ['Bank'], x: 3200, z: 3201 }, { name: 'Goblin', combatLevel: 2, healthPercent: 40, distance: 3 }],
      nearbyPlayers: [{ name: 'Sam', combatLevel: 9, distance: 0 }],
      groundItems: [{ id: 526, name: 'Bones', count: 2, distance: 4 }],
    });
    expect(equipmentText(equipmentData(s))).toBe('Worn: Steel axe (weapon), Bronze arrow x150 (ammunition). Combat style: Accurate (Chop). Combat level 21.');
    expect(inventoryText(inventoryData(s))).toBe('Inventory, 2 of 28 slots: Bronze axe, Coins x120. Health 7 of 12.');
    expect(skillsText(skillsData(s))).toBe('Skills: Attack 5 (1,234 XP); Hitpoints 12, now 7. Total level 17. Combat level 21.');
    expect(prayerText(prayerData(s)!)).toBe('Prayer points: 3 of 5. Active: Thick Skin. Our level allows: Thick Skin, Burst of Strength. Next: Clarity of Thought at level 7.');
    expect(nearbyText(nearbyData(s).data)).toBe('Characters near us: Banker (1 tile away, Bank), Goblin (level 2, 3 tiles away, 40% HP). Other players: Sam (level 9, right here). On the ground: Bones x2 (4 tiles away).');
    expect(shopText({ title: 'Bob\'s Axes', seen: 'just now', items: [{ name: 'Bronze axe', count: 10, price: 16 }, { name: 'Steel axe', count: 0, price: 200 }] }))
      .toBe('Bob\'s Axes, seen just now. For sale: Bronze axe (10 in stock, 16 gp), Steel axe (sold out, 200 gp).');
    expect(tradeText({ partner: 'Sam', seen: '2 minutes ago', screen: 'confirm', mine: [{ name: 'Logs', count: 27 }], theirs: [], myAccepted: true, theirAccepted: false }))
      .toBe('Trade with Sam, second screen, seen 2 minutes ago. We give: Logs x27. Sam gives: nothing. We accepted.');
  });

  test('say plainly that there is nothing', () => {
    expect(equipmentText({ worn: [] })).toBe('Worn: nothing.');
    expect(inventoryText({ items: [] })).toBe('Inventory, 0 of 28 slots: nothing.');
    expect(nearbyText({ area: 'Lumbridge', npcs: [], players: [], items: [] } as never)).toBe('Characters near us: none. Other players: none. On the ground: nothing.');
  });
});

describe('card data from the state', () => {
  test('equipment maps the wear positions and skips slots that the screen does not show', () => {
    const e = equipmentData(state({ combatStyle: { currentStyle: 1, known: true, styles: [{ index: 0, name: 'Chop', type: 'Accurate' }, { index: 1, name: 'Hack', type: 'Aggressive' }] } }));
    expect(e.worn).toEqual([{ slot: 'weapon', id: 1353, name: 'Steel axe', count: 1 }, { slot: 'ammo', id: 882, name: 'Bronze arrow', count: 150 }]);
    expect(e.combatLevel).toBe(21);
    expect(e.style).toBe('Aggressive (Hack)');
    expect(() => validateCardData('equipment', e)).not.toThrow();
  });

  test('equipment has no style when the combat tab is unknown', () => {
    expect(equipmentData(state({ combatStyle: { currentStyle: 0, known: false, styles: [] } })).style).toBeUndefined();
  });

  test('inventory keeps the slots; skills keep the current and the real level', () => {
    const inv = inventoryData(state());
    expect(inv.items.map(i => i.slot)).toEqual([0, 27]);
    expect(() => validateCardData('inventory', inv)).not.toThrow();
    const sk = skillsData(state());
    expect(sk.skills[1]).toEqual({ name: 'Hitpoints', level: 7, base: 12 });
    expect(() => validateCardData('skills', sk)).not.toThrow();
  });

  test('inventory uses current HP and Magic and only the equipped right hand from the same snapshot', () => {
    const data = inventoryData(state({
      player: { combatLevel: 21, hp: 14, maxHp: 12 },
      skills: [{ name: 'Magic', level: 24, baseLevel: 25 }],
      equipment: [{ slot: 5, id: 123, name: 'Shield', count: 1 }, { slot: 3, id: 1381, name: 'Staff of air', count: 1 }],
    }));
    expect(validateCardData('inventory', { ...data, supplies: { healing: 999 } })).toEqual({
      items: data.items, health: { hp: 14, maxHp: 12 }, magic: 24, rightHandId: 1381,
    });
    expect(validateCardData('inventory', { items: [] })).toEqual({ items: [] });
    for (const invalid of [{ magic: -1 }, { rightHandId: 1.5 }, { health: { hp: 10, maxHp: 0 } }]) {
      expect(() => validateCardData('inventory', { items: [], ...invalid })).toThrow(CardDataError);
    }
  });

  test('skill progress follows base XP through boosts, drains, missing data and level 99', () => {
    const payload = skillsData(state({ skills: [
      { name: 'Fishing', level: 4, baseLevel: 1, experience: 79 },
      { name: 'Mining', level: 1, baseLevel: 2, experience: 80 },
      { name: 'Magic', level: 99, baseLevel: 99, experience: 13_034_431 },
      { name: 'Cooking', level: 10, baseLevel: 10, experience: 2 },
      { name: 'Woodcutting', level: 1, baseLevel: 1, experience: NaN },
    ] }));
    const card = validateCardData('skills', payload);
    expect(card.skills.map(s => s.progress)).toEqual([
      { toNext: 1, pct: 98 }, { toNext: 87, pct: 0 }, undefined, undefined, undefined,
    ]);
    expect(validateCardData('skills', card)).toEqual(card);
    expect(() => validateCardData('skills', { skills: [{ ...card.skills[0], xp: -1 }] })).toThrow(CardDataError);
  });

  test('the skills are the canonical named skills, without placeholders or repeated aliases', () => {
    const s = state({ player: { combatLevel: 21, hp: 3, maxHp: 10 }, skills:
      ['Slayer', 'Stat18', 'HP', 'Hitpoints', 'Runecrafting', 'Unknown'].map(name => ({ name, level: 1, baseLevel: 1 })) });
    const expected = ['Slayer', 'Hitpoints', 'Runecraft'];
    expect(skillsData(s).skills.map(k => k.name)).toEqual(expected);
  });

  test('the skills card includes Slayer only when the client names it', () => {
    const skills = [{ name: 'Attack', level: 56, baseLevel: 56 }, { name: 'Stat18', level: 1, baseLevel: 1 }, { name: 'Stat19', level: 1, baseLevel: 1 }, { name: 'Runecraft', level: 1, baseLevel: 1 }];
    expect(skillsData(state({ skills })).skills.map(k => k.name)).toEqual(['Attack', 'Runecraft']);
    skills[1]!.name = 'Slayer';
    expect(skillsData(state({ skills })).skills.map(k => k.name)).toEqual(['Attack', 'Slayer', 'Runecraft']);
  });

  test('the bank and the exchange are kept only while their window is open', () => {
    expect(bankSeen(state({ bank: { isOpen: false, items: [{ id: 1, name: 'Logs', count: 3 }] } }))).toBeNull();
    const items = Array.from({ length: 95 }, (_, i) => ({ id: i, name: `Item ${i}`, count: i + 1 }));
    const seen = bankSeen(state({ bank: { isOpen: true, items } }))!;
    expect(seen.items.length).toBe(95);
    const card = bankData(seen, 3 * 3_600_000);
    expect(card.items.length).toBe(88);
    expect(card.total).toBe(95);
    expect(card.seen).toBe('3 hours ago');
    expect(() => validateCardData('bank', card)).not.toThrow();
    expect(bankText(seen, 0)).toContain('Item 94 x95');

    expect(geSeen(state({ ge: null }))).toBeNull();
    const ge = geSeen(state({ ge: { isOpen: true, offers: [{ item: 1521, name: 'Oak logs', side: 'sell', quantity: 10, price: 22, filled: 99, state: 'open' }] } }))!;
    expect(ge.offers[0]!.filled).toBe(10);
    const slots = Array.from({ length: 12 }, () => ({ item: 1521, name: 'Oak logs', side: 'sell', quantity: 10, price: 22, filled: 1, state: 'open' }));
    const full = geSeen(state({ ge: { isOpen: true, offers: slots } } as never))!;
    expect(validateCardData('ge', geData(full, 60_000))).toMatchObject({ offers: { length: 12 } });
    expect(() => validateCardData('ge', geData(ge, 60_000))).not.toThrow();
  });

  test('ago', () => {
    expect(ago(10_000)).toBe('just now');
    expect(ago(60_000)).toBe('1 minute ago');
    expect(ago(59 * 60_000)).toBe('59 minutes ago');
    expect(ago(3_600_000)).toBe('1 hour ago');
    expect(ago(72 * 3_600_000)).toBe('3 days ago');
  });
});

describe('validateCardData for the account cards', () => {
  test('refuses a wear slot twice, an unknown slot, an inventory slot twice and a bad offer', () => {
    expect(() => validateCardData('equipment', { worn: [{ slot: 'head', name: 'a', count: 1 }, { slot: 'head', name: 'b', count: 1 }] })).toThrow(/twice/);
    expect(() => validateCardData('equipment', { worn: [{ slot: 'tail', name: 'a', count: 1 }] })).toThrow(CardDataError);
    expect(() => validateCardData('inventory', { items: [{ slot: 2, name: 'a', count: 1 }, { slot: 2, name: 'b', count: 1 }] })).toThrow(/twice/);
    expect(() => validateCardData('inventory', { items: [{ slot: 28, name: 'a', count: 1 }] })).toThrow(/range/);
    expect(() => validateCardData('bank', { seen: 'now', items: [{ name: 'a', count: 1 }], total: 0 })).toThrow(/total/);
    const offer = { name: 'Logs', side: 'buy', quantity: 5, price: 1, filled: 6, state: 'open' };
    expect(() => validateCardData('ge', { seen: 'now', offers: [offer] })).toThrow(/filled/);
    expect(() => validateCardData('ge', { seen: 'now', offers: [{ ...offer, filled: 1, side: 'swap' }] })).toThrow(/side/);
  });
});

describe('shop, prayer, nearby and trade cards', () => {
  test('the question picks them', () => {
    expect(pickInfoCard('what does the general store have')).toBe('shop');
    expect(pickInfoCard('what is in stock')).toBe('shop');
    expect(pickInfoCard('which prayers are on?')).toBe('prayer');
    expect(pickInfoCard('what monsters are nearby')).toBe('nearby');
    expect(pickInfoCard('anything on the ground?')).toBe('nearby');
    expect(pickInfoCard('how is the trade going')).toBe('trade');
    // The exchange comes first: "offers" is about the exchange, not a trade.
    expect(pickInfoCard('any trade offers on the ge')).toBe('ge');
    // A prayer level question gets the prayer card, not the skills card.
    expect(pickInfoCard('what prayer level are you')).toBe('prayer');
  });

  test('the shop is kept only while it is open, with the buy price', () => {
    expect(shopSeen(state({ shop: { isOpen: false, title: 'x', shopItems: [] } }))).toBeNull();
    const seen = shopSeen(state({ shop: { isOpen: true, title: "Bob's Brilliant Axes", shopItems: [{ id: 1351, name: 'Bronze axe', count: 0, buyPrice: 16 }] } }))!;
    expect(seen.items).toEqual([{ id: 1351, name: 'Bronze axe', count: 0, price: 16 }]);
    expect(() => validateCardData('shop', shopData(seen, 0))).not.toThrow();
  });

  test('prayer lists the 15 prayers with their levels and marks the active ones', () => {
    expect(prayerData(state())).toBeNull();
    const active = Array.from({ length: 15 }, (_, i) => i === 12);
    const p = prayerData(state({ prayers: { activePrayers: active, prayerPoints: 30, prayerLevel: 43 } }))!;
    expect(p.prayers.length).toBe(15);
    expect(p.prayers[0]).toEqual({ name: 'Thick Skin', level: 1, active: false });
    expect(p.prayers[12]).toEqual({ name: 'Protect from Magic', level: 37, active: true });
    expect(() => validateCardData('prayer', p)).not.toThrow();
  });

  test('nearby keeps the 8 nearest of each and the NPC health', () => {
    const npcs = Array.from({ length: 10 }, (_, i) => ({ name: `Npc ${i}`, combatLevel: 2, distance: 10 - i, healthPercent: i === 9 ? 50 : null }));
    const { data: n, markers } = nearbyData(state({ nearbyNpcs: npcs, nearbyPlayers: [], groundItems: [{ id: 526, name: 'Bones', count: 1, distance: 2.4 }] }));
    expect(markers).toEqual([]);
    expect(n.npcs.length).toBe(8);
    expect(n.npcs[0]).toEqual({ name: 'Npc 9', level: 2, distance: 1, hpPct: 50 });
    expect(n.items[0]).toEqual({ id: 526, name: 'Bones', count: 1, distance: 2 });
    expect(() => validateCardData('nearby', n)).not.toThrow();
  });

  test('NPC services come from live options, including different tools at identically named fishing spots', () => {
    const spot = { name: 'Fishing spot', combatLevel: 0, distance: 4, healthPercent: null };
    const { data } = nearbyData(state({ nearbyNpcs: [
      { ...spot, id: 331, options: ['Lure', 'Bait', 'hidden'] },
      { ...spot, id: 332, options: ['Net', 'Bait'] },
      { ...spot, id: 333, options: ['Cage', 'Harpoon'] },
      { ...spot, id: 334, options: ['Net', 'Harpoon'] },
      { ...spot, id: 494, name: 'Banker', options: ['Talk-to', 'Bank'] },
      { ...spot, id: 0, name: 'Hans', options: ['Talk-to'] },
      { ...spot, id: -1, options: ['Bait'] },
    ] }));
    const card = validateCardData('nearby', data);
    expect(card.npcs.map(n => n.tackle)).toEqual([[309, 307], [303, 307], [301, 311], [305, 311], undefined, undefined, undefined]);
    expect(cardIconIds('nearby', card)).toEqual([309, 307, 303, 301, 311, 305]);
    expect(card.npcs[4].service).toBe('Bank');
    expect(card.npcs[5].npcId).toBe(0);
    expect(card.npcs[6].npcId).toBeUndefined();
    expect(validateCardData('nearby', { ...card, npcs: [{ ...card.npcs[0], tackle: [111] }] }).npcs[0].tackle).toEqual([309, 307]);
    expect(() => validateCardData('nearby', { npcs: [{ ...card.npcs[0], npcId: '../x' }] })).toThrow(CardDataError);
  });

  test('opponents match the NPC slot, require current health and never use a player with the same index', () => {
    const combat = { inCombat: true, targetType: 'npc' as const, targetIndex: 7, lastDamageTick: 100 };
    const spider = { name: 'Jungle spider', id: 62, index: 7, inCombat: true, combatLevel: 44, distance: 3, healthPercent: 65, hp: 13 };
    expect(npcOpponent(combat, [{ ...spider, index: 62, healthPercent: 80 }, spider])).toEqual({
      name: 'Jungle spider', npcId: 62, level: 44, hpPct: 65,
    });
    expect(npcOpponent({ ...combat, targetType: 'player' }, [spider])).toBeUndefined();
    expect(npcOpponent({ ...combat, inCombat: false }, [spider])).toBeUndefined();
    for (const change of [{ index: 8 }, { healthPercent: null }, { inCombat: false }, { hp: 0 }, { id: -1 }]) {
      expect(npcOpponent(combat, [{ ...spider, ...change }])).toBeUndefined();
    }
  });

  test('only listed rows get dots, bearings point north up and raw coordinates stay off the card', () => {
    const npc = { name: 'Man', combatLevel: 2, distance: 3, x: 10, z: 13, healthPercent: null };
    const { data, markers } = nearbyData(state({
      player: { combatLevel: 20, worldX: 10, worldZ: 10 },
      nearbyNpcs: [{ ...npc, name: ' ' }, { ...npc, distance: 20, z: 30 }, npc,
        ...Array(7).fill({ ...npc, x: NaN })],
      nearbyPlayers: [{ name: 'Robin', combatLevel: 3, distance: 2, x: 12, z: 8 }],
      groundItems: [{ name: 'Coins', count: 1, id: 995, distance: 0, x: 10, z: 10 },
        { name: 'Logs', count: 1, id: 1511, distance: 2, x: 8, z: 10 }],
    }));
    expect(markers).toEqual([{ kind: 'npc', x: 10, z: 13 }, { kind: 'player', x: 12, z: 8 }, { kind: 'item', x: 8, z: 10 }]);
    expect(data.npcs[0].bearing).toBe(0);
    expect(data.players[0].bearing).toBe(135);
    expect(data.items.map(i => i.bearing)).toEqual([undefined, 270]);
    expect(validateCardData('nearby', data)).toEqual(data);
    expect(() => validateCardData('nearby', { ...data, players: [{ ...data.players[0], bearing: 360 }] })).toThrow(CardDataError);
  });

  test('the trade is kept only while it is open', () => {
    const t = { isOpen: true, screen: 'confirm' as const, partner: 'Zezima', myOffer: [{ id: 1521, name: 'Oak logs', count: 3 }], theirOffer: [], myAccepted: false, partnerAccepted: true };
    expect(tradeSeen(state({ trade: { ...t, isOpen: false } }))).toBeNull();
    const seen = tradeSeen(state({ trade: t }))!;
    expect(seen.screen).toBe('confirm');
    expect(seen.theirAccepted).toBe(true);
    expect(() => validateCardData('trade', tradeData(seen, 0))).not.toThrow();
  });

  test('geSeen, shopSeen, bankSeen, and tradeSeen sanitize bad IDs, invisible names, and overflowing numbers', () => {
    const ge = geSeen(state({
      ge: {
        isOpen: true,
        offers: [
          { item: -1, name: '   ', side: 'buy', quantity: 5, price: 10, filled: 0, state: 'open' },
          { item: 1_000_000, name: '\u200b', side: 'sell', quantity: 5, price: 10, filled: 0, state: 'open' },
          { item: -1, name: 'Twisted bow', side: 'buy', quantity: 3_000_000_000, price: 4_000_000_000, filled: 5_000_000_000, state: 'open' },
          { item: 1.5, name: 'Coins', side: 'sell', quantity: 0, price: -5, filled: -1, state: 'completed' },
        ],
      },
    }))!;
    expect(ge.offers).toEqual([
      { name: 'Twisted bow', side: 'buy', quantity: 2_147_483_647, price: 2_147_483_647, filled: 2_147_483_647, state: 'open' },
      { name: 'Coins', side: 'sell', quantity: 1, price: 0, filled: 0, state: 'completed' },
    ]);
    expect(() => validateCardData('ge', geData(ge, 0))).not.toThrow();

    const shop = shopSeen(state({
      shop: {
        isOpen: true,
        title: ' \u200b ',
        shopItems: [
          { id: -1, name: '   ', count: 1, buyPrice: 10 },
          { id: 1_000_000, name: '\u200b', count: 1, buyPrice: 10 },
          { id: -1, name: 'Rune platebody', count: 3_000_000_000, buyPrice: 5_000_000_000 },
          { id: 1351, name: 'Bronze axe', count: -3, buyPrice: -10 },
        ],
      },
    }))!;
    expect(shop.title).toBe('Shop');
    expect(shop.items).toEqual([
      { name: 'Rune platebody', count: 2_147_483_647, price: 2_147_483_647 },
      { id: 1351, name: 'Bronze axe', count: 0, price: 0 },
    ]);
    expect(() => validateCardData('shop', shopData(shop, 0))).not.toThrow();

    const bank = bankSeen(state({
      bank: {
        isOpen: true,
        items: [
          { id: 1, name: '   ', count: 5 },
          { id: 2, name: '\u200b', count: 5 },
          { id: -1, name: 'Shark', count: 3_000_000_000 },
        ],
      },
    }))!;
    expect(bank.items).toEqual([{ name: 'Shark', count: 2_147_483_647 }]);
    expect(() => validateCardData('bank', bankData(bank, 0))).not.toThrow();

    expect(tradeSeen(state({
      trade: { isOpen: true, screen: 'offer', partner: ' \u200b ', myOffer: [], theirOffer: [], myAccepted: false, partnerAccepted: false },
    }))).toBeNull();
    const trade = tradeSeen(state({
      trade: {
        isOpen: true,
        screen: 'offer',
        partner: 'Zezima',
        myOffer: [{ id: 1, name: '  ', count: 1 }, { id: -1, name: 'Logs', count: 3_000_000_000 }],
        theirOffer: [{ id: 2, name: '\u200b', count: 1 }, { id: 995, name: 'Coins', count: 100 }],
        myAccepted: false,
        partnerAccepted: false,
      },
    }))!;
    expect(trade.mine).toEqual([{ name: 'Logs', count: 2_147_483_647 }]);
    expect(trade.theirs).toEqual([{ id: 995, name: 'Coins', count: 100 }]);
    expect(() => validateCardData('trade', tradeData(trade, 0))).not.toThrow();
  });
});
