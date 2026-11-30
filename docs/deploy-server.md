# Deploy to your own server

This page explains how to prepare an Ubuntu server with `scripts/server-bootstrap.sh`, configure `BOX_USER` isolation, install the systemd units and firewalls, and update a live deployment.

Read [security.md](security.md) before you start. It states which machine to use and the known limits.

## Before you start

You need:

- A server running Ubuntu 26.04 LTS. This is the only tested version. The AppArmor profile uses `abi <abi/5.0>`.
- Enough CPU and RAM. The reference benchmark used 4 vCPU and 8 GB RAM, where one account used about 1.1 GB RAM and 67% of one core ([measurements.md](measurements.md)). Smaller servers are untested.
- An admin user reachable by SSH key with passwordless `sudo`. The bootstrap pipes scripts to `sudo` on standard input, so `sudo` has no terminal for a password prompt. Note that a stolen SSH key for that user gives root access.
- A clone of this repository on your own machine with git and an SSH client.
- Permission from the game server operator for any remote login. Read "Be a good guest on the demo world" in the [README](../README.md).

Replace these placeholders in the commands below:

- `<user>`: your admin user.
- `<server>`: the address of your server.
- `<branch>`: the branch that you deploy, normally `main`.

## Bootstrap the server

Run each command on your own machine from the root of your clone. Root must never execute copies of scripts stored under `/opt/rs-discord-bot`.

0. Optional: check SSH and `sudo` configuration (`facts` changes nothing):

   ```bash
   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap facts' < scripts/server-bootstrap.sh
   ```

1. Prepare the server (installs packages, `rsbot`, Bun 1.4.5, and `/home/rsbot/repo.git`; ends with `prepare done`):

   ```bash
   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap prepare' < scripts/server-bootstrap.sh
   ```

2. Push your local branch to the bare repository on the server:

   ```bash
   git push --receive-pack='sudo -u rsbot git-receive-pack' <user>@<server>:/home/rsbot/repo.git <branch>
   ```

   The server holds no GitHub credentials. It installs the commit that you pushed, while `vendor/rs-sdk` still clones from GitHub at the pinned commit.

3. Install the code and dependencies (`install` runs `git reset --hard` and `bun install --frozen-lockfile`; ends with `install done`):

   ```bash
   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap install <branch>' < scripts/server-bootstrap.sh
   ```

4. Install Chrome for Testing and the AppArmor profile (ends with `chrome done`):

   ```bash
   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap chrome' < scripts/server-bootstrap.sh
   ```

5. Run the test suite on the server. The browser tests confirm that the Chromium sandbox starts:

   ```bash
   ssh <user>@<server> "sudo -u rsbot -H bash -lc 'cd /opt/rs-discord-bot && \$HOME/.bun/bin/bun test'"
   ```

6. Create the game account file (`account` must match `^[a-z0-9]{1,12}$`; do not put your Discord server name in it):

   ```bash
   ssh <user>@<server> 'sudo -u rsbot bash -c "$(cat)" bootstrap create-account-env <account>' < scripts/server-bootstrap.sh
   ```

   This writes `RS_ACCOUNT` and a random 20-character `RS_PASSWORD` (`A-Za-z0-9`) to `/opt/rs-discord-bot/secrets/account.env` with mode `600`, refusing to overwrite an existing file.

7. Back up the account password to your password manager, then delete the temporary local copy:

   ```bash
   ( umask 077; ssh <user>@<server> 'sudo cat /opt/rs-discord-bot/secrets/account.env' > "$HOME/account.env" )
   ```

## Optional: first login on a game server

Only run this step if you have permission to log in to the configured game server. On the rs-sdk gateway, the first authenticated login with an unknown account name creates that account permanently.

To use your own remote server instead of the demo world, add `RS_SERVER_HOST`, `RS_GATEWAY_URL` (`wss://...`), and `RS_BOT_PAGE_URL` (`https://...`) to `secrets/account.env`. Never type a real password on a command line.

```bash
ssh <user>@<server> "sudo -u rsbot -H bash -lc 'cd /opt/rs-discord-bot && set -a && . secrets/account.env && set +a && RS_ALLOW_DEMO=1 \"\$HOME/.bun/bin/bun\" scripts/proxy-proof.ts demo'"
```

Remove `RS_ALLOW_DEMO=1` if you want a dry failure check first. See [development.md](development.md) for the expected JSON output.

## The box user

Without `BOX_USER`, jobs run as `rsbot` and can read `secrets/bot.env` and `/proc/<pid>/environ`. The bot refuses to start without `BOX_USER` unless `BOT_ALLOW_UNSANDBOXED=1` is set.

On the server as root, create `rsbox`, install `/usr/local/bin/bun`, and configure `sudoers` (unless you use optional `rs-boxd` below):

```bash
useradd -m -s /usr/sbin/nologin rsbox
chmod 755 /opt/rs-discord-bot
install -m 755 -o root -g root /home/rsbot/.bun/bin/bun /usr/local/bin/bun
echo 'rsbot ALL=(rsbox) NOPASSWD:SETENV: /usr/local/bin/bun, /usr/bin/pkill, /bin/sh' > /etc/sudoers.d/rsbox-jobs
chmod 440 /etc/sudoers.d/rsbox-jobs
visudo -cf /etc/sudoers.d/rsbox-jobs
```

`/bin/sh` in `sudoers` allows `rsbot` to clean up `rsbox`-owned `TMPDIR` or `scratchDir` directories after `EACCES`. If you enable socket-activated `rs-boxd.socket` and `rs-discord-bot-boxd.conf`, no `sudoers` entry is needed.

Keep `/opt/rs-discord-bot/secrets/` at mode `700` so `rsbox` cannot read it. After starting the bot or running `scripts/box-check.ts`, verify `BOX_USER=rsbox` isolation.

## Deploy scripts

Root units never execute scripts directly from `/opt/rs-discord-bot`, because `rsbot` owns that directory. Install root-owned copies into `/usr/local/sbin` for `rs-server-firewall`, `rs-server-backup`, and `rs-server-restore-test`:

```bash
ssh <user>@<server> 'sudo tee /usr/local/sbin/rs-server-firewall.new >/dev/null && sudo chmod 755 /usr/local/sbin/rs-server-firewall.new && sudo mv -f /usr/local/sbin/rs-server-firewall.new /usr/local/sbin/rs-server-firewall' < scripts/server-firewall.sh
ssh <user>@<server> 'sudo tee /usr/local/sbin/rs-server-backup.new >/dev/null && sudo chmod 755 /usr/local/sbin/rs-server-backup.new && sudo mv -f /usr/local/sbin/rs-server-backup.new /usr/local/sbin/rs-server-backup' < scripts/server-backup.sh
ssh <user>@<server> 'sudo tee /usr/local/sbin/rs-server-restore-test.new >/dev/null && sudo chmod 755 /usr/local/sbin/rs-server-restore-test.new && sudo mv -f /usr/local/sbin/rs-server-restore-test.new /usr/local/sbin/rs-server-restore-test' < scripts/server-restore-test.sh
```

Run standalone root maintenance scripts over SSH from your own clone:

```bash
ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
ssh <user>@<server> 'sudo bash -s -- [--apply]' < scripts/server-chrome-prune.sh
```

| Script | Unit or invocation | Behaviour |
|---|---|---|
| `scripts/server-firewall.sh` | `rsbox-egress.service`, `rsbox-egress-watch.timer`, `rsgame-egress.service`, `rsgame-egress-refresh.service`, `rsgame-egress.timer`, optional `ufw-rs-egress.conf` | Limits `rsbox` (`BOX_USERS`) to `127.0.0.1` on `PROXY_PORTS` (default `7790`) and drops IPv6. Limits `rsgame` to DNS (TCP/UDP 53 to `/etc/resolv.conf` nameservers including `127.0.0.53`), `ESTABLISHED,RELATED` replies, and TCP `443,7443` (plus explicit URL ports) to configured `RS_SERVER_HOST` hosts (read from env, `gamelink.env`, `account.env`, and per-guild `/etc/rs-gamelink/*.env`, skipping `.example` and symlinks). Reloading via `ExecReload=` (triggered hourly by `rsgame-egress.timer` -> `rsgame-egress-refresh.service`) re-inserts `RSBOX-EGRESS` and `RSGAME-EGRESS` above `ufw` rules without restarting bot or gamelink units. |
| `scripts/server-backup.sh` | `rs-backup.service`, `rs-backup.timer` | Daily backup of `secrets/`, `data/` (excluding `jobs`), and `/etc/rs-gamelink` to `/var/backups/rs-discord-bot`. Uses `sqlite3 .backup` or `bun:sqlite` `VACUUM INTO` (failing non-zero if `bot.sqlite` fails), verifies with `tar -tzf`, and optionally encrypts with `BACKUP_AGE_RECIPIENT`. Keeps `KEEP=14`. |
| `scripts/server-restore-test.sh` | `rs-restore-test.service`, `rs-restore-test.timer` | Weekly restore check in a temporary directory. Decrypts `.tar.gz.age` with `BACKUP_AGE_IDENTITY` if encrypted, rejects `-wal` sidecars beside `bot.sqlite`, and runs `PRAGMA integrity_check` plus table checks (rejecting 0-byte or 0-table databases). |
| `scripts/server-revision-check.sh` | `rs-revision-check.service`, `rs-revision-check.timer` | Fetches `/bot` (normalizing `client.js?v=...`) and hashes `client.js`. On change, logs `REVISION CHANGED`, writes `DATA_DIR/revision-changed` (read by the bot) and `RESTART_FILE` (`/opt/rs-discord-bot/data/revision-restart` by default, consumed by root `ExecStartPost=+` to `try-restart` `rs-gamelink.service` and active `rs-gamelink@*.service` instances). |
| `scripts/server-alert.sh` | `rs-alert@.service` (`OnFailure=`) | Runs as `rsbot`. Waits `300` s (`10` s if already `failed`) and posts one hourly alert to `ALERT_CHANNEL_ID`. Refuses `DISCORD_CHANNEL_ID` and player channels in `GUILDS_FILE`. |
| `scripts/server-chrome-prune.sh` | Run over SSH as root | Lists (or deletes with `--apply`) unused versions under `/opt/rs-chrome` and stale `.download.*` directories older than 60 minutes, preserving versions in `RS_CHROME_PATH` or active `/proc` mappings. |
| `scripts/server-deploy-check.sh` | Run over SSH as root | Read-only check comparing SHA-256 of `/usr/local/sbin/rs-server-*`, `/etc/systemd/system/{rs-,rsbox-,rsgame-}*.{service,timer,socket}`, `/etc/apparmor.d/rsbot-chrome-for-testing`, and `/usr/local/bin/bun` against `/opt/rs-discord-bot`, plus `systemd-analyze verify`. Exits 1 on drift. |

## Choose one-process or split mode

Install **one** of `rs-discord-bot-single.service` (bot and browser in one process) or `rs-discord-bot.service` + `rs-gamelink.service` (recommended split mode where `rsbot` holds no game password and runs no browser).

First prepare `data/`, `secrets/bot.env`, and the box egress firewall as `rsbot` / admin:

1. As `rsbot` in `/opt/rs-discord-bot`, create `data/`:

   ```bash
   mkdir -p /opt/rs-discord-bot/data && chmod 755 /opt/rs-discord-bot/data
   ```

2. Write `/opt/rs-discord-bot/secrets/bot.env` (`chmod 600`) with at least:
   - `DISCORD_TOKEN`
   - `DISCORD_CHANNEL_ID` (unless using `GUILDS_FILE`)
   - `DISCORD_ALLOWED_ROLE_ID` or `DISCORD_ALLOW_EVERYONE=1` (unless using `GUILDS_FILE`)
   - `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`)
   - `BOX_USER=rsbox`
   - `RS_ALLOW_DEMO=1` (if using the demo world)
   - For split mode only: `GAMELINK_SOCKET=/run/rs-gamelink/gamelink.sock` and `GAMELINK_TOKEN_FILE=/etc/rs-gamelink/token` (remove `RS_PASSWORD` from `secrets/bot.env`).

3. Install and enable the box egress firewall before starting either bot unit (both units set `Requires=rsbox-egress.service`):

   ```bash
   sudo cp /opt/rs-discord-bot/deploy/systemd/rsbox-egress.service /opt/rs-discord-bot/deploy/systemd/rsbox-egress-watch.service /opt/rs-discord-bot/deploy/systemd/rsbox-egress-watch.timer /etc/systemd/system/
   sudo mkdir -p /etc/systemd/system/ufw.service.d
   sudo cp /opt/rs-discord-bot/deploy/systemd/ufw-rs-egress.conf /etc/systemd/system/ufw.service.d/rs-egress.conf
   sudo systemctl daemon-reload
   sudo systemctl enable --now rsbox-egress.service rsbox-egress-watch.timer
   ```

### One-process mode

```bash
sudo cp /opt/rs-discord-bot/deploy/systemd/rs-discord-bot-single.service /opt/rs-discord-bot/deploy/systemd/rs-alert@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rs-discord-bot-single
journalctl -u rs-discord-bot-single -f
```

### Split mode

In split mode, `rsgame` runs `src/gamelink/main.ts` with game passwords and Chromium, while `rsbot` runs `src/bot/main.ts` with the Discord token and API key. The two processes communicate over `/run/rs-gamelink/gamelink.sock` with a bearer token in `/etc/rs-gamelink/token`.

| File or socket | Owner and mode | `rsgame` | `rsbot` | `rsbox` |
|---|---|---|---|---|
| `/etc/rs-gamelink/` | `root:rsgate` 750 | enter | enter | no |
| `/etc/rs-gamelink/account.env` | `rsgame:rsgame` 600 | read | no | no |
| `/etc/rs-gamelink/gamelink.env` | `root:rsgame` 640 | read | no | no |
| `/etc/rs-gamelink/token` | `root:rsgate` 640 | read | read | no |
| `/run/rs-gamelink/` | `rsgame:rsgate` 750 | write | enter | no |
| `/run/rs-gamelink/gamelink.sock` | `rsgame:rsgate` 660 | listen | connect | no |
| `/opt/rs-chrome/` | `root:rsgame` 750 (`root:root` 755/644 inside) | enter, exec | no | no |
| `/opt/rs-discord-bot/secrets/` | `rsbot` 700 | no | read | no |
| `/opt/rs-discord-bot/server.env` | `rsbot` 640 | no | read | no |

Run these steps as root on the server (after creating `rsbox` and `/usr/local/bin/bun`):

1. Create `rsgate` and `rsgame`, and grant Chrome access:

   ```bash
   groupadd --system rsgate
   useradd -m -s /usr/sbin/nologin rsgame
   usermod -aG rsgate rsgame
   usermod -aG rsgate rsbot
   install -d -m 700 -o rsgame -g rsgame /home/rsgame/.cache
   chown root:rsgame /opt/rs-chrome && chmod 750 /opt/rs-chrome
   ```

2. Verify directory permissions (`/opt/rs-discord-bot` must stay mode `755`; earlier Bun 1.3.14 crashed on `751` when loading `puppeteer`):

   ```bash
   chmod 755 /opt/rs-discord-bot
   sudo -u rsgame test -r /opt/rs-discord-bot/src/gamelink/main.ts && echo repo-ok
   sudo -u rsgame test -r /opt/rs-discord-bot/secrets/bot.env || echo secrets-closed
   ```

   Expected output: `repo-ok` and `secrets-closed`.

3. Move `account.env` to `/etc/rs-gamelink/account.env` and create the shared socket token:

   ```bash
   install -d -m 750 -o root -g rsgate /etc/rs-gamelink
   mv /opt/rs-discord-bot/secrets/account.env /etc/rs-gamelink/account.env
   chown rsgame:rsgame /etc/rs-gamelink/account.env
   chmod 600 /etc/rs-gamelink/account.env
   ( umask 027; openssl rand -hex 32 > /etc/rs-gamelink/token )
   chown root:rsgate /etc/rs-gamelink/token
   chmod 640 /etc/rs-gamelink/token
   ```

   With `GUILDS_FILE`, put every `passwordEnv` variable in `/etc/rs-gamelink/account.env` and remove them from `secrets/bot.env`.

4. Write `/etc/rs-gamelink/gamelink.env` (`root:rsgame`, mode `640`) matching `secrets/bot.env` on shared game settings:

   | Variable | Gamelink (`gamelink.env` / `account.env`) | Bot (`secrets/bot.env`) |
   |---|---|---|
   | `RS_ACCOUNT` | in `account.env` | yes, without `GUILDS_FILE` |
   | `RS_SERVER_HOST`, `RS_GATEWAY_URL`, `RS_BOT_PAGE_URL`, `RS_ALLOW_DEMO` | yes | yes |
   | `GUILDS_FILE`, `PROXY_PORT` | yes (`GUILDS_FILE` readable by `rsgame` and `rsbot`) | yes |
   | `RS_CHROME_PATH` (copy from `server.env`), `RS_FPS`, `GAMELINK_IDLE_GUARD` | yes | no |
   | `DISCORD_CARDS` | yes | yes |

5. Install and start `rsgame-egress`, `rs-gamelink`, `rs-discord-bot`, and `rs-alert@.service`:

   ```bash
   cp /opt/rs-discord-bot/deploy/systemd/rs-gamelink.service \
      /opt/rs-discord-bot/deploy/systemd/rsgame-egress.service \
      /opt/rs-discord-bot/deploy/systemd/rsgame-egress-refresh.service \
      /opt/rs-discord-bot/deploy/systemd/rsgame-egress.timer \
      /opt/rs-discord-bot/deploy/systemd/rs-discord-bot.service \
      /opt/rs-discord-bot/deploy/systemd/rs-alert@.service \
      /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now rsgame-egress.service rsgame-egress.timer
   systemctl enable --now rs-gamelink
   systemctl enable --now rs-discord-bot
   ```

   Gamelink logs `listening on /run/rs-gamelink/gamelink.sock`, and the bot logs `game parts in the gamelink process at /run/rs-gamelink/gamelink.sock`.

6. Verify secret isolation:

   ```bash
   ls -ld /run/rs-gamelink /run/rs-gamelink/gamelink.sock
   sudo -u rsbot test -r /etc/rs-gamelink/account.env || echo bot-cannot-read-password
   sudo -u rsbox test -r /etc/rs-gamelink/token || echo box-cannot-read-token
   sudo -u rsbot curl -s -o /dev/null -w '%{http_code}\n' --unix-socket /run/rs-gamelink/gamelink.sock http://gamelink/guilds/main/status
   tr '\0' '\n' < /proc/$(pgrep -u rsbot -f src/bot/main.ts | head -n 1)/environ | grep -c '^RS_PASSWORD='
   ```

   Expected output: `drwxr-x--- rsgame rsgate`, `srw-rw---- rsgame rsgate`, `bot-cannot-read-password`, `box-cannot-read-token`, `401`, and `0`.

Split-mode runtime behaviour:

- Stopping `rs-discord-bot` drains running jobs while keeping game accounts logged in. Stopping `rs-gamelink` logs accounts out.
- `systemctl kill -s HUP rs-gamelink` logs every tab out, clears `login_refused`, and logs back in using the in-memory password. After editing `/etc/rs-gamelink/account.env`, run `systemctl restart rs-gamelink`.
- `systemctl kill -s USR1 rs-gamelink` reconnects every proxy to the gateway immediately (trying the direct port `7443` first before falling back to the relay URL).
- Gamelink takes a per-socket lock file (`gamelink.lock` beside `gamelink.sock`, or `<name>.lock` beside `<name>.sock` when using `rs-gamelink@.service`), rotates the `bootToken` on start and after every job (`POST /guilds/:name/job`), waits up to 30 s for in-flight actions (`POST /guilds/:name/idle`), and exposes `GET /health`, `GET /events` (SSE), and `GET /guilds/:name/portrait`.
- After `"Invalid username or password"`, `"account has been disabled"`, `"need a members account"`, or `"standing in a members-only area"`, the tab enters `login_refused` and stops retries until gamelink restarts or receives `SIGHUP`.

### Optional: socket-activated `rs-boxd`

To run jobs without `sudo` so `rs-discord-bot.service` can enable `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`:

```bash
sudo cp /opt/rs-discord-bot/deploy/systemd/rs-boxd.service /opt/rs-discord-bot/deploy/systemd/rs-boxd.socket /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/rs-discord-bot.service.d
sudo cp /opt/rs-discord-bot/deploy/systemd/rs-discord-bot-boxd.conf /etc/systemd/system/rs-discord-bot.service.d/boxd.conf
sudo systemctl daemon-reload
sudo systemctl enable --now rs-boxd.socket
sudo systemctl restart rs-discord-bot
```

Note that `rs-boxd.service` does not load `secrets/bot.env`. It reads `BOX_USER`, `BOX_BUN_PATH`, `BOXD_SOCKET`, `BOXD_TMP_DIR` (default `/run/rs-boxd/tmp`), `BOXD_ALLOWED_ROOT` (default `rs-boxd`'s working directory `/opt/rs-discord-bot`, rejecting `file` or `cwd` paths outside it), `JOB_MEMORY_MB`, `JOB_PIDS`, and `JOB_CPU_PERCENT` from its own systemd environment. Use `sudo systemctl edit rs-boxd.service` if you customize any of those values. Because `rs-boxd` runs every job as that single `BOX_USER`, per-guild `boxUser` overrides in `GUILDS_FILE` do not apply when `BOXD_SOCKET` is enabled.

### Timers and backups

Create `/var/backups/rs-discord-bot` before enabling `rs-backup.timer` (`rs-backup.service` sets `ReadWritePaths=/var/backups/rs-discord-bot` and fails with `226/NAMESPACE` on first run if the directory does not exist), then install the operational timers:

```bash
sudo install -d -m 700 -o root -g root /var/backups/rs-discord-bot
sudo cp /opt/rs-discord-bot/deploy/systemd/rs-backup.service /opt/rs-discord-bot/deploy/systemd/rs-backup.timer \
  /opt/rs-discord-bot/deploy/systemd/rs-restore-test.service /opt/rs-discord-bot/deploy/systemd/rs-restore-test.timer \
  /opt/rs-discord-bot/deploy/systemd/rs-revision-check.service /opt/rs-discord-bot/deploy/systemd/rs-revision-check.timer \
  /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rs-backup.timer rs-restore-test.timer rs-revision-check.timer
```

To enable `age` backup encryption, add `BACKUP_AGE_RECIPIENT` to `rs-backup.service` and `BACKUP_AGE_IDENTITY` to `rs-restore-test.service` via `sudo systemctl edit <unit>` (neither unit loads `secrets/bot.env`). Because `rs-restore-test.service` sets `ProtectHome=yes` and `ProtectSystem=strict`, store the `BACKUP_AGE_IDENTITY` key file outside `/root`, `/home`, and `/etc/rs-gamelink` (for example `/etc/rs-backup-age.key`, mode `600` owned by `root:root`). `scripts/server-backup.sh` resolves `DATA_DIR` from its environment or `ENV_FILE` (`/opt/rs-discord-bot/secrets/bot.env` by default, resolving relative paths under `/opt/rs-discord-bot`) and archives it as `data/`; `scripts/server-restore-test.sh` checks `DB_REL` (`data/bot.sqlite` by default). If you change `DATA_DIR` from `data`, update the matching `ReadWritePaths=` or `Environment=` settings in `rs-discord-bot.service`, `rs-revision-check.service` (and set `RESTART_FILE` if moving `revision-restart` away from `/opt/rs-discord-bot/data/revision-restart`), `rs-alert@.service`, `rs-backup.service` (`DATA_DIR` / `ReadWritePaths=`), and `rs-restore-test.service` (`DB_REL` if the relative database path inside `data/` changes), plus `BOXD_ALLOWED_ROOT` in `rs-boxd.service` if `DATA_DIR` moves outside `/opt/rs-discord-bot`.

## Several channels

Configure `GUILDS_FILE` as described in [running-the-bot.md#multi-guild-configuration-guilds_file](running-the-bot.md#multi-guild-configuration-guilds_file). Place `GUILDS_FILE` where both `rsgame` and `rsbot` can read it (for example `/etc/rs-gamelink/guilds.json`, `root:rsgate`, mode `640`).

Size `MemoryMax` in `rs-gamelink.service` for the guild count (~1 GB per guild including `/dev/shm` Chrome pages; the default `3584M` fits 1 to 3 guilds). Alternatively, run one browser per guild with `rs-gamelink@.service` (`GAMELINK_GUILD=%i`, `GAMELINK_SOCKET=/run/rs-gamelink/%i.sock`, optional `/etc/rs-gamelink/%i.env`) paired with `gamelinkSocket` in `GUILDS_FILE`. Note that `rs-revision-check.service`'s `ExecStartPost=` already runs `try-restart` on both `rs-gamelink.service` and any active `rs-gamelink@*.service` instances, whereas `rs-discord-bot.service` sets `Wants=rs-gamelink.service`, so add a drop-in on `rs-discord-bot.service` if you replace `rs-gamelink.service` with per-guild instances.

Also update `BOX_USERS` and `PROXY_PORTS` on `rsbox-egress.service` via `sudo systemctl edit rsbox-egress.service` to cover every box user and `PROXY_PORT` through `PROXY_PORT + guilds - 1`.

## Update a running server

Run these commands from your local clone with the target commit on `main`:

1. Run `bun run check` locally. Do not deploy a failing commit.
2. Push to the server bare repository:

   ```bash
   git push --receive-pack='sudo -u rsbot git-receive-pack' <user>@<server>:/home/rsbot/repo.git main
   ```

3. Update the checkout and frozen dependencies (`secrets/` and `data/` are preserved):

   ```bash
   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap install main' < scripts/server-bootstrap.sh
   ```

4. If `deploy/systemd/`, `scripts/server-firewall.sh`, `scripts/server-backup.sh`, or `scripts/server-restore-test.sh` changed, reinstall the updated unit files (followed by `sudo systemctl daemon-reload`) or `/usr/local/sbin/` copies.
5. If `CHROME_VERSION` in `scripts/server-bootstrap.sh` changed, run phase `chrome`. If `BUN_VERSION` changed, run phase `prepare`, stop the bot, and update `/usr/local/bin/bun` (`sudo install -m 755 -o root -g root /home/rsbot/.bun/bin/bun /usr/local/bin/bun`).
6. Restart the services (stop the bot first while gamelink still responds):

   ```bash
   ssh <user>@<server> 'sudo systemctl stop rs-discord-bot && sudo systemctl restart rs-gamelink && sudo systemctl start rs-discord-bot'
   ```

7. Inspect logs and run the drift check:

   ```bash
   ssh <user>@<server> 'journalctl -u rs-discord-bot -u rs-gamelink --since -5min --no-pager'
   ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
   ```

## Bootstrap reference

### What the bootstrap changes

| Phase | Runs as | Changes |
|---|---|---|
| `facts` | root | Prints CPU count, memory, disk, kernel, OS, and two sysctl values. Changes nothing. |
| `prepare` | root | Installs `git`, `unzip`, `curl`, `ca-certificates`, and Chrome libraries via `apt`. Creates `rsbot` with no sudo right. Installs Bun 1.4.5 (verified against `BUN_ZIP_SHA256`) into `/home/rsbot/.bun/bin`. Creates `/home/rsbot/repo.git`. |
| `install <branch>` | root, and `rsbot` | Clones or resets `/opt/rs-discord-bot` (owner `rsbot`, mode `755`) with submodules. Creates `secrets/` (mode `700`) and `measurements/raw/`. Runs `bun install --frozen-lockfile` with `PUPPETEER_SKIP_DOWNLOAD=1` and removes `/home/rsbot/.cache/puppeteer`. |
| `chrome` | root | Downloads Chrome for Testing to `/opt/rs-chrome/<version>/chrome-linux64/` (`root:root` `755`/`644`, `/opt/rs-chrome` `0750` `root:<group>`), verifies `CHROME_ZIP_SHA256`, installs and loads `/etc/apparmor.d/rsbot-chrome-for-testing`, writes `RS_CHROME_PATH` to `server.env` (and updates `/etc/rs-gamelink/gamelink.env` if present), and adds `server.env` sourcing to `/home/rsbot/.profile`. |
| `create-account-env <account>` | `rsbot` | Writes `/opt/rs-discord-bot/secrets/account.env` (mode `600`) once. |

The bootstrap changes no sysctl value and installs no firewall.

### How root runs the script

Your machine streams the script over SSH to `sudo bash -c "$(cat)"`. Root never reads a copy inside `/opt/rs-discord-bot`, because `rsbot` can write to that directory.

### The AppArmor profile

Ubuntu 26.04 sets `kernel.apparmor_restrict_unprivileged_userns = 1`, which blocks the Chromium sandbox unless the binary has an AppArmor profile with `userns,`. Phase `chrome` installs `/etc/apparmor.d/rsbot-chrome-for-testing` (identical to `deploy/apparmor/rsbot-chrome-for-testing`) for `/opt/rs-chrome/*/chrome-linux64/chrome`.

Residual risk: the profile uses `flags=(unconfined)` with `userns,` and does not confine Chrome itself. Any process in the owning group (`rsgame` in split mode, `rsbot` in single-process mode) could gain user namespaces via that binary (for example through `LD_PRELOAD`). Split mode blocks `rsbot` and `rsbox` from `/opt/rs-chrome` with `InaccessiblePaths=-/opt/rs-chrome` and blocks `rsbox` with `RestrictNamespaces=yes` when using `rs-boxd`. See [security.md](security.md).

### The Chrome download and its checksum

Chrome for Testing publishes no SHA-256 checksums. `CHROME_ZIP_SHA256` in `scripts/server-bootstrap.sh` is trust on first use, verified against the storage `x-goog-hash` MD5 header at pin time:

```bash
cd "$(mktemp -d)"
url=https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.88/linux64/chrome-linux64.zip
curl -fsSL -o chrome-linux64.zip "$url"
openssl dgst -md5 -binary chrome-linux64.zip | base64
curl -sI "$url" | grep -i x-goog-hash
sha256sum chrome-linux64.zip
```

When a puppeteer update changes the Chrome version, update `CHROME_VERSION` and `CHROME_ZIP_SHA256` in `scripts/server-bootstrap.sh` (`bun test` verifies the match), run phase `chrome`, and prune old copies with `scripts/server-chrome-prune.sh --apply`.

## Undo every change

Save `secrets/account.env` or `/etc/rs-gamelink/account.env` first if you want to keep the game account.

```bash
sudo apparmor_parser -R /etc/apparmor.d/rsbot-chrome-for-testing
sudo rm /etc/apparmor.d/rsbot-chrome-for-testing
sudo rm -r /opt/rs-chrome /opt/rs-discord-bot
sudo userdel -r rsbot
```

## Hardening advice

- Allow SSH login with keys only and forbid root SSH login.
- Keep `ufw` active allowing inbound SSH only (`scripts/server-firewall.sh apply`).
- Protect the admin SSH key, because passwordless `sudo` gives root.
- Do not grant shell logins on the server to untrusted users.
- Install OS security updates regularly.
