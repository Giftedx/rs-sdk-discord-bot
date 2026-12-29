# Development

[Docs](README.md) · [Game files](#game-files) · [Checks](#choose-a-check) · [Local stack](#local-stack) · [Scripts](#scripts)

For a first look, [render the cards](cards.md#render-the-cards) without the game files. For changes to the bot, use the full project below.

## Game files

Use a Git clone for the bot, local game and full checks. The pinned rs-sdk submodule supplies code for jobs and reference pages for the AI.

### Fresh clone

Run these commands in the parent folder for the project. In WSL2, use the Linux file system. For a pull request, fork the repository first and clone your fork.

```sh
git clone --recurse-submodules https://github.com/Giftedx/rs-sdk-discord-bot.git
cd rs-sdk-discord-bot
git submodule status
```

### Existing clone without the SDK

From the folder with `package.json`, run the following commands.

```sh
git submodule update --init --recursive
git submodule status
```

Check that the line for `vendor/rs-sdk` starts with a space and the [pinned revision](../THIRD_PARTY_NOTICES.md#rs-sdk). A leading `-` means the SDK is missing. A `+` means the revision differs. Preserve any local SDK edits before you change revisions.

### Source ZIP

The GitHub ZIP omits the SDK. For [sample cards](cards.md#render-the-cards) or [queue tests](#choose-a-check), skip the SDK.

For game files without Git, download the [matching rs-sdk archive](https://github.com/Giftedx/rs-sdk/archive/fc108506ed6a3210abc33fa72277f9b849315871.zip). Extract the contents of its top folder into an empty `vendor/rs-sdk/` folder. Check for these files directly under the project root.

- `vendor/rs-sdk/sdk/formatter.ts`
- `vendor/rs-sdk/server/engine/package.json`

If you see an extra `rs-sdk-…` folder, the files are one level too deep. A ZIP lacks the Git metadata for the automatic revision check. Verify the [archive revision](../THIRD_PARTY_NOTICES.md#rs-sdk) yourself.

## Tools

- Use Bun 1.5.0 to match CI. For a dedicated host, see [server prerequisites](deploy-server.md#before-you-start).
- The type check (`bun run typecheck`) and the tests (`bun test`) run on Windows and on Linux. macOS is not tested.
- On Windows, the tests that need bash, Linux, or Unix sockets skip: the bash-gated server-script tests in `src/deploy/`, the Linux-only tests in `src/measure/proc.test.ts` and `src/shared/sd-notify.test.ts`, and individual Unix-only tests such as the socket-mode test in `src/gamelink/service.test.ts`.
- When Chrome is installed on Windows, `bun test` also tries the browser tests (`src/gamelink/game-tab.test.ts` and `src/gamelink/card-tab.test.ts`). No CI job runs them on Windows: job `windows` sets `RS_SKIP_BROWSER_TESTS=1`. The [launch options test](../src/gamelink/launch-options.test.ts) checks the Windows loopback port. Run the [card preview](cards.md#render-the-cards) to check the browser itself.
- The local stack, the proxy proof, and the other operational scripts need Linux. On Windows, use WSL2. We tested this guide with WSL2 Ubuntu 24.04.
- Run the local stack, the browser, and the scripts as a non-root user. Chromium does not start as root with its sandbox enabled. Do not use `--no-sandbox`.

## Prepare Linux or WSL2 Ubuntu

1. Use a non-root user. The default user of a WSL2 distribution is correct. If you have none (for example in a container that starts as root), create one: `useradd -m -s /bin/bash rsdev`.
2. As root or with `sudo`, install the Ubuntu packages for Bun and Chrome.

   ```bash
   apt-get update
   apt-get install -y curl unzip libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcups2t64 libdrm2 \
     libgbm1 libgtk-3-0t64 libnss3 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 \
     libxrandr2 libpango-1.0-0 libcairo2 libxshmfence1 fonts-liberation \
     fonts-noto-cjk fonts-noto-color-emoji
   ```

   The two `fonts-noto` packages give the cards their emoji and the Chinese, Japanese and Korean letters in player names.

   The package names with `t64` exist on Ubuntu 24.04 and later. On an older release, use the same names without `t64`.
3. As your non-root user, install Bun. If you already have Bun 1.5.0, skip this step.

   ```bash
   curl -fsSL https://bun.sh/install -o /tmp/bun-install.sh && bash /tmp/bun-install.sh bun-v1.5.0
   export PATH="$HOME/.bun/bin:$PATH"
   ```

4. From the project root, install the dependencies and Chrome for Testing.

   ```bash
   bun install --frozen-lockfile
   bunx puppeteer browsers install chrome
   ```

Notes:

- Step 3 downloads and runs an installer. To inspect it first, run the download and installation separately.
- The second command in step 4 installs Chrome for Testing in `~/.cache/puppeteer`. If `RS_CHROME_PATH` points to a suitable Chrome binary, skip that command.
- In WSL2, keep the project in the Linux file system. `bun install` and the game engine are slow on `/mnt/<drive>`.
- The project can be in any directory. The scripts find the repository root from their own location.

## Choose a check

From the project root, select the smallest check that reaches your change.

| What to check | Command or guide | What it proves |
| --- | --- | --- |
| Queue votes and card templates | `bun --no-env-file test src/discord/queue-votes.test.ts src/cards/templates.test.ts src/cards/renderer.test.ts` | Voting rules, sample data and template logic. No game files or browser needed. |
| PNG output | [Render the cards](cards.md#render-the-cards) | The sandboxed browser draws each sample within its size limits. |
| Queue, restart and event handling | `bun --no-env-file test src/bot/canary.test.ts` | Bot components work together with fake Discord and gateway endpoints. Requires the SDK. |
| Promises to the players | `bun --no-env-file test src/bot/lives.test.ts` | Players ask, stop and press buttons at random while Discord fails and the bot restarts. Each request still ends with one result that everybody sees. `LIVES=500` runs more of these lives, and `LIFE=17` repeats one. Requires the SDK. |
| Documentation | `bun --no-env-file test src/deploy/docs-facts.test.ts src/deploy/source-text.test.ts` | Selected claims match the code, and every relative link has a target. The text check detects invisible characters. Requires the SDK. |
| Jobs in the local game | [Smoke test](running-the-bot.md#smoke-test-without-discord) | A scripted model runs the agent loop, jobs and receipt renderer. |

A local check cannot confirm live Discord permissions, paid model behaviour or access to a remote game server.

## Checks before each commit

Run the type check, boundary lint, and tests before each commit. All three must pass.

```bash
bun run check
```

`bun run check` runs `bun run typecheck` (`tsc --noEmit`), `bun run lint:boundaries` (`depcruise src`), and `bun test --parallel`, which runs the test files in one worker process per CPU core. You can also run `bun run typecheck`, `bun run lint:boundaries`, or `bun test` on its own. Plain `bun test` runs the files in sequence in one process. `bun run typecheck` prints nothing on success and covers `src/` and `scripts/`. `bun test` runs the tests in `src/` and ends with `0 fail`.

`package.json` also defines `stack:start` (`bash scripts/dev-stack.sh start`), `stack:stop` (`bash scripts/dev-stack.sh stop`), `bot` (`bun --no-env-file src/bot/main.ts`), and `gamelink` (`bun --no-env-file src/gamelink/main.ts`).

### Tests that launch Chromium

The tests in `src/gamelink/game-tab.test.ts` and `src/gamelink/card-tab.test.ts` launch Chromium headless with its sandbox on. They load a fixture page from this repository. They contact no game server.

On Ubuntu 23.10 and later, AppArmor restricts unprivileged user namespaces. Then Chromium can stop with `No usable sandbox!`. This depends on the Chrome path and on your system. [deploy-server.md](deploy-server.md) explains the cause. On WSL2 Ubuntu 24.04, Chromium started its sandbox without a change.

If Chromium stops with `No usable sandbox!` on your development machine, do one of these:

1. Skip the tests that launch Chromium with `RS_SKIP_BROWSER_TESTS=1 bun test`, or in PowerShell with `$env:RS_SKIP_BROWSER_TESTS='1'; bun test; Remove-Item Env:RS_SKIP_BROWSER_TESTS`. The command prints a line that says so, and the other tests run. Then the proxy proof, the measurement tool and the idle test cannot run on this machine.
2. Give your Chrome an AppArmor profile, as the server bootstrap does. Install a root-owned Chrome copy at a path that matches `/opt/rs-chrome/*/chrome-linux64/chrome`, load the profile in `deploy/apparmor/rsbot-chrome-for-testing`, and set `RS_CHROME_PATH` to that Chrome. This project tested this option only on a server through `scripts/server-bootstrap.sh`, not on a desktop. Read "Residual risk" in [deploy-server.md](deploy-server.md) first.

Never add `--no-sandbox` to make a test pass. Gamelink refuses to launch Chromium while `PUPPETEER_DANGEROUS_NO_SANDBOX` is set, and tests check that the spawned browser arguments hold no flag that turns the sandbox off (`src/gamelink/launch-options.test.ts`, `src/gamelink/game-tab.test.ts`).

### CI

The [CI workflow](../.github/workflows/ci.yml) has three jobs. Both platform jobs run the type check, boundary lint and tests with `RS_SKIP_BROWSER_TESTS=1`.

| Job | Extra checks |
| --- | --- |
| `check` on Ubuntu | Runs tests in parallel. Checks high-severity advisories, shell scripts, systemd units and the Chrome AppArmor profile. Generates the `en_US.UTF-8` and `tr_TR.UTF-8` locales for tests. |
| `windows` | Runs the test files in four parallel workers. Checks `scripts/backup-pull.ps1` with PSScriptAnalyzer. |
| `browser-tests` on Ubuntu | Installs Chrome for Testing and runs `src/gamelink/game-tab.test.ts` and `src/gamelink/card-tab.test.ts` with the sandbox on. It also renders sample cards from a source archive without the SDK. |

The browser job relaxes the AppArmor restriction on user namespaces on a temporary runner. Keep the restriction on a server. Use the [dedicated AppArmor profile](deploy-server.md#the-apparmor-profile).

A separate workflow (`.github/workflows/audit.yml`) runs `bun audit --audit-level=high` every Monday and on demand. In a public repository, GitHub turns off a scheduled workflow after 60 days without repository activity. `.github/dependabot.yml` checks SHA-pinned actions and `bun.lock` packages (ignoring `puppeteer` and `puppeteer-core`) daily, and proposes a new version 7 days after its release. A security update does not wait. `.github/workflows/merge-dependabot.yml` triggers on `workflow_run` after `CI` succeeds for a `dependabot/` pull request from this repository; it grants `contents: write` only on that job, never checks out or runs PR code, retries briefly only while `.mergeable` is `null`, checks author (`dependabot[bot]`), `main` base, SHAs, clean mergeable state, and passing `check`, `windows`, and `browser-tests` jobs, and squash-merges the PR. A person merges a change of the major version, and an update whose type the commit does not name.

Before you change `src/gamelink/game-tab.ts`, run the full `bun test` on your own machine.

## Repository layout

| Path | Content |
|---|---|
| `src/bot/` | The Discord bot: start, settings, the guilds, the queue, slash/button/message router, and the small model that sorts messages. |
| `src/agent/` | The agent loop, the spend record, the knowledge pack, the store of saved scripts and notes, and the seed scripts loader (`seed.ts`). |
| `src/orchestrator/` | The SQLite database, the wake rules and the budget. |
| `src/box/` | The job runner, `rs-boxd` socket launcher, the job cgroup, static preflight/validation, the built-in protections, and walking helpers. |
| `src/discord/` | The status card, the adventure log, the gallery, the posts, the queue votes and the discord.js adapters. |
| `src/cards/` | The templates of the drawn cards, the item icons, the XP chart, and six worker-based render pipelines (chathead, outfit, dialogue animation, NPC portraits, quest art, and route map). |
| `src/events/` | Shared compact state (`compact.ts`) and snapshot diffing (`diff.ts`) that makes events. |
| `src/shared/` | Configuration and multi-guild loaders (`config.ts`, `game-config.ts`), the `JOB_*` limits that the bot and `rs-boxd` share (`job-limits.ts`), the lock files of the bot and gamelink (`pid-lock.ts`), `sd-notify.ts`, the sanitizer of Discord text, and the secret helpers of the scripts. |
| `src/gamelink/` | The action policy, the proxy, the game tab, the card tab, the Unix socket service (`/health`, `/events` SSE), and the re-login delay. |
| `src/measure/` | The `/proc` reader of the measurement tool. |
| `src/deploy/`, `src/scripts/` | Tests of the server scripts, systemd units, and script helpers. |
| `src/testing/` | A fake gateway, a fixture page and the test preload. |
| `scripts/` | The local stack, the proxy proof, the idle test, the measurement tool, the server bootstrap and the other server scripts. |
| `seed/` | The 9 seed scripts that each guild gets at the start. |
| `knowledge/` | Game reference pages (`knowledge/*.md`) and structured quest, travel and skill data (`knowledge/world/`). `src/agent/knowledge.ts` also loads `vendor/rs-sdk/learnings/`, indexes `vendor/rs-sdk/wiki/`, and generates item, weapon, armour, and food pages from `src/agent/catalog.ts` and `src/agent/wield.ts`. |
| `deploy/apparmor/` | The readable copy of the AppArmor profile. |
| `deploy/systemd/` | The systemd units of the bot, `rs-boxd`, gamelink (`rs-gamelink.service` and `rs-gamelink@.service`), the firewalls (`ufw-rs-egress.conf`), the backup, the weekly restore test, the revision check and the alerts. |
| `vendor/rs-sdk/` | The Giftedx fork of MaxBittker/rs-sdk, pinned at commit `fc10850`. This project never edits it. Its `sdk/runner.ts` runs every job, and its `learnings/`, `wiki/` and `sdk/API.md` reach the AI as trusted knowledge, so a pin update needs a review of the whole submodule diff ([CONTRIBUTING.md](../CONTRIBUTING.md#rules), rule 2). |
| `docs/` | The guides and the design. |
| `docs/assets/` | The banner of the README (`banner.svg`), the social preview (`social-preview.png`) that GitHub shows with a shared link, and card samples without game art (`card-*.png`, drawn by `bun run cards` in a copy without `vendor/`). |
| `src/cards/fonts/` | The two card fonts, Grenze Gotisch and Alegreya Sans, each with its SIL Open Font License. |

## Configuration

`src/shared/config.ts` reads these variables. [`.env.example`](../.env.example) has the same list with example values. You do not need a `.env` file.

| Variable | Default | Allowed values | Meaning |
|---|---|---|---|
| `RS_ACCOUNT` | none, required | `^[a-z0-9]{1,12}$` | The account name. |
| `RS_PASSWORD` | none, required | 1 to 20 characters (A-Za-z0-9) | The game password. |
| `RS_SERVER_HOST` | `rs-sdk.maxbittker.com` | a host name of letters, digits, dots and hyphens that starts and ends with a letter or digit | The game server. The default is the demo world. The configuration trims ASCII white space and drops trailing dots before it checks the name, and turns it to lower case after; any other character, such as a no-break space, is refused. It refuses an IPv6 literal or a name with an underscore, because the server firewall (`scripts/server-firewall.sh`) builds game egress rules only for such names; the firewall, and `scripts/server-revision-check.sh` when `RS_BOT_PAGE_URL` is unset, read the host the same way and stop on any other name. The configuration also refuses the host name `rs-sdk-demo.fly.dev`. |
| `RS_GATEWAY_URL` | `wss://<RS_SERVER_HOST>/gateway` | a plain WebSocket URL: `scheme://host` in printable ASCII, with the scheme in lower case, no backslash, space or # fragment, and the host written as the URL parser reads it (one @ at most before it, no percent escape) | The rs-sdk gateway. The proxy sends the password there. |
| `RS_BOT_PAGE_URL` | `https://<RS_SERVER_HOST>/bot` | a plain URL: `scheme://host` in printable ASCII, with the scheme in lower case, no backslash, space or # fragment, and the host written as the URL parser reads it (one @ at most before it, no percent escape) | The bot page. The game tab sends the password there. |
| `RS_FPS` | `15` | 10 to 50 | The client frame rate of the game tab. |
| `PROXY_PORT` | `7790` | 1 to 65535 | The loopback port of the proxy. |
| `RS_CHROME_PATH` | the Chrome of puppeteer | an absolute path | The Chrome binary. If the file does not exist, the launch fails. |

The scripts and the tests also read these variables:

| Variable | Meaning |
|---|---|
| `RS_ALLOW_DEMO` | `1` allows mode `demo` of the scripts. |
| `DEV_STACK_SERVER` | Path to the rs-sdk server directory for `scripts/dev-stack.sh`. Default `vendor/rs-sdk/server`. |
| `DEV_STACK_RAW` | Output/log directory for `scripts/dev-stack.sh`. Default `measurements/raw`. |
| `DEV_STACK_ENGINE_PORT` | HTTP port of the local engine in `scripts/dev-stack.sh`. Default `8888`. |
| `DEV_STACK_GATEWAY_PORT` | WebSocket port of the local gateway in `scripts/dev-stack.sh`. Default `7780`. |
| `DEV_STACK_TIMEOUT_S` | Seconds that `dev-stack.sh` waits for each part. Default `1800`. |
| `RS_SKIP_BROWSER_TESTS` | `1` skips the tests that launch Chromium. |
| `PUPPETEER_SKIP_DOWNLOAD` | `1` disables Chrome downloads in puppeteer and install helpers. |
| `RS_GIT_COMMIT` | Optional 40-hex commit SHA override for measurement provenance when `.git` is absent. |
| `AI_CHECK_FULL` | `1` sends the full SDK reference in `scripts/ai-check.ts` and prints cache token counts. |
| `ASK_STATE` | Optional path to a text file with a fixed game state for `scripts/ask-check.ts`. |
| `SEED_CHECK_MS`, `SEED_ONLY`, `SEED_DIR` | Optional timeout (ms, default `60000`), script filter, and directory for `scripts/seed-check.ts`. |

The scripts have two modes:

- Mode `local` always uses `ws://localhost:7780` and `http://localhost:8888/bot`. It ignores `RS_GATEWAY_URL` and `RS_BOT_PAGE_URL`.
- Mode `demo` uses the configuration without changes. The name `demo` means "not the local stack". For your own remote game server, set `RS_SERVER_HOST`, `RS_GATEWAY_URL` and `RS_BOT_PAGE_URL`, and use mode `demo` with `RS_ALLOW_DEMO=1`.

The scripts give the box stand-in these variables: `BOT_USERNAME`, `PASSWORD`, `GATEWAY_URL`, `SHOW_CHAT`, `AUTO_LAUNCH_BROWSER`, `TELEMETRY`, `PATH` and `HOME`.

- The SDK code in the box stand-in reads `BOT_USERNAME`, `PASSWORD`, `GATEWAY_URL` and `SHOW_CHAT`.
- `AUTO_LAUNCH_BROWSER` and `TELEMETRY` are `false` as a precaution for other rs-sdk code that reads them.
- In the box stand-in, `PASSWORD` holds the boot token of the proxy, not the game password. `GATEWAY_URL` points at the proxy.
- The scripts start the box stand-in with `--no-env-file`. Without that flag, Bun gives a child process the variables of a `.env` file in the working directory. It does this even if the parent passes an explicit environment.

## Local stack

The local stack is an rs-sdk game server on your machine: the engine, the bundler of the web client, and the gateway. Ports 8888 and 7780 must be free. The proxy uses port 7790.

> **Warning.** Use the local stack only on a development machine behind a firewall. It is not a server for a deployment.
>
> - By a reading of the rs-sdk source, the engine listens on port 8888 on all network interfaces. That port serves the game, the bot page and a relay to the gateway (`/gateway`).
> - The local stack has its login server off, so the gateway accepts any password. Anyone who can reach port 8888 can log in as any account and can control a connected game tab.
> - The password separation of the proxy and the action policy do not protect against the gateway of the local stack. A process on the same machine can connect to `ws://localhost:7780` directly, without the proxy.
> - If the machine has no firewall in front of it, block inbound TCP port 8888 before you start. With an active `ufw`: `sudo ufw deny 8888/tcp`.

Run from the repository root, as your non-root user:

```bash
bun run stack:start                        # start (skips webclient bun install if node_modules exists)
bun run stack:stop                         # stop all parts
```

To reinstall web client dependencies at startup, use `bash scripts/dev-stack.sh start --install` **instead of** `bun run stack:start`.

The script pre-checks that ports 8888 and 7780 are free, automatically cleans stale `measurements/raw/dev-stack.pids` if no recorded PID is alive, and starts the three rs-sdk parts in the background. Each part writes a log in `measurements/raw/`:

| Part | Command | Address |
|------|---------|---------|
| engine | `cd vendor/rs-sdk/server/engine && BUILD_VERIFY=false bun run start` | `http://localhost:8888/bot` |
| webclient bundler | `cd vendor/rs-sdk/server/webclient && bun run watch` (runs `bun install` first when `node_modules` is missing or `--install` is passed) | `server/webclient/out/bot/client.js` |
| gateway | `cd vendor/rs-sdk/server/gateway && GATEWAY_HOSTNAME=127.0.0.1 bun run gateway` | `ws://localhost:7780` |

Differences from the commands in `vendor/rs-sdk/README.md`:

- `BUILD_VERIFY=false`: rs-sdk changes the game content, so the first cache pack fails the upstream checksum check (`.loc checksum mismatch!`). The rs-sdk `server/Dockerfile` and `server/PATCHES.md` set the same value.
- `GATEWAY_HOSTNAME=127.0.0.1`: the gateway port 7780 listens on loopback only. This does not close port 8888, which relays to the gateway.
- The gateway starts after the bot page answers 200 and the bot client bundle exists. The gateway imports engine source files that need the `bun install` of the engine.

The first start packs the game cache. This takes about a minute on a fast desktop, and longer on a small machine. Later starts use the packed cache.

`dev-stack.sh` writes the process group IDs to `measurements/raw/dev-stack.pids`. `stop` sends SIGTERM to each group, waits up to 10 s, then sends SIGKILL. If a start fails, the script stops the parts that it started.

If the start fails:

- Read `measurements/raw/dev-stack-<part>.log` for the part that the error names.
- If the stack already runs, check who uses it. Stop only your own idle stack with `bun run stack:stop`.
- If a slow machine needs more than 30 minutes, set `DEV_STACK_TIMEOUT_S`.

## Scripts

Scripts that you run:

| Script | Purpose | Platform | Arguments | Output |
|---|---|---|---|---|
| `scripts/demo.ts` | Shows how the bot checks its own AI, with three invented requests. It needs Bun only. | any | none | Lines on stdout |
| `scripts/draw-cards.ts` | Draws one PNG for each of the 19 card types from sample data. See [cards.md](cards.md#render-the-cards). | Windows or Linux, with sandboxed Chrome | optional folder | `measurements/cards/*.png` |
| `scripts/dev-stack.sh` | Starts or stops the local stack. | Linux (WSL2 included) | `start`, `stop` | Logs in `measurements/raw/` |
| `scripts/proxy-proof.ts` | The proxy proof: runs the template script through the proxy and takes one frame. | Linux (WSL2 included) | `local` or `demo` | One JSON line, `proof-<mode>.json`, `proof-<mode>-child.log`, `proof-<mode>.png` |
| `scripts/measure.ts` | Measures RAM and CPU of one account. | Linux (WSL2 included) | `local` or `demo`, `--quick` | A table, `measure-<mode>-<date>.json`, `measure-<mode>-<date>-box.log` |
| `scripts/idle-test.ts` | Tests if an idle account stays logged in, and times a re-login. | Linux (WSL2 included) | `local` or `demo`, `idle` or `relogin`, `--quick` | JSON lines, a console log |
| `scripts/server-bootstrap.sh` | Prepares an Ubuntu server. See [deploy-server.md](deploy-server.md). | Ubuntu 26.04 | a phase | Progress lines |
| `scripts/ai-check.ts` | One real call chain to the Anthropic API through the agent loop, with a fake game. It incurs API charges. `AI_CHECK_FULL=1` sends the SDK reference and prints cache token counts. | any | none. Load `secrets/bot.env` in a subshell first. | Lines on stdout |
| `scripts/ask-check.ts` | Runs channel lines through the real message sorter and quick-answer prompt with the small model. It incurs API charges. | any | optional `[lines.json]` | Sort and answer lines on stdout |
| `scripts/backup-pull.ps1` | Copies the newest server backup to a Windows machine over SSH (PowerShell 7). Warns when that backup is older than 72 h. | Windows | `-Server`, `-KeyPath`, `-Destination`, optional `-Keep` | Backup `.tar.gz` or `.tar.gz.age` in `-Destination` |
| `scripts/box-check.ts` | Runs jobs through the real job runner as `BOX_USER`, and checks that a job cannot read the secrets of the bot. With `BOXD_SOCKET` set, the jobs go through `rs-boxd`, and it also checks that a job runs with `NoNewPrivs: 1` in `/proc/self/status`. | Linux | none. Run as the bot user with `BOX_USER=<user>`, plus `BOXD_SOCKET=<socket>` for `rs-boxd`, while the bot is stopped (a job of the bot and a job of the check break each other). | One JSON line. Exit code 0 when every check passed. |
| `scripts/live-check.ts` | Live check of the served game client and of the gateway, in one session of less than 3 minutes. | Linux | `local` or `demo` | `live-check-<mode>-<date>.json` |
| `scripts/seed-check.ts` | Runs each seed script on the local stack as a job, with a short limit. | Linux (WSL2 included), local stack only | none. Optional: `SEED_CHECK_MS`, `SEED_ONLY`, `SEED_DIR`. | One JSON line per script and a summary line, `seed-check-<name>.txt` |
| `scripts/build-links.ts` | Builds `knowledge/world/links.json`, the ladders, stairs, caves and boats of the route planner, from the scripts and maps of `vendor/rs-sdk`. Run it after each move of the SDK pin. It takes about 10 seconds. | any | none | Sorted, deterministic JSON in `knowledge/world/links.json` |
| `scripts/import-rs-sdk-bot-knowledge.ts` | Imports rev-289 world knowledge from an `rs-sdk-bot` checkout into `knowledge/world/*.json`. | any | `<rs-sdk-bot path>`, optional `--content`, `--out` | Sorted, deterministic JSON files in `knowledge/world/` |

[running-the-bot.md](running-the-bot.md) describes `scripts/bot-smoke.ts`. [deploy-server.md](deploy-server.md) describes the other `scripts/server-*.sh` scripts.

Support files:

| File | Content |
|---|---|
| `scripts/proof-script.ts` | The template script. A copy of the rs-sdk script template (see `THIRD_PARTY_NOTICES.md`). |
| `scripts/box-standin.ts` | The box stand-in of `measure.ts`: it loads the SDK, connects, and waits. `measure.ts` starts it. |
| `scripts/run-helpers.ts` | Helpers of the scripts: the modes, the boot token, the redaction, and the command and the environment of the box stand-in. |
| `scripts/open-shim.d.ts` | A type declaration for the package `open`, which the SDK imports and this repository does not install. |

All output goes to `measurements/raw/`, which git ignores. The PNG files are pictures of the game. Do not commit or post them, because this repository holds no game content.

## Proxy proof

```bash
bash scripts/dev-stack.sh
RS_ACCOUNT=prooflocal RS_PASSWORD=x bun scripts/proxy-proof.ts local
bash scripts/dev-stack.sh stop
```

`RS_PASSWORD=x` is a dummy for the local stack only.

`scripts/proxy-proof.ts` does these steps:

1. It opens the bot page in headless Chromium and waits until the game tab is in game.
2. It starts the proxy with a random boot token of 32 characters.
3. It runs the template script (`scripts/proof-script.ts`) in a child process, the box stand-in. The environment of the child holds the boot token, not the game password.
4. It writes the child output to `measurements/raw/proof-local-child.log`, and one frame to `measurements/raw/proof-local.png`.
5. It prints one JSON line and writes it to `measurements/raw/proof-<mode>.json`.

### Expected output

```json
{"gitCommit":"0123456789abcdef0123456789abcdef01234567","chromePath":"/opt/rs-chrome/160.0.8195.19/chrome-linux64/chrome","chromeVersion":"Chrome/160.0.8195.19","mode":"local","childExitCode":0,"childSawState":true,"tapFrames":62,"upstreamConnects":1,"passwordInChildEnv":false,"framePngBytes":231214,"actionResultsFromGateway":1,"actionResultsFromProxy":0}
```

| Field | Meaning |
|---|---|
| `gitCommit` | 40-char commit SHA of HEAD (or `RS_GIT_COMMIT`), or `null`. |
| `chromePath` | Path of the launched Chrome executable (else `RS_CHROME_PATH`), or `null`. |
| `chromeVersion` | Browser version string, or `null`. |
| `childExitCode` | The exit code of the child. 0 is success. |
| `childSawState` | True if the SDK in the child held a game state at the end. |
| `tapFrames` | The count of state messages that the state tap received. It varies. |
| `upstreamConnects` | The count of connections from the proxy to the gateway. 1 is normal. |
| `passwordInChildEnv` | Must be false. The script checks the environment that it built for the child. It does not read the environment of the running child. |
| `framePngBytes` | The size of the frame. It varies. |
| `actionResultsFromGateway` | Count of `sdk_action_result` messages forwarded from the gateway to the child. |
| `actionResultsFromProxy` | Count of `sdk_action_result` refusals synthesized by the proxy itself. |

The script exits with code 0 only if `childExitCode` is 0, `tapFrames` is above 0, and `actionResultsFromGateway` is above 0.

On the local stack, the template script finds a tree and chops it. The child log then has the line "You get some logs."

**Exit code 0 proves the child connected, received state, and received at least one `sdk_action_result` from the gateway**, though if the map is still loading it may still wait or fail to find a tree. Read the child log. [security.md](security.md) lists the details.

## Scripts that contact a remote game server

> **Warning.** Mode `demo` logs an automated account in to a remote game server. With the default configuration, that is the rs-sdk demo world, which someone else runs.

You do not need mode `demo` for development. Use the local stack. [measurements.md](measurements.md) has the results of one run of `measure.ts` and `idle-test.ts` on the demo world. Do not repeat them on the demo world.

Before you use mode `demo` on the demo world, ask the rs-sdk maintainer. See "Be a good guest on the demo world" in the [README](../README.md).

Facts about a remote rs-sdk game server:

- The first login with an unknown name creates that account permanently.
- The account name is public.
- Nobody can recover a lost password.
- One account allows one game client. A second login removes the first.

What the scripts do there:

- `measure.ts demo` holds a session for about 13 minutes. In every mode, it calls `keepAlive()` every 60 s. That call resets the idle timer of the client, so the 10-minute idle logout of the client cannot occur during the run.
- `idle-test.ts demo idle` holds a session for about 50 minutes.
- After a session ends, wait more than 10 s before a new login. `reloginDelayMs()` waits 20 to 30 s. The proxy connects to the gateway again after 11 to 16 s. One step of `idle-test.ts` waits a fixed 15 s.

The scripts refuse mode `demo` in these cases:

- `RS_ALLOW_DEMO` is not `1`.
- The account name is `prooflocal`.
- The password has fewer than 12 characters.

Never type a real password on a command line, because it stays in the shell history. Load it from the account file in a subshell. Then the password does not stay in the environment of your shell session:

```bash
( set -a; . secrets/account.env; set +a; bun scripts/proxy-proof.ts demo )
```

This command stops with a message, because `RS_ALLOW_DEMO` is not set. Put `RS_ALLOW_DEMO=1` before `bun` only if the person who runs the game server agreed, or if you run that server.

[deploy-server.md](deploy-server.md) shows how to create `secrets/account.env` on your server.

On a host without `/dev/shm`, a killed run can leave directories named `rs-chrome-*` in `$TMPDIR`. Normally `launchBrowserWithProfile` puts the Chrome profile in `/dev/shm` tmpfs.
