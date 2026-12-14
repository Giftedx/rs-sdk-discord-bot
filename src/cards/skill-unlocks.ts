// The level-up script chooses the item pair and message. Read only literal
// cases enabled by the server's enum. Never execute script text or use an
// incoming skill name as a file path.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PRAYER_LEVELS, PRAYER_NAMES } from '../../vendor/rs-sdk/sdk/types';
import { xpForLevel, type CardDataMap, type CardKind } from './schema';

const content = join(import.meta.dir, '../../vendor/rs-sdk/server/content');
const levelup = 'scripts/levelup/';
function read(path: string): string {
  try { return readFileSync(join(content, path), 'utf8'); } catch { return ''; }
}

function spellCells() {
  const cells: Record<string, { sheet: string; index: number; size: number; cols: number }> = {};
  for (const block of read('scripts/skill_magic/interfaces/magic.if').split(/^\[/m)) {
    const stat = block.match(/^script(\d+)op1=stat_level,magic$/m);
    const sprite = block.match(/^activegraphic=(magicon2?),(\d+)$/m);
    if (!stat || !sprite) continue;
    const threshold = block.match(new RegExp('^script' + stat[1] + '=gt,(\\d+)$', 'm'));
    if (!threshold) continue;
    const key = 'spell:' + (Number(threshold[1]) + 1) + ':' + block.split(']')[0];
    cells[key] = { sheet: sprite[1], index: Number(sprite[2]), size: 20, cols: sprite[1] === 'magicon' ? 25 : 10 };
  }
  return cells;
}

export const SPELL_CELLS = spellCells();
function spells(level: number, label: string) {
  const keys = Object.keys(SPELL_CELLS).filter(k => k.startsWith('spell:' + level + ':'));
  // A level can have several spells, some gated by quests. Only show those named.
  return keys.length <= 1 ? keys : keys.filter(k => label.toLowerCase().includes(k.split(':')[2].replaceAll('_', ' ')));
}

interface Unlock {
  level: number;
  label: string;
  items: number[];
}
let catalog: Map<string, Unlock[]> | undefined;

function entries(skill: string): Unlock[] {
  const key = skill.toLowerCase().replace(/^runecrafting$/, 'runecraft');
  catalog ??= loadCatalog();
  return catalog.get(key) ?? [];
}

function loadCatalog() {
  const result = new Map<string, Unlock[]>();
  const items = new Map<string, number>();
  for (const [, id, name] of read('pack/obj.pack').matchAll(/^(\d+)=(\w+)$/gm)) items.set(name, Number(id));
  for (const section of read(levelup + 'configs/levelup_unlocks.enum').split(/^\[/m)) {
    const key = section.match(/^levelup_unlocks_([a-z]+)\]/)?.[1];
    if (!key) continue;
    const enabled = new Set([...section.matchAll(/^val=(\d+)$/gm)].map(m => Number(m[1])));
    const script = read(levelup + 'scripts/levelup_unlocks_' + (key === 'runecraft' ? 'runecrafting' : key) + '.rs2');
    const rows: Unlock[] = [];
    for (const match of script.matchAll(/^\s*case\s+(\d+)\s*:\s*~(doubleobjbox2?|objbox|mesbox)\(([^"]*)"([^"]+)"/gm)) {
      const [, at, kind, args, text] = match;
      const level = Number(at);
      if (!enabled.has(level) || level < 2 || level > 99) continue;
      const clean = text.replace(/@[a-z]{3}@/gi, '').replace(/[|\s]+/g, ' ').replace(/\. and /g, ' and ').trim();
      // Omit quest prerequisite notices. A stat alone doesn't finish a quest.
      const action = clean.match(/^(You|Members) (?:can now|are now qualified to) (.+)$/i);
      if (!action || /[@<>$^~]/.test(action[2])) continue;
      const verb = action[2].replace(/[.!]+$/, '').replace(/\. You can now /g, ' and ').replace(/can now /g, 'can ')
        .replace(/^try to /, '').replace(/^try (fly )?fishing for /, '$1fish for ')
        .replace(/^try harpooning /, 'harpoon ').replace(/^try catching /, 'catch ').replace(/^use the Prayer /, '');
      if (!verb) continue;
      const label = verb[0].toUpperCase() + verb.slice(1) + (action[1] === 'Members' ? ' (members)' : '');
      const parts = args.split(',').map(p => p.trim());
      // doubleobjbox2 includes four positioning arguments between the item names.
      const names = kind === 'doubleobjbox2' ? [parts[0], parts[5]] : parts.slice(0, kind === 'doubleobjbox' ? 2 : 1);
      const ids = names.flatMap(name => items.get(name) ?? []);
      rows.push({ level, label, items: ids });
    }
    result.set(key, rows.sort((a, b) => a.level - b.level));
  }
  return result;
}

function row(name: string, entry: Unlock, remaining?: number) {
  const skill = name.toLowerCase();
  const prayer = PRAYER_NAMES[PRAYER_LEVELS.indexOf(entry.level)];
  const symbols = skill === 'prayer' && prayer ? ['prayeron:' + prayer.replaceAll('_', '')]
    : skill === 'magic' ? spells(entry.level, entry.label) : [];
  return { ...entry, name, remaining, symbols, items: symbols.length ? [] : entry.items };
}

function upcoming(name: string, base: number, xp: number) {
  const next = entries(name).find(e => e.level > base);
  return next ? [row(name, next, xpForLevel(next.level) - xp)] : [];
}

function crossed(name: string, before: number, after: number) {
  return entries(name).filter(e => e.level > before && e.level <= after).reverse().map(e => row(name, e));
}

/** Called only on validated data in the card tab. No user-supplied unlocks or image URLs. */
export function cardUnlocks(kind: CardKind, data: CardDataMap[CardKind]) {
  if (kind === 'skills') {
    const rows = (data as CardDataMap['skills']).skills.flatMap(s =>
      s.progress && s.xp ? upcoming(s.name, s.base, s.xp) : []);
    return rows.sort((a, b) => a.remaining! - b.remaining!).slice(0, 3);
  }
  if (kind === 'level_up') {
    const d = data as CardDataMap['level_up'];
    const gained = crossed(d.skill, d.from ?? d.level - 1, d.level);
    return gained.length || !d.progress ? gained.slice(0, 2) : upcoming(d.skill, d.level, d.xp);
  }
  if (kind === 'instruction_receipt') {
    const skills = (data as CardDataMap['instruction_receipt']).skills ?? [];
    return skills.flatMap(s => crossed(s.name, s.before, s.after)).slice(0, 2);
  }
  return [];
}
