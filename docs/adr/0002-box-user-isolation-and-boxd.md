# Separate box Unix user and optional rs-boxd launcher

status: accepted

AI-written TypeScript runs as jobs inside Bun. Untrusted Discord and game chat text steers that AI, so jobs must never read bot secrets, `bot.sqlite`, or `/proc/<pid>/environ`. We run each job as a dedicated unprivileged Unix user (`BOX_USER`, `rsbox`) with an egress firewall and per-job cgroups. The bot launches jobs either through `sudo` or through the socket-activated `rs-boxd` daemon (`BOXD_SOCKET`).

## Considered Options

- **In-process Bun/VM isolation**: This option fails to block `/proc`, local filesystem reads, and runtime escapes. We reject it by refusing startup without `BOX_USER` unless `BOT_ALLOW_UNSANDBOXED=1` is set for local development.
- **`sudo`-based launcher only**: This avoids a root daemon, but forces `rs-discord-bot.service` to allow privilege elevation. As a result, the unit must omit `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`.
- **Optional socket-activated `rs-boxd`**: This moves `BOX_USER` spawning, per-job cgroup setup, and `TMPDIR` ownership behind a root Unix socket. That lets `rs-discord-bot.service` enable full systemd process hardening.

## Consequences

- Both launch modes must preserve identical child-supervision, grace escalation, cgroup reaping, and lockout verdicts.
- `src/box/` must never import `src/agent/`, keeping job execution and static preflight independent of AI loop state.
- 2026-12-02 note: `rs-boxd` runs as root. Because of that, `rs-boxd.service` runs a root-owned copy of `src/box/boxd.ts` and its imports in `/usr/local/lib/rs-boxd`, with `--config=/dev/null` and that directory as its working directory. It never runs the checkout that `rsbot` can write. Operators must install the copy again after each change to its files, and `scripts/server-deploy-check.sh` reports drift. `rs-boxd` also treats its own `JOB_*` values as a ceiling that the bot can only lower. `rs-boxd.service` sets `NoNewPrivileges=yes`, which its jobs inherit.
- 2026-12-02 note: The operator installs `rs-boxd.service`, `rs-boxd.socket`, and the `rs-discord-bot-boxd.conf` drop-in from their own clone over SSH, never from `/opt/rs-discord-bot`. If `rsbot` changes a unit file in the checkout, root never installs it and `scripts/server-deploy-check.sh` reports drift.
