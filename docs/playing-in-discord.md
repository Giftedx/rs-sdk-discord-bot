# Play in Discord

Everyone in the bot's channel shares one game account. The bot runs one instruction at a time.
Use the channel that your guild (Discord server) chose for the bot.

**Requests are public.** Even when you get a private reply, the channel can see your request. Keep personal details and secrets out of it.

## Try your first request

1. Run `/help` or choose **How to Play** on the status card. Only you see the guide. Its examples match the account's skill levels.
2. Run `/status` to see what the account is doing. For a public answer, mention the bot and ask `What are you doing right now?`
3. Tell the bot what to try. For example, mention it and say `Chop and bank one bag of oak logs near Draynor, then stop`. You can also use `/queue` with the **instruction** option.
4. Watch for **Working on**. The bot edits that message as it plays. Check the [receipt](cards.md#follow-a-request) for the result, cost and changes to the account.

You can ask a question first. If the bot answers “Shall I try the nearby door?”, use Discord's Reply on that answer and say `yes` within two minutes.
Only the player who asked can accept the latest offer, once. If the conversation moves on, say the full request with any limits you want.

**Continuing** means the next step is queued behind other requests. **Unfinished** means the bot stopped with work left. Check the reason before asking it to continue.
Reply to your own **Unfinished** result with `continue` within 24 hours to start a new request with the original limits. If the bot says **Needs your input**, reply with the missing detail, such as `continue with the west gate`. When several requests could match, use Discord’s Reply or write the full instruction. A shared goal has its own progress in `/goal`.

**Reply** gives an answer. **Done** means the bot reports that it met your request. **Unsuccessful** means it tried and fell short. **Unverified** means it lacks evidence. If you asked for one try, a locked door can end the request. If you asked to get inside, the bot still needs to show that it got through.

## Commands and access

Anyone in the channel can watch the public status card.
If the guild requires a player role, you need it for requests, questions and votes.
An operator can manage work without that role.

| Command | Who | What it does |
| --- | --- | --- |
| `/help` | Anyone | Opens **How to Play** with eight examples. |
| `/status` | Player or operator | Shows private details, the queue, timers and controls. |
| `/queue` | Player | Lists the queue with request IDs. Add **instruction** to send a request. |
| `/cancel` | Player or operator | Removes your last request in queue order. Use `/cancel id:42` to specify a request by ID. |
| `/stop` | Player or operator | Stops current work and cancels queued continuations, even for other players. |
| `/goal` | Player or operator | Shows the goal that the AI set. For measurable goals, it also shows progress and autopilot status. |
| `/goal clear:true` | Player or operator | Clears the shared goal and stops autopilot. An active player instruction can continue. |
| `/pause` | Operator | Switches between pause and resume. Use `/pause paused:true` to pause or `/pause paused:false` to resume. |

**Autopilot** repeats a saved script without a model call. If another request runs between repeats, `/stop` can leave autopilot active.
Use `/goal clear:true` to end it.

While paused, the bot accepts requests but starts no new work.
**Pause** also ends autopilot and cancels queued continuations.
To interrupt the current instruction too, use `/stop`.
In **Status**, operators can choose **Pause** or **Resume**. They can remove timers with **Cancel timer** and cancel other players' requests by ID.

## Vote, cancel or stop

Use `/cancel` for a request that has yet to start. If you mention the bot and say `cancel`, it treats that as `/stop`.

For votes and cancellations, react to the original message or the bot's public queue notice.

- **👍 Vote.** Move another player's request up one place. Votes cannot displace automatic safety checks. Each player gets one vote per request. Votes survive a restart.
- **❌ or ✖️ Cancel.** Remove your own request before it starts. You can also choose **Cancel** in **Status**.
- **Stop.** Once work starts, choose **Stop** on the **Working on** message to interrupt that request.

## Read the status card

The bot normally pins the public status card. It checks for changes every 15 seconds during an instruction.
The meters show health, prayer points and run energy. The card highlights health at 25% or less, empty prayer or energy, and a full bag.
When a prayer is active, its name and icon appear below the meters. The bag shows how many slots are free.
During combat the card can show the opponent's portrait, level and health. The game must identify the NPC and show its health bar.

Players and operators can use these buttons for a private reply.

- **Status** shows the same details as `/status`.
- **Skills** shows your levels and XP bars. The card highlights the closest level and up to three upcoming unlocks, ranked by XP left. The pictures show what you can do at that level, even if you still need the tools. The button shows the skill with the most XP gained in the last 15 minutes.
- **Inventory** shows free slots and how much HP the food in your bag can restore. Spellbook icons show how many casts your runes can supply for each teleport. The spells share those runes. Travel restrictions still apply.
- **Equipment** shows a rotating view of the outfit. Open it again after a gear change.
- **Dialogue** shows up to six recent pages of NPC and player speech from this game session. The portraits take turns speaking when the game supplies their animations. The card excludes menus and player chat. The completion message can also show new dialogue from that request.
- **Prayer** highlights active prayers in gold. Each locked prayer shows the level you need. The button only shows information.
- **Nearby** shows up to eight NPCs, eight players and eight items on the ground. Look for **Bank** or **Trade** under a portrait. Fishing spots show the methods available there.
  - Match the map symbols to the landmarks below the map. Arrows point from your tile toward each entry. **Here** means the same tile. The distance in tiles ignores obstacles.
  - The red pin marks your position. Yellow dots mark NPCs, white dots mark players and red dots mark items. A gold line shows recent movement when available. Open the card again to see what moved.
- **Quests** shows the quest journal. Gold marks highlight entries from the most recent day the bot recorded a quest, including checks on older quests. The pictures come from the game's completion scrolls. Check **Inventory** for items you actually received.
- **Bank** and **Market (GE)** show the last bank contents and Grand Exchange offers the bot saw. These can be out of date.

If the bot has never seen the bank, **Go check the bank** queues a real trip. It requires player access.
After the account arrives, choose **Bank** again.

When available, **Adventure Log** opens the event thread. **Gallery** opens the thread with pictures of milestones and deaths.

## If nothing happens

- **No slash commands.** Mention the bot or reply to it in plain words. For requests, ✅ means started, ⏳ means queued and ⏸️ means paused.
- **Missed message.** If the bot reads the whole channel, react 🤖 to your own missed message within 10 minutes. The bot can retry it once. A restart clears missed messages.
- **Request limit.** Keep requests within 1,000 characters. Some emoji count as two. By default, wait 30 seconds between requests. The default queue holds five requests, at most two per player.
- **Confirmation prompt.** In open channels, the bot can ask for confirmation before it queues a potentially destructive request. Choose **Confirm** or **Cancel** within 60 seconds.
- **Logged out (idle).** The next instruction starts login. A status check leaves the account at rest.

See [bot settings](running-the-bot.md#settings-reference) or return to the [documentation index](README.md).
