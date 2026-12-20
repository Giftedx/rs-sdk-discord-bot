import { describe, expect, test } from 'bun:test';
import { lookupWorldFacts, matchQuestFacts } from './world-facts';

const LUMBRIDGE = { x: 3222, z: 3218 };
const CATHERBY = { x: 2810, z: 3440 };

describe('lookupWorldFacts', () => {
  test('site: nearest bank, shark spots and imp spawns with stand tiles and the source', () => {
    const bank = lookupWorldFacts('site', 'bank', CATHERBY);
    expect(bank).toContain('Source: knowledge/world');
    expect(bank.split('\n')[2]).toContain('Catherby bank');
    expect(bank).toContain('stand (2809, 3441)');
    expect(bank).toContain('helpers.nearestBank');

    const sharks = lookupWorldFacts('site', 'fishing shark', LUMBRIDGE);
    expect(sharks).toContain('near Catherby');
    expect(sharks).toContain('Harpoon [Harpoon] Raw shark 76');
    expect(sharks).toContain('members');

    const imps = lookupWorldFacts('site', 'imp', LUMBRIDGE);
    expect(imps).toContain('npcs.json');
    expect(imps).toContain('Imp x1');
    expect(imps).toContain('stand (3217, 3226)');

    expect(lookupWorldFacts('site', 'bank')).toContain('player position unknown');
    expect(lookupWorldFacts('site', 'zzzz')).toContain('No site matches');
  });

  test('quest: Imp Catcher, Witch\'s Potion and Doric\'s Quest steps cite their sources', () => {
    const imp = lookupWorldFacts('quest', 'Imp Catcher');
    expect(imp).toContain('## Imp Catcher: 1 QP, 875 magic XP');
    expect(imp).toContain('MIZGOG (3103, 3163)');
    expect(imp).toContain('BEADS 1470/1472/1474/1476');
    expect(lookupWorldFacts('quest', "witch's potion")).toContain('HETTY (2968, 3206)');
    expect(lookupWorldFacts('quest', "Doric's Quest")).toContain('DORIC (2952, 3451)');
    const cog = lookupWorldFacts('quest', 'Clock Tower');
    expect(cog).toContain('useItemOnGroundItem');
    expect(cog).toContain('Ice Gloves');
    expect(lookupWorldFacts('quest', 'no such quest')).toContain('No quest matches');
  });

  test('Black Knights fortress lookup gives both ladder crossings and the route out', () => {
    const route = lookupWorldFacts('quest', "Black Knights' Fortress");
    expect(route).toMatch(/up at \(3023,3513\).*down at \(3025,3513\)/);
    expect(route).toMatch(/east.*x >= 3026.*up at \(3025,3513\).*down at \(3023,3513\)/);
    expect(route).toContain('grill corridor');
    expect(route).toContain('guards\' door south');
    expect(route).not.toContain('(more; narrow the query)');
  });

  test('Creature of Fenkenstrain uses its quest journal and completion reward', () => {
    expect(lookupWorldFacts('quest', 'Fenkenstrain')).toContain('Ring of Charos');
    expect(lookupWorldFacts('quest', 'Fenkenstrain')).toContain(
      '## Creature of Fenkenstrain: 2 QP, 1000 thieving XP; varp fenk_quest = 8 when complete',
    );
  });

  test('Plague City gives both sewer directions and a ground source before the tower detour', () => {
    const route = lookupWorldFacts('quest', 'Plague City');
    expect(route).toContain('(2906,3297)');
    expect(route).toContain('pestle and mortar');
    expect(route).toMatch(/manhole.*mud pile/i);
    expect(route).toContain('MUD_PILE (2561, 9738)');
    expect(route).not.toContain('(more; narrow the query)');
  });

  test('Fight Arena lookup covers entry, the cells, both final fights and the return', () => {
    const route = lookupWorldFacts('quest', 'Fight Arena');
    expect(route).toContain('west door from (2584,3141)');
    expect(route).toMatch(/ogre[\s\S]*Talk to Hengrad[\s\S]*scorpion[\s\S]*Bouncer[\s\S]*Return to Lady Servil/);
    expect(route).toContain('ARENA_DOOR (2606, 3152)');
    expect(route).not.toContain('(more; narrow the query)');
  });

  test('quest lookups include the final ball hand-in and the sherpa door dialogue', () => {
    const house = lookupWorldFacts('quest', "Witch's House");
    expect(house).toMatch(/Ball 2407[\s\S]*boy at \(2928,3456\)[\s\S]*Quest complete!/);
    const death = lookupWorldFacts('quest', 'Death Plateau');
    expect(death).toMatch(/3110 \(2894,3562\)[\s\S]*Saba[\s\S]*No milk today[\s\S]*automatic "I'm not the milkman[\s\S]*10 bread[\s\S]*2864,3609/);
    expect(death).not.toContain('(more; narrow the query)');
  });

  test('Sea Slug and Tribal Totem cover the return trips and quest interfaces', () => {
    const slug = lookupWorldFacts('quest', 'Sea Slug');
    expect(slug).toMatch(/swamp paste[\s\S]*Kent[\s\S]*Bailey[\s\S]*rub the dry sticks[\s\S]*crane 2520[\s\S]*Caroline for the reward/);
    const totem = lookupWorldFacts('quest', 'Tribal Totem');
    expect(totem).toMatch(/customs officer[\s\S]*K U R T[\s\S]*Submit with 774/);
  });

  test('skill: shark level and how burnt meat is made', () => {
    const shark = lookupWorldFacts('skill', 'shark');
    expect(shark).toContain('fishing 76: Raw shark');
    expect(shark).toContain('tool Harpoon');
    expect(lookupWorldFacts('skill', 'burnt meat')).toContain('cooking 0: Cooked meat -> Burnt meat, 0 XP');
  });

  test('Biohazard quest hints include vial assignments, gate confiscation, and Elena replacement without truncation', () => {
    const bio = lookupWorldFacts('quest', 'Biohazard');
    expect(bio).toContain('Chancy -> Liquid honey');
    expect(bio).toContain('DeVinci -> Ethenea');
    expect(bio).toContain('Hops -> Sulphuric broline');
    expect(bio).toContain('confiscates carried vials');
    expect(bio).toContain("I'm afraid I've lost some of the stuff that you gave me...");
    expect(bio).not.toContain('maps/m39_51....');
    expect(bio).not.toContain('(more; narrow the query)');
    expect(matchQuestFacts('Biohazard')).toContain('Chancy -> Liquid honey');
    expect(matchQuestFacts('bronze axe')).toBeNull();
  });

  test('travel: Karamja boats and the Al Kharid toll', () => {
    const karamja = lookupWorldFacts('travel', 'karamja');
    expect(karamja).toContain('Captain Tobias at (3028, 3216)');
    expect(karamja).toContain('fare 30 coins');
    const toll = lookupWorldFacts('travel', 'al kharid');
    expect(toll).toContain('Border Guard');
    expect(toll).toContain('"Yes, ok."');
    expect(toll).toContain('free after Prince Ali Rescue');
    expect(lookupWorldFacts('travel', 'shiny key')).toContain('needs 1 × Shiny key');
    expect(lookupWorldFacts('travel', 'Gnome Stronghold gate')).toContain('may need reopening after dialogue');
  });
});
