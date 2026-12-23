// Restock missing basic F2P tools (axe, pickaxe, small fishing net, hammer, tinderbox) from nearby shops
const MAX_MS = 10 * 60_000;
const deadline = Date.now() + MAX_MS;
const prot = typeof protections !== 'undefined' ? protections : undefined;
const isFleeing = () => Boolean(prot?.fleeing);
const startPlayer = sdk.getState()?.player;
if (!startPlayer) return helpers.fail('no player state');
const startLifeId = startPlayer.lifeId;

const TOOLS = [
  { key: 'axe', has: /(bronze|iron|steel|black|mithril|adamant|rune|dragon) axe$/i, place: 'bobs axes', npc: /bob/i, item: /^bronze axe$/i },
  { key: 'pickaxe', has: /pickaxe$/i, place: 'bobs axes', npc: /bob/i, item: /^bronze pickaxe$/i },
  { key: 'small fishing net', has: /small fishing net/i, place: 'gerrants', npc: /gerrant/i, item: /^small fishing net$/i },
  { key: 'hammer', has: /^hammer$/i, place: 'lumbridge general store', npc: /shop\s*keeper/i, item: /^hammer$/i },
  { key: 'tinderbox', has: /^tinderbox$/i, place: 'lumbridge general store', npc: /shop\s*keeper/i, item: /^tinderbox$/i },
];

const rawTools: unknown = typeof args !== 'undefined' ? args?.tools : undefined;
const wantedKeys = Array.isArray(rawTools)
  ? new Set(rawTools.filter((t): t is string => typeof t === 'string').map(t => t.trim().toLowerCase()))
  : typeof rawTools === 'string' && rawTools.trim()
    ? new Set(rawTools.split(',').map(t => t.trim().toLowerCase()).filter(Boolean))
    : null;

const knownKeys = new Set(TOOLS.map(t => t.key));
if (wantedKeys) {
  const unknown = [...wantedKeys].filter(k => !knownKeys.has(k));
  if (unknown.length > 0) {
    return helpers.fail(`unknown tool(s): ${unknown.join(', ')}; known: ${[...knownKeys].join(', ')}`);
  }
}

const missing = TOOLS.filter(t => (!wantedKeys || wantedKeys.has(t.key)) && !helpers.hasTool(sdk, t.has));
if (missing.length === 0) return 'all requested tools are already present';
if (!helpers.hasTool(sdk, /^coins$/i)) {
  return helpers.fail(`missing ${missing.map(m => m.key).join(', ')} and have no coins`);
}

const bought: string[] = [];
const failed: string[] = [];
// A run that bought nothing is no success.
const end = (text: string) => (bought.length > 0 ? text : helpers.fail(text));
for (const tool of missing) {
  if (Date.now() >= deadline || helpers.shouldWrapUp(20_000) || isFleeing()) break;
  if (!helpers.isAlive(sdk, startLifeId)) return end(`lost player state or died; bought ${bought.join(', ') || 'none'}`);
  if (sdk.getInventory().length >= 28) { failed.push(`${tool.key} (inventory full)`); break; }
  const wr = await helpers.safeWalkTo(bot, sdk, tool.place, { deadline, startLifeId, protections: prot });
  if (wr === 'dead') return end(`lost player state or died; bought ${bought.join(', ') || 'none'}`);
  if (wr !== 'ok') { failed.push(`${tool.key} (walk ${wr})`); continue; }
  const open = await bot.openShop(tool.npc);
  if (!open.success) { failed.push(`${tool.key} (shop: ${open.message ?? 'closed'})`); continue; }
  const buy = await bot.buyFromShop(tool.item, 1);
  await bot.closeShop();
  if (buy.success) bought.push(tool.key);
  else failed.push(`${tool.key} (${buy.message ?? 'buy failed'})`);
}
return end(`restocked [${bought.join(', ') || 'none'}]` + (failed.length > 0 ? `; failed [${failed.join(', ')}]` : ''));
