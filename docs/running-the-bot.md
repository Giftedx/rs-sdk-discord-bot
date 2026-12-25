# Run the Discord bot

[Try the local stack](#smoke-test-without-discord) · [Connect Discord](#make-the-discord-application) · [Play](playing-in-discord.md) · [Settings](#settings-reference) · [Troubleshooting](#troubleshooting)

## Smoke test without Discord

Use this test to see whether the local game and the agent loop work together. A scripted model calls the real tools. You need no Discord token, Anthropic key or remote game account.

1. [Check the game files](development.md#game-files). [Prepare Linux or WSL2 Ubuntu](development.md#prepare-linux-or-wsl2-ubuntu), including Chrome for Testing.
2. Use a non-root account on a development machine. [Block external access to the local stack](development.md#local-stack). Anyone who can reach port 8888 can control a game account. Leave ports 8888, 7780 and 7790 free.
3. From the project root, run this Bash block. The local stack accepts any password. Use `x` only here.

```bash
(
  bun run stack:start || exit 1
  trap 'bun run stack:stop' EXIT
  RS_ACCOUNT=prooflocal RS_PASSWORD=x \
    bun --no-env-file scripts/bot-smoke.ts
)
```

The [smoke test](../scripts/bot-smoke.ts) tries to chop a tree, reads a frame, saves and runs a script, then logs out. It checks the proxy, seed scripts, browser profile, SQLite records and a drawn receipt card.

**Check the result.** The script exits with code 0 and every value under `checks` in its JSON output is `true`. The stack prints shutdown messages after the JSON. For example, `receiptCard` checks for a PNG. It cannot prove that Discord received a message.

By default the test runs jobs as your user. Only a run with a configured [box user](deploy-server.md#the-box-user) checks file and process isolation. Never share that user with a running bot.

## What you need

For a shared channel, use a dedicated Ubuntu host. Read the [security model](security.md) before you connect Discord. AI-written jobs can act on untrusted messages and change the account.

- A [Discord application](#make-the-discord-application), a text channel and a role for players.
- An Anthropic API key or bearer token. Set a provider spend limit. The bot estimates costs from token counts. Its default monthly cap is $30 across all guilds.
- A game account on an rs-sdk server that you run or have permission to use. This project gives you no server. You have two routes:
  - Ask the maintainer of the [demo world](../README.md#be-a-good-guest-on-the-demo-world), which is the default host.
  - Run your own server from [rs-sdk](https://github.com/MaxBittker/rs-sdk). The submodule has a `server/Dockerfile` and a `fly.toml`. Channel Plays has no test of that route. The [local stack](development.md#local-stack) is for development only.

One bot can serve [up to 20 channels](#multi-guild-configuration-guilds_file). Each guild has its own account, queue and saved scripts. All guilds share one Anthropic client and one SQLite database.

## Make the Discord application

1. Create a dedicated application in the [Discord Developer Portal](https://discord.com/developers/applications). By default the bot registers its own set of guild commands at startup.
2. On **Bot**, use **Reset Token** for the new application. Save the token as `DISCORD_TOKEN` in a private file. Never paste it into Discord.
3. For plain messages without a mention, enable **Message Content Intent** on **Bot**. Save the change. To limit message handling to mentions and replies, set `DISCORD_READ_ALL=0`.
4. On [Installation](https://docs.discord.com/developers/quick-start/getting-started), select **Guild Install** and **Discord Provided Link**. Under **Default Install Settings**, select the `bot` and `applications.commands` scopes for **Guild Install**.
5. To create an invite URL, save the [permissions](https://docs.discord.com/developers/topics/permissions) below. Grant these permissions: View Channels, Send Messages, Read Message History, Add Reactions, Attach Files, Pin Messages, Create Public Threads, and Send Messages in Threads. The bot searches pins and the newest 50 messages for its status card. It retries a failed pin once per start. At each start it checks this list in the channel and names what is missing.
6. Open the invite URL and add the bot to your guild (Discord server).
7. In Discord, enable **Developer Mode**. Copy the target text channel ID to `DISCORD_CHANNEL_ID`. Copy the player role ID to `DISCORD_ALLOWED_ROLE_ID`. Give that role to the people who can send instructions.

Use [split mode on Ubuntu](deploy-server.md#before-you-start) for a shared channel. The deployment guide separates the game password from the bot. The bot needs no **Manage Messages** permission. Its Guild Message Reactions intent needs no portal setting.

### Automatic avatars and emojis

At startup the bot creates missing [application emojis](https://docs.discord.com/developers/resources/emoji#application-owned-emoji) with the prefix `cp_`. It reuses existing names and checks again every 30 minutes. The bot uses these emojis on buttons, in the adventure log and for milestone reactions. Members can still use 👍 and ❌.

In **Working on**, a map marks a walk and a backpack marks an inventory check. An exact item lookup can show its sprite. When the request ends, the bot highlights up to three changes with matching emojis. New quests come first, followed by a level or XP gain and item changes. The bot uses the completion rosette for quest celebrations and falls back to the quest tab icon if the rosette is unavailable.

Short replies on the receipt can show the character's face beside the text. The bot checks the helmet against the equipment snapshot. If the helmet changed or the portrait is unavailable, the receipt keeps the full text area.

The [server avatar](https://docs.discord.com/developers/resources/guild#modify-current-member) shows the character's quest portrait. It can replace an existing server avatar. The global avatar stays unchanged. If several channels share one server, the first attached channel in configuration order controls the portrait.

While the player is online, the bot checks the appearance every 15 seconds. It waits for two matching checks and at least 90 seconds between uploads. Discord can limit updates or show only the first frame. The bot keeps its last portrait during logout and temporary transformations.

The banner on the bot's server profile shows a north-up map. The map automatically centres and zooms to fit the whole trail. A gold line connects the start to the red pin at the player's position. The map leaves room for the avatar and the profile menu.

The banner shows the path since the last successful upload, even across requests. The bot waits at least 10 minutes between banner uploads. If the player stays put, the last map stays visible. If Discord rejects an upload, the bot keeps the trail for the next attempt.

A large jump, a floor change or a gap in observations starts a new trail. After 512 positions, the bot simplifies the trail and keeps both ends.

The same channel controls the portrait and the banner. The bot can replace an existing server profile banner. It leaves the global banner unchanged. Anyone who can see the server profile can see the map. Set `DISCORD_GAME_BANNER=0` before startup to keep the current banner.

Follow the map in the **Working on** message. The bot updates the map about every 10 seconds while the player moves. The **Stop** button stays available. The receipt replaces the map when the request ends. Set `DISCORD_CARDS=0` to turn off drawn cards and the map in this message.

If the open profile still shows an older map, close it and open it again. If the player logs out or the map is missing, the last banner stays in place.

**Nearby** draws its map from the current game state. **Equipment** checks each visible item before it draws the animated outfit. If the client lacks outfit data, the card can show the face instead. Both cards can update before the server profile does. The banner and avatar settings also control the map and portrait on these cards. If the art is unavailable, the bot still shows the lists.

The bot needs the [game files](development.md#game-files) for the models and sprites. The application owns the emojis. They do not use server emoji slots. If a sprite is missing, the text labels still work.

## Run locally

This optional test connects a real Discord channel and can incur Anthropic charges. For a test without credentials, use the [smoke test](#smoke-test-without-discord).

> [!WARNING]
> Use a dedicated test machine and private channel. Configure a separate [box user](deploy-server.md#the-box-user) first. Without `BOX_USER`, jobs can read your token and API key. The local stack also accepts direct connections that bypass the proxy.

1. Complete the [local stack prerequisites](#smoke-test-without-discord) and the [Discord steps](#make-the-discord-application). Use the bot account that can run jobs as `rsbox` through `sudo` (`rsbot` in the deployment guide).
2. In a fresh project directory, create a private file. If it exists, stop and use a separate directory.

```bash
mkdir -p secrets && chmod 700 secrets
(umask 077 && set -C && : > secrets/bot.env)
```

3. In a text editor, add these settings to the new `secrets/bot.env`. Replace both placeholders and both IDs. Keep the three local server settings together.

```dotenv
DISCORD_TOKEN=paste-the-token
DISCORD_CHANNEL_ID=123456789012345678
DISCORD_ALLOWED_ROLE_ID=223456789012345678
ANTHROPIC_API_KEY=paste-the-key
RS_ACCOUNT=prooflocal
RS_PASSWORD=x
RS_GATEWAY_URL=ws://localhost:7780
RS_BOT_PAGE_URL=http://localhost:8888/bot
RS_SERVER_HOST=localhost
BOX_USER=rsbox
```

4. Check that `rsbox` can read the project code and run `/usr/local/bin/bun`. Keep `secrets/` private. The lock at `DATA_DIR/bot.lock` protects only `DATA_DIR`. If another bot uses the same `DISCORD_TOKEN`, guild channel, game account or `BOX_USER`, stop the service first. Two bots can answer the same message or kill each other's jobs.
5. From the project root, run the bot. Use only a trusted file. Bash executes its contents. The local stack stops when the bot exits.

```bash
(
  bun run stack:start || exit 1
  trap 'bun run stack:stop' EXIT
  set -a
  . secrets/bot.env || exit 1
  set +a
  bun --no-env-file src/bot/main.ts
)
```

6. Wait for `Discord ready as` in the log. In the configured channel, try `/help` and then `/status` with the player role. To stop the bot, press **Ctrl+C**.

## Troubleshooting

| Symptom | What to check |
|---|---|
| The local stack fails to start | Check the ports and the [log for the failed part](development.md#local-stack). |
| `No usable sandbox!` | Follow the [Chromium checks](development.md#tests-that-launch-chromium). Keep the sandbox on. |
| `start refused: another bot runs` (exit 2) | Check the PID in the log. Stop the other instance before you retry. A dead process leaves a lock the bot can reclaim. |
| `start refused: Discord does not accept DISCORD_TOKEN` (exit 2) | The token is wrong, or somebody replaced it. In the [developer portal](https://discord.com/developers/applications), use **Bot > Reset Token**. Put the new token in the environment file of the bot, then start the bot again. |
| `start refused: cannot open the database <file>` (exit 2) | Do the step that the line names: install the newer build again, [restore a backup](deploy-server.md#restore-a-backup), close the other program that uses the file, or give the file back to the user that runs the bot. Do not delete the file: it holds the queue, the story and the spend. |
| `start refused: EACCES` or `start refused: EROFS` (exit 2) | The user that runs the bot cannot write to the directory that the line names. Give it `DATA_DIR`, or correct that setting. |
| `dataSubdir (by default the name) cannot be "jobs"` (exit 2) | Every backup leaves a directory with the name `jobs` out, so a guild cannot keep its notes and scripts there. Stop the bot and gamelink. Give the guild another `dataSubdir` in each `GUILDS_FILE`, and rename its directory under `DATA_DIR` to match. |
| `No job can run as BOX_USER <user> (<reason>)` | At each start the bot runs Bun once as every box user, with the command of a job. `a password is required` means that no `sudoers` rule fits. `not found` means that `BOX_BUN_PATH` is wrong. Follow [the box user](deploy-server.md#the-box-user) or, with `BOXD_SOCKET`, [rs-boxd](deploy-server.md#optional-socket-activated-rs-boxd). Then restart the bot. When no guild can run a job, the start is refused (exit 2). |
| `Discord login failed (<reason>); try <n> in <s> s` | The bot waits for Discord. It tries again, at most 60 s apart, until the login works. For `HTTP 5xx`, `no answer in time`, `no connection to the gateway` or `WebSocket connection to <address> failed`, look at <https://discordstatus.com>. For `EAI_AGAIN` or `ENOTFOUND`, check the DNS of the server. |
| `The Anthropic API refuses the key` or `The bot has no key for the Anthropic API` | Put a valid key in the environment file of the bot as `ANTHROPIC_API_KEY`, then restart the bot. Until then the bot cannot sort messages or run requests. If the bot still takes requests from messages but each one fails, the key works, but not for the model in `AI_MODEL`. |
| `The Anthropic API does not know the model` | The setting that the alert names holds a misspelled or retired model ID. Correct it in the environment file, then restart the bot. |
| `The disk is nearly full: <n> MB free in <directory>` or `The disk was full when the bot saved its data` | Make room on that disk. The first alert comes below 300 MB, and it clears when there is room again. When the second one shows much free space, something filled the disk for a moment, or a quota limits `rsbot`. The journal and the archives take the most space: `sudo journalctl --vacuum-size=200M` shortens the journal, and `/var/backups/rs-discord-bot` holds 14 archives. |
| `the bot does not know the setting <name>` | The name is misspelled or old, so the setting has no effect. Take the name from the [settings reference](#settings-reference), or delete the line from the environment file. Only names that start with `AI_` or `DISCORD_` get this warning. |
| `/help` is missing | Check the channel, `applications.commands` scope and `DISCORD_REGISTER_SLASH_COMMANDS`. Check the log for `slash command registration failed`. |
| The bot answers mentions only | Check `DISCORD_READ_ALL` and **Message Content Intent**. If Discord refuses that intent at login, the bot retries without it. Mention the bot user directly. |
| The status card stays unpinned | Check **Pin Messages**, **Read Message History** and space for a pin. After 50 newer messages, a restart can create a new card if the old one has no pin. |
| `I have been out of the game for 15 minutes`, or `The game refuses my login` | Check the game host, gateway and bot page. For a refused login, fix the account issue first. After a password change, [restart gamelink](deploy-server.md#split-mode) to reload its file. |
| `the bot cannot post in the channel of ALERT_CHANNEL_ID` or `ALERT_CHANNEL_ID cannot be used` | The alerts do not arrive in that channel. Check its ID. Give the bot **View Channels** and **Send Messages** in that channel, or **Send Messages in Threads** for a thread, then restart the bot. |
| `the bot lacks permissions in the channel` | Without **View Channels** or **Send Messages** nobody can see an answer, so the bot does not serve that guild. Any other missing permission costs only what the alert names. Grant them to the role of the bot, or in the settings of the channel, then restart the bot. |
| One guild stops receiving requests | Check its text channel and access. After a permanent channel error, [restore the detached guild](#multi-guild-configuration-guilds_file) and restart the bot. |
| `Start request repeated too quickly` or `start of the service was attempted too often` | The unit failed three times in 10 minutes, and systemd now refuses every start, also yours. Fix the cause that `journalctl -u <unit>` shows. Then run `sudo systemctl reset-failed <unit>; sudo systemctl start <unit>`. |
| `rs-alert: message about <unit> not delivered, HTTP status <n>` | Discord did not take the warning that a unit is down. After `000`, `429` or `5xx` the next try comes in 5 minutes. After a `4xx`, check `DISCORD_TOKEN`, `ALERT_CHANNEL_ID` and the access of the bot to that channel. |
| `the newest backup is <n> h old` (`rs-restore-test`, `backup-pull.ps1`) or `the timer is not active` (`server-deploy-check.sh`) | Run `systemctl status rs-backup.timer rs-backup.service` on the server. Start a stopped timer with `sudo systemctl enable --now <timer>`. A [restore](deploy-server.md#restore-a-backup) stops the timers, and its last command starts them again. |

## Playing in Discord

See [Play in Discord](playing-in-discord.md) for a first request, commands, votes and cards. The [access settings](#settings-reference) control who can play.

- **Intake.** The small model sorts eligible messages. If a sort fails, the bot does not queue the message as a new instruction. An API failure on plain chat can trigger a notice once per 30 minutes. Use `/queue` with an instruction to bypass the sort.
- **Missed messages.** For 10 minutes, the bot remembers up to 256 messages per guild that it missed or that came too soon. Only the author can retry with 🤖, up to 5 times in 10 seconds. A restart clears that list.
- **Welcome.** The bot can greet a new member when the sort identifies a message for the bot. It records the greeting in SQLite before delivery. A guild gets at most 5 greetings per minute.
- **Access.** An explicit operator role grants controls even without the player role. The operator still needs player access to queue an instruction. Without an operator role, an allowed member with `ManageGuild` or `Administrator` can operate the bot.

### Output channels and status card

- **Status card.** One message per guild, normally pinned, shows the running request, the current step, health, the queue, the goal and a recent frame. During an instruction the bot checks for changes every 15 seconds. It skips edits when the content stays the same. **Status** opens a private reply with the same picture, the queue, the timers and any operator controls. **More…** has the other cards and the links to both threads.
- **Instruction.** The bot edits the **Working on** message as the job progresses. The receipt can include a PNG frame up to 700,000 bytes. If the frame cannot fit or the card fails, the bot can attach the frame separately. A result shows its turns and its cost only with `DISCORD_SHOW_SPEND=1`, and its text then also gives the spend of the period. The bot's log always has the turns and the cost of each request.
- **Adventure log.** The bot groups item gains over 60 seconds. It appends consecutive lines to the same thread message for up to 2 minutes.
- **Gallery.** The bot posts portraits or frames for deaths, finished quests, skill milestones and major total levels. A death strip can include up to two earlier frames from that instruction. The limit is 6 posts per hour.
- **Main channel.** `DISCORD_POSTS_PER_HOUR` limits skill milestones and deaths. Quest and goal posts bypass this count, but zero disables them too. Quest posts have their own limit of 6 per hour. The recap runs separately at 18 UTC by default. It includes a 24-hour XP chart and skips days with no events or XP.

### Autonomous wakes and protections

- **Wakes.** A wake is one pass of the agent loop. After the daily allowance runs out, the planner queues no new timer, trigger or review wake, safety wakes included. Each queued wake still runs. New instructions from users still run until the monthly cap. No wake starts while the guild is paused or at the monthly cap. The cap also empties the queue. One message names the requests of players that it ended, and the day on which the cap resets.
- **Triggers.** A guild can have 10 pending timers of 1 to 1,440 minutes. A full bag can trigger work once per 30 minutes while idle, outside autopilot. The daily notes review is optional. These three sources share a limit of 6 wakes per hour per guild. Death and low health (below 30%) have a separate limit of 6. During a job, death can interrupt the job. Low health can interrupt it below 15% or in combat without food.
- **Autopilot.** After other work, autopilot repeats a saved script without a model call. It can run after the daily allowance runs out. After two failed runs in a row, or a safety stop, it ends and one wake goes to the AI. That wake needs the daily allowance and counts toward the hourly limits. When they are used up, autopilot only ends, and its message says so. Use `/goal clear:true` to stop autopilot and clear the goal.
- **Idle logout.** After `IDLE_LOGOUT_MIN` minutes without work (default 30), the game tab logs out. A restart counts the time since the last game wake ended in that guild. The daily notes review does not reset this time at startup. The status card shows “Resting”. Active jobs, queued requests and autopilot count as work. A paused queue or a timer due within that interval also keeps the account online.
- **Login before work.** A status check leaves the account at rest. The next instruction, timer, trigger or autopilot run logs it in, and waits in the queue until the account is in the game. The bot asks for the login again after 90 seconds if the account still rests. After 15 minutes out of the game, or when the game refuses the login, the work ends with a message. Until the account is back, a new request gets that reason as its answer. The daily notes review needs no login. A gateway disconnect raises no alert during rest. A logout and a login create no death event.
- **Restarts and crashes.** SQLite preserves the queue. A clean stop (`SIGTERM` or `SIGINT`) puts the current request back in the queue, and its message says **Restarting**. The request runs again after the start, and the bot tells the AI that a part of it can already be done. While the guild is paused, it waits until an operator resumes the bot. A result that is ready while the bot stops arrives as text without a card. After a crash, the next start brings the last **Working on** message up to date. The third crash during the same request ends it, and a message with a **Continue** button says so. The bot tries again each minute, and after a start, to post a result that Discord did not take, for one day. If a full disk kept the end of a request out of the database, the request ends as **Failed** when the disk has room again.
- **Job protections.** By default [protections](../src/box/protections.ts) try to eat at or below 40% health. Recent damage or low absolute health can trigger an earlier attempt. At 25% or less under threat, they can try to flee if food fails. A job can disable these checks with `protections.off()`. The [progress watchdog](#settings-reference) can stop a job that stalls.
- **Saved scripts.** At startup the bot adds each [seed script](../seed/) that it has not installed before. A seed that the AI archived or deleted stays away, unless no saved script is left. The bot updates an existing seed only when it matches the last version the bot installed. The AI can search the [knowledge pack](../knowledge/) and game data.

## Settings reference

Use [.env.example](../.env.example) as a reference. Keep secrets out of `.env`. The bot and gamelink have [separate files in split mode](deploy-server.md#split-mode). The backup units and [rs-boxd](#settings-of-rs-boxd) read their own settings.

The [bot](../src/bot/config.ts) and [gamelink](../src/shared/game-config.ts) share [game settings](../src/shared/config.ts). For limits on a job, see [job settings](../src/shared/job-limits.ts).

### Game connection

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `RS_ACCOUNT`, `RS_PASSWORD` | without `GUILDS_FILE` | | In split mode, both processes need `RS_ACCOUNT`. Give `RS_PASSWORD` only to gamelink. |
| `RS_SERVER_HOST`, `RS_GATEWAY_URL`, `RS_BOT_PAGE_URL` | | demo world | Game server host (`rs-sdk.maxbittker.com`), gateway (`wss://<host>/gateway`), and bot page (`https://<host>/bot`). `RS_SERVER_HOST` must be a host name of ASCII letters, digits, dots and hyphens that starts and ends with a letter or digit: no underscore, port or IPv6 literal. ASCII white space around it is dropped first, then trailing dots, and it is turned to lower case. `RS_GATEWAY_URL` and `RS_BOT_PAGE_URL` must be plain `scheme://host` text in printable ASCII, with the scheme in lower case, no backslash, space or # fragment, and the host written as the URL parser reads it (one @ at most before it, no percent escape). |
| `RS_ALLOW_DEMO` | for demo world | | Must be `1` when connecting to `rs-sdk.maxbittker.com`. |
| `RS_FPS` | | `15` | Game tab frame rate, from 10 to 50. |
| `RS_CHROME_PATH` | | puppeteer Chrome | Absolute path to the Chrome binary. Server bootstrap writes this to `server.env`. |

### Discord access

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DISCORD_TOKEN` | yes | | Discord bot token. |
| `DISCORD_CHANNEL_ID` | yes, without `GUILDS_FILE` | | Channel ID where the bot listens and posts. |
| `GUILDS_FILE` | | | Path to a JSON guild list. Ignores `RS_ACCOUNT`, `RS_PASSWORD`, `DISCORD_CHANNEL_ID`, `DISCORD_ALLOWED_ROLE_ID`, and `DISCORD_ALLOW_EVERYONE`. |
| `DISCORD_ALLOWED_ROLE_ID` | without `GUILDS_FILE` or `DISCORD_ALLOW_EVERYONE=1` | | Role ID for players who can give and stop instructions. |
| `DISCORD_ALLOW_EVERYONE` | | | `1` lets every channel member give and stop instructions. |
| `DISCORD_OPERATOR_ROLE_ID` | | unset | Role ID (or per-guild `operatorRoleId`) of the operators. Operators pause and resume the guild, cancel other members' waiting rows and waiting timer wakes, remove pending AI timers, and can stop the running instruction without the allowed role. Unset: the allowed members who have `ManageGuild` or `Administrator` are the operators. |
| `DISCORD_REGISTER_SLASH_COMMANDS` | | `1` | `0` disables guild-scoped slash command registration (`/help`, `/status`, `/story`, `/queue`, `/stop`, `/goal`, `/pause`, `/cancel`). |
| `DISCORD_CONFIRM_DESTRUCTIVE` | | `0` | `1` requires button confirmation in open channels (when `DISCORD_ALLOWED_ROLE_ID` / `allowedRoleId` is unset) before queueing requests with destructive verbs, including `/queue`. |
| `ALERT_CHANNEL_ID` | | unset | Private operator channel ID for `rs-alert@.service` (`server-alert.sh` refuses player channels) and for the bot's alerts. When it is unset, guild alerts fall back to the guild channel: a refused game login, a gateway disconnected for more than 5 minutes, and in split mode the per-guild `/health` counters (card errors, proxy auth failures, proxy slot counters). Every other alert only goes to the log when it is unset: gamelink-wide `/health` alerts (browser disconnected, gamelink auth failures, `/dev/shm` usage, browser PSS), a disk that runs full, a key or a model that the Anthropic API refuses, a box user that cannot run a job, a missing channel permission, and a detached guild. At the start the bot checks that it can post in the alert channel. If Discord refuses that channel for good, the log names `ALERT_CHANNEL_ID`, and alerts go the same ways as without the setting. |

### AI and spend limits

The bot [estimates spend](../src/agent/spend.ts) from token counts. A model call that ends at its time limit has no counts, so the estimate leaves it out, and the log has a line `a model call timed out` for it. The [budget](../src/orchestrator/budget.ts) divides the monthly cap equally unless you override a guild’s share. The global cap still applies.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | yes, or next row | | Anthropic API key. |
| `ANTHROPIC_AUTH_TOKEN` | | | Optional bearer token in place of `ANTHROPIC_API_KEY`. Redacted from logs and Discord text. |
| `AI_MODEL` | | `claude-sonnet-5-5` | Primary model for the agent loop. |
| `AI_EFFORT` | | `medium` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, or `max`. |
| `AI_MAX_TURNS` | | `25` | Model call limit per instruction (1 to 200). |
| `AI_MAX_INSTRUCTION_USD` | | `2` | Spend threshold per step (0.01 to 100 USD). The loop checks before each model call. The last call can exceed the threshold. |
| `AI_MAX_INSTRUCTION_MIN` | | `120` | Wall-clock limit per instruction in minutes (1 to 1440). |
| `AI_CONTINUE_MAX_STEPS` | | `6` | Maximum continuation steps after a `more` result (0 to 50). Set `0` to disable continuations. |
| `AI_CONTINUE_MAX_USD` | | `1.5` | Continuation threshold (0 to 100 USD). The first step uses `AI_MAX_INSTRUCTION_USD`. A continuation needs at least $0.10 left after earlier steps. Its limit is the smaller of the balance and `AI_MAX_INSTRUCTION_USD`. |
| `AI_MAX_JOB_MIN` | | `15` | Longest job timeout in minutes (1 to 60). |
| `NOTES_REVIEW_HOUR_UTC` | | unset | UTC hour (0 to 23) for the daily notes review. It uses `ESCALATION_MODEL` when available and only the tools in `REVIEW_TOOLS`. |
| `AI_MONTHLY_CAP_USD` | | `30` | Monthly UTC spend cap across all guilds (0 to 10000). The log shows it at each start. At 80% of a guild share or the cap, the loop drops to `SMALL_MODEL` with no escalation. |
| `SPEND_RESET_DAY` | | `1` | Day of the month (1 to 28) when the spend period resets. |
| `ESCALATION_MODEL` | | `claude-opus-5-5` | Model used after `escalate` and for trigger wakes (`low_hp`, `death`). Set `off` or `none` to disable escalation. |
| `SMALL_MODEL` | | `claude-haiku-5-5` | Model that filters channel messages and answers short questions. |

### Message handling

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DISCORD_READ_ALL` | | `1` | `0` answers only direct mentions and replies. |
| `DISCORD_DEDICATED_CHANNEL` | | `0` | `1` tells the message sort that the channel is only for the bot: a message that the sort is not sure about goes to the bot, as an instruction when it asks for a game action, else as a question. Chat that is clearly between people still gets no reply. The `dedicatedChannel` key of a `GUILDS_FILE` entry overrides it for that guild. |

### Jobs and idle logout

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `WATCHDOG_MINUTES` | | `5` | Idle limit in minutes (1 to 120). XP, inventory, equipment, floor (plane), combat or interface changes reset it. Movement outside a 4-tile area also resets it. The [route check](design.md#6-the-agent-loop) can stop repeated loops after 60 seconds. |
| `DATA_DIR` | | `data` | Directory for `bot.sqlite`, `bot.lock`, and per-guild scripts, notes, and job files. [Stored data and upgrades](#stored-data-and-upgrades) gives the retention of `bot.sqlite`. |
| `GAMELINK_IDLE_GUARD` | | `1` | `0` disables the 10-minute idle logout reset. |
| `IDLE_LOGOUT_MIN` | | `30` | Minutes with no work before the bot logs the game tab out (0 to 1440, `0` turns it off). See **Idle logout** in [Autonomous wakes and protections](#autonomous-wakes-and-protections). |
| `QUEUE_MAX` | | `5` | Waiting queue cap per guild (1 to 50; 2 waiting per user by default). |
| `USER_COOLDOWN_S` | | `30` | Seconds between instructions from one user (0 to 3600). |
| `BOX_USER` | for isolated jobs | | Unix user for jobs through `sudo` or `rs-boxd`. By default the bot requires a box user for each guild. |
| `BOXD_SOCKET` | | unset | Unix socket path for `rs-boxd` (for example `/run/rs-boxd/boxd.sock`). With it, every guild's `boxUser` must be unset or equal to `BOX_USER`, or the bot refuses to start. |
| `BOT_ALLOW_UNSANDBOXED` | | | `1` permits local development without `BOX_USER`. Jobs can then read the bot’s secrets. Keep this unset on shared hosts. |
| `BOX_BUN_PATH` | | `/usr/local/bin/bun` | Bun binary executed by `BOX_USER`. |
| `JOB_MEMORY_MB` | | `1024` | Memory limit of each job in MB (64 to 65536), when the job cgroup is available (`Delegate=yes`). With `BOXD_SOCKET`, the bot sends its `JOB_*` limits with each job, and `rs-boxd` lowers any value above its own `JOB_*` to that value. |
| `JOB_PIDS` | | `256` | Process limit of each job (16 to 32768). |
| `JOB_CPU_PERCENT` | | `100` | CPU limit of each job in percent of one core (5 to 6400). |

### Channel output

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DISCORD_POSTS_PER_HOUR` | | `4` | Hourly cap for main-channel milestone and death posts per guild (0 to 60). Zero also disables quest and goal posts. Receipts and the daily recap are separate. |
| `MILESTONE_LEVELS` | | `10,25,50,75,90,99` | Comma-separated skill levels (2 to 99) that trigger main-channel posts. |
| `DISCORD_RECAP_HOUR_UTC` | | `18` | UTC hour (0 to 23) for the daily recap post. `off` disables the recap. |
| `DISCORD_SHOW_SPEND` | | `0` | `1` shows the turns and the dollars of each result, on its receipt card or in its text, and the month's spend on the status card, in the daily recap and in player `/status` replies. Operators always see the month's spend in `/status`. |
| `DISCORD_WELCOME` | | `1` | `0` disables the [one-time welcome](#playing-in-discord) for new members who address the bot. |
| `DISCORD_LOG_THREAD` | | `adventure-log` | Thread name for the adventure log. |
| `DISCORD_GALLERY_THREAD` | | `gallery` | Thread name for the gallery. Must differ from `DISCORD_LOG_THREAD`. |
| `DISCORD_SILENT` | | unset | By default the log and gallery are silent. Main event posts can notify. Use `1` to silence all three or `0` to allow notifications for all three. |
| `DISCORD_CARDS` | | `1` | `0` disables drawn cards. |
| `DISCORD_GAME_AVATAR` | | `1` | `0` stops server avatar updates and hides portraits on cards. The current avatar stays in Discord. |
| `DISCORD_GAME_BANNER` | | `1` | `0` stops route maps in messages and on the server profile. The current banner stays in Discord. |
| `DISCORD_GAME_EMOJIS` | | `1` | `0` stops emoji creation and use. Existing application emojis stay in Discord. |

### Proxy and split mode

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PROXY_PORT` | | `7790` | Loopback port of the proxy (1 to 65535). Guild *n* (from 0) uses `PROXY_PORT + n`. |
| `GAMELINK_SOCKET` | | unset | Split-mode Unix socket path. Gamelink defaults to `/run/rs-gamelink/gamelink.sock`. |
| `GAMELINK_TOKEN_FILE` | in split mode | | Absolute path to a bearer token file (at least 32 characters). The bot needs `GAMELINK_SOCKET` unless every guild specifies `gamelinkSocket`. |
| `GAMELINK_GUILD` | | unset | Optional single-guild filter for `src/gamelink/main.ts` (`rs-gamelink@.service` sets `GAMELINK_GUILD=%i`). The `gamelinkSocket` of that guild in `GUILDS_FILE` must equal `GAMELINK_SOCKET`, or gamelink exits with code 2. |

### Backup encryption

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `BACKUP_AGE_RECIPIENT` | | unset | Optional `age` public key for `scripts/server-backup.sh` (`.tar.gz.age`). |
| `BACKUP_AGE_IDENTITY` | | unset | Optional `age` private key file for `scripts/server-restore-test.sh`. |

### Settings of `rs-boxd`

`rs-boxd.service` reads its own [systemd settings](deploy-server.md#optional-socket-activated-rs-boxd). Use `sudo systemctl edit rs-boxd.service` to change them. The unit does not read `secrets/bot.env`.

`scripts/box-check.ts` reads `BOX_USER`, `BOX_BUN_PATH`, `BOXD_SOCKET` and `BOXD_TMP_DIR` from its own environment. If you change `BOXD_TMP_DIR` in the unit, give the check the same value.

| Variable | Unit value | Default in code | Meaning |
|---|---|---|---|
| `BOX_USER` | `rsbox` | `rsbox` | The one Unix user that runs every job. |
| `BOX_BUN_PATH` | `/usr/local/bin/bun` | `/usr/local/bin/bun` | Bun binary of the jobs. |
| `BOXD_SOCKET` | `/run/rs-boxd/boxd.sock` | `/run/rs-boxd/boxd.sock` | Socket path, used when systemd passes no socket (`rs-boxd.socket` normally does). |
| `BOXD_TMP_DIR` | `/run/rs-boxd/tmp` | `/run/rs-boxd/tmp` | Base directory of the per-job temporary directories. The unit caps it with `TemporaryFileSystem=`; change both together. |
| `BOXD_ALLOWED_ROOT` | `/opt/rs-discord-bot` | working directory | Jobs may use `file` and `cwd` paths only inside this directory. |
| `JOB_MEMORY_MB`, `JOB_PIDS`, `JOB_CPU_PERCENT` | | `1024`, `256`, `100` | The ceiling of each job's limits when `rs-boxd` has a job cgroup, with the same ranges as the bot. A job gets the value that the bot sends, lowered to this one when it is higher, or this one when the bot sends none. A malformed or out-of-range value stops `rs-boxd` from starting. |

### Multi-guild configuration (`GUILDS_FILE`)

To serve up to 20 channels, point `GUILDS_FILE` at a JSON array. Use a unique name, channel ID, account and data subdirectory for each guild. The file holds no passwords. Each `passwordEnv` names a variable in the environment of the process that signs in.

```json
[
  { "name": "alpha", "channelId": "123456789012345678", "allowedRoleId": "223456789012345678",
    "account": "alphabot", "passwordEnv": "RS_PASSWORD_ALPHA" },
  { "name": "beta", "channelId": "323456789012345678", "allowEveryone": true,
    "account": "betabot", "passwordEnv": "RS_PASSWORD_BETA", "dataSubdir": "beta", "boxUser": "rsbox2" }
]
```

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | Guild key in SQLite and logs (`^[a-z0-9_-]{1,32}$`). A new name counts as a removed guild and a new one: see [Stored data and upgrades](#stored-data-and-upgrades). |
| `channelId` | yes | Discord channel ID for this guild. |
| `allowedRoleId` or `allowEveryone: true` | yes | Who can give and stop instructions. |
| `account` | yes | Game account name (must be unique per guild). |
| `passwordEnv` | yes | Environment variable holding the password (stored in `secrets/bot.env` in single-process mode, or `/etc/rs-gamelink/account.env` in split mode). |
| `dataSubdir` | | Subdirectory under `DATA_DIR`. Default: `name`. It cannot be `jobs`, which every backup leaves out, or `revision-changed`. |
| `boxUser` | | Box Unix user for this guild in `sudo` mode. Default: `BOX_USER`. With `BOXD_SOCKET`, leave it unset or set it to `BOX_USER`: `rs-boxd` runs every job as its own single `BOX_USER`, and the bot refuses to start when the guilds' `boxUser` values differ from each other or from `BOX_USER`. |
| `operatorRoleId` | | Discord operator role ID. Default: `DISCORD_OPERATOR_ROLE_ID`. |
| `dedicatedChannel` | | `true` or `false`: the channel is only for the bot. Default: `DISCORD_DEDICATED_CHANNEL`. |
| `monthlyCapUsd` | | Per-guild monthly spend cap override in USD (0 to 10000). |
| `gamelinkSocket` | | Gamelink Unix socket of this guild. Required for a guild that its own `rs-gamelink@<guild>.service` serves: it must be that instance's `GAMELINK_SOCKET` (`/run/rs-gamelink/<guild>.sock`), or the instance exits with code 2. The all-guild `rs-gamelink.service` exits with code 2 when a guild names another socket. |

Guilds that share a `boxUser` run jobs one at a time. In `sudo` mode, the bot stops every process of that user after a job. For concurrent jobs, use [separate box users](deploy-server.md#several-channels) in `sudo` mode. `rs-boxd` uses one `BOX_USER` for all jobs.

**Detached guilds.** At startup, a permanent channel error can leave one guild offline while the others run. Causes include a non-text channel, Unknown Channel, Missing Access and Missing Permissions. A channel where the bot may not view or send messages counts too. Check `ALERT_CHANNEL_ID` or the log. Correct the channel or its permissions, then restart the bot.

A detached guild keeps its data. In split mode, gamelink can keep the account online. To remove it, update the guild list for both processes and restart them. For a separate instance, stop its `rs-gamelink@<guild>` service.

If no guild remains or another attach error occurs, the bot exits with code 1. The systemd unit permits up to 3 starts in 10 minutes.

## Stored data and upgrades

- **Snapshots.** While in the game, the bot saves a changed state at most once per 30 seconds. It also saves a snapshot at least once per 10 minutes. The XP chart, daily recap and status card use the latest snapshot before each sample time.
- **Retention.** The bot prunes item gains after 24 hours, other events after 14 days and snapshots after 7 days. It prunes item ledger entries after 90 days without a gain. Finished instructions and spend rows expire after 90 days, except the latest notes review for each guild. Votes expire with the instruction. Feats, finished quests, active instructions, goals, pause states, timers, seen values and script stats have no age limit.
- **Discord data.** The bot stores display names, user and message IDs, and request text. Deleting a Discord message leaves the stored copies intact. See [retention and erasure](security.md#stored-discord-data-and-retention) for affected fields and removal steps.
- **Deleted rows.** SQLite’s `secure_delete` overwrites deleted rows. If you upgrade from a build without it, old remnants can survive in unused pages. Backups made with `sqlite3 .backup` can keep those pages. `VACUUM INTO` omits them. The [backup script](deploy-server.md#timers-and-backups) keeps 14 daily archives by default. They remain unencrypted unless you set `BACKUP_AGE_RECIPIENT`.

  After that upgrade, stop the bot and run `VACUUM` once as the database owner. On the default server, install `sqlite3` and use this command.

  ```bash
  sudo -u rsbot sqlite3 /opt/rs-discord-bot/data/bot.sqlite 'VACUUM;'
  ```

- **A removed or renamed guild.** The first prune stops waiting and running instructions. After 90 days without the guild, the bot deletes its remaining rows. The prune never deletes the guild’s files. If you restore the guild name earlier, the stopped queue stays stopped.
- **From one channel to `GUILDS_FILE`.** Stop the bot and back up `DATA_DIR` first. Keep the name `main` to preserve the original database rows. Leave `bot.sqlite` in `DATA_DIR`. Move the following files and directories, when present, into `DATA_DIR/main` or your chosen `dataSubdir`.
  - `scripts/` and `seed-hashes.json`
  - `notes.md`, `notes.md.prev`, `notes.md.peak` and `notes-archive/`
  - `task.md`, `diary.md` and `personality.md`
- **Schema upgrades.** A newer build migrates `bot.sqlite` at startup. An older build then refuses to open it (`The database schema version <n> is newer than this program (<m>).`). To return to that build, [restore a backup](deploy-server.md#restore-a-backup) from before the upgrade. [Step 6 of an update](deploy-server.md#update-a-running-server) takes that backup.

## Limits of this version

- Without `BOX_USER`, AI-written code can read the bot's secrets. Even with `BOX_USER`, cgroup limits require `Delegate=yes` and network limits require the firewall script ([security.md](security.md)).
- The [roadmap](roadmap.md) distinguishes earlier live runs from unit tests. Check it before you rely on a feature in your guild.
- Hourly wake counts, trigger state, and hourly post/gallery counts live in memory and reset on restart. Events, persisted goals (`guild_state.goal`), queue votes (`queue_votes`), and script telemetry (`script_stats`) persist in SQLite.
- All guilds in one bot instance share one `RS_SERVER_HOST`.

## Production deployment

Use the [Ubuntu deployment guide](deploy-server.md) for systemd, split mode, firewalls and backups.
