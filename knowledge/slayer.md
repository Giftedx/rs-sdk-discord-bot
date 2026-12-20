# Slayer

Checked against the server code (vendor/rs-sdk at 871cca19a, `skill_slayer/` and `area_slayer/`).

- Slayer is active on this server. Talk to a **Slayer Master** (`Talk-to`) for a monster assignment. Each on-task kill gives Slayer XP equal to the monster's hitpoints times this server's **10x** Slayer rate; off-task kills give 0 Slayer XP.
- Your first task also grants an **Enchanted gem** (`Activate` to check your current task, kills remaining, tips, and best Slayer Master). When you finish, the game sends: `"You've completed your task, return to a Slayer Master."`
- Many Slayer monsters drop valuable unidentified herbs, runes, noted rune essence, clue scrolls, and rare gear (plus food on some tasks). Call `inspect_npc` before preparing so you bring the right supplies and leave inventory space for loot.
- Main Slayer dungeons: **Slayer Tower** (NW of Canifis, entrance double doors around `(3428, 3535)`, needs Priest in Peril for Morytania) and **Fremennik Slayer Dungeon** (near Rellekka, cave entrance at `(2796, 3615)` teleporting to `(2808, 10002)`).

## Slayer Masters

Talk to a Slayer Master for a task. Every Slayer Master also sells Slayer equipment (`Trade`).

| Master | Location | Coordinates | Combat req | Notes |
|--------|----------|-------------|------------|-------|
| Turael | Burthorpe | `(2931, 3536)` | None | Starter master; can replace a non-Turael task with an easier one |
| Mazchna | Canifis | `(3511, 3509)` | None | Rec. Combat 20+; requires Priest in Peril |
| Vannaka | Edgeville Dungeon | `(3147, 9914)` | None | Rec. Combat 40+ |
| Chaeldar | Zanaris | `(3212, 9551)` | Combat 70 | Requires Lost City |
| Duradel | Shilo Village | `(2869, 2982)`, floor 1 | Combat 100 | Upstairs; requires Shilo Village |

- Quest gates on assignable tasks: Priest in Peril (Morytania monsters), Lost City (Otherworldly beings), Legends' Quest (Shadow warriors), Horror from the Deep (Dagannoth), and Regicide (Elves).

## Slayer Equipment and Shop

Every Slayer Master's `Trade` option opens the shared **Slayer Equipment** shop (`slayershop`):

| Item | Price | Wield/wear req | Purpose |
|------|-------|----------------|---------|
| Enchanted gem | 1 gp | None | Check task progress, tips, and best master |
| Facemask | 200 gp | Slayer 10 | Head protection |
| Earmuffs | 200 gp | Slayer 15 | Protection for Banshees |
| Mirror shield | 5,000 gp | Slayer 25, Defence 20 | Protection for Cockatrices and Basilisks |
| Bag of salt | 10 gp | None (stackable) | Use on Rockslugs near death to finish them |
| Rock hammer | 500 gp | None | Use on Gargoyles near death to finish them |
| Broad arrows | 1 gp | Slayer 55, Ranged 50 | Damages Turoths and Kurasks |
| Leaf-bladed spear | 31,000 gp | Slayer 55, Attack 50 | Damages Turoths and Kurasks |
| Slayer's staff | 21,000 gp | Slayer 55, Magic 50 | Casts Magic Dart (damages Turoths and Kurasks) |
| Nose peg | 200 gp | Slayer 60 | Protection for Aberrant specters |

## Slayer Monsters and Locations

Below the required Slayer level, attacks hit 0. ST = Slayer Tower, FD = Fremennik Slayer Dungeon.

| Lvl | Monster | Loc | Requirement |
|-----|---------|-----|-------------|
| 5 | Crawling hand | ST 0 | — |
| 10 | Cave crawler | FD | — |
| 15 | Banshee | ST 0 | Wear Earmuffs |
| 20 | Rockslug | FD | Bag of salt (finish) |
| 25 | Cockatrice | FD | Wear Mirror shield |
| 30 | Pyrefiend | FD | — |
| 40 | Basilisk | FD | Wear Mirror shield |
| 45 | Infernal mage | ST 1 | — |
| 50 | Bloodveld | ST 1 | — |
| 52 | Jelly | FD | — |
| 55 | Turoth | FD | Leaf-bladed spear / Broad arrows / Magic Dart |
| 60 | Aberrant specter | ST 1 | Wear Nose peg |
| 70 | Kurask | FD | Leaf-bladed spear / Broad arrows / Magic Dart |
| 75 | Gargoyle | ST 2 | Rock hammer (finish) |
| 80 | Nechryael | ST 2 | — |
| 85 | Abyssal demon | ST 2 | — |

- Dust devils (Slayer 65 in scripts) have no map spawns and are not assigned on this server.
- Without Earmuffs, Mirror shield, or Nose peg, those monsters rapidly drain stats and can kill high-level players.
- Script gotcha: match `/^aberrant specter$/i` (spelled `"specter"` in server configs).
