<p align="center">
  <img src="docs/assets/banner.svg" width="100%" alt="Channel Plays. One game character. A whole Discord channel. Ask in plain words. An AI plays.">
</p>

<p align="center">
  <a href="https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml"><img src="https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-3dd6b5" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/Bun-1.4.5-f5b841" alt="Bun 1.4.5">
  <img src="https://img.shields.io/badge/TypeScript-strict-6aa8ff" alt="TypeScript strict">
</p>

**Channel Plays (`rs-sdk-discord-bot`) is a self-hosted Discord bot where a whole channel plays one [rs-sdk](https://github.com/MaxBittker/rs-sdk) account together.**

Channel members request goals in plain words or with slash commands. An AI writes TypeScript against `rs-sdk` and runs each job in an isolated OS user (`box`). It switches to `$0` autopilot for repeat grinds and posts 2004-style status cards and receipts back to Discord.

<p align="center">
  <a href="#try-it">Quickstart</a> ·
  <a href="#see-it-in-discord">See it in Discord</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#commands-and-cards">Commands &amp; cards</a> ·
  <a href="#security">Security</a> ·
  <a href="docs/README.md">Docs</a>
</p>

## See it in Discord

<p align="center">
  <img src="docs/assets/chat.svg" width="100%" alt="Illustration of Channel Plays in a Discord channel: Mia queues a tree-chopping request with thumbs-up votes, the app replies and posts a 2004-style Request complete card with duration, turns, and cost, and a pinned Adventurer Status card shows live progress and 11 action and thread buttons.">
  <br><sub>Illustration of channel flow. The names and numbers are examples.</sub>
</p>

### Rendered Discord cards

Direct output from `src/gamelink/card-tab.ts` and `src/cards/samples.ts` (6 of 17 card kinds). Per [CONTRIBUTING.md](CONTRIBUTING.md), the repository omits runtime game sprites, so skill badges show initials and item icon slots stay blank.

<p align="center">
  <img src="docs/assets/card-live-status.png" width="48%" alt="Rendered Adventurer Status card (live_status) showing LIVE state in Draynor Village, active willow-chopping goal at 68% with Autopilot, HP 28/31, bag, quests, queue, total level 312, Woodcutting xp/h, and Up Next queue.">
  <img src="docs/assets/card-receipt.png" width="48%" alt="Rendered Request complete card showing Robin's request to chop and bank oak logs near Draynor, 1 hour 12 minutes across 14 turns for $0.37, plus Woodcutting 30 to 31 (+4,100 xp) and item deltas.">
</p>
<p align="center">
  <img src="docs/assets/card-daily-recap.png" width="48%" alt="Rendered Daily recap card for Friday, 27 November 2026 showing 6 instructions, 3 level ups, 1 death, 48,210 XP gained, 41 wakes, 212 turns, and XP bars for Woodcutting and Firemaking.">
  <img src="docs/assets/card-xp-chart.png" width="48%" alt="Rendered XP per hour chart card over the last 24 hours UTC plotting Total (69,880), Woodcutting (44,640), and Firemaking (1,800).">
</p>
<p align="center">
  <img src="docs/assets/card-level-up.png" width="48%" alt="Rendered Level up card showing Woodcutting advancing to level 31, total level 214, and 1,623 XP to level 32.">
  <img src="docs/assets/card-skills.png" width="48%" alt="Rendered Skills card showing Combat level 21, Total level 406, and all 19 skill levels including boosted Defence (11/8) and drained Hitpoints (18/22).">
</p>

## What makes it different

**Collaborative Discord UX:**
- **Shared queue and voting.** Members queue instructions in plain words or with `/queue`. Adding `👍` moves a waiting request up, `❌` or `/cancel` removes it, and `🤖` rescues a missed plain message. Open channels can require button confirmation for destructive verbs (`DISCORD_CONFIRM_DESTRUCTIVE`).
- **Made for beginners.** A new member receives one short welcome. `/help` and **How to Play** open a private guide with examples scaled to current levels and clear boundaries. The **Working on** message explains each step in plain words, and finished quests receive celebration posts.
- **Slash commands and buttons.** Seven slash commands (`/help`, `/status`, `/goal`, `/queue`, `/stop`, `/pause`, `/cancel`) work alongside plain text. The status card, normally pinned, updates every 15 seconds while an instruction runs. It starts with 9 buttons across 2 rows (`Status`, `Skills`, `Inventory`, `Equipment`, `Bank`, `Quests`, `Market (GE)`, `Nearby`, `How to Play`) and expands to 11 buttons across 3 rows once `Adventure Log ↗` and `Gallery ↗` exist.
- **Focused threads and 17 card kinds.** Level-ups, item gains, deaths, and receipts post to `adventure-log` or `gallery` threads. Main posts, replies, and the daily UTC recap with a 24-hour XP chart render 17 retro card kinds, including the graphical live status card.

**Compounding agent and cost control:**
- **Reusable scripts and telemetry.** The AI starts with 9 seed scripts in `seed/`, 13 guides in `knowledge/`, and `vendor/rs-sdk` wiki docs. It saves reusable TypeScript scripts across restarts and checks `script_stats` run counts, success rates, and XP rates before writing new code.
- **Persistent notes, diary, and ledgers.** The agent keeps lasting facts in `notes.md`, active steps in `task.md`, dated lines in `diary.md`, item origins per 8×8-tile region in `item_ledger`, and completed quests in `finished_quests`.
- **`$0` autopilot and continue mode.** Measurable `/goal` targets can repeat a saved script in autopilot with zero AI model calls until the target is met. Multi-step goals use continue mode under step and USD caps (`AI_CONTINUE_MAX_STEPS`, `AI_CONTINUE_MAX_USD`).
- **Three-tier routing and spend caps.** `SMALL_MODEL` filters channel chat and answers quick questions, `AI_MODEL` drives normal wakes, and `ESCALATION_MODEL` handles `escalate` calls, low-HP or death wakes, and the daily notes review. `AI_MONTHLY_CAP_USD` drops to `SMALL_MODEL` at 80% and halts wakes at 100%.

**OS isolation and survival protections:**
- **Three-user split mode.** `rsbot`, `rsgame`, and `rsbox` (or socket-activated `rs-boxd`) separate the Discord token, Anthropic API key, game password, and AI code. One bot can serve up to 20 channels from `GUILDS_FILE`.
- **Event-driven wakes and built-in survival.** Long TypeScript jobs run without an AI in the loop until completion, low HP, death, a full bag, or the progress watchdog (`WATCHDOG_MINUTES`). Every job loads `src/box/protections.ts` to eat at 40% HP or flee at 25% HP without food.

## How it works

1. `SMALL_MODEL` classifies each channel message as a request, a question, a stop, or unrelated chat.
2. When a queued instruction starts, `AI_MODEL` (or `ESCALATION_MODEL`) writes TypeScript against `rs-sdk` or reuses a saved script.
3. The job runs as `BOX_USER` (`rsbox`), which holds only a short-lived rotating `bootToken` and no secrets.
4. The proxy in `gamelink` checks every action against an allowlist, injects the game password, and forwards to the gateway.
5. The orchestrator diffs state snapshots (`src/events/`), requests renders from `card tab`, and posts updates to Discord.

[docs/design.md](docs/design.md) covers the full architecture, agent loop, and event rules.

```mermaid
flowchart LR
  Discord["Discord channel"] <--> Bot["orchestrator (rsbot): Discord token, API key"]
  Bot <-->|"AI API"| AI["Anthropic API"]
  Bot -->|"boot token + code"| Box["box (rsbox): AI code"]
  Box -->|"job result (stdout)"| Bot
  subgraph Gamelink["gamelink (rsgame): game password"]
    Proxy["proxy (action policy)"]
    GameTab["game tab (Chromium)"]
    PictureRig["picture rig (frames)"]
    CardTab["card tab (Chromium)"]
  end
  Box -->|"boot token + actions"| Proxy
  Bot <-->|"Unix socket"| Gamelink
  Gamelink -->|"PNG cards + frames"| Bot
  Proxy <-->|"WebSocket"| Game["rs-sdk game server"]
  GameTab <-->|"HTTPS / WebSocket"| Game
  GameTab -->|"canvas copy"| PictureRig
```

The game is the 2004 RuneScape-style server of [rs-sdk](https://github.com/MaxBittker/rs-sdk). Channel Plays is independent and has no link to `rs-sdk`, its maintainer, or Jagex Ltd.

## Requirements and status

| Platform or need | Support status | Notes |
|---|---|---|
| Ubuntu 26.04 LTS / WSL2 Ubuntu 24.04 | Full stack and live bot | Runs the local stack, `gamelink`, `BOX_USER` isolation, and Discord bot |
| Windows | Type check and unit tests | Runs `bun run check`; bash, Linux, and Unix-socket tests skip |
| Runtime and keys | Bun 1.4.5 and Git | Live Discord play also needs a Discord token (**Message Content Intent**) and an Anthropic key |
| Resource footprint | About 1.1 GB RAM | Measured for one account (67% of 1 CPU core) on a 4 vCPU / 8 GB host ([docs/measurements.md](docs/measurements.md)) |
| Project maturity | All 7 milestones built | [docs/roadmap.md](docs/roadmap.md) separates live-verified features from test-only features |

## Try it

Choose the path that matches your goal.

### 1. Run the test suite

Clone with submodules, install dependencies, and run the type check, boundary lint, and tests. On Ubuntu, install the Chrome libraries in [docs/development.md](docs/development.md#prepare-linux-or-wsl2-ubuntu) first.

```bash
git clone --recurse-submodules https://github.com/Giftedx/rs-sdk-discord-bot.git
cd rs-sdk-discord-bot
bun install
bun run check
```

- If `bun test` finds no browser, run `bunx puppeteer browsers install chrome` once.
- If Chromium stops with `No usable sandbox!`, skip browser tests with `RS_SKIP_BROWSER_TESTS=1 bun test` or read [Tests that launch Chromium](docs/development.md#tests-that-launch-chromium). Never add `--no-sandbox`.

### 2. Watch the AI loop locally for $0

On Linux or WSL2, `scripts/bot-smoke.ts` runs the real `rs-sdk` local stack, proxy, game tab, script store, SQLite database, and drawn receipt card. It uses a scripted model and needs no Discord token or API key.

```bash
bun run stack:start
RS_ACCOUNT=smokelocal RS_PASSWORD=x bun scripts/bot-smoke.ts
bun run stack:stop
```

See [docs/development.md#local-stack](docs/development.md#local-stack) and [docs/running-the-bot.md#smoke-test-without-discord](docs/running-the-bot.md#smoke-test-without-discord) for details.

### 3. Host the bot for your own guild (Discord server)

Read [Security](#security) and [Be a good guest on the demo world](#be-a-good-guest-on-the-demo-world) before connecting to a live guild or remote game server.

- Follow [docs/deploy-server.md](docs/deploy-server.md) to prepare Ubuntu 26.04 LTS with `BOX_USER` isolation, `systemd` units, backups, and firewalls.
- Follow [docs/running-the-bot.md](docs/running-the-bot.md) to create the Discord application, configure secrets, and start the bot.

### 4. Play in an existing Discord channel

If you already have access to a running channel, read [docs/running-the-bot.md#playing-in-discord](docs/running-the-bot.md#playing-in-discord) for requests, votes, commands, and card buttons.

### Commands and cards

<details>
<summary>Quick reference: 7 slash commands and buttons</summary>

| Control | Where | Who | Action |
|---|---|---|---|
| `/help` | Slash command | Anyone | Private beginner guide with level-scaled examples and button help |
| `/status` | Slash command | Allowed role / operator | Ephemeral status card, goal, queue, up to 10 timers, spend, and controls |
| `/goal [clear]` | Slash command | Allowed role / operator | Show current goal progress bar and autopilot state, or clear them |
| `/queue [instruction]` | Slash command | Allowed role / operator | Show waiting queue, or enqueue an instruction |
| `/stop` | Slash command | Allowed role / operator | Stop the running instruction (and autopilot if active) |
| `/pause [paused]` | Slash command | Operator | Pause or resume new instructions and wakes |
| `/cancel [id]` | Slash command | Requester / operator | Cancel your newest waiting request or a specific waiting ID |
| `Status`, `Skills`, `Inventory`, `Equipment`, `Bank`, `Quests`, `Market (GE)`, `Nearby` | Status card | Allowed role / operator | Ephemeral status sheet or drawn info card |
| `Adventure Log ↗`, `Gallery ↗` | Status card (once threads exist) | Channel members | Open the Adventure Log or Gallery thread |
| `How to Play` | Status card | Anyone | Open the same private beginner guide as `/help` |
| `Stop` | **Working on** message | Allowed role / operator | Stop the active instruction and kill its job |
| `🏦 Go check the bank` | Unseen-bank reply | Allowed role / operator | Queue `walk to the nearest bank and open it` |
| `Pause` / `Resume`, `Cancel: ...`, `Cancel timer (HH:MM UTC): ...` | Ephemeral `/status` or `Status` reply | Operator / requester | Toggle pause, cancel a waiting row, or remove a pending AI timer |
| `Confirm` / `Cancel` | Destructive-action prompt | Requester / operator | Confirm or discard a flagged request in open channels |

</details>

<details>
<summary>Quick reference: 17 drawn card kinds</summary>

| Card kind | Width | Trigger / use |
|---|---|---|
| `instruction_receipt` | 548 px | Finished instruction summary, turns, cost, XP/item changes, and embedded frame (`<= 700 KB`) |
| `live_status` | 548 px | Graphical normally pinned status card (`status.png`) with embedded frame, goal bar, and queue |
| `level_up` | 560 px | Skill milestone post with level progress bar and XP to next level |
| `death` | 560 px | Death location, UTC timestamp, lost items, and suspected killer |
| `daily_recap` | 600 px | Scheduled daily UTC counts and skill XP bars |
| `xp_chart` | 600 px | 24-hour UTC XP-per-hour chart posted with the daily recap |
| `status` | 720 px | Ephemeral HP, goal, skill grid, and inventory summary (`/status` or `Status`) |
| `skills` | 560 px | Status-card button or question: current/base levels, total level, and combat level |
| `inventory` | 560 px | Status-card button or question: 4×7 backpack grid with item icons and counts |
| `equipment` | 560 px | Status-card button or question: 11 worn gear slots, combat level, and attack style |
| `bank` | 560 px | Status-card button or question: last seen bank items and total distinct count |
| `quests` | 560 px | Status-card button or question: quest list and completion counts |
| `ge` | 560 px | Status-card button or question: last seen Grand Exchange offers and fill state |
| `nearby` | 560 px | Status-card button or question: nearby NPCs, players, and ground items |
| `shop` | 560 px | Question or "show shop" request: last seen shop stock and coin prices |
| `prayer` | 560 px | Question or "show prayers" request: prayer points, level, and 15 prayers |
| `trade` | 560 px | Question or "show trade" request: last seen trade offer and confirm screen |

</details>

## Be a good guest on the demo world

By default, `RS_SERVER_HOST` points to the `rs-sdk` demo world (`rs-sdk.maxbittker.com`), which the `rs-sdk` maintainer operates. Local commands and tests in this repository never contact it.

- Ask the `rs-sdk` maintainer before you log a bot into the demo world. State that an AI drives it.
- Permission that someone else received does not cover your bot.
- Use one account.
- Do not leave an account idle in the world. The bot logs the account out after `IDLE_LOGOUT_MIN` minutes without work (60 by default) and logs it back in on the next request.
- Do not flood game chat. The proxy limits chat to 6 messages per minute.
- Do not depend on the demo world. It gives no guarantee of uptime or saved progress.

Scripts refuse the demo world unless `RS_ALLOW_DEMO=1` is set. Set `RS_SERVER_HOST`, `RS_GATEWAY_URL`, and `RS_BOT_PAGE_URL` to connect to your own game server.

## Security

> [!CAUTION]
> **This project does not claim to be secure.** It runs AI-written TypeScript steered by Discord and game chat. Run it only on a dedicated host that holds nothing else you care about, using `BOX_USER` and [split mode](docs/deploy-server.md#split-mode) rather than `BOT_ALLOW_UNSANDBOXED=1`.

- **Secret separation:** In split mode (`GAMELINK_SOCKET`), `rsbox` jobs receive only a rotating `bootToken` and never see the game password, Discord token, or API key.
- **Action policy:** The proxy denies actions outside an active job, blocks player attacks and trades (`interactPlayer`, `spellOnPlayer`), blocks `::` chat commands and logout controls, bounds parameters, and enforces rate limits. It does not inspect economic or spatial intent, so an instruction can still drop items, make bad trades, or walk into danger.
- **Box isolation:** Jobs run as `BOX_USER` (`sudo` or `rs-boxd`) with an egress firewall and optional per-job cgroups. Chromium always runs with its sandbox enabled.

Read [docs/security.md](docs/security.md) for trust boundaries, residual risks, and known gaps before deploying. See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Documentation

Browse the full [docs/README.md](docs/README.md) Diátaxis index and troubleshooting map, or jump straight to a guide:

| Need | Guide | Type |
|---|---|---|
| Clone, install, run tests, and start the local stack | [docs/development.md](docs/development.md) | Tutorial / How-to |
| Configure Discord, run locally, and review all env vars | [docs/running-the-bot.md](docs/running-the-bot.md) | How-to / Reference |
| Play in a Discord channel (commands, votes, cards) | [docs/running-the-bot.md#playing-in-discord](docs/running-the-bot.md#playing-in-discord) | Reference |
| Deploy 24/7 on Ubuntu 26.04 with `systemd` and firewalls | [docs/deploy-server.md](docs/deploy-server.md) | How-to |
| Check live-verified vs unit-tested status across 7 milestones | [docs/roadmap.md](docs/roadmap.md) | Reference |
| Review CPU, RAM, and bandwidth measurements | [docs/measurements.md](docs/measurements.md) | Reference |
| Understand architecture, agent loop, and key decisions | [docs/design.md](docs/design.md), [docs/adr/](docs/adr/) | Explanation |
| Inspect module layout, boundaries, and `depcruise` rules | [src/README.md](src/README.md) | Reference |
| Look up canonical project vocabulary | [GLOSSARY.md](GLOSSARY.md) | Reference |
| Inspect trust boundaries, residual risks, and known gaps | [docs/security.md](docs/security.md) | Explanation |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Run `bun run check` before opening a pull request. If you edit shell scripts, run `shellcheck scripts/*.sh`. Never commit secrets, edit `vendor/`, or add game art or screenshots.

## Licence

MIT. See [LICENSE](LICENSE). [rs-sdk](https://github.com/MaxBittker/rs-sdk) (MIT) supplies the game server and SDK. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists third-party licences. The art in `docs/assets/` is original to this project.
