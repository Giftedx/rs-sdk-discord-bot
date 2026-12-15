import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { inventorySupplies } from './inventory-supplies';
import { SPELL_CELLS } from './skill-unlocks';
import { validateCardData } from './schema';

const vendorTest = test.skipIf(!existsSync(new URL('../../vendor/rs-sdk/server/content/pack/obj.pack', import.meta.url)));
const item = (id: number, count = 1) => ({ id, count, name: 'Swordfish' });
function supplies(items: ReturnType<typeof item>[], magic?: number, rightHandId?: number) {
  return inventorySupplies(validateCardData('inventory', {
    items: items.map((x, slot) => ({ ...x, slot })), magic, rightHandId,
  }));
}

vendorTest('fixed healing uses item IDs and remaining portions, excluding raw, noted and variable foods', () => {
  const bag = supplies([item(373), item(373), item(371), item(374), item(1971), item(1891), item(1893), item(1895), item(2289)]);
  expect(bag.bites).toBe(10);
  expect(bag.healing).toBe(2 * 14 + 6 * 4 + 2 * 5);
  expect(Object.keys(bag.meals)).toEqual(['373', '1891', '1893', '1895', '2289']);
  expect(bag.meals[1893]).toEqual({ heal: 4, bites: 2 });
  expect(supplies([item(995)]).healing).toBe(0);
});

vendorTest('each teleport uses the limiting stack, shares runes and keeps the real spell and quest requirements', () => {
  const runes = [item(556, 18), item(554, 6), item(555, 4), item(557, 8), item(563, 10)];
  const { routes } = supplies(runes, 61);
  expect(routes.map(r => [r.name, r.casts, SPELL_CELLS[r.symbol]?.index])).toEqual([
    ['Varrock', 6, 12], ['Lumbridge', 6, 15], ['Falador', 4, 18], ['Camelot', 3, 22],
    ['Ardougne', 2, 39], ['Watchtower', 4, 40], ['Trollheim', 3, 4],
  ]);
  expect(routes.map(r => r.requirement)).toEqual([
    '', '', '', 'Members', 'Members · Plague City + scroll', 'Members · Watchtower + scroll', "Members · Eadgar's Ruse",
  ]);
  expect(supplies(runes).routes).toHaveLength(0);
  expect(supplies(runes, 24).routes).toHaveLength(0);
  expect(supplies(runes, 25).routes).toHaveLength(1);
  expect(supplies(runes.slice(0, -1), 99).routes).toHaveLength(0);
});

vendorTest('only worn staves supply runes and a lava staff supplies both elements', () => {
  const law = item(563, 5);
  expect(supplies([law, item(1381)], 45).routes).toHaveLength(0);
  const air = supplies([law], 45, 1381);
  expect(air.routes.map(r => r.casts)).toEqual([5]);
  expect(air.staffId).toBe(1381);
  expect(air.membersStaff).toBe(false);
  const lava = supplies([law, item(556, 3)], 61, 3054);
  expect(lava.routes.map(r => [r.name, r.casts])).toEqual([['Varrock', 1], ['Lumbridge', 1], ['Watchtower', 2], ['Trollheim', 2]]);
  expect(lava.membersStaff).toBe(true);
  expect(supplies([law], 24, 3054).staffId).toBeUndefined();
});
