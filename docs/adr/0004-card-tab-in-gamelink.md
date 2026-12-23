# Render drawn cards in a second Chromium tab inside gamelink

status: accepted

Drawn cards (`src/cards/`) render retro stone-panel HTML/CSS/SVG templates using headless Chromium (`src/gamelink/card-tab.ts`), alongside the game tab inside the `rsgame` privilege boundary (`rs-gamelink.service`) rather than in the `rsbot` orchestrator process. Running a single Chromium instance inside gamelink avoids duplicating a sandboxed browser tree in `rsbot`, preserves `rs-discord-bot.service` systemd hardening (`InaccessiblePaths` hiding `/opt/rs-chrome` and `/dev/shm`), and passes game frames (`frame: 'latest'`) directly in memory without transferring raw frames across the Unix socket solely to composite receipt cards.

## Considered Options

- **Run a separate headless Chromium browser in `rsbot`**: isolates card rendering from `rsgame` and the game password, but roughly doubles browser RAM (~600 MB Pss per Chromium tree) and prevents `rs-discord-bot.service` from blocking `/opt/rs-chrome`, `/dev/shm`, and user namespaces (`RestrictNamespaces=yes` with `rs-boxd`).
- **Pure-Node/canvas software rendering in `rsbot`**: avoids Chromium in `rsbot`, but introduces native graphics dependencies and diverges from browser CSS/SVG layout and `image-rendering: pixelated` output.
- **Second Chromium tab inside `rsgame` (`card-tab.ts`)**: reuses gamelink's existing sandboxed browser process while keeping the card page isolated from the network (`about:blank` + `setContent`, CSP `default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'`, request interception blocking non-`about:`/`data:` requests, and `textContent`-only DOM construction for untrusted names).

## Consequences

- `src/gamelink/card-tab.ts` executes inside the `rsgame` boundary that holds the game password, so untrusted text (player names, item names, goals) must stay strictly DOM-escaped (`textContent` only) and network-isolated inside the card tab.
- A Chromium crash or restart in `rs-gamelink` interrupts both the game tab and card rendering, and `/health` monitors `cardErrors` alongside browser PSS.
