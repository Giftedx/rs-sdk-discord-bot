# Runecrafting

Checked against the server code (vendor/rs-sdk at 871cca19a, `skill_runecraft/` and `quest_runemysteries/`).

## Unlock and essence mining

- **Rune Mysteries** is required before **Aubury** (SE Varrock) or **Head Wizard Sedridor** (Wizards' Tower basement) will teleport you to the Rune Essence mine.
- Start Rune Mysteries with **Duke Horacio** (Lumbridge Castle, 2nd floor) for the Air talisman, bring it to **Sedridor** (Wizards' Tower basement), deliver the research package to **Aubury** (SE Varrock), and return Aubury's research notes to **Sedridor**.
- Mining essence (`blankrune`, called **Rune essence**) requires Mining 1 and any pickaxe. **Pure essence does not exist** on this 2004 server. Leave the mine via the portal (`blankrunestone_exit_portal`).

## Entering altars and crafting runes

- **Tiaras do not exist** on this server. You enter **Mysterious ruins** by **using the matching talisman on the ruins** (`useItemOnLoc`), not by left-clicking Enter.
- Inside the temple, click **Craft-rune** on the **Altar** (or use Rune essence on it) to bind all carried essence, then leave through the **Portal**.

| Rune | Level | XP / ess | 2x level (step) | World | Ruins coords |
|------|-------|----------|-----------------|-------|--------------|
| Air rune | 1 | 5.0 | 11 (+11) | F2P | (2985, 3292) south of Falador |
| Mind rune | 2 | 5.5 | 14 (+14) | F2P | (2982, 3514) north of Falador / Ice Mountain |
| Water rune | 5 | 6.0 | 19 (+19) | F2P | (3185, 3165) Lumbridge Swamp |
| Earth rune | 9 | 6.5 | 26 (+26) | F2P | (3306, 3474) NE of Varrock |
| Fire rune | 14 | 7.0 | 35 (+35) | F2P | (3313, 3255) north of Al Kharid Duel Arena |
| Body rune | 20 | 7.5 | 46 (+46) | F2P | (3053, 3445) west of Barbarian Village |
| Cosmic rune | 27 | 8.0 | 59 (+59) | Members | Zanaris |
| Chaos rune | 35 | 8.5 | 74 (+74) | Members | (3060, 3591) Wilderness |
| Nature rune | 44 | 9.0 | 91 (+91) | Members | (2869, 3019) Karamja |
| Law rune | 54 | 9.5 | — | Members | (2858, 3381) Entrana (no weapons/armour) |

- **Death, Soul, and Blood runes cannot be crafted**: the soul and blood altars have no `rune_type` in `runecraft.loc`, and there are no death ruins on the map. Combination runes do not exist.
- Multiple runes per essence use `floor(level / step) + 1` (e.g., 2x Air at 11, 3x at 22, 4x at 33).
