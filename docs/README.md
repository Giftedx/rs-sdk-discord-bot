# Channel Plays documentation

[Project overview](../README.md) · [Play in Discord](playing-in-discord.md) · [Card examples](cards.md) · [Troubleshooting](#troubleshooting)

## Start here

| I want to | First step | What to expect |
| --- | --- | --- |
| Play in a guild | [Use `/help`](playing-in-discord.md#try-your-first-request) | Private examples to copy. Some match the account’s levels. [Requests and results](playing-in-discord.md#read-the-result) are public. |
| See the output | [Browse the cards](cards.md#follow-a-request) | Receipt, status, notice board, story, quests and more, with sample data. |
| Try the code without credentials | [Run the demo](../README.md#1-watch-the-bot-catch-its-own-ai) or [draw the cards](cards.md#render-the-cards) | Bun alone runs the demo. The PNG files also need the packages and Chrome. |
| Run a game without Discord | [Prepare the SDK](development.md#game-files) and [run the smoke test](running-the-bot.md#smoke-test-without-discord) | A local game with a scripted model on Linux or WSL2. |
| Host a guild | [Check the requirements](running-the-bot.md#what-you-need) | A dedicated host, paid AI access and a game server you can use with permission. |
| Contribute | [Choose a first change](../CONTRIBUTING.md#find-a-starting-point) | Source files, focused checks and pull request guidance. |

## Host and operate the bot

1. Review the [main risks](security.md#the-main-risks), [known gaps](security.md#known-gaps-in-the-current-code) and [resource measurements](measurements.md).
2. [Create the Discord application](running-the-bot.md#make-the-discord-application). Choose [roles](running-the-bot.md#discord-access) and [spend limits](running-the-bot.md#ai-and-spend-limits).
3. [Prepare a dedicated Ubuntu host](deploy-server.md). Follow the [split mode instructions](deploy-server.md#split-mode) to keep the game password in gamelink.

If the bot restarts, the requests and votes in the queue stay. A request that was running goes back to the queue.

| Task | Guide |
| --- | --- |
| Change a setting | [Settings reference](running-the-bot.md#settings-reference) and [example environment](../.env.example) |
| Add another channel | [Guild configuration](running-the-bot.md#multi-guild-configuration-guilds_file) and [service layout](deploy-server.md#several-channels) |
| Check where messages go | [Status card, threads and post limits](running-the-bot.md#output-channels-and-status-card) |
| Review saved data | [Storage and upgrades](running-the-bot.md#stored-data-and-upgrades) and [Discord data retention](security.md#stored-discord-data-and-retention) |
| Maintain the host | [Update](deploy-server.md#update-a-running-server), [back up](deploy-server.md#timers-and-backups) or [restore](deploy-server.md#restore-a-backup) |

## Understand or change the code

[Follow an instruction](../src/README.md#follow-an-instruction) from chat to receipt. Use the [repository layout](development.md#repository-layout) to find a module.

- [Architecture](design.md#5-architecture) explains the path from Discord to the game. The [agent loop](design.md#6-the-agent-loop) explains when the AI runs.
- [Design decisions](adr/) cover [split mode](adr/0001-split-mode-gamelink-seam.md), [box isolation](adr/0002-box-user-isolation-and-boxd.md), the [Chromium sandbox](adr/0003-chromium-sandbox-invariant.md) and the [card tab](adr/0004-card-tab-in-gamelink.md).
- [Roadmap](roadmap.md) records earlier live checks and their limits. The [glossary](../GLOSSARY.md) defines project terms.
- [Contributing](../CONTRIBUTING.md) covers checks and rules. Use the [module map](../src/README.md) and [script reference](development.md#scripts) to find the code.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Missing `vendor/rs-sdk/sdk/formatter` or `sdk/types` | [Check the game files](development.md#game-files). The project ZIP omits the SDK. |
| No PNGs or `No usable sandbox!` | [Check the browser setup](development.md#tests-that-launch-chromium) and the [steps to draw the cards](cards.md#render-the-cards). |
| Port busy or stack already started | [Inspect the stack logs and ports](development.md#local-stack). |
| Bot ignores a message or a command is missing | [Check access and retry a missed message](playing-in-discord.md#if-nothing-happens). |
| Login refused, another bot runs or a guild detaches | [Check the bot and gamelink settings](running-the-bot.md#troubleshooting). |
| Deployment check reports `DRIFT` or `TMPDIR` errors | [Check installed files](deploy-server.md#deploy-scripts) and [box permissions](deploy-server.md#the-box-user). |

If the problem persists, [report a bug or a documentation problem](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose). For a security issue, follow the [private reporting instructions](../SECURITY.md).
