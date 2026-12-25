# Play in Discord

[First request](#try-your-first-request) · [Results](#read-the-result) · [Commands](#commands-and-access) · [Votes](#vote-cancel-or-stop) · [Troubleshooting](#if-nothing-happens)

Everyone in the bot's channel shares one game account. The bot works on one request at a time.
Use the channel that your guild (Discord server) chose for the bot.

**Requests are public.** Keep personal details and secrets out of the channel. Only you see the replies to slash commands.

If your guild needs the bot, ask the person who runs it to [review the hosting requirements](running-the-bot.md#what-you-need).

## Try your first request

1. Use `/help` or choose **How to Play** on the status card. Some examples match the account’s levels, even while it rests.
2. Use `/status` to check the current work and queue.
3. Mention the bot and say `Chop trees near Lumbridge and bank the logs`. A new account can do this. Oak logs need level 15 Woodcutting. You can also use the **request** option of `/queue`.
4. Watch for **Working on**. The bot edits that message as it plays. If the request has to wait, check `/queue`.
5. Read the [receipt](cards.md#follow-a-request). **The game shows** lists what the bot checked in the game.
6. Choose a button under the result, or **What next?** for more ideas.

### Ask before you act

| What you say to the bot | What you ask it to do |
| --- | --- |
| `Can we get through that door?` | Answer a question. The question alone gives no permission to act. |
| `Try the door once and stop.` | Make one attempt. A locked door can still satisfy this request. |
| `Find a way inside.` | Get inside. A single attempt at a locked door falls short. |

You can also ask about the game. Try `where is the nearest anvil?`, `how far is Falador?`, `how strong is a black knight?` or `what level do I need for willow logs?`.

The answer can end with an offer, such as “Shall I try the door?”. Choose **Yes, do it** under it, or say `yes`, within two minutes.
Only the player who asked can accept the latest offer, once. To set a limit, send the full request instead.

## Read the result

A short request turns **Working on** into the result. When the end comes two minutes or more after you asked, the result is a new message that names you, and Discord notifies you. So you can leave the channel while the bot plays.

| Message or receipt | What to do next |
| --- | --- |
| **Reply** | Read the answer. Send a request if you want the bot to act. |
| **Continuing** | Wait. The next step is already in the queue, behind the requests that wait. To end it, choose **Stop** or reply `stop` to this message. |
| **Needs your input** | Reply to it with your choice, for example `the west gate`. You can also choose **Answer** and type it there. The bot keeps your first request and its limits. |
| **Unfinished** | Read why the bot stopped. To resume, choose **Continue** or reply `continue`. |
| **Done** or **Request complete** | Compare the reported result with your request. Check `/goal` separately for a shared goal. |
| **Unsuccessful** | The bot tried and fell short. Check what happened. Then choose **Try again** or change the plan. |
| **Unverified** | You get the report, but the bot could not check all of it in the game. Look at the account first. The button for this request sends the whole request again. |
| **Not started** | The game, or a used-up budget, kept the bot from starting. The message says why. Choose **Try again** when the status card says **Ready**. |
| **Stopped** or **Failed** (receipt shows **Request stopped** or **Request failed**) | Check for changes that took place before the interruption or error. |

### What the game shows

The AI can be wrong about its own work. So the bot compares each part of your request with the game.

| Mark | Meaning |
| --- | --- |
| Green check mark | The game shows that this part happened. |
| Red cross | The game shows that this part did not happen. |
| Grey dash | The bot could not check this part. |

If the request is done and every line has a check mark, the receipt gets the red **Proven** seal.
The bot cannot check limits such as `without food` or `keep the key`, words such as `in full rune` and `for Bob`, or a place that its map does not know. Such words get a grey line, and the receipt gets no seal.

The bot can check places, levels, XP, items, purchases and sales, bank deposits, quests, Slayer tasks, kills and talks with a character.
For a result the bot can check, give a clear target. Examples include `Get 40 Fishing`, `Kill 20 cows` and `Bank 20 oak logs`.
To check a deposit, the bot needs the bank counts from before and after it.
For a quest, give its name: `Finish the Biohazard quest`. The quest list of the game then proves the result.

The receipt shows changes to items you carry or wear. **Bank ·** marks a separate change in bank stock.
If you collect a log and burn it in the same step, the receipt shows no extra log.

### Take it further

Every player who can send requests can use the buttons under a result.

- **Continue**, **Try again**, **Do it again** and **Answer** start a new request with the original words and limits. Each result can go further once, within 24 hours. The answer to a question needs no wait between requests.
- An idea button sends that idea as a request. Only the newest result shows ideas. If the account has moved on, the words change with it: `Get 31 Woodcutting` becomes `Get 32 Woodcutting`. The ideas fit the account: an open quest, a Slayer task or a level that is close.
- **What next?** opens the [notice board](cards.md#pick-the-next-move) with up to five ideas. You can also ask `what should we do next?`.

The usual role, queue and confirmation rules apply. The queue notice names the player who pressed the button.
You can also say `continue`, `go on` or `try again`. That means your last result, or the one that you reply to. Add what the bot needs to know: `continue with the west gate`. If the result has expired, send the full request again.

## Commands and access

Anyone in the channel can watch the public status card.
If the guild requires a player role, you need it for requests, questions and votes. A refusal names the role.
An operator can manage work without that role.
Discord offers the commands in every channel of the server. Use them in the channel of the bot. Anywhere else, the bot tells you which channel that is.

| Command | Who | What it does |
| --- | --- | --- |
| `/help` | Anyone | Opens **How to Play** with eight examples. |
| `/status` | Player or operator | Shows private details, the queue, timers and controls. |
| `/queue` | Player | Shows what waits: each request with its ID, its player and its votes. Add **request** to send one. |
| `/cancel` | Player or operator | Takes back your newest request that waits, or its next step. Use `/cancel id:42` to specify a request by ID. |
| `/stop` | Player or operator | Stops current work and every next step that waits, even for other players. The reply names them. |
| `/goal` | Player or operator | Shows the goal that the AI set. For measurable goals, it also shows progress and autopilot status. |
| `/goal clear:true` | Player or operator | Clears the shared goal and stops autopilot. A player's request that runs can go on. |
| `/story` | Player or operator | Shows our story: the latest feats and the players whose requests made them. |
| `/story forget_me:true` | Anyone | Takes your name out of the story. It comes back when a request of yours does something new. |
| `/pause` | Operator | Switches between pause and resume. Use `/pause paused:true` to pause or `/pause paused:false` to resume. |

**Autopilot** repeats a saved script without a model call. If another request runs between repeats, `/stop` can leave autopilot active.
Use `/goal clear:true` to end it.
Autopilot stops after two failed runs in a row. A run without verified progress toward its target counts as a failure.
For a level goal, XP in that skill counts even before the next level.

While paused, the bot accepts requests but starts no new work. Each “Queued” notice says so.
**Pause** also ends autopilot and each next step that waits. The answer says when it ended autopilot.
To end the request that runs too, use `/stop`.
In **Status**, operators can choose **Pause** or **Resume**. They can remove timers with **Cancel timer** and cancel other players' requests by ID.

## Vote, cancel or stop

**Stop** ends work that runs. **Cancel** takes back what is yours. A reply means the request of that message and no other work.

| What you do | What ends |
| --- | --- |
| Choose **Stop** on **Working on** or on a **Continuing** result, or reply `stop` to any message of a request | That request. Other requests go on, also when it has already ended. |
| Reply `cancel` to any message of a request | The same request. If it has already ended, nothing changes. |
| Use `/cancel` | Your newest request that waits. Work that runs goes on. |
| Say `cancel` | The same, while the bot works for somebody else. If your own request runs, or none of yours waits, it means `stop`. |
| Say `cancel my request` | Your newest request that waits, else your request that runs. The work of other players goes on. |
| Say `stop`, or use `/stop` | The work that runs, and each next step that waits, also for other players. They can say `continue`. If nothing runs yet, for example during a login: your newest request that waits. |

The messages of a request are your own message, **Working on** and its result. Only you or an operator can take your waiting request out of the queue. When an operator does, the bot says so in the channel.
`stop` and `cancel` also take back what you sent a moment before, while the bot still reads it. That message gets ❌. `cancel` takes back a request that waits for **Confirm** too.
If the bot reads the whole channel, your own request needs no mention: say `stop` while it runs, or reply `cancel` to your message. Else mention the bot too.

For votes and cancellations, react to the original message or the bot's public queue notice.

- **👍 Vote.** Move another player's request up one place. Votes cannot displace automatic safety checks. Each player gets one vote per request. Votes survive a restart.
- **❌ or ✖️ Cancel.** Remove your own request before it starts. You can also choose **Cancel** in **Status**.
- **Edit or delete.** While your request waits, edit your message to change it. ✏️ means that the bot took the new text. Delete the message, or change its text to `cancel`, to remove the request. An edit cannot change a request that has votes, that needs a confirmation or that has started, nor one that you sent as an answer, `yes` or `continue`. The bot tells you when it keeps the old text. After a bot restart, neither changes the request. Use `/cancel` then.

## Read the status card

The bot normally pins the public status card. It checks for changes every 15 seconds while a request runs. If somebody deletes the card, the bot posts a new one.
The title is the place. The label beside it says how the account is: **Playing**, **Ready**, **Resting**, **Paused** or **Offline**.
The game view follows. Its lower edge shows health, prayer points, run energy and the free slots of the bag. A number turns red when health is at 25% or less, prayer or energy is empty, or the bag is full.
The light panel is the conversation of the channel: the player and the request that runs now, its current step, and the next requests with their votes.
**Goal** is the longer goal of the account, with a progress bar. **Autopilot** replaces that word while autopilot works on it.
The last line holds the skill that the account trains, the Slayer task, the levels, the quests and up to two active prayers.
During combat the card can show the opponent's portrait, level and health. The game must identify the NPC and show its health bar.

Players and operators can use these buttons for a private reply, up to four cards in ten seconds.

- **Status** shows the same picture and details as `/status`.
- **What next?** opens the notice board with ideas that fit the account, even while it rests.
- **Our Story** shows what the channel did with the account: levels, quests and deaths, each with its day. A feat carries the name of the player whose request did it. Autopilot feats and deaths name nobody. The party lists up to six players.
- **Skills** shows your levels and XP bars. The card highlights the closest level and up to three upcoming unlocks, ranked by XP left. The pictures show what you can do at that level, even if you still need the tools. The button shows the skill with the most XP gained in the last 15 minutes.
- **Inventory** shows free slots and how much HP the food in your bag can restore. Spellbook icons show how many casts your runes can supply for each teleport. The spells share those runes. Travel restrictions still apply.
- **Quests** shows the quest journal of the game. The open quests come first, with the finished steps struck out and the next step in dark ink. Each page says when the bot read it. The finished quests follow. A gold mark shows the newest ones.
- **Bank** shows the last bank contents that the bot saw. These can be out of date.
- **How to Play** opens the beginner guide, the same as `/help`.
- **More…** opens a private reply with the other cards:
  - **Equipment** shows a rotating view of the outfit. Open it again after a gear change.
  - **Nearby** shows up to eight NPCs, eight players and eight items on the ground. Look for **Bank** or **Trade** under a portrait. Fishing spots show the methods available there.
    Match the map symbols to the landmarks below the map. Arrows point from your tile toward each entry. **Here** means the same tile. The distance in tiles ignores obstacles.
    The red pin marks your position. Yellow dots mark NPCs, white dots mark players and red dots mark items. A gold line shows recent movement when available. Open the card again to see what moved.
  - **Prayer** highlights active prayers in gold. Each locked prayer shows the level you need. The button only shows information.
  - **Dialogue** shows up to six recent pages of NPC and player speech from this game session. The portraits take turns speaking when the game supplies their animations. The card excludes menus and player chat. The completion message can also show new dialogue from that request.
  - **Market (GE)** shows the last Grand Exchange offers that the bot saw. These can be out of date.
  - When the threads exist, **Adventure Log** opens the event thread. **Gallery** opens the thread with pictures of milestones and deaths.

If the bot has never seen the bank, **Go check the bank** queues a real trip. It requires player access.
After the account arrives, choose **Bank** again.

## If nothing happens

- **No slash commands.** Mention the bot or reply to it in plain words. For requests, ✅ means started, ⏳ means queued and ⏸️ means paused. ⏱️ means that your message came too soon: react 🤖 to it later. If your request waits for more than a minute, **Working on** arrives as a reply to your message.
- **Missed message.** React 🤖 to your own message within 10 minutes, and the bot reads it again. This works for a message that the bot missed or that came too soon. After a message that came too soon, or that the bot could not read, you can also say `try again`. In a channel for the bot alone, the bot puts 🤖 there itself when it could not read a message. A restart clears missed messages.
- **Request limit.** Keep requests within 1,000 characters. Some emoji count as two. By default, wait 30 seconds between requests. The default queue holds five requests, at most two per player.
- **Confirmation prompt.** In open channels, the bot can ask for confirmation before it queues a potentially destructive request. Choose **Confirm** or **Cancel** within 60 seconds.
- **Resting.** The account is logged out because nobody played for a while. The next request logs it back in. A status check leaves the account at rest.
- **Offline.** The account logs in after a restart, or it lost the game. Your request keeps its place in the queue and starts when the account is back. After 15 minutes without the game, the bot tells you that the request did not start.
- **No budget.** The operator sets a monthly budget for the AI. When it is used up, the bot takes no requests until the date on the status card.

See [bot settings](running-the-bot.md#settings-reference) or return to the [documentation index](README.md).
