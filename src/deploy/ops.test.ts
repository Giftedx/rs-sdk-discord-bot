// Checks of the systemd units, scripts/server-revision-check.sh and scripts/server-alert.sh. The
// script tests run bash with stand-ins for curl and systemctl; they are skipped when bash is not found.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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
    // /run/rs-gamelink also holds the sockets and locks of rs-gamelink@ instances, so a stop or a
    // crash of the all-guild unit must not remove it.
    'RuntimeDirectoryPreserve=yes',
    // Exit 2 is a configuration error or a held lock; a restart would fail the same way.
    'RestartPreventExitStatus=2',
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
  // The script writes GAME_SEEN there. Only RuntimeDirectory= keeps it writable under ProtectSystem=strict.
  expect(gameEgressLines).toContain('RuntimeDirectory=rs-game-egress');
  expect(read('../../scripts/server-firewall.sh')).toContain('GAME_SEEN:-/run/rs-game-egress/hosts}');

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
  // Root runs rs-boxd from the root-owned copy, not from the checkout that rsbot can write.
  expect(boxdSvcLines).toContain('WorkingDirectory=/usr/local/lib/rs-boxd');
  expect(boxdSvcLines).toContain('ExecStart=/usr/local/bin/bun --smol --no-env-file --config=/dev/null /usr/local/lib/rs-boxd/src/box/boxd.ts');
  // Jobs still run in the checkout; BOXD_ALLOWED_ROOT no longer defaults to the working directory.
  expect(boxdSvcLines).toContain('Environment=BOXD_ALLOWED_ROOT=/opt/rs-discord-bot');
  const boxdHidden = (boxdSvcLines.find((x) => x.startsWith('InaccessiblePaths=')) ?? '').split(/\s+/);
  for (const hidden of ['-/var/backups/rs-discord-bot', '-/run/systemd/private', '-/etc/rs-gamelink', '-/opt/rs-discord-bot/secrets'])
    expect(boxdHidden).toContain(hidden);
  expect(boxdSvcLines).toContain('CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_KILL');
  expect(boxdSvcLines).toContain('RestrictSUIDSGID=yes');
  expect(boxdSvcLines).toContain('RestrictNamespaces=yes');
  expect(boxdSvcLines).toContain('RuntimeDirectoryMode=0755');
  expect(boxdSvcLines).toContain('RuntimeDirectoryPreserve=yes');
  // Jobs write to their TMPDIR under BOXD_TMP_DIR and may write to /tmp and /var/tmp. Each is a
  // private tmpfs with a size cap, so jobs cannot fill the disk or the memory. This replaces
  // PrivateTmp=yes, which gave the unit a private /tmp and /var/tmp on disk without a cap.
  expect(boxdSvcLines).toContain('Environment=BOXD_TMP_DIR=/run/rs-boxd/tmp');
  expect(boxdSvcLines.some((x) => x.startsWith('PrivateTmp='))).toBe(false);
  const tmpfs = new Map(boxdSvcLines
    .filter((x) => x.startsWith('TemporaryFileSystem='))
    .flatMap((x) => x.slice('TemporaryFileSystem='.length).split(/\s+/))
    .map((e) => [e.slice(0, e.indexOf(':')), e.slice(e.indexOf(':') + 1).split(',')] as const));
  for (const [mount, mode] of [['/run/rs-boxd/tmp', 'mode=0755'], ['/tmp', 'mode=1777'], ['/var/tmp', 'mode=1777']] as const) {
    const opts = tmpfs.get(mount) ?? [];
    expect(opts).toContain(mode);
    expect(opts).toContain('nosuid');
    expect(opts.find((o) => o.startsWith('size='))).toMatch(/^size=\d+M$/);
  }
  expect(boxdSvcLines).toContain('ProtectProc=invisible');
  expect(boxdSvcLines).toContain('ProcSubset=pid');
  expect(boxdSvcLines.find((x) => x.startsWith('InaccessiblePaths='))).toContain('-/dev/shm');
  expect(boxdSvcLines.some((x) => x.startsWith('PrivateNetwork='))).toBe(false);
  // Unlike the sudo-mode bot unit (NO_NEW_PRIVS above), rs-boxd starts jobs without sudo: root
  // drops to BOX_USER with setgid()/setuid() (CAP_SETGID/CAP_SETUID), which no_new_privs allows.
  // The jobs inherit the flag, so a setuid-root binary cannot give them the unit's capabilities.
  expect(boxdSvcLines).toContain('NoNewPrivileges=yes');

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
    // As in rs-gamelink.service: exit 2 is a configuration error or a held lock, and a restart
    // would fail the same way.
    'RestartPreventExitStatus=2',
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

// Directories that a user other than root can write: rsbot owns the checkout, every user owns a
// home, and anyone can write the temporary directories. A root process must not run a program or
// a Bun script from there, must not load an EnvironmentFile from there, and must not start in such
// a directory, where Bun reads bunfig.toml (a top-level preload there runs before the entry file).
const NOT_ROOT_OWNED = ['/opt/rs-discord-bot', '/home', '/tmp', '/var/tmp', '/dev/shm'];
const notRootOwned = (p: string) => NOT_ROOT_OWNED.some((d) => p === d || p.startsWith(`${d}/`));

test('root units and root Exec lines run only root-owned code, and Bun reads no config file', () => {
  const dir = path('../../deploy/systemd/');
  const problems: string[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.service') || n.endsWith('.conf')).sort()) {
    const l = lines(read(`../../deploy/systemd/${name}`));
    const user = l.find((x) => x.startsWith('User='))?.slice('User='.length);
    const rootUnit = user === undefined || user === 'root' || user === '0';
    const value = (x: string) => x.slice(x.indexOf('=') + 1);
    for (const x of l) {
      if (rootUnit && x.startsWith('WorkingDirectory=') && notRootOwned(value(x).replace(/^[-~]/, '')))
        problems.push(`${name}: root starts in ${value(x)}`);
      if (rootUnit && x.startsWith('EnvironmentFile=') && notRootOwned(value(x).replace(/^-/, '')))
        problems.push(`${name}: root loads ${value(x)}`);
      if (!/^Exec[A-Za-z]*=/.test(x)) continue;
      // The prefixes "+" and "!" run the command with root's privileges even when User= is set.
      const prefix = /^[-@:+!|]*/.exec(value(x))![0];
      if (!rootUnit && !/[+!]/.test(prefix)) continue;
      const [program = '', ...args] = value(x).slice(prefix.length).split(/\s+/);
      if (!program.startsWith('/') || notRootOwned(program)) problems.push(`${name}: root runs ${program}`);
      const interp = basename(program);
      if (interp === 'bun') {
        if (!args.includes('--config=/dev/null')) problems.push(`${name}: root runs Bun without --config=/dev/null`);
        const entry = args.find((a) => !a.startsWith('-')) ?? '';
        if (!entry.startsWith('/') || notRootOwned(entry)) problems.push(`${name}: root runs the Bun script ${entry}`);
      } else if ((interp === 'sh' || interp === 'bash') && args[0] !== '-c') {
        const entry = args.find((a) => !a.startsWith('-')) ?? '';
        if (!entry.startsWith('/') || notRootOwned(entry)) problems.push(`${name}: root runs the shell script ${entry}`);
      }
    }
  }
  expect(problems).toEqual([]);
});

// The root-owned copy of rs-boxd holds the files that server-deploy-check.sh lists in BOXD_FILES.
const boxdFiles = () => {
  const m = /^BOXD_FILES=\(([^)]*)\)$/m.exec(read('../../scripts/server-deploy-check.sh'));
  return (m?.[1] ?? '').split(/\s+/).filter(Boolean);
};

test('the rs-boxd copy is exactly src/box/boxd.ts and the modules it imports', () => {
  const closure = new Set<string>();
  const visit = (rel: string) => {
    if (closure.has(rel)) return;
    closure.add(rel);
    const text = read(`../../${rel}`);
    // A dynamic import or require could load a file that is not in the copy.
    expect(text).not.toMatch(/\b(?:require|import)\s*\(/);
    for (const m of text.matchAll(/^\s*(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm)) {
      const spec = m[1] ?? m[2]!;
      if (spec.startsWith('node:')) continue;
      // Any import that is not a node: builtin must be a relative .ts file, so the copy needs no node_modules.
      expect(spec).toMatch(/^\.\.?\//);
      visit(join(rel, '..', spec).replace(/\\/g, '/').replace(/(\.ts)?$/, '.ts'));
    }
  };
  visit('src/box/boxd.ts');
  expect(boxdFiles()).toEqual([...closure].sort());
});

test.skipIf(process.platform === 'win32')('the rs-boxd copy loads outside the checkout and ignores a bunfig.toml preload', () => {
  // The Bun flags of the unit: the words of ExecStart between the Bun binary and the entry file.
  const exec = (lines(read('../../deploy/systemd/rs-boxd.service')).find((x) => x.startsWith('ExecStart=')) ?? '').slice('ExecStart='.length).split(/\s+/);
  const flags = exec.slice(1).filter((a) => a.startsWith('-'));
  expect(flags).toContain('--config=/dev/null');
  const dir = mkdtempSync(join(tmpdir(), 'rs-boxd-copy-'));
  try {
    for (const rel of boxdFiles()) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), read(`../../${rel}`));
    }
    // A preload in the working directory runs before the entry file unless Bun reads no config.
    writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(dir, 'preload.ts'), `require('node:fs').writeFileSync(${JSON.stringify(join(dir, 'preloaded'))}, '1');\n`);
    writeFileSync(join(dir, 'load.ts'), "const m = await import('./src/box/boxd.ts');\nconsole.log(typeof m.createBoxdServer);\n");
    const load = (args: string[]) => {
      rmSync(join(dir, 'preloaded'), { force: true });
      const r = Bun.spawnSync([process.execPath, ...args, join(dir, 'load.ts')], { cwd: dir, env: { PATH: process.env.PATH ?? '' } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), preloaded: existsSync(join(dir, 'preloaded')) };
    };

    // Positive control: without --config=/dev/null, Bun runs the preload of this bunfig.toml.
    const control = load(flags.filter((a) => a !== '--config=/dev/null'));
    expect(control.err).toBe('');
    expect(control.code).toBe(0);
    expect(control.preloaded).toBe(true);

    // With the flags of the unit, the copy loads and the preload does not run.
    const unit = load(flags);
    expect(unit.err).toBe('');
    expect(unit.out).toBe('function\n');
    expect(unit.code).toBe(0);
    expect(unit.preloaded).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test.skipIf(!bash)('revision check: without RS_BOT_PAGE_URL the bot page URL uses RS_SERVER_HOST as loadConfig reads it, and a bad host fails without its value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-rev-host-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  try {
    // A curl stand-in that logs the config it reads on stdin (the URL) and serves a page.
    writeFileSync(p('curl'), [
      '#!/usr/bin/env bash',
      'out=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = --output ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'cat >>"$CURL_LOG"',
      'printf "page" >"$out"',
    ].join('\n') + '\n');
    chmodSync(p('curl'), 0o755);
    const check = (env: Record<string, string>) => {
      rmSync(p('revision.txt'), { force: true });
      rmSync(p('curl.log'), { force: true });
      const r = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
        env: {
          ...process.env, CURL: p('curl'), CURL_LOG: p('curl.log'),
          STATE_FILE: p('revision.txt'), FLAG_FILE: p('revision-changed'), RESTART_FILE: p('revision-restart'),
          ENV_FILE: p('none.env'), GAMELINK_ENV: p('no-gl.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
          RS_BOT_PAGE_URL: '', RS_SERVER_HOST: '',
          ...env,
        },
      });
      const fetched = existsSync(p('curl.log')) ? readFileSync(p('curl.log'), 'utf8') : '';
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), fetched };
    };

    // Trimmed, in lower case and without trailing dots, as src/shared/config.ts reads it.
    const padded = check({ RS_SERVER_HOST: ' GAME.Example.org. ' });
    expect(padded.out).toContain('first check of https://game.example.org/bot');
    expect(padded.fetched).toBe('url = "https://game.example.org/bot"\n');
    expect(padded.code).toBe(0);

    // A host that is empty after the trim falls back to the default of the bot, the demo world.
    for (const host of ['', '  ']) {
      const demo = check({ RS_SERVER_HOST: host });
      expect(demo.fetched).toBe('url = "https://rs-sdk.maxbittker.com/bot"\n');
      expect(demo.code).toBe(0);
    }

    // loadConfig refuses these; the check fetches nothing and names the setting, not the value.
    for (const host of ['game_x.example.org', '[2001:db8::1]', 'game.example.or\u212a']) {
      const bad = check({ RS_SERVER_HOST: host });
      expect(bad.code).toBe(1);
      expect(bad.out).toContain('RS_SERVER_HOST');
      expect(bad.out).not.toContain(host);
      expect(bad.fetched).toBe('');
    }

    // An explicit RS_BOT_PAGE_URL is used as it is, and RS_SERVER_HOST is not read.
    const explicit = check({ RS_BOT_PAGE_URL: 'https://Game.Example.org/bot', RS_SERVER_HOST: 'game_x.example.org' });
    expect(explicit.fetched).toBe('url = "https://Game.Example.org/bot"\n');
    expect(explicit.code).toBe(0);

    // A value read from the gamelink or account file is normalised the same way. A value that is
    // empty after the trim falls through to the next file; a bad one stops without its value.
    writeFileSync(p('gl.env'), 'RS_SERVER_HOST=   \n');
    writeFileSync(p('acc.env'), 'RS_SERVER_HOST= Split.Example.org.\n');
    const fromFiles = check({ GAMELINK_ENV: p('gl.env'), ACCOUNT_ENV_FILE: p('acc.env') });
    expect(fromFiles.fetched).toBe('url = "https://split.example.org/bot"\n');
    expect(fromFiles.code).toBe(0);
    writeFileSync(p('gl.env'), 'RS_SERVER_HOST=Game.Example.org.\n');
    const fromGamelink = check({ GAMELINK_ENV: p('gl.env'), ACCOUNT_ENV_FILE: p('acc.env') });
    expect(fromGamelink.fetched).toBe('url = "https://game.example.org/bot"\n');
    expect(fromGamelink.code).toBe(0);
    // A value that is only white space in the environment counts as unset, as in loadConfig and the
    // firewall, so the bot env file is read next.
    writeFileSync(p('bot.env'), 'RS_SERVER_HOST=Bot.Example.org\n');
    const blankEnv = check({ RS_SERVER_HOST: '   ', ENV_FILE: p('bot.env'), GAMELINK_ENV: p('gl.env'), ACCOUNT_ENV_FILE: p('acc.env') });
    expect(blankEnv.fetched).toBe('url = "https://bot.example.org/bot"\n');
    expect(blankEnv.code).toBe(0);
    writeFileSync(p('gl.env'), 'RS_SERVER_HOST=game_x.example.org\n');
    const badFile = check({ GAMELINK_ENV: p('gl.env'), ACCOUNT_ENV_FILE: p('acc.env') });
    expect(badFile.code).toBe(1);
    expect(badFile.out).toContain('RS_SERVER_HOST');
    expect(badFile.out).not.toContain('game_x');
    expect(badFile.fetched).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!bash)('revision check: a cachebust token with an i is stripped whole in every installed locale, so a game-server restart is no revision change', () => {
  // Under tr_TR, [a-z] leaves out i: without the C locale the token "abci12" would be cut at the i,
  // and a routine restart that changes the token would restart gamelink.
  // A locale counts when bash can switch to it: bash warns on stderr when it cannot.
  const usable = (l: string) => Bun.spawnSync([bash!, '-c', 'LC_ALL=$1; :', '_', l]).stderr.toString() === '';
  const locales = ['C', ...['C.UTF-8', 'en_US.UTF-8', 'tr_TR.UTF-8'].filter(usable)];
  const dir = mkdtempSync(join(tmpdir(), 'rs-rev-locale-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  try {
    writeFileSync(p('curl'), [
      '#!/usr/bin/env bash',
      'out=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = --output ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'cfg="$(cat)"',
      'if [[ "$cfg" == *"/bot/client.js"* ]]; then echo "$cfg" >>"$CLIENT_LOG"; printf "console.log(1);" >"$out"',
      'else printf "%s" "$PAGE_TEXT" >"$out"; fi',
    ].join('\n') + '\n');
    chmodSync(p('curl'), 0o755);
    for (const locale of locales) {
      rmSync(p('revision.txt'), { force: true });
      rmSync(p('client.log'), { force: true });
      const run = (token: string) => {
        const r = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
          env: {
            ...process.env, LC_ALL: locale, CURL: p('curl'), CLIENT_LOG: p('client.log'),
            PAGE_TEXT: `<script>import { Client } from './bot/client.js?v=${token}';</script>`,
            STATE_FILE: p('revision.txt'), FLAG_FILE: p('revision-changed'), RESTART_FILE: p('revision-restart'),
            ENV_FILE: p('none.env'), GAMELINK_ENV: p('no-gl.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
            RS_BOT_PAGE_URL: 'https://game.example.org/bot',
          },
        });
        return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
      };
      expect({ locale, out: run('abci12').out.includes('first check') }).toEqual({ locale, out: true });
      const second = run('xyzi34');
      expect({ locale, code: second.code, noChange: second.out.includes('no change') }).toEqual({ locale, code: 0, noChange: true });
      // client.js is fetched with the whole token.
      expect({ locale, log: readFileSync(p('client.log'), 'utf8') }).toEqual({
        locale, log: 'url = "https://game.example.org/bot/client.js?v=abci12"\nurl = "https://game.example.org/bot/client.js?v=xyzi34"\n',
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!bash)('D-298: the revision check logs the bot page URL without its userinfo, query or fragment, but fetches it whole', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-rev-shown-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  try {
    // A curl stand-in that logs each URL it reads, serves a page that loads client.js, and fails client.js
    // when CLIENT_FAIL is set.
    writeFileSync(p('curl'), [
      '#!/usr/bin/env bash',
      'out=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = --output ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'cfg="$(cat)"',
      'echo "$cfg" >>"$CURL_LOG"',
      'if [[ "$cfg" == *"/bot/client.js"* ]]; then [ -n "$CLIENT_FAIL" ] && exit 22; printf "console.log(1);" >"$out"',
      `else printf "%s" "<script>import { Client } from './bot/client.js?v=abc123';</script>" >"$out"; fi`,
    ].join('\n') + '\n');
    chmodSync(p('curl'), 0o755);
    const check = (extra: Record<string, string> = {}) => {
      rmSync(p('revision.txt'), { force: true });
      rmSync(p('curl.log'), { force: true });
      const r = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
        env: {
          ...process.env, CURL: p('curl'), CURL_LOG: p('curl.log'), CLIENT_FAIL: '',
          STATE_FILE: p('revision.txt'), FLAG_FILE: p('revision-changed'), RESTART_FILE: p('revision-restart'),
          ENV_FILE: p('none.env'), GAMELINK_ENV: p('no-gl.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
          RS_BOT_PAGE_URL: 'https://u:pw9@game.example.org/bot?k=q1#frag', ...extra,
        },
      });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), fetched: readFileSync(p('curl.log'), 'utf8') };
    };
    const ok = check();
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('first check of https://game.example.org/bot: sha256 ');
    for (const hidden of ['u:pw9', 'pw9', 'k=q1', 'frag']) expect({ hidden, shown: ok.out.includes(hidden) }).toEqual({ hidden, shown: false });
    // The fetches keep the URL as configured, so a bot page behind userinfo still loads, and client.js keeps it too.
    expect(ok.fetched).toBe('url = "https://u:pw9@game.example.org/bot?k=q1#frag"\nurl = "https://u:pw9@game.example.org/bot/client.js?v=abc123"\n');

    const failed = check({ CLIENT_FAIL: '1' });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('could not fetch https://game.example.org/bot/client.js');
    for (const hidden of ['u:pw9', 'abc123']) expect({ hidden, shown: failed.out.includes(hidden) }).toEqual({ hidden, shown: false });

    // D-305, D-310: the authority is the text after :// up to the first /, ? or #, as the bot's URL parser and
    // curl read it, and client.js comes from it. An @ after the authority may belong to a password that holds a
    // raw /, ? or #, or to a path, query or fragment: the shell cannot tell, so the log shows no part of such a URL.
    const hidden = 'https://(URL not shown)';
    for (const [page, shown, secrets, client] of [
      ['https://u:pw9@game.example.org/bot#frag9', 'https://game.example.org/bot', ['pw9', 'frag9'], 'https://u:pw9@game.example.org/bot/client.js?v=abc123'],
      ['https://user:se?cret@game.example.org/bot', hidden, ['user', 'cret'], null],
      ['https://user:se#cret@game.example.org/bot', hidden, ['user', 'cret'], null],
      ['https://user:p/w0rd@game.example.org/bot', hidden, ['user', 'w0rd'], null],
      ['https://game.example.org/bot?u=a@b&token=SECRET9', hidden, ['SECRET9', 'b&token'], 'https://game.example.org/bot/client.js?v=abc123'],
      ['https://game.example.org/bot#a@SECRET9', hidden, ['SECRET9'], 'https://game.example.org/bot/client.js?v=abc123'],
      ['https://game.example.org/@bot', hidden, ['@bot'], 'https://game.example.org/bot/client.js?v=abc123'],
      // D-325: a query right after the host also ends the authority, so client.js comes from the host root.
      ['https://game.example.org?x=1', 'https://game.example.org', ['x=1'], 'https://game.example.org/bot/client.js?v=abc123'],
    ] as const) {
      for (const extra of [{}, { CLIENT_FAIL: '1' }] as Record<string, string>[]) {
        const r = check({ RS_BOT_PAGE_URL: page, ...extra });
        expect({ page, extra, shown: r.out.includes(shown) }).toEqual({ page, extra, shown: true });
        for (const h of secrets) expect({ page, extra, h, leaked: r.out.includes(h) }).toEqual({ page, extra, h, leaked: false });
        if (client) expect({ page, extra, client: r.fetched.split('\n')[1] }).toEqual({ page, extra, client: `url = "${client}"` });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!bash)('D-316: the revision check fetches with curl globbing off, so [ ] { } in the bot page URL reach the server as written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-rev-glob-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  try {
    // A curl stand-in that logs its arguments and the URL it reads on stdin, and serves a page.
    writeFileSync(p('curl'), [
      '#!/usr/bin/env bash',
      'echo "args: $*" >>"$CURL_LOG"',
      'out=""',
      'while [ $# -gt 0 ]; do',
      '  if [ "$1" = --output ]; then out="$2"; shift 2; continue; fi',
      '  shift',
      'done',
      'cat >>"$CURL_LOG"',
      'printf "page" >"$out"',
    ].join('\n') + '\n');
    chmodSync(p('curl'), 0o755);
    const r = Bun.spawnSync([bash!, path('../../scripts/server-revision-check.sh')], {
      env: {
        ...process.env, CURL: p('curl'), CURL_LOG: p('curl.log'),
        STATE_FILE: p('revision.txt'), FLAG_FILE: p('revision-changed'), RESTART_FILE: p('revision-restart'),
        ENV_FILE: p('none.env'), GAMELINK_ENV: p('no-gl.env'), ACCOUNT_ENV_FILE: p('no-acc.env'),
        RS_BOT_PAGE_URL: 'https://game.example.org/b{o,x}t[1]',
      },
    });
    expect(r.exitCode).toBe(0);
    const log = readFileSync(p('curl.log'), 'utf8');
    expect(log).toMatch(/^args: .*--globoff/m);
    expect(log).toContain('url = "https://game.example.org/b{o,x}t[1]"\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test('the revision check and the game egress normalise a game host with the same normalize_host', () => {
  const fn = (rel: string) => /^normalize_host\(\) \{\n[\s\S]*?\n\}$/m.exec(read(rel))?.[0];
  const egress = fn('../../scripts/server-firewall.sh');
  expect(egress).toBeDefined();
  expect(fn('../../scripts/server-revision-check.sh')).toBe(egress);
});

test('the revision check header names each setting the script reads from a file, with its files in the order the script tries them', () => {
  const text = read('../../scripts/server-revision-check.sh');
  const header = text.slice(0, text.indexOf('\nset -euo pipefail\n'));
  const code = text.slice(header.length);
  // What the script reads: each read_env NAME "$FILE" call, in order. Every call names its file.
  const calls = [...code.matchAll(/\bread_env (\S+)( "\$(\w+)")?/g)];
  expect(calls.length).toBeGreaterThan(0);
  const fromCode: Record<string, string[]> = {};
  for (const [, name, , file] of calls) {
    expect({ name, file }).toEqual({ name, file: expect.stringMatching(/^[A-Z_]+$/) });
    (fromCode[name!] ??= []).push(file!);
  }
  // What the header says: one line "#   NAME: FILE, FILE" per name.
  const fromHeader: Record<string, string[]> = {};
  for (const [, name, files] of header.matchAll(/^# {3}([A-Z_]+): ([A-Z_]+(?:, [A-Z_]+)*)/gm)) fromHeader[name!] = files!.split(', ');
  expect(fromHeader).toEqual(fromCode);
});

test('the alert unit gives the script time for its wait', () => {
  const alert = lines(read('../../deploy/systemd/rs-alert@.service'));
  expect(alert).toContain('TimeoutStartSec=420');
  expect(read('../../scripts/server-alert.sh')).toContain('ALERT_WAIT_SEC="${ALERT_WAIT_SEC:-300}"');
});

test('the alert unit runs the script again after an outage of Discord, with no limit, and not after a wrong setting', () => {
  // systemd reads StartLimitIntervalSec in [Unit], and the restart settings in [Service].
  const [unit, service] = read('../../deploy/systemd/rs-alert@.service').split('\n[Service]\n').map(lines) as [string[], string[]];
  expect(unit).toContain('StartLimitIntervalSec=0');
  for (const want of ['Type=oneshot', 'Restart=on-failure', 'RestartSec=300', 'RestartPreventExitStatus=1']) expect(service).toContain(want);
});

test('D-303: every shell script runs in the C locale, set right after `set -euo pipefail`', () => {
  // systemd passes the system locale (/etc/locale.conf) to its units: under tr_TR, [a-z] leaves out i.
  const dir = path('../../scripts/');
  const scripts = readdirSync(dir).filter(f => f.endsWith('.sh')).sort();
  expect(scripts.length).toBeGreaterThanOrEqual(9);
  for (const f of scripts) {
    const text = read(`../../scripts/${f}`);
    expect({ f, c: /\nset -euo pipefail\n(?:#.*\n)*export LC_ALL=C\n/.test(text) }).toEqual({ f, c: true });
  }
});

test.skipIf(!bash)('D-303: the alert for a failed unit whose name holds an i is sent in every locale bash can switch to', () => {
  const usable = (l: string) => Bun.spawnSync([bash!, '-c', 'LC_ALL=$1; :', '_', l]).stderr.toString() === '';
  const locales = ['C', ...['C.UTF-8', 'en_US.UTF-8', 'tr_TR.UTF-8'].filter(usable)];
  const dir = mkdtempSync(join(tmpdir(), 'rs-alert-locale-'));
  const p = (n: string) => join(dir, n).replace(/\\/g, '/');
  mkdirSync(join(dir, 'data'));
  try {
    writeFileSync(p('bot.env'), 'DISCORD_TOKEN=tok-123\nDISCORD_CHANNEL_ID=11111111111111111\nALERT_CHANNEL_ID=22222222222222222\n');
    writeFileSync(p('systemctl'), '#!/usr/bin/env bash\necho failed\nexit 1\n');
    writeFileSync(p('curl'), '#!/usr/bin/env bash\nfor a; do last="$a"; done\necho "$last" >>"$CURL_LOG"\nprintf 200\n');
    chmodSync(p('systemctl'), 0o755);
    chmodSync(p('curl'), 0o755);
    for (const locale of locales) {
      rmSync(p('curl.log'), { force: true });
      rmSync(join(dir, 'data'), { recursive: true, force: true });
      mkdirSync(join(dir, 'data'));
      const r = Bun.spawnSync([bash!, path('../../scripts/server-alert.sh'), 'rs-discord-bot.service'], {
        env: {
          ...process.env, LC_ALL: locale, APP_DIR: dir.replace(/\\/g, '/'), ENV_FILE: p('bot.env'),
          ALERT_WAIT_SEC: '0', ALERT_FAILED_WAIT_SEC: '0', SYSTEMCTL: p('systemctl'), CURL: p('curl'), CURL_LOG: p('curl.log'),
        },
      });
      const out = r.stdout.toString() + r.stderr.toString();
      expect({ locale, unit: out.includes('rs-discord-bot.service'), unknown: out.includes('unknown unit') }).toEqual({ locale, unit: true, unknown: false });
      expect({ locale, sent: existsSync(p('curl.log')) }).toEqual({ locale, sent: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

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
