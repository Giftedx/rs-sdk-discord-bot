# Separate box Unix user and optional rs-boxd launcher

status: accepted

AI-written TypeScript runs as jobs inside the Bun runtime and is steered by untrusted Discord and game chat text, so it must never read bot secrets, `bot.sqlite`, or `/proc/<pid>/environ`. We enforce execution as a dedicated unprivileged Unix user (`BOX_USER`, `rsbox`) paired with an egress firewall and per-job cgroups, launched either through `sudo` or through the socket-activated `rs-boxd` daemon (`BOXD_SOCKET`).

## Considered Options

- **In-process Bun/VM isolation**: insufficient against `/proc`, local filesystem access, and runtime escapes; rejected by refusing startup without `BOX_USER` unless `BOT_ALLOW_UNSANDBOXED=1` is explicitly set for local development.
- **`sudo`-based launcher only**: avoids a root daemon, but forces `rs-discord-bot.service` to allow privilege elevation and therefore omit `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`.
- **Optional socket-activated `rs-boxd`**: moves `BOX_USER` spawning, per-job cgroup setup, and `TMPDIR` ownership behind a root Unix socket so `rs-discord-bot.service` can enable full systemd process hardening.

## Consequences

- Both launch modes must preserve identical child-supervision, grace escalation, cgroup reaping, and lockout verdicts.
- `src/box/` must never import `src/agent/`, keeping job execution and static preflight independent of AI loop state.
- 2026-12-02 note: `rs-boxd` runs as root, so `rs-boxd.service` runs a root-owned copy of `src/box/boxd.ts` and its imports in `/usr/local/lib/rs-boxd` (with `--config=/dev/null` and that directory as its working directory), never the checkout that `rsbot` can write. The copy must be installed again after each change to its files; `scripts/server-deploy-check.sh` reports drift. `rs-boxd` also takes its own `JOB_*` values as a ceiling that the bot's per-job limits can only lower, and `rs-boxd.service` sets `NoNewPrivileges=yes`, which its jobs inherit.
- 2026-12-02 note: the operator installs `rs-boxd.service`, `rs-boxd.socket` and the `rs-discord-bot-boxd.conf` drop-in, like every other unit, from their own clone over SSH, never by a copy from `/opt/rs-discord-bot`. A unit file that `rsbot` changed in the checkout is then never installed as root, and `scripts/server-deploy-check.sh` reports it as drift.
