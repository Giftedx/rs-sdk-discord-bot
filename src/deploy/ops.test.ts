// Checks of the systemd units, scripts/server-revision-check.sh and scripts/server-alert.sh. The
// script tests run bash with stand-ins for curl and systemctl; they are skipped when bash is not found.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string) => readFileSync(path(rel), 'utf8').replace(/\r\n/g, '\n');
const lines = (unit: string) => unit.split('\n').filter((l) => l !== '' && !l.startsWith('#'));

const split = read('../../deploy/systemd/rs-discord-bot.service');
const single = read('../../deploy/systemd/rs-discord-bot-single.service');
const BOX_LIMITS = [
  'ProtectProc=invisible',
  'ProcSubset=pid',
  'InaccessiblePaths=-/opt/rs-chrome -/etc/rs-gamelink/account.env -/dev/shm -/run/systemd/resolve/io.systemd.Resolve -/run/systemd/resolve/io.systemd.Resolve.Monitor -/run/dbus -/home/rsgame -/home/rsbot/repo.git -/run/systemd/journal/socket',
  'ProtectSystem=strict',
];
// For a unit with User=, each of these sets NoNewPrivileges=yes (systemd.exec(5)), and then
// sudo cannot start the jobs as the box user.
const NO_NEW_PRIVS = ['RestrictSUIDSGID=', 'NoNewPrivileges=', 'RestrictNamespaces=', 'PrivateDevices=', 'LockPersonality=', 'SystemCallFilter=', 'MemoryDenyWriteExecute='];

test('the split-mode bot unit sets the box limits and keeps the old lines', () => {
  const l = lines(split);
  for (const want of [
    ...BOX_LIMITS,
    'Type=notify',
    'TimeoutStartSec=180',
    'NotifyAccess=main',
    'WatchdogSec=60',
    'After=network-online.target rs-gamelink.service rsbox-egress.service',
    'Requires=rsbox-egress.service',
    'EnvironmentFile=/opt/rs-discord-bot/secrets/bot.env',
    'ExecStart=/usr/local/bin/bun --smol --no-env-file src/bot/main.ts',
    'Delegate=yes',
    'OnFailure=rs-alert@%n.service',
    'StartLimitIntervalSec=600',
    'StartLimitBurst=3',
  ])
    expect(l).toContain(want);
  expect(l.find((x) => x.startsWith('ReadWritePaths='))).toContain('/opt/rs-discord-bot/data');
  expect(l.filter((x) => NO_NEW_PRIVS.some((k) => x.startsWith(k)))).toEqual([]);
});

test('the one-process unit has none of the limits that break Chromium', () => {
  const l = lines(single);
  for (const key of ['ProtectProc', 'ProcSubset'])
    expect(l.some((x) => x.startsWith(`${key}=`))).toBe(false);
  const inacc = l.find((x) => x.startsWith('InaccessiblePaths=')) ?? '';
  expect(inacc).not.toContain('/opt/rs-chrome');
  expect(inacc).not.toContain('/dev/shm');
  for (const want of [
    'Type=notify',
    'TimeoutStartSec=180',
    'NotifyAccess=main',
    'WatchdogSec=60',
    'InaccessiblePaths=-/run/systemd/resolve/io.systemd.Resolve -/run/systemd/resolve/io.systemd.Resolve.Monitor -/run/dbus',
    'After=network-online.target rsbox-egress.service',
    'Requires=rsbox-egress.service',
    'EnvironmentFile=-/opt/rs-discord-bot/secrets/account.env',
    'EnvironmentFile=/opt/rs-discord-bot/secrets/bot.env',
    'EnvironmentFile=-/opt/rs-discord-bot/server.env',
    'ExecStart=/usr/local/bin/bun --smol --no-env-file src/bot/main.ts',
    'Delegate=yes',
    'OnFailure=rs-alert@%n.service',
    'StartLimitBurst=3',
    'Conflicts=rs-discord-bot.service rs-gamelink.service',
  ])
    expect(l).toContain(want);
});

test('the revision unit restarts gamelink only if it runs, with "$" escaped for systemd', () => {
  const unit = read('../../deploy/systemd/rs-revision-check.service');
  const post = lines(unit).find((x) => x.startsWith('ExecStartPost=+'));
  expect(post).toContain('systemctl try-restart rs-gamelink.service');
  expect(post).toContain('systemctl list-units --type=service --state=active --plain --no-legend');
  expect(post).toContain('rs-gamelink@*.service');
  expect(post).toContain('systemctl try-restart -- "$$u"');
  expect(post).toContain('data/revision-restart');
  expect(post).toContain('[ ! -L /opt/rs-discord-bot ] && [ ! -L /opt/rs-discord-bot/data ]');
  expect(post).toContain('[ ! -L "$${f%/*}" ]');
  expect(post).toContain('runuser -u rsbot -- rm -f -- "$$f"');
  expect(post).toContain('[ ! -L "$$f" ]');
  expect(post).not.toMatch(/[^$]\$f/);
  expect(post).not.toMatch(/(?:^|[^$])\$(?!\$)/);
  const l = lines(unit);
  for (const want of [
    'OnFailure=rs-alert@%n.service',
    'ProtectSystem=strict',
    'CapabilityBoundingSet=',
    'PrivateDevices=yes',
    'ProtectProc=invisible',
    'InaccessiblePaths=-/opt/rs-chrome',
  ])
    expect(l).toContain(want);
});

test('gamelink, split bot, alert, backup, and egress units enforce split-mode boundaries and hardening', () => {
  const gamelink = read('../../deploy/systemd/rs-gamelink.service');
  const glLines = lines(gamelink);
  expect(gamelink).not.toContain('/opt/rs-discord-bot/server.env');
  expect(gamelink).not.toContain('set -ea');
  for (const want of [
    'Type=notify',
    'TimeoutStartSec=120',
    'NotifyAccess=main',
    'WatchdogSec=60',
    'After=network-online.target rsgame-egress.service',
    'Requires=rsgame-egress.service',
    'UMask=0077',
    'ReadWritePaths=-/home/rsgame/.cache',
    'EnvironmentFile=/etc/rs-gamelink/account.env',
    'EnvironmentFile=-/etc/rs-gamelink/gamelink.env',
    'ExecStart=/usr/local/bin/bun --smol --no-env-file src/gamelink/main.ts',
  ])
    expect(glLines).toContain(want);

  const splitLines = lines(split);
  expect(splitLines).toContain('Conflicts=rs-discord-bot-single.service');
  expect(split).not.toContain('set -ea');
  expect(splitLines).toContain('EnvironmentFile=/opt/rs-discord-bot/secrets/bot.env');
  expect(splitLines).toContain('ExecStart=/usr/local/bin/bun --smol --no-env-file src/bot/main.ts');

  const alertLines = lines(read('../../deploy/systemd/rs-alert@.service'));
  for (const want of ['ProtectSystem=strict', 'CapabilityBoundingSet=', 'PrivateDevices=yes', 'ProtectProc=invisible', 'InaccessiblePaths=-/opt/rs-chrome'])
    expect(alertLines).toContain(want);

  const egressLines = lines(read('../../deploy/systemd/rsbox-egress.service'));
  expect(egressLines.find((x) => x.startsWith('Before='))).toContain('rs-discord-bot-single.service');
  expect(egressLines.some((x) => x.startsWith('ExecStop='))).toBe(false);
  expect(egressLines.some((x) => x.startsWith('PartOf='))).toBe(false);
  expect(egressLines).toContain('After=local-fs.target ufw.service');
  expect(egressLines).toContain('RemainAfterExit=yes');
  expect(egressLines).toContain('ExecReload=/usr/local/sbin/rs-server-firewall egress ${PROXY_PORTS}');
  expect(egressLines).toContain('OnFailure=rs-alert@%n.service');

  const egressWatchLines = lines(read('../../deploy/systemd/rsbox-egress-watch.service'));
  expect(egressWatchLines).toContain('Type=oneshot');
  const egressWatchExec = egressWatchLines.find((x) => x.startsWith('ExecStart='));
  expect(egressWatchExec).toContain('rsbox-egress.service');
  expect(egressWatchExec).toContain('rsgame-egress.service');
  expect(egressWatchExec).toContain('systemctl reload');
  expect(egressWatchExec).not.toMatch(/\b(try-)?restart\b/);
  for (const want of [
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'PrivateNetwork=yes',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes',
    'ProtectControlGroups=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'RestrictRealtime=yes',
    'RestrictNamespaces=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'SystemCallArchitectures=native',
    'RestrictAddressFamilies=AF_UNIX',
  ])
    expect(egressWatchLines).toContain(want);
  const egressWatchTimerLines = lines(read('../../deploy/systemd/rsbox-egress-watch.timer'));
  expect(egressWatchTimerLines).toContain('[Timer]');

  const ufwDropInLines = lines(read('../../deploy/systemd/ufw-rs-egress.conf'));
  expect(ufwDropInLines).toContain('ExecStartPost=-/usr/bin/systemctl reload --no-block rsbox-egress.service rsgame-egress.service');

  const gameEgressLines = lines(read('../../deploy/systemd/rsgame-egress.service'));
  expect(gameEgressLines).toContain('OnFailure=rs-alert@%n.service');
  expect(gameEgressLines).toContain('RemainAfterExit=yes');
  expect(gameEgressLines).toContain('ExecReload=/usr/local/sbin/rs-server-firewall game-egress-refresh');

  const gameEgressTimerLines = lines(read('../../deploy/systemd/rsgame-egress.timer'));
  expect(gameEgressTimerLines).toContain('Unit=rsgame-egress-refresh.service');

  const gameEgressRefreshLines = lines(read('../../deploy/systemd/rsgame-egress-refresh.service'));
  expect(gameEgressRefreshLines).toContain('Type=oneshot');
  expect(gameEgressRefreshLines.some((x) => x.startsWith('RemainAfterExit='))).toBe(false);
  expect(gameEgressRefreshLines).toContain('OnFailure=rs-alert@%n.service');
  expect(gameEgressRefreshLines).toContain('ExecCondition=/usr/bin/systemctl is-active --quiet rsgame-egress.service');
  expect(gameEgressRefreshLines).toContain('ExecStart=/usr/bin/systemctl reload rsgame-egress.service');
  expect(gameEgressRefreshLines).toContain('NoNewPrivileges=yes');
  expect(gameEgressRefreshLines).toContain('ProtectSystem=strict');

  const backupLines = lines(read('../../deploy/systemd/rs-backup.service'));
  for (const want of [
    'OnFailure=rs-alert@%n.service',
    'TimeoutStartSec=600',
    'NoNewPrivileges=yes',
    'PrivateNetwork=yes',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ReadWritePaths=/var/backups/rs-discord-bot /opt/rs-discord-bot/data',
    'ProtectHome=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes',
    'ProtectControlGroups=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'RestrictRealtime=yes',
    'RestrictNamespaces=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'SystemCallArchitectures=native',
  ])
    expect(backupLines).toContain(want);

  const restoreTestLines = lines(read('../../deploy/systemd/rs-restore-test.service'));
  expect(restoreTestLines).toContain('OnFailure=rs-alert@%n.service');
  expect(restoreTestLines).toContain('ExecStart=/usr/local/sbin/rs-server-restore-test');
  expect(restoreTestLines).toContain('NoNewPrivileges=yes');
  expect(restoreTestLines).toContain('PrivateTmp=yes');
  expect(restoreTestLines).toContain('PrivateNetwork=yes');
  expect(restoreTestLines).toContain('PrivateDevices=yes');
  expect(restoreTestLines).toContain('ProtectSystem=strict');
  expect(restoreTestLines).toContain('RestrictNamespaces=yes');
  expect(restoreTestLines).toContain('LockPersonality=yes');
  expect(restoreTestLines).toContain('SystemCallArchitectures=native');
  expect(restoreTestLines).not.toContain('RestrictSUIDSGID=yes');
  const restoreTimerLines = lines(read('../../deploy/systemd/rs-restore-test.timer'));
  expect(restoreTimerLines).toContain('OnCalendar=weekly');

  const boxdSocketLines = lines(read('../../deploy/systemd/rs-boxd.socket'));
  expect(boxdSocketLines).toContain('ListenStream=/run/rs-boxd/boxd.sock');
  expect(boxdSocketLines).toContain('SocketGroup=rsbot');
  expect(boxdSocketLines).toContain('SocketMode=0660');
  expect(boxdSocketLines).toContain('DirectoryMode=0755');

  const boxdSvcLines = lines(read('../../deploy/systemd/rs-boxd.service'));
  expect(boxdSvcLines).toContain('StartLimitIntervalSec=600');
  expect(boxdSvcLines).toContain('StartLimitBurst=3');
  expect(boxdSvcLines).toContain('Delegate=yes');
  expect(boxdSvcLines).toContain('ExecStart=/usr/local/bin/bun --smol --no-env-file src/box/boxd.ts');
  expect(boxdSvcLines).toContain('CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_KILL');
  expect(boxdSvcLines).toContain('RestrictSUIDSGID=yes');
  expect(boxdSvcLines).toContain('RestrictNamespaces=yes');
  expect(boxdSvcLines).toContain('RuntimeDirectoryMode=0755');
  expect(boxdSvcLines).toContain('RuntimeDirectoryPreserve=yes');
  expect(boxdSvcLines).toContain('PrivateTmp=yes');
  expect(boxdSvcLines).toContain('ProtectProc=invisible');
  expect(boxdSvcLines).toContain('ProcSubset=pid');
  expect(boxdSvcLines.find((x) => x.startsWith('InaccessiblePaths='))).toContain('-/dev/shm');
  expect(boxdSvcLines.some((x) => x.startsWith('PrivateNetwork='))).toBe(false);
  expect(boxdSvcLines.some((x) => x.startsWith('NoNewPrivileges='))).toBe(false);

  const boxdDropInLines = lines(read('../../deploy/systemd/rs-discord-bot-boxd.conf'));
  for (const want of [
    'NoNewPrivileges=yes',
    'CapabilityBoundingSet=',
    'RestrictNamespaces=yes',
    'PrivateDevices=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'RestrictRealtime=yes',
    'LockPersonality=yes',
    'RestrictSUIDSGID=yes',
    'SystemCallArchitectures=native',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'Environment=BOXD_SOCKET=/run/rs-boxd/boxd.sock',
  ])
    expect(boxdDropInLines).toContain(want);
  expect(boxdDropInLines.some((x) => x.startsWith('ProtectControlGroups='))).toBe(false);

  const gamelinkTplLines = lines(read('../../deploy/systemd/rs-gamelink@.service'));
  for (const want of [
    'Environment=GAMELINK_GUILD=%i',
    'Environment=GAMELINK_SOCKET=/run/rs-gamelink/%i.sock',
    'Environment=GAMELINK_TOKEN_FILE=/etc/rs-gamelink/token',
    'NoNewPrivileges=yes',
    'CapabilityBoundingSet=',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ProtectProc=invisible',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'SystemCallArchitectures=native',
  ])
    expect(gamelinkTplLines).toContain(want);
});

// Not Windows (Git Bash / MSYS2 lacks Linux tools like flock and native symlinks) and not System32 (WSL).
const found = process.platform !== 'win32' ? Bun.which('bash') : null;
const bash = found && !/[\\/]system32[\\/]/i.test(found) ? found : null;
test.skipIf(!bash)('revision check: a changed hash writes the flag files and posts no alert', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-rev-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  try {
    // A curl stand-in that serves $PAGE_TEXT for /bot and $CLIENT_JS for /bot/client.js.
    writeFileSync(p('curl'), [
      '#!/usr/bin/env bash',
      'out=""; cfg=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = --output ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'cfg="$(cat)"',
      'if [[ "$cfg" == *"/bot/client.js"* ]]; then printf "%s" "$CLIENT_JS" >"$out"',
      'else printf "%s" "$PAGE_TEXT" >"$out"; fi',
    ].join('\n') + '\n');
    writeFileSync(p('alert'), '#!/usr/bin/env bash\necho "$@" >>"$ALERT_LOG"\n');
    chmodSync(p('curl'), 0o755);
    chmodSync(p('alert'), 0o755);
    const run = (page: string, clientJs = '', extra: Record<string, string> = {}) => {
      const r = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
        env: {
          ...process.env, CURL: p('curl'), ALERT_SCRIPT: p('alert'), ALERT_LOG: p('alert.log'),
          PAGE_TEXT: page, CLIENT_JS: clientJs,
          STATE_FILE: p('revision.txt'), FLAG_FILE: p('revision-changed'), RESTART_FILE: p('revision-restart'),
          ENV_FILE: p('none.env'), GAMELINK_ENV: p('no-gl.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
          RS_BOT_PAGE_URL: 'https://game.example.org/bot',
          ...extra,
        },
      });
      expect(r.exitCode).toBe(0);
      return r.stdout.toString();
    };
    expect(run('page one')).toContain('first check');
    expect(existsSync(p('revision-changed'))).toBe(false);
    expect(run('page one')).toContain('no change');
    expect(existsSync(p('revision-restart'))).toBe(false);
    expect(run('page two')).toContain('REVISION CHANGED');
    expect(readFileSync(p('revision-changed'), 'utf8')).toMatch(/^\S+ [0-9a-f]{64} [0-9a-f]{64}\n$/);
    expect(existsSync(p('revision-restart'))).toBe(true);
    expect(existsSync(p('alert.log'))).toBe(false);

    // Cachebust token changes on /bot with identical client.js must NOT trigger a restart.
    rmSync(p('revision.txt'), { force: true });
    rmSync(p('revision-changed'), { force: true });
    rmSync(p('revision-restart'), { force: true });
    expect(run("<script>import { Client } from './bot/client.js?v=abc123';</script>", 'console.log(1);')).toContain('first check');
    expect(run("<script>import { Client } from './bot/client.js?v=xyz999';</script>", 'console.log(1);')).toContain('no change');
    expect(existsSync(p('revision-restart'))).toBe(false);
    expect(run("<script>import { Client } from './bot/client.js?v=xyz999';</script>", 'console.log(2);')).toContain('REVISION CHANGED');
    expect(existsSync(p('revision-restart'))).toBe(true);

    // Respects DATA_DIR and GAMELINK_ENV.
    mkdirSync(join(dir, 'custom-data'));
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=split.example.org\n');
    writeFileSync(p('bot.env'), 'DATA_DIR=custom-data\n');
    const splitRun = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
      env: {
        ...process.env, CURL: p('curl'), PAGE_TEXT: 'split', CLIENT_JS: '',
        APP_DIR: dir.replace(/\\/g, '/'), ENV_FILE: p('bot.env'), GAMELINK_ENV: p('gamelink.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
      },
    });
    expect(splitRun.exitCode).toBe(0);
    expect(splitRun.stdout.toString()).toContain('https://split.example.org/bot');
    expect(existsSync(p('custom-data/revision.txt'))).toBe(true);

    // On revision change with custom DATA_DIR, revision-changed goes to DATA_DIR while default
    // RESTART_FILE stays under APP_DIR/data/ so rs-revision-check.service's ExecStartPost finds it.
    const splitChange = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
      env: {
        ...process.env, CURL: p('curl'), PAGE_TEXT: 'split-v2', CLIENT_JS: '',
        APP_DIR: dir.replace(/\\/g, '/'), ENV_FILE: p('bot.env'), GAMELINK_ENV: p('gamelink.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
      },
    });
    expect(splitChange.exitCode).toBe(0);
    expect(existsSync(p('custom-data/revision-changed'))).toBe(true);
    expect(existsSync(p('data/revision-restart'))).toBe(true);
    expect(existsSync(p('custom-data/revision-restart'))).toBe(false);

    // Creates missing DATA_DIR / parent directories on demand before writing state, flag, and restart files.
    const missingDataEnv = {
      ...process.env, CURL: p('curl'),
      APP_DIR: dir.replace(/\\/g, '/'), ENV_FILE: p('none.env'), GAMELINK_ENV: p('no-gl.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
      RS_BOT_PAGE_URL: 'https://game.example.org/bot',
      DATA_DIR: 'missing-data/nested',
    };
    const firstMissing = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
      env: { ...missingDataEnv, PAGE_TEXT: 'v1', CLIENT_JS: '' },
    });
    expect(firstMissing.exitCode).toBe(0);
    expect(existsSync(p('missing-data/nested/revision.txt'))).toBe(true);
    const secondMissing = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
      env: {
        ...missingDataEnv, PAGE_TEXT: 'v2', CLIENT_JS: '',
        FLAG_FILE: p('missing-flag-dir/revision-changed'),
        RESTART_FILE: p('missing-restart-dir/revision-restart'),
      },
    });
    expect(secondMissing.exitCode).toBe(0);
    expect(existsSync(p('missing-flag-dir/revision-changed'))).toBe(true);
    expect(existsSync(p('missing-restart-dir/revision-restart'))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('the alert unit gives the script time for its wait', () => {
  const alert = lines(read('../../deploy/systemd/rs-alert@.service'));
  expect(alert).toContain('TimeoutStartSec=420');
  expect(read('../../scripts/server-alert.sh')).toContain('ALERT_WAIT_SEC="${ALERT_WAIT_SEC:-300}"');
});

test.skipIf(!bash)('alert: no message when active or recovered oneshot (inactive); alerts when failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-alert-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  mkdirSync(join(dir, 'data'));
  try {
    writeFileSync(p('bot.env'), 'DISCORD_TOKEN=tok-123\nDISCORD_CHANNEL_ID=11111111111111111\nALERT_CHANNEL_ID=22222222222222222\n');
    // Stand-ins: systemctl prints $UNIT_STATE; curl logs its last argument (the URL) and answers 200.
    writeFileSync(p('systemctl'), '#!/usr/bin/env bash\necho "$UNIT_STATE"\n[ "$UNIT_STATE" = failed ]\n');
    writeFileSync(p('curl'), '#!/usr/bin/env bash\nfor a; do last="$a"; done\necho "$last" >>"$CURL_LOG"\nprintf 200\n');
    chmodSync(p('systemctl'), 0o755);
    chmodSync(p('curl'), 0o755);
    const run = (state: string, extra: Record<string, string> = {}) => Bun.spawnSync([bash!, path('../../scripts/server-alert.sh'), 'rs-gamelink.service'], {
      env: {
        ...process.env, APP_DIR: dir.replace(/\\/g, '/'), ENV_FILE: p('bot.env'), ALERT_WAIT_SEC: '0',
        SYSTEMCTL: p('systemctl'), CURL: p('curl'), CURL_LOG: p('curl.log'), UNIT_STATE: state,
        ...extra,
      },
    });

    const healed = run('active');
    expect(healed.exitCode).toBe(0);
    expect(healed.stdout.toString()).toContain('runs again (active); no Discord message');
    expect(existsSync(p('curl.log'))).toBe(false);

    const oneshotOk = run('inactive');
    expect(oneshotOk.exitCode).toBe(0);
    expect(oneshotOk.stdout.toString()).toContain('runs again (inactive); no Discord message');
    expect(existsSync(p('curl.log'))).toBe(false);

    // Already-failed services shorten ALERT_WAIT_SEC=300 down to ALERT_FAILED_WAIT_SEC=0.
    const down = run('failed', { ALERT_WAIT_SEC: '300', ALERT_FAILED_WAIT_SEC: '0' });
    expect(down.exitCode).toBe(0);
    expect(down.stdout.toString()).toContain('checking again in 0 s');
    expect(down.stdout.toString()).toContain('HTTP status 200');
    expect(readFileSync(p('curl.log'), 'utf8')).toBe('https://discord.com/api/v10/channels/22222222222222222/messages\n');

    const again = run('failed');
    expect(again.stdout.toString()).toContain('less than an hour ago');
    expect(readFileSync(p('curl.log'), 'utf8').split('\n').filter(Boolean)).toHaveLength(1);

    // Custom DATA_DIR in bot.env is created on demand before writing the stamp file.
    writeFileSync(p('bot.env'), 'DISCORD_TOKEN=tok-123\nDISCORD_CHANNEL_ID=11111111111111111\nALERT_CHANNEL_ID=22222222222222222\nDATA_DIR=custom-alert-data\n');
    const customDir = run('failed');
    expect(customDir.exitCode).toBe(0);
    expect(existsSync(p('custom-alert-data/alert-rs-gamelink.service.last'))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
