# Travel: boats, the Al Kharid toll gate, and banks

Checked against the server code (vendor/rs-sdk at 10232fe06) and `knowledge/world/travel.json` and `crossings.json`. `lookup_game_data` kind `travel` lists every boat, cart, toll and glider with its NPC, answers and fare.

## Al Kharid toll gate

- The gate at (3268, 3227) and (3268, 3228) is the way between Lumbridge and Al Kharid. Open the gate or talk to a Border Guard, then choose "Yes, ok." and pay 10 coins. The guard moves you through (border_gate.rs2:28, :53).
- After Prince Ali Rescue the toll is free and there is no question.
- `helpers.safeWalkTo` and `helpers.walkRoute` pay the toll by themselves when a leg crosses the fence. With fewer than 10 coins they stop with a reason. Pass `crossings: false` to turn this off.
- North of z 3290 there is no toll: the Al Kharid mine is open from the Varrock side. With fewer than 10 coins, walk from Lumbridge north to about (3268, 3330), then south through the mine (Scorpions, level 14) to the Al Kharid bank. That is about 350 tiles.

## Boats

- Port Sarim to Karamja (Musa Point): Captain Tobias (3028, 3216), Seaman Lorris or Seaman Thresnor. Choose "Yes please.", fare 30 coins. You land on the ship deck (floor 1); cross the gangplank to get off (sailors.rs2).
- Karamja (Musa Point) to Port Sarim: a Customs officer near (2953, 3147), fare 30 coins. The officer takes Karamja rum away.
- Brimhaven to East Ardougne: a Customs officer near (2772, 3225), fare 30 coins. This ship does not go to Port Sarim (customs_officer.rs2).
- Port Sarim to Entrana: Monk of Entrana (3045, 3236), free, but no weapons or armour may be carried or worn. That includes axes, pickaxes, staves, capes, gloves and armoured boots (monk_of_entrana.rs2:26). Bank them first.
- In a job: `helpers.sail(bot, sdk, 'karamja')`, `'port sarim'`, `'ardougne'` or `'entrana'` talks to the sailor, answers, pays and gets off the ship.

## Banks

- For a dungeon, a cave, an upper floor or an island, use `helpers.travelTo(bot, sdk, { x, z, level })`. It knows the ladders, stairs, trapdoors and webs of the game scripts. It stops with `reason: 'trip'` before a boat or a glider: pay and land, then call it again. `helpers.planRoute(sdk, dest)` shows the steps and moves nothing.
- A door on the way can be locked, and the plan does not show that. If the walk to a door fails, look up the quest or the key.
- When a player names a bank or a place, go to exactly that one: `helpers.ensureBank(bot, sdk, { bank: 'Falador East' })` or `helpers.safeWalkTo(bot, sdk, 'falador east bank')`.
- Otherwise use the nearest bank by path: `helpers.ensureBank(bot, sdk)` uses `helpers.nearestBank(sdk)`, which knows all 24 banks in `knowledge/world/banks.json`. It leaves out banks behind an unmet quest or skill requirement and banks on another island.
- From Lumbridge the nearest bank by path is Al Kharid (through the toll gate) when you carry 10 coins, else Draynor. Lumbridge itself has no bank on any floor.
- On Karamja there is no bank you can use without a quest: sail back to Port Sarim first.
