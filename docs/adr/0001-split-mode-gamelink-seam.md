# Split-mode gamelink seam over Unix socket

status: accepted

The Discord bot (`rsbot`) holds the Discord token and Anthropic API key, whereas Chromium and the gateway proxy (`rsgame`) hold the game password and run untrusted client code from the game host. We separate them behind a single `GuildLink` / `GameLink` seam (`src/gamelink/link.ts`) with two adapters: an in-process adapter for single-process runs and a bearer-authenticated HTTP/SSE Unix socket client/service (`GAMELINK_SOCKET`) for split mode.

## Considered Options

- **Single-process only**: simpler deployment and no IPC serialization, but compromises all three secrets on any Chromium or bot fault and prevents stricter systemd hardening on the bot unit.
- **Split processes at the `GuildLink` seam**: lets `rs-discord-bot.service` run with `ProtectSystem=strict`, `ProtectProc=invisible`, and `InaccessiblePaths` hiding `/opt/rs-chrome` and `/etc/rs-gamelink/account.env` without branching business logic in `src/bot/`.

## Consequences

- `src/gamelink/` must never import `src/bot/`, keeping the socket boundary clean and testable with both adapters.
- `rsbot` still owns `/opt/rs-discord-bot` on disk, so split mode isolates secrets across running processes rather than defending against a persistent disk compromise of `rsbot`.
