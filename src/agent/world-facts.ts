// lookup_game_data kinds site, quest, skill and travel: answers from knowledge/world/*.json with their sources.
import { islandOf, nearestBank, nearestSites, tollGateBetween, type HelperSdk } from '../box/helpers';
import { sharedWorldData, type WorldData } from './world-data';
import {
  normalizeName,
  parseSiteQuery,
  questKey,
  questNames,
  resolvePlaceName,
  XP_RATE_NOTE,
  worldKnowledge,
  type WorldKnowledge,
  type WorldQuest,
} from '../shared/world-knowledge';

export type WorldFactKind = 'site' | 'quest' | 'skill' | 'travel';
export const WORLD_FACT_KINDS: readonly WorldFactKind[] = ['site', 'quest', 'skill', 'travel'];

const MAX_CHARS = 3_500;
const WORLD_SRC = 'knowledge/world (imported from rs-sdk-bot; world.json MIT (c) 2025 Lost City; rev-289 server content)';

const clip = (lines: string[]): string => {
  let out = '';
  for (const line of lines) {
    if (out.length + line.length + 1 > MAX_CHARS) return `${out}... (more; narrow the query)`;
    out += `${line}\n`;
  }
  return out.trimEnd();
};

const terms = (q: string): string[] =>
  normalizeName(q).split(' ').filter(w => w && !/^(the|a|an|for|of|to|in|at|how|do|i|get|what|level|where|is|quest|steps?|can)$/.test(w));
const hasAll = (text: string, words: string[]): boolean => {
  const t = normalizeName(text);
  return words.every(w => t.includes(w) || (w.length > 3 && w.endsWith('s') && t.includes(w.slice(0, -1))));
};

export interface FactPosition { x: number; z: number; level?: number }

function siteFacts(query: string, pos: FactPosition | undefined, wd?: WorldData): string {
  const from = pos ?? { x: 3222, z: 3218, level: 0 };
  const sdk = { getState: () => ({ player: { worldX: from.x, worldZ: from.z, level: from.level ?? 0 } }), getInventory: () => [] } as unknown as HelperSdk;
  const parsed = parseSiteQuery(query);
  const isBank = parsed.kind === 'bank' && !parsed.filter;
  const rows = nearestSites(sdk, query, { includeRestricted: true, allowWilderness: true, anyIsland: true, limit: 5 });
  const head = [
    `Nearest ${query.trim() || 'sites'} from ${pos ? `the player (${from.x}, ${from.z})` : 'Lumbridge (3222, 3218; player position unknown)'}, by estimated path. Walk to the stand tile.`,
    `Source: ${WORLD_SRC}, ${parsed.kind === null || parsed.kind === 'npc' ? 'npcs.json spawns (or sites.json)' : 'sites.json'}.`,
  ];
  if (rows.length === 0) {
    if (parsed.kind === null || parsed.kind === 'npc') {
      const spawns = (wd ?? sharedWorldData()).npcSpawns?.(query, from);
      if (spawns?.length) return clip(['Source: SDK .jm2 NPC spawns (x,z,floor). Distances are straight-line estimates. Check access and avoid Wilderness.', ...spawns]);
    }
    return [...head, `No site matches "${query}". Kinds: bank, fishing, tree, rock, range, furnace, anvil, shop, altar, spinning wheel, tanner, pickpocket, stall, water, sand pit, flax, pottery oven/wheel, rc altar, ruins, agility, or an NPC name. Add a filter word: "fishing shark", "willow trees", "iron rocks".`].join('\n');
  }
  const island = islandOf(from.x, from.z);
  const lines = rows.map(s => {
    const parts = [
      `- ${s.name}`,
      `stand (${s.x}, ${s.z}${s.p ? `, floor ${s.p}` : ''})`,
      `${Math.round(s.cost)} tiles by path`,
      s.f2p ? 'f2p' : 'members',
    ];
    if (s.kind === 'npc') parts.splice(1, 0, s.area);
    if (s.wild > 0) parts.push(`WILDERNESS lvl ${s.wild}`);
    if (islandOf(s.x, s.z) !== island) parts.push(`on ${islandOf(s.x, s.z)} (needs a boat)`);
    if (tollGateBetween(from, s)) parts.push('past the Al Kharid toll gate (10 coins)');
    if (s.req) parts.push(`needs ${s.req.map(alt => alt.join(' + ')).join(' or ')}`);
    if (s.fish) parts.push(`fish: ${s.fish.map(m => `${m.op} [${m.tool.join('/')}${m.bait ? ` + ${m.bait.join('/')}` : ''}] ${m.catches.map(([i, l]) => `${i} ${l}`).join(', ')}`).join('; ')}`);
    else if (s.kind !== 'npc' && s.kind !== 'bank') parts.push(Object.entries(s.what).map(([k, n]) => `${k} x${n}`).join(', '));
    return parts.join(' | ');
  });
  const tail: string[] = [];
  if (isBank && pos) {
    const poor = nearestBank(sdk);
    const paid = nearestBank(sdk, { tollWaived: true });
    if (poor) {
      const alt = paid && paid.id !== poor.id ? `; with 10+ coins (or Prince Ali Rescue) it is ${paid.name} (${paid.x}, ${paid.z}) through the toll gate` : '';
      tail.push(`helpers.nearestBank (used by ensureBank and 'nearest bank') picks ${poor.name} (${poor.x}, ${poor.z}) without coins${alt}.`);
    }
  }
  return clip([...head, ...lines, ...tail]);
}

// The words around a quest name in a request: "how do I start Dragon Slayer", "Dragon Slayer requirements".
const QUEST_TALK = /^(start|begin|do|does|did|complete|finish|requirements?|reqs?|need|needed|and|with|give|gives|rewards?|walkthrough|guide|help|me|us|we|our)$/;
const questTerms = (query: string): string[] => terms(questKey(query)).filter(w => !QUEST_TALK.test(w));
const questMatches = (q: WorldQuest, words: string[]): boolean =>
  hasAll(`${questNames(q).map(questKey).join(' ')} ${q.id} ${q.varp}`, words);

function formatQuestFacts(hits: readonly WorldQuest[]): string {
  const lines: string[] = [`Source: ${WORLD_SRC}, quests.json (varps and rewards from the server scripts, steps from rs-sdk-bot routes). ${XP_RATE_NOTE}`];
  for (const q of hits.slice(0, 3)) {
    lines.push(`## ${q.name}${q.alias ? ` (${q.alias})` : ''}: ${q.qp} QP${q.xp.length ? `, ${q.xp.map(x => `${x.xp} ${x.skill} XP`).join(', ')}` : ''}; varp ${q.varp} = ${q.complete} when complete (${q.src})`);
    const h = q.hints;
    if (!h) {
      lines.push('No step hints; search_knowledge has the wiki page.');
      continue;
    }
    for (const s of h.summary.filter(Boolean)) lines.push(s);
    for (const s of h.steps) lines.push(`- ${s}`);
    const tiles = Object.entries(h.tiles);
    if (tiles.length) lines.push(`Tiles: ${tiles.map(([k, [x, z]]) => `${k} (${x}, ${z})`).join(', ')}`);
    if (h.itemIds) lines.push(`Item ids: ${Object.entries(h.itemIds).map(([k, ids]) => `${k} ${ids.join('/')}`).join(', ')}`);
    lines.push(`(from ${h.file})`);
  }
  return clip(lines);
}

/** Returns formatted quest facts only when 1–2 quests match `query` (avoids hijacking broad lookups). */
export function matchQuestFacts(query: string, wk: WorldKnowledge = worldKnowledge()): string | null {
  const words = questTerms(query);
  if (words.length === 0) return null;
  const hits = wk.quests().filter(q => questMatches(q, words));
  if (hits.length === 0 || hits.length > 2) return null;
  return formatQuestFacts(hits);
}

function questFacts(query: string, wk: WorldKnowledge): string {
  const words = questTerms(query);
  const quests = wk.quests();
  const hits = words.length ? quests.filter(q => questMatches(q, words)) : [];
  if (hits.length === 0) {
    return `No quest matches "${query}". Quests: ${quests.map(q => q.name).join(', ')}.`;
  }
  return formatQuestFacts(hits);
}

function skillFacts(query: string, wk: WorldKnowledge): string {
  let words = terms(query);
  const find = () => wk.skills().filter(a => hasAll(`${a.skill} ${a.in.join(' ')} ${a.out.join(' ')} ${(a.at ?? []).join(' ')} ${(a.tool ?? []).join(' ')} ${a.spot ?? ''}`, words));
  let hits = find();
  if (hits.length === 0) {
    // A verb is not in the data: "smelt steel bar", "burn oak logs".
    const verbs: Record<string, string> = { smelt: 'smithing', smith: 'smithing', burn: 'firemaking', light: 'firemaking', chop: 'woodcutting', cut: '', make: '', craft: 'crafting', cook: 'cooking', fletch: 'fletching', catch: 'fishing', mix: 'herblore', brew: 'herblore', need: '' };
    words = words.map(w => (Object.hasOwn(verbs, w) ? verbs[w]! : w)).filter(Boolean);
    hits = find();
  }
  if (words.length === 0 || hits.length === 0) {
    return `No skill action matches "${query}". Try an item ("shark", "burnt meat", "steel bar") or a skill name.`;
  }
  const lines = [`Source: ${WORLD_SRC}, skills.json (skill dbtables; level and XP per action). Fishing rows give the spot option and tool. ${XP_RATE_NOTE}`];
  for (const a of hits.slice(0, 20)) {
    const what = `${a.in.length ? `${a.in.join(' + ')} -> ` : ''}${a.out.join(', ')}`;
    const extra = [a.tool?.length ? `tool ${a.tool.join('/')}` : '', a.spot ? `spot ${a.spot}` : '', a.at?.length ? `at ${a.at.slice(0, 3).join(', ')}` : ''].filter(Boolean).join('; ');
    lines.push(`- ${a.skill} ${a.level}: ${what}${a.xp !== null ? `, ${a.xp} XP` : ''}${extra ? ` (${extra})` : ''} [${a.src}]`);
  }
  if (hits.length > 20) lines.push(`(${hits.length - 20} more rows)`);
  return clip(lines);
}

function travelFacts(query: string, wk: WorldKnowledge): string {
  const words = terms(query);
  const trips = wk.travel().filter(t => hasAll(`${t.kind} ${t.to} ${t.npc ?? ''} ${t.id}`, words));
  const crossings = wk.crossings().filter(c => hasAll(`${c.label} ${c.locName} ${c.item?.item ?? ''} gate crossing toll`, words));
  if (words.length === 0 || (trips.length === 0 && crossings.length === 0)) {
    const dests = [...new Set(wk.travel().map(t => t.to))].slice(0, 40);
    return `No trip matches "${query}". Destinations: ${dests.join('; ')}.`;
  }
  const lines = [`Source: ${WORLD_SRC}, travel.json and crossings.json (boats, carts, tolls, gliders from the server scripts). In a job: helpers.sail(bot, sdk, 'karamja') for boats; helpers.safeWalkTo pays the Al Kharid toll by itself.`];
  for (const t of trips.slice(0, 8)) {
    const from = t.from.map(f => `(${f.x}, ${f.z}${f.p ? `, floor ${f.p}` : ''})`).join(' or ');
    const parts = [
      `- ${t.kind}: ${t.npc ?? 'loc'} at ${from}, ${t.op ?? 'Talk-to'}`,
      t.options.length ? `answer ${t.options.map(o => `"${o}"`).join(' then ')}` : '',
      `-> ${t.to}${t.dest ? ` (${t.dest.x}, ${t.dest.z}${t.dest.p ? `, deck floor ${t.dest.p}` : ''})` : ''}`,
      t.fare ? `fare ${t.fare} coins` : 'no fare',
      t.items?.length ? `items ${t.items.join(', ')}` : '',
      t.req?.length ? `needs ${t.req.join(', ')}` : '',
      t.notes?.length ? `note: ${t.notes[0]}` : '',
      t.src ? `[${t.src}]` : '',
    ].filter(Boolean);
    lines.push(parts.join(' | '));
  }
  for (const c of crossings.slice(0, 4)) {
    lines.push(`- crossing: ${c.label} at (${c.x}, ${c.z}): ${c.action} "${c.locName}"${c.choices.length ? `, answer ${c.choices.map(o => `"${o}"`).join(' then ')}` : ''}${c.coins ? `, ${c.coins} coins` : ''}${c.questWaives ? `, free after ${c.questWaives}` : ''}${c.skill ? `, needs ${c.skill.name} ${c.skill.level}` : ''}${c.item ? `, needs ${c.item.count} × ${c.item.item}` : ''}${c.reopen ? ', may need reopening after dialogue (respect attempt limits)' : ''} [${c.src ?? 'crossings.json'}]`);
  }
  return clip(lines);
}

/** Answers lookup_game_data for the world-knowledge kinds. `pos` ranks sites by path from the player. */
export function lookupWorldFacts(kind: WorldFactKind, query: string, pos?: FactPosition, wk: WorldKnowledge = worldKnowledge(), wd?: WorldData): string {
  switch (kind) {
    case 'site': return siteFacts(query, pos, wd);
    case 'quest': return questFacts(query, wk);
    case 'skill': return skillFacts(query, wk);
    case 'travel': return travelFacts(query, wk);
  }
}

const NO_FACTS = /^No (?:site|skill action|trip|quest)|\nNo site matches /;

/**
 * Facts for a place, distance or level question of a player: "where is the nearest anvil", "how far is Falador",
 * "what level do I need for willow logs". Null when the question names nothing that the world data has.
 */
export function placeFactsForQuestion(text: string, at?: FactPosition, wk: WorldKnowledge = worldKnowledge(), wd?: WorldData): string | null {
  // Dungeons lie 6400 tiles north of the surface square above them. The way to a place starts at the surface.
  const underground = at !== undefined && at.z >= 6400;
  const pos = underground ? { x: at.x, z: at.z - 6400, level: 0 } : at;
  const below = underground ? ' The account is underground now, so it must first go up. The numbers are from the surface above it.' : '';
  const q = text.toLowerCase().replace(/[?!.,]+/g, ' ').replace(/\s+/g, ' ').trim();
  const thing = (raw: string | undefined) => (raw ?? '').replace(/^(?:the|a|an|some|any) /, '').replace(/ (?:from here|near (?:here|me|you|us)|around here|in the game|please|to (?:here|me|you|us))$/, '').trim();
  const facts = (kind: WorldFactKind, query: string): string | null => {
    const out = query.length >= 3 ? lookupWorldFacts(kind, query, pos, wk, wd) : '';
    return out && !NO_FACTS.test(out) ? `${kind === 'site' && below ? `${below.trim()}\n` : ''}${out}` : null;
  };

  const far = /\b(?:how far(?: away)? (?:is|are)(?: it to)?|distance (?:to|from here to)|how long (?:is the walk|does it take(?: to (?:get|walk|go))?) to) (.+)$/.exec(q);
  if (far) {
    const name = thing(far[1]);
    const place = resolvePlaceName(wk, name);
    if (place && pos) {
      const tiles = Math.round(Math.max(Math.abs(place.x - pos.x), Math.abs(place.z - pos.z)));
      const boat = islandOf(pos.x, pos.z) !== islandOf(place.x, place.z) ? ' It is on another island: a boat is needed.' : '';
      return `Source: ${WORLD_SRC}. ${place.label} (${place.x}, ${place.z}) is about ${tiles} tiles away in a straight line, so at least ${Math.max(1, Math.round(tiles * 0.3))} seconds of running or ${Math.max(1, Math.round(tiles * 0.6))} seconds of walking. The real path is longer.${boat}${below}`;
    }
    return facts('site', name);
  }

  const near = /\b(?:nearest|closest) (.+)$/.exec(q)
    ?? /\bwhere(?: is|'s| are|s)(?: there)? (?:the |a |an |some |any )?(.+)$/.exec(q)
    ?? /\bwhere (?:can|do|could|should) (?:i|we|you|one) (?:find|smith|smelt|fish|mine|catch|chop|cut|cook|bank|spin) ?(.*)$/.exec(q);
  if (near) {
    const verb = /\bwhere (?:can|do|could|should) (?:i|we|you|one) (smith|smelt|fish|mine|catch|chop|cut|cook|bank|spin)\b/.exec(q)?.[1];
    const tool: Record<string, string> = { smith: 'anvil', smelt: 'furnace', cook: 'range', bank: 'bank', spin: 'spinning wheel' };
    const name = thing(near[1]);
    if (verb && Object.hasOwn(tool, verb)) return facts('site', tool[verb]!);
    if (verb && /^(?:fish|catch)$/.test(verb)) return facts('site', `fishing ${name}`.trim());
    if (verb === 'mine') return facts('site', `${name.replace(/ (?:ores?|rocks?)$/, '')} rocks`.trim());
    if (verb) return facts('site', `${name.replace(/ (?:logs?|trees?)$/, '')} trees`.trim());
    const place = resolvePlaceName(wk, name);
    if (place?.from.startsWith('area:')) return `Source: ${WORLD_SRC}. ${place.label} is at (${place.x}, ${place.z}).${pos ? ` The account is at (${pos.x}, ${pos.z}). A larger x is east and a larger z is north.` : ''}${below}`;
    // "cook" is also a word for a range. Asked with "where is", it is the NPC.
    return facts('site', name === 'cook' ? 'npc cook' : name);
  }

  // The data has the level to make an item, not the level to use it.
  if (/\b(?:use|using|wear|wearing|wield|wielding|equip|equipping|hold)\b/.test(q)) return null;
  const level = /\b(?:what|which) (?:\w+ )?(?:level|lvl)\b.*?\b(?:to|for) (?:(?:cut|chop|mine|fish|catch|cook|smith|smelt|make|craft|fletch|burn|light) )?(.+)$/.exec(q)
    ?? /\bhow much (?:xp|experience)\b.*?\b(?:is|are|for|does|do|from) (?:(?:a|an|one|cutting|chopping|mining|fishing|cooking|smithing|smelting|making|burning) )?(.+?)(?: give| worth)?$/.exec(q);
  if (level) {
    const item = thing(level[1]);
    const skill: Record<string, string> = { cut: 'woodcutting', chop: 'woodcutting', mine: 'mining', fish: 'fishing', catch: 'fishing', cook: 'cooking', smith: 'smithing', smelt: 'smithing', craft: 'crafting', fletch: 'fletching', burn: 'firemaking', light: 'firemaking' };
    const verb = /\b(cut|chop|mine|fish|catch|cook|smith|smelt|craft|fletch|burn|light)(?:p?ing|t?ing)?\b/.exec(q)?.[1];
    return (verb ? facts('skill', `${skill[verb]} ${item}`) : null) ?? facts('skill', item);
  }
  return null;
}
