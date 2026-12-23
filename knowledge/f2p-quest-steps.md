# Free-to-Play quest steps: Imp Catcher, Witch's Potion, Doric's Quest

Checked against the server code (vendor/rs-sdk at 871cca19a) and `knowledge/world/quests.json`, whose steps come from rs-sdk-bot runs that completed each quest. `lookup_game_data` kind `quest` gives the same data for every quest.

## Imp Catcher

- Start: talk to Wizard Mizgog, top floor of the Wizards' Tower, stand (3103, 3163). Choose "Give me a quest!", then "Give me a quest please." (wizard_mizgog.rs2:5, :42).
- Bring one black, red, white and yellow bead (item ids 1474, 1470, 1476, 1472). Talk to Mizgog again to hand them in. Reward: 1 QP, 875 Magic XP, amulet of accuracy.
- Beads drop only from imps: each colour has a 5 in 128 chance per kill (`drop tables/scripts/imp.rs2:12-19`). Expect about 26 kills per colour on average.
- Imp spawns (free-to-play, from `knowledge/world/npcs.json`):
  - Karamja, about 100 tiles west of the ship at Musa Point: 8 imps between (2832, 3163) and (2858, 3186). This is the densest group. Take the boat from Port Sarim (30 coins).
  - Falador: (2947, 3329), (2951, 3360), (3009, 3307), (3013, 3314) x2. Melzar's Maze: (2941, 3236).
  - Lumbridge: (3217, 3226); north of Lumbridge: (3214, 3281), (3240, 3307). Draynor: (3073, 3250).
  - Varrock and Edgeville: (3177, 3405), (3238, 3390), (3246, 3458), (3205, 3355), (3078, 3461), (3073, 3498), (3078, 3499), (3134, 3487).
  - Each spawn is one imp. Do not wait at one tile: a script that stands still is stopped by the progress watchdog. Walk between spawn tiles and attack any imp in `nearbyNpcs`. `helpers.nearestSites(sdk, 'imp', { limit: 5 })` lists spawn tiles by path.

## Witch's Potion

- Start: talk to Hetty in Rimmington, stand (2968, 3206). Choose "I am in search of a quest.", then "Yes help me become one with my darker side." (hetty.rs2:5, :45).
- Bring an onion, a rat's tail, burnt meat and an eye of newt (hetty.rs2:15).
  - Rat's tail: a rat drops one only during this quest, and only when you have none in the inventory or the bank (rat.rs2:8). Kill the rat in the house west of Hetty's, near (2957, 3203). Both houses have a shut door: Hetty's west door at (2965, 3206) and the rat house's north door at (2956, 3205). Open them first, or the attack cannot reach the rat.
  - Burnt meat: use cooked meat on a fire or a range. It burns every time, at any Cooking level (see fishing-and-cooking.md).
  - Eye of newt: the Port Sarim magic shop sells it (port_sarim.inv:50).
- Talk to Hetty to hand in the items, then drink from the cauldron at (2967, 3205). Reward: 1 QP, 325 Magic XP.

## Doric's Quest

- Start: talk to Doric in his house north of Falador, stand (2952, 3451). Choose "I wanted to use your anvils.", then "Yes, I will get you materials." (quest_doric.rs2:36, :55).
- Bring 6 clay, 4 copper ore and 2 iron ore (quest_doric.rs2:70-76). Iron ore needs Mining 15. Talk to Doric again to hand them in.
- Reward: 1 QP, 1,300 Mining XP, 180 coins.
