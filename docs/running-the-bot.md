# Run the Discord bot

This page explains how to configure the bot, run it locally, and use it in Discord. The bot runs as one process, `src/bot/main.ts`. It serves one Discord channel, or one channel per guild from `GUILDS_FILE`. Each guild has its own account, game tab, proxy, job runner, saved scripts, and queue. All guilds share one Anthropic client, one SQLite database (`DATA_DIR/bot.sqlite`), and one spend cap, and share one browser and card tab unless split per guild with `rs-gamelink@.service`.

For 24/7 Ubuntu hosting with `systemd`, `BOX_USER`, and split-mode isolation, see [deploy-server.md](deploy-server.md).

## What you need

- Linux or WSL2 Ubuntu with Bun 1.4.5. See [development.md](development.md).
- A game server. For a first run, use the local stack. Use the demo world only after you read "Be a good guest on the demo world" in the [README](../README.md).
- A Discord application with a bot user.
- An Anthropic API key and a monthly spend cap.

## Make the Discord application

1. In the Discord Developer Portal, create a new application.
2. On the **Bot** page, reset the token and copy it. This value is `DISCORD_TOKEN`. Keep it secret.
3. On the **Bot** page, enable **Message Content Intent** and save. If you skip this step, the bot answers only messages that mention it and logs a notice at start.
4. On the **OAuth2** page, create an invite URL with the `bot` and `applications.commands` scopes. Grant these permissions: View Channels, Send Messages, Read Message History, Add Reactions, Attach Files, Pin Messages, Create Public Threads, and Send Messages in Threads. The bot pins its status card with Pin Messages and, with Read Message History, finds it again after a restart among the pinned messages, or among the newest 50 messages of the channel when the pin failed. It tries once per start to pin a card that it found unpinned, so the card is pinned again once the permission or a free pin slot is back. Without Pin Messages the card stays unpinned, and once 50 newer messages follow it in the channel, the next start posts a new card. The bot deletes no messages, so it does not need Manage Messages. The bot also requests the Guild Message Reactions intent. That intent requires no portal setting.
5. Open the invite URL and add the bot to your guild (Discord server).
6. In Discord, enable Developer Mode. Right-click the target channel and copy its ID. This value is `DISCORD_CHANNEL_ID`.

## Run locally

Keep secrets in a file that git ignores, and load that file only for the command that needs it.

For local development without a separate `BOX_USER` account, set `BOT_ALLOW_UNSANDBOXED=1` in `secrets/bot.env`. Note that without `BOX_USER`, AI-written jobs run as your user and can read `secrets/bot.env`. On a shared or production host, create `rsbox` first ([deploy-server.md](deploy-server.md#the-box-user)) and set `BOX_USER=rsbox` instead.

```bash
mkdir -p secrets && chmod 700 secrets
cat > secrets/bot.env <<'EOF'
DISCORD_TOKEN=paste-the-token
DISCORD_CHANNEL_ID=123456789012345678
ANTHROPIC_API_KEY=paste-the-key
RS_ACCOUNT=localbot
RS_PASSWORD=x
RS_GATEWAY_URL=ws://localhost:7780
RS_BOT_PAGE_URL=http://localhost:8888/bot
RS_SERVER_HOST=localhost
BOT_ALLOW_UNSANDBOXED=1
DISCORD_ALLOWED_ROLE_ID=123456789012345678
EOF
chmod 600 secrets/bot.env
bun run stack:start
( set -a; . secrets/bot.env; set +a; bun run bot )
```

`x` is a dummy password for the local stack only. The local stack accepts any password.

One bot runs per `DATA_DIR`. The bot takes the lock file `DATA_DIR/bot.lock` (mode `600`) before it opens `bot.sqlite`, and a second bot on the same `DATA_DIR` exits with code 2 and `start refused: another bot runs (pid <pid>, lock <path>)`. A lock that a dead process left behind is taken over. The lock covers only `DATA_DIR`, so a different `DATA_DIR` alone does not make a second bot safe: with the same `DISCORD_TOKEN`, guild channel and game account, both bots answer each mention and drive the account, and with the same `BOX_USER` on one host the jobs of one bot can kill or block those of the other. To debug while the bot service runs, stop the service first (`sudo systemctl stop rs-discord-bot`, or `rs-discord-bot-single` in one-process mode), or give the manual run its own Discord application token, guild channel and game account, and on the same host its own `BOX_USER`, as well as its own `DATA_DIR`.

In the Discord channel, send `hi, what can you do?` or `/status`.

### Smoke test without Discord

`scripts/bot-smoke.ts` runs the agent loop with a scripted model on the local stack. It needs no Discord token and no API key, and it costs nothing. It runs real rs-sdk code through the proxy and reads a frame from the frame store. Then it saves and runs a script, and logs out. It checks the tmpfs browser profile, seed scripts, spend rows, a SQLite snapshot, and a drawn receipt card.

```bash
bun run stack:start
RS_ACCOUNT=smokelocal RS_PASSWORD=x bun scripts/bot-smoke.ts
bun run stack:stop
```

The last line of stdout is JSON. Every value under `checks` must be `true`.

## Playing in Discord

Channel members interact with the bot in plain words, with slash commands, with reactions, and with status-card buttons.

- **Requests.** Talk to the bot in plain words, or run `/queue`. With `DISCORD_READ_ALL=1`, no `@mention` is needed. A small model reads each channel message and checks if it addresses the bot. Unrelated chat between people receives no reply. When the model call of the sort fails (for example while the API key is at its limit), the bot posts one notice per 30 minutes that it may have missed a request; a message with an `@mention` is still taken as a request. With `DISCORD_DEDICATED_CHANNEL=1`, a message that the sort is not sure about goes to the bot.
- **Sending a missed message.** When the bot did not take a plain message (the sort called it chat, the sort failed, or the sort rate limit dropped it), its author can add a `🤖` reaction to it within 10 minutes. The bot then handles the message as if it had an `@mention`, once, with the same role, rate, spend and queue checks. Only the author's reaction counts, at most 5 such reactions per member in 10 seconds. The bot keeps these messages in memory only (256 at most), so a restart forgets them. Without `DISCORD_READ_ALL=1` the bot reads only mentions, so there is nothing to send.
- **Welcome.** The first channel message of a member who never gave an instruction gets one short public reply: what the bot is, three example requests, and a pointer to `/help`. The bot keeps the record in the `seen` table of `bot.sqlite`, so a restart does not greet the member again. At most 5 welcomes go out per guild and minute. `DISCORD_WELCOME=0` turns the welcome off.
- **Unseen bank.** When the bank was never opened, the **Bank** button and a question about the bank reply with a **Go check the bank** button. The button queues the instruction `walk to the nearest bank and open it` for the member who clicks it, with the same role, rate, spend, and queue limits as `/queue`, and posts the same public queue notice. A second click while that instruction waits or runs queues nothing.
- **Queueing and votes.** Requests enter a queue capped at `QUEUE_MAX` waiting items total (5 by default) and 2 per user. The bot reacts with `✅` when idle, `⏳` when another instruction is running, or `⏸️` when the guild is paused. In open channels with `DISCORD_CONFIRM_DESTRUCTIVE=1` and no allowed role set, requests with destructive verbs (both plain-word messages and `/queue`) ask for button confirmation first. Adding a `👍` reaction on a waiting request moves it up one place, persisted across restarts. Each allowed member counts once per request.
- **Questions and stopping.** A question such as "what are you doing?" receives a short reply at once. Write "stop that", run `/stop`, or click **Stop** on the **Working on** message to kill the active job. A stop applies to the instruction that was running when it was sent, never to one that started after it.
- **Cancelling queued items.** Requesters can cancel their own waiting row with `/cancel`, **Cancel** inside **Status**, or `❌`/`✖️`.
- **Operator controls.** Operators are the members with `DISCORD_OPERATOR_ROLE_ID` (or the guild's `operatorRoleId`). When no operator role is set, operators are the allowed members who have `ManageGuild` or `Administrator`. Operators can cancel any waiting row, a waiting timer wake included (`/cancel id:<n>` or its **Cancel** button inside **Status**). In **Status**, they also get a **Cancel timer (HH:MM UTC): <note>** button for every pending AI timer (up to 10, in two rows of 5). They can pause or resume the guild with `pause`, `resume`, `/pause`, or the **Pause**/**Resume** button.

For each instruction, the bot posts a **Working on** message with a **Stop** button (removed when finished) and edits it with progress. `src/bot/progress-text.ts` writes each step in plain words with an emoji (for example "🚶 Walking to Varrock…" or "🔎 Checking the game wiki for "axes"…"); the server log keeps the raw step as `instruction <id> step: <text>`. When the instruction finishes, the message attaches a drawn `receipt.png` card that embeds the summary, cost, and game frame when the frame is 700 KB or smaller. If the frame exceeds 700 KB, drawn cards are off, or receipt rendering falls back, the bot attaches `frame.png` separately and includes the summary and cost in the message text.

### Output channels and status card

- **Status card.** One message per guild, normally pinned, shows the persisted goal, the current step, HP, queue length, and a recent frame (rendered as a graphical `live_status` card `status.png` when drawn cards are enabled). It shows the spend of the month only with `DISCORD_SHOW_SPEND=1`. Its last line explains HP, the bag slots and XP per hour for new players. While an instruction runs, the bot edits it every 15 seconds. It starts with 9 buttons across two rows and expands to 11 across three rows (within `MAX_CARD_BUTTONS = 15`) once the threads exist. Row 1 holds **Status**, **Skills**, **Inventory**, **Equipment**, and **Bank**. Row 2 holds **Quests**, **Market (GE)**, and **Nearby**, plus **Adventure Log ↗** and **Gallery ↗** when active (wrapping **How to Play** onto Row 3 once both threads exist). Clicking **Status** opens an ephemeral drawn status card plus the active instruction, goal, queue, up to 10 pending timers, spend, game state, and operator controls. Clicking **How to Play** (or running `/help`) opens a private beginner guide in one embed: what the bot is, eight example requests scaled to the levels of the account, what the buttons do, how long tasks run, what the bot does not do (trade with or follow players, the Wilderness and other PvP areas, gambling, chat spam), and the words of the status card.
- **Adventure log.** The `DISCORD_LOG_THREAD` thread posts first-person lines ("I reached Attack 20.", "I finished a request for Sam ...") for level-ups, item gains, deaths, receipts, wakes, and `post` tool calls. Item gains within 60 seconds batch into one line, and consecutive lines within 2 minutes append to the previous message.
- **Gallery.** The `DISCORD_GALLERY_THREAD` thread posts a close portrait or game frame for each death, each finished quest, and each skill milestone (`MILESTONE_LEVELS`), attaching up to 2 recent frames that the bot read during the current instruction (up to 3 frames total as a strip), capped at 6 posts per hour. The bot clears those frames when an instruction starts and while it is idle, so a death while idle posts the death frame alone.
- **Main-channel posts.** Level milestones (merged within 60 seconds), deaths, and the daily recap post to the main channel with a drawn card (`src/cards/` renders 17 card kinds in a 2004 stone-panel style). A finished quest posts a celebration without a card: the bot sees the server message "Quest complete!", because the game state has no quest points or quest names. `DISCORD_POSTS_PER_HOUR` caps milestone, receipt and death posts (`0` disables them). A quest post and a goal-reached post do not count against that cap and never wait for it, but `0` disables them too. Quest posts have their own cap of 6 per hour (`QUEST_MAX_PER_HOUR`). A dropped post names its kind in the log. The daily recap at `DISCORD_RECAP_HOUR_UTC` (18 UTC by default, `off` disables it) is exempt from that hourly cap, counts the finished quests, and includes a 24-hour XP chart. The bot skips the recap on a day with no events and no XP.

### Autonomous wakes and protections

- **Wakes.** Without a human message, the bot starts a wake (one queued pass of the agent loop) for a due AI timer (1 to 1440 minutes, up to 10 pending timers per guild), HP below 30% or a death (`trigger_urgent`, which starts on `ESCALATION_MODEL`), a full inventory (28 of 28 slots, at most once in 30 minutes, while the bot is idle), and the daily notes review (`NOTES_REVIEW_HOUR_UTC`). Jobs run inside a wake: the agent loop waits for each job, and the AI continues when the job ends or when the progress watchdog (`WATCHDOG_MINUTES`) stops it. Each guild allows at most 6 timer, full-inventory and review wakes per hour, and separately at most 6 death and low-HP wakes per hour, so timers never use up the safety wakes (up to 12 wakes per hour in all). Once the daily spend allowance is used up, the bot queues no new timer, trigger or review wake that day, safety wakes included; a wake that is already queued still runs, and instructions from users still run until the monthly cap. No wake starts while the guild is paused or at the monthly cap. An autopilot run (`autopilot`) makes no model call: it runs after all other waiting work, also after the daily allowance is used, and a stop or a pause ends the autopilot.
- **Idle logout.** If a guild has no work for `IDLE_LOGOUT_MIN` minutes (60 by default), the bot logs the game tab out and writes one log line. Work is a running instruction or job, a waiting request (also in a paused queue), an AI timer due within `IDLE_LOGOUT_MIN` minutes, or an active autopilot. While the account rests, the status card and the **Status** reply show "Logged out (idle)". The **Skills**, **Inventory**, **Equipment** and **Nearby** buttons say that the account is resting and that the next request logs it in. A button press does not log the account in.
- **Login before work.** Before the next request, timer wake, trigger wake or autopilot run, the bot asks gamelink for a login. It holds that work in the queue until the tab is in the game, which takes about 30 to 60 seconds. A player request gets a short note in the channel. If the tab is not in the game after 90 seconds, the bot ends that work with the message "The game did not log in within 90 s". The daily notes review has no game tools, so it runs without a login. While the account rests, a disconnected gateway raises no alert, and its 5 minutes start again at the login. A logout and a login make no death or other event.
- **Crash recovery.** The queue lives in SQLite. A clean stop (`SIGTERM` or `SIGINT`) resumes the current instruction on restart. After 3 unclean restarts on one instruction, the bot marks it stopped to prevent crash loops.
- **Built-in protections and starter knowledge.** Every job loads `src/box/protections.ts`. It eats food at 40% HP or below, and flees 10 tiles at 25% HP or below with no food. A job can disable them with `protections.off()`. On startup, `src/agent/seed.ts` copies the starter seed scripts from `seed/` into each guild without overwriting existing scripts. The AI can search `knowledge/` (`src/agent/knowledge.ts`), `vendor/rs-sdk/learnings/`, `vendor/rs-sdk/wiki/`, and generated tables (`src/agent/catalog.ts`, `src/agent/wield.ts`).

## Settings reference

The bot and gamelink read these environment variables (`src/bot/config.ts`, `src/shared/config.ts`, `src/shared/game-config.ts`, and `src/shared/job-limits.ts`); the backup scripts read the last two rows. `.env.example` lists them with comments. `rs-boxd.service` does not read `secrets/bot.env`: its own settings are in [Settings of `rs-boxd`](#settings-of-rs-boxd).

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `RS_ACCOUNT`, `RS_PASSWORD` | yes, without `GUILDS_FILE` | | Game account credentials. See [.env.example](../.env.example). |
| `RS_SERVER_HOST`, `RS_GATEWAY_URL`, `RS_BOT_PAGE_URL` | | demo world | Game server host (`rs-sdk.maxbittker.com`), gateway (`wss://<host>/gateway`), and bot page (`https://<host>/bot`). `RS_SERVER_HOST` must be a host name of ASCII letters, digits, dots and hyphens that starts and ends with a letter or digit: no underscore, port or IPv6 literal. ASCII white space around it is dropped first, then trailing dots, and it is turned to lower case. `RS_GATEWAY_URL` and `RS_BOT_PAGE_URL` must be plain `scheme://host` text in printable ASCII, with the scheme in lower case, no backslash, space or # fragment, and the host written as the URL parser reads it (one @ at most before it, no percent escape). |
| `RS_ALLOW_DEMO` | for demo world | | Must be `1` when connecting to `rs-sdk.maxbittker.com`. |
| `RS_FPS` | | `15` | Game tab frame rate, from 10 to 50. |
| `RS_CHROME_PATH` | | puppeteer Chrome | Absolute path to the Chrome binary. Server bootstrap writes this to `server.env`. |
| `DISCORD_TOKEN` | yes | | Discord bot token. |
| `DISCORD_CHANNEL_ID` | yes, without `GUILDS_FILE` | | Channel ID where the bot listens and posts. |
| `GUILDS_FILE` | | | Path to a JSON guild list. Ignores `RS_ACCOUNT`, `RS_PASSWORD`, `DISCORD_CHANNEL_ID`, `DISCORD_ALLOWED_ROLE_ID`, and `DISCORD_ALLOW_EVERYONE`. |
| `DISCORD_ALLOWED_ROLE_ID` | yes, or next row | | Role ID allowed to give and stop instructions. |
| `DISCORD_ALLOW_EVERYONE` | | | `1` lets every channel member give and stop instructions. |
| `DISCORD_OPERATOR_ROLE_ID` | | unset | Role ID (or per-guild `operatorRoleId`) of the operators. Operators pause and resume the guild, cancel other members' waiting rows and waiting timer wakes, remove pending AI timers, and can stop the running instruction without the allowed role. Unset: the allowed members who have `ManageGuild` or `Administrator` are the operators. |
| `DISCORD_REGISTER_SLASH_COMMANDS` | | `1` | `0` disables guild-scoped slash command registration (`/help`, `/status`, `/queue`, `/stop`, `/goal`, `/pause`, `/cancel`). |
| `DISCORD_CONFIRM_DESTRUCTIVE` | | `0` | `1` requires button confirmation in open channels (when `DISCORD_ALLOWED_ROLE_ID` / `allowedRoleId` is unset) before queueing requests with destructive verbs, including `/queue`. |
| `ALERT_CHANNEL_ID` | | unset | Private operator channel ID for `rs-alert@.service` (`server-alert.sh` refuses player channels) and for the bot's alerts. When it is unset, guild alerts fall back to the guild channel: a refused game login, a gateway disconnected for more than 5 minutes, and in split mode the per-guild `/health` counters (card errors, proxy auth failures, proxy slot counters). Gamelink-wide `/health` alerts (browser disconnected, gamelink auth failures, `/dev/shm` usage, browser PSS) and the alert for a detached guild only go to the log when it is unset. |
| `ANTHROPIC_API_KEY` | yes, or next row | | Anthropic API key. |
| `ANTHROPIC_AUTH_TOKEN` | | | Optional bearer token in place of `ANTHROPIC_API_KEY`. Redacted from logs and Discord text. |
| `AI_MODEL` | | `claude-sonnet-5-5` | Primary model for the agent loop. |
| `AI_EFFORT` | | `medium` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, or `max`. |
| `AI_MAX_TURNS` | | `25` | Model call limit per instruction (1 to 200). |
| `AI_MAX_INSTRUCTION_USD` | | `2` | Per-instruction USD spend cap (0.01 to 100). |
| `AI_MAX_INSTRUCTION_MIN` | | `120` | Wall-clock limit per instruction in minutes (1 to 1440). |
| `AI_CONTINUE_MAX_STEPS` | | `6` | Continue mode: the most continuation steps of one instruction that the AI finished with status "more" (0 to 50; `0` turns continue mode off). |
| `AI_CONTINUE_MAX_USD` | | `1.5` | Continue mode: USD limit of one instruction and all its continuations together (0 to 100). A continuation also gets the rest of this limit as its spend limit. A next step needs $0.10 of the limit left. |
| `AI_MAX_JOB_MIN` | | `15` | Longest job timeout in minutes (1 to 60). |
| `NOTES_REVIEW_HOUR_UTC` | | unset | UTC hour (0 to 23) for the daily notes review wake on `ESCALATION_MODEL` using the 9-tool `REVIEW_TOOLS` allowlist. |
| `AI_MONTHLY_CAP_USD` | | `30` | Monthly UTC spend cap across all guilds (0 to 10000). At 80% of a guild share or the cap, the loop drops to `SMALL_MODEL` with no escalation. |
| `SPEND_RESET_DAY` | | `1` | Day of the month (1 to 28) when the spend period resets. |
| `ESCALATION_MODEL` | | `claude-opus-5-5` | Model used after `escalate` and for trigger wakes (`low_hp`, `death`). Set `none` to disable escalation. |
| `SMALL_MODEL` | | `claude-haiku-5-5` | Model that filters channel messages and answers short questions. |
| `DISCORD_READ_ALL` | | `1` | `0` answers only direct mentions and replies. |
| `DISCORD_DEDICATED_CHANNEL` | | `0` | `1` tells the message sort that the channel is only for the bot: a message that the sort is not sure about goes to the bot, as an instruction when it asks for a game action, else as a question. Chat that is clearly between people still gets no reply. The `dedicatedChannel` key of a `GUILDS_FILE` entry overrides it for that guild. |
| `WATCHDOG_MINUTES` | | `5` | Minutes without an XP, inventory, or floor (plane) change, and without a move out of a 4-tile area, before the progress watchdog stops a job (1 to 120). |
| `DATA_DIR` | | `data` | Directory for `bot.sqlite`, `bot.lock`, and per-guild scripts, notes, and job files. [Stored data and upgrades](#stored-data-and-upgrades) gives the retention of `bot.sqlite`. |
| `GAMELINK_IDLE_GUARD` | | `1` | `0` disables the 10-minute idle logout reset. |
| `IDLE_LOGOUT_MIN` | | `60` | Minutes with no work before the bot logs the game tab out (0 to 1440, `0` turns it off). See **Idle logout** in [Autonomous wakes and protections](#autonomous-wakes-and-protections). |
| `QUEUE_MAX` | | `5` | Waiting queue cap per guild (1 to 50; 2 waiting per user by default). |
| `USER_COOLDOWN_S` | | `30` | Seconds between instructions from one user (0 to 3600). |
| `BOX_USER` | yes, or next row | | Unix user for job isolation (`sudo` or `rs-boxd`). |
| `BOXD_SOCKET` | | unset | Unix socket path for `rs-boxd` (for example `/run/rs-boxd/boxd.sock`). With it, every guild's `boxUser` must be unset or equal to `BOX_USER`, or the bot refuses to start. |
| `BOT_ALLOW_UNSANDBOXED` | | | `1` allows startup without `BOX_USER`. Local development only. |
| `BOX_BUN_PATH` | | `/usr/local/bin/bun` | Bun binary executed by `BOX_USER`. |
| `JOB_MEMORY_MB` | | `1024` | Memory limit of each job in MB (64 to 65536), when the job cgroup is available (`Delegate=yes`). With `BOXD_SOCKET`, the bot sends its `JOB_*` limits with each job, and `rs-boxd` lowers any value above its own `JOB_*` to that value. |
| `JOB_PIDS` | | `256` | Process limit of each job (16 to 32768). |
| `JOB_CPU_PERCENT` | | `100` | CPU limit of each job in percent of one core (5 to 6400). |
| `DISCORD_POSTS_PER_HOUR` | | `4` | Hourly cap for main-channel milestone and death posts per guild (0 to 60; `0` disables them). `guild.ts` records `instruction_done` for the recap without duplicating the instruction reply; `MainPosts.onEvent` supports `instruction_done` if called directly. The daily recap is exempt. |
| `MILESTONE_LEVELS` | | `10,25,50,75,90,99` | Comma-separated skill levels (2 to 99) that trigger main-channel posts. |
| `DISCORD_RECAP_HOUR_UTC` | | `18` | UTC hour (0 to 23) for the daily recap post. `off` disables the recap. |
| `DISCORD_SHOW_SPEND` | | `0` | `1` shows the spend of the month on the public status card and in the `/status` reply of players. Operators always see the spend in `/status`. |
| `DISCORD_WELCOME` | | `1` | `0` disables the welcome reply. With `1`, the bot replies once to the first channel message of each member who never gave an instruction. |
| `DISCORD_LOG_THREAD` | | `adventure-log` | Thread name for the adventure log. |
| `DISCORD_GALLERY_THREAD` | | `gallery` | Thread name for the gallery. Must differ from `DISCORD_LOG_THREAD`. |
| `DISCORD_SILENT` | | unset | `1` suppresses all notifications; `0` notifies on every post; unset notifies only on main-channel posts. |
| `DISCORD_CARDS` | | `1` | `0` disables drawn cards. |
| `PROXY_PORT` | | `7790` | Loopback port of the proxy (1 to 65535). Guild *n* (from 0) uses `PROXY_PORT + n`. |
| `GAMELINK_SOCKET` | | unset | Split-mode Unix socket path. Gamelink defaults to `/run/rs-gamelink/gamelink.sock`. |
| `GAMELINK_TOKEN_FILE` | with `GAMELINK_SOCKET` | | Absolute path to a bearer token file (at least 32 characters). |
| `GAMELINK_GUILD` | | unset | Optional single-guild filter for `src/gamelink/main.ts` (`rs-gamelink@.service` sets `GAMELINK_GUILD=%i`). The `gamelinkSocket` of that guild in `GUILDS_FILE` must equal `GAMELINK_SOCKET`, or gamelink exits with code 2. |
| `BACKUP_AGE_RECIPIENT` | | unset | Optional `age` public key for `scripts/server-backup.sh` (`.tar.gz.age`). |
| `BACKUP_AGE_IDENTITY` | | unset | Optional `age` private key file for `scripts/server-restore-test.sh`. |

Spend values are estimates computed from token counts and the price table in `src/agent/spend.ts`. Set a hard spend limit in the Anthropic console as well.

### Settings of `rs-boxd`

`rs-boxd.service` ([deploy-server.md](deploy-server.md#optional-socket-activated-rs-boxd)) reads these variables from its own systemd environment (`sudo systemctl edit rs-boxd.service`), never from `secrets/bot.env`. `src/box/boxd.ts` reads them. `scripts/box-check.ts` reads `BOX_USER`, `BOX_BUN_PATH`, `BOXD_SOCKET` and `BOXD_TMP_DIR` from its own environment, not from the unit: with another `BOXD_TMP_DIR` in the unit, give the check the same value ([deploy-server.md](deploy-server.md#optional-socket-activated-rs-boxd), step 5).

| Variable | Unit value | Default in code | Meaning |
|---|---|---|---|
| `BOX_USER` | `rsbox` | `rsbox` | The one Unix user that runs every job. |
| `BOX_BUN_PATH` | `/usr/local/bin/bun` | `/usr/local/bin/bun` | Bun binary of the jobs. |
| `BOXD_SOCKET` | `/run/rs-boxd/boxd.sock` | `/run/rs-boxd/boxd.sock` | Socket path, used when systemd passes no socket (`rs-boxd.socket` normally does). |
| `BOXD_TMP_DIR` | `/run/rs-boxd/tmp` | `/run/rs-boxd/tmp` | Base directory of the per-job temporary directories. The unit caps it with `TemporaryFileSystem=`; change both together. |
| `BOXD_ALLOWED_ROOT` | `/opt/rs-discord-bot` | working directory | Jobs may use `file` and `cwd` paths only inside this directory. |
| `JOB_MEMORY_MB`, `JOB_PIDS`, `JOB_CPU_PERCENT` | | `1024`, `256`, `100` | The ceiling of each job's limits when `rs-boxd` has a job cgroup, with the same ranges as the bot. A job gets the value that the bot sends, lowered to this one when it is higher, or this one when the bot sends none. A malformed or out-of-range value stops `rs-boxd` from starting. |

### Multi-guild configuration (`GUILDS_FILE`)

To serve up to 20 channels from one bot process, point `GUILDS_FILE` at a JSON array. The file holds no passwords. Each entry names the environment variable (`passwordEnv`) that holds its password.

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
| `dataSubdir` | | Subdirectory under `DATA_DIR` (cannot be `revision-changed`). Default: `name`. |
| `boxUser` | | Box Unix user for this guild in `sudo` mode. Default: `BOX_USER`. With `BOXD_SOCKET`, leave it unset or set it to `BOX_USER`: `rs-boxd` runs every job as its own single `BOX_USER`, and the bot refuses to start when the guilds' `boxUser` values differ from each other or from `BOX_USER`. |
| `operatorRoleId` | | Discord operator role ID. Default: `DISCORD_OPERATOR_ROLE_ID`. |
| `dedicatedChannel` | | `true` or `false`: the channel is only for the bot. Default: `DISCORD_DEDICATED_CHANNEL`. |
| `monthlyCapUsd` | | Per-guild monthly spend cap override in USD (0 to 10000). |
| `gamelinkSocket` | | Gamelink Unix socket of this guild. Required for a guild that its own `rs-gamelink@<guild>.service` serves: it must be that instance's `GAMELINK_SOCKET` (`/run/rs-gamelink/<guild>.sock`), or the instance exits with code 2. The all-guild `rs-gamelink.service` exits with code 2 when a guild names another socket. |

Guilds that share a `boxUser` run jobs one at a time because the runner kills all processes of that user after each job. Give each guild its own `boxUser` (in `sudo` mode; `rs-boxd.service` runs all jobs under one configured `BOX_USER`) to run jobs concurrently.

With more than one guild, a guild whose channel cannot work at start is detached: the channel is not a text channel, or Discord answers Unknown Channel, Missing Access, or Missing Permissions. A detached guild takes no requests, the bot sends one alert to `ALERT_CHANNEL_ID` (only the log has it when that is unset), and the other guilds keep running. Fix the channel or remove the guild from `GUILDS_FILE`, then restart the bot. Any other attach failure, a bot with one guild, or the last guild still exits with code 1, so that systemd restarts the bot (at most 3 starts in 10 minutes). In split mode, a detached guild stays logged in to the game at gamelink until you also remove it from the `GUILDS_FILE` of gamelink (or stop its `rs-gamelink@<guild>` instance) and restart gamelink. The bot ignores the `/health` counters of that guild and logs this once.

## Stored data and upgrades

- **Snapshots.** While the account is in the game, the bot writes a state snapshot when the compact state changes, at most one per 30 seconds, and at least one per 10 minutes. An idle account in the game writes 144 rows a day, not 2,880. The XP chart, the daily recap and the XP rate of the status card take the newest row before a time as the state at that time.
- **Retention.** The hourly prune of `bot.sqlite` deletes snapshots after 7 days, events after 14 days, and finished instructions and spend rows after 90 days (the newest notes review of each guild stays). Queue votes go with their instruction. Waiting and running instructions, goals, pause states, timers, seen values, and script stats have no age limit.
- **Discord data.** The instructions hold the display name, the user ID, the message ID, and the full text of each request, and the events hold up to 200 characters of it for 14 days. Deleting a Discord message does not delete these copies. [Stored Discord data and retention](security.md#stored-discord-data-and-retention) in security.md lists every column that holds Discord data and how to erase the data of one user.
- **Deleted rows.** The bot opens `bot.sqlite` with SQLite's `secure_delete`, so a delete overwrites the removed rows in the file. Rows that a build without it deleted can stay in unused pages. After that upgrade, stop the bot once and run `VACUUM` as the owner of the file, for example `sudo -u rsbot sqlite3 /opt/rs-discord-bot/data/bot.sqlite 'VACUUM;'` on a server (package `sqlite3`). Backups keep their own copies: `scripts/server-backup.sh` keeps 14 daily archives (`KEEP=14`), unencrypted unless `BACKUP_AGE_RECIPIENT` is set, and an archive made with `sqlite3 .backup` before the `VACUUM` keeps the old remnants until it rotates out (`scripts/server-backup.sh` uses `VACUUM INTO` when `sqlite3` is not installed, and such an archive has none).
- **A removed or renamed guild.** When a guild leaves `GUILDS_FILE`, the first prune after the start (then hourly) stops its waiting and running instructions. 90 days after the bot first ran without it, the prune deletes all its rows: instructions, queue votes, timers, goal and pause state, seen values, and script stats. If you add it again before then, it keeps everything but the stopped queue. A detached guild is still configured and keeps all its data. The prune never deletes the files in a guild's data directory.
- **From one channel to `GUILDS_FILE`.** The one-channel form stores its rows under the guild name `main`. Name one guild `main` in `GUILDS_FILE` to keep them, or the prune stops and later deletes them. The one-channel form keeps its saved scripts and notes (`scripts/`, `notes.md`, `diary.md`, `personality.md`, `seed-hashes.json`) in `DATA_DIR` itself, and a guild in `GUILDS_FILE` uses `DATA_DIR/<dataSubdir>`, so move them to `DATA_DIR/main`.
- **Schema upgrades.** A newer build migrates `bot.sqlite` at start, and an older build then refuses to open it (`The database schema version <n> is newer than this program (<m>).`). Schema version 10 (`guild_state.unconfigured_since`, for the removed-guild prune) is such a step. To go back to an older build, restore a backup from before the upgrade.

## Limits of this version

- Without `BOX_USER`, AI-written code can read the bot's secrets. Even with `BOX_USER`, cgroup limits require `Delegate=yes` and network limits require the firewall script ([security.md](security.md)).
- In a real guild, live runs covered the status card, card posts, adventure log, questions, and instructions. Daily recap, gallery, slash commands, operator controls, and queue votes have unit tests only ([roadmap.md](roadmap.md)).
- Hourly wake counts, trigger state, and hourly post/gallery counts live in memory and reset on restart. Events, persisted goals (`guild_state.goal`), queue votes (`queue_votes`), and script telemetry (`script_stats`) persist in SQLite.
- All guilds in one bot instance share one `RS_SERVER_HOST`.

## Production deployment

Production setup, `BOX_USER` isolation, split mode, systemd units, firewalls, and operational deploy scripts live in [deploy-server.md](deploy-server.md).
