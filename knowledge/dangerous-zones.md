# Dangerous zones and aggressive NPCs

Checked against the server code (vendor/rs-sdk at 871cca19a, `all.npc`, `npc/scripts/`, `area_wilderness/`, and `area_draynor/`).

The generated wiki pages list several hazardous NPCs as `Aggressive: No` because they use `huntmode=ranged` or `huntmode=cowardly` instead of `huntmode=aggressive`. Treat all entries below as hostile.

Outside the Wilderness, an NPC with the hunt mode `ranged` or `cowardly` ignores you when your combat level is more than 2 times its level (Npc.ts, `checkNotTooStrong`). `aggressive` and `aggressive_melee` have no such limit.

## Overworld road and town hazards

| Threat | Combat | Hunt mode | Where | Safe avoidance |
|--------|--------|-----------|-------|----------------|
| Dark wizard (`bearded_dark_wizard` / `young_dark_wizard`) | 20 / 7 | `ranged` (range 5 / 3, casts Earth/Water Strike; level 20 attacks at combat 40 or lower, level 7 at 14 or lower) | South Varrock stone circle (~3225, 3374), south of Lumbridge/Draynor path (3084, 3236) | Route around the stone circle when entering Varrock from the south; stay north of `z = 3240` when walking between Lumbridge cows and Draynor Bank (3092, 3243). |
| Jail guard | 26 | `aggressive_melee` (range 5, attacks at every combat level) | Around the Draynor Village jail: (3109, 3237), (3120, 3238), (3121, 3249), (3127, 3248) | Two of the four stand north of the building. Pass at `z >= 3260`, or along the shore at `z <= 3215`. `helpers.safeWalkTo` does this. |
| Draynor Manor dead trees | — | Zone timer (1 dmg / 5 ticks) | Manor courtyard (`0_48_52_40_8` area) | Do not idle next to the dead trees outside Draynor Manor. |
| Highwayman | 5 | `ranged` (range 5, attacks at combat 10 or lower) | South of Falador (~3007, 3273), north of Draynor Village (~3110, 3295) | Bring food or run past if low combat. |
| Mugger | 6 | `cowardly` (range 5, attacks at combat 12 or lower) | Southwest of Varrock (~3175, 3361), SE Varrock (~3249, 3391), Port Sarim/Rimmington (~3018, 3185) | Walk past or gain combat 13. |
| Scorpion | 14 | `cowardly` (attacks at combat 28 or lower) | Al Kharid mine (~3298, 3305 and 3301, 3290), south Al Kharid (~3280, 3145) | Carry food when mining in Al Kharid below combat 29. |

## Dungeons, bosses, and Wilderness

- **Asgarnian Ice Dungeon** (south of Port Sarim): Ice Warriors (level 57) and Ice Giants (level 53) are near the blurite rocks; carry food and run past if doing The Knight's Sword.
- **Karamja Volcano / Crandor**: Lesser Demons (level 82) guard the dungeon; **Elvarg** (level 83) requires a **Dragonfire shield** (and Protect from Magic does not replace it safely without high HP/food).
- **Wilderness**: Begins at `z >= 3520` on the surface (`z >= 9920` in Edgeville Dungeon), with a warning trigger at `z >= 3512` / `9912`. Wilderness level increases by 1 every 8 tiles north. PvP combat is enabled and a skulled death loses all carried items (1 kept only with Protect Item).
