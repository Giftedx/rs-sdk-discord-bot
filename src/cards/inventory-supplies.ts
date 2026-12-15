import { objectIds, readContent } from './game-content';
import type { InventoryCard } from './schema';

const magic = 'scripts/skill_magic/configs/';

function foodTable(ids: ReadonlyMap<string, number>) {
  const hp = new Map<string, number>();
  const rows = readContent('scripts/player/configs/consumption/consume_normal.dbrow');
  for (const block of rows.split(/^\[/m)) {
    const heal = Number(block.match(/^data=stat_heal,hitpoints,(\d+),0$/m)?.[1]);
    if (!heal || !/^data=consume_sound,eat$/m.test(block)) continue;
    for (const [, name] of block.matchAll(/^data=consumable,([\w+]+)$/gm)) hp.set(name, heal);
  }

  // Only count another bite if it is also a food with the same fixed heal.
  const next = new Map<string, string>();
  for (const group of ['cakes', 'pies', 'pizza']) {
    const path = 'scripts/skill_cooking/configs/cooking_inv/configs/' + group + '/' + group + '.obj';
    const source = readContent(path);
    if (!source) return new Map<number, Food>();
    for (const block of source.split(/^\[/m)) {
      const stage = block.match(/^param=next_obj_stage,(\w+)$/m)?.[1];
      if (stage) next.set(block.split(']')[0], stage);
    }
  }
  const food = new Map<number, Food>();
  for (const [name, heal] of hp) {
    const id = ids.get(name);
    if (id === undefined) continue;
    const stages = new Set([name]);
    let stage = next.get(name);
    while (stage && hp.get(stage) === heal && !stages.has(stage)) {
      stages.add(stage);
      stage = next.get(stage);
    }
    food.set(id, { heal, bites: stages.size });
  }
  return food;
}

interface Food { heal: number; bites: number }
interface Teleport {
  name: string; level: number; symbol: string; requirement: string;
  runes: { id: number; amount: number }[];
}

function catalog() {
  const ids = objectIds();
  const staffs = new Map<number, { runes: Set<number>; members: boolean }>();
  for (const block of readContent(magic + 'magic_staff.dbrow').split(/^\[/m)) {
    const rune = ids.get(block.match(/^data=rune,(\w+)$/m)?.[1] ?? '');
    if (rune === undefined) continue;
    for (const [, staff] of block.matchAll(/^data=staff,(\w+)$/gm)) {
      const id = ids.get(staff);
      if (id === undefined) continue;
      // In this revision only the four plain elemental staves work on free worlds.
      if (!staffs.has(id)) staffs.set(id, { runes: new Set(), members: !staff.startsWith('staff_of_') });
      staffs.get(id)!.runes.add(rune);
    }
  }

  // The server also tests quest variables in skill_magic/scripts/spells/teleport.rs2.
  // A recorded completion cannot prove that the player has read the scroll.
  const gates: Record<string, string> = {
    varrock: '', lumbridge: '', falador: '', camelot: '',
    ardougne: 'Plague City + scroll', watchtower: 'Watchtower + scroll', trollheim: "Eadgar's Ruse",
  };
  const teleports: Teleport[] = [];
  for (const block of readContent(magic + 'magic_spells.dbrow').split(/^\[/m)) {
    const key = block.match(/^data=spell,\^([a-z]+)_teleport$/m)?.[1];
    const level = Number(block.match(/^data=levelrequired,(\d+)$/m)?.[1]);
    const recipe = block.match(/^data=runesrequired,([\w,]+)$/m)?.[1].split(',');
    if (!key || !Object.hasOwn(gates, key) || !level || recipe?.length !== 6) continue;
    const runes: Teleport['runes'] = [];
    for (let i = 0; i < recipe.length; i += 2) {
      if (recipe[i] === 'null' && recipe[i + 1] === 'null') continue;
      const id = ids.get(recipe[i]), amount = Number(recipe[i + 1]);
      if (id === undefined || !Number.isInteger(amount) || amount <= 0) { runes.length = 0; break; }
      runes.push({ id, amount });
    }
    if (!runes.length) continue;
    const members = /^data=members,true$/m.test(block);
    teleports.push({ name: key[0].toUpperCase() + key.slice(1), level, symbol: 'spell:' + level + ':' + key + '_teleport',
      requirement: [members ? 'Members' : '', gates[key]].filter(Boolean).join(' · '), runes });
  }
  return { food: foodTable(ids), staffs, teleports };
}

let cached: ReturnType<typeof catalog> | undefined;

export function inventorySupplies(bag: InventoryCard) {
  const { food, staffs, teleports } = cached ??= catalog();
  const counts = new Map<number, number>();
  const meals: Record<number, Food> = {};
  let healing = 0, bites = 0;
  for (const { id, count } of bag.items) {
    if (id === undefined) continue;
    counts.set(id, (counts.get(id) ?? 0) + count);
    const meal = food.get(id);
    if (!meal) continue;
    meals[id] = meal;
    bites += meal.bites * count;
    healing += meal.heal * meal.bites * count;
  }
  const staff = bag.rightHandId === undefined ? undefined : staffs.get(bag.rightHandId);
  let staffId: number | undefined;
  const routes = [];
  for (const { level, runes, name, symbol, requirement } of teleports) {
    if (bag.magic === undefined || bag.magic < level) continue;
    // Each destination is an alternative drawing on the same rune stacks.
    const needed = runes.filter(r => !staff?.runes.has(r.id));
    const casts = Math.min(...needed.map(r => Math.floor((counts.get(r.id) ?? 0) / r.amount)));
    if (!Number.isFinite(casts) || casts <= 0) continue;
    if (needed.length < runes.length) staffId = bag.rightHandId;
    routes.push({ name, symbol, casts, requirement });
  }
  return { meals, bites, healing, routes, staffId, membersStaff: staffId !== undefined && staff?.members };
}
