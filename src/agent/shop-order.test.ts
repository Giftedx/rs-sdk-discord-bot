import { expect, test } from 'bun:test';
import { sharedWorldData } from './world-data';
import { resolveOrder } from './shop-order';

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
