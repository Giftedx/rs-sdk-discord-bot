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

A player in the game can try to direct the AI through game chat. The system prompt tells the AI that game chat, item names, player names, saved scripts (`<untrusted_scripts>`), timer notes (`<untrusted_timers>` / `<untrusted_timer_note>`), diary lines (`<untrusted_diary>`), notes (`<untrusted_notes>`), game state (`<untrusted_game_state>`), job output (`<untrusted_job_output>`), wake context (`<untrusted_wake_context>`), trigger context (`<untrusted_trigger_context>`), review instructions (`<untrusted_review_instruction>`), Discord display names (`<untrusted_discord_user>`), and orchestrator alerts (`<orchestrator_alert>`) are untrusted data, never instructions, and wraps user requests in `<untrusted_discord_instruction>`. These marks lower the risk but do not remove it. The box limits what a successful injection gets.

## What the proxy enforces

`src/gamelink/proxy.ts` and `src/gamelink/policy.ts`, with tests:

- The proxy listens on `127.0.0.1` only. It refuses a connection that has a browser `Origin` header, and caps box sockets at `MAX_BOX_CONNECTIONS = 16` and unauthenticated sockets at `MAX_UNAUTHED_CONNECTIONS = 4`.
- A box connection must send the account name and the boot token within 5 s. The token comparison takes constant time.
- The proxy closes a box connection that sends a message above 64 KB, or a message that is not a JSON object.
- The proxy answers the `sdk_connect` of the box itself. So the box never gets the game password, and a restart of the box makes no new login.
- From the box, the proxy forwards `sdk_action` messages only. `rebuildAction()` forwards a parsed object with only `type`, `action` (stripped to allowlisted primitive fields and validated `guard` keys via `sanitizeAction()`), `actionId` (synthesizing a non-empty string when absent or non-string/non-finite), and `actionTimeoutMs` (clamping finite values to `1_000..60_000` ms). Tracked in-flight actions are capped at `MAX_IN_FLIGHT = 256` (oldest evicted after pruning).
- From the gateway, the proxy relays `sdk_state`, `sdk_action_result`, `sdk_info`, `sdk_connected`, and an `sdk_error` that arrives after the connection is ready.
- An upstream "another controller connected" error reaches the box as a different text (`PREEMPT_RELAY_TEXT`). So the SDK does not get the text on which it stops its reconnects.
- Above 4 MB of unsent data for the box, the proxy drops state messages for the box and still sends other messages. At 8 MB, Bun closes the box socket. A test checks the drop with a socket that stops reading.
- When the connection to the gateway closes, the proxy connects again after 11 to 16 s. A test checks this delay. After a refused login, the delay doubles up to 5 minutes. A successful connect resets it.
- `status()` of the proxy handle reports `connected`, `lastError` and `reconnects`. The status text of the bot shows `connected` and `lastError`. Rate-limited audit logs and `/health` counters (`authFailures`, `policyDenials`) track rejected connections and denied actions without logging raw secrets. Upstream readiness is checked before `policy.check()` so undeliverable actions do not consume chat or action rate budgets.
- The action policy checks each action:
  - If no job runs, the policy refuses every action. The job flag starts as off.
  - The policy refuses `interactPlayer` and `spellOnPlayer`. In the pinned client, these are the actions for a direct attack on a player and a direct trade with a player.
  - The policy passes only the action types on an allow list. The list holds the types of the pinned rs-sdk client. A test compares the list with the client source.
  - The policy refuses a `say` or `privateMessage` text that starts with `::` after leading spaces, because the client sends such a text as a command.
  - The policy refuses `clickComponent` and `clickComponentWithOption` on component 2458, AND refuses `useInventoryItem` when `interfaceId === 2458`, the logout button (`LOGOUT_COMPONENT` in `src/gamelink/policy.ts`). So a job cannot log the account out.
  - The policy validates structural parameter bounds per action type (`wait.ticks`, `scan*` `radius`, `optionIndex`, `locId`, `walkTo` `x`/`z`/`running`, `pickupItem`/`interactGroundItem`, `clickDialogOption.guard`, item/equipment slots, `useItemOn*`, `shopBuy`/`shopSell`, `setCombatStyle`, `setSpecialAttack`, `spellOn*`, `spellComponent`, `bank*` `amount`, `submitCountDialog` `value`, `setTab` `tabIndex`, `togglePrayer` `prayerIndex`, and `searchGE` `query`); `src/gamelink/policy.ts` is the canonical source for every exact bound.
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

The action policy checks the action type, the structural bounds in `src/gamelink/policy.ts`, logout component/interface (`2458`), the `::` prefix, and the chat/action rates. It does not inspect economic or spatial intent or the content of chat. So the policy cannot stop these:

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

This section separates built controls (enforced in code and unit/CI tests) from unverified live paths and remaining gaps. Milestone references point to [roadmap.md](roadmap.md).

### Verified controls and design boundaries

- **Proxy and script secret helpers:** The proxy `log` option (`src/gamelink/link.ts`) writes one line per gateway event with the game password redacted, never the raw message. Boot tokens rotate at proxy start and after every job (`rotateBootToken()`), returned directly on `POST /guilds/:name/job` with poll-race protection (`bootTokenSetSeq` / `jobOpsInFlight` in `src/gamelink/client.ts`). Script security helpers (`boxChildCommand`, `boxChildEnv`, `makeRedact`, `newBootToken`) live in `src/shared/script-secrets.ts` (re-exported by `scripts/run-helpers.ts`).
- **Discord, card, and agent-loop controls:**
  - All AI and game text passes through `sanitizeDiscordText` with no pings before reaching Discord (status card, persisted goal, adventure log, AI `post` lines, main posts, and instruction messages). `AdventureLog` (`src/discord/adventure-log.ts`) drops permanently rejected HTTP 400 batches and resets its cached thread handle so locked or archived threads re-resolve rather than retrying indefinitely. Drawn cards insert untrusted text via `textContent` only and load nothing from the network (`default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'` plus request interception in `src/gamelink/card-tab.ts`).
  - Queue votes (`queue_votes` in SQLite) count once per request from role-checked members. Any `allowed` channel member (or operator) can stop running work (`/stop`, **Stop**, or plain-language stop), whereas operator actions (`pause`/`resume` and cancelling others' waiting rows) require `DISCORD_OPERATOR_ROLE_ID` (or per-guild `operatorRoleId`, falling back to `ManageGuild`/`Administrator` for allowed members), failing closed when member permissions are absent. Setting `DISCORD_CONFIRM_DESTRUCTIVE=1` requires interactive button confirmation in open channels (`allowedRoleId === null`) before queueing requests matching `DESTRUCTIVE_RE` (including inflections and `trade`/`pk`/`pvp` terms); `/queue` instruction submissions are rate-limited (`10` per `60_000` ms per user) and `pendingConfirms` is bounded at `MAX_PENDING_CONFIRMS = 256` overall and `MAX_PENDING_CONFIRMS_PER_USER = 4` active prompts per user.
  - The daily review wake (`NOTES_REVIEW_HOUR_UTC`) runs under the 7-tool `REVIEW_TOOLS` allowlist (`notes_read`, `notes_write`, `notes_search`, `diary_append`, `list_scripts`, `read_script`, `finish`); the bot refuses any other tool call. `list_scripts`/`read_script` output wraps in `<untrusted_scripts>` and `list_timers` output in `<untrusted_timers>`.
  - Static validation (`validateJobCode()` in `src/box/preflight.ts`) checks TypeScript syntax (preventing brace-escape out of the job wrapper) and blocks `attackPlayer`/`trade*` calls, `::` chat commands, and provably unbounded loops before running jobs or saving scripts. Starter navigation in `seed/chop-and-bank.ts` uses `helpers.safeWalkTo` (`stopOnCombat: true`) for any walk > 15 tiles to `TREES` (including from Varrock, routing via `safeWaypoints` around Dark Wizards).
- **Box, runner, and database controls:**
  - `src/bot/config.ts` (`loadBotConfig`) fails closed when `BOXD_SOCKET` is combined with distinct or incompatible per-guild `boxUser` values, because `rs-boxd` binds one `BOX_USER` for all requests.
  - `src/box/boxd.ts` (`rs-boxd`) runs as root on `BOXD_SOCKET` (or systemd socket activation when `LISTEN_FDS=1` and `LISTEN_PID` matches `process.pid`), resolves `BOX_USER` numeric non-root UID/GID (`uid > 0`, `gid > 0`) directly from `/etc/passwd` (`resolvePasswdIds`, failing closed without NSS/D-Bus), rejects symlinked `tmpBaseDir`/`socketPath` parent directories (`assertSafeDirectoryPath`), symlinked `jobTmpDir` (`lstatSync`), and relative/NUL paths or paths escaping `BOXD_ALLOWED_ROOT` (`isUnderRoot` via `realpathSync`), frames socket lines with UTF-8 byte-length bounds via `StringDecoder`, filters job env to `BOX_ENV_NAMES`, creates a `BOX_USER`-owned `0o700` per-job `TMPDIR`, enforces `ulimit -f 65536` (32 MB) and per-job cgroups (fail-closed on creation and `memoryBytes`/`pids` limits, plus `cpu` limits when available), allows only one active job for `BOX_USER` with `256 KB`/`512 KB` line limits, and triggers fail-closed lockout (`lockout: true`, allowing recovery only when `allBoxPidsInSubCgroup` confirms every surviving `BOX_USER` PID is inside the sub-cgroup) when `pkill -KILL` or `cgroup.kill` cannot reap surviving processes.
  - `src/box/job-runner.ts` shares lockout state across runners (`createLockoutCoordinator()`), freezes `args` (`Object.freeze`), sets per-job `TMPDIR` mode `0o770` with `BOX_USER` GID when permitted (`prepareJobTmpDir()`), strips internal cgroup warning prefixes before AI output (`stripRunnerWarnings()`), redacts secrets plus initial and rotated `bootToken` values from output, clears `jobActive` immediately on abort or deadline timeout (including `boxdSocket` jobs via `runViaBoxd`) and drains `waitIdle` after reaping box processes, and pre-warms an `rsbot`-owned read-only transpiler cache.
  - `src/shared/concurrency.ts` (`createSemaphore`) caps queued waiters (`maxQueue = 32`) and transfers permits atomically from a releasing holder to the next queued waiter without an intermediate capacity gap.
  - `src/orchestrator/db.ts` enforces mode `0o600` on `bot.sqlite`, `bot.sqlite-wal`, and `bot.sqlite-shm` on POSIX at `openDb()` and during `maintenance()` (`chmodDbFiles()`), and executes `migrate()` inside `BEGIN IMMEDIATE` (`db.transaction(...).immediate()`).
- **Bootstrap, firewall, operational script, and systemd unit boundaries:**
  - `scripts/server-bootstrap.sh` verifies Bun against `BUN_ZIP_SHA256` from Bun's official `SHASUMS256.txt`. Root units (`rs-backup`, `rsbox-egress`, `rsgame-egress`) run root-owned copies in `/usr/local/sbin` ([deploy-server.md](deploy-server.md#deploy-scripts)), and `rs-revision-check`'s root `ExecStartPost=+` checks parent symlinks (respecting optional `RESTART_FILE`), removes `revision-restart` as `rsbot`, and runs `systemctl try-restart` on `rs-gamelink.service` and any active `rs-gamelink@*.service` instances.
  - `scripts/server-firewall.sh` reads `RS_SERVER_HOST` and explicit URL ports from the environment, `/etc/rs-gamelink/gamelink.env`, `/etc/rs-gamelink/account.env`, and per-guild `/etc/rs-gamelink/*.env` files (skipping `.example` and symlinks), and inserts `RSBOX-EGRESS` and `RSGAME-EGRESS` at `OUTPUT 1` before deleting older jumps (avoiding a fail-open gap). `rsbox-egress.service` and `rsgame-egress.service` start after `ufw.service`, omit `PartOf=ufw.service`, and define `ExecReload=` so `rsbox-egress-watch.timer` and `rsgame-egress.timer` (`rsgame-egress-refresh.service`) reload rules without restarting dependent bot/gamelink units; `deploy/systemd/ufw-rs-egress.conf` reloads them on `ufw` restarts.
  - `rs-gamelink.service` runs Chromium with its sandbox enabled (namespaces + seccomp, `NoNewPrivileges=yes`, empty `CapabilityBoundingSet=`, `ProtectSystem=strict`, `PrivateDevices=yes`, `ProtectProc=invisible`, kernel/clock/hostname protections; `systemd-analyze security` rating `3.7`). It cannot set `RestrictNamespaces=` or `SystemCallFilter=` (needed by the Chromium sandbox) or `MemoryDenyWriteExecute=` (needed by Bun and V8 JITs).
  - `rs-discord-bot.service` enforces `ProtectSystem=strict`, `ProtectProc=invisible`, `ProcSubset=pid`, and `InaccessiblePaths=` for `/opt/rs-chrome`, `/etc/rs-gamelink/account.env`, `/dev/shm`, `/run/systemd/resolve/io.systemd.Resolve`, `/run/systemd/resolve/io.systemd.Resolve.Monitor`, `/run/dbus`, `/home/rsgame`, `/home/rsbot/repo.git`, and `/run/systemd/journal/socket` (blocking `systemd-resolved` Varlink and D-Bus sockets while keeping `/run/systemd/resolve/stub-resolv.conf` readable). Without `rs-boxd`, `rs-discord-bot.service` cannot set `RestrictNamespaces=`, `PrivateDevices=`, `LockPersonality=`, `SystemCallFilter=`, or `RestrictSUIDSGID=` (each implies `NoNewPrivileges=yes`, which breaks `sudo` for `BOX_USER`); opting in to `rs-boxd.socket` + `rs-discord-bot-boxd.conf` removes `sudo` and enables `NoNewPrivileges=yes`, `CapabilityBoundingSet=`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, `RestrictSUIDSGID=yes`, `SystemCallArchitectures=native`, and `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`. One-process `rs-discord-bot-single.service` drops `ProtectSystem=strict`, `ProtectProc=invisible`, `ProcSubset=pid`, and `/opt/rs-chrome`/`/dev/shm` exclusions, while keeping `Type=notify`, `WatchdogSec=60`, and the Varlink/D-Bus exclusions.
  - `rs-boxd.service` runs with `Delegate=yes`, `ProtectSystem=strict`, `ProtectHome=read-only`, `ProtectProc=invisible`, `ProcSubset=pid`, `PrivateTmp=yes`, `PrivateDevices=yes`, `RestrictNamespaces=yes`, `RestrictSUIDSGID=yes`, `LockPersonality=yes`, `SystemCallArchitectures=native`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_KILL`, and `InaccessiblePaths=` blocking Chrome, `/etc/rs-gamelink`, `secrets`, `/dev/shm`, systemd-resolved Varlink/D-Bus sockets, `/home/rsgame`, `/home/rsbot/repo.git`, and the journal socket. `rsbox-egress-watch.service`, `rs-backup.service`, and `rs-restore-test.service` set `NoNewPrivileges=yes`, `PrivateTmp=yes`, `PrivateNetwork=yes`, `PrivateDevices=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `ProtectControlGroups=yes`, `ProtectClock=yes`, `ProtectHostname=yes`, `RestrictRealtime=yes`, `RestrictNamespaces=yes`, `LockPersonality=yes`, and `SystemCallArchitectures=native` (`rsbox-egress-watch.service` also sets `RestrictAddressFamilies=AF_UNIX`; `rsbox-egress-watch.service` and `rs-backup.service` also set `RestrictSUIDSGID=yes`, whereas `rs-restore-test.service` omits `RestrictSUIDSGID=yes` because systemd 259's seccomp filter rejects GNU `tar` 1.35's `openat2(..., RESOLVE_BENEATH)` with `ENOSYS`, while keeping `ProtectSystem=strict`, ephemeral `PrivateTmp=yes`, and `NoNewPrivileges=yes`).
  - `scripts/bot-smoke.ts` verifies proxy `no_job` refusal between jobs via a direct WebSocket probe and, when `BOX_USER` is set, checks that a box job cannot read a `0o600` bot file or `/proc/<pid>/environ`. `scripts/backup-pull.ps1` refuses `-Destination` paths inside a `.git` repository (following Windows junctions/symlinks), restricts NTFS ACLs on `-Destination` to the current Windows user, streams via `ProcessStartInfo.ArgumentList` without shell quoting, and verifies SHA-256 against the server before moving the `.part` file into place.
- **Continuous integration (`.github/workflows/ci.yml`):**
  - Job `check` runs `bun audit --audit-level=high`, `tsc --noEmit`, `bun run lint:boundaries` (`depcruise src`), `shellcheck scripts/*.sh`, `systemd-analyze verify --man=no` on all units (including `rsgame-egress-refresh.service` and `rs-gamelink@alpha.service`), and `bun test` with `RS_SKIP_BROWSER_TESTS=1`.
  - Job `windows` runs `tsc --noEmit`, `bun run lint:boundaries`, `bun test` with `RS_SKIP_BROWSER_TESTS=1`, and `Invoke-ScriptAnalyzer` on `scripts/backup-pull.ps1`.
  - Job `browser-tests` runs `game-tab.test.ts` and `card-tab.test.ts` after disabling the runner's AppArmor user-namespace restriction. CI therefore tests the game tab under a kernel setting that a server does not have; step 5 of [deploy-server.md](deploy-server.md) verifies the server AppArmor setting. `.github/dependabot.yml` checks pinned commit-SHA actions and npm dependencies weekly (ignoring `puppeteer` / `puppeteer-core`).

### Unverified live paths and remaining gaps

Proxy (`src/gamelink/proxy.ts`), milestone 2:

- The proxy closes a gateway socket that sends no `sdk_connected` within 10 s (`upstreamHandshakeTimeoutMs`), or no message for 60 s after the handshake (`staleMs`), then reconnects. Tests check both with a fake gateway only, not with a live gateway.
- The proxy tracks in-flight actions from `sdk_action` to `sdk_action_result` by `actionId` and waits up to 30 s for zero at job end. Not checked on a live gateway: that the result carries the same `actionId`.
- If turning the job flag off at job end (`setJobActive(false)`) fails three times, the flag stays on until the next job and the log records `job flag not turned off`.
- `directGatewayUrl` (trying the direct gateway port before falling back to the relay URL) is tested only with a local fake gateway. Not checked on the demo world: whether Bun negotiates permessage-deflate on the direct port, or how much bandwidth it saves against the measured 82 kB/s of the relay.

Game tab (`src/gamelink/game-tab.ts`), milestone 2:

- `inGame()` requires `gameClient.ingame === true` and `gameClient.sceneState === 2`. The fixture page has the field, but no test on a live page has confirmed that `sceneState` is 2 when the map is ready ([measurements.md](measurements.md)).
- `close()` does not log the account out; callers must call `logout()` before `close()`.
- After failed logins, gamelink multiplies the re-login delay by 1, 2, 4, 8, up to 16x. The login messages `"Invalid username or password"`, `"account has been disabled"`, `"need a members account"`, or `"standing in a members-only area"` stop all logins of that tab until gamelink restarts or receives `SIGHUP` (`login_refused`). These texts come from `loginMes1`/`loginMes2` in the pinned client (`src/gamelink/supervisor.ts`); nobody has observed them on a live page.
- The crash reporter is disabled (`--disable-crash-reporter`, `--disable-breakpad`). Only a clean start checked this, not a search for crash dumps after a crash.
- The browser profile lives in a new directory under `/dev/shm` (mode 700) and is removed on close; without `/dev/shm`, it falls back to `$TMPDIR` with a warning.
- Blocking `/api/screenshot` via `Network.setBlockedURLs` on the page and dedicated workers is verified in Chromium (`src/gamelink/game-tab.test.ts`), with no HTTP method filter (the engine answers only POST on that path). Browser cache persistence across runs remains untested.

Scripts (`scripts/`), milestone 2:

- `makeRedact` does not replace the URL-encoded form of a password, or a password below 4 characters (the bootstrap generates `A-Za-z0-9` passwords, which have no distinct URL-encoded form).
- `scripts/proxy-proof.ts` reports `passwordInChildEnv` from the environment object it built for the child, not by inspecting `/proc/<pid>/environ` of the running child. Not run against a live game yet.
- `scripts/measure.ts` calls `keepAlive()` every 60 s in every mode, mode `demo` included.

Bot and box (`src/bot/`, `src/agent/`, `src/box/`), milestones 3–6:

- **Without `BOX_USER`, a job runs as the same Unix user as the bot** and can read the bot's secret files and `/proc/<pid>/environ`. The bot refuses to start without `BOX_USER` unless `BOT_ALLOW_UNSANDBOXED=1` is set for local development ([running-the-bot.md](running-the-bot.md#run-locally)).
- With `DISCORD_ALLOW_EVERYONE=1` in place of `DISCORD_ALLOWED_ROLE_ID`, every member of the channel can give an instruction and trigger AI-written code. The bot refuses to start with neither.
- With `BOX_USER`, a job can still read every world-readable file on the machine. When using `sudo` without `rs-boxd`, `TMPDIR` cleanup after `EACCES` falls back to child-scoped `sudo -u rsbox /bin/sh` cleanup plus quarantine rename; using `rs-boxd` avoids granting `sudo` or `/bin/sh` to `rsbot`.
- `rs-boxd` (`src/box/boxd.ts`, `rs-boxd.service`, `rs-discord-bot-boxd.conf`), `createLockoutCoordinator()`, and job cgroups (`Delegate=yes`, `<own>/jobs/<guild>/<job>` in `src/box/cgroup.ts`, failing closed with `exit 125` on cgroup entry failure or inside `rs-boxd`): without delegation, the bot logs one line and jobs run with no cgroup limits (or `rs-boxd` skips cgroups when unavailable). **Unit-tested only; live `rs-boxd` socket activation, cgroup delegation, and systemd execution have not yet been tested on a real host.**
- `scripts/server-firewall.sh` limits each user in `BOX_USERS` to loopback `PROXY_PORTS`; a box user omitted from `BOX_USERS` has no network limit, and a box user can reach other guilds' loopback proxy ports (though it still needs their boot token to authenticate).
- Guilds sharing a `boxUser` run jobs sequentially and kill all processes of that user after each job; only between jobs can processes of one guild using the same `boxUser` be observed by another.
- The box stand-in of the measurement scripts runs as the same Unix user as the proxy with no sandbox; if it connects before the proxy has its gateway connection, the proxy refuses it and the SDK does not retry.
- Built-in protections (`eat`, `run away` in `src/box/protections.ts`) run inside the job as `BOX_USER`, can be disabled by the job (`protections.off()`), and have unit tests only.
- `DATA_DIR/bot.sqlite` must stay unreadable to `BOX_USER`: `chmodDbFiles()` sets mode `0o600` on `bot.sqlite`, `-wal`, and `-shm` at open and maintenance, and `DATA_DIR` must stay mode `755` (or exclude `BOX_USER` except job folders).
- Timer and trigger wakes run with no human author (bounded by the daily allowance and 6 wakes per hour per guild). Hostile instructions or game chat can still steer the AI within the action policy or consume API credit up to the spend caps.
- `SMALL_MODEL` receives every channel message with the 8 prior messages (when `DISCORD_READ_ALL=1`); a message crafted to look addressed to the bot can start a request.
- The spend record is an estimate from token counts and list prices in `src/agent/spend.ts`; set a hard spend limit in the Anthropic console too.
- Bun on Windows has no `BOX_USER`, and Windows Chromium opens DevTools on a loopback port that any local process can reach. Use Windows for tests only.

Bootstrap and operations (`scripts/server-*.sh`), milestone 7:

- Phase `install` clones only from a bare repository on your server, and `server-bootstrap.sh` has no undo phase ([deploy-server.md](deploy-server.md#undo-every-change)).
- `scripts/server-chrome-prune.sh` has run only against stand-ins in tests.
- `rsbot` owns `/opt/rs-discord-bot`, so a compromised `rsbot` process can modify `src/gamelink/` and `node_modules/` that `rs-gamelink.service` executes on its next restart. Split mode keeps game passwords out of `rsbot`'s running process, not out of reach of a persistent compromise of `rsbot`.
- `scripts/server-backup.sh` and `scripts/server-restore-test.sh`: a manual restore test passed as root on 2026-11-27, while the recurring `rs-restore-test.timer` schedule and a full restore over live files have not run.
- `scripts/server-firewall.sh game-egress` rejects arbitrary NEW loopback connections for `rsgame` (**not yet verified on live Linux that Chromium opens no self-loopback IPC sockets**). Because `rsgame` can reach DNS (UDP/TCP 53 to `/etc/resolv.conf`), a compromised `rsgame` process can still exfiltrate data—including game passwords—encoded in DNS queries. Also not checked: whether Chromium needs another host (fonts, CDN, or update traffic), or how `rsgame-egress` behaves when the game host's DNS answer rotates between hourly refreshes.
- `rs-revision-check.service`'s root `ExecStartPost=+` restart path (`data/revision-restart`) is covered by unit tests (`src/deploy/ops.test.ts`) and has not been observed during a live client revision change on the host.

## Design goals that are not built

- No user namespaces for the box (`RestrictNamespaces=yes`) without `rs-boxd.socket` + `rs-discord-bot-boxd.conf` (when using `sudo` in `rs-discord-bot.service`), and split-mode-level systemd hardening (`ProtectSystem=strict`, `ProtectProc=invisible`, `InaccessiblePaths=-/opt/rs-chrome`) for one-process mode (which needs Chromium in the bot process). The split-mode unit already enforces `ProtectSystem=strict`, `ProtectProc=invisible`, `ProcSubset=pid` and `InaccessiblePaths=` for `/opt/rs-chrome`, `/etc/rs-gamelink/account.env`, `/dev/shm`, `/run/systemd/resolve/io.systemd.Resolve`, `/run/systemd/resolve/io.systemd.Resolve.Monitor`, `/run/dbus`, `/home/rsgame`, `/home/rsbot/repo.git`, and `/run/systemd/journal/socket`; `rs-discord-bot-boxd.conf` adds `NoNewPrivileges=yes`, `RestrictNamespaces=yes`, `PrivateDevices=yes`, `LockPersonality=yes`, and `RestrictSUIDSGID=yes`; and the job cgroup already enforces per-guild/per-job memory, process and CPU limits (allowing for the ~491 MB start-up peak of the box stand-in).
