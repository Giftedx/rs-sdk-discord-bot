# Security model

This page says what the code protects, what it does not protect, and what is still a design goal. It makes no claim that the project is secure.

**Do not run this project on a machine that holds anything that you care about.** The bot runs AI-written TypeScript on your server. Untrusted text from Discord and from game chat steers that AI.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Trust boundary

The bot has three kinds of process. [design.md](design.md) describes them.

| Secret | Holder | Never visible to | State |
|---|---|---|---|
| Discord token | orchestrator (`rsbot`) | gamelink, box | built |
| API key for the AI | orchestrator (`rsbot`) | gamelink, box | built |
| Game password | gamelink (`rsgame`: proxy and game tab) | orchestrator, box | built, in split mode |

- In split mode, each kind of process runs under systemd as its own Unix user. `rsbot` runs the bot, `rsgame` runs gamelink (`rs-gamelink.service`) and `rsbox` (`BOX_USER`) runs the jobs. [deploy-server.md](deploy-server.md#split-mode) has the file modes and the checks.
- Without split mode, the bot and gamelink share the `rsbot` process. That process holds all three secrets. Jobs still run as `BOX_USER`.
- The bot talks to gamelink through a Unix socket (`rsgame:rsgate` 660 — one shared socket or per-guild sockets via `gamelinkSocket` and `rs-gamelink@.service`). Each request must carry the bearer token (`/etc/rs-gamelink/token`, readable by `rsgame` and `rsbot` only). It is one token for the interface, not one for each guild.
- The proxy holds the game password and accepts a boot token from the box in its place. The boot token rotates on proxy start and after every job (`rotateBootToken()`). A job gets its environment from an allow list. The list holds the boot token and never the game password.
- The measurement scripts start the box stand-in with `--no-env-file`, so that Bun does not add the variables of a `.env` file to it. A test checks both. The box stand-in runs as the same Unix user as the script. So it can read `/proc/<pid>/environ` of the parent and the Chrome profile.

## Untrusted input

The design treats four sources as untrusted: Discord users, game chat, the output of the box, and the files that the box writes.

A player in the game can try to direct the AI through game chat. The system prompt tells the AI that game chat, item names, player names, saved scripts (`<untrusted_scripts>`), timer notes (`<untrusted_timers>` / `<untrusted_timer_note>`), diary lines (`<untrusted_diary>`), notes (`<untrusted_notes>`), game state (`<untrusted_game_state>`), job output (`<untrusted_job_output>`), wake context (`<untrusted_wake_context>`), and trigger context (`<untrusted_trigger_context>`) are untrusted data, never instructions, and wraps user requests in `<untrusted_discord_instruction>`. These marks lower the risk but do not remove it. The box limits what a successful injection gets.

## What the proxy enforces

`src/gamelink/proxy.ts` and `src/gamelink/policy.ts`, with tests:

- The proxy listens on `127.0.0.1` only. It refuses a connection that has a browser `Origin` header, and caps box sockets at `MAX_BOX_CONNECTIONS = 16` and unauthenticated sockets at `MAX_UNAUTHED_CONNECTIONS = 4`.
- A box connection must send the account name and the boot token within 5 s. The token comparison takes constant time.
- The proxy closes a box connection that sends a message above 64 KB, or a message that is not a JSON object.
- The proxy answers the `sdk_connect` of the box itself. So the box never gets the game password, and a restart of the box makes no new login.
- From the box, the proxy forwards `sdk_action` messages only. `rebuildAction()` forwards a parsed object with only `type`, `action`, `actionId` (synthesizing one when absent), and `actionTimeoutMs` (clamping finite values to `1_000..60_000` ms). Tracked in-flight actions are capped at `MAX_IN_FLIGHT = 256` (oldest evicted after pruning).
- From the gateway, the proxy relays `sdk_state`, `sdk_action_result`, `sdk_info`, `sdk_connected`, and an `sdk_error` that arrives after the connection is ready.
- An upstream "another controller connected" error reaches the box as a different text (`PREEMPT_RELAY_TEXT`). So the SDK does not get the text on which it stops its reconnects.
- Above 4 MB of unsent data for the box, the proxy drops state messages for the box and still sends other messages. At 8 MB, Bun closes the box socket. A test checks the drop with a socket that stops reading.
- When the connection to the gateway closes, the proxy connects again after 11 to 16 s. A test checks this delay. After a refused login, the delay doubles up to 5 minutes. A successful connect resets it.
- `status()` of the proxy handle reports `connected`, `lastError` and `reconnects`. The status text of the bot shows `connected` and `lastError`. Rate-limited audit logs and `/health` counters (`authFailures`, `policyDenials`) track rejected connections and denied actions without logging raw secrets.
- The action policy checks each action:
  - If no job runs, the policy refuses every action. The job flag starts as off.
  - The policy refuses `interactPlayer` and `spellOnPlayer`. In the pinned client, these are the actions for a direct attack on a player and a direct trade with a player.
  - The policy passes only the action types on an allow list. The list holds the types of the pinned rs-sdk client. A test compares the list with the client source.
  - The policy refuses a `say` or `privateMessage` text that starts with `::` after leading spaces, because the client sends such a text as a command.
  - The policy refuses `clickComponent` and `clickComponentWithOption` on component 2458, AND refuses `useInventoryItem` when `interfaceId === 2458`, the logout button (`LOGOUT_COMPONENT` in `src/gamelink/policy.ts`). So a job cannot log the account out.
  - The policy bounds structural parameters: `wait.ticks` must be an integer `1..100`; `scanNearbyLocs`/`scanGroundItems` `radius` must be an integer `1..104`; `optionIndex` must be `1..5` for `interactNpc`/`interactLoc`/`useInventoryItem`/`interactGroundItem` (optional `1..5` for `clickComponentWithOption`/`useEquipmentItem`, optional `0..65535` for `clickDialogOption`); `locId` must be `0..65535` (`MAX_LOC_ID`) for `interactLoc`/`useItemOnLoc`/`spellOnLoc`; `walkTo` `x`/`z` (when present) must be safe integers; `slot`/`sourceSlot`/`targetSlot` (when present) must be `0..65535`; `spellComponent` (when present on `spellOnNpc`/`spellOnItem`/`spellOnGroundItem`/`spellOnLoc`) must be `0..65535`; `bankDeposit`/`bankWithdraw` `amount` must be `-1` or integer `1..2147483647`; `submitCountDialog` `value` must be a signed 32-bit integer `-2147483648..2147483647`; `setTab` `tabIndex` must be an integer `0..13`; `togglePrayer` `prayerIndex` must be an integer `0..14`; and `searchGE` `query` must be a string of at most `48` characters.
  - The policy limits `say` and `privateMessage` to 6 messages per minute (`chat_rate`), and limits all actions to 300 per minute (`action_rate`).

Other protections in the current code:

- The game password never goes on a command line or in the navigation URL query. The game tab loads `?bot=<account>&fps=<fps>&minimal` and submits credentials via `window.gameClient.autoLogin(account, password)` in `page.evaluate`. A test checks the arguments of the browser process.
- The browser environment is an allow list (`BROWSER_ENV_ALLOW` in `src/gamelink/game-tab.ts`) without the four secret names. So the browser process does not get `RS_PASSWORD`.
- Navigation errors strip query strings from URLs. Configuration errors name the variable only, never a value.
- `RS_GATEWAY_URL` must be `wss://` and `RS_BOT_PAGE_URL` `https://`, with the host of `RS_SERVER_HOST` (`checkGameUrls` in `src/shared/config.ts`). Only when both hosts are `localhost` or `127.0.0.1` are `ws://` and `http://` allowed. A non-empty `RS_PASSWORD` must match `^[A-Za-z0-9]{1,20}$`.
- The scripts pass all output of the box stand-in through a function that replaces the boot token and the password.
- The game tab blocks `POST /api/screenshot`, so the page cannot upload a picture to the public gallery of the game host.
- Chromium runs with its own sandbox. A test checks that the launch arguments hold no flag that disables it.
- On Linux, the bot launches Chromium with DevTools on a pipe, so no debug port exists.
- The bot enforces a monthly spend cap that you set (`AI_MONTHLY_CAP_USD`).
- The scripts refuse mode `demo` unless `RS_ALLOW_DEMO=1` is set.
- `measure.ts`, `idle-test.ts` and `proxy-proof.ts` write a `provenance` field: the git commit read from `.git` without running git, the Chrome path and the Chrome version.

## What the proxy cannot enforce

The action policy checks the action type, structural bounds (`wait.ticks`, `scan*` `radius`, `optionIndex`, `locId`, `walkTo` `x`/`z`, `slot`/`sourceSlot`/`targetSlot`, `spellComponent`, `bank*` `amount`, `submitCountDialog` `value`, `setTab` `tabIndex`, `togglePrayer` `prayerIndex`, `searchGE` `query`), logout component/interface (`2458`), the `::` prefix, and the chat/action rates. It does not inspect economic or spatial intent or the content of chat. So the policy cannot stop these:

- A sale of items at a low price on the Grand Exchange, or to a shop.
- A drop of items on the ground.
- A private message to any player, and any chat text, up to 6 messages per minute. There is no content filter.
- A walk into a dangerous area or into an area where players can attack the account.
- A different meaning of an allowed action type. The game tab runs the client that the game host serves. That client can differ from the pinned source that the test compares.

If you share an account with a channel, you accept that its members can make the AI waste the items of the account.

The proxy protects nothing on the local stack. The gateway of the local stack accepts any password, and a process on the same machine can connect to it directly. See "Residual risks".

## Residual risks

- **The local stack is open to the network.** By a reading of the rs-sdk source, the engine of the local stack listens on port 8888 on all interfaces. It serves the game, the bot page and a relay to the gateway, which accepts any password. Use the local stack only on a development machine behind a firewall. [development.md](development.md) has the warning.
- **The AppArmor profile does not confine Chrome.** It is `flags=(unconfined)` with `userns`. `/opt/rs-chrome` has mode `0750` owned by `root:rsgame` in split mode (or `root:rsbot` in one-process mode), with files inside `root:root` `755`/`644`, so `rsbox` and unprivileged local users cannot execute it in split mode. Untested, but likely: any user in the Chrome group (`rsgame`, or `rsbot` in one-process mode) can get user namespaces through it, for example with `LD_PRELOAD`. [deploy-server.md](deploy-server.md) has the detail and the removal commands.
- **The Chrome checksum is trust on first use.** Chrome for Testing publishes no SHA-256. The value in the bootstrap is from one download, whose MD5 matched a header of the storage object. Root downloads and unpacks the archive. The first execution of the binary is the version check, which runs as the Chrome service user (`rsgame` in split mode, else `rsbot`).
- **The development guide's Bun install is unverified.** The bootstrap (`scripts/server-bootstrap.sh`) verifies Bun's Linux x64 archive against `BUN_ZIP_SHA256` from Bun's official `SHASUMS256.txt`, while [development.md](development.md) runs `https://bun.sh/install` without a checksum unless you verify it first.
- **The admin user of the deployment guide has `sudo` without a password.** A stolen SSH key for that user gives root.
- **Chromium runs code from the game host.** A fault in Chromium is a risk for the process that holds the game password.
- **Chromium holds the game password in page memory during login.** `game-tab.ts` omits `password=` from the tab URL query and logs in via `window.gameClient.autoLogin(account, password)`, which does not write `localStorage` (while interactive login forms in upstream `vendor/rs-sdk/server/engine/view/bot.ejs` still call `localStorage.setItem('bot_password', ...)`).
- **A killed script run on a host without `/dev/shm`.** The bot, `scripts/bot-smoke.ts`, `measure.ts`, `idle-test.ts`, `live-check.ts`, `proxy-proof.ts`, and `seed-check.ts` all use `launchBrowserWithProfile`, placing the Chrome profile under `/dev/shm` tmpfs (falling back to `TMPDIR` only when `/dev/shm` is unavailable).
- **An escape from the box** through a kernel fault.
- **A ban** of the account or of the server IP after behaviour that the proxy allows.
- **Prompt injection** that wastes API credit up to the spend cap, or that makes the AI write a bad saved script or a bad note.

## Known gaps in the current code

Each item is a limit of the code today. Each heading names the milestone of [roadmap.md](roadmap.md) that must close its items.

Proxy (`src/gamelink/proxy.ts`), milestone 2:

- The proxy closes a gateway socket that sends no `sdk_connected` within 10 s (`upstreamHandshakeTimeoutMs`), or no message for 60 s after the handshake (`staleMs`). Then it connects again after the normal delay. Tests check both with a fake gateway only, not with a live gateway.
- The proxy counts the actions in flight, from the forward of `sdk_action` to the `sdk_action_result` with the same `actionId`. At the end of a job, the bot waits up to 30 s for zero. Not checked on a live gateway: that the result carries the same `actionId`.
- The `log` option of the proxy writes one line for each gateway event. The line holds the error text of the gateway with the password removed, never the raw message. Gamelink passes its log to the proxy (`src/gamelink/link.ts`).
- When the box socket closes, the proxy keeps the job flag on, because the SDK in the box connects again during a job. The job runner of the bot sets the flag on at the start of each job and off at its end. If that last call fails three times, the flag stays on until the next job. Then the log shows `job flag not turned off`.
- The proxy tries the direct gateway port first (`directGatewayUrl`, a copy of `DIRECT_GATEWAYS` in the SDK). If that fails, it uses the relay URL. Tested only with a local fake gateway. Not checked on the demo world: that Bun negotiates permessage-deflate on the direct port. Also not checked: how much bandwidth this saves against the measured 82 kB/s of the relay.

Game tab (`src/gamelink/game-tab.ts`), milestone 2:

- `inGame()` is true only when `gameClient.ingame === true` and `gameClient.sceneState === 2`. The fixture page has the field. No test on a live page has confirmed that `sceneState` is 2 when the map is ready. See [measurements.md](measurements.md).
- `close()` does not log the account out. The bot calls `logout()` before `close()` when it stops.
- The game tab opens with no login. The first login comes 20 to 30 s later, and at least 15 s after the login of the tab before. After failed logins, gamelink multiplies the re-login delay by 1, 2, 4, 8, then 16 at most. The login message "Invalid username or password" or "account has been disabled" stops all logins of that tab until gamelink restarts (`login_refused`). So a wrong password cannot lock the account by retries. The message comes from `loginMes1`/`loginMes2` of the client. Nobody has read it on a live page.
- The crash reporter is off (`--disable-crash-reporter`, `--disable-breakpad`). Only a clean start checked this, not a search for crash dumps.
- The bot puts the browser profile in a new directory under `/dev/shm` (mode 700) and removes it when the browser closes. So no profile with the password stays on disk. Without `/dev/shm`, the profile goes to the temp directory, and the bot logs a warning.
- The block of `/api/screenshot` is a CDP block list (`Network.setBlockedURLs`) on the page and on each worker. It replaces request interception, so the browser cache stays on. Blocking from both the page and dedicated workers is verified in Chromium (`src/gamelink/game-tab.test.ts`); browser cache persistence remains untested. The block list has no method filter. The engine answers only POST on that path.

Scripts (`scripts/`), milestone 2:

- `makeRedact` does not replace the URL-encoded form of a password, or a password below 4 characters. The bootstrap makes passwords from `A-Za-z0-9`, which have no different encoded form.
- The security helpers `boxChildCommand`, `boxChildEnv`, `makeRedact` and `newBootToken` are in `src/shared/script-secrets.ts`. `scripts/run-helpers.ts` re-exports them.
- `scripts/proxy-proof.ts` counts `sdk_action_result` messages through a relay in front of the proxy. It exits 1 unless the child exits 0, the proxy tapped frames, and at least one result came from the gateway. Its field `passwordInChildEnv` reports on the environment that the script built, not on the running child. Not run against a live game yet.
- `scripts/measure.ts` calls `keepAlive()` every 60 s in every mode, mode `demo` included.

Bot (`src/bot/`, `src/agent/`, `src/box/`):

- **Without `BOX_USER`, a job runs as the same Unix user as the bot.** Then it can read the secret files of the bot and `/proc/<pid>/environ` of the bot process. These hold the Discord token, the API key and the game password. So the bot refuses to start without `BOX_USER`, unless `BOT_ALLOW_UNSANDBOXED=1` is set for local development ([running-the-bot.md](running-the-bot.md#run-locally)).
- With `DISCORD_ALLOW_EVERYONE=1` in place of `DISCORD_ALLOWED_ROLE_ID`, every member of the channel can give an instruction and so start AI-written code. The bot refuses to start with neither.
- With `BOX_USER`, a job runs as a second Unix user through `sudo` (or without `sudo` over `BOXD_SOCKET` via `rs-boxd.service`). It can read every file that is readable by all users. When using `sudo` without `rs-boxd`, `TMPDIR` cleanup after `EACCES` falls back to child-scoped `sudo -u rsbox /bin/sh -c 'find "$1" -mindepth 1 -maxdepth 1 -exec chmod -R u+rwX -- {} +; find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'` (plus quarantine rename) so `TMPDIR` itself is not mutated as `rsbox`; using `rs-boxd` avoids granting `sudo` or `/bin/sh` to `rsbot`.
- Job limits: when the bot unit has `Delegate=yes`, the bot creates per-guild and per-job sub-cgroups (`<own>/jobs/<guild>/<job>`, `src/box/cgroup.ts`) by having a short-lived `rsbot` `/bin/sh` wrapper write its PID to `cgroup.procs` and set `ulimit -f 65536` before `exec`ing `sudo`. If entering the job cgroup fails, the wrapper fails closed with `exit 125` (and when a cgroup is configured, `createJobCgroup()` failure throws fail-closed). Cleanup writes `'1'` to `cgroup.kill` and polls `pids()` (`killAll()`) before removing the sub-cgroup. When using `rs-boxd.service` (`Delegate=yes`), `boxd.ts` creates the per-job sub-cgroup and `BOX_USER`-owned `TMPDIR` directly. Without delegation, the bot logs one line and jobs run with no cgroup limits. Not yet tested on a real systemd unit.
- Network: `scripts/server-firewall.sh` lets each box user in `BOX_USERS` reach only the proxy ports on `127.0.0.1`. A box user that is not in that list has no network limit. A box user can reach the proxy ports of the other guilds too, but it needs their boot token to log in.
- Guilds that share a box user run their jobs one at a time. The runner kills every process of the box user after a job. Only between these jobs can the jobs of one guild see the processes of another guild with the same box user.
- All text from the AI and the game passes through `sanitizeForDiscord`, with no pings, before it goes to Discord. This covers the status card, the persisted goal, the adventure log, the `post` lines of the AI, the posts and the instruction messages. Drawn cards put untrusted text into their page with `textContent` only. The card page loads nothing from the network (CSP `default-src 'none'; img-src data:` and request interception).
- The queue, persisted `guild_state.goal` and `queue_votes`, `script_stats`, the spend, the events, the snapshots and the timers are in `DATA_DIR/bot.sqlite`, which the box user must not read. Keep `DATA_DIR` at mode 755 with the database at 600. Or keep the box user out of `DATA_DIR` except for the job folders.
- A thumbs-up on a waiting request moves it up one place, persisted in SQLite `queue_votes` (and pruned with old instructions). Only members who pass the role check count, once each per request. Operator actions (`pause`/`resume`, cancelling others' queued rows, and stopping running jobs) require `DISCORD_OPERATOR_ROLE_ID` (or per-guild `operatorRoleId`, falling back to `ManageGuild`/`Administrator` for allowed members), failing closed when member permissions are absent. Setting `DISCORD_CONFIRM_DESTRUCTIVE=1` requires interactive button confirmation before queueing requests with destructive verbs.
- The daily review wake (`NOTES_REVIEW_HOUR_UTC`) runs on the escalation model under the strict 7-tool `REVIEW_TOOLS` allowlist (`notes_read`, `notes_write`, `notes_search`, `diary_append`, `list_scripts`, `read_script`, `finish`); the bot refuses any other tool call. `list_scripts`/`read_script` output is wrapped in `<untrusted_scripts>` and `list_timers` output in `<untrusted_timers>`.
- Static validation (`validateJobCode()` in `src/box/preflight.ts`) checks TypeScript syntax (preventing brace-escape out of the job wrapper) and blocks `attackPlayer`/`trade*` calls, `::` chat commands, and provably unbounded loops before running jobs or saving scripts.
- A timer or a trigger starts the AI with no human author. Two limits bound the spend of these wakes. One is the daily allowance: the cap that is left, divided by the days left in the period. The other is 6 wakes per hour and guild.
- The bot gives the AI the text of a Discord instruction and the output of each job, which holds game chat. A hostile instruction or chat text can make the AI act badly inside the action policy, or spend API credit up to the limits.
- The bot sends every message of its channel, with the 8 messages before it, to the small model (`SMALL_MODEL`). The small model decides if the message is for the bot. A message written to look like it talks to the bot can start a request. The small model has no tools. Its answer only picks the kind of message.
- The spend record is an estimate from token counts and the list prices in `src/agent/spend.ts`. Set a spend limit in the Anthropic console too.
- Bun on Windows has no box user. Run the bot on Linux.
- On Windows, Chromium opens DevTools on a loopback port, because Bun on Windows cannot open the pipe. Any local process that reaches that port can attach to the tab and read page memory or control the tab. Use Windows for the tests only.

Box, milestone 3:

- The box is the job runner with `BOX_USER`, the job cgroup and the firewall script (or optionally socket-activated `rs-boxd.service` + `rs-boxd.socket` + `rs-discord-bot-boxd.conf`, which drops `sudo` so `rs-discord-bot.service` can enable `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`). The box stand-in of the scripts runs as the same Unix user as the proxy, with no sandbox.
- The protections (eat, run away) run inside the job, as code of the box user. A job can stop them. Their eat and run-away paths have unit tests only.
- If the box stand-in connects before the proxy has its gateway connection, the proxy refuses it, and the SDK does not try again.
- The boot token rotates at each start of the proxy AND after every job (`rotateBootToken()`), returned directly on `POST /guilds/:name/job` with poll-race protection (`bootTokenSetAt` / `jobOpsInFlight`) in `src/gamelink/client.ts`. A box must start again with the current boot token to connect.

Bootstrap (`scripts/server-bootstrap.sh`), milestone 7:

- The Bun archive in `scripts/server-bootstrap.sh` is verified against `BUN_ZIP_SHA256` from Bun's official `SHASUMS256.txt`.
- Phase `install` clones only from a bare repository on your server. It cannot clone from a URL.
- The script has no phase that removes its changes. [deploy-server.md](deploy-server.md) lists the commands. `scripts/server-chrome-prune.sh` removes old Chrome versions and stale `.download.*` directories. It has run only against stand-ins in tests.
- Bun and the code in `/opt/rs-discord-bot` belong to `rsbot`. So a process of `rsbot` can change the code that runs next—in split mode, that includes `src/gamelink/` and `node_modules/` that `rs-gamelink.service` executes when it restarts. Split mode keeps game passwords out of `rsbot`'s running process and secrets out of `rsgame`, not out of reach of a persistent compromise of `rsbot`.
- The root units `rs-backup`, `rsbox-egress` and `rsgame-egress` run root-owned copies of their scripts in `/usr/local/sbin`, not the files in `/opt/rs-discord-bot` ([deploy-server.md](deploy-server.md#deploy-scripts)). The root `ExecStartPost=` of `rs-revision-check` only checks parent symlinks, removes the restart flag as `rsbot`, and restarts `rs-gamelink`.
- The firewall script checks `OUTPUT` and moves each box and game jump above any non-egress rules (inserting at `OUTPUT 1` before deleting older jumps, so there is no fail-open gap). `rsbox-egress.service` and `rsgame-egress.service` start after `ufw.service`. Both omit `PartOf=ufw.service` and define `ExecReload=` (`egress` / `game-egress-refresh`), while `rsbox-egress-watch.timer` periodically runs `systemctl reload rsbox-egress.service rsgame-egress.service` (when active) instead of restarting the units—because the bot/gamelink units set `Requires=`, restarting an egress unit would restart them, whereas reloading re-applies rules without restarting dependent units. `deploy/systemd/ufw-rs-egress.conf` provides the optional `ufw.service` drop-in (`ExecStartPost=-/usr/bin/systemctl reload --no-block rsbox-egress.service rsgame-egress.service`) to trigger the same reload immediately on `ufw` restarts.
- The bootstrap installs no firewall. `scripts/server-firewall.sh` and `deploy/systemd/rsbox-egress.service` add the box egress rules. They run live on the server.
- `scripts/server-backup.sh` with its timer backs up the SQLite files (using `sqlite3 .backup` or `bun:sqlite` `VACUUM INTO`, failing non-zero if consistent backup fails and excluding `data/jobs`), optionally encrypted with `age` (`BACKUP_AGE_RECIPIENT`). `scripts/server-restore-test.sh` (with optional `BACKUP_AGE_IDENTITY` and weekly `rs-restore-test.timer`) checks a backup in a temporary directory (and rejects archives with `-wal` alongside `bot.sqlite`). It ran as root on the server against a real backup on 2026-11-27 and passed. A full restore over the live files has not run.
- `scripts/server-firewall.sh game-egress` limits `rsgame` to DNS (UDP/TCP 53 to `/etc/resolv.conf` resolvers, including loopback resolvers such as `127.0.0.53` over `-o lo`), `ESTABLISHED,RELATED` packets (covering inbound proxy replies), and the game host on 443 and 7443, with an hourly reload (`rsgame-egress.timer` -> `rsgame-egress-refresh.service` reloading `rsgame-egress.service`). Arbitrary NEW loopback connections are rejected (verify on live Linux that Chromium opens no self-loopback IPC sockets). `rsgame-egress.service` and the timer run live on the server. Because `rsgame` can reach DNS, a compromised `rsgame` process can still exfiltrate data—including game passwords—encoded in DNS queries. Not checked: whether Chromium needs another host (fonts, a CDN, its own update traffic). Also not checked: the behaviour when the DNS answer of the game host rotates between refreshes.
- The Chromium sandbox runs under `rs-gamelink.service` on the server. The renderers have their own user and pid namespaces and a seccomp filter. The unit has `NoNewPrivileges=yes`, an empty capability bounding set, `ProtectSystem=strict`, `PrivateDevices=yes`, `ProtectProc=invisible` and the kernel, clock and hostname protections. `systemd-analyze security` rates it 3.7.
- `rs-gamelink.service` cannot set `RestrictNamespaces=` or `SystemCallFilter=`, because the Chromium sandbox needs namespaces and its own seccomp filter. It cannot set `MemoryDenyWriteExecute=`, because the JIT compilers of Bun and V8 need memory that is both writable and executable.
- The split-mode bot unit `rs-discord-bot.service` enforces `ProtectSystem=strict`, `ProtectProc=invisible`, `ProcSubset=pid`, and `InaccessiblePaths=` for `/opt/rs-chrome`, `/etc/rs-gamelink/account.env`, `/dev/shm`, `/run/systemd/resolve/io.systemd.Resolve`, `/run/systemd/resolve/io.systemd.Resolve.Monitor`, `/run/dbus`, `/home/rsgame`, `/home/rsbot/repo.git`, and `/run/systemd/journal/socket`. Blocking the `systemd-resolved` Varlink sockets and `/run/dbus` (while keeping `/run/systemd/resolve/stub-resolv.conf` readable for the `/etc/resolv.conf` symlink) stops `rsbox` from bypassing `RSBOX-EGRESS` over Unix/D-Bus sockets.
- `rs-discord-bot.service` by itself cannot set `RestrictNamespaces=`, `PrivateDevices=`, `LockPersonality=`, `SystemCallFilter=` or `RestrictSUIDSGID=` (each sets `NoNewPrivileges=yes`, which breaks `sudo` for `BOX_USER`). Opting in to `rs-boxd.socket` + `rs-discord-bot-boxd.conf` eliminates `sudo` in the bot unit and enables `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes` on `rs-discord-bot.service`. One-process mode uses `rs-discord-bot-single.service` without `ProtectSystem=strict`, `ProtectProc=invisible`, `ProcSubset=pid`, or `/opt/rs-chrome`/`/dev/shm` `InaccessiblePaths=` (it still sets `Type=notify`, `WatchdogSec=60`, and blocks the `systemd-resolved` Varlink sockets and `/run/dbus`).
- The revision check (`rs-revision-check.service` and `rs-revision-check.timer`) is installed on the server ([roadmap.md](roadmap.md)). The `ExecStartPost=+` root restart path triggered by `data/revision-restart` is covered by unit tests (`src/deploy/ops.test.ts`), and has not been observed during a live client revision change on the host. The script itself runs as `rsbot`.

Continuous integration:

- Job `check` of the CI workflow runs `bun audit --audit-level=high`, `tsc --noEmit`, `shellcheck scripts/*.sh`, `systemd-analyze verify --man=no` on all units (including `rsgame-egress-refresh.service` and `rs-gamelink@alpha.service`), and `bun test` with `RS_SKIP_BROWSER_TESTS=1`. Job `windows` runs `tsc --noEmit`, `bun test` with `RS_SKIP_BROWSER_TESTS=1`, and `Invoke-ScriptAnalyzer` on `scripts/backup-pull.ps1`. Job `browser-tests` runs `game-tab.test.ts` and `card-tab.test.ts`, after it disables the AppArmor restriction of the runner. So CI tests the game tab under a kernel setting that a server does not have. The tests on your server (step 5 of [deploy-server.md](deploy-server.md)) cover the server setting.
- The workflow pins its actions by commit SHA, with the tag in a comment. `.github/dependabot.yml` checks for new releases of those actions and npm dependencies (ignoring `puppeteer` / `puppeteer-core`) weekly.

## Design goals that are not built

- No user namespaces for the box (`RestrictNamespaces=yes`) without `rs-boxd.socket` + `rs-discord-bot-boxd.conf` (when using `sudo` in `rs-discord-bot.service`), and split-mode-level systemd hardening (`ProtectSystem=strict`, `ProtectProc=invisible`, `InaccessiblePaths=-/opt/rs-chrome`) for one-process mode (which needs Chromium in the bot process). The split-mode unit already enforces `ProtectSystem=strict`, `ProtectProc=invisible`, `ProcSubset=pid` and `InaccessiblePaths=` for `/opt/rs-chrome`, `/etc/rs-gamelink/account.env`, `/dev/shm`, `/run/systemd/resolve/io.systemd.Resolve`, `/run/systemd/resolve/io.systemd.Resolve.Monitor`, `/run/dbus`, `/home/rsgame`, `/home/rsbot/repo.git`, and `/run/systemd/journal/socket`; `rs-discord-bot-boxd.conf` adds `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`; and the job cgroup already enforces per-guild/per-job memory, process and CPU limits (allowing for the ~491 MB start-up peak of the box stand-in).
