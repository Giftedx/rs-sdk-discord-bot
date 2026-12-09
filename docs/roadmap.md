# Roadmap

The work has seven milestones. Each one builds on the one before. All seven are built. [design.md](design.md) describes the parts.

"Live" means the part ran on the real server or in a real guild. "Not yet live" means the code and its tests are in this repository, but the part has not run on the server yet. A change made after the last deploy is not live until it runs there, even in a row whose part is live; [security.md](security.md) lists the paths that no live run has checked, and section 9 of [design.md](design.md) splits the systemd units the same way as this table.

| Milestone | Delivers | Live | Not yet live |
|---|---|---|---|
| 1. Base | Configuration, action policy, proxy, game tab, local stack, proxy proof, measurement tool, server bootstrap. | All of it. | Nothing. |
| 2. Gamelink | A service that keeps the game tab logged in, stores a frame every 5 s, and serves a token-checked Unix socket (`GET /health`, `GET /events` SSE, `GAMELINK_GUILD` per-guild filter). | Supervisor, logout, frame store, split mode as user `rsgame`. | Login back-off and `login_refused`, the direct gateway port, a lock file against a second gamelink, re-login on SIGHUP, the 256x256 portrait, `/health` and `/events` SSE, `rs-gamelink@.service`. |
| 3. Box | The job runner, the built-in protections (eat at low HP, leave combat), the knowledge pack and 9 seed scripts. | Jobs ran as the box user, with no access to secrets or the network. | The eat and run-away protections, `rs-boxd` socket-activated runner, and per-job sub-cgroups have unit tests only. |
| 4. Orchestrator | Plain-language intake, 7 slash commands (`/help`, `/status`, `/queue`, `/stop`, `/goal`, `/pause`, `/cancel`), the queue, the agent loop, continue mode, autopilot, the tools, notes (`notes.md`, `task.md`, `diary.md`), item ledger, finished quests, `🤖` missed-message rescue, and spend control. | A question got an answer. An instruction ran 4 turns for $0.20 with the prompt cache in use. | `/goal`, `/help`, `continue` mode, `autopilot`, `item_ledger`, `finished_quests`, `record_quest`, `🤖` promote reaction, `DISCORD_DEDICATED_CHANNEL`, `DISCORD_WELCOME`, `DISCORD_SHOW_SPEND`, `DISCORD_REGISTER_SLASH_COMMANDS`, wiki search, `read_knowledge`, `lookup_api`, `list_timers`/`cancel_timer`, `task.md`, the diary, per-guild spend shares, job time limits, the full-inventory wake, the daily notes review, persisted queue votes and goals, script stats telemetry. |
| 5. Discord output | Events, the 3-row status card (9 to 11 buttons: `Status`..`How to Play`), the adventure log, posts (including quest celebrations), and the daily recap. | The status card, the adventure log and milestone posts. | The `Quests` and `How to Play` buttons, `Market (GE)` label, quest celebration posts (`QUEST_MAX_PER_HOUR`), the daily recap, the XP chart, the gallery thread (including 3-frame death strips), silent posts, operator pause/cancel/`[Stop]` controls, `DISCORD_CONFIRM_DESTRUCTIVE`. |
| 6. Drawn cards | A card tab that draws 17 card kinds (`level_up`, `death`, `instruction_receipt`, `daily_recap`, `status`, `live_status`, `xp_chart`, `equipment`, `inventory`, `bank`, `skills`, `ge`, `shop`, `prayer`, `nearby`, `trade`, `quests`) with item icons. | Receipt and milestone cards. | The level bar, the receipt tables, the killer line, `live_status`, `quests`, the `xp_chart` card, and the remaining inspection/status cards. |
| 7. Deployment | systemd units, firewall, daily backup (with optional `age` encryption), weekly restore test timer, revision check, Discord alerts. | All of these run on the server, with the `rsgame` egress rules and a manual `scripts/server-restore-test.sh` run on 2026-11-27 (`rs-revision-check.timer` is active; its live restart on a client revision change has not yet occurred on the host). | The single-process unit, the Chrome prune script, `rs-boxd`, `rs-gamelink@.service`, the recurring `rs-restore-test.timer` schedule, and `ufw-rs-egress.conf`. |

No milestone has a date.

## Known gaps

[security.md](security.md) lists the limits that remain, under "Known gaps in the current code".
