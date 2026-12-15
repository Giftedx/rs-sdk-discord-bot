# Roadmap

All seven milestones have implementations. This page records earlier checks. It does not describe the current state of any deployment.

## What you can verify locally

- [Render the cards](cards.md#render-the-cards) with sample data to inspect the PNGs without a guild.
- [Run the integration tests](development.md#choose-a-check) to exercise commands, restart recovery and alerts with fake endpoints.
- [Run the scripted session](running-the-bot.md#smoke-test-without-discord) to test jobs against a local game. A scripted model cannot show how a paid model will respond.

The [guild tests](../src/bot/guild.test.ts) use invented messages and a temporary database. They cover a fishing request across a restart, a spectator question, a receipt selected by its author, a screenshot and a timer after a goal. The [executor tests](../src/bot/executor.test.ts) compare one attempt at a locked door with a request to get inside. Run these as simulations with `bun test src/bot/guild.test.ts src/bot/executor.test.ts`.

## Live evidence by milestone

"Live" means the feature ran on a real host or in a real guild at least once. An earlier result does not cover later changes.

| Milestone | Recorded live result |
| --- | --- |
| 1. [Base](development.md#proxy-proof) | Configuration, the action policy, proxy, game tab, local stack, proxy proof, measurement tool and server bootstrap ran. |
| 2. [Gamelink](design.md#52-gamelink) | The supervisor, logout and frame store ran in split mode as `rsgame`. |
| 3. [Box](design.md#53-box) | Jobs ran under a separate box user with file and network restrictions. |
| 4. [Orchestrator](design.md#51-orchestrator) | The bot answered a question. One instruction took four model turns at a recorded cost of $0.20 with prompt caching. |
| 5. [Discord output](running-the-bot.md#output-channels-and-status-card) | The guild received a status card, adventure log entries and milestone posts. |
| 6. [Drawn cards](cards.md) | The bot posted receipt and milestone cards. |
| 7. [Deployment](deploy-server.md) | Split-mode services, firewalls, backups, revision checks and alerts ran. A manual [restore test](../scripts/server-restore-test.sh) passed on 2026-11-27. |

## Paths without a recorded live check here

### Game connection and jobs

- **Gamelink** · Login back-off, `login_refused`, the direct gateway port, the second-process lock, login on SIGHUP and the 256 × 256 portrait.
- **Service interface** · The authenticated [health and event endpoints](../src/gamelink/service.ts), the `GAMELINK_GUILD` filter and `rs-gamelink@.service`.
- **Box** · [Eating and escape checks](../src/box/protections.ts), the socket-activated [rs-boxd launcher](../src/box/boxd.ts) and per-job cgroups.

### Agent and channel controls

- **Work** · [Continuations and autopilot](design.md#6-the-agent-loop), job time limits, the full-inventory wake and per-guild spend shares.
- **State** · Saved votes and goals, script statistics, the item ledger, `finished_quests`, `record_quest`, `task.md`, the diary and the daily notes review.
- **Tools** · Wiki search, `read_knowledge`, `lookup_api`, `list_timers` and `cancel_timer`.
- **Controls** · [`/help`, `/goal`, pause, cancel, Stop and 🤖](playing-in-discord.md), the **Quests** and **How to Play** buttons and the **Market (GE)** label.
- **Settings** · `DISCORD_DEDICATED_CHANNEL`, `DISCORD_WELCOME`, `DISCORD_SHOW_SPEND`, `DISCORD_REGISTER_SLASH_COMMANDS` and `DISCORD_CONFIRM_DESTRUCTIVE`.

### Output and operations

- **Discord** · Quest celebrations and their hourly limit, silent posts, the daily recap, the XP chart and gallery posts with three-frame death strips.
- **Cards** · The level bar, receipt tables, suspected killer, graphical `live_status`, quests and other [inspection cards](cards.md#all-card-types).
- **Operations** · An automatic restart on a client revision change, the single-process unit, Chrome pruning, the recurring `rs-restore-test.timer` and `ufw-rs-egress.conf`.

## Known gaps

Read [unverified live paths](security.md#unverified-live-paths-and-remaining-gaps) and [design goals that are not built](security.md#design-goals-that-are-not-built) before you rely on a control. See [operations](design.md#9-operations) for the service layout.
