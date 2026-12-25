<h1><img src="docs/assets/banner.svg" width="100%" alt="Channel Plays. One channel. One adventurer. The game has the last word."></h1>

**A self-hosted Discord bot that lets a whole channel play one shared game account.** People ask in plain words and vote on what comes next. Claude, an AI, writes and runs the TypeScript that plays on a 2004 RuneScape-style [rs-sdk](https://github.com/MaxBittker/rs-sdk) server. Then the bot checks the result in the game, because an AI can be wrong about its own work.

> **Robin** · Buy a tinderbox for up to 5 coins. Chop 20 oak logs near Draynor, then stop.

<a href="docs/assets/card-receipt.png"><img src="docs/assets/card-receipt.png" width="600" alt="Sample receipt. Robin spent 1 coin on a tinderbox, gained 20 oak logs and reached Woodcutting 31. A red seal says Proven."></a>

The bot answers with a receipt like this one. **The game shows** lists what the bot found in the game, not what the AI said. The red seal means that the game proves every part. The card code is real. The [data](src/cards/samples.ts) is a sample.

[**Try it in one command**](#try-it) · [**Play in Discord**](docs/playing-in-discord.md) · [**Host a guild**](#3-host-a-guild-discord-server) · [**Contribute**](CONTRIBUTING.md) · [All guides](docs/README.md)

[![CI](https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml) [![Bun 1.5.0](https://img.shields.io/badge/Bun-1.5.0-f5b841)](docs/development.md#tools) [MIT licence](LICENSE)

## What a channel can do

| Decide together | Remember who helped |
| :---: | :---: |
| <a href="docs/assets/card-live-status.png"><img src="docs/assets/card-live-status.png" width="400" alt="Sample status card in Draynor Village. Robin's request chops willows until 40 Woodcutting. Alex's trout comes next with two votes, and then Sam's quest."></a> | <a href="docs/assets/card-story.png"><img src="docs/assets/card-story.png" width="400" alt="Sample story, day 24. Robin, Alex, Sam and three more players, with the levels, quests and requests they gave. Below, most of the latest feats thank a player by name."></a> |
| One queue for everyone. A 👍 moves a waiting request up. | [Our Story](docs/cards.md#remember-who-helped) names the player whose request led to a level or quest. |

- **Ask or instruct.** `Where is the nearest anvil?` gets an answer from the game's own data. `Try the door once and stop` gets one attempt. [See more examples](docs/playing-in-discord.md#ask-before-you-act).
- **Pick the next move.** When a request ends, the result has buttons for the next one. **What next?** opens a [notice board](docs/cards.md#pick-the-next-move) with ideas from the state of the account.
- **Set a longer goal.** Autopilot can repeat a saved script without a model call on each run. `/goal` shows the progress.
- **Slash commands and buttons.** `/help` gives examples and `/stop` interrupts active work for everyone. The normally pinned status card has buttons for ideas, the story, the bag, quests and more. [See all controls](docs/playing-in-discord.md#commands-and-access).

## Try it

Steps 1 and 2 need no Discord token, no game login and no paid AI call.

### 1. Watch the bot catch its own AI

You need only [Bun 1.5.0](https://bun.sh). Use **Code → Download ZIP** on GitHub, extract it, and open a terminal in the folder with `package.json`.

```sh
bun run demo
```

The [demo](scripts/demo.ts) sends invented requests through the [check](src/bot/request-outcome.ts) that the live bot uses. Two of its three results:

```text
Player  Chop 20 oak logs near Draynor, then stop.
AI      Done. I chopped 20 oak logs.
Game    – I only observed 12 of the requested 20 items gained.
Result  Unverified

Player  Finish the Demon Slayer quest.
AI      Done. The quest is finished.
Game    ✗ The quest list of the game shows that this quest is started, but not finished.
Result  Unsuccessful
```

### 2. Draw the cards or run a local game

| What you want to see | Start here |
| --- | --- |
| 19 sample cards as PNG files | Use the same ZIP on Windows or Linux. [Install the packages and Chrome](docs/cards.md#render-the-cards), then run `bun run cards`. |
| The bot handling requests and restarts | [Clone with the SDK](docs/development.md#game-files) and [run a simulation](docs/development.md#choose-a-check) with fake Discord and gateway endpoints. |
| Jobs in a local game on Linux or WSL2 | [Run the smoke test](docs/running-the-bot.md#smoke-test-without-discord). A scripted model uses the game and draws a receipt. |

### 3. Host a guild (Discord server)

> [!CAUTION]
> The bot runs AI-written TypeScript. Use a dedicated host and [split mode](docs/deploy-server.md#split-mode). Read the [risks](docs/security.md#the-main-risks) before you connect a real account.

There is no hosted version to invite. You supply four things:

- A dedicated [Ubuntu 26.04 server](docs/deploy-server.md#before-you-start).
- A [Discord application](docs/running-the-bot.md#make-the-discord-application).
- Paid access to the Anthropic API.
- An account on an rs-sdk game server that you [run or may use](docs/running-the-bot.md#what-you-need). The bot does not play the official RuneScape games.

By default, a step stops near $2 and all guilds together stop near $30 a month. The bot estimates these costs, so [set a provider limit too](docs/running-the-bot.md#ai-and-spend-limits). The configuration allows [up to 20 channels](docs/running-the-bot.md#multi-guild-configuration-guilds_file), each with its own account. Only [one account](docs/measurements.md) has been measured.

## Where it stands

The bot has run live on one server since 27 November 2026. By 24 December it had handled 252 player requests. The estimated API cost of all its work, timers included, was $52.

All requests came from one player. These parts have tests but no live record yet: votes and requests from several people, the **Proven** seal, the buttons under a result, **What next?**, Our Story and autopilot. The [roadmap](docs/roadmap.md) lists what ran live and what did not.

## How it works

1. The [router](src/bot/router.ts) checks who may ask. A question gets an answer. An instruction enters the shared queue.
2. The [agent](src/agent/loop.ts) searches [game guides](knowledge/), writes TypeScript or reuses a [saved script](src/agent/store.ts). The box runs its jobs under a separate Unix user.
3. In split mode, [gamelink](src/gamelink/link.ts) alone holds the game password. Its [proxy](src/gamelink/policy.ts) refuses actions aimed at other players, such as a trade or an attack, and limits chat.
4. The bot [detects changes](src/events/diff.ts), compares them with the request and posts the [receipt](src/bot/receipt.ts).

[Trace a request in the code](src/README.md#follow-an-instruction) · [Architecture diagram](docs/design.md#5-architecture) · [Design decisions](docs/adr/)

## Security

The project makes no security guarantee. An allowed action can still lose items or put the account in danger. The bot stores requests and Discord identifiers. Review the [main risks](docs/security.md#the-main-risks), the [known gaps](docs/security.md#known-gaps-in-the-current-code) and [data retention](docs/security.md#stored-discord-data-and-retention).

### Be a good guest on the demo world

The default host, `rs-sdk.maxbittker.com`, belongs to the upstream maintainer. Use the [local stack](docs/development.md#local-stack) for development. For your own game server, [configure the game URLs](docs/development.md#configuration).

- Ask the maintainer before you connect an AI bot. Permission for another bot does not cover yours. Only then set `RS_ALLOW_DEMO=1`.
- Use one account. Avoid idle sessions and chat spam. The bot defaults to logout after 30 idle minutes.
- The demo world offers no guarantee of uptime or saved progress.

## Contribute or get help

You can run most tests without an account, a key or a server. [Choose a first contribution](CONTRIBUTING.md#find-a-starting-point) and read the [code of conduct](CODE_OF_CONDUCT.md).

[Find a fix](docs/README.md#troubleshooting) · [Report a problem or suggest a feature](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose) · [Report a vulnerability privately](SECURITY.md)

Channel Plays is independent of rs-sdk, its maintainer and Jagex Ltd.

[MIT licence](LICENSE) · [Artwork licence](docs/assets/LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
