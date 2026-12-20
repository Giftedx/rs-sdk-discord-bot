import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { IconCache } from '../cards/icons';
import { questSeal } from '../cards/quest-art';
import type { InstructionReceiptCard } from '../cards/schema';
import { SKILL_CELLS, SKILL_CELL, SKILL_SHEET_COLUMNS, SKILL_SPRITE_DIR, TAB_ICONS } from '../cards/skill-icons';
import type { CardSubject } from './posts';
import type { Route } from './banner';

const items = new Map([
  ['coins', 995], ['bones', 526], ['logs', 1511], ['oak_logs', 1521], ['willow_logs', 1519],
  ['yew_logs', 1515], ['iron_ore', 440], ['coal', 453], ['shark', 385], ['lobster', 379],
  ['raw_lobster', 377], ['feather', 314], ['map', 550],
  ['maple_logs', 1517], ['magic_logs', 1513], ['tinderbox', 590],
  ['clay', 434], ['copper_ore', 436], ['tin_ore', 438], ['silver_ore', 442], ['gold_ore', 444],
  ['bronze_bar', 2349], ['iron_bar', 2351], ['steel_bar', 2353], ['gold_bar', 2357],
  ['raw_shrimps', 317], ['shrimps', 315], ['raw_trout', 335], ['trout', 333],
  ['raw_salmon', 331], ['salmon', 329], ['raw_tuna', 359], ['tuna', 361], ['raw_shark', 383],
  ['cowhide', 1739], ['leather', 1741], ['wool', 1737], ['flax', 1779], ['bow_string', 1777],
]);

// Preserve the sprite pixels. Fit the nontransparent region inside a 128 px Discord emoji.
function emoji(sheet: PNG, index: number, size: number, cols: number): string | null {
  const ox = index % cols * size, oy = Math.floor(index / cols) * size;
  const pixels: number[][] = [];
  let x0 = size, y0 = size, x1 = 0, y1 = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const k = ((oy+y)*sheet.width+ox+x)*4;
    const rgba = sheet.data.readUInt32BE(k);
    if (!(rgba & 255) || rgba >>> 8 === 0xff00ff) continue;
    pixels.push([x,y,rgba]);
    x0 = Math.min(x0,x); x1 = Math.max(x1,x);
    y0 = Math.min(y0,y); y1 = Math.max(y1,y);
  }
  if (!pixels.length) return null;
  const out = new PNG({ width: 128, height: 128, fill: true });
  const scale = Math.floor(128 / Math.max(x1-x0+1,y1-y0+1));
  const left = Math.floor((128-(x1-x0+1)*scale)/2), top = Math.floor((128-(y1-y0+1)*scale)/2);
  for (const [x,y,c] of pixels) {
    for (let j=0; j<scale; j++) for (let i=0; i<scale; i++) {
      const pos = (top+(y-y0)*scale+j)*128 + left+(x-x0)*scale+i;
      out.data.writeUInt32BE(c, pos*4);
    }
  }
  return 'data:image/png;base64,' + PNG.sync.write(out).toString('base64');
}

interface EmojiApi {
  list(): Promise<Iterable<{ name: string | null; id: string }>>;
  create(name: string, attachment: string): Promise<{ id: string }>;
}

export class GameArt {
  readonly routes = new Map<string, Route>();
  readonly routeListeners = new Map<string, (route: Route) => void>();

  observeRoute(guild: string, route: Route) {
    this.routes.set(guild, route);
    this.routeListeners.get(guild)?.(route);
  }

  private readonly ids = new Map<string,string>();
  private syncing = false;
  revision = 0;

  id(key: string) { return this.ids.get(key.toLowerCase().replaceAll(' ', '_')); }

  tag(key: string) {
    const name = key.toLowerCase().replaceAll(' ', '_');
    const id = this.ids.get(name);
    return id ? '<:cp_' + name + ':' + id + '>' : '';
  }

  // Match the bot's progress labels, never arbitrary words in a player's request.
  progress(line: string) {
    const lookup = /^(?:📖 Looking up |🗺️ Working out where to get )"([^"]+)"/.exec(line);
    const exact = lookup && this.tag(lookup[1]);
    const key = line.startsWith('🚶 Walking ') || line.startsWith('🗺️ Working out where ') ? 'map'
      : line.startsWith('📋 Checking my health, bag ') ? 'inventory'
      : line.startsWith('📖 Looking up ') || line.startsWith('🔎 Checking the game wiki ') ? 'quests'
      : undefined;
    const tag = exact || (key && this.tag(key));
    return tag ? tag + line.slice(line.indexOf(' ')) : line;
  }

  // Highlight one level-up (otherwise the largest XP gain) and the largest item changes.
  // The receipt already sorts by XP and absolute quantity, including banked items.
  highlights({ skills = [], inventory = [], questCompletions }: Pick<InstructionReceiptCard, 'skills' | 'inventory' | 'questCompletions'>) {
    const parts: string[] = [];
    const seal = this.reaction({ kind: 'quest' });
    if (seal && questCompletions?.length) {
      const points = questCompletions.reduce((n, q) => n + (q.qp ?? 0), 0);
      parts.push(seal + ' ' + (questCompletions.length === 1 ? 'Quest complete' : questCompletions.length + ' quests complete') +
        (points ? ' +' + points + ' QP' : ''));
    }
    const gains = skills.filter(s => s.xp > 0 && Object.hasOwn(SKILL_CELLS, s.name.toLowerCase()) && this.id(s.name));
    const skill = gains.find(s => s.after > s.before) ?? gains[0];
    if (skill) {
      const level = skill.after > skill.before ? ' ' + skill.before + ' → ' + skill.after : '';
      parts.push(this.tag(skill.name) + ' ' + skill.name + level + ' +' + skill.xp.toLocaleString('en-GB') + ' XP');
    }
    for (const item of inventory) {
      const base = item.name.replace(/^Bank · /, '');
      if (!items.has(base.toLowerCase().replaceAll(' ', '_'))) continue;
      const delta = item.after - item.before;
      const tag = this.tag(base);
      if (!delta || !tag) continue;
      parts.push(tag + ' ' + item.name + ' ' + (delta > 0 ? '+' : '') + delta.toLocaleString('en-GB'));
      if (parts.length === 3) break;
    }
    return parts.join(' · ');
  }

  reaction(subject?: CardSubject) {
    switch (subject?.kind) {
      case 'level_up': return this.tag(subject.skill);
      case 'quest': return this.tag('quest_complete') || this.tag('quests');
      case 'total_level': return this.tag('skills');
      case 'death': return this.tag('bones');
      case 'recap': return this.tag(subject.recap.xpBySkill?.[0]?.skill ?? '');
    }
  }

  async sync(api: EmojiApi, icons: Pick<IconCache, 'get'>, stopped: () => boolean, log: (s: string) => void) {
    if (this.syncing || stopped()) return;
    this.syncing = true;
    const before = JSON.stringify([...this.ids]);
    try {
      const existing = new Map<string, string>();
      for (const e of await api.list()) if (e.name) existing.set(e.name, e.id);
      const sheets = new Map<string,PNG>();
      const cell = (name: string, index: number, size: number, cols: number) => {
        let sheet = sheets.get(name);
        if (!sheet) {
          sheet = PNG.sync.read(readFileSync(join(SKILL_SPRITE_DIR, name + '.png')));
          sheets.set(name, sheet);
        }
        return emoji(sheet, index, size, cols);
      };
      const sources = new Map<string, () => string | null | Promise<string | null>>();
      sources.set('bank', () => cell('mapfunction',5,15,7));
      for (const [key,index] of Object.entries(TAB_ICONS)) sources.set(key, () => cell('sideicons',index,30,13));
      for (const [key,c] of Object.entries(SKILL_CELLS)) sources.set(key, () => cell(c.sheet,c.index,SKILL_CELL,SKILL_SHEET_COLUMNS));
      sources.set('quest_complete', async () => {
        const seal = await questSeal();
        return seal ? emoji(PNG.sync.read(seal), 0, 64, 1) : null;
      });
      for (const [key,id] of items) sources.set(key, async () => {
        const uri = await icons.get(id);
        if (!uri) return null;
        const data = Buffer.from(uri.split(',')[1], 'base64');
        // Only decode a small, square item sprite from the configured game host.
        if (data.length < 33 || data.length > 65536 || data.readUInt32BE(16) !== 32 || data.readUInt32BE(20) !== 32) return null;
        return emoji(PNG.sync.read(data), 0, 32, 1);
      });
      this.ids.clear();
      for (const key of sources.keys()) {
        const id = existing.get('cp_' + key);
        if (id) this.ids.set(key,id);
      }
      let added = 0;
      for (const [key,source] of sources) {
        if (stopped()) return;
        if (this.ids.has(key)) continue;
        let attachment;
        try { attachment = await source(); } catch { continue; }
        if (!attachment || stopped()) continue;
        const result = await api.create('cp_' + key, attachment);
        this.ids.set(key, result.id);
        added++;
      }
      log('Discord game emojis ready: ' + this.ids.size + '/' + sources.size + ', added ' + added);
    } catch {
      log('Cannot sync all Discord game emojis. The bot will retry.');
    } finally {
      if (JSON.stringify([...this.ids]) !== before) this.revision++;
      this.syncing = false;
    }
  }
}
