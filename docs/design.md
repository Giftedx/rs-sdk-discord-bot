# Design

> **Design document.** All seven core milestones are built ([roadmap.md](roadmap.md) tracks which parts have run live versus in tests only). Subsections marked **Planned** describe post-v1 isolation hardening goals that do not exist yet. The [README](../README.md) has the short status.

Each section has a mark:

- **Built**: the code and its tests are in this repository. The text uses the present tense.
- **Partly built**: the section says which part exists.
- **Planned**: nothing of it exists yet. The text uses the future tense. It describes the intent, and it can change.

## 1. Intent

**Built.** People in one Discord channel direct an AI in plain words. The AI plays one shared game account on an rs-sdk game server. Each Discord server gets its own account and its own channel.

The goal is a bot that is fun to watch and that plays well without help. People must see what the AI does. The AI has the abilities that help it stay on task: saved scripts, notes, timers, game knowledge, and recovery from a stuck state.

The operator is the person who runs a deployment. The operator needs the agreement of the person who runs the game server. See "Be a good guest on the demo world" in the [README](../README.md).

## 2. Terms

All documents of this project use these terms with these meanings.

| Term | Meaning |
|---|---|
| the bot | The Discord bot (`src/bot/main.ts`). It runs as the Unix user `rsbot`. |
| account | The one game account that a Discord server shares. |
| bot page | The page `/bot` of an rs-sdk game server. It holds the rs-sdk browser client. |
| game tab | The bot page in headless Chromium. It stays logged in. |
| gateway | The rs-sdk service that connects SDK code to a game tab. |
| control connection | The one connection per account through which the gateway accepts actions. |
| gamelink | The process that holds the game password. It runs the game tab and the proxy. |
| proxy | The part between AI-written code and the gateway. It holds the game password. |
| action policy | The allow list of game actions that the proxy passes. |
| box | Where AI-written code runs: one job at a time, as the Unix user `BOX_USER`, through `sudo` or socket-activated `rs-boxd`. It holds no secret. |
| box stand-in | `scripts/box-standin.ts`, the child process that the measurement scripts start in place of a job. |
| boot token | A random value that the proxy accepts from the box in place of the game password. It rotates on proxy start and after every job (`rotateBootToken()`). |
| job | One run of AI-written code in the box. |
| orchestrator | The part of the bot that talks to Discord and to the AI API, keeps the queue and starts the jobs. |
| state message | One `sdk_state` message: the game state that the game tab sends through the gateway. |
| state tap | The copy of each state message that the proxy gives to a callback of its host process. The orchestrator reads it. |
| frame | One picture of the game from the game tab. |
| local stack | An rs-sdk game server on your own machine. `scripts/dev-stack.sh` starts and stops it. |
| demo world | The public rs-sdk game server `rs-sdk.maxbittker.com`. |
| remote game server | Any rs-sdk game server that is not the local stack. The demo world is one. |
| proxy proof | The script `scripts/proxy-proof.ts` and its run. |
| template script | `scripts/proof-script.ts`, a copy of the rs-sdk script template. The proxy proof runs it. |
| Chromium, Chrome | Chromium is the browser engine. Chrome for Testing is the build of it that puppeteer downloads. These documents say Chromium for the sandbox and the behaviour, and Chrome for the binary and its path. |
| guild | One Discord server that has the bot. |
| instruction | A request that a Discord user gives to the AI. |
| saved script | A TypeScript file that the AI wrote and kept for reuse. |
| seed script | A saved script that the project supplies at the start. |
| notes | The memory files that the AI reads and edits. |
| knowledge pack | Read-only game reference files that the AI can search. |
| event | One typed record of progress, such as a level-up or a death. |
| picture rig | The code in gamelink that makes frames from the game tab. |
| drawn card | A picture that the card tab draws from data and icons. It is not a frame. |
| card tab | A second Chromium tab that draws each drawn card. |
| status card | One pinned Discord message that shows the current state of the account. |
| adventure log | One Discord thread that gets one line for each event. |
| wake | One turn of the AI: a short loop of API calls and tool results. It ends when the AI starts a job or stops calling tools. |

## 3. Goals, non-goals and anti-goals

**Built.**

Goals:

1. A user talks to the bot in plain words in its channel, or uses guild-scoped slash commands (`/status`, `/queue`, `/stop`, `/pause`, `/cancel`). The AI acts on a request in the game.
2. The status card shows a frame, the goal, the current step and the HP. The bot edits it on a timer while an instruction runs.
3. The bot records each event in the adventure log. It posts to the main channel only for a rare event.
4. The AI writes free TypeScript against the rs-sdk `bot` and `sdk` objects. That code runs only in the box, as a job.
5. The AI starts with a knowledge pack and seed scripts. It keeps saved scripts and notes between restarts.
6. The bot runs 24 hours a day on one small server.
7. The bot stops its own API spend at a monthly spend cap that you set.
8. Any allowed user can end the current request in plain words, such as "stop that".

Non-goals for version 1:

- A live video stream or video clips.
- A modified copy of the game client.
- Kill events and quest events. The game state has no signal for them.
- Shared scripts between guilds.

Anti-goals. These results are failures, even if the bot works:

- Text from Discord or from game chat becomes code that runs outside the box.
- The Discord token or the API key is readable from the box.
- The bot spends API credit when nobody gave an instruction and no script needs help.
- The bot posts so often that the main channel is unusable.
- The account attacks other players or floods game chat.
- Chromium runs without its own sandbox on a server that also runs AI-written code.

## 4. What the design relies on in rs-sdk

Each fact below comes from the rs-sdk source at commit `3506b20`. Where a file is named, the fact is a reading of that file. No test of this project checks these facts, with one exception: `src/gamelink/policy.test.ts` compares the allow list of action types with the client source.

- The SDK never talks to the game server directly. A game client logs in and registers with the gateway under the account name. The SDK opens a second connection to the gateway with the name and the password.
- One account allows one `control` connection. A new one removes the old one (`server/gateway/gateway.ts`).
- An authenticated call for an unknown account name creates that account.
- The client and the engine refuse a password longer than 20 characters (`server/webclient/src/client/Client.ts`, "Password must be 1-20 characters.").
- The client draws on a 2D canvas with the ID `canvas`, 765 by 503 pixels. The game view is 512 by 334 at (4,4). The game tab checks the ID and the size of the canvas of the page that it loaded (`selfCheck`).
- The bot page has a function that posts a screenshot to the game host (`server/engine/view/bot.ejs`); `game-tab.ts` logs in through `gameClient.autoLogin()` rather than the interactive forms, so it does not write the password to `localStorage`.
- The client has a 10-minute idle logout. The server ignores it while `NODE_DEBUG` is on (see [measurements.md](measurements.md)).
- `ingame` is true before the map is loaded. The map is ready at `sceneState === 2` (`Client.ts`, lines 4331, 4355 and 7778).
- The rs-sdk README says that the demo world has no guarantee of uptime or of saved progress.

## 5. Architecture

**Built.** One server runs three kinds of process, each as its own Unix user under systemd, in split mode: the orchestrator (`src/bot/main.ts`, user `rsbot`), gamelink (`src/gamelink/main.ts`, user `rsgame`) and the jobs of the box (user `rsbox`). The orchestrator talks to gamelink over a Unix socket with a bearer token (`src/gamelink/service.ts`, `src/gamelink/client.ts`). Without `GAMELINK_SOCKET`, the orchestrator runs the game parts in its own process.

```
Discord  <-->  orchestrator  <-- sudo, stdout -->  box (jobs as BOX_USER)
AI API   <-->       |                              |
                    | token-checked Unix socket    | SDK protocol, one loopback port
                    v                              v
                 gamelink:  picture rig, card tab, proxy
                    |                              |
                    | headless Chromium            | one permanent control connection
                    v                              v
                 rs-sdk game server and gateway
```

Who holds which secret, in split mode:

| Secret | Holder | Never visible to |
|---|---|---|
| Discord token | orchestrator | gamelink, box |
| API key | orchestrator | gamelink, box |
| Game password | gamelink | box |

[security.md](security.md) says how much of this separation exists today.

### 5.1 Orchestrator

**Built** (`src/bot/main.ts`, `src/bot/guild.ts`, `src/orchestrator/`). One process serves all guilds of `GUILDS_FILE`, or one guild from the single-guild settings. It runs under Bun, with discord.js. The database (`src/orchestrator/db.ts`, bun:sqlite, `DATA_DIR/bot.sqlite`, migrations on `PRAGMA user_version`) holds the queue with recovery after a restart, persisted per-guild goal (`guild_state.goal`), persisted queue votes (`queue_votes`), saved-script run telemetry (`script_stats`), the spend of each model call with its guild and instruction, the events, a state snapshot every 30 s while the account is in the game, and the timers (up to 10 pending timers per guild). Background maintenance prunes snapshots older than 7 days, events older than 14 days, and finished instructions/spend older than 90 days. Events come from a comparison of compact state snapshots (`src/events/compact.ts`, `src/events/diff.ts`). Guilds that share a box user run one job at a time.

The orchestrator:

- Holds the Discord token and the API key.
- Receives each request and puts it in the queue of that guild (with `QUEUE_MAX` total waiting cap and `DEFAULT_MAX_QUEUED_PER_USER = 2` per user).
- Runs the agent loop (section 6).
- Owns the notes, the saved scripts and the database.
- Starts each job through the job runner of the guild (`src/box/job-runner.ts`), as `BOX_USER` through `sudo` (or over `BOXD_SOCKET` via `rs-boxd`), and reads the result line. It runs one job at a time per guild.
- To end a job, sends SIGTERM to it. If the job does not end within a short grace time, it sends SIGKILL and kills every process of the box user (or triggers atomic `cgroup.kill` on the job's sub-cgroup).
- Turns the job flag of the proxy on at the start of each job and off at its end, receiving the rotated `bootToken` directly on `POST /guilds/:name/job`.
- Reads the state of the game and makes events from it.
- Cleans all text before the text goes to Discord (`src/shared/sanitize.ts`). It caps the length, breaks all mentions, and removes exact matches of its own secrets.
- Treats all text from the box and from the game as untrusted data.

### 5.2 Gamelink

In split mode, one gamelink process (`src/gamelink/main.ts`, user `rsgame`) serves all accounts on the server (or one guild when `GAMELINK_GUILD` is set, e.g. `rs-gamelink@.service`). Without `GAMELINK_SOCKET`, the same code runs in the bot process.

**Game tab. Built** as a module (`src/gamelink/game-tab.ts`):

- It launches headless Chromium with the Chromium sandbox on. It never uses `--no-sandbox`.
- It opens the bot page with `?bot=<account>&fps=<fps>&minimal` and submits credentials through `window.gameClient.autoLogin()` in `page.evaluate`. The configuration refuses a client frame rate below 10.
- The password never appears in the URL query or on a command line, and navigation errors strip query strings from URLs.
- It reads `gameClient.ingame` and `gameClient.sceneState === 2` (`inGame()`), reloads the page (`reload()`, recreating a closed/crashed page), and resets the idle timer of the client (`keepAlive()`).
- It blocks `POST /api/screenshot`.

**Built:** the supervisor (`src/gamelink/supervisor.ts`) reloads a tab that left the game and keeps an idle account logged in. Use this only on a game server that you run, or with the agreement of the person who runs it. Gamelink logs the account out before it closes a tab. In split mode, `rsgame-egress.service` limits the outbound network of `rsgame` to DNS (UDP/TCP 53 to `/etc/resolv.conf` resolvers, including loopback resolvers like `127.0.0.53`), `ESTABLISHED,RELATED` replies, and the game host on TCP 443 and 7443; arbitrary NEW loopback connections are rejected. The browser profile is in a new directory on `/dev/shm` (requiring at least 256 MB free) that the bot removes at the end (`src/gamelink/browser-profile.ts`). The browser environment is an allow list. One browser holds the game tabs of all guilds (unless split into per-guild `rs-gamelink@.service` units).

**Game tab. Planned:** Chromium will run as its own systemd unit, with its profile on a memory file system. Gamelink will attach to it, so a restart of gamelink will not log the account out.

**Picture rig. Built.** `frame('view')` returns the game view at 2 times the size with sharp pixels, 1024 by 668. `frame('full')` returns the complete canvas, 765 by 503. The rig copies the canvas to a second canvas and never draws on the game canvas. The frame store (`src/gamelink/frame-store.ts`) defaults to `keep = 12` frames, and `src/gamelink/link.ts` passes `keep: 3`: while an instruction runs and the tab is in the game, it stores one `view` frame every 5 seconds and keeps the last 3. The `look` tool and the status card use the newest stored frame, and death gallery posts attach up to 3 buffered frames as a strip.

**Card tab. Built** (`src/gamelink/card-tab.ts`, `src/cards/`). A second tab draws all 15 card kinds (`level_up`, `death`, `instruction_receipt`, `daily_recap`, `status`, `xp_chart`, `equipment`, `inventory`, `bank`, `skills`, `ge`, `shop`, `prayer`, `nearby`, `trade`) from templates and data. A question about the account gets the card that its words ask for (`src/bot/info-cards.ts`): for example "bank" gets the bank card. The bank, the exchange, a shop and a trade are in the game state only while their window is open, so the bot keeps the last one of each that it saw in the `seen` table. It writes text with `textContent` only, because item names and player names are untrusted. The card page loads nothing from the network. Item icons come from the sprite route of the game host (`/sprite/item/{id}.png`). The bot fetches them, checks that each one is a PNG of at most 64 KB, keeps them in memory, and gives them to the page as `data:` URLs. The skill icons are the `staticons` sprite sheets of the rs-sdk content (`src/cards/skill-icons.ts`). The card page cuts one icon per skill out of them. The receipt card also shows the game view (512 by 334), so the Done message of an instruction carries one picture (or references `'latest'` in split mode). The bot sends the frame with the card request. A frame larger than 700,000 bytes goes to Discord as its own picture, because the request limit is 1 MB.

**Proxy. Built** (`src/gamelink/proxy.ts`). Each guild has its own proxy:

- The proxy holds one `control` connection to the gateway and adds the real password there.
- The proxy listens on one loopback port. It accepts a connection from the box with the boot token (capped at `MAX_BOX_CONNECTIONS = 16`, `MAX_UNAUTHED_CONNECTIONS = 4`, `MAX_IN_FLIGHT = 256`), and answers the `sdk_connect` of the box itself.
- The boot token rotates on proxy start and after every job (`rotateBootToken()`).
- A restart of the box causes no new login and no new `control` connection.
- The proxy relays state messages to the box and actions to the gateway, clamping `actionTimeoutMs` to `1_000..60_000` ms and synthesizing an `actionId` when absent (`rebuildAction()`).
- The proxy checks each action against the action policy (section 7).
- If the job flag is off, the proxy refuses every action from the box. The job runner turns the flag on at the start of each job and off at its end. The proxy does not turn the flag off when the box disconnects: the SDK reconnects during a job.
- The proxy gives each state message to a callback. This copy is the state tap.

**Local interface. Built** (`src/gamelink/service.ts`, `src/gamelink/client.ts`). In split mode, gamelink serves HTTP and JSON on a Unix socket (`GET /health`, `GET /events` SSE stream with 15 s keepalives, and `/guilds/:name/{status,state,frame,portrait,frames/start,frames/stop,job,card,idle,logout}`). Every request must carry the bearer token. `POST /guilds/:name/job` returns `{ ok: true, bootToken }` directly, and `client.ts` protects that boot token against stale `poll()` overwrites (`bootTokenSetAt` / `jobOpsInFlight`). `client.ts` subscribes to `GET /events` (falling back to polling on error) so state/status changes wake `guild.ts` immediately. The bot also polls `GET /health` every 60 s (`pollHealth()` checks `browser.connected === false`, gamelink `authFailures`, per-guild `proxyAuthFailures`, `/dev/shm` >80%, browser PSS >2048 MB or 2x spike, and `cardErrors`, alongside per-guild `tick()` checks for `login_refused` and gateway disconnect >5 min) and posts deduplicated warnings to `ALERT_CHANNEL_ID` (or the guild channel if unset for guild alerts). [security.md](security.md) lists the known gaps of the proxy.

### 5.3 Box

**Partly built.** The job runner (`src/box/job-runner.ts`) runs each job as `BOX_USER` through `sudo` (or without `sudo` via socket-activated `rs-boxd` at `BOXD_SOCKET`), with static TypeScript syntax and preflight checks (`validateJobCode()` in `src/box/preflight.ts`), safe walking helpers (`src/box/helpers.ts`), and the built-in protections (`src/box/protections.ts`) at the top of each job: at HP 40% or less the job eats the food that heals most; at 25% or less with no food it runs 10 tiles away from the attacker, at most once every 4 s. `protections.off()` turns them off. With `Delegate=yes`, the bot creates a shared `jobs` cgroup plus per-guild and per-job sub-cgroups (`src/box/cgroup.ts`) with memory, process, and CPU limits, entering the cgroup and setting `ulimit -f 65536` in a `/bin/sh` wrapper before `exec`ing `sudo` (failing closed with `exit 125` if cgroup entry fails, and reaping via `cgroup.kill` polling). `scripts/server-firewall.sh` limits the network of the box user to the proxy port. The 9 seed scripts in `seed/` (`skip-tutorial`, `walk-to`, `bank-deposit-all`, `chop-and-bank`, `fish-and-cook`, `mine-and-bank`, `kill-chickens`, `restock-tools`, `smelt-and-smith`) go into the saved scripts of each guild at the start. Known SDK issue on the local stack: `bot.mineRock` can return "rejected" while the mining goes on; `mine-and-bank` waits for the ore.

Each job runs Bun with the rs-sdk `sdk/` code, and its gateway URL points at the proxy. A job holds no secret and does not have the game password. `scripts/box-standin.ts` stands in for a job in the measurement scripts.

Planned:

- One small writable scratch directory per box, which a restart empties.
- Read-only mounts: the saved scripts, the knowledge pack and the seed scripts.
- No view of the processes of other users.
- No way to create user namespaces.

## 6. The agent loop

**Built** (`src/agent/loop.ts`, `src/orchestrator/wakes.ts`, `src/orchestrator/budget.ts`): the wake rules below (an instruction, a timer, low HP below 30% with a re-arm at 40%, a death, and the watchdog that stops a job with no progress for `WATCHDOG_MINUTES`), at most 6 timer and trigger wakes per hour and guild, the daily allowance (the cap divided by the days of the period from `SPEND_RESET_DAY`), and the tools `set_timer`, `post`, `set_goal`, `escalate`, `notes_search` and `diary_append`. Before each wake the AI gets a short context block: the personality, the last diary lines, the goal, the queue, the tab status, HP, position and inventory. One instruction stops at `AI_MAX_INSTRUCTION_MIN` (`time_cap`). A trigger wake starts on `ESCALATION_MODEL`. Each guild has an equal share of the cap. The daily allowance is the cap that is left divided by the days left. At 80% of the share or the cap, the main loop runs on `SMALL_MODEL` with no escalation. The trigger state and the wake counts are in memory.

The AI does not run all day. The orchestrator makes a wake only for one of these:

- A new instruction arrives and no instruction runs.
- A job ends, with a result or with an error.
- A trigger fires, such as low HP or a death.
- The watchdog fires: no progress measure (XP, position, inventory) changed for a set time while a job runs.
- A timer that the AI set for itself fires.

The orchestrator reads the triggers from the game state. It does not trust the output of the box for them. If the queue is empty, the account waits and the bot spends nothing.

A long task runs as a saved script in a job. The AI wakes only when the job ends or a trigger fires. This is the main control on cost.

Tools of the AI:

| Tool | Effect |
|---|---|
| `run_code`, `run_script` | Start a job in the box, from new code or from a saved script. |
| `save_script`, `list_scripts`, `read_script`, `delete_script` | Manage saved scripts. |
| `search_knowledge`, `read_knowledge` | Search the knowledge pack (`knowledge/` 11 pages, `vendor/rs-sdk/learnings/`, `vendor/rs-sdk/wiki/` titles, and generated item/weapon/armour/food pages from `src/agent/catalog.ts` and `src/agent/wield.ts`), and read a full knowledge or wiki page or heading section. |
| `lookup_api` | Look up rs-sdk method details and `Result`/`State` TypeScript types from the full SDK API reference. |
| `notes_read`, `notes_write`, `notes_search` | Read, edit and search the notes. `notes_search` also searches `diary.md`. |
| `diary_append` | Add one dated line to `diary.md` (the last 200 lines are kept). The last 10 lines and the fixed `personality.md` go before each wake. |
| `look` | Get the newest frame as picture input. |
| `game_state` | Read the current game state. |
| `post`, `set_goal` | Write to the adventure log, and set the persisted goal text of the status card (capped at 200 characters). |
| `set_timer`, `list_timers`, `cancel_timer`, `finish`, `escalate` | Schedule, list, or cancel pending wakes (up to 10 timers per guild), finish an instruction, and request a stronger model. |

Some protections run as code in the box and do not wait for the AI: eat food at low HP, and leave combat at lower HP with no food. A job can turn that code off. The low-HP trigger in the orchestrator is independent of the box.

Spend control:

- The orchestrator records the token use and the cost of each model call.
- You set a monthly spend cap and the day of the month on which the count starts again.
- Each day has an allowance for timer and trigger wakes. If a day uses all of its allowance, the bot makes no more of these wakes that day.
- At 100% of the monthly spend cap, the bot takes no new requests and says so.
- Each user has a rate limit for requests (`USER_COOLDOWN_S`).

## 7. Action policy

**Built** (`src/gamelink/policy.ts`, `src/gamelink/proxy.ts`). The policy is an allow list. It passes only the action types that the pinned client supports. A type that is not on the list does not pass.

The policy refuses:

- `interactPlayer` and `spellOnPlayer`, the actions for a direct attack on a player and a direct trade with a player.
- A `say` or `privateMessage` text that starts with `::`. The client sends such a text as a command.
- `clickComponent` and `clickComponentWithOption` with `componentId === 2458` (`LOGOUT_COMPONENT`), and `useInventoryItem` with `interfaceId === 2458`.
- Out-of-range parameters: `wait.ticks` outside integer `1..100`; `scanNearbyLocs`/`scanGroundItems` `radius` outside integer `1..104`; missing or out-of-range `optionIndex` (`1..5` required for `interactNpc`/`interactLoc`/`useInventoryItem`/`interactGroundItem`, optional `1..5` for `clickComponentWithOption`/`useEquipmentItem`, optional `0..65535` for `clickDialogOption`); `locId` outside `0..65535` (`MAX_LOC_ID`) for `interactLoc`/`useItemOnLoc`/`spellOnLoc`; `walkTo` `x`/`z` (when present) outside safe integers; `slot`/`sourceSlot`/`targetSlot` (when present) outside `0..65535`; `spellComponent` (when present on `spellOnNpc`/`spellOnItem`/`spellOnGroundItem`/`spellOnLoc`) outside `0..65535`; `bankDeposit`/`bankWithdraw` `amount` outside `-1` or integer `1..2147483647`; `submitCountDialog` `value` outside signed 32-bit integer `-2147483648..2147483647`; `setTab` `tabIndex` outside integer `0..13`; `togglePrayer` `prayerIndex` outside integer `0..14`; and `searchGE` `query` non-string or longer than `48` characters.
- Every action while the job flag is off.
- `say` and `privateMessage` above 6 messages per minute (`chat_rate`), and all actions above 300 per minute (`action_rate`).
- In addition, `proxy.ts` caps box WebSocket connections (`MAX_BOX_CONNECTIONS = 16`, `MAX_UNAUTHED_CONNECTIONS = 4`) and tracked in-flight actions (`MAX_IN_FLIGHT = 256`), and clamps finite `actionTimeoutMs` to `1_000..60_000` ms.

Stated limits: the policy checks the action type, the structural bounds above, `::` prefix, logout component/interface, and action/chat rates. It does not inspect economic or spatial intent, such as a sale of items at a low price or walking into a dangerous area. [security.md](security.md) lists what the policy cannot refuse, and has the whole security model.

## 8. Discord behaviour

**Built** (`src/discord/`, `src/bot/router.ts`, wired in `src/bot/guild.ts`): the 2-row status card (9 wired buttons, cap `MAX_CARD_BUTTONS = 10`: **Status**, **Skills**, **Inventory**, **Equipment**, **Bank**, **GE**, **Nearby**, **Adventure Log ↗**, **Gallery ↗**), the adventure log thread, the gallery thread (including 3-frame death strips), the posts in the main channel with drawn cards, the daily recap, persisted queue votes, the `[Stop]` button on `Working on` messages, slash commands (`/status`, `/queue`, `/stop`, `/pause`, `/cancel`), operator controls (`pause`/`resume` and `[Cancel]`/`❌`), and the receipt card on the message of each instruction. All text goes through `sanitizeForDiscord` with no pings. The pinned card, the posts with cards, the adventure log, questions and tasks ran live on a real Discord server. The daily recap, the gallery, slash commands, operator controls, and the queue votes have unit tests only.

People interact through plain words, slash commands, reactions, and status-card buttons across the channel, status card, adventure log, gallery, and main posts:

- **Requests.** People talk to the bot in plain words, with or without an @mention, or use `/queue`. A small model decides if a message talks to the bot, and if it is a request, a question or "stop". The bot confirms a request with a reaction. One request runs at a time, and the others wait in a queue with a size limit (`QUEUE_MAX`, plus `DEFAULT_MAX_QUEUED_PER_USER = 2` per user). A request has a time limit and a spend limit. When `DISCORD_CONFIRM_DESTRUCTIVE=1`, requests matching destructive verbs require an interactive button confirmation before queueing. "Stop that" in plain words, `/stop`, or clicking **Stop** on the `Working on` message ends the current request and kills its job.
- **Operator controls.** Members with `DISCORD_OPERATOR_ROLE_ID` (or per-guild `operatorRoleId`, falling back to `ManageGuild`/`Administrator` for allowed members) can pause/resume the guild (`pause`/`resume`, `/pause`, or the **Pause**/**Resume** button in the ephemeral `/status` / **Status** reply) and cancel any waiting instruction (`[Cancel]` buttons, `/cancel`, or `❌`/`✖️` reactions; requesters can also cancel their own waiting rows).
- **Status card.** One pinned message per guild. It shows a frame, the persisted goal, the current step, the HP, the queue (with `👍` vote counts) and the budget. Row 1 provides `[Status] [Skills] [Inventory] [Equipment] [Bank]` and Row 2 provides `[GE] [Nearby] [Adventure Log ↗] [Gallery ↗]`. While an instruction runs, the bot edits it every 15 s.
- **Adventure log.** One thread. Each event is one line, made from a template with no wake. The bot sends each line with no ping.
- **Posts in the main channel.** A level milestone, a death, a receipt when an instruction ends, and a daily recap. A hard limit caps milestone and death posts per hour (`DISCORD_POSTS_PER_HOUR`, while `instruction_done` is recorded for the daily recap without duplicating the instruction reply), and the daily recap is exempt (`exemptCap = true`) and controlled by `DISCORD_RECAP_HOUR_UTC`.
- **Alerts.** Warnings for the operator (unit failures from `rs-alert@.service` and split-mode `/health` anomalies) go to `ALERT_CHANNEL_ID` (falling back to the guild channel if `ALERT_CHANNEL_ID` is unset for `/health` alerts; `rs-alert@.service` never posts to player channels).

Events come from a comparison of state snapshots in the orchestrator, not from the AI: a level-up, a death, an item gain, and a finished instruction.

Rule for all pictures: this repository holds no game art. The bot gets item icons from the game host at run time. The skill icons are the client sprite sheets `staticons` and `staticons2` of the rs-sdk submodule, read from `vendor/` at run time. A font must have an open licence. The cards look like the game interface of 2004: brown stone panels, square corners, orange titles and yellow numbers. The card page uses the system font Arial, else Liberation Sans, and loads no font file.

## 9. Operations

**Built.** `scripts/server-bootstrap.sh` prepares a server ([deploy-server.md](deploy-server.md)), which also documents the systemd units, split mode, firewalls, and root deploy scripts. [running-the-bot.md](running-the-bot.md) covers Discord setup, local runs, channel usage, and bot settings. These units are in `deploy/systemd/` and run live on the server:

- `rs-discord-bot.service` (split mode, with `Delegate=yes` for the job cgroup), or `rs-discord-bot-single.service` (one process).
- `rs-boxd.service`, `rs-boxd.socket`, and `rs-discord-bot-boxd.conf` (optional socket-activated box job launcher so `rs-discord-bot.service` needs no `sudo` and can set `NoNewPrivileges=yes`).
- `rs-gamelink.service` (or per-guild `rs-gamelink@.service` templates with `GAMELINK_GUILD=%i`): gamelink, as `rsgame`.
- `rsbox-egress.service`, `rsbox-egress-watch.service`, `rsbox-egress-watch.timer`, and `ufw-rs-egress.conf`: the egress firewall of the box user (`scripts/server-firewall.sh`).
- `rsgame-egress.service`, `rsgame-egress-refresh.service`, and `rsgame-egress.timer`: the egress firewall of gamelink, with an hourly reload.
- `rs-backup.service` and `rs-backup.timer`: a daily backup of `secrets/`, `data/` and `/etc/rs-gamelink` (`scripts/server-backup.sh`, with optional `age` encryption via `BACKUP_AGE_RECIPIENT`).
- `rs-restore-test.service` and `rs-restore-test.timer`: a weekly automated restore verification (`scripts/server-restore-test.sh`, with optional `BACKUP_AGE_IDENTITY`).
- `rs-revision-check.service` and `rs-revision-check.timer`: a check for a new revision of the game server (`scripts/server-revision-check.sh`).
- `rs-alert@.service`: one warning to `ALERT_CHANNEL_ID` when a unit fails and is still down 5 minutes later (`scripts/server-alert.sh`).

Planned: a separate systemd unit for Chromium, and one box process per account.

Development uses the local stack ([development.md](development.md)).
