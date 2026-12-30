import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { meleeWeaponPages, readWieldRules, weaponCatalogPages, wieldNote, wieldRequirement, wieldRule, type WieldRequirement } from './wield';

const req = (levels: WieldRequirement['levels'], quest?: string): WieldRequirement => {
  const levelText = Object.entries(levels).map(([s, l]) => `${s} ${l}`).join(' and ');
  return { levels, ...(quest ? { quest } : {}), text: quest ? `${levelText}, and the quest ${quest} complete` : levelText };
};

describe('wield rules', () => {
  test('wieldRule names the skills, the levels and the quest', () => {
    expect(wieldRule('levelrequire_attack', ['40', 'last_slot'])).toBe('Attack 40');
    expect(wieldRule('levelrequire_ranged_and_defence', ['70', '40', 'last_slot'])).toBe('Ranged 70 and Defence 40');
    expect(wieldRule('levelrequire_dragon_slayer_quest_defence', ['40', 'last_slot'])).toBe('Defence 40, and the quest Dragon Slayer complete');
    expect(wieldRule('levelrequire_regicide_quest_attack_strength', ['60', '30', 'last_slot'])).toBe('Attack 60 and Strength 30, and the quest Regicide complete');
    expect(wieldRule('levelrequire_iban_staff', ['last_slot'])).toBe('Magic 50 and Attack 50');
    expect(wieldRule('levelrequire_something_new', ['1'])).toBeNull();
    expect(wieldRequirement('levelrequire_magic_and_defence', ['50', '40', 'last_slot'])).toEqual({
      levels: { Magic: 50, Defence: 40 },
      text: 'Magic 50 and Defence 40',
    });
    expect(wieldRequirement('levelrequire_dragon_slayer_quest_defence', ['40', 'last_slot'])).toEqual({
      levels: { Defence: 40 },
      quest: 'Dragon Slayer',
      text: 'Defence 40, and the quest Dragon Slayer complete',
    });
  });

  test('readWieldRules reads one-line and block checks, and keeps each version of a shared name', () => {
    const sdk = mkdtempSync(join(tmpdir(), 'wield-'));
    const s = join(sdk, 'server', 'content', 'scripts');
    mkdirSync(join(s, 'levelrequire', 'scripts'), { recursive: true });
    mkdirSync(join(s, 'objs'), { recursive: true });
    writeFileSync(join(s, 'objs', 'a.obj'), '[rune_axe]\r\nname=Rune axe\r\n[viking_shield]\r\nname=Viking shield\r\n[blue_body]\r\nname=Dragonhide body\r\n[red_body]\r\nname=Dragonhide body\r\n');
    writeFileSync(join(s, 'levelrequire', 'scripts', 'tier40.rs2'), [
      '[opheld2,rune_axe] @levelrequire_attack(40, last_slot);',
      '[opheld2,viking_shield]',
      'if (%viking < ^viking_complete) {',
      '    return;',
      '}',
      '@levelrequire_defence(30, last_slot);',
      '[opheld2,blue_body] @levelrequire_ranged_and_defence(50, 40, last_slot);',
      '[opheld2,red_body] @levelrequire_ranged_and_defence(60, 40, last_slot);',
      '[opheld2,bronze_axe] @tutorial_island_equip(last_slot);',
      '[opheld2,dual_requirement]',
      'if (stat_base(attack) < 51 | stat_base(strength) < 47) { return; }',
      '~equip(last_slot);',
    ].join('\r\n'));
    const { rules, unknown } = readWieldRules(sdk);
    expect(unknown).toEqual([]);
    expect(rules['wiki/items/rune-axe.md']).toBe('Attack 40');
    expect(rules['wiki/items/dual-requirement.md']).toBe('Attack 51 and Strength 47');
    expect(rules['wiki/items/viking-shield.md']).toBe('Defence 30, and the quest The Fremennik Trials complete');
    expect(rules['wiki/items/dragonhide-body.md']).toBe('Ranged 50 and Defence 40 (blue body); or Ranged 60 and Defence 40 (red body)');
    expect(rules['wiki/items/bronze-axe.md']).toBeUndefined();
  });

  test('wieldNote warns when the page row is another number', () => {
    expect(wieldNote('Attack 40', '# Rune axe\n| Level Requirement | 41 |')).toContain('not the wield level. The server does not check that number');
    expect(wieldNote('Attack 40', '# Rune pickaxe\n| Level Requirement | 41 |')).toContain('is the Mining level to mine with it');
    expect(wieldNote('Ranged 40', '# Yew longbow\n| Level Requirement | 40 |')).toBe('> Server code: to wield or wear this item needs Ranged 40.');
  });

  test('meleeWeaponPages: the best weapon per Attack level, a free one too, and no fake items', () => {
    const o = (name: string, members: boolean, stab: number, str: number, file = '/s/melee/swords.obj') =>
      ({ name, wearpos: 'righthand', category: 'weapon_stab', members: members ? 'yes' : undefined, params: { stabattack: String(stab), strengthbonus: String(str) }, file });
    const objs = new Map([
      ['iron_sword', o('Iron sword', false, 6, 5)],
      ['rune_sword', o('Rune sword', false, 30, 30)],
      ['rune_halberd', o('Rune halberd', true, 48, 68)],
      ['poisoned_dagger_p', o('Poisoned dagger(p)', true, 255, 255)],
      ['pickaxe_handle', o('Pickaxe handle', false, 50, 0, '/s/macro events/configs/antimacro.obj')],
    ]);
    const rules = new Map([
      ['rune_sword', req({ Attack: 40 })],
      ['rune_halberd', req({ Attack: 40, Strength: 20 })],
    ]);
    const stab = meleeWeaponPages(objs, rules).find(p => p.source === 'knowledge/best-melee-weapon-stab.md')!;
    expect(stab.text).toContain('- Attack 1 to 39: Iron sword (+6 stab, +5 strength, speed 4; no level needed).');
    expect(stab.text).toContain('- Attack 40 or more: Rune sword');
    expect(stab.text).not.toContain('Rune halberd');
    expect(stab.text).not.toContain('Poisoned');
    expect(stab.text).not.toContain('Pickaxe handle');
  });

  test('meleeWeaponPages includes fast speed-4 DPS weapon alongside slower max-hit weapon', () => {
    const o = (name: string, slash: number, str: number, rate: string) =>
      ({ name, wearpos: 'righthand', category: 'weapon_slash', params: { slashattack: String(slash), strengthbonus: String(str), attackrate: rate }, file: '/s/melee/swords.obj' });
    const objs = new Map([
      ['rune_2h_sword', o('Rune 2h sword', 69, 70, '7')],
      ['rune_scimitar', o('Rune scimitar', 45, 44, '4')],
    ]);
    const rules = new Map([
      ['rune_2h_sword', req({ Attack: 40 })],
      ['rune_scimitar', req({ Attack: 40 })],
    ]);
    const slash = meleeWeaponPages(objs, rules).find(p => p.source === 'knowledge/best-melee-weapon-slash.md')!;
    expect(slash.text).toContain('Rune 2h sword (+69 slash, +70 strength, speed 7; needs Attack 40). Fast (speed 4): Rune scimitar (+45 slash, +44 str)');
  });

  test('weaponCatalogPages: one page per metal and per type, poisoned copies once, arrows need a bow', () => {
    const w = (name: string, category: string, params: Record<string, string>, wearpos = 'righthand') => ({ name, wearpos, category, params, file: '/s/x.obj' });
    const objs = new Map([
      ['rune_sword', w('Rune sword', 'weapon_stab', { stabattack: '38', strengthbonus: '39' })],
      ['adamant_sword', w('Adamant sword', 'weapon_stab', { stabattack: '23', strengthbonus: '24' })],
      ['adamant_dagger', w('Adamant dagger', 'weapon_stab', { stabattack: '15' })],
      ['adamant_dagger_p', w('Adamant dagger(p)', 'weapon_stab', { stabattack: '15' })],
      ['adamnt_warhammer', w('Adamnt warhammer', 'weapon_blunt', { crushattack: '35' })],
      ['adamant_arrow', w('Adamant arrow', 'arrows', { rangebonus: '31' }, 'quiver')],
    ]);
    const rules = new Map([
      ['rune_sword', req({ Attack: 40 })],
      ['adamant_sword', req({ Attack: 30 })],
      ['adamant_dagger', req({ Attack: 30 })],
      ['adamnt_warhammer', req({ Attack: 30 })],
    ]);
    const pages = weaponCatalogPages(objs, rules);
    const page = (s: string) => pages.find(p => p.source === s)!.text;
    const adamant = page('knowledge/weapons-adamant-melee.md');
    expect(adamant).toContain('- Adamant sword: Attack 30; stab +23, strength +24, speed 4');
    expect(adamant).toContain('- Adamnt warhammer: Attack 30; crush +35, speed 4');
    expect(adamant.match(/Adamant dagger/g)).toHaveLength(1);
    expect(page('knowledge/weapons-adamant-ranged.md')).toContain('- Adamant arrow: the bow must allow it; ranged strength +31 (ammo)');
    const swords = page('knowledge/weapons-sword.md');
    expect(swords.indexOf('Adamant sword')).toBeLessThan(swords.indexOf('Rune sword'));
    expect(pages.every(p => p.text.length <= 1_450)).toBe(true);
  });

  test('keeps distinct non-poisoned weapons that share a display name while dropping poisoned variants', () => {
    const w = (name: string, category: string, params: Record<string, string>, wearpos = 'righthand') => ({ name, wearpos, category, params, file: '/s/x.obj' });
    const objs = new Map([
      ['black_dagger', w('Black dagger', 'weapon_stab', { stabattack: '10' })],
      ['black_dagger_p', w('Black dagger(p)', 'weapon_stab', { stabattack: '10' })],
      ['deathdagger', w('Black dagger', 'weapon_stab', { stabattack: '11' })],
    ]);
    const pages = weaponCatalogPages(objs, new Map());
    const black = pages.find(p => p.source === 'knowledge/weapons-black-melee.md')!.text;
    expect(black).toContain('Black dagger (black dagger)');
    expect(black).toContain('Black dagger (deathdagger)');
    expect(black).not.toContain('(p)');
  });

  const sdk = join(import.meta.dir, '..', '..', 'vendor', 'rs-sdk');
  test.skipIf(!existsSync(join(sdk, 'server', 'content', 'scripts', 'levelrequire')))('the real server: every check is read', () => {
    const { rules, unknown, bySym, objs } = readWieldRules(sdk);
    expect(bySym.get('slayer_leafbladed_spear')?.levels).toEqual({ Slayer: 55, Attack: 50 });
    expect(bySym.get('slayer_broad_arrows')?.levels).toEqual({ Slayer: 55, Ranged: 50 });
    expect(bySym.get('slayer_staff')?.levels).toEqual({ Slayer: 55, Magic: 50 });
    expect(bySym.get('slayer_mirror_shield')?.levels).toEqual({ Slayer: 25, Defence: 20 });
    expect(bySym.get('slayer_nosepeg')?.text).toBe('Slayer 60');
    expect(bySym.get('slayer_earmuffs')?.text).toBe('Slayer 15');
    expect(bySym.get('slayer_facemask')?.text).toBe('Slayer 10');
    const slash = meleeWeaponPages(objs, bySym).find(p => p.source.endsWith('-slash.md'))!.text;
    expect(slash).toMatch(/Attack 70 or more: .*Abyssal whip/i);
    expect(slash.split('Attack 70')[0]).not.toContain('Abyssal whip');
    expect(unknown).toEqual([]);
    expect(bySym.get('barrows_dharok_weapon')?.levels).toEqual({ Attack: 70, Strength: 70 });
    expect(bySym.get('barrows_ahrim_weapon_50')?.levels).toEqual({ Attack: 70, Magic: 70 });
    expect(bySym.get('barrows_ahrim_body')?.levels).toEqual({ Defence: 70, Magic: 70 });
    expect(bySym.get('barrows_karil_body_25')?.levels).toEqual({ Defence: 70, Ranged: 70 });
    expect(bySym.get('dragon_scimitar')?.text).toBe('Attack 60, and the quest Monkey Madness complete');
    expect(Object.keys(rules).length).toBeGreaterThan(300);
    expect(rules['wiki/items/granite-maul.md']).toBe('Attack 50 and Strength 50');
    expect(rules['wiki/items/abyssal-whip.md']).toBe('Attack 70');
    expect(rules['wiki/items/rune-axe.md']).toBe('Attack 40');
    expect(rules['wiki/items/rune-platebody.md']).toBe('Defence 40, and the quest Dragon Slayer complete');
  });

  test('pluralizes knife kinds as knives rather than kknives', () => {
    const w = (name: string) => ({ name, wearpos: 'righthand', category: 'weapon_thrown', params: { rangeattack: '5' }, file: '/s/x.obj' });
    const objs = new Map([
      ['bronze_knife', w('Bronze knife')],
      ['iron_knife', w('Iron knife')],
    ]);
    const pages = weaponCatalogPages(objs, new Map());
    const knives = pages.find(p => p.source === 'knowledge/weapons-knife.md')!.text;
    expect(knives).toContain('## Knives: every knife');
    expect(knives).not.toContain('Kknives');
  });

  test('F-026: Magic 50 and Defence 40 is stored as structured skill levels and not misclassified as Attack 50', () => {
    const o = (name: string, stab: number, str: number) =>
      ({ name, wearpos: 'righthand', category: 'weapon_stab', params: { stabattack: String(stab), strengthbonus: String(str) }, file: '/s/melee/swords.obj' });
    const objs = new Map([
      ['mystic_staff', o('Mystic staff', 20, 15)],
    ]);
    const rules = new Map([
      ['mystic_staff', req({ Magic: 50, Defence: 40 })],
    ]);
    expect(rules.get('mystic_staff')!.levels.Attack).toBeUndefined();
    expect(rules.get('mystic_staff')!.levels.Defence).toBe(40);
    const stab = meleeWeaponPages(objs, rules).find(p => p.source === 'knowledge/best-melee-weapon-stab.md')!;
    expect(stab.text).not.toContain('Mystic staff');
  });
});
