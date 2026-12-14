# Channel Plays

**Channel Plays is a self-hosted Discord bot for one shared [rs-sdk](https://github.com/MaxBittker/rs-sdk) account.** Members ask for goals in plain words and vote on what comes next. An AI plays on a 2004 RuneScape-style game server and posts the results in Discord.

[Play in Discord](docs/playing-in-discord.md) · [Try it locally](#try-it) · [Host a guild](docs/deploy-server.md) · [Browse the docs](docs/README.md)

## See it in Discord

Try `Train Woodcutting to level 40 near Draynor`. While it banks a load of logs, the channel can vote on the next request.

<p align="center">
  <a href="docs/assets/card-live-status.png"><img src="docs/assets/card-live-status.png" width="548" alt="Sample status card. Autopilot is training Woodcutting from level 31 toward 40. Cooking trout leads the two waiting requests with two votes."></a>
</p>

The bot drew this card from [sample data](src/cards/samples.ts) without game art. [See the receipt, skills and daily recap](docs/cards.md).

- **Shared queue.** A 👍 can move another member’s waiting request up one place. Use `/cancel` for your waiting request or `/stop` for active work.
- **Character portrait.** Change your haircut or put on a helm and the bot's animated server avatar follows. [Game icons](docs/running-the-bot.md#automatic-avatars-and-emojis) appear on buttons and in the adventure log.
- **Route map.** Follow each walk in the **Working on** message. The [server profile banner](docs/running-the-bot.md#automatic-avatars-and-emojis) shows where the player travelled since the last banner update, even across requests.
- **Slash commands and buttons.** On the normally pinned status card, choose **Nearby** for a fresh map, **Equipment** for a rotating outfit, **Dialogue** for NPC conversations with animated portraits or **Prayer** for active prayers. The **Skills** icon shows which skill gained the most XP recently. Use `/help` for examples at your level.
- **Autopilot.** For a measurable goal, the AI can save a script. The bot can repeat it without a model call on each run. Use `/goal` to check progress or `/goal clear:true` to end autopilot.

## Try it

### 1. Try a vote with Bun alone

[![Bun 1.4.5](https://img.shields.io/badge/Bun-1.4.5-f5b841)](docs/development.md#tools)

Use **Code → Download ZIP** on GitHub. Extract the archive and open a terminal in the folder that contains `package.json`. With Bun 1.4.5, run this in Bash or PowerShell 7.3 or later.

```sh
bun --no-env-file -e '
  import { moveUpOne } from "./src/discord/queue-votes.ts"
  console.log(moveUpOne([1, 2, 3], 3))
'
```

The result is `[ 1, 3, 2 ]`. Request 3 moved ahead of request 2. This runs the queue function on sample IDs. You need no game files or credentials.

### 2. Render the cards or run a local game

- **Windows or Linux** · [Render all 18 cards](docs/cards.md#render-the-cards) with sandboxed Chrome and sample data. The same ZIP works.
- **Linux or WSL2** · [Prepare the game files](docs/development.md#game-files) and [run the smoke test](docs/running-the-bot.md#smoke-test-without-discord). A scripted model runs jobs through the proxy and draws a receipt. You need no Discord token or paid AI call.

### 3. Host a guild (Discord server)

> [!CAUTION]
> The bot runs AI-written TypeScript. Use a dedicated host and [split mode](docs/deploy-server.md#split-mode). Read the [risks](#security) before you connect a real account.

Follow the [Ubuntu 26.04 deployment guide](docs/deploy-server.md). You need a Discord application, Anthropic API access and a game server you have permission to use. Enable Message Content Intent for plain chat without mentions. [Configure the bot](docs/running-the-bot.md) and review the [spend limits](docs/running-the-bot.md#ai-and-spend-limits). One bot can serve [up to 20 channels](docs/running-the-bot.md#multi-guild-configuration-guilds_file), each with its own account.

## How it works

1. The [router](src/bot/router.ts) checks access. It answers questions or queues instructions for the shared account.
2. The [agent](src/agent/loop.ts) can search [game guides](knowledge/), write TypeScript or reuse a [saved script](src/agent/store.ts). It starts with [nine seed scripts](seed/). The box runs each job as a separate Unix user in split mode.
3. [Gamelink](src/gamelink/link.ts) owns the game password and the browser. Its proxy checks actions before they reach the game.
4. The bot [detects changes](src/events/diff.ts) and edits the progress message. A receipt can show XP, items, model turns and cost.

The bot has run in a real guild. The [roadmap](docs/roadmap.md) shows which features still lack a recorded live check. See the [architecture](docs/design.md#5-architecture) and [one-account measurements](docs/measurements.md) to assess a deployment.

## Security

The project makes no security guarantee. A permitted action can still lose items or put the account in danger. The bot stores requests and Discord identifiers. Review [data retention](docs/security.md#stored-discord-data-and-retention) and [known gaps](docs/security.md#known-gaps-in-the-current-code).

### Be a good guest on the demo world

The default host, `rs-sdk.maxbittker.com`, belongs to the upstream maintainer. Use the [local stack](docs/development.md#local-stack) for development. For your own game server, [configure the game URLs](docs/development.md#configuration).

- Ask the maintainer before you connect an AI bot. Permission for another bot does not cover yours. Only then set `RS_ALLOW_DEMO=1`.
- Use one account. Avoid idle sessions and chat spam. The bot defaults to logout after 60 idle minutes.
- The demo world offers no guarantee of uptime or saved progress.

## Contribute or get help

[Find a fix](docs/README.md#troubleshooting) · [Report a bug or request a feature](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose) · [Report a vulnerability privately](SECURITY.md)

Read the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md). Channel Plays is independent of rs-sdk, its maintainer and Jagex Ltd.

[MIT licence](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
