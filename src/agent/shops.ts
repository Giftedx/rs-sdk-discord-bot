import type { AgentDeps } from './types';

type State = NonNullable<ReturnType<NonNullable<AgentDeps['interactionState']>>>;
type Merchant = { name: string; id: number; x: number; z: number; title: string };
type Product = { name: string; id: number; ceiling: number; quantity?: number; stackable?: boolean };

// npc.pack, area_varrock and area_alkharid. The client's buyPrice assumes
// normal stock. Reserve the worst single-unit price at positive stock using
// shop.rs2 price_mod, including depleted thread (100 normal, 20 per thousand).
const needle = { name: 'Needle', id: 1733, ceiling: 1 };
const thread = { name: 'Thread', id: 1734, ceiling: 3, stackable: true };
const sellers = [
  { name: 'Fancy dress shop owner', id: 554, x: 3281, z: 3398, title: 'Fancy Clothes Store',
    products: [needle, thread] },
  { name: 'Dommik', id: 545, x: 3322, z: 3194, title: 'Dommiks Crafting Store.',
    products: [{ name: 'Chisel', id: 1755, ceiling: 1 }, needle, thread] },
  { name: 'Gem trader', id: 540, x: 3288, z: 3212, title: 'Gem Trader.',
    products: [{ name: 'Uncut sapphire', id: 1623, ceiling: 25 }, { name: 'Uncut emerald', id: 1621, ceiling: 50 }] },
];
const aubury = { name: 'Aubury', id: 553, x: 3253, z: 3402, title: "Aubury's Rune Shop." };

export type ShopStep = { merchant: Merchant } & (
  | { kind: 'approach' }
  | { kind: 'closeShop' }
  | { kind: 'trade'; basket: Product[]; cap: number }
  | { kind: 'buy'; product: Product; cap: number }
);

// Parse the whole request. Locations, item IDs and actions never come from
// model arguments. A destination hint cannot override the known shop tile.
export function shopSteps(text: string): ShopStep[] | null {
  const clauses = text.replace(/(\d+), (\d+)/g, '$1,$2').replace(/\((\d+,\d+)\)/g, '$1')
    .replace(/[.!]$/, '').split(/[.;] |,? (?:and )?then /);
  const first = clauses.shift()!;
  if (/^walk (?:to )?(?:inside|into) aubury's rune shop(?: in varrock)?(?: near 3253,3402)?$/.test(first)) {
    if (/^walk there normally and open (?:the )?door if needed$/.test(clauses[0] ?? '')) clauses.shift();
    if (!/^stop (?:close to|near) aubury(?: with a clear path to talk to him)?$/.test(clauses.shift() ?? '')) return null;
    if (clauses[0] === 'do not talk, trade, teleport or use items') clauses.shift();
    return clauses.length ? null : [{ kind: 'approach', merchant: aubury }];
  }
  const walk = /^walk to (?:the )?([a-z ]+?) near (\d+),(\d+)(?:,? open doors if needed)?$/.exec(first);
  if (!walk) return null;
  const merchant = sellers.find(m => m.name.toLowerCase() === walk[1] && m.x === Number(walk[2]) && m.z === Number(walk[3]));
  const buy = /^buy (?:exactly )?(.+?) from (?:that npc|them) for (?:at most|up to) ([1-9]\d{0,7}) (?:coins?|gp)(?: in total)?$/.exec(clauses.shift() ?? '');
  if (!merchant || !buy || !/^close the shop(?: and stop)?$/.test(clauses.shift() ?? '')) return null;
  if (clauses[0] === 'do not buy any clothing, use items, trade players or do anything else') clauses.shift();
  if (clauses.length) return null;
  const basket: Product[] = [];
  for (const part of buy[1]!.split(/, | and /)) {
    const product = merchant.products.find(p => part === '1 ' + p.name.toLowerCase());
    if (!product || basket.includes(product)) return null;
    basket.push(product);
  }
  const cap = Number(buy[2]);
  return [{ kind: 'approach', merchant }, { kind: 'trade', merchant, basket, cap },
    ...basket.map(product => ({ kind: 'buy' as const, merchant, product, cap })), { kind: 'closeShop', merchant }];
}

export function describeShop(s: ShopStep): string {
  if (s.kind === 'approach') return 'walk to ' + s.merchant.name + ' at (' + s.merchant.x + ', ' + s.merchant.z +
    ') opening doors if needed and check reachability without talking or trading';
  if (s.kind === 'trade') return 'open ' + s.merchant.title + ' (total limit ' + s.cap + ' coins)';
  if (s.kind === 'buy') return 'buy ' + (s.product.quantity ?? 1) + ' ' + s.product.name;
  return 'close the shop';
}

const cash = (s: State) => s.inventory.find(i => i.id === 995)?.count ?? 0;
const atShop = (s: State, m: Merchant) => s.player?.level === 0 && s.player.worldX === m.x && s.player.worldZ === m.z &&
  s.nearbyNpcs.filter(n => n.id === m.id && n.name === m.name && n.reachable === true && n.distance <= 3 &&
    n.optionsWithIndex.some(o => o.text === (m.id === aubury.id ? 'Talk-to' : 'Trade'))).length === 1;

export function shopReady(s: ShopStep, a: State, initialCoins: number): boolean {
  if (a.player?.level !== 0 || a.bank.isOpen || a.dialog.isOpen || !a.shop) return false;
  if (s.kind === 'approach') return !a.shop.isOpen && !a.interface?.isOpen;
  if (s.kind === 'trade') {
    const total = s.basket.reduce((n, p) => n + p.ceiling * (p.quantity ?? 1), 0);
    const needed = s.basket.reduce((n, p) => n + (p.stackable ? Number(!a.inventory.some(i => i.id === p.id)) : p.quantity ?? 1), 0);
    if (a.inventory.length + needed > 28) return false;
    return !a.shop.isOpen && atShop(a, s.merchant) && total <= Math.min(cash(a), s.cap);
  }
  if (!a.shop.isOpen || a.shop.title !== s.merchant.title) return false;
  if (s.kind !== 'buy') return true;
  const spent = initialCoins - cash(a);
  const max = s.product.ceiling * (s.product.quantity ?? 1);
  return spent >= 0 && spent + max <= s.cap && cash(a) >= max &&
    a.shop.shopItems.some(i => i.id === s.product.id && i.name === s.product.name &&
      i.count >= (s.product.quantity ?? 1) && i.buyPrice > 0 && i.buyPrice <= s.product.ceiling);
}

export function shopEvidence(s: ShopStep, a: State, b: State): boolean {
  if (!b.shop || b.dialog.isOpen || b.bank.isOpen) return false;
  if (s.kind === 'approach') return !b.shop.isOpen && !b.interface?.isOpen && atShop(b, s.merchant);
  if (s.kind === 'closeShop') return !b.shop.isOpen && !b.interface?.isOpen;
  if (!b.shop.isOpen || b.shop.title !== s.merchant.title) return false;
  if (s.kind === 'trade') return s.basket.every(p => b.shop.shopItems.some(i => i.id === p.id && i.name === p.name &&
    i.count >= (p.quantity ?? 1) && i.buyPrice > 0 && i.buyPrice <= p.ceiling));
  const paid = cash(a) - cash(b);
  const quantity = s.product.quantity ?? 1;
  return paid >= quantity && paid <= quantity * s.product.ceiling;
}

export const shopCode = `
const s = sdk.getState();
const m = args.merchant;
if (!s?.player || s.player.isDead || s.player.combat?.inCombat || s.player.level !== 0 ||
    s.bank.isOpen || s.dialog.isOpen) return helpers.fail("Unsafe shop interaction");
if (args.kind === 'approach') {
  if (s.shop.isOpen || s.interface?.isOpen) return helpers.fail("Interface already open");
  const walk = await helpers.safeWalkTo(bot, sdk, { x: m.x, z: m.z }, {
    tolerance: 0, crossings: false, stopOnCombat: true, startLifeId: s.player.lifeId, protections
  });
  if (walk !== 'ok') return helpers.fail("Shop walk failed");
} else if (args.kind === 'trade') {
  const npcs = s.nearbyNpcs.filter(n => n.id === m.id && n.name === m.name && n.distance <= 3 && n.reachable === true);
  const npc = npcs[0];
  const trade = npc?.optionsWithIndex.find(o => o.text === 'Trade');
  if (s.shop.isOpen || s.player.worldX !== m.x || s.player.worldZ !== m.z || npcs.length !== 1 || !trade ||
      !(await sdk.sendInteractNpc(npc.index, trade.opIndex)).success) return helpers.fail("Seller unavailable");
  await sdk.waitForCondition(s => s.shop.isOpen, 8000);
  const shop = sdk.getState().shop;
  if (shop.title !== m.title || !args.basket.every(p => shop.shopItems.some(i => i.id === p.id &&
      i.name === p.name && i.count >= (p.quantity ?? 1) && i.buyPrice > 0 && i.buyPrice <= p.ceiling))) {
    await bot.closeShop();
    return helpers.fail("Requested stock unavailable");
  }
} else {
  if (!s.shop.isOpen || s.shop.title !== m.title) return helpers.fail("Unexpected shop");
  if (args.kind === 'buy') {
    const p = args.product;
    const item = s.shop.shopItems.find(i => i.id === p.id && i.name === p.name);
    const quantity = p.quantity ?? 1;
    if (!item || item.count < quantity || !(item.buyPrice > 0 && item.buyPrice <= p.ceiling) ||
        !(await bot.buyFromShop(item, quantity)).success) {
      await bot.closeShop();
      return helpers.fail("Purchase not confirmed");
    }
  } else if (!(await bot.closeShop()).success) return helpers.fail("Shop closure failed");
}
await sdk.waitForTicks(3);
const safety = protections.status();
if (safety.eats || safety.flees) return helpers.fail("Account protection intervened");
return "Shop step complete";`;
