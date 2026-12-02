# Mandatory Chromium sandbox via Chrome AppArmor profile

status: accepted

The game tab executes remote JavaScript from the game server inside the `rsgame` privilege boundary that holds the game password. We require Chromium to launch with its renderer sandbox enabled in every environment—forbidding `--no-sandbox` and `--disable-setuid-sandbox` in application code, tests, and CI—and satisfy Ubuntu 24.04+/26.04 unprivileged user-namespace restrictions using a path-scoped AppArmor profile (`/opt/rs-chrome/*/chrome-linux64/chrome`).

## Considered Options

- **Disable the Chromium sandbox (`--no-sandbox`)**: avoids AppArmor and user-namespace setup in CI and headless Linux hosts, but removes renderer process isolation between untrusted game-host scripts and the game password.
- **Keep the sandbox mandatory**: uses the AppArmor profile on servers, disables `kernel.apparmor_restrict_unprivileged_userns` only on ephemeral CI `browser-tests` runners, and sets `RS_SKIP_BROWSER_TESTS=1` on sandbox-restricted non-browser runners.

## Consequences

- `rs-gamelink.service` cannot set `RestrictNamespaces=` or `SystemCallFilter=`, because Chromium's sandbox requires user/PID namespaces and its own seccomp filter.
- `/opt/rs-chrome` must stay `0750` `root:rsgame` (or `root:rsbot` in single-process mode) so unprivileged local users such as `rsbox` cannot execute the AppArmor-confined binary to gain user namespaces.
- 2026-12-02 note: gamelink refuses to launch Chromium while `PUPPETEER_DANGEROUS_NO_SANDBOX` holds any value, because puppeteer would then add the flag that turns the sandbox off; the error names this ADR.
