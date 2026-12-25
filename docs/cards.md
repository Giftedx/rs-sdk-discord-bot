# Discord cards

[Play in Discord](playing-in-discord.md) · [Our Story](#remember-who-helped) · [Skills](#check-progress) · [Daily recap](#catch-up-on-the-day) · [Render the cards](#render-the-cards) · [Card types](#all-card-types) · [Docs](README.md)

These PNGs come from the [card tab](../src/gamelink/card-tab.ts) and [sample data](../src/cards/samples.ts).
The examples use invented requests, times and XP. They omit game frames and sprites. Skill badges show letters and item slots can look empty.

## Follow a request

**While the bot plays**, look at the public status card. It names the place and shows the live view of the game. Under the view come the request that runs now, with the player who asked, and the requests that follow. Here Robin's request chops willows. Alex's trout comes next with two votes, and then Sam's quest.

<a href="assets/card-live-status.png"><img src="assets/card-live-status.png" width="548" alt="Sample status card in Draynor Village. Robin's request chops willows until 40 Woodcutting. Next: Alex's trout with two votes, then Sam's quest. The goal bar shows 31 of 40, about 18 minutes left."></a>

**When a request ends**, read the receipt. It takes the place of **Working on**, or it comes as a reply to you after two minutes or more. In this separate example, Robin set a price limit and a stopping point. The account spent one coin and stopped with 20 logs. **The game shows** lists the facts that the bot found in the game. The red seal means that the game proves every part.

<a href="assets/card-receipt.png"><img src="assets/card-receipt.png" width="548" alt="Sample receipt. A tinderbox cost 1 of the 5 coins allowed. Robin gained 20 oak logs and 750 Woodcutting XP. Two facts have check marks, and a red seal says Proven."></a>

Check [what each result means](playing-in-discord.md#read-the-result) before you repeat a request. Short replies can include the current portrait even if Discord shows an older avatar.

## Pick the next move

**What next?** opens the notice board. Each note is a request that fits the account, with the reason below it. While the account rests, the ideas come from its last state before the logout. If the bot has no such state, or during a login, the board can show starter ideas. The buttons under the board send the requests.

<a href="assets/card-board.png"><img src="assets/card-board.png" width="560" alt="Sample notice board with five notes: finish the Demon Slayer quest, finish our Slayer task, get 61 Woodcutting, start the Imp Catcher quest and bank everything."></a>

The bot makes the ideas from the game state. It uses no model call. New quests on the board need no skill level and no other quest.
In Discord, each note also shows a game picture.

## Inspect the account

Use the [status card buttons](playing-in-discord.md#read-the-status-card) for private replies.
**Status** gives you the picture of the public status card, with the queue, the timers and your **Cancel** buttons.
**More…** opens **Equipment**, **Nearby**, **Prayer**, **Dialogue** and **Market (GE)**, and the links to the threads.

**Inventory** shows free slots, food and teleport spells. The heart shows how much HP the food can restore across all remaining bites.
For example, a whole cake has three bites of 4 HP each. The bar shows current HP. Eating at full health gives no extra HP.
The total counts only foods with a fixed healing value in the game's normal food table.

The spellbook icons show which teleports the current Magic level, carried runes and equipped staff can supply.
Each count uses the same rune stacks. If two spells each need the last law rune, you can cast only one of them.
The card lists membership, quest and scroll requirements. It cannot tell whether you meet those requirements or can teleport from your current tile.
The bot hides each section when there are no matching supplies.

**Equipment** shows a full turn of the character in a looping GIF. The bot uses the game's models, colours and idle poses.
If the animation fails, the bot tries a still picture.
The ring and ammunition appear only in their slots. If the gear changes during the check, the card omits the model.

**Dialogue** shows recent speech in reading order. NPC portraits appear on the left and the adventurer appears on the right.
When the game supplies a supported expression, the portraits take turns speaking in a looping GIF.
Each portrait uses the game's head and mouth movements. The player portrait shows the current appearance.
If the client omits the NPC model, the bot uses a name only when it matches one nearby NPC type.
If the animation is unavailable, the card keeps the still portrait or text. Long conversations show the last six available pages.

**Nearby** names the area when the bot recognises it. The map shows up to six different landmarks on the current floor.
The bot looks for map symbols within 32 tiles and lists the closest ones that fit. A short line connects a displaced symbol to its tile.
The arrows and distances point to the original map tiles. A wall or river can make the walk longer.
The symbols come from the game map. They cannot tell you if a shop is open or a quest is available.

The bot draws NPC faces from the game's dialogue models. For creatures without a dialogue model, it uses the standing pose.
Fishing spots with two known methods show the corresponding tools. These icons describe the spot. Check **Inventory** to see what you carry.
If the game art is unavailable, the names and distances still appear.

**Quests** pairs each recorded quest with the object from its completion scroll. The journal keeps names and points visible when space is tight or a model is missing.
Gold marks show the latest recording date in UTC. This can include quests that the bot confirmed later through dialogue.
The receipt can show up to three new quest completions with their points and the game's red rosette.
It needs a fresh completion alert and a new name that matches the quest list. Confirming an older quest adds it to the journal only.

## Remember who helped

One account, many players. **Our Story** keeps the levels, quests and deaths of the account, with the player whose request led to each one.

<a href="assets/card-story.png"><img src="assets/card-story.png" width="560" alt="Sample story, day 24. Six players of nine with their levels, quests and requests. The latest feats start with Slayer 38 to 49, thanks to Robin."></a>

Choose **Our Story** on the status card, use `/story` or ask `show our story`.
Each shield gets its colour and pattern from the player's name. Several levels of one skill in a day make one line. Levels from a player's request and levels without a player get separate lines.
The card shows the newest eight lines and counts the older ones.
A feat of autopilot, a timer or a trigger has no name. A death has no name either.
After an upgrade, the story starts with the events and requests that the database still holds. An old request without a user ID names a player only if one known player used that display name.
A player can remove their name with `/story forget_me:true`.

A milestone post thanks the player too. The daily recap lists up to four heroes of the day.

## Follow a quest

Choose **Quests** on the status card or ask `what is the next step of the quest?`.
The card shows up to three open quests as pages of the game's quest journal. The game strikes out a finished step. The dark lines are what is left to do.

<img src="assets/card-quests.png" width="560" alt="Sample quest journal with 5 of 69 quests done. Biohazard has six finished steps and one open step. Witch's House and Sheep Shearer are also in progress.">

The bot reads the pages after a request, when the account stands still. While the account rests, the card shows the last read and its age.

## Check progress

Choose **Skills** on the status card for a private view. A pair of numbers shows the current and base levels.
The bars show XP toward the next base level. A temporary boost or drain changes only the first number.
**Closest level** skips skills with no XP and skills at level 99. The bot uses the XP table from the rs-sdk game client.

<img src="assets/card-skills.png" width="560" alt="Sample Skills card with total level 450. Herblore needs 28 XP to reach level 17.">

**Closest unlocks** ranks up to three trained skills by the XP still needed for their next unlock.
The card reads the game's level-up messages and uses the same item pictures, spellbook icons and prayers.
For example, Fishing 40 shows a lobster and a lobster pot. The pictures show what the level allows.
Check **Inventory** for what the player actually carries. Some activities also need a quest or membership.

A milestone post shows the new level and XP to the next one. If the player crossed a skill requirement,
the milestone and request receipt can show up to two unlocks. Otherwise the milestone looks ahead to the next unlock.
Missing game files leave the usual skill numbers and XP bars in place.

<img src="assets/card-level-up.png" width="560" alt="Sample milestone. Woodcutting reached 31 with 570 XP left to level 32.">

## Catch up on the day

The daily recap covers the last 24 hours: the XP, the best feats and the players whose requests did the most.
The chart shows when the account earned the XP. Each column is one hour. The three best skills have their own colour, and grey is every other skill.
The [operator settings](running-the-bot.md#settings-reference) control the recap time in UTC.

<img src="assets/card-daily-recap.png" width="600" alt="Sample recap of Friday, 27 November 2026. 55,200 XP, three level-ups, six requests and one death. The best feat is Firemaking 34 to 36, thanks to Robin. Robin and Alex are the heroes of the day.">

<img src="assets/card-xp-chart.png" width="600" alt="A column for each of 24 hours. Woodcutting gave 44,640 XP and Firemaking gave 10,560 XP of the total of 55,200. The best hour has 3,557 XP.">

## Render the cards

Use Bun 1.5.0 and a non-root account. A [source ZIP](../README.md#try-it) is enough. On Ubuntu, install the [Chrome libraries](development.md#prepare-linux-or-wsl2-ubuntu) first.

1. From the project root, install the dependencies and Chrome for Testing.

   ```sh
   bun install --frozen-lockfile
   bunx puppeteer browsers install chrome
   ```

2. Draw the cards. The command needs no game login or Discord access. To use another folder, add its path.

   ```sh
   bun run cards
   ```

3. Open `measurements/cards/story.png`. The [script](../scripts/draw-cards.ts) writes one PNG for each of the 19 card types. A repeat run replaces files with the same names.

If you see a browser error, check the [Chromium test guidance](development.md#tests-that-launch-chromium). Keep the sandbox on.
If the game files are present, the renderer can use skill sprites. Keep the generated files local.

## All card types

| Where to look | Card types |
| --- | --- |
| Public status, private `/status`, and results | `live_status`, `instruction_receipt` |
| Milestones and deaths | `level_up`, `death` |
| Daily recap | `daily_recap`, `xp_chart` |
| Status card buttons | `board`, `story`, `skills`, `inventory`, `bank`, `quests` |
| **More…** on the status card | `equipment`, `nearby`, `prayer`, `dialogue`, `ge` |
| Questions about shops, prayers or trades | `shop`, `prayer`, `trade` |

Bank, market, shop and trade data can be stale. A trade card only shows information.
See the [card schema](../src/cards/schema.ts) for dimensions and frame limits, or [how the bot builds a reply](../src/bot/info-cards.ts) for the data sources.
