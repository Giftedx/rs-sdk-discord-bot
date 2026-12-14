# Channel Plays documentation

[Project overview](../README.md) · [Play in Discord](playing-in-discord.md) · [Card examples](cards.md) · [Troubleshooting](#troubleshooting)

<img src="assets/banner.svg" width="820" alt="Three channel members suggest chopping trees, training Fishing and banking logs for one shared account.">

## Start here

- **My guild already has the bot.** [Send your first request](playing-in-discord.md#try-your-first-request). Learn who can vote, cancel or stop work.
- **I want to see the output.** [Render the cards](cards.md#render-the-cards) on Windows or Linux with sample data. You need no keys or game files.
- **I want to test the bot.** [Prepare the game files](development.md#game-files). Run the [local checks](development.md#choose-a-check) or the [scripted game session](running-the-bot.md#smoke-test-without-discord) on Linux or WSL2.

## Host and operate the bot

1. Review the [trust boundaries](security.md#trust-boundary), [known gaps](security.md#known-gaps-in-the-current-code) and [resource measurements](measurements.md).
2. [Create the Discord application](running-the-bot.md#make-the-discord-application). Choose [roles](running-the-bot.md#discord-access) and [spend limits](running-the-bot.md#ai-and-spend-limits).
3. [Prepare a dedicated Ubuntu host](deploy-server.md). Follow the [split mode instructions](deploy-server.md#split-mode) to keep the game password in gamelink.

| Task | Guide |
| --- | --- |
| Change a setting | [Settings reference](running-the-bot.md#settings-reference) and [example environment](../.env.example) |
| Add another channel | [Guild configuration](running-the-bot.md#multi-guild-configuration-guilds_file) and [service layout](deploy-server.md#several-channels) |
| Check where messages go | [Status card, threads and post limits](running-the-bot.md#output-channels-and-status-card) |
| Review saved data | [Storage and upgrades](running-the-bot.md#stored-data-and-upgrades) and [Discord data retention](security.md#stored-discord-data-and-retention) |
| Maintain the host | [Update](deploy-server.md#update-a-running-server), [back up](deploy-server.md#timers-and-backups) or [restore](deploy-server.md#restore-a-backup) |

## Understand or change the code

- [Architecture](design.md#5-architecture) explains the path from Discord to the game. The [agent loop](design.md#6-the-agent-loop) explains when the AI runs.
- [Design decisions](adr/) cover [split mode](adr/0001-split-mode-gamelink-seam.md), [box isolation](adr/0002-box-user-isolation-and-boxd.md), the [Chromium sandbox](adr/0003-chromium-sandbox-invariant.md) and the [card tab](adr/0004-card-tab-in-gamelink.md).
- [Roadmap](roadmap.md) records earlier live checks and their limits. The [glossary](../GLOSSARY.md) defines project terms.
- [Contributing](../CONTRIBUTING.md) covers checks and rules. Use the [module map](../src/README.md) and [script reference](development.md#scripts) to find the code.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Missing `vendor/rs-sdk/sdk/formatter` | [Check the game files](development.md#game-files). The project ZIP omits the SDK. |
| No PNGs or `No usable sandbox!` | [Check the browser setup](development.md#tests-that-launch-chromium) and [preview variables](cards.md#render-the-cards). |
| Port busy or stack already started | [Inspect the stack logs and ports](development.md#local-stack). |
| Bot ignores a message or a command is missing | [Check access and retry a missed message](playing-in-discord.md#if-nothing-happens). |
| Login refused, another bot runs or a guild detaches | [Check the bot and gamelink settings](running-the-bot.md#troubleshooting). |
| Deployment check reports `DRIFT` or `TMPDIR` errors | [Check installed files](deploy-server.md#deploy-scripts) and [box permissions](deploy-server.md#the-box-user). |

If the problem persists, [report a bug](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose). For a security issue, follow the [private reporting instructions](../SECURITY.md).
