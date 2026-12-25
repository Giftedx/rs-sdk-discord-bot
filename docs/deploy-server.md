# Deploy to your own server

Use a dedicated Ubuntu host for a shared channel. Read the [security model](security.md) first. The bot runs AI-written code on this host.

For a first test without a server, use the [local smoke test](running-the-bot.md#smoke-test-without-discord).

| Task | Where to start |
|---|---|
| Host a channel | [Create the Discord application](running-the-bot.md#make-the-discord-application), then follow [Before you start](#before-you-start) in order. |
| Choose a deployment | [Compare the modes](#choose-one-process-or-split-mode). In [split mode](#split-mode), only gamelink needs the game password. |
| Add a channel | [Keep the original guild data](running-the-bot.md#stored-data-and-upgrades), then [configure several channels](#several-channels). |
| Maintain a host | [Timers and backups](#timers-and-backups) · [Restore a backup](#restore-a-backup) · [Update a running server](#update-a-running-server) |
| Diagnose a failure | [Bot symptoms](running-the-bot.md#troubleshooting) · [Deployment checks](#deploy-scripts) · [Box isolation](#the-box-user) |

## Before you start

You need:

- A server running Ubuntu 26.04 LTS. This is the only tested version. The AppArmor profile uses `abi <abi/5.0>`.
- Enough CPU and RAM. The [reference server](measurements.md) had 4 vCPU and 8 GB of RAM. One account used about 1.1 GB of RAM and 67% of one core. No test covered smaller servers.
- An admin user reachable by SSH key with passwordless `sudo`. The bootstrap pipes scripts to `sudo` on standard input, so `sudo` has no terminal for a password prompt. Note that a stolen SSH key for that user gives root access.
- A clone of this repository on your own machine with git and an SSH client.
- A Bash shell on your own machine. The commands do not run in PowerShell. On Windows, use Git Bash.
- Permission from the game server operator for any remote login. Read [Be a good guest on the demo world](../README.md#be-a-good-guest-on-the-demo-world).
- A [Discord application and player role](running-the-bot.md#make-the-discord-application) and an Anthropic API key or bearer token. Check your [spend limits](running-the-bot.md#settings-reference) before you start the bot.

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

1. Prepare the server. This phase installs packages and creates `rsbot` and `/home/rsbot/repo.git`. It installs Bun 1.5.0 at `/usr/local/bin/bun` for root and gives `rsbot` a copy. Check for `prepare done`.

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

6. Create the game account file. The account name must match `^[a-z0-9]{1,12}$`. Do not use the Discord name of your guild.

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

Phase `prepare` checked the archive against `BUN_ZIP_SHA256` and installed `/usr/local/bin/bun`. Jobs and systemd units use that root-owned binary. Never replace it with the copy that `rsbot` can change.

As root on the server, create `rsbox`. The block below uses `sudo` to start jobs. If you use [rs-boxd](#optional-socket-activated-rs-boxd), skip the `usermod` line and the three `sudoers` commands.

```bash
useradd -m -s /usr/sbin/nologin rsbox
usermod -aG rsbox rsbot
chmod 755 /opt/rs-discord-bot
echo 'rsbot ALL=(rsbox) NOPASSWD:SETENV: /usr/local/bin/bun, /usr/bin/pkill, /bin/sh' > /etc/sudoers.d/rsbox-jobs
chmod 440 /etc/sudoers.d/rsbox-jobs
visudo -cf /etc/sudoers.d/rsbox-jobs
```

With `rsbot` in the group of `rsbox`, the job runner gives each job `TMPDIR` that group and mode `0770`. Without it, every job `TMPDIR` is world-writable (`01777`), and the bot logs that at error level once per job runner. A new group applies when the bot starts, so restart the bot if it already runs.

The `sudoers` entry permits `/bin/sh` for two tasks.

- Without a job cgroup, the runner starts each job with `sudo -u rsbox -- /bin/sh -c 'ulimit -f 65536; exec "$@"' ...`. This limits each file to 32 MB.
- After `EACCES`, `rsbot` uses the shell to remove `TMPDIR` or `scratchDir` directories that `rsbox` owns.

With `rs-boxd.socket` and `rs-discord-bot-boxd.conf`, you can omit the `sudoers` entry and group membership. `rs-boxd` creates each job’s `TMPDIR` for `rsbox` with mode `0700`.

In `sudo` mode, repeat these steps for each additional `boxUser` in `GUILDS_FILE`. Create the user and run `usermod -aG <boxUser> rsbot`. Add that user to the `sudoers` Runas list, for example `(rsbox, rsbox2)`.

Keep `/opt/rs-discord-bot/secrets/` at mode `700` so `rsbox` cannot read it.

**Stop the bot before the isolation check.** In `sudo` mode the runner kills every `rsbox` process after each job. The check would kill an active bot job. If the bot runs, use `sudo systemctl stop rs-discord-bot` first. In one-process mode, use `sudo systemctl stop rs-discord-bot-single`.

While the bot is stopped, run `scripts/box-check.ts` as `rsbot` without a game connection. Restart the bot after the check if it ran before.

```bash
ssh <user>@<server> "sudo -u rsbot -H bash -lc 'cd /opt/rs-discord-bot && BOX_USER=rsbox \$HOME/.bun/bin/bun scripts/box-check.ts'"
```

The check prints one JSON line. Exit code 0 means the job ran as `rsbox` and could read the code. It could not read `secrets/` or the bot’s environment. It left no process behind.

At each start the bot itself runs Bun once as every box user, with the command of a job. When that fails, the log and an alert in `ALERT_CHANNEL_ID` name the user and the reason. When no guild can run a job, the bot refuses to start.

## Deploy scripts

Root units never execute scripts from `/opt/rs-discord-bot` because `rsbot` owns that directory. Install root-owned copies of `rs-server-firewall`, `rs-server-backup` and `rs-server-restore-test` in `/usr/local/sbin`. [Socket-activated rs-boxd](#optional-socket-activated-rs-boxd) uses its own root-owned copy under `/usr/local/lib/rs-boxd`.

Run these commands on your machine from the root of your clone at the version you deployed.

```bash
ssh <user>@<server> 'sudo tee /usr/local/sbin/rs-server-firewall.new >/dev/null && sudo chmod 755 /usr/local/sbin/rs-server-firewall.new && sudo mv -f /usr/local/sbin/rs-server-firewall.new /usr/local/sbin/rs-server-firewall' < scripts/server-firewall.sh
ssh <user>@<server> 'sudo tee /usr/local/sbin/rs-server-backup.new >/dev/null && sudo chmod 755 /usr/local/sbin/rs-server-backup.new && sudo mv -f /usr/local/sbin/rs-server-backup.new /usr/local/sbin/rs-server-backup' < scripts/server-backup.sh
ssh <user>@<server> 'sudo tee /usr/local/sbin/rs-server-restore-test.new >/dev/null && sudo chmod 755 /usr/local/sbin/rs-server-restore-test.new && sudo mv -f /usr/local/sbin/rs-server-restore-test.new /usr/local/sbin/rs-server-restore-test' < scripts/server-restore-test.sh
```

For each unit and drop-in, the steps below use `sudo tee` to write a `.new` file from your clone. They set mode `644`, then use `mv`. Phase `chrome` installs the AppArmor profile from the script text your machine sends. Root never installs a unit, drop-in, deploy script, `rs-boxd` copy or AppArmor profile that `rsbot` can write.

A change to one of these files in `/opt/rs-discord-bot` shows as drift in `scripts/server-deploy-check.sh`. The `DRIFT` line gives the SHA-256 of the installed file and the server checkout. Compare the installed SHA-256 with `sha256sum` for the file in your clone at the deployed version. If they match, the server checkout changed. A reinstall cannot clear that report. Treat `rsbot` as potentially compromised. Reset the checkout with phase `install` ([bootstrap step 3](#bootstrap-the-server)).

If the installed file differs from your trusted copy, reinstall it from your clone. Never copy it from `/opt/rs-discord-bot`.

Run standalone root maintenance scripts over SSH from your own clone:

```bash
ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
ssh <user>@<server> 'sudo bash -s --' < scripts/server-chrome-prune.sh           # list old Chrome versions
ssh <user>@<server> 'sudo bash -s -- --apply' < scripts/server-chrome-prune.sh   # delete them
```

The [script reference](#deploy-script-reference) says what each script does.

### Close the other inbound ports

Do this before you start the bot. The command sets `ufw` to refuse all inbound connections except SSH, and loads the egress rules of `rsbox`. It finds the SSH port by itself. If `sshd` does not listen on that port, it changes nothing in `ufw`. Older `ufw` allow rules stay.

1. Open a second SSH session. Keep it open until a new login works after step 4.
2. Install `ufw` and the editor that this guide uses, if your image has none: `sudo apt-get install -y ufw nano`.
3. If other services on this host need inbound ports, allow each one first: `sudo ufw allow <port>/tcp`.
4. On your own machine, run:

   ```bash
   ssh <user>@<server> 'sudo /usr/local/sbin/rs-server-firewall apply'
   ```

5. Check the open ports on the server: `sudo ufw status`.

## Choose one-process or split mode

Install **one** of `rs-discord-bot-single.service` (bot and browser in one process) or `rs-discord-bot.service` + `rs-gamelink.service` (recommended split mode where `rsbot` holds no game password and runs no browser).

First prepare `data/`, `secrets/bot.env`, and the box egress firewall as `rsbot` / admin:

1. As `rsbot` in `/opt/rs-discord-bot`, create `data/`:

   ```bash
   mkdir -p /opt/rs-discord-bot/data && chmod 755 /opt/rs-discord-bot/data
   ```

2. Write `/opt/rs-discord-bot/secrets/bot.env`. The owner must be `rsbot` and the mode `600`, because `rs-alert@.service` reads the file as `rsbot`. This command makes the file if it is missing and opens it in an editor on the server, so no secret stands on a command line:

   ```bash
   ssh -t <user>@<server> "sudo -u rsbot bash -c 'umask 077; nano /opt/rs-discord-bot/secrets/bot.env'"
   ```

   A split-mode file for one channel looks like this. [`.env.example`](../.env.example) explains each value.

   ```ini
   DISCORD_TOKEN=<token>
   DISCORD_CHANNEL_ID=<channel id>
   DISCORD_ALLOWED_ROLE_ID=<role id>
   ANTHROPIC_API_KEY=<key>
   BOX_USER=rsbox
   RS_ACCOUNT=<account>
   RS_SERVER_HOST=<game host>
   RS_GATEWAY_URL=<wss URL of the gateway>
   RS_BOT_PAGE_URL=<https URL of the bot page>
   GAMELINK_SOCKET=/run/rs-gamelink/gamelink.sock
   GAMELINK_TOKEN_FILE=/etc/rs-gamelink/token
   ```

   For the demo world, and only with permission, replace the three lines of the game server with `RS_ALLOW_DEMO=1`. In one-process mode, leave out the two `GAMELINK_` lines.

   It needs at least:
   - `DISCORD_TOKEN`
   - `DISCORD_CHANNEL_ID` (unless using `GUILDS_FILE`)
   - `DISCORD_ALLOWED_ROLE_ID` or `DISCORD_ALLOW_EVERYONE=1` (unless using `GUILDS_FILE`)
   - `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`)
   - `BOX_USER=rsbox`
   - `RS_ALLOW_DEMO=1` (if using the demo world)
   - In split mode, set `GAMELINK_SOCKET=/run/rs-gamelink/gamelink.sock` and `GAMELINK_TOKEN_FILE=/etc/rs-gamelink/token`. Unless you use `GUILDS_FILE`, include `RS_ACCOUNT`. For your own game server, include `RS_SERVER_HOST`, `RS_GATEWAY_URL` and `RS_BOT_PAGE_URL`.

   In split mode, `rs-discord-bot.service` loads only `secrets/bot.env`. **Do not copy `RS_PASSWORD` into that file.** Step 3 of [Split mode](#split-mode) moves `account.env` to gamelink. The table in step 4 lists what each file needs.

3. Install and enable the box egress firewall before starting either bot unit (both units set `Requires=rsbox-egress.service`). Run these commands on your own machine from the root of your clone:

   ```bash
   for f in rsbox-egress.service rsbox-egress-watch.service rsbox-egress-watch.timer; do
     ssh <user>@<server> "sudo tee /etc/systemd/system/$f.new >/dev/null && sudo chmod 644 /etc/systemd/system/$f.new && sudo mv -f /etc/systemd/system/$f.new /etc/systemd/system/$f" < "deploy/systemd/$f"
   done
   ssh <user>@<server> 'sudo mkdir -p /etc/systemd/system/ufw.service.d && sudo tee /etc/systemd/system/ufw.service.d/rs-egress.conf.new >/dev/null && sudo chmod 644 /etc/systemd/system/ufw.service.d/rs-egress.conf.new && sudo mv -f /etc/systemd/system/ufw.service.d/rs-egress.conf.new /etc/systemd/system/ufw.service.d/rs-egress.conf' < deploy/systemd/ufw-rs-egress.conf
   ssh <user>@<server> 'sudo systemctl daemon-reload && sudo systemctl enable --now rsbox-egress.service rsbox-egress-watch.timer'
   ```

### One-process mode

Run these commands on your own machine from the root of your clone:

```bash
for f in rs-discord-bot-single.service rs-alert@.service; do
  ssh <user>@<server> "sudo tee /etc/systemd/system/$f.new >/dev/null && sudo chmod 644 /etc/systemd/system/$f.new && sudo mv -f /etc/systemd/system/$f.new /etc/systemd/system/$f" < "deploy/systemd/$f"
done
ssh <user>@<server> 'sudo systemctl daemon-reload && sudo systemctl enable --now rs-discord-bot-single'
ssh <user>@<server> 'journalctl -u rs-discord-bot-single -f'
```

### Split mode

In split mode, `rsgame` runs `src/gamelink/main.ts` with game passwords and Chromium. `rsbot` runs `src/bot/main.ts` with the Discord token and API key. The two processes communicate over `/run/rs-gamelink/gamelink.sock` with a bearer token in `/etc/rs-gamelink/token`.

| File or socket | Owner and mode | `rsgame` | `rsbot` | `rsbox` |
|---|---|---|---|---|
| `/etc/rs-gamelink/` | `root:rsgate` 750 | enter | enter | no |
| `/etc/rs-gamelink/account.env` | `rsgame:rsgame` 600 | read | no | no |
| `/etc/rs-gamelink/gamelink.env` | `root:rsgame` 640 | read | no | no |
| `/etc/rs-gamelink/token` | `root:rsgate` 640 | read | read | no |
| `/etc/rs-gamelink/guilds.json` (with `GUILDS_FILE`) | `root:rsgate` 640 | read | read | no |
| `/etc/rs-gamelink/<guild>.env` (with `rs-gamelink@.service`) | `root:rsgame` 640 | read | no | no |
| `/run/rs-gamelink/` | `rsgame:rsgate` 750 | write | enter | no |
| `/run/rs-gamelink/gamelink.sock` (or `<guild>.sock`) | `rsgame:rsgate` 660 | listen | connect | no |
| `/opt/rs-chrome/` | `root:rsgame` 750 (`root:root` 755/644 inside) | enter, exec | no | no |
| `/opt/rs-discord-bot/secrets/` | `rsbot` 700 | no | read | no |
| `/opt/rs-discord-bot/server.env` | `rsbot` 640 | no | read | no |

After you create `rsbox`, run these steps as root on the server. Phase `prepare` installed `/usr/local/bin/bun`.

1. Create `rsgate` and `rsgame`, and grant Chrome access:

   ```bash
   groupadd --system rsgate
   useradd -m -s /usr/sbin/nologin rsgame
   usermod -aG rsgate rsgame
   usermod -aG rsgate rsbot
   install -d -m 700 -o rsgame -g rsgame /home/rsgame/.cache
   chown root:rsgame /opt/rs-chrome && chmod 750 /opt/rs-chrome
   ```

2. Verify directory permissions. Keep `/opt/rs-discord-bot` at mode `755`. With mode `751`, Bun 1.3.14 crashed when it loaded `puppeteer`.

   ```bash
   chmod 755 /opt/rs-discord-bot
   sudo -u rsgame test -r /opt/rs-discord-bot/src/gamelink/main.ts && echo repo-ok
   sudo -u rsgame test -r /opt/rs-discord-bot/secrets/bot.env || echo secrets-closed
   ```

   Expected output: `repo-ok` and `secrets-closed`.

3. Move `account.env` to `/etc/rs-gamelink/account.env`. Create the shared socket token.

   Let `rsbot` read and remove the file in `secrets/`. Root writes a new file in its own directory. Since `rsbot` owns `secrets/`, it can put a symbolic link there. After a root `mv`, `chown` and `chmod` could follow that link to another file.

   ```bash
   install -d -m 750 -o root -g rsgate /etc/rs-gamelink
   ( umask 077; sudo -u rsbot cat /opt/rs-discord-bot/secrets/account.env > /etc/rs-gamelink/account.env ) && sudo -u rsbot rm /opt/rs-discord-bot/secrets/account.env
   chown rsgame:rsgame /etc/rs-gamelink/account.env
   chmod 600 /etc/rs-gamelink/account.env
   ( umask 027; openssl rand -hex 32 > /etc/rs-gamelink/token )
   chown root:rsgate /etc/rs-gamelink/token
   chmod 640 /etc/rs-gamelink/token
   ```

   With `GUILDS_FILE`, put every `passwordEnv` variable in `/etc/rs-gamelink/account.env` and remove them from `secrets/bot.env`.

4. Write `/etc/rs-gamelink/gamelink.env`, as root on the server:

   ```bash
   ( umask 027; touch /etc/rs-gamelink/gamelink.env )
   chown root:rsgame /etc/rs-gamelink/gamelink.env
   chmod 640 /etc/rs-gamelink/gamelink.env
   nano /etc/rs-gamelink/gamelink.env
   ```

   The shared game settings must match `secrets/bot.env`:

   | Variable | Gamelink (`gamelink.env` / `account.env`) | Bot (`secrets/bot.env`) |
   |---|---|---|
   | `RS_ACCOUNT` | In `account.env` without `GUILDS_FILE` | Required without `GUILDS_FILE` |
   | `RS_PASSWORD` or variables named by `passwordEnv` | In `account.env` only | Never |
   | `RS_SERVER_HOST`, `RS_GATEWAY_URL`, `RS_BOT_PAGE_URL` | For your own game server | Match gamelink |
   | `RS_ALLOW_DEMO` | Only for the demo world, with permission | Match gamelink |
   | `GUILDS_FILE` | For [several channels](#several-channels), readable by both users | Same file |
   | `PROXY_PORT`, `DISCORD_CARDS` | Optional | Match gamelink |
   | `RS_CHROME_PATH` | Copy the path from `server.env` | Omit |
   | `RS_FPS`, `GAMELINK_IDLE_GUARD` | Optional | Omit |

5. Install and start `rsgame-egress`, `rs-gamelink`, `rs-discord-bot`, and `rs-alert@.service`. Install the units on your own machine from the root of your clone:

   ```bash
   for f in rs-gamelink.service rsgame-egress.service rsgame-egress-refresh.service rsgame-egress.timer rs-discord-bot.service rs-alert@.service; do
     ssh <user>@<server> "sudo tee /etc/systemd/system/$f.new >/dev/null && sudo chmod 644 /etc/systemd/system/$f.new && sudo mv -f /etc/systemd/system/$f.new /etc/systemd/system/$f" < "deploy/systemd/$f"
   done
   ```

   Then, as root on the server, start them:

   ```bash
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

7. In the configured channel, check `/help` and then `/status` with the player role. If either fails, check [Discord access and registration](running-the-bot.md#troubleshooting).

**Split-mode runtime behaviour**

- Stopping `rs-discord-bot` drains running jobs while keeping game accounts logged in. Stopping `rs-gamelink` logs accounts out.
- With per-guild `rs-gamelink@<guild>` instances ([Several channels](#several-channels)), use the instance name in place of `rs-gamelink` in the commands below.
- `systemctl kill -s HUP rs-gamelink` logs every tab out, clears `login_refused`, and logs back in using the in-memory password. After editing `/etc/rs-gamelink/account.env`, run `systemctl restart rs-gamelink`.
- `systemctl kill -s USR1 rs-gamelink` reconnects every proxy to the gateway immediately. It tries direct port `7443` first, then the relay URL.
- The bot takes `DATA_DIR/bot.lock` (mode `600`) and reclaims a dead process’s lock. A second bot on that `DATA_DIR` exits with code 2 and `start refused: another bot runs (pid <pid>, lock <path>)`.
- Gamelink locks each socket with an adjacent file. It uses `gamelink.lock` for `gamelink.sock` and `<name>.lock` for `<name>.sock` under `rs-gamelink@.service`.
- Gamelink rotates the `bootToken` at startup and after each job (`POST /guilds/:name/job`). It waits up to 30 seconds for in-flight actions (`POST /guilds/:name/idle`). It exposes `GET /health`, `GET /events` (SSE), and `GET /guilds/:name/{portrait,outfit,chathead}`.
- After `"Invalid username or password"`, `"account has been disabled"`, `"need a members account"`, or `"standing in a members-only area"`, the tab enters `login_refused` and stops retries until gamelink restarts or receives `SIGHUP`.

### Optional: socket-activated `rs-boxd`

To run jobs without `sudo` so `rs-discord-bot.service` can enable `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`, enable `rs-boxd`. This section applies to split mode: its drop-in is for `rs-discord-bot.service`.

`rs-boxd.service` runs as root. It never runs the checkout that `rsbot` can write. Instead, root owns a copy of `src/box/boxd.ts` and its imports at the same paths under `/usr/local/lib/rs-boxd`. Directories use mode `755` and files use `644`. The unit starts there with `--config=/dev/null` so Bun reads no `bunfig.toml`. `BOXD_FILES` in `scripts/server-deploy-check.sh` lists the files.

1. With `GUILDS_FILE`, remove `boxUser` from every guild, or set it to `BOX_USER`. With `BOXD_SOCKET`, the bot refuses to start when the `boxUser` values differ from each other or from `BOX_USER`. `rs-boxd` runs every job as the `BOX_USER` of `rs-boxd.service` (`rsbox`), so keep `BOX_USER` in `secrets/bot.env` equal to it.
2. On your own machine, from the root of your clone, install the copy from the commit that you deployed. Root on the server extracts the files that your machine sends, never files from `/opt/rs-discord-bot`:

   ```bash
   git archive --format=tar <branch> -- src/box/boxd.ts src/box/cgroup.ts src/box/supervise.ts src/shared/config.ts src/shared/job-limits.ts src/shared/runtime.ts \
     | ssh <user>@<server> 'sudo sh -c "rm -rf /usr/local/lib/rs-boxd.new && install -d -m 755 -o root -g root /usr/local/lib/rs-boxd.new && tar -x -C /usr/local/lib/rs-boxd.new --no-same-owner --no-same-permissions -f - && find /usr/local/lib/rs-boxd.new -type d -exec chmod 755 {} + && find /usr/local/lib/rs-boxd.new -type f -exec chmod 644 {} + && rm -rf /usr/local/lib/rs-boxd && mv /usr/local/lib/rs-boxd.new /usr/local/lib/rs-boxd"'
   ```

3. On your own machine, from the root of your clone, install the units and the drop-in:

   ```bash
   for f in rs-boxd.service rs-boxd.socket; do
     ssh <user>@<server> "sudo tee /etc/systemd/system/$f.new >/dev/null && sudo chmod 644 /etc/systemd/system/$f.new && sudo mv -f /etc/systemd/system/$f.new /etc/systemd/system/$f" < "deploy/systemd/$f"
   done
   ssh <user>@<server> 'sudo mkdir -p /etc/systemd/system/rs-discord-bot.service.d && sudo tee /etc/systemd/system/rs-discord-bot.service.d/boxd.conf.new >/dev/null && sudo chmod 644 /etc/systemd/system/rs-discord-bot.service.d/boxd.conf.new && sudo mv -f /etc/systemd/system/rs-discord-bot.service.d/boxd.conf.new /etc/systemd/system/rs-discord-bot.service.d/boxd.conf' < deploy/systemd/rs-discord-bot-boxd.conf
   ```

4. Enable the socket and stop the bot. Until the next restart, the bot lacks the step 3 drop-in and still uses `sudo`. After each job it runs `pkill -u rsbox`. That kills the check’s jobs too. Even after the switch, `rs-boxd` refuses a second job while one runs.

   ```bash
   ssh <user>@<server> 'sudo systemctl daemon-reload && sudo systemctl enable --now rs-boxd.socket && sudo systemctl stop rs-discord-bot'
   ```

5. From your own machine, while the bot is stopped, check the copy and the isolation:

   ```bash
   ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
   ssh <user>@<server> "sudo -u rsbot -H bash -lc 'cd /opt/rs-discord-bot && BOX_USER=rsbox BOXD_SOCKET=/run/rs-boxd/boxd.sock \$HOME/.bun/bin/bun scripts/box-check.ts'"
   ```

   The drift check prints an `ok` line for each `rs-boxd:` file. With `BOXD_SOCKET`, `scripts/box-check.ts` sends jobs through `rs-boxd`. The `noNewPrivsInBoxdJob` check looks for `NoNewPrivs: 1` in `/proc/self/status` inside the job. If you changed `BOXD_TMP_DIR` in `rs-boxd.service`, supply the same `BOXD_TMP_DIR=` before the check. `tmpDirIsolated` compares the job’s `TMPDIR` with that value.

6. Start the bot, which now runs its jobs through `rs-boxd`:

   ```bash
   ssh <user>@<server> 'sudo systemctl start rs-discord-bot'
   ```

The copy does not track the checkout. After every deploy, stop the bot and repeat step 2. Then restart `rs-boxd.service` ([Update a running server](#update-a-running-server)). Step 2 removes the previous copy before it moves the new one into place. Any job that starts in that interval fails.

`scripts/server-deploy-check.sh` reports missing files, extra files and differences from `/opt/rs-discord-bot`. It also reports any file or directory that root does not own or that the group or others can write.

`rs-boxd.service` does not load `secrets/bot.env`. Use `sudo systemctl edit rs-boxd.service` to change its [settings](running-the-bot.md#settings-of-rs-boxd). The unit supplies these values.

- `BOX_USER=rsbox` and `BOX_BUN_PATH=/usr/local/bin/bun` select the job user and binary.
- `BOXD_SOCKET=/run/rs-boxd/boxd.sock` sets the socket path.
- `BOXD_ALLOWED_ROOT=/opt/rs-discord-bot` confines job `file` and `cwd` paths to that directory. Without it the allowed root defaults to the working directory, `/usr/local/lib/rs-boxd`.
- `BOXD_TMP_DIR=/run/rs-boxd/tmp` sets the base for job directories. `TemporaryFileSystem=` caps this path at 256 MB and `/tmp` and `/var/tmp` at 64 MB each. If you change `BOXD_TMP_DIR`, update `TemporaryFileSystem=` too. Otherwise job `TMPDIR` directories lose their cap.

**Job limits.** With a job cgroup (`Delegate=yes`), the bot sends `JOB_MEMORY_MB`, `JOB_PIDS` and `JOB_CPU_PERCENT` from `secrets/bot.env` with each job. The `JOB_*` settings in `rs-boxd.service` cap each value. By default these caps are 1024 MB, 256 processes and 100% of one core. If the bot sends no limits, `rs-boxd` applies its caps. Both processes accept the same ranges. Malformed or out-of-range values prevent `rs-boxd` from starting.

### Timers and backups

Create `/var/backups/rs-discord-bot` before you enable `rs-backup.timer`. The unit `rs-backup.service` sets `ReadWritePaths=/var/backups/rs-discord-bot`. If that directory does not exist, the first backup fails with `226/NAMESPACE`.

Run these commands on your machine from the root of your clone to prepare the directory and install the timers.

```bash
ssh <user>@<server> 'sudo install -d -m 700 -o root -g root /var/backups/rs-discord-bot'
for f in rs-backup.service rs-backup.timer rs-restore-test.service rs-restore-test.timer rs-revision-check.service rs-revision-check.timer; do
  ssh <user>@<server> "sudo tee /etc/systemd/system/$f.new >/dev/null && sudo chmod 644 /etc/systemd/system/$f.new && sudo mv -f /etc/systemd/system/$f.new /etc/systemd/system/$f" < "deploy/systemd/$f"
done
ssh <user>@<server> 'sudo systemctl daemon-reload && sudo systemctl enable --now rs-backup.timer rs-restore-test.timer rs-revision-check.timer'
```

**Encrypt backups.** Neither unit reads `secrets/bot.env`. Use `sudo systemctl edit <unit>` for each setting.

- In `rs-backup.service`, set `BACKUP_AGE_RECIPIENT` to the `age` public key.
- In `rs-restore-test.service`, set `BACKUP_AGE_IDENTITY` to the private key path. This unit uses `ProtectHome=yes` and `ProtectSystem=strict`. Store the `BACKUP_AGE_IDENTITY` key file outside `/root`, `/home` and `/etc/rs-gamelink` (for example `/etc/rs-backup-age.key`, mode `600`, owner `root:root`).

**Use a different data directory.** `scripts/server-backup.sh` reads `DATA_DIR` from its environment or `ENV_FILE` (default `/opt/rs-discord-bot/secrets/bot.env`). It resolves relative paths under `/opt/rs-discord-bot` and archives the directory as `data/`. The restore test checks `DB_REL` (default `data/bot.sqlite`).

If you change `DATA_DIR` from `data`, update `ReadWritePaths=` or `Environment=` as applicable.

- Check `rs-discord-bot.service`, `rs-alert@.service` and `rs-revision-check.service`. If you move `/opt/rs-discord-bot/data/revision-restart`, set `RESTART_FILE` for the revision check.
- In `rs-backup.service`, update `DATA_DIR` and `ReadWritePaths=`. If the database path inside `data/` changes, update `DB_REL` in `rs-restore-test.service`.
- If `DATA_DIR` moves outside `/opt/rs-discord-bot`, update `BOXD_ALLOWED_ROOT` in `rs-boxd.service`.

### Restore a backup

The header of `scripts/server-backup.sh` summarizes these steps. Run them as root on the server and replace `<time>`.

On a new server, run the bootstrap first. Create the users and groups for your mode. Install the deploy scripts and the `rs-boxd` copy if you use it. Check that `/usr/local/sbin/rs-server-backup` exists.

1. Stop the bot, gamelink (all `rs-gamelink@` instances too) and the timers. Stop any active backup, revision check or restore test.

   The quoted patterns match only units in memory. On a new server without these units, `systemctl` prints `not loaded` for each of the three explicit service names. This error is harmless. The command still stops the other units.

   ```bash
   systemctl stop 'rs-*.timer' 'rs-discord-bot*.service' 'rs-gamelink*.service' rs-backup.service rs-revision-check.service rs-restore-test.service
   ```

2. Extract the archive into an empty directory, not over the live files. Remove what an earlier restore left first:

   ```bash
   rm -rf /root/rs-restore /root/rs-restore.tar.gz
   install -d -m 700 /root/rs-restore
   tar -xzf /var/backups/rs-discord-bot/rs-discord-bot-<time>.tar.gz -C /root/rs-restore
   ```

   An encrypted archive (`.tar.gz.age`) needs the `age` identity first:

   ```bash
   age -d -i <identity file> -o /root/rs-restore.tar.gz /var/backups/rs-discord-bot/rs-discord-bot-<time>.tar.gz.age
   tar -xzf /root/rs-restore.tar.gz -C /root/rs-restore
   ```

3. Restore `secrets/` with the owner and mode from the bootstrap. Let `rsbot` write the files. Root only reads its copy in `/root/rs-restore` and removes the old directory.

   `rsbot` owns `/opt/rs-discord-bot` and can replace `secrets` with a symbolic link even between commands. A root `cp` or `mv` into that path could follow the link to a different target. So could a root `chmod` or `chown` without `-R`. GNU `chown -R` changes the link itself unless you add `-H` or `-L`. The `rm` command removes a link and never follows it.

   ```bash
   rm -rf /opt/rs-discord-bot/secrets
   tar -c -C /root/rs-restore secrets | sudo -u rsbot tar -x -C /opt/rs-discord-bot -f -
   sudo -u rsbot chmod 700 /opt/rs-discord-bot/secrets
   ```

4. Restore `data/` to `DATA_DIR` as `rsbot`, as in step 3. The default is `/opt/rs-discord-bot/data`. If `secrets/bot.env` sets `DATA_DIR`, use that path in all three places below. Resolve relative paths under `/opt/rs-discord-bot`.

   **Check the path before removal.** Use a direct child of `/opt/rs-discord-bot` or an external path under directories that only root can write. Root’s `rm` follows symbolic links in every part of the path but the last. As owner of `/opt/rs-discord-bot`, `rsbot` can replace any entry there with a link. For example, in `/opt/rs-discord-bot/state/data`, a link at `state` could redirect `rm` to another directory.

   Removal also clears old `-wal` and `-shm` files. The archive holds neither file.

   ```bash
   rm -rf /opt/rs-discord-bot/data && sudo -u rsbot mkdir /opt/rs-discord-bot/data && tar -c -C /root/rs-restore/data . | sudo -u rsbot tar -x -C /opt/rs-discord-bot/data -f -
   ```

   For a `DATA_DIR` outside `/opt/rs-discord-bot`, create it with `install -d -o rsbot -g rsbot -m 755 <DATA_DIR>` in place of the `sudo -u rsbot mkdir`.

5. Split mode only (the archive holds `rs-gamelink-etc/`): put the files of `/etc/rs-gamelink` back. The archive records root as the owner of every file, so this step sets the owners and modes:

   ```bash
   /usr/local/sbin/rs-server-backup restore-gamelink-etc /root/rs-restore
   ```

   It knows these names: `account.env` (`rsgame:rsgame` 600), `token` and `guilds.json` (`root:rsgate` 640), and every other `*.env`, such as `gamelink.env` and `<guild>.env` (`root:rsgame` 640). It installs any other regular file as `root:root` 600 and logs `warning: <name> is not a known gamelink file; set its owner by hand`. It skips symbolic links and directories with a warning, so put a subdirectory back by hand. It replaces files of the same name and deletes nothing.

6. Remove the extracted copy: `rm -rf /root/rs-restore /root/rs-restore.tar.gz`.
7. Start the units of your mode, then the timers. After three failed starts in 10 minutes, systemd refuses your start too (`Start request repeated too quickly`), so clear that count first. For a unit that is not loaded, `reset-failed` prints a harmless error:

   ```bash
   systemctl reset-failed rs-gamelink rs-discord-bot; systemctl start rs-gamelink rs-discord-bot   # split mode
   systemctl reset-failed rs-gamelink@alpha rs-discord-bot; systemctl start rs-gamelink@alpha rs-discord-bot   # per-guild gamelink: every instance
   systemctl reset-failed rs-discord-bot-single; systemctl start rs-discord-bot-single   # one-process mode
   systemctl start rs-backup.timer rs-revision-check.timer rs-restore-test.timer
   ```

## Several channels

Configure `GUILDS_FILE` as described in [running-the-bot.md#multi-guild-configuration-guilds_file](running-the-bot.md#multi-guild-configuration-guilds_file). Place `GUILDS_FILE` where both `rsgame` and `rsbot` can read it (for example `/etc/rs-gamelink/guilds.json`, `root:rsgate`, mode `640`).

Size `MemoryMax` in `rs-gamelink.service` for the guild count (~1 GB per guild including `/dev/shm` Chrome pages; the default `3584M` fits 1 to 3 guilds).

Alternatively, run one browser per guild with `rs-gamelink@.service` (`GAMELINK_GUILD=%i`, `GAMELINK_SOCKET=/run/rs-gamelink/%i.sock`, optional `/etc/rs-gamelink/%i.env`, `MemoryMax=2G`). Then every guild needs its own instance and `"gamelinkSocket": "/run/rs-gamelink/<guild>.sock"` in `GUILDS_FILE`. An instance whose guild has no `gamelinkSocket`, or another one, exits with code 2 and is not restarted (`OnFailure=` alerts). `rs-gamelink.service` exits with code 2 in the same way when a guild names its own socket. To switch, install the template unit on your own machine from the root of your clone:

```bash
ssh <user>@<server> 'sudo tee /etc/systemd/system/rs-gamelink@.service.new >/dev/null && sudo chmod 644 /etc/systemd/system/rs-gamelink@.service.new && sudo mv -f /etc/systemd/system/rs-gamelink@.service.new /etc/systemd/system/rs-gamelink@.service' < deploy/systemd/rs-gamelink@.service
```

Then run as root on the server (with your guild names in place of `alpha` and `beta`):

```bash
systemctl disable --now rs-gamelink.service
rm /etc/systemd/system/rs-gamelink.service
systemctl daemon-reload
systemctl enable --now rs-gamelink@alpha.service rs-gamelink@beta.service
```

Remove the unit file rather than masking the unit: `scripts/server-deploy-check.sh` reports a masked unit (a symbolic link to `/dev/null`) as drift, and in split mode it needs only one of `rs-gamelink.service` and `rs-gamelink@.service`. `rs-discord-bot.service` keeps `Wants=rs-gamelink.service`, which systemd skips for a unit that does not exist. To start the bot after the instances, add a drop-in such as `/etc/systemd/system/rs-discord-bot.service.d/gamelink-instances.conf`:

```ini
[Unit]
Wants=rs-gamelink@alpha.service rs-gamelink@beta.service
After=rs-gamelink@alpha.service rs-gamelink@beta.service
```

`rs-revision-check.service` already runs `try-restart` on `rs-gamelink.service` and on every active `rs-gamelink@*.service` instance.

Also update `BOX_USERS` and `PROXY_PORTS` on `rsbox-egress.service` via `sudo systemctl edit rsbox-egress.service` to cover every box user and `PROXY_PORT` through `PROXY_PORT + guilds - 1`. With one box user per guild (`sudo` mode), also set `BOX_PORT_MAP`, so that each box user can reach only the proxy port of its own guild (guild *n* of `GUILDS_FILE` uses `PROXY_PORT + n`; each port must be in `PROXY_PORTS`, and each user of `BOX_USERS` needs an entry). For two guilds:

```ini
[Service]
Environment=BOX_USERS=rsbox,rsbox2
Environment=PROXY_PORTS=7790-7791
Environment=BOX_PORT_MAP=rsbox:7790,rsbox2:7791
```

Without `BOX_PORT_MAP`, every box user can reach every port in `PROXY_PORTS`, and the script says that cross-guild isolation is off when more than one box user or port is set. Guilds that share one box user, as all guilds do with `rs-boxd`, cannot be kept apart this way.

With more than one guild, the bot detaches a guild whose channel cannot work at start and keeps the others running ([running-the-bot.md](running-the-bot.md#multi-guild-configuration-guilds_file)).

## Update a running server

Combine compatible changes in one release. Check the queue and active jobs before the maintenance window.
In split mode, use a limited restart only if all these conditions hold.

- Only bot or orchestrator code, tests, documentation or the game frame rate changed.
- The update preserves the gamelink and box interfaces. Dependencies, unit files and the box configuration are unchanged.
- The deployment check in step 7 passes before the update and after the checkout changes.

For a limited restart, skip the box installation and restart in steps 4 and 6. Restart gamelink only if its frame rate changed.
Stop the bot, take the backup and start the bot as in step 6. Complete step 7.
The bot logs the first successful gamelink health check and then one sample every 15 minutes per socket.
Each sample includes the response time, the peak since the last sample, browser PSS and bot RSS.
Discord shard resume logs include the elapsed time when the bot saw the reconnect start.

Run these commands from the root of your local clone with the target commit on `main`, checked out:

1. Run `bun run check` locally. Do not deploy a failing commit.
2. Push to the server bare repository:

   ```bash
   git push --receive-pack='sudo -u rsbot git-receive-pack' <user>@<server>:/home/rsbot/repo.git main
   ```

3. Update the checkout and frozen dependencies (`secrets/` and `data/` are preserved):

   ```bash
   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap install main' < scripts/server-bootstrap.sh
   ```

4. If `scripts/server-firewall.sh`, `scripts/server-backup.sh`, or `scripts/server-restore-test.sh` changed, install its `/usr/local/sbin/` copy again ([Deploy scripts](#deploy-scripts)). If a file in `deploy/systemd/` changed, install it again from your clone with its command from the steps above (the same `ssh ... sudo tee` line), then run `ssh <user>@<server> 'sudo systemctl daemon-reload'`. For a full restart with `rs-boxd`, install its copy again in step 6 while the bot is stopped.
5. If `CHROME_VERSION` in `scripts/server-bootstrap.sh` or the AppArmor profile (`deploy/apparmor/rsbot-chrome-for-testing`, a copy of the profile text in that script) changed, run phase `chrome`. If `BUN_VERSION` changed, run phase `prepare`: it installs the new root-owned `/usr/local/bin/bun` from the archive that it checks against `BUN_ZIP_SHA256`, and gives `rsbot` a copy. Running units keep the old binary until step 6 restarts them.
6. Restart the services. In split mode, first run the drift check of step 7. If it reports `read-access`, do not restart: open the files that it names, or run step 3 again. Then stop the bot, while gamelink still responds:

   ```bash
   ssh <user>@<server> 'sudo systemctl stop rs-discord-bot'
   ```

   In one-process mode, stop `rs-discord-bot-single` instead.

   Take a backup before the new build starts. Go on only if this command succeeds. It prints the name of the new archive:

   ```bash
   ssh <user>@<server> 'sudo systemctl start rs-backup.service && sudo ls /var/backups/rs-discord-bot | tail -n 1'
   ```

   That archive is the way back. The new build can migrate `bot.sqlite` to a newer schema, and an older build then refuses to open it. To go back, deploy the old version with steps 2 to 5 and [restore](#restore-a-backup) that archive. Add `--force` to the `git push` of step 2: git refuses an older commit without it.

   For a full restart with `rs-boxd`, install its copy again (step 2 of [Optional: socket-activated `rs-boxd`](#optional-socket-activated-rs-boxd), with `main` as `<branch>`) and restart it:

   ```bash
   ssh <user>@<server> 'sudo systemctl restart rs-boxd.service'
   ```

   The start commands clear the count of failed starts first. After three failed starts in 10 minutes, systemd refuses your start too (`Start request repeated too quickly`). For a unit that is not loaded, `reset-failed` prints a harmless error, so a `;` follows it.

   For a limited restart with no frame rate change, keep gamelink active and start only the bot:

   ```bash
   ssh <user>@<server> 'sudo systemctl reset-failed rs-discord-bot; sudo systemctl start rs-discord-bot'
   ```

   Otherwise, restart gamelink and start the bot:

   ```bash
   ssh <user>@<server> 'sudo systemctl reset-failed rs-gamelink rs-discord-bot; sudo systemctl restart rs-gamelink && sudo systemctl start rs-discord-bot'
   ```

   With per-guild gamelink, name each `rs-gamelink@<guild>` in place of `rs-gamelink`. In one-process mode, start the only unit:

   ```bash
   ssh <user>@<server> 'sudo systemctl reset-failed rs-discord-bot-single; sudo systemctl start rs-discord-bot-single'
   ```

7. Inspect logs and run the drift check:

   ```bash
   ssh <user>@<server> 'journalctl -u rs-discord-bot -u rs-gamelink --since -5min --no-pager'
   ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
   ```

After the update that first opens `bot.sqlite` with `secure_delete`, run `VACUUM` once while the bot is stopped. [running-the-bot.md](running-the-bot.md#stored-data-and-upgrades) gives the details and the command.

## Bootstrap reference

### What the bootstrap changes

| Phase | Runs as | Changes |
|---|---|---|
| `facts` | root | Prints CPU count, memory, disk, kernel, OS, and two sysctl values. Changes nothing. |
| `prepare` | root | Installs `git`, `unzip`, `curl`, `ca-certificates`, and Chrome libraries via `apt`. Creates `rsbot` with no sudo right. Installs Bun 1.5.0 (verified against `BUN_ZIP_SHA256`) as the root-owned `/usr/local/bin/bun` (mode `755`) and gives `rsbot` a copy in `/home/rsbot/.bun/bin`. Creates `/home/rsbot/repo.git`. |
| `install <branch>` | root, and `rsbot` | Clones or resets `/opt/rs-discord-bot` (owner `rsbot`, mode `755`) with submodules. It sets `umask 022`, so `rsgame` and `rsbox` can read the new files. Creates `secrets/` (mode `700`) and `measurements/raw/`. Runs `bun install --frozen-lockfile` with `PUPPETEER_SKIP_DOWNLOAD=1` and removes `/home/rsbot/.cache/puppeteer`. |
| `chrome` | root | Downloads Chrome for Testing to `/opt/rs-chrome/<version>/chrome-linux64/` (`root:root` `755`/`644`, `/opt/rs-chrome` `0750` `root:<group>`), verifies `CHROME_ZIP_SHA256`, installs and loads `/etc/apparmor.d/rsbot-chrome-for-testing`, writes `RS_CHROME_PATH` to `server.env` (and updates `/etc/rs-gamelink/gamelink.env` if present), and adds `server.env` sourcing to `/home/rsbot/.profile`. |
| `create-account-env <account>` | `rsbot` | Writes `/opt/rs-discord-bot/secrets/account.env` (mode `600`) once. |

The bootstrap changes no sysctl value and installs no firewall.

### Deploy script reference

| Script | Unit or invocation | Behaviour |
|---|---|---|
| `scripts/server-firewall.sh` | `rsbox-egress.service`, `rsbox-egress-watch.timer`, `rsgame-egress.service`, `rsgame-egress-refresh.service`, `rsgame-egress.timer`, `ufw-rs-egress.conf` (a `ufw.service` drop-in that `server-deploy-check.sh` skips when it is absent) | Limits `rsbox` (`BOX_USERS`) to `127.0.0.1` on `PROXY_PORTS` (default `7790`) and drops IPv6. Limits `rsgame` to DNS (TCP/UDP 53 to `/etc/resolv.conf` nameservers including `127.0.0.53`), `ESTABLISHED,RELATED` replies, and TCP `443,7443` (plus explicit URL ports) to configured `RS_SERVER_HOST` hosts (read from env, `gamelink.env`, `account.env`, and per-guild `/etc/rs-gamelink/*.env`, skipping `.example` and symlinks). Reloading via `ExecReload=` (triggered hourly by `rsgame-egress.timer` -> `rsgame-egress-refresh.service`) re-inserts `RSBOX-EGRESS` and `RSGAME-EGRESS` above `ufw` rules without restarting bot or gamelink units. At boot, `rsgame-egress.service` runs `game-egress-refresh --wait 600`: when the game host does not resolve, it puts in DNS-only rules and looks the host up again every `GAME_DNS_RETRY_SEC` seconds (default 15) for up to 10 minutes. Gamelink starts after it, and the bot after gamelink, so a DNS outage at boot can delay them and `multi-user.target` by up to 10 minutes; a longer outage fails the unit, which alerts. `BOX_PORT_MAP` (entries `user:port`) gives each box user only the proxy port of its own guild ([Several channels](#several-channels)). `game-egress` and `game-egress-refresh` exit 1 when `RS_GATEWAY_URL` or `RS_BOT_PAGE_URL` has port 0, so `rsgame-egress.service` fails and gamelink, which `Requires=` it, does not start. A port with a leading zero (such as `07790`) in `PROXY_PORTS` or `SSH_PORT` is refused, because iptables would read it as octal. |
| `scripts/server-backup.sh` | `rs-backup.service`, `rs-backup.timer` | Daily backup of `secrets/`, `data/` (excluding `jobs/` and `jobs.quarantine-*/`), and `/etc/rs-gamelink` to `/var/backups/rs-discord-bot`. Uses `sqlite3 .backup` or `bun:sqlite` `VACUUM INTO` (failing non-zero if `bot.sqlite` fails), verifies with `tar -tzf`, and optionally encrypts with `BACKUP_AGE_RECIPIENT`. Keeps `KEEP=14`. Mode `restore-gamelink-etc DIR` puts the files of `/etc/rs-gamelink` back with their owners ([Restore a backup](#restore-a-backup)). |
| `scripts/server-restore-test.sh` | `rs-restore-test.service`, `rs-restore-test.timer` | Weekly restore check of the newest archive in a temporary directory. It fails when that archive is older than 72 h, because a stopped `rs-backup.timer` makes no unit fail. An archive that you name can have any age. Decrypts `.tar.gz.age` with `BACKUP_AGE_IDENTITY` if encrypted, rejects `-wal` sidecars beside `bot.sqlite`, and runs `PRAGMA integrity_check` plus table checks (rejecting 0-byte or 0-table databases). SQLite opens a private copy of the database as `nobody`, through `sqlite3` (`SQLITE3`, a name or an absolute path) when it is installed, else `bun:sqlite`. |
| `scripts/server-revision-check.sh` | `rs-revision-check.service`, `rs-revision-check.timer` | Fetches `/bot` (normalizing `client.js?v=...`) and hashes `client.js`. Without `RS_BOT_PAGE_URL`, it builds `https://<RS_SERVER_HOST>/bot` from the host as the bot reads it, and stops with an error that names `RS_SERVER_HOST` when the value is not a host name. On change, logs `REVISION CHANGED`, writes `DATA_DIR/revision-changed` (read by the bot) and `RESTART_FILE` (`/opt/rs-discord-bot/data/revision-restart` by default, consumed by root `ExecStartPost=+` to `try-restart` `rs-gamelink.service` and active `rs-gamelink@*.service` instances). |
| `scripts/server-alert.sh` | `rs-alert@.service` (`OnFailure=`) | Runs as `rsbot`. Waits `300` s (`10` s if already `failed`) and posts one hourly alert to `ALERT_CHANNEL_ID`. Refuses `DISCORD_CHANNEL_ID` and player channels in `GUILDS_FILE`. When Discord gives no answer, `429` or `5xx`, it exits 75 and the unit tries again every 5 minutes until the message is delivered or the unit runs again. A `4xx` or an unreadable file exits 1 and is not tried again. |
| `scripts/server-chrome-prune.sh` | Run over SSH as root | Lists (or deletes with `--apply`) unused versions under `/opt/rs-chrome` and stale `.download.*` directories older than 60 minutes, preserving versions in `RS_CHROME_PATH` or active `/proc` mappings. |
| `scripts/server-deploy-check.sh` | Run over SSH as root | Read-only check. Compares the SHA-256 of `/usr/local/sbin/rs-server-*`, `/etc/systemd/system/{rs-,rsbox-,rsgame-}*.{service,timer,socket}`, the drop-ins `rs-discord-bot.service.d/boxd.conf` and `ufw.service.d/rs-egress.conf` (when installed), and `/etc/apparmor.d/rsbot-chrome-for-testing` against `/opt/rs-discord-bot`, and checks that each is a root-owned regular file that is not group- or world-writable. When `rs-boxd.service` is installed, it checks that `/usr/local/lib/rs-boxd` holds exactly the files of `BOXD_FILES`, each root-owned and equal to the checkout. It checks that `/usr/local/bin/bun` and its directory are root-owned and not group- or world-writable, and only then runs it to compare its version with `BUN_VERSION`. In split mode it checks that `rsgame` can read `src/`, `vendor/`, `node_modules/` and the package files, because one closed file stops `rs-gamelink` at its next start. It also checks the required units of split or one-process mode, reports each installed `rs-*.timer` that is not active, and runs `systemd-analyze verify`. A file of the checkout that is not a regular non-symlink file counts as drift. The check reads each file of the checkout through one open that neither follows a symbolic link nor waits on a FIFO, so a file that is swapped in during the check is reported as drift, and is never followed or waited on. A symbolic link in a directory above that file is still followed. Exits 1 on drift. |

### How root runs the script

Your machine streams the script over SSH to `sudo bash -c "$(cat)"`. Root never reads a copy inside `/opt/rs-discord-bot`, because `rsbot` can write to that directory.

### The AppArmor profile

Ubuntu 26.04 sets `kernel.apparmor_restrict_unprivileged_userns = 1`, which blocks the Chromium sandbox unless the binary has an AppArmor profile with `userns,`. Phase `chrome` installs `/etc/apparmor.d/rsbot-chrome-for-testing` (identical to `deploy/apparmor/rsbot-chrome-for-testing`) for `/opt/rs-chrome/*/chrome-linux64/chrome`.

Residual risk: the profile uses `flags=(unconfined)` with `userns,` and does not confine Chrome itself. Any process in the owning group (`rsgame` in split mode, `rsbot` in single-process mode) could gain user namespaces via that binary (for example through `LD_PRELOAD`). Split mode blocks `rsbot` and `rsbox` from `/opt/rs-chrome` with `InaccessiblePaths=-/opt/rs-chrome` and blocks `rsbox` with `RestrictNamespaces=yes` when using `rs-boxd`. See [security.md](security.md).

### The Chrome download and its checksum

Chrome for Testing publishes no SHA-256 checksums. `CHROME_ZIP_SHA256` in `scripts/server-bootstrap.sh` is trust on first use, verified against the storage `x-goog-hash` MD5 header at pin time:

```bash
cd "$(mktemp -d)"
url=https://storage.googleapis.com/chrome-for-testing-public/160.0.8195.19/linux64/chrome-linux64.zip
curl -fsSL -o chrome-linux64.zip "$url"
openssl dgst -md5 -binary chrome-linux64.zip | base64
curl -sI "$url" | grep -i x-goog-hash
sha256sum chrome-linux64.zip
```

When a puppeteer update changes the Chrome version, update `CHROME_VERSION` and `CHROME_ZIP_SHA256` in `scripts/server-bootstrap.sh` (`bun test` verifies the match), run phase `chrome`, and prune old copies with `scripts/server-chrome-prune.sh --apply`.

## Undo every change

**Save what you need before removal.** To keep the game account, save `secrets/account.env` or `/etc/rs-gamelink/account.env`. Copy the archives you want to keep out of `/var/backups/rs-discord-bot`. If you keep an encrypted archive anywhere, keep a copy of the `age` identity too. Without it, no one can decrypt the archive. This includes backups you already copied off the server.

Run the commands below on the server. They stop and remove the units, drop-ins and egress rules. They also remove the `/usr/local/sbin` copies, `rs-boxd` copy, Chrome, checkout, Bun, users and groups. They delete the `age` identity at `/etc/rs-backup-age.key`. If you used a different path, remove that file separately after you save any required copy. A missing file, user or group from another mode only produces an error.

```bash
sudo systemctl stop 'rs-*' 'rsbox-*' 'rsgame-*'
cd /etc/systemd/system && for u in rs-*.service rs-*.timer rs-*.socket rsbox-*.service rsbox-*.timer rsgame-*.service rsgame-*.timer; do [ -f "$u" ] && sudo systemctl disable "$u"; done
sudo rm -f /etc/systemd/system/rs-*.service /etc/systemd/system/rs-*.timer /etc/systemd/system/rs-*.socket /etc/systemd/system/rsbox-*.service /etc/systemd/system/rsbox-*.timer /etc/systemd/system/rsgame-*.service /etc/systemd/system/rsgame-*.timer /etc/systemd/system/ufw.service.d/rs-egress.conf
sudo rm -rf /etc/systemd/system/rs-*.service.d /etc/systemd/system/rsbox-*.service.d /etc/systemd/system/rsgame-*.service.d
sudo systemctl daemon-reload
sudo /usr/local/sbin/rs-server-firewall undo
sudo rm -f /usr/local/sbin/rs-server-firewall /usr/local/sbin/rs-server-backup /usr/local/sbin/rs-server-restore-test /etc/sudoers.d/rsbox-jobs /etc/rs-backup-age.key
sudo rm -rf /usr/local/lib/rs-boxd /etc/rs-gamelink /var/backups/rs-discord-bot
sudo apparmor_parser -R /etc/apparmor.d/rsbot-chrome-for-testing
sudo rm /etc/apparmor.d/rsbot-chrome-for-testing
sudo rm -r /opt/rs-chrome /opt/rs-discord-bot
sudo rm /usr/local/bin/bun
sudo userdel -r rsbot
sudo userdel -r rsbox
sudo userdel -r rsgame
sudo groupdel rsgate
```

`rs-server-firewall undo` leaves `ufw` as it is; `undo --ufw` also disables it.

## Hardening advice

- Allow SSH login with keys only and forbid root SSH login.
- Keep `ufw` active allowing inbound SSH only ([`rs-server-firewall apply`](#close-the-other-inbound-ports)). It allows the port of `SSH_PORT`, else the port of `sshd -T`, else 22, and it leaves `ufw` unchanged when none of those ports is listening. It needs `ss` (package `iproute2`) to check that. It refuses a port with a leading zero, such as `SSH_PORT=022`.
- Protect the admin SSH key, because passwordless `sudo` gives root.
- Do not grant shell logins on the server to untrusted users.
- Install OS security updates regularly.
