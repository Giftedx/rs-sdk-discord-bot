# Channel Plays

**A self-hosted Discord bot for one shared [rs-sdk](https://github.com/MaxBittker/rs-sdk) account.** One hero, many hands. Your channel gives instructions in plain words and votes on what comes next. An AI plays on a 2004 RuneScape-style game server, reports back in Discord and remembers who helped.

[**Play in Discord**](docs/playing-in-discord.md) · [**Try it locally**](#try-it) · [**Host a guild**](#3-host-a-guild-discord-server) · [**Contribute**](CONTRIBUTING.md) · [All guides](docs/README.md)

<img src="docs/assets/banner.svg" width="850" alt="Channel Plays. Three people suggest chopping trees, training Fishing and banking logs for one shared character.">

[![CI](https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Giftedx/rs-sdk-discord-bot/actions/workflows/ci.yml) [![Bun 1.5.0](https://img.shields.io/badge/Bun-1.5.0-f5b841)](docs/development.md#tools) [MIT licence](LICENSE) · [Live checks and gaps](docs/roadmap.md)

## See it in Discord

> **Robin** · Buy a tinderbox for up to 5 coins. Chop 20 oak logs near Draynor, then stop.

The bot edits **Working on** as it plays. While Robin waits, another player can ask `What are you doing?` or vote 👍 on a waiting request.

<a href="docs/assets/card-receipt.png"><img src="docs/assets/card-receipt.png" width="600" alt="Sample receipt. Robin spent 1 coin on a tinderbox, gained 20 oak logs and reached Woodcutting 31. A red seal says Proven. The example shows 14 model turns and $0.37."></a>

In this [example](src/cards/samples.ts), the bot spent one coin and stopped with 20 logs. **The game shows** lists what the bot checked in the game, not what the AI said. The time and cost are sample values. [See the status card, skills and daily recap](docs/cards.md).

Each result ends with buttons for the next move. **What next?** opens a notice board with ideas that fit the account.

<a href="docs/assets/card-board.png"><img src="docs/assets/card-board.png" width="480" alt="Sample notice board with five ideas, such as finish the Demon Slayer quest and get 61 Woodcutting. Each idea has its reason."></a>

<a href="docs/assets/card-story.png"><img src="docs/assets/card-story.png" width="480" alt="Sample story, day 24. Robin, Alex, Sam and three more players, with the levels, quests and requests they gave. Below, the latest feats thank them by name."></a>

**Our Story** keeps the levels and quests of the account, with the player whose request led to each one. [How it works](docs/cards.md#remember-who-helped).

- **Already in a guild with the bot?** Try `/help` for examples at your level. Requests are public. [Send an instruction or ask a question](docs/playing-in-discord.md#try-your-first-request).
- **Slash commands and buttons.** Use `/status` for a private view. On the normally pinned status card, choose **Nearby** for a map or **Dialogue** for recent conversations. [Explore the controls](docs/playing-in-discord.md#read-the-status-card).
- **Change of plan?** Use `/cancel` for your waiting request. `/stop` interrupts active work for everyone. [Check the result](docs/playing-in-discord.md#read-the-result) before you repeat a request.
- **Longer goals.** Autopilot can repeat a saved script without a model call on each run. Use `/goal` to check progress or `/goal clear:true` to end autopilot.

## Try it

For a local preview, choose **1** or **2**. Both work without a Discord token, remote game login or paid AI call.

### 1. Try a vote with Bun alone

Use **Code → Download ZIP** on GitHub. Extract the archive. Open a terminal in the folder with `package.json`. Use Bun 1.5.0 with Bash or PowerShell 7.3 or later.

```sh
bun --no-env-file -e '
  import { moveUpOne } from "./src/discord/queue-votes.ts"
  console.log(moveUpOne([1, 2, 3], 3))
'
```

Expect `[ 1, 3, 2 ]`. One vote moved request 3 ahead of request 2. This calls the [queue function](src/discord/queue-votes.ts) on sample IDs.

### 2. Render the cards or run a local game

| What you want to see | Start here |
| --- | --- |
| 20 sample PNGs on Windows or Linux | Run `bun run cards` with the same ZIP and sandboxed Chrome. [Steps](docs/cards.md#render-the-cards). |
| The bot handling requests and restarts | [Clone with the SDK](docs/development.md#game-files) and [run a simulation](docs/development.md#choose-a-check) with fake Discord and gateway endpoints. |
| Jobs in a local game on Linux or WSL2 | [Run the smoke test](docs/running-the-bot.md#smoke-test-without-discord). A scripted model uses the game and draws a receipt. |

### 3. Host a guild (Discord server)

> [!CAUTION]
> The bot runs AI-written TypeScript. Use a dedicated host and [split mode](docs/deploy-server.md#split-mode). Read the [risks](#security) before you connect a real account.

You supply the [Discord application](docs/running-the-bot.md#make-the-discord-application), Anthropic access and a game server you have permission to use. One bot can serve [up to 20 channels](docs/running-the-bot.md#multi-guild-configuration-guilds_file), each with its own account. The default monthly cap is $30 across all guilds. The bot estimates spend. [Review the limits](docs/running-the-bot.md#ai-and-spend-limits) and set a provider limit too.

[Prepare an Ubuntu 26.04 host](docs/deploy-server.md#before-you-start) · [Choose player roles](docs/running-the-bot.md#discord-access) · [Configure avatars and route maps](docs/running-the-bot.md#automatic-avatars-and-emojis)

## How it works

1. The [router](src/bot/router.ts) checks access. A question asks for information. An instruction can enter the shared queue.
2. The [agent](src/agent/loop.ts) can search [game guides](knowledge/), write TypeScript or reuse a [saved script](src/agent/store.ts). In split mode, the box runs jobs as a separate Unix user.
3. [Gamelink](src/gamelink/link.ts) holds the game password and runs the browser. Its proxy checks actions before they reach the game.
4. The bot [detects changes](src/events/diff.ts) and posts a [receipt](src/bot/receipt.ts). A finished step can leave the request unfinished.

[Trace a request in the code](src/README.md#follow-an-instruction) · [Architecture](docs/design.md#5-architecture) · [One-account measurements](docs/measurements.md)

## Security

The project makes no security guarantee. An allowed action can still lose items or put the account in danger. The bot stores requests and Discord identifiers. Review [data retention](docs/security.md#stored-discord-data-and-retention) and [known gaps](docs/security.md#known-gaps-in-the-current-code).

### Be a good guest on the demo world

The default host, `rs-sdk.maxbittker.com`, belongs to the upstream maintainer. Use the [local stack](docs/development.md#local-stack) for development. For your own game server, [configure the game URLs](docs/development.md#configuration).

- Ask the maintainer before you connect an AI bot. Permission for another bot does not cover yours. Only then set `RS_ALLOW_DEMO=1`.
- Use one account. Avoid idle sessions and chat spam. The bot defaults to logout after 30 idle minutes.
- The demo world offers no guarantee of uptime or saved progress.

## Contribute or get help

[Find a fix](docs/README.md#troubleshooting) · [Report a problem or suggest a feature](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose) · [Report a vulnerability privately](SECURITY.md)

[Choose a first contribution](CONTRIBUTING.md#find-a-starting-point) and read the [code of conduct](CODE_OF_CONDUCT.md). Channel Plays is independent of rs-sdk, its maintainer and Jagex Ltd.

[MIT licence](LICENSE) · [Artwork licence](docs/assets/LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
