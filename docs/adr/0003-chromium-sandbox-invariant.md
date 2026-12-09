# Mandatory Chromium sandbox via Chrome AppArmor profile

status: accepted

The game tab executes remote JavaScript from the game server inside the `rsgame` privilege boundary that holds the game password. Chromium must launch with its renderer sandbox enabled in every environment. Application code, tests, and CI forbid `--no-sandbox` and `--disable-setuid-sandbox`. On Ubuntu 24.04+ and 26.04, unprivileged user-namespace restrictions block the sandbox, so we use a path-scoped AppArmor profile (`/opt/rs-chrome/*/chrome-linux64/chrome`).

## Considered Options

- **Disable the Chromium sandbox (`--no-sandbox`)**: This avoids AppArmor and user-namespace setup in CI and headless Linux hosts. However, it removes renderer process isolation between untrusted game-host scripts and the game password.
- **Keep the sandbox mandatory**: Servers use the AppArmor profile. Ephemeral CI `browser-tests` runners disable `kernel.apparmor_restrict_unprivileged_userns`, while sandbox-restricted non-browser runners set `RS_SKIP_BROWSER_TESTS=1`.

## Consequences

- `rs-gamelink.service` cannot set `RestrictNamespaces=` or `SystemCallFilter=`, because Chromium's sandbox requires user/PID namespaces and its own seccomp filter.
- `/opt/rs-chrome` must stay `0750` `root:rsgame` (or `root:rsbot` in single-process mode). Unprivileged local users such as `rsbox` then cannot execute the AppArmor-confined binary to gain user namespaces.
- 2026-12-02 note: Gamelink refuses to launch Chromium while `PUPPETEER_DANGEROUS_NO_SANDBOX` holds any value. Puppeteer would otherwise add the flag that disables the sandbox, so the error names this ADR.
