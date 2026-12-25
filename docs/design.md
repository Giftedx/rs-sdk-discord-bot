# Design

> **Design document.** All seven core milestones are built ([roadmap.md](roadmap.md) tracks which parts have run live versus in tests only). Subsections marked **Planned** describe post-v1 isolation hardening goals that do not exist yet. See the [player guide](playing-in-discord.md) for commands and the [settings reference](running-the-bot.md#settings-reference) for configuration.

In short:

- One orchestrator connects Discord to the AI. One shared queue decides what runs next.
- The AI writes TypeScript. It runs as a job in the box, as another Unix user. A job gets no password and no API key.
- In split mode, gamelink alone holds the game password. Its proxy checks each action before the game gets it.
- The bot compares the result with the game state. It does not trust the report of the AI.

Jump to: [architecture](#5-architecture) · [agent loop](#6-the-agent-loop) · [action policy](#7-action-policy) · [Discord behaviour](#8-discord-behaviour) · [operations](#9-operations) · [decision records](adr/)

Each section has a mark:

- **Built**: the code and its tests are in this repository. The text uses the present tense.
- **Partly built**: the section says which part exists.
- **Planned**: nothing of it exists yet. The text uses the future tense. It describes the intent, and it can change.

## 1. Intent

**Built.** People in one Discord channel direct an AI in plain words. The AI plays one shared game account on an rs-sdk game server. Each guild gets its own account and its own channel.

Players invent strategies, watch what happens and change their minds together. A player can give a broad goal or specify a method, limits and when to stop. The AI chooses the details the player leaves open. It can write new TypeScript scripts, reuse saved ones, keep notes, set timers, look up game facts and recover from a stuck state.

For example, “Can we get through that door?” invites an answer. “Try the door once and stop” lets the AI try once. “Find a way in” leaves the route open. The channel should see what the AI tried, what changed and who needs to act next.

The operator is the person who runs a deployment. The operator needs the agreement of the person who runs the game server. See "Be a good guest on the demo world" in the [README](../README.md).

## 2. Terms

All project documents use the canonical vocabulary in [GLOSSARY.md](../GLOSSARY.md).

## 3. Goals, non-goals and anti-goals

**Built.**

Goals:

1. A user talks to the bot in plain words in its channel, or uses guild-scoped slash commands (`/help`, `/status`, `/story`, `/goal`, `/queue`, `/stop`, `/pause`, `/cancel`). The AI acts on a request in the game.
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
- Shared scripts between guilds.

Limits of the game state, and what the bot does about them:

- The game state names no quests. The game tab reads the quest list and the quest journal of the client (section 5.2).
- The game state holds no Slayer task. The bot reads it from the words of a Slayer Master or the enchanted gem, and from the server message of the last kill (`src/events/slayer.ts`). It saves the last known task for the context block and the status reply. It cannot count the kills between two of those texts.

Anti-goals. These results are failures, even if the bot works:

- Text from Discord or from game chat becomes code that runs outside the box.
- The Discord token or the API key is readable from the box.
- The bot spends API credit when nobody gave an instruction and no script needs help.
- The bot posts so often that the main channel is unusable.
- The account attacks other players or floods game chat.
- Chromium runs without its own sandbox on a server that also runs AI-written code.

## 4. What the design relies on in rs-sdk

These facts come from the [Giftedx fork of rs-sdk](https://github.com/Giftedx/rs-sdk/tree/871cca19a474bb0fafa6e6dbcec760489d99d5cf) at commit `871cca1`. The fork carries MaxBittker's game content and local SDK changes. The action policy test in `src/gamelink/policy.test.ts` compares the allowed action types with the client source.

- The SDK never talks to the game server directly. A game client logs in and registers with the gateway under the account name. The SDK opens a second connection to the gateway with the name and the password.
- One account allows one `control` connection. A new one removes the old one (`server/gateway/gateway.ts`).
- An authenticated call for an unknown account name creates that account.
- The client and the engine refuse a password longer than 20 characters (`server/webclient/src/client/Client.ts`, "Password must be 1-20 characters.").
- The client draws on a 2D canvas with the ID `canvas`, 765 by 503 pixels. The game view is 512 by 334 at (4,4). The game tab checks the ID and the size of the canvas of the page that it loaded (`selfCheck`).
- The bot page has a function that posts a screenshot to the game host (`server/engine/view/bot.ejs`); `game-tab.ts` logs in through `gameClient.autoLogin()` rather than the interactive forms, so it does not write the password to `localStorage`.
- The client has a 10-minute idle logout. The server ignores it while `NODE_DEBUG` is on (see [measurements.md](measurements.md)).
- `ingame` is true before the map loads. The map is ready at `sceneState === 2` (`Client.ts`, lines 4332 and 7782).
- The rs-sdk README says that the demo world has no guarantee of uptime or of saved progress.

## 5. Architecture

**Built.** One server runs three kinds of process, each as its own Unix user under systemd, in split mode: the orchestrator (`src/bot/main.ts`, user `rsbot`), gamelink (`src/gamelink/main.ts`, user `rsgame`) and the jobs of the box (user `rsbox`). The orchestrator talks to gamelink over a Unix socket with a bearer token (`src/gamelink/service.ts`, `src/gamelink/client.ts`). Without `GAMELINK_SOCKET`, the orchestrator runs the game parts in its own process.

```mermaid
flowchart TB
    D["Discord channel"] <--> O["Orchestrator<br/>user rsbot<br/>holds the Discord token and API key"]
    C["Claude API"] <--> O
    O -- "starts a job" --> B["Box<br/>user rsbox<br/>runs AI-written TypeScript<br/>holds no password or API key"]
    O -- "Unix socket with a token" --> G["Gamelink<br/>user rsgame<br/>proxy and headless Chromium<br/>holds the game password"]
    B -- "actions, one loopback port" --> G
    G <--> S["rs-sdk game server<br/>and gateway"]
```

Who holds which secret, in split mode:

| Secret | Holder | Never visible to |
|---|---|---|
| Discord token | orchestrator | gamelink, box |
| API key | orchestrator | gamelink, box |
| Game password | gamelink | box |

[security.md](security.md) says how much of this separation exists today.

### 5.1 Orchestrator

**Built** (`src/bot/main.ts`, `src/bot/guild.ts`, `src/orchestrator/`). One process serves all guilds of `GUILDS_FILE`, or one guild from the single-guild settings. It runs under Bun, with discord.js. The database (`src/orchestrator/db.ts`, bun:sqlite, `DATA_DIR/bot.sqlite`, migrations on `PRAGMA user_version`) holds the queue with recovery after a restart, persisted per-guild goal (`guild_state.goal`, and its structured part in `guild_state.goal_spec`), persisted queue votes (`queue_votes`), saved-script run telemetry (`script_stats`), the item ledger and the finished quests (both added by schema version 12, with `item_ledger.region_x` as the 8x8-tile region of a gain), the spend of each model call with its guild and instruction, the events, state snapshots (while the account is in the game: one row when the compact state changes, at most one per 30 s, and at least one per 10 minutes, so a reader takes the newest row before a time as the state at that time), and the timers (up to 10 pending timers per guild). The bot opens the database with `PRAGMA secure_delete=ON`, so a delete overwrites the removed rows in the file. Background maintenance (at the first tick, then hourly) prunes snapshots older than 7 days, `item_gain` events older than 24 hours, other events older than 14 days, finished instructions and spend older than 90 days (the newest review row of each guild stays), and item ledger rows with no gain in 90 days. A guild that is no longer configured (removed from `GUILDS_FILE` or renamed: the guild key is its name; the single-guild settings use the name `main`) has its waiting and running instructions stopped at the first prune, and all its rows (instructions, queue votes, timers, goal and pause state, `seen` values, script stats, item ledger and finished quests) deleted 90 days after the bot first ran without it (`guild_state.unconfigured_since`, added by schema version 10). If it comes back before then, it keeps everything but the stopped queue; a detached guild is still configured and keeps its data. A build whose schema is older than the database refuses to open it, so a rollback needs a backup from before the upgrade. [security.md](security.md#stored-discord-data-and-retention) lists the Discord data in the database and how long it stays. One bot runs per `DATA_DIR`: the bot takes `DATA_DIR/bot.lock` before it opens the database, and a second bot on the same `DATA_DIR` exits with code 2. Events come from a comparison of compact state snapshots (`src/events/compact.ts`, `src/events/diff.ts`). Guilds that share a box user run one job at a time.

The orchestrator:

- Holds the Discord token and the API key.
- Receives each request and puts it in the queue of that guild (with `QUEUE_MAX` total waiting cap and `DEFAULT_MAX_QUEUED_PER_USER = 2` per user).
- Runs the agent loop (section 6).
- Owns the notes, the saved scripts and the database.
- Starts each job through the job runner of the guild (`src/box/job-runner.ts`), as `BOX_USER` through `sudo` (or over `BOXD_SOCKET` via `rs-boxd`), and reads the result line. It runs one job at a time per guild. At the start it runs Bun once as each box user, with the command of a job (`probeBoxUser()`). When that fails for every guild, the start is refused.
- To end a job, sends SIGTERM to it. If the job does not end within a short grace time, it sends SIGKILL and kills every process of the box user (or triggers atomic `cgroup.kill` on the job's sub-cgroup).
- Turns the job flag of the proxy on at the start of each job and off at its end, receiving the rotated `bootToken` directly on `POST /guilds/:name/job`.
- Reads the state of the game and makes events from it.
- Cleans all text before the text goes to Discord (`src/shared/sanitize.ts`). It caps the length, breaks all mentions, and removes exact matches of its own secrets.
- Treats all text from the box and from the game as untrusted data.

### 5.2 Gamelink

In split mode, one gamelink process (`src/gamelink/main.ts`, user `rsgame`) serves all accounts on the server (or one guild when `GAMELINK_GUILD` is set, e.g. `rs-gamelink@.service`). Without `GAMELINK_SOCKET`, the same code runs in the bot process.

**Game tab. Built** as a module (`src/gamelink/game-tab.ts`):

- It launches headless Chromium with the Chromium sandbox on. It never uses `--no-sandbox`, and it refuses to launch while `PUPPETEER_DANGEROUS_NO_SANDBOX` holds a value (puppeteer would turn the sandbox off).
- It opens the bot page with `?bot=<account>&fps=<fps>&minimal` and submits credentials through `window.gameClient.autoLogin()` in `page.evaluate`. The configuration refuses a client frame rate below 10.
- The password never appears in the URL query or on a command line. Navigation and login errors name the bot page by its origin and path only (no userinfo, query or fragment).
- It reads `gameClient.ingame` and `gameClient.sceneState === 2` (`inGame()`), reloads the page (`reload()`, recreating a closed/crashed page), and resets the idle timer of the client (`keepAlive()`).
- It blocks `POST /api/screenshot`.

**Built:** the supervisor (`src/gamelink/supervisor.ts`) reloads a tab that left the game and keeps an idle account logged in. Use this only on a game server that you run, or with the agreement of the person who runs it. Gamelink logs the account out before it closes a tab. In split mode, `rsgame-egress.service` limits the outbound network of `rsgame` to DNS (UDP/TCP 53 to `/etc/resolv.conf` resolvers, including loopback resolvers like `127.0.0.53`), `ESTABLISHED,RELATED` replies, and the game host on TCP 443 and 7443; arbitrary NEW loopback connections are rejected. At boot, if the game host does not resolve yet, `rsgame-egress.service` keeps the DNS-only rules (fail closed) and looks the host up again for up to 10 minutes; the gamelink units start after it. The browser profile is in a new directory on `/dev/shm` (requiring at least 256 MB free) that the bot removes at the end (`src/gamelink/browser-profile.ts`). The browser environment is an allow list. One browser holds the game tabs of all guilds (unless split into per-guild `rs-gamelink@.service` units). Each `rs-gamelink@<guild>` instance requires its guild's `gamelinkSocket` in `GUILDS_FILE` to equal its `GAMELINK_SOCKET` (`/run/rs-gamelink/<guild>.sock`), and the all-guild `rs-gamelink.service` refuses a `GUILDS_FILE` that gives any guild its own `gamelinkSocket`: both exit with code 2, which systemd does not restart. So per-guild mode means one instance for every guild.

**Game tab. Planned:** Chromium will run as its own systemd unit, with its profile on a memory file system. Gamelink will attach to it, so a restart of gamelink will not log the account out.

**Picture rig. Built.** `frame('view')` returns the game view at 2 times the size with sharp pixels, 1024 by 668. `frame('full')` returns the complete canvas, 765 by 503. The rig copies the canvas to a second canvas and never draws on the game canvas. The frame store (`src/gamelink/frame-store.ts`) defaults to `keep = 12` frames, and `src/gamelink/link.ts` passes `keep: 3`: while an instruction runs and the tab is in the game, it stores one `view` frame every 5 seconds and keeps the last 3. The `look` tool and the status card use the newest stored frame. A gallery post attaches a current frame (for a death, the frame of the death moment) plus up to 2 recent frames that the bot read during the current instruction; the bot clears those at the end of each instruction and while idle, in one-process and split mode alike, so a death while idle posts the death frame alone.

**Card tab. Built** (`src/gamelink/card-tab.ts`, `src/cards/`). A second tab draws all 19 card kinds (`story`, `board`, `level_up`, `death`, `instruction_receipt`, `daily_recap`, `live_status`, `xp_chart`, `equipment`, `inventory`, `bank`, `skills`, `ge`, `shop`, `prayer`, `nearby`, `trade`, `quests`, `dialogue`) from templates and data. A question about the account gets the card that its words ask for (`src/bot/info-cards.ts`): for example "bank" gets the bank card. The bank, the exchange, a shop and a trade are in the game state only while their window is open, so the bot keeps the last one of each that it saw in the `seen` table. It writes text with `textContent` only, because item names and player names are untrusted. The card page loads nothing from the network. Item icons come from the sprite route of the game host (`/sprite/item/{id}.png`). The bot fetches them, checks that each one is a PNG of at most 64 KB, keeps them in memory, and gives them to the page as `data:` URLs. The skill icons are the `staticons` sprite sheets of the rs-sdk content (`src/cards/skill-icons.ts`). The card page cuts one icon per skill out of them. Six worker-based pipelines in `src/cards/` render 3D models, animations, and maps outside the card tab: chathead (`chathead-worker.ts`), outfit (`outfit-worker.ts`), dialogue animation (`dialogue-worker.ts`), NPC portraits (`npc-portraits-worker.ts`), quest art (`quest-art-worker.ts`), and route map (`route-map-worker.ts`). The receipt card also shows the game view (512 by 334), so the Done message of an instruction carries one picture (or references `'latest'` in split mode). The bot sends the frame with the card request. A frame larger than 700,000 bytes goes to Discord as its own picture, because the request limit is 1 MB. Before each draw, the card tab moves its page to the front of the browser. The game tab works behind it: the client has no `requestAnimationFrame` loop, and the wait for the client polls every `CLIENT_POLL_MS`. The game tab opens a new page when it starts and each time it parks, and that page takes the front. On Linux, Chromium makes no new picture for a page that is not at the front, so a screenshot of that page never returns. If a draw does not finish in `DEFAULT_CARD_DRAW_TIMEOUT_MS`, the card tab closes its page with the CDP command `Page.close` and opens a new page. puppeteer holds one lock for the whole browser during `page.screenshot()`, and `page.close()` and `browser.newPage()` wait for that lock. `Page.close` does not wait for it. `card-tab.ts` `close()` also uses CDP `Page.close` during an active draw, and `game-tab.ts` `reload()` uses it when a frozen renderer times out.

**Proxy. Built** (`src/gamelink/proxy.ts`). Each guild has its own proxy:

- The proxy holds one `control` connection to the gateway and adds the real password there.
- The proxy listens on one loopback port. It accepts a connection from the box with the boot token (capped at `MAX_BOX_CONNECTIONS = 16`, `MAX_UNAUTHED_CONNECTIONS = 4`, `MAX_IN_FLIGHT = 256`), and answers the `sdk_connect` of the box itself. At the unauthenticated cap, a new connection closes the oldest idle unauthenticated one, or gets HTTP 429 while none has finished opening; the total cap answers HTTP 429.
- The boot token rotates on proxy start and after every job (`rotateBootToken()`).
- A restart of the box causes no new login and no new `control` connection. A box that authenticates before the gateway connection is ready waits: the proxy holds its `sdk_connected` until the gateway is ready (the SDK waits up to 30 s for it).
- The proxy relays state messages to the box and actions to the gateway, clamping `actionTimeoutMs` to `1_000..60_000` ms and synthesizing an `actionId` when absent (`rebuildAction()`).
- The proxy checks each action against the action policy (section 7).
- When the gateway or the game client drops, the proxy answers each action in flight with `reason: "disconnected"` at once. The action may or may not have run, so a job reads the state before it tries again.
- If the job flag is off, the proxy refuses every action from the box. The job runner turns the flag on at the start of each job and off at its end. The proxy does not turn the flag off when the box disconnects: the SDK reconnects during a job.
- The proxy gives each state message to a callback. This copy is the state tap. After the `sdk_connected` of a handshake, the gateway replays its last state message, which can be minutes old: the tap dates the first state message after each `sdk_connected`, normally that replay, by the gateway's `stateReceivedAt` (clamped to now), and every later one by the local clock. When no replay comes, that first state message is a live one and still takes the gateway's time. That happens, for example, after the `sdk_connected` that the gateway sends each time a game tab connects (its first connect after the proxy connected, or a reconnect), after the `sdk_connected` of a handshake while the gateway holds no state message for the account yet, or when the gateway skips the replay under network pressure.

**Bank items and dialogue lines. Built** (`createBankMemory()` in `src/gamelink/link.ts`, `src/gamelink/game-tab.ts`). The client sends the bank items only while the bank is open, and it cuts each line of an open dialogue to 50 characters. A state with a closed bank carries the items that the bank last had. The tab gives each dialogue line in full, up to 500 characters.

**Quest list and journal. Built** (`src/gamelink/game-tab.ts`, `src/shared/quest-log.ts`). The state of the game has no quest names. The tab reads them from the components of the client: the quest list (638) gives each name and its colour (red: not started, yellow: started, green: finished), and the journal page (8134) gives the steps, with finished steps struck out. Reading the list touches nothing. Reading a page clicks the quest, copies the lines and closes the page. The tab opens no page while a window or a dialogue is open. Gamelink opens none while a job runs, and a job or a logout waits until the page is closed.

**Local interface. Built** (`src/gamelink/service.ts`, `src/gamelink/client.ts`). In split mode, gamelink serves HTTP and JSON on a Unix socket (`GET /health`, `GET /events` SSE stream with 15 s keepalives, and `/guilds/:name/{status,state,frame,portrait,outfit,quests,journal,chathead,frames/start,frames/stop,job,card,idle,logout,login}`). Every request must carry the bearer token. `POST /guilds/:name/job` returns `{ ok: true, bootToken }` directly, and `client.ts` protects that boot token against stale `poll()` overwrites (`bootTokenSetSeq` / `jobOpsInFlight`). `client.ts` subscribes to `GET /events` (falling back to polling on error) with connect and idle watchdogs and jittered backoff so state/status changes wake `guild.ts` immediately. `service.ts` evicts SSE clients that stall past `MAX_SKIPPED_SSE_KEEPALIVES` keepalives. The bot also polls `GET /health` every 60 s. Per socket, `pollHealth()` checks `browser.connected === false`, a rise of gamelink `authFailures`, `/dev/shm` >80%, and browser PSS >2048 MB or (>1024 MB and >2x previous). Per guild, it checks a rise of `cardErrors`, of `proxyAuthFailures` and of the proxy slot counters (`proxyConnectionsRefused`, `proxyConnectionsEvicted`, `proxyHandshakeTimeouts`), and shows them in the health summary. Per-guild `tick()` checks add `login_refused` and a gateway disconnect of more than 5 min. Socket alerts go to `ALERT_CHANNEL_ID` only (without it, they reach the log only); guild alerts go to `ALERT_CHANNEL_ID`, or to the guild channel when it is unset. Each alert is deduplicated for 30 min from the moment Discord accepts the post. A failed post is logged (`alert not posted to Discord`) and tried again at the next health poll, and an alert on a rising counter compares the new value with the last one that went out (or was deduplicated). The bot ignores the counters of a guild that it does not serve, a detached one included, and logs that once. [security.md](security.md) lists the known gaps of the proxy.

### 5.3 Box

**Partly built.** The job runner (`src/box/job-runner.ts`) runs each job as `BOX_USER` through `sudo` (or without `sudo` via socket-activated `rs-boxd` at `BOXD_SOCKET`), with static TypeScript syntax and preflight checks (`validateJobCode()` in `src/box/preflight.ts`), safe walking helpers (`src/box/helpers.ts`), and the built-in protections (`src/box/protections.ts`) at the top of each job: at HP 40% or less the job eats the food that heals most; at 25% or less with no food it runs 10 tiles away from the attacker, at most once every 4 s. `protections.off()` turns them off. With `Delegate=yes`, the bot creates a shared `jobs` cgroup plus per-guild and per-job sub-cgroups (`src/box/cgroup.ts`) with memory, process, and CPU limits, entering the cgroup and setting `ulimit -f 65536` in a `/bin/sh` wrapper before `exec`ing `sudo` (failing closed with `exit 125` if cgroup entry fails, and reaping via async `cgroup.kill` polling in `cgroup.ts` and `supervise.ts`). Without a cgroup, `sudo` starts the same kind of `/bin/sh` wrapper as the box user, so a job still gets `ulimit -f 65536`. Both `rs-boxd` and `job-runner.ts` (`runViaBoxd` and `prewarmCache`) support `--preload` (`src/box/collision-lazy.ts`). With `rs-boxd`, the bot sends its `JOB_*` limits with each job when it has its own delegated cgroup, and `rs-boxd` clamps them to its own `JOB_*` values: a ceiling that the bot can only lower. A job with no limits from the bot gets the values of `rs-boxd`. `scripts/server-firewall.sh` limits the network of the box user to the proxy ports; with `BOX_PORT_MAP`, each box user reaches only the proxy port of its own guild. Starter seed scripts in `seed/` (`src/agent/seed.ts`) go into the saved scripts of each guild at the start. Known SDK issue on the local stack: `bot.mineRock` can return "rejected" while the mining goes on; `mine-and-bank` waits for the ore.

Each job runs Bun with the rs-sdk `sdk/` code, and its gateway URL points at the proxy. A job holds no secret and does not have the game password. `scripts/box-standin.ts` stands in for a job in the measurement scripts.

Planned:

- One small writable scratch directory per box, which a restart empties.
- Read-only mounts: the saved scripts, the knowledge pack and the seed scripts.
- No view of the processes of other users.
- No way to create user namespaces.

## 6. The agent loop

**Built** (`src/agent/loop.ts`, `src/orchestrator/wakes.ts`, `src/orchestrator/budget.ts`): the wake rules below, the hourly wake limits, the daily allowance, and the tools `set_timer`, `post`, `set_goal`, `escalate`, `notes_search` and `diary_append`. Before each wake the AI gets a short context block: the personality, the last diary lines, the task notes, the goal, the queue, the tab status, HP, position, inventory and the finished quests. When a restart cut the request, the block also says that a part of it may be done: the AI must look first and do only the rest. One instruction stops at `AI_MAX_INSTRUCTION_MIN` (`time_cap`). An urgent trigger wake (a death or low HP) and the daily review wake start on `ESCALATION_MODEL`; other wakes start on `AI_MODEL`. Each guild has an equal share of the cap. The daily allowance is the cap that is left divided by the days left in the period that `SPEND_RESET_DAY` starts. At 80% of the share or the cap, the main loop runs on `SMALL_MODEL` with no escalation. The trigger state and the wake counts are in memory.

The AI does not run all day. A wake is one queued pass of the agent loop. The orchestrator queues a wake only for one of these (the wake kinds of `src/shared/runtime.ts`):

- An instruction from a Discord user (`instruction`).
- A timer that the AI set for itself fires (`timer`).
- An urgent trigger (`trigger_urgent`): a death, or HP below 30% (it arms again at 40%). It runs before every other waiting row.
- A full inventory while no job runs (`trigger`).
- The daily notes review at `NOTES_REVIEW_HOUR_UTC` (`review`).
- The next step of an instruction that the AI finished with status "more" (`continue`). It runs after every waiting instruction, and before an autopilot run.
- The next run of an autopilot (`autopilot`). This wake makes no model call. It runs after every waiting instruction, continuation, timer and review.

The agent loop waits for each job, reads its result and calls the model again. A wake ends on `finish`, no tool calls, a limit or a stop. Death or low HP during combat stops the job so the loop can read the new state.

The idle watchdog checks for activity or movement beyond four tiles during `WATCHDOG_MINUTES`.
A separate route check samples moves at least three seconds apart. It looks for three returns to previous tiles within a 12-tile span.
It stops the job once the trail includes at least seven samples over at least 60 seconds.
XP, items, equipment, floor changes, interface activity and damage to the player reset the trail.
The agent receives the sampled tiles. Other players hitting NPCs do not count as progress.

Timer, full-inventory and review wakes share a limit of 6 per hour and guild. Death and low-HP wakes have their own limit of 6 per hour, so a chain of timers cannot use it up: up to 12 wakes per hour and guild in all. No timer, trigger or review wake is queued while the guild is paused, after the daily allowance is used, or at the monthly cap.

The orchestrator reads the triggers from the game state. It does not trust the output of the box for them. If the queue is empty, the account waits and the bot spends nothing.

The text of a trigger, review or autopilot wake starts with one line for the players, for example “Our backpack is full. I make room.” The channel shows only that line (`rowDisplayText()` in `src/bot/work-message.ts`), and the rest is for the AI. A timer shows the first line of the note that the AI wrote.

Goals and the autopilot (`src/shared/goal.ts`, `runAutopilot` in `src/bot/executor.ts`):

- A goal is the text of `set_goal`. It can also have a metric, a key and a target: `skill_level`, `skill_xp`, `item_count` (inventory plus the last seen bank), `coins` (inventory plus bank) or `quests` (quests finished since the goal was set). The bot stores the structured part as JSON in `guild_state.goal_spec` (schema version 11).
- When a structured goal is set, the bot stores the measured value as the baseline, with the time. A skill level goal measures in XP. The progress is the current value against the target. The ETA uses the rate since the baseline.
- The bank count comes from the `seen` row of the bank. The bot updates that row only while the bank window is open. So an item count can be old until the next bank visit.
- The wake context starts with the goal line, for example `Goal: 500 cooked sharks — 340/500 (68%), autopilot shark-combo run 7, ETA ~2h.` The status card shows a progress bar. `/goal` shows the goal, the bar and the autopilot state.
- The wake context also has the last player instruction (or continuation) and its outcome (`Last instruction: "..." → ...`). For an explicit resume, the context uses the selected step and its outcome. The router resolves the target before the model runs.
- An autopilot repeats one saved script toward the goal. The AI writes and chooses the script. The orchestrator only repeats it and measures. One run is one job on the normal job path: the same box, lock, watchdog, telemetry and Stop button. No model call is made.
- The poller queues an `autopilot` wake only when no row waits, no timer is due, no job runs and the guild is not paused or at the monthly cap. It waits while the game tab starts or reloads. After an idle logout, the queued run logs the account in. The daily allowance does not hold it back, because a run costs no model spend. A full inventory between runs starts no trigger wake: the script handles the inventory.
- The autopilot ends when the target is met (the bot can announce it in the main channel outside the hourly cap), after 2 failed runs in a row (`time_cap`-aborted runs count as failures), after `max_hours` (default 12, at most 24), at the monthly cap, after a safety stop (a death, or low HP that stops the job), or on a stop. A stop ends autopilot during a run or while idle. If a player instruction runs between repeats, a stop can end only that instruction. A pause, `/goal clear:true` or removal of a waiting autopilot row ends autopilot. It does not start again by itself.
- Each successful run must advance the target. For a level goal, XP in the target skill counts between levels. Unrelated gains and missing readings cannot establish progress.
- After 2 failed runs in a row, the bot queues one `trigger` wake. Its text has the trimmed output of the last run, so the AI can fix the script. A safety stop also queues one `trigger` wake. Its text tells the AI to make the account safe before it sets the autopilot again.
- A chain of runs edits one message in the channel. A run does not post a new message.
- The `quests` metric counts the quests finished since the goal was set: the `quest` events (the server message "Quest complete!", `src/events/quest.ts`) with a time at or after the start of the goal. It needs no key and no game state. The guild gives the count to `src/shared/goal.ts` through `GoalCounters`, so `src/shared/` does not read the database. The events stay for 14 days, so a quests goal older than that counts too few. No script repeats a quest, so a quests goal normally has no autopilot: continue mode drives it.

Continue mode (`src/shared/continuation.ts`, `queueContinuation` in `src/bot/executor.ts`):

- `finish` requires a summary and a status. Use `done` for a verified request, `more` for another autonomous step, `blocked` for a missing choice, `unsuccessful` for a failed attempt and `unverified` for missing evidence. A plain answer gets a Reply receipt. Queue status `done` records that the wake ended. A reply or a zero exit code cannot prove a goal.
- The loop requires a prior tool response before it accepts a player's `done`. A player's `more` needs a previous job with output or observed progress.
- Code decides what is proven, not the model. `judgeRequest()` (`src/bot/request-outcome.ts`) looks for each step of a request in the game facts. `src/bot/request-words.ts` finds the steps in the words of the player. A rule must know each word of a step: a number, an action or a condition that no rule knows keeps the step `unverified`. A place that the map does not have, or a manner that looks like one ("at the old farm", "in full rune"), gets a grey line on the receipt, as a limit does. The result stays `done`, without the seal. A "done" of the AI falls when a step is missing. An `unverified` becomes `done` when the game shows every step and the request sets no limit. The findings go on the receipt (`proof`).
- `src/bot/deeds.ts` watches every state during a request for facts that the end state cannot show: the places on the way, the NPCs that spoke and the NPCs that fell in the fights of the account. `src/events/speech.ts` also reads the page of speech that is still open, because the history of the client gets a page later.
- The executor checks a proposed completion before it saves the result. It uses the same outcome for the receipt and the channel. The route tool verifies exact tiles. The executor checks simple targets against skill levels, gains, bank readings, coin and item balances, or quest alerts. For "go to the bank" the account must end within 10 tiles of a bank that fits the name. For "bank everything" the bank must hold more and the backpack must be empty. A step that is not the last one is judged at the time when it ended: for a deposit the bot uses what stayed in the backpack at the bank (`deposits` in `observeBank()`), and for a withdrawal the lower bank count is enough. When two steps move the same item both ways, a low bank count gives `unverified` and not `unsuccessful`. A count proves one step only: "kill 5 cows, bank everything, then kill 5 more cows" needs 10. "Them" and "everything" after a gathering step must include what that step brought. The words around a count are a part of the request too: "from the bank" needs a lower bank count, "go fishing for lobsters" needs the lobsters, "cook them" must leave no raw ones in the backpack, "burn the oak logs" needs fewer oak logs and not only XP, "until the bag is full" needs a full backpack, and for "in Varrock" the account must have been within 64 tiles of Varrock. The bot does not check a time ("for an hour", "by tonight"), so such a request stays `unverified`. New items prove "chop", "mine", "catch" or "cook" only together with new XP in that skill, and "buy" only together with coins that went out. A price limit is compared with the cost of the whole request, so only a request for one purchase can fail on it. For money the coins in the backpack and in the bank must have grown: coins that the work spent again, or took out of the bank, are no income. For a Slayer task only the words of the game count, and each step needs its own. For a quest with a name the quest list of the game decides. For quest counts it includes only alerts from this request and its continuations. For gathered and banked items it adds up the steps of the request. It keeps those counts in memory, so a restart between steps can make the count too low. The result is then `unverified`. A single attempt can end at a locked door. A request to enter needs evidence of entry. Open-ended work can produce an **Unverified** receipt with the agent's report.
- Receipts compare held items at the start and end of the step. Separate bank rows compare the first and last open bank readings in that step. Earlier cached stock cannot prove a deposit.
- Schema version 13 adds `request_results.receipt_id` for reply matching and `script_effects.samples` for comparable runs. Back up the database before upgrading.
- The executor commits the ended row, request outcome and any continuation together. It links the delivered receipt to the result. A manual resume starts a new instruction with fresh admission and spending checks. A bare `continue` means the last result of the same player. A reply can select a specific result of that player. The **Continue**, **Do it again**, **Try again** and **Answer** buttons under a result work for every allowed player, once, for 24 hours (`db.resumeTarget()`). An **Unverified** result says **Do it again**, because the press sends the whole request again and the work can already be done.
- When an instruction, or a continuation of one, ends with `finish` and status `more`, the executor queues one `continue` row for the same request. The row keeps the requester name and Discord user ID. Its text holds the chain: `Continue request #<id> (step <n> of <max>): <request>` and, on the final line, `Last step: <summary>`. Preserve line breaks and limits in the request. At execution, recover the original text from the finished root in the same guild for the same player, including for older clipped rows. If that fails, ask for the full instruction. Retain the chain and its spend while it is active. The text holds no spend. The status card, the `Working on` header, the receipt and the `Last instruction` line of a wake show only the request and the step (`<request> (step <n> of <max>)`). The spend of a request comes from the database: `db.requestSpend()` adds the `spend` rows of the player instruction and of each `continue` row of the guild whose text starts with `Continue request #<id> ` (a plain `substr()` compare, so no character acts as a wildcard). It reads the `spend` table, not `instructions.usd`, so a step that a restart cut short still counts. The continuation wake gives the AI the request as a Discord instruction and the last summary as data.
- The first step uses `AI_MAX_INSTRUCTION_USD` (default $2). The continuation threshold does not limit that step. The loop checks spend between model calls, so the last call can exceed the limit.
- The chain stops after `AI_CONTINUE_MAX_STEPS` continuations (default 6; 0 turns continue mode off), when the instruction and its continuations together left less than $0.10 of `AI_CONTINUE_MAX_USD` (default 1.50), on a pause, or at the monthly cap. A continuation also has a spend limit of the rest of that dollar limit (at most `AI_MAX_INSTRUCTION_USD`). A finish with `done` or `blocked`, an end at any other cap, and a stop of a step end the chain. A stop (`stop`, `/stop`), a pause and the monthly cap also stop a waiting continuation, and the requester or an operator can remove one from the queue. A stop that arrives as a step ends also stops the next step of that request. The **Stop** button of a step that already ended stops the waiting next step of its request and no other work.
- Players go first: a continuation waits behind every waiting instruction, like a timer.
- Each step gets a **Working on** message and a receipt. A finished step can still leave work on the request. The executor reports **Continuing** after it queues another step, **Unfinished** when it cannot queue one, or **Needs your input** when the AI asks the channel to decide. The receipt, drawn card, status and Adventure Log use that same decision. A blocked step keeps the question in the message.
- A **Continuing** result names the next step and has a **Stop** button. Both follow the queue (`src/bot/next-steps.ts`). When the step starts, the button goes away and the result says that the request goes on below. When the step is cancelled, the result says why and offers **Continue**.

The end of a request (`src/bot/executor.ts`, `src/bot/work-message.ts`):

- A request that starts ends with a result in the channel, also when the process ends first. The database gets the result first, Discord second.
- The bot keeps the ID of the **Working on** message in `seen` (key `working`) until that message shows the result. A stop, the next start and the start of the next request bring a kept message in line with its row. An error of Discord is only logged, and the ID stays for the next try. A result of the last day that no message shows gets a new message at the next start, or when Discord takes the message of the next request.
- A clean stop puts the request back in the queue, and its message says **Restarting**. A result that is saved while the bot stops arrives as text: the stop waits for no picture. After the start the old message says **Restarted**, and the request runs again under a new message.
- After a crash, the next start brings the old message up to date in the same way. The third crash during the same request ends it (`MAX_RESTARTS` in `src/orchestrator/db.ts`), and the start posts its result as a new message with **Continue**.
- When the disk is full, the end of a request cannot be saved, and its row still says that it runs. No row can run while the executor runs none, so each tick ends such a row before it starts another one.
- The result names the member who stopped the request, when the bot knows a name that people can see.

A long instruction runs as a saved script in a job. While a job runs, the loop makes no model call: the AI is called again only when the job ends or the orchestrator stops it. This is the main control on cost.

Preserved thinking: the loop keeps the thinking blocks of the model in the history. Every turn sends the same system prompt and the same `tools`; on the final turn of the turn cap, which the budget warning announces, the loop runs only `notes_write`, `diary_append` and `finish`. An edit of earlier turns removes every thinking and redacted thinking block in the same step, because a history without thinking blocks stays valid, and the edit restarts the prompt cache of the messages. Four things edit the history: frames from `look` above 2 (pruned to 1, so that an edit comes once every other look), text above 60,000 characters (and after such an edit only when the text grew 50,000 characters above what it left), one compaction after a context-limit error, and model escalation (`escalate` or auto-escalation after 3 identical failures), which strips thinking blocks. Daily `review` wakes use 5-minute ephemeral cache control (`{ type: 'ephemeral' }`) instead of the 1-hour TTL used by other wakes, and `walk_route` and `run_steps` keep static tool descriptions while the active plan moves into the prompt. A model call has a limit of 5 minutes per turn (`TURN_TIMEOUT_MS` in `src/bot/executor.ts`): a call that runs out is logged with its approximate input size (it leaves no spend row) and tried once more, and a second time-out ends the instruction with "The AI request timed out. Please try again."

Tools of the AI:

| Tool | Effect |
|---|---|
| `run_code`, `run_script` | Start a job in the box, from new code or from a saved script. |
| `shop_order` | For a standalone shopping request, the model proposes the full order in the player’s words. Game data supplies the closest matching ground-floor NPC, stock, item IDs and worst-case prices. A fresh model call compares the resolved order with the original request before travel. This is a second interpretation and can still make mistakes. The same step checks verify the seller, live stock for the whole basket, inventory space, price limits, exact quantities and coin changes. The shop closes unless requested otherwise. Unsupported or uncertain orders stop without approval. Stock can change during a purchase, so a partial order can fail verification after coins change hands. |
| `run_steps` | The player’s words fix up to eight actions. Supported sequences cover walking, banking, equipment, leatherwork, gem cutting, NPC dialogue and shop visits. A shop approach requires the interior destination and a reachable NPC. Purchases at the Fancy Clothes Store, Dommik and the Gem trader check the seller, stock, total price limit, each item and coin change, and shop closure. Each crafted item requires the right inputs, output and Crafting XP gain. Dialogue requires the named speaker, any quoted choices in order, an NPC response and closure. This verifies the conversation only. Quest completion still needs separate evidence. The model can select the sequence or decline it. After each action the orchestrator checks fresh game state, including both sides of item transfers, and stops at the first unverified step. A round trip can succeed even when the final totals match the starting totals. |
| `walk_route` | Checks exact waypoints in order, including via points and return legs. The box walks one adjacent tile at a time because the client sets the run flag on every move. For the east Varrock gate search, a fixed job opens the gate once from the west, advances only the two expected Guard pages and checks the crossing. The orchestrator checks each position, floor and life before proceeding. Unrecognized follow-up tasks stay in the agent loop. Explicit no-running instructions keep ordinary movement jobs disabled. |
| `save_script`, `edit_script`, `restore_script`, `list_scripts`, `read_script`, `delete_script`, `archive_script` | Manage, patch, restore and archive saved scripts. |
| `mark_reviewed` | Review wakes only: record that the AI checked these scripts and kept them. |
| `search_knowledge`, `read_knowledge` | Search the knowledge pack (`knowledge/`, `vendor/rs-sdk/learnings/`, `vendor/rs-sdk/wiki/` titles, and generated item/weapon/armour/food pages from `src/agent/knowledge.ts`, `src/agent/catalog.ts`, and `src/agent/wield.ts`), and read a full knowledge or wiki page or heading section. |
| `lookup_api`, `lookup_game_data`, `find_source`, `inspect_npc` | Look up rs-sdk method/helper types and read-only rev-289 server-content facts (items, shops, spawns, NPC combat threats/drops). |
| `notes_read`, `notes_write`, `notes_search` | Read, edit and search the notes. The notes have two parts: the fact notes (`notes.md`, lasting facts) and the task notes (`task.md`, the steps of the current task, at most 4,000 characters). `notes_read` returns both under headings. `notes_search` searches both and `diary.md`. `notes_write` with `section: "task"` replaces or clears the task notes with no shrink check. For the fact notes (the default `section: "facts"`), `notes_write` refuses text under 20% of the last notes, and, once the notes reached 1,000 characters, text under half of the largest size they ever had (kept in `notes.md.peak`). `confirm_shrink` skips both checks, resets that size and keeps the old notes in `notes-archive/` (the newest 20). The last notes go to `notes.md.prev`. |
| `item_ledger` | Read where and how the account got an item before: the top 8x8-tile regions with the centre tile, the counts, the source and the last time. |
| `quest_journal` | Read the quest list of the game, or the finished and open steps of one quest. It opens the journal page in the game for about one second. |
| `record_quest` | Record a finished quest by name when the bot could not read the quest list. A name of `knowledge/world/quests.json` is stored as the game spells it. Another name is stored as given. |
| `diary_append` | Add one dated line to `diary.md` (the last 200 lines are kept). The last 10 lines and the fixed `personality.md` go before each wake. |
| `look` | Get the newest frame as picture input. |
| `game_state` | Read the current game state. |
| `post`, `set_goal` | Write to the adventure log, and set the persisted goal of the status card (text capped at 200 characters, with optional metric, key, target and autopilot). Empty text clears the goal and stops the autopilot. |
| `set_timer`, `list_timers`, `cancel_timer`, `finish`, `escalate` | Schedule, list, or cancel pending wakes (up to 10 timers per guild), finish an instruction (with status `done`, `more` or `blocked`, see continue mode), and request a stronger model. |

The item ledger and the finished quests (`src/orchestrator/db.ts`, `src/bot/guild.ts`, `src/bot/poller.ts`):

- Each `item_gain` event also adds to the item ledger (`item_ledger`). A row adds up the gains of one item in one 8x8-tile region (`floor(x / 8)`, `floor(z / 8)` and the plane of the state that showed the gain) from one source. The source is the saved script that runs, else `instruction` while an instruction runs, else `manual`. A row keeps the total count, the number of gain events, and the first and last time. The hourly prune deletes a row 90 days after its last gain. The `item_gain` events themselves go after 24 hours.
- The prompt tells the AI to call `item_ledger` before it says that an item can not be obtained.
- The quest book (`src/bot/quests.ts`) reads the quest list after a login, at the start and the end of each request, once a minute while a request runs and after each "Quest complete!" message. A quest that turns green goes to `finished_quests`. It is a feat of the player only if an earlier read in the same request showed it unfinished. A quest that was green at the first read gets the time 0 and no feat, because nobody knows its day. An old record can be wrong: the list then shows the quest unfinished. When that quest turns green, the new day and player replace the record and its feat. The last list and the last journal page of each quest stay in the `seen` table, so the Quests card also works while the account rests. When the account does nothing after a request, the bot reads up to four journal pages of open quests.
- Without a quest list, each new "Quest complete!" message lets the agent name one quest with `record_quest` during that wake. A duplicate name leaves the confirmation available. To record an earlier completion, the agent must quote a recent game dialogue in `prior_dialogue`. The bot checks the quote against the game state. The agent interprets its meaning. Only server completion events count towards a goal. The bot keeps one row per quest name and guild (`finished_quests`), with the time and the instruction, and at most 200 rows per guild. The wake context lists the names, newest first, in at most about 800 characters.

Saved scripts (`src/agent/store.ts`, the `scripts/` folder of the guild data directory):

- Each script has a live source `<name>.ts` (the first line is `// <description>`) and a metadata file `<name>.json`.
- Each save, edit or restore makes a new version. The old live source stays as `<name>.v<N>.ts`. The store keeps the 5 newest older versions. The metadata holds `version` and a `changelog` of one line per version (the optional `change_note` of `save_script` and `edit_script`). `restore_script` with `source: "version"` brings back an older version as a new version.
- A good run marks the current version known good (`knownGoodAt`, `knownGoodVersion`). The store never prunes the known-good version, so `restore_script` with `source: "last_good"` works after later edits and failures. At start, the store moves each legacy `<name>.good.ts` into this history. It removes the legacy file only after the copy reads back the same.
- The outcome of a run of a saved script is `ok`, `timeout` or `fail` (`classifyJob()` in `src/agent/tools.ts`). A `timeout` is a job that hit `timeout_s` after it gained XP or changed the inventory: the executor measures both from the game state before and after the job. A timeout keeps the known-good mark and counts as a good run in `script_stats`. A returned result with `success: false` or `ok: false` is a failure. A failure clears the mark and records `lastError`: the stop reason, or the last error-looking line of the output, never an info line.
- A save under a new name can look like an existing script: shared name words, description words, coordinates, or NPC and item names in the code. The save still happens, and the result names the similar script and the reasons. `save_script` with `replaces` moves the named scripts and all their files to `scripts/archive/<name>.<time>/` and records their run counts as `lineage` in the new script. `archive_script` archives one script, and so does `delete_script`. `restore_script` with `source: "archive"` brings back the newest archived copy. Archived scripts are not in the listings or the wake catalog.
- Each wake gets a catalog of at most about 2000 characters (`formatScriptsCatalog()` in `src/bot/executor.ts`). It groups the scripts by category (saved, or inferred from the name and description) and puts the most recently used first. Each line shows a short description, args, good runs and runs, the age of the last run, and the status. Over the cap, the scripts unused for the longest time drop out first.
- Preflight warns when the code builds its own deadline from `Date.now()` and minutes without a call to `helpers.timeLeftMs()` or `helpers.shouldWrapUp()`. `run_script` warns when `args.minutes` (or `mins`) leaves less than 60 s of `timeout_s`.
- The daily review wake may archive scripts that a newer script superseded, or that went unused for 7 days or more with a low success rate. `mark_reviewed` records `reviewedAt` and a hash of the source, so the next review skips scripts that did not change. `list_scripts` labels a seed copy that differs from `seed/` as `seed (modified)`.

Some protections run as code in the box and do not wait for the AI: eat food at low HP, and leave combat at lower HP with no food. A job can turn that code off. The low-HP trigger in the orchestrator is independent of the box.

Spend control:

- The orchestrator records the token use and the cost of each model call.
- You set a monthly spend cap and the day of the month on which the count starts again.
- Each day has an allowance for wakes. If a day uses all of its allowance, the bot queues no more timer, trigger or review wakes that day, death and low-HP wakes included. Instructions from users still run until the monthly cap.
- At 100% of the monthly spend cap, the bot takes no new requests and says so. It also ends every waiting row and the autopilot: a waiting row keeps the account in the game and would run weeks later. One message names the requests of players that it took out of the queue, and the day on which the cap resets.
- Each user has a rate limit for requests (`USER_COOLDOWN_S`).

## 7. Action policy

**Built** (`src/gamelink/policy.ts`, `src/gamelink/proxy.ts`). The policy is an allow list. It passes only the action types that the pinned client supports. A type that is not on the list does not pass.

The policy refuses:

- `interactPlayer` and `spellOnPlayer`, the actions for a direct attack on a player and a direct trade with a player.
- A `say` or `privateMessage` text that starts with `::`. The client sends such a text as a command.
- `clickComponent` and `clickComponentWithOption` with `componentId === 2458` (`LOGOUT_COMPONENT`), and `useInventoryItem` with `interfaceId === 2458`.
- Out-of-range or malformed structural parameters (`wait.ticks`, `scan*` `radius`, `optionIndex`, `locId`, `walkTo` coordinates, item/equipment slots, `spellComponent`, `bankDeposit`/`bankWithdraw` `amount`, `submitCountDialog` `value`, `setTab` `tabIndex`, `togglePrayer` `prayerIndex`, and `searchGE` `query`); `src/gamelink/policy.ts` is the canonical source for every field bound.
- Free text out of bounds (`malformed`): a `reason` above 256 characters, a `say` or `privateMessage` text above 512 (just above the wire limit of about 509), a `targetName` above 12, a `searchGE` `query` above 48, a `clickDialogOption` `guard.pageId` that is empty or above 256, or any of them with a control character (C0, DEL, C1, U+2028 or U+2029).
- Every action while the job flag is off.
- `say` and `privateMessage` above 6 messages per minute (`chat_rate`), and all actions above 300 per minute (`action_rate`).
- In addition, `proxy.ts` caps box WebSocket connections (`MAX_BOX_CONNECTIONS = 16`, `MAX_UNAUTHED_CONNECTIONS = 4`; at the unauthenticated cap a new connection closes the oldest idle unauthenticated one, or gets HTTP 429 while none has finished opening) and tracked in-flight actions (`MAX_IN_FLIGHT = 256`), keeps an `actionId` only when it matches `^[\w.:-]{1,128}$` or is a finite number (else it makes a new one), and clamps finite `actionTimeoutMs` to `1_000..60_000` ms.

Stated limits: the policy checks the action type, the structural bounds in `src/gamelink/policy.ts`, `::` prefix, logout component/interface, and action/chat rates. It does not inspect economic or spatial intent, such as a sale of items at a low price or walking into a dangerous area. [security.md](security.md) lists what the policy cannot refuse, and has the whole security model.

## 8. Discord behaviour

**Built** (`src/discord/`, `src/bot/router.ts`, wired in `src/bot/guild.ts`): the status card with two rows of buttons (**What next?**, **Status**, **Our Story**, **How to Play**, then **Skills**, **Inventory**, **Bank**, **Quests**, **More…**), the adventure log thread, the gallery thread (including 3-frame death strips), the posts in the main channel with drawn cards, the daily recap, persisted queue votes, the `[Stop]` button on `Working on` messages and **Continuing** results, slash commands (`/help`, `/status`, `/story`, `/goal`, `/queue`, `/stop`, `/pause`, `/cancel`), operator controls (`pause`/`resume` and `[Cancel]`/`❌`), the `🤖` reaction that sends a missed message to the bot, and the receipt card on the message of each instruction. All text goes through `sanitizeDiscordText` with no pings, and text from the AI or the game also has its links neutralised (`neutralizeLinks` in `src/shared/sanitize.ts`). The pinned card, the posts with cards, the adventure log, questions and instructions ran live in a real guild. The daily recap, the gallery, slash commands, operator controls, and the queue votes have unit tests only.

People interact through plain words, slash commands, reactions, and status-card buttons across the channel, status card, adventure log, gallery, and main posts:

- **Requests.** Members can mention the bot, reply to it or use `/queue`. With `DISCORD_READ_ALL=1`, the bot also sorts plain messages. A small model decides who the message addresses and whether it asks a question, gives an instruction or requests a stop. With `DISCORD_DEDICATED_CHANNEL=1` or `dedicatedChannel`, uncertain messages go to the bot. Clear conversations between people stay out of the queue.
- **Quick answers.** The small model gets the guide search and exact facts from the server data: a quest, the drops or stats of an NPC, the price and sellers of an item, the nearest site, a distance or a skill level (`placeFactsForQuestion` and the matchers in `src/bot/router.ts`). XP numbers in this data are base XP, and the prompt gives the rate of the server.
- **Offers.** A quick answer may end with one short proposal such as “Shall I try the nearby door?” A matching yes from the same player sends only the proposed action through normal instruction checks. The [player guide](playing-in-discord.md#try-your-first-request) explains how to answer.
- **Sort failures.** If the sort fails on a message addressed to the bot, the bot still accepts a clear stop. It refuses other direct requests. For missed chat during an API failure, the guild can receive one notice every 30 minutes (`SORT_FAILED_NOTICE`).
- **Missed messages.** An author can add 🤖 to a missed message within 10 minutes (`PROMOTE_WINDOW_MS`). The router retries it once with the same role, rate, spend and queue checks. It keeps at most 256 candidates in memory (`MAX_PROMOTABLE`). A restart clears them.
- **Admission.** One instruction runs at a time per guild. `QUEUE_MAX` limits the waiting queue. Each member can have two requests waiting (`DEFAULT_MAX_QUEUED_PER_USER`). In an open channel, `DISCORD_CONFIRM_DESTRUCTIVE=1` requires confirmation for matching verbs in text or `/queue`. See the [controls and access rules](playing-in-discord.md#commands-and-access).
- **Operator controls.** Operators are the members with the operator role: the guild's `operatorRoleId`, or else `DISCORD_OPERATOR_ROLE_ID`. Only when neither is set, allowed members with `ManageGuild` or `Administrator` are operators. Operators can pause/resume the guild (`pause`/`resume`, `/pause`, or the **Pause**/**Resume** button in the ephemeral `/status` / **Status** reply), cancel any waiting instruction (`[Cancel]` buttons, `/cancel`, or `❌`/`✖️` reactions; requesters can also cancel their own waiting rows), and remove any pending AI timer (a **Cancel timer** button for each of up to 10 timers in the same reply).
- **Status card.** One message per guild, normally pinned. It shows the place, a frame, the running request with the player who asked, the current step, the queue with 👍 vote counts, and the goal of the account. Rates and the time left show only while the account works. The public card shows the budget only with `DISCORD_SHOW_SPEND=1`. With drawn cards on, the bot renders [`live_status`](cards.md#follow-a-request) as `status.png`, and the text above the picture is the header, the running request and one line on how to take part. Without drawn cards, or when a draw fails, the same data goes out as text. **Status** and `/status` send the same picture in private. **More…** answers in private with **Equipment**, **Nearby**, **Prayer**, **Dialogue**, **Market (GE)** and the links to the two threads, so the card itself keeps the nine buttons that players use most. The buttons of older cards keep working. During an instruction, the bot checks every 15 seconds. It skips the edit if the card, frame and buttons have not changed. At start, the bot looks for the card of an earlier run among the pinned messages of the channel and, when no pinned card is found, among the newest 50 messages of the channel. In both places only a message of the bot that starts with the card header and has the **Status** button counts, because other messages of the bot can quote the marker. So a card whose pin failed (a missing permission, or the 50-pin cap) is found again, and the bot tries once per start to pin it, after its first successful edit. When a read fails, the bot sends no card and looks again at the next update of the card, so that a passing error adds no second card. So it needs Read Message History (to read the pins and the messages) and Pin Messages (to pin the card). The header (constant text, the marker and a timestamp) skips redaction, so no account name or secret can erase the marker. The body goes through the redaction of secrets and account names as one text, constant copy included, so a short account name also changes the same letters in that copy (an account named `his` turns "this month" into "t<secret> month"). This trade-off is cosmetic: nothing leaks.
- **Next move.** Each result of a player request offers its own button and two ideas. **What next?** opens the notice board with five (`src/bot/next-moves.ts`). The ideas come from the game state, the quest list, the Slayer task and the goal, with no model call. A button holds only the key of its idea. A press makes the request again from the state of that moment, so an old button cannot start work that no longer fits. Only the newest result keeps its idea buttons. An older result keeps the button that fits its request now: **Stop** while the next step waits, **Continue** when that step was cancelled, and none when a player took the request further.
- **Story.** The `feats` table keeps each level, total-level milestone, finished quest, death and completed instruction with the player whose request did it (`playerOf()` in `src/bot/story.ts`, `feats.user_id`, schema version 14). An instruction counts once, when its last step ends **Done** or **Unverified**: a question back, a failure and a stop count nothing. It has no age limit, because events expire after 14 days and instructions after 90. Autopilot, timer and trigger wakes name nobody. A death names nobody, because the story thanks players and blames none. A quest that only a dialogue confirms gets no name, since an earlier request finished it. The **Our Story** card, the milestone posts and the daily recap read this table. `/story forget_me:true` clears a player's ID and name from it.
- **Adventure log.** One thread. Each event is one line, made from a template with no wake. The bot sends each line with no ping.
- **Posts in the main channel.** A level milestone, a death, a receipt when an instruction ends, and a daily recap. The words above the recap card are one line: the XP, the levels and quests, and the players to thank. The full text of the recap is the description of the picture, or the message itself when no card can be drawn. A hard limit caps milestone and death posts per hour (`DISCORD_POSTS_PER_HOUR`, while `instruction_done` is recorded for the daily recap without duplicating the instruction reply), and the daily recap is exempt (`exemptCap = true`) and controlled by `DISCORD_RECAP_HOUR_UTC`.
- **Alerts.** Warnings for the operator go to `ALERT_CHANNEL_ID`: unit failures from `rs-alert@.service`, the split-mode `/health` checks, a refused game login, a gateway disconnect of more than 5 minutes, a detached guild, a channel permission that is missing at the start, a box user that cannot run a job, a disk with less than 300 MB free or a database that cannot grow, a key or a model that the Anthropic API refuses (HTTP 401, 403 or 404; only a success of the same model re-arms that alert), and an API key that reached its usage or credit limit (the next successful model call re-arms that alert). The bot checks at the start that it can post there. When `ALERT_CHANNEL_ID` is unset, or Discord refuses that channel for good, only guild alerts fall back to the guild channel: a refused login, a gateway disconnect, and a rise of card errors, proxy auth failures or proxy slot counters. Every other alert then reaches the log only: socket alerts (browser down, gamelink auth failures, `/dev/shm`, browser PSS), the detach alert, the permission alert, the box user alert, the disk alert and the alerts about the API key, a model and the API limit. A player channel gets none of them, and `rs-alert@.service` never posts to player channels.
- **Discord failures.** At start, the bot waits out an outage: after a network error, no answer in time, an HTTP 5xx or no connection to the gateway, it tries the login again, at most 60 seconds apart and with no deadline. A try takes at most 90 seconds and uses a new client. `createDiscordClient()` keeps the client of a failed try off, because discord.js would connect it again and the bot would handle each message twice. Each try sends `EXTEND_TIMEOUT_USEC=` to systemd, so `TimeoutStartSec=` does not end the wait. A refused token ends the start with exit code 2. After login, a gateway close that discord.js does not recover from (for example 4004 after a token reset, or 4014 after the Message Content intent is revoked) makes the bot exit with code 1, so systemd restarts it and `OnFailure=` alerts; at start, a 4014 falls back to mentions only. With more than one guild, a guild whose channel cannot be used at start (not a text channel, no permission to view it or to send messages, or Discord error 10003, 50001 or 50013) is detached: it takes no requests, the operator gets an alert, and the other guilds keep running. A transient failure, a single-guild bot, or the last guild still exits with code 1. In split mode, a detached guild stays logged in to the game until it is also removed from the `GUILDS_FILE` of gamelink and gamelink restarts (or its `rs-gamelink@<guild>` instance stops); the bot ignores its `/health` counters.

The orchestrator compares game snapshots to detect level gains, deaths and item gains. The executor records instruction completion separately.

Rule for all pictures: this repository holds no game art. The bot gets item icons from the game host at run time. The skill icons are the client sprite sheets `staticons` and `staticons2` of the rs-sdk submodule, read from `vendor/` at run time. A font must have an open licence. The cards look like the game interface of 2004: brown stone panels, square corners, orange titles and yellow numbers. The card page embeds two open fonts, Grenze Gotisch and Alegreya Sans, from `src/cards/fonts/`. It loads nothing from the network.

The bot saves acknowledged health counters in `seen`. A restart restores them only if gamelink was already running when the bot observed them. Socket counters use the first configured guild on that socket. A failed Discord post leaves the counter available for retry.

## 9. Operations

**Built.** `scripts/server-bootstrap.sh` prepares a server ([deploy-server.md](deploy-server.md)), which also documents the systemd units, split mode, firewalls, and root deploy scripts. [running-the-bot.md](running-the-bot.md) covers Discord setup, local runs, channel usage, and bot settings. The units are in `deploy/systemd/`. [roadmap.md](roadmap.md) records which parts have run live. These units run live on the server:

- `rs-discord-bot.service` (split mode, with `Delegate=yes` for the job cgroup).
- `rs-gamelink.service`: gamelink, as `rsgame`.
- `rsbox-egress.service`, `rsbox-egress-watch.service`, and `rsbox-egress-watch.timer`: the egress firewall of the box user (`scripts/server-firewall.sh`). The watch puts the `RSBOX-EGRESS` and `RSGAME-EGRESS` jumps back above ufw, and a failure alerts.
- `rsgame-egress.service`, `rsgame-egress-refresh.service`, and `rsgame-egress.timer`: the egress firewall of gamelink, with an hourly reload.
- `rs-backup.service` and `rs-backup.timer`: a daily backup of `secrets/`, `data/` and `/etc/rs-gamelink` (`scripts/server-backup.sh`, with optional `age` encryption via `BACKUP_AGE_RECIPIENT`).
- `rs-revision-check.service` and `rs-revision-check.timer`: a check for a new revision of the game server (`scripts/server-revision-check.sh`). Its restart of gamelink after a new client revision has not happened live yet.
- `rs-alert@.service`: one warning to `ALERT_CHANNEL_ID` when a unit fails and is still down 5 minutes later (`scripts/server-alert.sh`).

These units are built and checked by `systemd-analyze verify` in CI, but have not run on the server yet:

- `rs-discord-bot-single.service` (one process).
- `rs-boxd.service`, `rs-boxd.socket`, and `rs-discord-bot-boxd.conf`: the optional socket-activated box job launcher, so that `rs-discord-bot.service` needs no `sudo` and can set `NoNewPrivileges=yes`. `rs-boxd.service` runs as root, so it runs a root-owned copy of `src/box/boxd.ts` and its imports in `/usr/local/lib/rs-boxd` (with `--config=/dev/null`), never the checkout that `rsbot` can write. `scripts/server-deploy-check.sh` reports a copy that differs from the checkout.
- `rs-gamelink@.service`: per-guild gamelink instances with `GAMELINK_GUILD=%i`.
- `ufw-rs-egress.conf`: a ufw drop-in that reloads the egress firewalls each time ufw starts.
- `rs-restore-test.service` and `rs-restore-test.timer`: a weekly automated restore verification (`scripts/server-restore-test.sh`, with optional `BACKUP_AGE_IDENTITY`). The script ran once by hand on 2026-11-27; the recurring schedule has not run.

**Rest and return. Built** (`src/bot/idle-logout.ts`). If a guild has no work for `IDLE_LOGOUT_MIN` minutes (default 30, `0` turns it off), the bot asks gamelink to log the game tab out (`POST /guilds/:name/logout`). Work is a running instruction or job, a waiting row, an AI timer due within `IDLE_LOGOUT_MIN`, or an active autopilot. After the logout, gamelink keeps the tab out of the game with no relogin and reports the tab reason `logged out on request` (`LOGGED_OUT_REASON`). The bot shows that as "Resting".

At startup the bot reads the last end time of a game wake for each guild. It excludes daily reviews and requests that never started. If the time is missing, invalid or in the future, the guild gets a full idle interval. The bot checks for current and pending work before logout.

A row that needs the game (every wake kind except the daily notes review) starts only while the tab is in the game. While the tab logs in, reloads or lost the game server, the row keeps its place in the queue, because a job without the game fails and still costs model turns. A player request gets one note in the channel for each time out of the game. After 15 minutes out of the game (`OUT_WAIT_MS`) the bot ends the row with a message, and it ends new rows at once until the tab is back. It also ends rows at once when the game refuses the login.

For a resting account the bot sends `POST /guilds/:name/login`, and sends it again after 90 s if the account still rests. Gamelink starts a new supervisor. The supervisor waits until at least one relogin delay (20 to 30 s) after the logout, then reloads the bot page and logs in with `autoLogin`. A refused login stays refused: only a relog (`SIGHUP`) clears it. While the tab rests, a disconnected gateway raises no alert. The logout and the login reset the event diff and the quest watcher, as every other exit from the game does.

Planned: a separate systemd unit for Chromium, and one box process per account.

Development uses the local stack ([development.md](development.md)).
