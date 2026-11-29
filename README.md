<p align="center">
  <img src="docs/assets/banner.svg" width="100%" alt="Channel Plays. One game character. A whole Discord channel. Ask in plain words. An AI plays.">
</p>

<p align="center">
  <a href="https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml"><img src="https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-3dd6b5" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/Bun-1.4.5-f5b841" alt="Bun 1.4.5">
  <img src="https://img.shields.io/badge/TypeScript-strict-6aa8ff" alt="TypeScript strict">
</p>

**Channel Plays (`rs-sdk-discord-bot`) is a self-hosted Discord bot where a whole channel plays one [rs-sdk](https://github.com/MaxBittker/rs-sdk) character together.**

Members request goals in plain words or with slash commands. An AI writes TypeScript for the request, runs it in a sandboxed process, and posts progress and drawn status cards to Discord.

<p align="center">
  <img src="docs/assets/chat.svg" width="100%" alt="Illustration of Channel Plays in a Discord channel: Mia queues a tree-chopping request with thumbs-up votes, the bot replies and posts a 2004-style Request complete card, and a pinned Status card shows live progress and action buttons.">
  <br><sub>Illustration of channel flow. The names and numbers are examples.</sub>
</p>

### Rendered Discord cards

These images are direct output from `src/gamelink/card-tab.ts` and `src/cards/samples.ts` (4 of 15 supported card kinds).

<p align="center">
  <img src="docs/assets/card-receipt.png" width="48%" alt="Rendered Request complete card showing Robin's request to chop and bank oak logs near Draynor, 1 hour 12 minutes across 14 turns for $0.37, plus Woodcutting 30 to 31 (+4,100 xp) and item deltas.">
  <img src="docs/assets/card-daily-recap.png" width="48%" alt="Rendered Daily recap card for Friday, 27 November 2026 showing 6 instructions, 3 level ups, 1 death, 48,210 XP gained, 41 wakes, 212 turns, and XP bars for Woodcutting and Firemaking.">
</p>
<p align="center">
  <img src="docs/assets/card-xp-chart.png" width="48%" alt="Rendered XP per hour chart card over the last 24 hours UTC plotting Total (69,880), Woodcutting (44,640), and Firemaking (1,800).">
  <img src="docs/assets/card-level-up.png" width="48%" alt="Rendered Level up card showing Woodcutting advancing to level 31, total level 214, and 1,623 XP to level 32.">
  <br><sub>Rendered card samples. Item and skill sprites load from the running game server at runtime and are omitted per <a href="CONTRIBUTING.md">CONTRIBUTING.md</a>.</sub>
</p>

## Why it works well in Discord

**For the channel:**
- **Shared control.** Members queue instructions in plain words or with `/queue`. A `👍` reaction moves a waiting instruction up the queue, and `❌` or `/cancel` removes it.
- **Slash commands and buttons.** `/status`, `/queue`, `/stop`, `/pause`, and `/cancel` work alongside plain text. A pinned status card updates every 15 seconds with nine buttons (`Status`, `Skills`, `Inventory`, `Equipment`, `Bank`, `GE`, `Nearby`, `Adventure Log`, and `Gallery`).
- **Focused threads and cards.** Level-ups, item gains, deaths, and finished instructions post to an adventure log or gallery thread. Main-channel posts, instruction receipts, and info replies draw 15 2004-style card kinds, including a daily 24-hour XP chart.

**Under the hood:**
- **Saved scripts and memory.** The AI starts with starter seed scripts in `seed/`, reference pages in `knowledge/`, and `vendor/rs-sdk` wiki docs. It saves its own TypeScript scripts, notes, and `diary.md` entries across restarts.
- **Event-driven wakes.** Long jobs run plain TypeScript with no AI in the loop. The AI wakes only on a new request, a finished job, a timer, low HP, death, a full inventory, or a stalled job (`WATCHDOG_MINUTES`).
- **OS isolation and spend caps.** Split mode separates the Discord token, API key, game password, and AI code across three Unix users (`rsbot`, `rsgame`, and `rsbox`). A monthly USD cap (`AI_MONTHLY_CAP_USD`) stops new requests at 100% and switches to `SMALL_MODEL` at 80%.

## How it works

1. A small model (`SMALL_MODEL`) reads each message and decides if it asks the bot to act, asks a question, or says stop.
2. When a queued instruction starts, the main model (`AI_MODEL`) writes TypeScript against `rs-sdk` or runs a saved script.
3. The code runs in an isolated process (`BOX_USER`) that holds a rotating `bootToken` and no secrets.
4. A proxy in `gamelink` checks every action against an allowlist and adds the game password before forwarding to the gateway.
5. The orchestrator compares state snapshots (`src/events/`) to detect level-ups, deaths, and item changes, then posts cards and frames to Discord.

[docs/design.md](docs/design.md) covers the full architecture, agent tools, and event rules.

```mermaid
flowchart LR
  Discord["Discord channel"] <--> Bot["orchestrator (rsbot): Discord token, API key"]
  Bot -->|"boot token + code"| Box["box (rsbox): AI code"]
  subgraph Gamelink["gamelink (rsgame): game password"]
    Proxy["proxy (action policy)"]
    GameTab["game tab (Chromium)"]
  end
  Box -->|"boot token + actions"| Proxy
  Bot <-->|"Unix socket"| Proxy
  Proxy <-->|"WebSocket"| Game["rs-sdk game server"]
  GameTab <-->|"HTTPS / WebSocket"| Game
```

The game is the 2004 RuneScape-style server of [rs-sdk](https://github.com/MaxBittker/rs-sdk). Channel Plays is independent and has no link to `rs-sdk`, its maintainer, or Jagex Ltd.

## Requirements and status

- **Operating system:** Linux runs the bot, `gamelink`, and the local game stack. Ubuntu 26.04 LTS is the tested server target, and WSL2 Ubuntu 24.04 works for local development. Windows runs the TypeScript check and `bun test` (Linux-only server-script tests skip on Windows).
- **Runtime and credentials:** Git, [Bun](https://bun.sh) 1.4.5, a Discord bot token with **Message Content Intent** enabled, and an Anthropic API key.
- **Server resources:** In the [reference benchmark](docs/measurements.md), one account used about 1.1 GB RAM and 67% of one CPU core on a 4 vCPU / 8 GB server.
- **Current maturity:** All seven milestones in [docs/roadmap.md](docs/roadmap.md) are built and tested via `bun run check`. [docs/roadmap.md](docs/roadmap.md) separates live-verified features from features verified only in tests.

## Try it

Choose the path that matches your goal.

### 1. Run the test suite

Clone with submodules, install dependencies, and run both the type check and tests. On Ubuntu, first install the Chrome system libraries listed in [docs/development.md](docs/development.md#prepare-linux-or-wsl2-ubuntu).

```bash
git clone --recurse-submodules https://github.com/Giftedx/rs-sdk-discord-bot.git
cd rs-sdk-discord-bot
bun install
bun run check
```

- If `bun test` finds no browser, run `bunx puppeteer browsers install chrome` once.
- If Chromium stops with `No usable sandbox!`, skip browser tests with `RS_SKIP_BROWSER_TESTS=1 bun test` or read [Tests that launch Chromium](docs/development.md#tests-that-launch-chromium). Never add `--no-sandbox`.

### 2. Watch the AI loop locally for $0

On Linux or WSL2, `scripts/bot-smoke.ts` runs the real `rs-sdk` stack, proxy, game tab, script store, SQLite database, and drawn receipt card. It uses a scripted model and needs no Discord token or Anthropic API key.

```bash
bun run stack:start
RS_ACCOUNT=smokelocal RS_PASSWORD=x bun scripts/bot-smoke.ts
bun run stack:stop
```

See [docs/development.md#local-stack](docs/development.md#local-stack) and [docs/running-the-bot.md#smoke-test-without-discord](docs/running-the-bot.md#smoke-test-without-discord) for details.

### 3. Host on your own Discord server

- Follow [docs/deploy-server.md](docs/deploy-server.md) to prepare Ubuntu 26.04 LTS with `BOX_USER` isolation, `systemd` units, backups, and firewalls.
- Follow [docs/running-the-bot.md](docs/running-the-bot.md) to create the Discord application, configure secrets, and start the bot.

### 4. Play in an existing Discord channel

If you already have access to a running channel, see [docs/running-the-bot.md#playing-in-discord](docs/running-the-bot.md#playing-in-discord) for plain-language requests, `/status`, `/queue`, `/stop`, `/pause`, `/cancel`, queue votes, and status-card buttons.

## Be a good guest on the demo world

By default, `RS_SERVER_HOST` points to the `rs-sdk` demo world (`rs-sdk.maxbittker.com`), which the `rs-sdk` maintainer operates. The local commands and tests in this repository never contact it.

- Ask the `rs-sdk` maintainer before you log a bot into the demo world. State that an AI drives it.
- Permission that someone else received does not cover your bot.
- Use one account.
- Do not flood game chat. The proxy limits chat to 6 messages per minute.
- Do not depend on the demo world. It gives no guarantee of uptime or saved progress.

Scripts refuse the demo world unless `RS_ALLOW_DEMO=1` is set. To connect to your own game server instead, set `RS_SERVER_HOST`, `RS_GATEWAY_URL`, and `RS_BOT_PAGE_URL`.

## Security

This project does not claim to be secure. Do not run it on a machine that holds anything you care about.

- **Secret separation:** In split mode (`GAMELINK_SOCKET`), `rsbox` jobs see only a rotating `bootToken`. `rsbox` never receives the game password, Discord token, or API key.
- **Action policy:** The proxy denies all actions outside an active job, blocks player attacks and trades (`interactPlayer`, `spellOnPlayer`), blocks `::` chat commands and logout controls, bounds parameters, and limits rates. It does not inspect economic or spatial intent. An instruction can still drop items, make bad trades, or walk into danger.
- **OS sandbox:** Jobs run as `BOX_USER` (`sudo` or `rs-boxd`) with an egress firewall and optional per-job cgroups. Chromium always runs with its sandbox enabled.

Read [docs/security.md](docs/security.md) for known gaps and residual risks before deploying. See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Documentation

| Need | Guide | Type |
|---|---|---|
| Clone, install, run tests, and start the local stack | [docs/development.md](docs/development.md) | Tutorial / How-to |
| Configure Discord, run locally, and review all env vars | [docs/running-the-bot.md](docs/running-the-bot.md) | How-to / Reference |
| Play in a Discord channel (commands, votes, cards) | [docs/running-the-bot.md#playing-in-discord](docs/running-the-bot.md#playing-in-discord) | Reference |
| Deploy 24/7 on Ubuntu 26.04 with `systemd` and firewalls | [docs/deploy-server.md](docs/deploy-server.md) | How-to |
| Check what is live vs unit-tested across 7 milestones | [docs/roadmap.md](docs/roadmap.md) | Reference |
| Review CPU, RAM, and bandwidth measurements | [docs/measurements.md](docs/measurements.md) | Reference |
| Understand the architecture, agent loop, and decisions | [docs/design.md](docs/design.md), [docs/adr/](docs/adr/) | Explanation |
| Look up canonical project vocabulary | [GLOSSARY.md](GLOSSARY.md) | Reference |
| Inspect trust boundaries, residual risks, and known gaps | [docs/security.md](docs/security.md) | Explanation |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Run `bun run check` before a pull request. If you edit shell scripts, run `shellcheck scripts/*.sh`. Never commit a secret, edit `vendor/`, or add game art or screenshots.

## Licence

MIT. See [LICENSE](LICENSE). [rs-sdk](https://github.com/MaxBittker/rs-sdk) (MIT) supplies the game server and SDK. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists third-party licences. The art in `docs/assets/` is original to this project.
