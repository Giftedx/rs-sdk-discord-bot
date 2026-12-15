import { describe, expect, test } from 'bun:test';
import { BANKS, formatPlace, nearestBank, onEntrana, regionName, wildernessLevel } from './regions';

describe('regions', () => {
  test('wildernessLevel computes level brackets on surface Wilderness and 0 elsewhere', () => {
    expect(wildernessLevel(3222, 3218)).toBe(0);
    expect(wildernessLevel(3094, 3519)).toBe(0);
    expect(wildernessLevel(2943, 3520)).toBe(0);
    expect(wildernessLevel(3393, 3520)).toBe(0);
    expect(wildernessLevel(2944, 3520)).toBe(1);
    expect(wildernessLevel(3088, 3527)).toBe(1);
    expect(wildernessLevel(3088, 3528)).toBe(2);
    expect(wildernessLevel(3088, 3555)).toBe(5);
    expect(wildernessLevel(3392, 3960)).toBe(56);
    // Underground dungeons with z >= 6400 are not surface Wilderness.
    expect(wildernessLevel(3096, 9867)).toBe(0);
  });

  test('onEntrana detects Entrana bounds accurately', () => {
    expect(onEntrana(2834, 3335)).toBe(true);
    expect(onEntrana(2800, 3328)).toBe(true);
    expect(onEntrana(2875, 3395)).toBe(true);
    expect(onEntrana(2799, 3350)).toBe(false);
    expect(onEntrana(2834, 3396)).toBe(false);
  });

  test('regionName identifies major F2P, Members, Wilderness, and Underground locations', () => {
    expect(regionName(3094, 3107)).toBe('Tutorial Island');
    expect(regionName(3222, 3218)).toBe('Lumbridge');
    expect(regionName(3208, 3220, 2)).toBe('Lumbridge');
    expect(regionName(3220, 3170)).toBe('Lumbridge Swamp');
    expect(regionName(3109, 3160)).toBe("Wizards' Tower");
    expect(regionName(3092, 3243)).toBe('Draynor Village');
    expect(regionName(3108, 3353)).toBe('Draynor Manor');
    expect(regionName(3269, 3167)).toBe('Al Kharid');
    expect(regionName(3185, 3436)).toBe('Varrock West');
    expect(regionName(3253, 3420)).toBe('Varrock East');
    expect(regionName(3212, 3428)).toBe('Varrock');
    expect(regionName(3082, 3420)).toBe('Barbarian Village');
    expect(regionName(3094, 3491)).toBe('Edgeville');
    expect(regionName(2946, 3368)).toBe('Falador');
    expect(regionName(3014, 3224)).toBe('Port Sarim');
    expect(regionName(2956, 3214)).toBe('Rimmington');
    expect(regionName(2915, 3170)).toBe('Karamja');
    expect(regionName(2802, 3155)).toBe('Brimhaven');
    expect(formatPlace(2779, 3211)).toBe('Brimhaven (2779, 3211)');
    expect(formatPlace(2775, 3234, 1)).toBe('Brimhaven, floor 1 (2775, 3234)');
    expect(regionName(2808, 3441)).toBe('Catherby');
    expect(regionName(2757, 3477)).toBe('Camelot');
    expect(regionName(2725, 3493)).toBe("Seers' Village");
    expect(regionName(2615, 3332)).toBe('East Ardougne');
    expect(regionName(2525, 3305)).toBe('West Ardougne');
    expect(regionName(2612, 3093)).toBe('Yanille');
    expect(regionName(2895, 3455)).toBe('Taverley');
    expect(regionName(2895, 3545)).toBe('Burthorpe');
    expect(regionName(2445, 3424, 1)).toBe('Gnome Stronghold');
    expect(regionName(3088, 3555)).toBe('Wilderness (lvl 5)');
    expect(regionName(3096, 9867)).toBe('Underground/Dungeon');
  });

  test('formatPlace formats normal, upper-floor, and Wilderness coordinates', () => {
    expect(formatPlace(3222, 3218)).toBe('Lumbridge (3222, 3218)');
    expect(formatPlace(3208, 3220, 2)).toBe('Lumbridge, floor 2 (3208, 3220)');
    expect(formatPlace(3088, 3555)).toBe('Wilderness lvl 5 (3088, 3555)');
    expect(formatPlace(3096, 9867, 0)).toBe('Underground/Dungeon (3096, 9867)');
  });

  test('BANKS includes all 15 canonical F2P and Members banks', () => {
    expect(BANKS.length).toBe(15);
    expect(BANKS.find(b => b.name === 'Lumbridge Castle')).toEqual({ name: 'Lumbridge Castle', x: 3208, z: 3220, plane: 2 });
    expect(BANKS.find(b => b.name === 'Gnome Stronghold')).toEqual({ name: 'Gnome Stronghold', x: 2445, z: 3424, plane: 1, members: true });
  });

  test('nearestBank prefers plane 0 unless on Lumbridge Castle upper floors or Gnome Stronghold, and respects access boundaries', () => {
    // Ground floor Lumbridge avoids toll-gated Al Kharid and upper-floor Lumbridge Castle, picking Draynor.
    const fromLumbGround = nearestBank(3222, 3218, 0);
    expect(fromLumbGround.name).toBe('Draynor');
    expect(fromLumbGround.plane).toBe(0);

    // Upper floor of Lumbridge Castle picks Lumbridge Castle top bank.
    const fromLumbTop = nearestBank(3209, 3218, 2);
    expect(fromLumbTop.name).toBe('Lumbridge Castle');
    expect(fromLumbTop.plane).toBe(2);

    // Inside Al Kharid picks Al Kharid bank.
    expect(nearestBank(3280, 3180, 0).name).toBe('Al Kharid');

    // Inside Gnome Stronghold picks Gnome Stronghold bank (plane 1).
    const fromGnome = nearestBank(2450, 3420, 0);
    expect(fromGnome.name).toBe('Gnome Stronghold');
    expect(fromGnome.plane).toBe(1);

    // Outside Gnome Stronghold (e.g. East Ardougne) prefers plane 0 bank.
    const fromArdy = nearestBank(2610, 3330, 0);
    expect(fromArdy.name).toBe('Ardougne North');
    expect(fromArdy.plane).toBe(0);
  });
});
