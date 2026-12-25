# Channel Plays

Members of a Discord channel play one shared game account together. They choose what to try in plain words. The AI can write new scripts to carry out their ideas.

## Language

### Bot & Orchestration

**Bot**:
The Discord-facing host application that connects to Discord and coordinates one or more guilds.
_Avoid_: client, daemon, server

**Guild**:
A single Discord community configured with the bot, a dedicated channel, and its own game account.
_Avoid_: server, tenant, workspace

**Operator**:
A member with `DISCORD_OPERATOR_ROLE_ID` (or `operatorRoleId`), or an allowed member with `ManageGuild` or `Administrator` when unset, who can pause, cancel others' waiting requests, and remove pending timers.
_Avoid_: admin, moderator

**Account**:
The single shared game login, with its name, password, and saved progress, that one guild controls.
_Avoid_: player, user, character, profile

**Orchestrator**:
The coordination layer inside the bot that receives requests, maintains the instruction queue, starts jobs, and tracks game progress.
_Avoid_: controller, manager, scheduler

**Instruction**:
A request from a Discord member to act in the game. It can specify a **goal**, a method, limits or a stopping point.
_Avoid_: prompt, command, task, order

**Question**:
A request for information about the game, the **account** or the bot. A question alone authorises no game action.
_Avoid_: instruction

**Offer**:
One specific game action the bot proposes in an answer. The member who asked the **question** can accept it as an **instruction**.
_Avoid_: confirmation, continuation

**Wake**:
One queued pass of the agent loop, started by an instruction, a continuation, a timer the AI set, a game trigger such as a death or low health, or the daily notes review; the jobs it starts are part of it, and it ends when the AI finishes, reaches a limit, or is stopped.
_Avoid_: turn, run, tick, invocation

**Model turn**:
One Anthropic API request-and-response exchange inside a wake, as counted on receipt and recap cards.
_Avoid_: step, pass

**Goal**:
The aim that the AI sets with `set_goal`: a short text, and optionally a metric, a key and a target that the bot measures from the game state, the last seen bank, or the events it recorded since the goal was set.
_Avoid_: objective, quest, task

**Autopilot**:
The orchestrator rule that repeats one saved script of the AI toward a goal, one job per run, with no model call, until the target, a failure limit, a time limit or a stop.
_Avoid_: auto-run, loop mode, grind mode

**Continuation**:
A wake that does the next step of an instruction, queued when the AI finishes the step before with status "more"; it waits behind player instructions, and its chain stops at a step limit, a dollar limit for the whole instruction, a stop, a pause, the monthly cap, or a finish with status "done" or "blocked".
_Avoid_: follow-up, retry, auto-continue

**Request outcome**:
What the player can conclude after a wake. A wake can end while a request still needs another step or a player decision. The bot reports an unsuccessful attempt separately from an outcome it could not verify.

**Proof**:
The facts from the game that show which parts of a request happened. The report of the AI is no proof.
_Avoid_: evidence, verification

**Resume**:
A new instruction that carries on an earlier result with its original words. The original player types `continue` or replies with an answer, or any allowed player chooses a button under the result. It goes through admission and any required confirmation again.

**Next move**:
A button under a result: one that resumes the request or stops its next step, or an idea that fits the account now.
_Avoid_: suggestion, recommendation

**Progress watchdog**:
The orchestrator rule that stops a job when the account shows no game progress for a set time.
_Avoid_: stall timer, timeout

### Sandboxed Execution

**Box**:
The isolated unprivileged execution environment that runs one AI job at a time without access to any secrets.
_Avoid_: sandbox, container, runner

**Job**:
One bounded execution of AI-written automation code inside the box.
_Avoid_: task, script run, worker

**Box stand-in**:
A synthetic child process started by measurement scripts in place of a real AI job.
_Avoid_: mock job, dummy runner

**Boot token**:
A short-lived random credential issued to the box in place of the account's real login secret and rotated on proxy startup and after every job.
_Avoid_: session token, auth key, password

### Gamelink & Game Connection

**Gamelink**:
The isolated process boundary that holds the game password and owns the game tab, card tab, picture rig, and proxy.
_Avoid_: bridge, backend, game service

**Split mode**:
The deployment topology in which the bot, gamelink, and box run as separate OS-isolated processes so no single process holds all secrets.
_Avoid_: multi-process mode, distributed mode

**Game tab**:
The headless Chromium tab that keeps the bot page open and signed in for an account.
_Avoid_: browser, client window, game view

**Bot page**:
The game server's dedicated automation web page that hosts the browser game client.
_Avoid_: game page, web client

**Gateway**:
The game server service that bridges SDK connections to an active game tab.
_Avoid_: relay, socket server

**Control connection**:
The single active gateway session per account permitted to send game actions.
_Avoid_: SDK connection, primary socket

**Proxy**:
The local enforcement point between box jobs and the gateway that injects the real game password and filters actions.
_Avoid_: forwarder, gateway relay, middleware

**Action policy**:
The allowlist, parameter bounds, and rate limits enforced by the proxy on every action from the box.
_Avoid_: filter, guard, validator

**State message**:
A structured snapshot of current game state emitted by the game tab through the gateway.
_Avoid_: payload, world packet, state update

**State tap**:
The read-only copy of each state message forwarded by the proxy to the orchestrator.
_Avoid_: hook, stream, observer

**Chromium**:
The underlying browser engine providing sandbox isolation and rendering behaviour.
_Avoid_: Chrome

**Chrome**:
The downloaded Chrome for Testing browser binary and its executable path.
_Avoid_: Chromium

### Visuals & Discord Surfaces

**Frame**:
A captured image of the game canvas produced from the game tab.
_Avoid_: screenshot, capture, snapshot

**Picture rig**:
The capture mechanism inside gamelink that renders frames from the game tab without altering the game canvas.
_Avoid_: screenshotter, camera, grabber

**Card tab**:
A second headless Chromium tab dedicated to rendering drawn cards from structured data and icons.
_Avoid_: renderer tab, template page

**Drawn card**:
A retro-styled status or summary image that the card tab draws from game data and icons; an instruction receipt or live status card can also hold one captured image of the game canvas inside its drawing.
_Avoid_: screenshot, embed image, frame

**Notice board**:
The drawn card behind **What next?** that shows up to five ideas for the next request.
_Avoid_: menu, idea list

**Status card**:
The single Discord message per guild, normally pinned, showing the place, the latest frame, the running request with its player, the current step, the queue, the goal and an optional budget.
_Avoid_: dashboard, pinned post, embed

**Adventure log**:
The dedicated Discord thread that records one formatted line per game event.
_Avoid_: event log, audit thread, feed

**Gallery**:
The dedicated Discord thread that displays captured frames or portraits for deaths and skill milestones.
_Avoid_: media thread, screenshot channel

**Event**:
A typed progress milestone detected by comparing consecutive state snapshots, such as a level-up or death.
_Avoid_: notification, alert, diff

**How to Play**:
The ephemeral beginner guide opened by `/help` or the **How to Play** status-card button, with level-scaled request examples.
_Avoid_: manual, tutorial

### AI Memory & Scripts

**Saved script**:
A reusable automation script written and retained by the AI across jobs and restarts.
_Avoid_: macro, snippet, skill

**Seed script**:
A starter automation script supplied by the project and copied into a guild's saved scripts at initialization.
_Avoid_: template, builtin script, example

**Template script**:
A reference copy of the upstream SDK script template used to exercise the proxy during proxy proof runs.
_Avoid_: example script, sample

**Notes**:
Persistent files that the AI reads and updates across wakes and restarts: the fact notes and the task notes.
_Avoid_: memory, scratchpad, logs

**Fact notes**:
The part of the notes (`notes.md`) that keeps lasting facts, such as places, what worked, gotchas and finished goals, with a guard against large cuts.
_Avoid_: long-term memory, main notes

**Task notes**:
The part of the notes (`task.md`) that keeps the steps of the current task, which the AI replaces freely and clears when the task ends.
_Avoid_: scratchpad, todo list, plan file

**Diary**:
The chronological log (`diary.md`) where the AI appends dated one-line entries (keeping the last 200 lines).
_Avoid_: journal, changelog

**Personality**:
The optional guild file (`personality.md`) prepended to each wake context to set the adventurer's voice.
_Avoid_: persona, system prompt

**Item ledger**:
The record of item gains that the bot saw, added up per item, 8x8-tile region and source, which answers where and how the account got an item.
_Avoid_: loot log, drop table, item history

**Feat**:
A lasting moment of the **account**: a new level, a round total level, a finished quest, a death or a completed **instruction**. It names the player whose request did it. A feat from **autopilot**, a timer or a trigger names nobody, and neither does a death.
_Avoid_: achievement, event, milestone

**Party**:
The players whose requests made the **feats** of an account, ordered by levels and quests, then by requests.
_Avoid_: leaderboard, top adventurers, team

**Story**:
The history that a channel makes with its account: its **feats** and its **party**. It has no age limit.
_Avoid_: timeline, activity feed, adventure log

**Finished quests**:
The in-game RuneScape quests that the account completed (distinct from a bot **goal**). The bot takes them from the **quest list** of the game. They show in the wake context and on the `quests` card.

**Quest list**:
The list in the side panel of the game with every quest in red (not started), yellow (started) or green (finished).
_Avoid_: quest log, quest tab

**Quest journal**:
The page that the game opens for one quest: the finished steps struck out, then the open steps.
_Avoid_: quest log, diary

**Knowledge pack**:
Read-only game reference pages, wiki indexes, and generated item catalogs searchable by the AI.
_Avoid_: docs, manual, database

### Environments & Verification

**Local stack**:
A self-hosted game server, web bundler, and gateway running on a developer's machine for testing.
_Avoid_: dev server, mock server, staging

**Remote game server**:
Any external game server outside the local stack, including the demo world.
_Avoid_: production server, live server

**Demo world**:
The public community game server operated by the upstream SDK maintainer.
_Avoid_: prod, public server, main world

**Proxy proof**:
An end-to-end verification run confirming that a box child can execute actions through the proxy without receiving secrets.
_Avoid_: smoke test, integration check
