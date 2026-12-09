# Documentation

This directory holds the guides, references, and design documents for Channel Plays (`rs-sdk-discord-bot`). See [GLOSSARY.md](../GLOSSARY.md) for canonical project terms.

## Documentation Map (Diátaxis)

### Tutorials and Getting Started

- [development.md](development.md): Install Bun 1.4.5, run `bun run check`, start the local stack, and run local scripts.
- [running-the-bot.md](running-the-bot.md#run-locally): Create the Discord application, configure `secrets/bot.env`, run `bot-smoke.ts` for $0, and start the bot locally.

### How-to Guides

- [deploy-server.md](deploy-server.md): Deploy 24/7 on Ubuntu 26.04 LTS with `BOX_USER` isolation, split mode, optional `rs-boxd`, `systemd` units, firewalls, and backups.
- [running-the-bot.md#multi-guild-configuration-guilds_file](running-the-bot.md#multi-guild-configuration-guilds_file): Serve up to 20 Discord channels from one bot process with `GUILDS_FILE`.

### Reference

- [running-the-bot.md#playing-in-discord](running-the-bot.md#playing-in-discord): Plain-language requests, 7 slash commands, status-card buttons, queue votes, `🤖` rescue, threads, and autonomous wakes.
- [running-the-bot.md#settings-reference](running-the-bot.md#settings-reference): Every environment variable read by the bot, `gamelink`, `rs-boxd`, and backup scripts (see also [.env.example](../.env.example)).
- [roadmap.md](roadmap.md): Live-verified vs unit-tested status across all 7 milestones.
- [measurements.md](measurements.md): Server CPU, RAM (PSS), idle/relogin, proxy-proof, and Bun microbenchmark results.
- [../src/README.md](../src/README.md): Flat `src/` domain layout and `dependency-cruiser` boundary rules.
- [../GLOSSARY.md](../GLOSSARY.md): Canonical vocabulary and terms to avoid.

### Explanation and Decisions

- [design.md](design.md): System architecture, `rs-sdk` assumptions, agent loop (`continue` mode, `autopilot`, notes, script store), action policy, and Discord behaviour.
- [security.md](security.md): Trust boundaries, proxy enforcement, stored Discord data and erasure, residual risks, and known gaps.
- [adr/](adr/): Architecture Decision Records covering [split-mode gamelink](adr/0001-split-mode-gamelink-seam.md), [box isolation and rs-boxd](adr/0002-box-user-isolation-and-boxd.md), [mandatory Chromium sandbox](adr/0003-chromium-sandbox-invariant.md), and [card-tab placement](adr/0004-card-tab-in-gamelink.md).

## Troubleshooting Index

| Symptom | Where to look |
|---|---|
| `No usable sandbox!` when launching Chromium | [development.md#tests-that-launch-chromium](development.md#tests-that-launch-chromium) |
| `dev-stack.sh` fails to start or reports port conflict | [development.md#local-stack](development.md#local-stack) |
| `start refused: another bot runs` (`bot.lock` exit code 2) | [running-the-bot.md#run-locally](running-the-bot.md#run-locally) |
| `The game did not log in within 90 s` or `login_refused` | [running-the-bot.md#autonomous-wakes-and-protections](running-the-bot.md#autonomous-wakes-and-protections), [deploy-server.md#split-mode](deploy-server.md#split-mode) |
| `gamelinkSocket` mismatch (exit code 2) or detached guild | [running-the-bot.md#multi-guild-configuration-guilds_file](running-the-bot.md#multi-guild-configuration-guilds_file), [deploy-server.md#several-channels](deploy-server.md#several-channels) |
| `server-deploy-check.sh` `DRIFT` report or `TMPDIR` `01777` error | [deploy-server.md#deploy-scripts](deploy-server.md#deploy-scripts), [deploy-server.md#the-box-user](deploy-server.md#the-box-user) |
