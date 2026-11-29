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
4. On the **OAuth2** page, create an invite URL with the `bot` and `applications.commands` scopes. Grant these permissions: View Channels, Send Messages, Read Message History, Add Reactions, Attach Files, Manage Messages, Create Public Threads, and Send Messages in Threads. The bot also requests the Guild Message Reactions intent. That intent requires no portal setting.
5. Open the invite URL and add the bot to your Discord server.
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

- **Requests.** Talk to the bot in plain words, or run `/queue`. With `DISCORD_READ_ALL=1`, no `@mention` is needed. A small model reads each channel message and checks if it addresses the bot. Unrelated chat between people receives no reply.
- **Queueing and votes.** Requests enter a queue capped at `QUEUE_MAX` waiting items total (5 by default) and 2 per user. The bot reacts with `✅` when idle, `⏳` when another instruction is running, or `⏸️` when the guild is paused. In open channels with `DISCORD_CONFIRM_DESTRUCTIVE=1` and no allowed role set, requests with destructive verbs (both plain-word messages and `/queue`) ask for button confirmation first. Adding a `👍` reaction on a waiting request moves it up one place, persisted across restarts. Each allowed member counts once per request.
- **Questions and stopping.** A question such as "what are you doing?" receives a short reply at once. Write "stop that", run `/stop`, or click **Stop** on the **Working on** message to kill the active job.
- **Cancelling queued items.** Requesters can cancel their own waiting row with `/cancel`, **Cancel** inside **Status**, or `❌`/`✖️`.
- **Operator controls.** Members with `DISCORD_OPERATOR_ROLE_ID`, `operatorRoleId`, `ManageGuild`, or `Administrator` can cancel any waiting row. They can also pause or resume the guild with `pause`, `resume`, `/pause`, or the **Pause**/**Resume** button.

For each instruction, the bot posts a **Working on** message with a **Stop** button (removed when finished) and edits it with progress. When the instruction finishes, the message attaches a drawn `receipt.png` card that embeds the summary, cost, and game frame when the frame is 700 KB or smaller. If the frame exceeds 700 KB, drawn cards are off, or receipt rendering falls back, the bot attaches `frame.png` separately and includes the summary and cost in the message text.

### Output channels and status card

- **Status card.** One pinned message per guild shows the persisted goal, the current step, HP, queue length, spend, and a recent frame. While an instruction runs, the bot edits it every 15 seconds. It starts with 7 buttons across two rows and expands to 9 (capped at 10) once the threads exist. Row 1 holds **Status**, **Skills**, **Inventory**, **Equipment**, and **Bank**. Row 2 holds **GE** and **Nearby**, plus **Adventure Log ↗** and **Gallery ↗** when active. Clicking **Status** opens an ephemeral drawn status card plus the active instruction, goal, queue, up to 10 pending timers, spend, game state, and operator controls.
- **Adventure log.** The `DISCORD_LOG_THREAD` thread posts first-person lines ("I reached Attack 20.", "I finished a request for Sam ...") for level-ups, item gains, deaths, receipts, wakes, and `post` tool calls. Item gains within 60 seconds batch into one line, and consecutive lines within 2 minutes append to the previous message.
- **Gallery.** The `DISCORD_GALLERY_THREAD` thread posts a close portrait or game frame for each death and each skill milestone (`MILESTONE_LEVELS`), attaching up to 2 extra buffered frames (up to 3 frames total as a strip), capped at 6 posts per hour.
- **Main-channel posts.** Level milestones (merged within 60 seconds), deaths, and the daily recap post to the main channel with a drawn card (`src/cards/` renders 15 card kinds in a 2004 stone-panel style). `DISCORD_POSTS_PER_HOUR` caps milestone and death posts (`0` disables them). The daily recap at `DISCORD_RECAP_HOUR_UTC` is exempt from that hourly cap and includes a 24-hour XP chart.

### Autonomous wakes and protections

- **Wakes.** The bot wakes the AI without a human message for scheduled timers (1 to 1440 minutes, up to 10 pending timers per guild), HP below 30% (`trigger_urgent`), death (`trigger_urgent`), stuck jobs (`WATCHDOG_MINUTES`), full inventory (28 of 28 slots, at most once in 30 minutes when idle), and the daily notes review (`NOTES_REVIEW_HOUR_UTC`). Each guild allows at most 6 timer and trigger wakes per hour while the daily spend allowance has room.
- **Crash recovery.** The queue lives in SQLite. A clean stop (`SIGTERM` or `SIGINT`) resumes the current instruction on restart. After 3 unclean restarts on one instruction, the bot marks it stopped to prevent crash loops.
- **Built-in protections and starter knowledge.** Every job loads `src/box/protections.ts`. It eats food at 40% HP or below, and flees 10 tiles at 25% HP or below with no food. A job can disable them with `protections.off()`. On startup, `src/agent/seed.ts` copies the starter seed scripts from `seed/` into each guild without overwriting existing scripts. The AI can search `knowledge/` (`src/agent/knowledge.ts`), `vendor/rs-sdk/learnings/`, `vendor/rs-sdk/wiki/`, and generated tables (`src/agent/catalog.ts`, `src/agent/wield.ts`).

## Settings reference

`src/bot/config.ts`, `src/shared/config.ts`, and `src/shared/game-config.ts` read these environment variables (`.env.example` lists them with comments).

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `RS_ACCOUNT`, `RS_PASSWORD` | yes, without `GUILDS_FILE` | | Game account credentials. See [.env.example](../.env.example). |
| `RS_SERVER_HOST`, `RS_GATEWAY_URL`, `RS_BOT_PAGE_URL` | | demo world | Game server host (`rs-sdk.maxbittker.com`), gateway (`wss://<host>/gateway`), and bot page (`https://<host>/bot`). |
| `RS_ALLOW_DEMO` | for demo world | | Must be `1` when connecting to `rs-sdk.maxbittker.com`. |
| `RS_FPS` | | `15` | Game tab frame rate, from 10 to 50. |
| `RS_CHROME_PATH` | | puppeteer Chrome | Absolute path to the Chrome binary. Server bootstrap writes this to `server.env`. |
| `DISCORD_TOKEN` | yes | | Discord bot token. |
| `DISCORD_CHANNEL_ID` | yes, without `GUILDS_FILE` | | Channel ID where the bot listens and posts. |
| `GUILDS_FILE` | | | Path to a JSON guild list. Ignores `RS_ACCOUNT`, `RS_PASSWORD`, `DISCORD_CHANNEL_ID`, `DISCORD_ALLOWED_ROLE_ID`, and `DISCORD_ALLOW_EVERYONE`. |
| `DISCORD_ALLOWED_ROLE_ID` | yes, or next row | | Role ID allowed to give and stop instructions. |
| `DISCORD_ALLOW_EVERYONE` | | | `1` lets every channel member give and stop instructions. |
| `DISCORD_OPERATOR_ROLE_ID` | | unset | Role ID (or per-guild `operatorRoleId`) allowed to pause/resume, cancel others' queued rows, and stop active jobs. Falls back to `ManageGuild` or `Administrator`. |
| `DISCORD_REGISTER_SLASH_COMMANDS` | | `1` | `0` disables guild-scoped slash command registration (`/status`, `/queue`, `/stop`, `/pause`, `/cancel`). |
| `DISCORD_CONFIRM_DESTRUCTIVE` | | `0` | `1` requires button confirmation in open channels (when `DISCORD_ALLOWED_ROLE_ID` / `allowedRoleId` is unset) before queueing requests with destructive verbs, including `/queue`. |
| `ALERT_CHANNEL_ID` | | unset | Private operator channel ID for `rs-alert@.service` (`server-alert.sh` refuses player channels) and split-mode `/health` warnings (which fall back to the guild channel if unset). |
| `ANTHROPIC_API_KEY` | yes, or next row | | Anthropic API key. |
| `ANTHROPIC_AUTH_TOKEN` | | | Optional bearer token in place of `ANTHROPIC_API_KEY`. Redacted from logs and Discord text. |
| `AI_MODEL` | | `claude-sonnet-5-5` | Primary model for the agent loop. |
| `AI_EFFORT` | | `medium` | Reasoning effort: `low`, `medium`, `high`, `xhigh`, or `max`. |
| `AI_MAX_TURNS` | | `25` | Model call limit per instruction (1 to 200). |
| `AI_MAX_INSTRUCTION_USD` | | `2` | Per-instruction USD spend cap (0.01 to 100). |
| `AI_MAX_INSTRUCTION_MIN` | | `120` | Wall-clock limit per instruction in minutes (1 to 1440). |
| `AI_MAX_JOB_MIN` | | `15` | Longest job timeout in minutes (1 to 60). |
| `NOTES_REVIEW_HOUR_UTC` | | unset | UTC hour (0 to 23) for the daily notes review wake on `ESCALATION_MODEL` using the 7-tool `REVIEW_TOOLS` allowlist. |
| `AI_MONTHLY_CAP_USD` | | `30` | Monthly UTC spend cap across all guilds (0 to 10000). At 80% of a guild share or the cap, the loop drops to `SMALL_MODEL` with no escalation. |
| `SPEND_RESET_DAY` | | `1` | Day of the month (1 to 28) when the spend period resets. |
| `ESCALATION_MODEL` | | `claude-opus-5-5` | Model used after `escalate` and for trigger wakes (`low_hp`, `death`). Set `none` to disable escalation. |
| `SMALL_MODEL` | | `claude-haiku-5-5` | Model that filters channel messages and answers short questions. |
| `DISCORD_READ_ALL` | | `1` | `0` answers only direct mentions and replies. |
| `WATCHDOG_MINUTES` | | `5` | Minutes without XP, position, or inventory change before stopping a job (1 to 120). |
| `DATA_DIR` | | `data` | Directory for `bot.sqlite` (retention: 7d snapshots, 14d events, 90d instructions and spend) and per-guild scripts, notes, and job files. |
| `GAMELINK_IDLE_GUARD` | | `1` | `0` disables the 10-minute idle logout reset. |
| `QUEUE_MAX` | | `5` | Waiting queue cap per guild (1 to 50; 2 waiting per user by default). |
| `USER_COOLDOWN_S` | | `30` | Seconds between instructions from one user (0 to 3600). |
| `BOX_USER` | yes, or next row | | Unix user for job isolation (`sudo` or `rs-boxd`). |
| `BOXD_SOCKET` | | unset | Unix socket path for `rs-boxd` (for example `/run/rs-boxd/boxd.sock`). |
| `BOXD_TMP_DIR` | | `/run/rs-boxd/tmp` | Base directory for per-job temporary directories inside `rs-boxd` (`src/box/boxd.ts`). |
| `BOXD_ALLOWED_ROOT` | | `rs-boxd` working directory | Root directory containment for `rs-boxd` (`src/box/boxd.ts`, `/opt/rs-discord-bot` in systemd); rejects `file` or `cwd` paths outside it. |
| `BOT_ALLOW_UNSANDBOXED` | | | `1` allows startup without `BOX_USER`. Local development only. |
| `BOX_BUN_PATH` | | `/usr/local/bin/bun` | Bun binary executed by `BOX_USER`. |
| `JOB_MEMORY_MB` | | `1024` | Job cgroup memory limit in MB when `Delegate=yes` (64 to 65536). |
| `JOB_PIDS` | | `256` | Job cgroup process limit (16 to 32768). |
| `JOB_CPU_PERCENT` | | `100` | Job cgroup CPU limit in percent of one core (5 to 6400). |
| `DISCORD_POSTS_PER_HOUR` | | `4` | Hourly cap for main-channel milestone and death posts per guild (0 to 60; `0` disables them). `guild.ts` records `instruction_done` for the recap without duplicating the instruction reply; `MainPosts.onEvent` supports `instruction_done` if called directly. The daily recap is exempt. |
| `MILESTONE_LEVELS` | | `10,25,50,75,90,99` | Comma-separated skill levels (2 to 99) that trigger main-channel posts. |
| `DISCORD_RECAP_HOUR_UTC` | | unset | UTC hour (0 to 23) for the daily recap post. |
| `DISCORD_LOG_THREAD` | | `adventure-log` | Thread name for the adventure log. |
| `DISCORD_GALLERY_THREAD` | | `gallery` | Thread name for the gallery. Must differ from `DISCORD_LOG_THREAD`. |
| `DISCORD_SILENT` | | unset | `1` suppresses all notifications; `0` notifies on every post; unset notifies only on main-channel posts. |
| `DISCORD_CARDS` | | `1` | `0` disables drawn cards. |
| `PROXY_PORT` | | `7790` | Loopback port of the proxy (1 to 65535). Guild *n* (from 0) uses `PROXY_PORT + n`. |
| `GAMELINK_SOCKET` | | unset | Split-mode Unix socket path. Gamelink defaults to `/run/rs-gamelink/gamelink.sock`. |
| `GAMELINK_TOKEN_FILE` | with `GAMELINK_SOCKET` | | Absolute path to a bearer token file (at least 32 characters). |
| `GAMELINK_GUILD` | | unset | Optional single-guild filter for `src/gamelink/main.ts` (`rs-gamelink@.service` sets `GAMELINK_GUILD=%i`). |
| `BACKUP_AGE_RECIPIENT` | | unset | Optional `age` public key for `scripts/server-backup.sh` (`.tar.gz.age`). |
| `BACKUP_AGE_IDENTITY` | | unset | Optional `age` private key file for `scripts/server-restore-test.sh`. |

Spend values are estimates computed from token counts and the price table in `src/agent/spend.ts`. Set a hard spend limit in the Anthropic console as well.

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
| `name` | yes | Guild key in SQLite and logs (`^[a-z0-9_-]{1,32}$`). |
| `channelId` | yes | Discord channel ID for this guild. |
| `allowedRoleId` or `allowEveryone: true` | yes | Who can give and stop instructions. |
| `account` | yes | Game account name (must be unique per guild). |
| `passwordEnv` | yes | Environment variable holding the password (stored in `secrets/bot.env` in single-process mode, or `/etc/rs-gamelink/account.env` in split mode). |
| `dataSubdir` | | Subdirectory under `DATA_DIR` (cannot be `revision-changed`). Default: `name`. |
| `boxUser` | | Box Unix user for this guild in `sudo` mode (ignored when `BOXD_SOCKET` is set, as `rs-boxd` uses its single `BOX_USER`). Default: `BOX_USER`. |
| `operatorRoleId` | | Discord operator role ID. Default: `DISCORD_OPERATOR_ROLE_ID`. |
| `monthlyCapUsd` | | Per-guild monthly spend cap override in USD (0 to 10000). |
| `gamelinkSocket` | | Per-guild gamelink Unix socket path (for `rs-gamelink@.service`). |

Guilds that share a `boxUser` run jobs one at a time because the runner kills all processes of that user after each job. Give each guild its own `boxUser` (in `sudo` mode; `rs-boxd.service` runs all jobs under one configured `BOX_USER`) to run jobs concurrently.

## Limits of this version

- Without `BOX_USER`, AI-written code can read the bot's secrets. Even with `BOX_USER`, cgroup limits require `Delegate=yes` and network limits require the firewall script ([security.md](security.md)).
- On a real Discord server, live runs covered the status card, card posts, adventure log, questions, and instructions. Daily recap, gallery, slash commands, operator controls, and queue votes have unit tests only ([roadmap.md](roadmap.md)).
- Hourly wake counts, trigger state, and hourly post/gallery counts live in memory and reset on restart. Events, persisted goals (`guild_state.goal`), queue votes (`queue_votes`), and script telemetry (`script_stats`) persist in SQLite.
- All guilds in one bot instance share one `RS_SERVER_HOST`.

## Production deployment

Production setup, `BOX_USER` isolation, split mode, systemd units, firewalls, and operational deploy scripts live in [deploy-server.md](deploy-server.md).
