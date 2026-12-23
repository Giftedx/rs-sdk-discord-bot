import { expect, test } from 'bun:test';
import { sharedWorldData } from './world-data';
import { directShopping, resolveOrder } from './shop-order';

const shops = sharedWorldData();
const here = { x: 3253, z: 3420 };
const order = { seller: 'Varrock general store', totalCap: 15,
  items: [{ name: 'Pot', quantity: 2 }, { name: 'Jug', quantity: 1 }], leaveOpen: false };

test('resolves mixed quantities against one real merchant, its inventory and its map location', () => {
  const steps = resolveOrder(order, shops, here);
  expect(steps?.map(s => s.kind)).toEqual(['approach', 'trade', 'buy', 'buy', 'closeShop']);
  expect(steps?.[0]?.merchant.title).toBe('Varrock General Store');
  expect(steps?.[2]).toMatchObject({ product: { name: 'Pot', quantity: 2 } });
  expect(steps?.[3]).toMatchObject({ product: { name: 'Jug', quantity: 1 } });
  expect(resolveOrder({ ...order, leaveOpen: true }, shops, here)?.at(-1)?.kind).toBe('buy');
});

test('rejects invalid quantities, substituted sellers, missing lines and unachievable limits', () => {
  for (const change of [
    { items: [] }, { items: [{ name: 'pot', quantity: -1 }] }, { items: [{ name: 'pot', quantity: 1.5 }] },
    { items: [{ name: 'pot', quantity: 4 }] }, { items: [{ name: 'pot', quantity: 1 }, { name: 'POT', quantity: 1 }] },
    { items: [{ name: 'pot', quantity: 1, unitCap: 0 }] }, { items: [{ name: 'Uncut sapphire', quantity: 1 }] },
    { seller: 'Aubury' }, { area: 'Falador' }, { totalCap: 1 }, { totalCap: '20' }, { code: 'arbitrary' },
  ]) expect(resolveOrder({ ...order, ...change }, shops, here)).toBeNull();
});

test('derives matching NPC names, prices and stock beyond the original sellers', () => {
  const limited = { seller: 'Fancy dress shop owner', leaveOpen: false, totalCap: 25,
    items: [{ name: 'Thread', quantity: 3, unitCap: 2 }] };
  expect(resolveOrder(limited, shops, here)).toBeNull();
  limited.items[0]!.unitCap = 3;
  expect(resolveOrder(limited, shops, here)?.[2]).toMatchObject({ product: { ceiling: 3, quantity: 3 } });
  const steps = resolveOrder({ seller: 'Aubury', area: 'Varrock',
    items: [{ name: 'Air runes', quantity: 10 }], leaveOpen: false }, shops, here);
  expect(steps?.[0]).toMatchObject({ merchant: { name: 'Aubury', id: 553, x: 3253, z: 3402 } });
  expect(steps?.[2]).toMatchObject({ product: { id: 556, quantity: 10 } });
  expect(resolveOrder({ ...order, seller: undefined, area: 'Varrock' }, shops, here)?.[0]?.merchant.title)
    .toBe('Varrock General Store');
});

test('H5: directShopping excludes GE, follow-up skill verbs, and dungeon/upstairs phrases', () => {
  expect(directShopping('Buy a pot from Varrock general store')).toBe(true);
  for (const excluded of [
    'Buy a rune scimitar from the GE',
    'Buy iron ore from the grand exchange',
    'Buy a pickaxe and mine copper',
    'Buy an axe then chop oaks',
    'Buy feathers and fish trout',
    'Buy a hammer and smith daggers',
    'Buy bronze bars and smelt',
    'Buy food and kill goblins',
    'Buy runes and cast fire strike',
    'Buy runes and alch yew longbows',
    'Buy runes and teleport to Varrock',
    'Buy a tinderbox and burn logs',
    'Buy a spade in the dungeon',
    'Buy a rope in the cave cellar',
    'Buy a vial upstairs',
  ]) {
    expect(directShopping(excluded)).toBe(false);
  }
});

test('directShopping is false when the request needs more than a shop visit', () => {
  for (const request of [
    "Don't buy anything, just collect flax.", 'Walk to Varrock, do not buy anything', 'Buy a bronze axe then cut 20 logs', 'buy a tinderbox and light a fire',
    'buy arrows and shoot goblins', 'Buy a knife. Then make 5 arrow shafts', 'Earn enough money to buy a rune scimitar', 'How much does it cost to buy a rune platebody?',
    'buy a chisel to cut gems',
  ]) expect({ request, direct: directShopping(request) }).toEqual({ request, direct: false });
  for (const request of [
    'Buy 2 pots and 1 jug from the Varrock general store, then stop', 'Go to Varrock and buy a pot', 'Buy a pot and close the shop', 'Buy a pot. Do not spend more than 5 coins.',
    'Please buy 10 air runes from Aubury and leave the shop open',
  ]) expect({ request, direct: directShopping(request) }).toEqual({ request, direct: true });
});

test('H5: resolveOrder excludes shops on a different island', () => {
  // Karamja coordinates (2900, 3150) must not resolve to mainland Varrock General Store.
  expect(resolveOrder(order, shops, { x: 2900, z: 3150 })).toBeNull();
});
