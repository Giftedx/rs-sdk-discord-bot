// Tests of the server scripts (firewall, backup and restore, restore test, chrome prune, alert,
// deploy check, bootstrap, dev stack), of the egress units that run them, and of the Dependabot
// and audit settings. They run bash with stand-ins for id, iptables, getent, runuser and the like,
// on temporary directories, never on the paths of the host. They are skipped when bash is not found.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from '../shared/config';

const script = (name: string) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
// Not Windows (Git Bash / MSYS2 lacks Linux tools like flock and native symlinks) and not System32 (WSL).
const found = process.platform !== 'win32' ? Bun.which('bash') : null;
const bash = found && !/[\\/]system32[\\/]/i.test(found) ? found : null;
const fwd = (p: string) => p.replace(/\\/g, '/');

function withDir(fn: (p: (n: string) => string, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'rs-srv-'));
  try { fn(n => fwd(join(dir, n)), dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function stub(p: (n: string) => string, name: string, body: string) {
  writeFileSync(p(`bin/${name}`), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p(`bin/${name}`), 0o755);
}

function run(args: string[], env: Record<string, string>, cwd?: string) {
  const r = Bun.spawnSync([bash!, ...args], { cwd, env: { ...process.env, ...env } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

/** The name that server-backup.sh gives an archive of that time: rs-discord-bot-<YYYYmmddTHHMMSSZ>.tar.gz. */
const backupName = (hoursAgo = 0) =>
  `rs-discord-bot-${new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/[-:]|\.\d+/g, '')}.tar.gz`;

function firewallStubs(p: (n: string) => string) {
  mkdirSync(p('bin'));
  stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
  stub(p, 'getent', 'printf "%s" "$GETENT_OUT"');
  const ipt = [
    'echo "$(basename "$0") $*" >>"$LOG"',
    'case " $* " in',
    '  *" -L "*) [ -n "$CHAIN_EXISTS" ]; exit;;',
    '  *" -S RSGAME-EGRESS"*) [ -n "$GAME_RULE" ] && echo "-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443 -j ACCEPT"; exit 0;;',
    '  *" -C "*) exit 1;;',
    'esac',
    'exit 0',
  ].join('\n');
  stub(p, 'iptables', ipt);
  stub(p, 'ip6tables', ipt);
  const restore = '{ echo "== $(basename "$0") $*"; cat; } >>"$LOG"';
  stub(p, 'iptables-restore', restore);
  stub(p, 'ip6tables-restore', restore);
  writeFileSync(p('resolv.conf'), 'nameserver 127.0.0.53\nnameserver 10.0.0.2\nnameserver 2001:db8::53\noptions edns0\n');
  writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=game.example.org\n');
}

const GETENT = '203.0.113.5     STREAM game.example.org\n203.0.113.5     DGRAM\n2001:db8::5     STREAM\n';

function writeSymlinkTarGz(outFile: string, name: string, linkname: string) {
  const hdr = Buffer.alloc(512);
  hdr.write(name, 0, 'utf8');
  hdr.write('0000777\0', 100, 'ascii');
  hdr.write('0000000\0', 108, 'ascii');
  hdr.write('0000000\0', 116, 'ascii');
  hdr.write('00000000000\0', 124, 'ascii');
  hdr.write('00000000000\0', 136, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write('2', 156, 'ascii'); // symlink
  hdr.write(linkname, 157, 'utf8');
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const tar = Buffer.concat([hdr, Buffer.alloc(1024)]);
  writeFileSync(outFile, Bun.gzipSync(tar));
}

// Every gamelink path points into the temporary directory, so a host with /etc/rs-gamelink
// (a server where the suite runs as root) adds no hosts or ports to the rules under test.
function fwEnv(p: (n: string) => string, extra: Record<string, string> = {}) {
  return {
    PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
    LOG: p('log'), RESOLV_CONF: p('resolv.conf'), GAMELINK_ENV: p('gamelink.env'), GETENT_OUT: GETENT,
    GAMELINK_ACCOUNT_ENV: p('no-account.env'), GAMELINK_ETC: p('no-gamelink-etc'), GAME_SEEN: p('seen/hosts'),
    CHAIN_EXISTS: '', GAME_RULE: '', RS_SERVER_HOST: '', ...extra,
  };
}

test.skipIf(!bash)('game-egress allows loopback DNS, the resolvers and the game host on 443 and 7443 only', () => {
  withDir(p => {
    firewallStubs(p);
    const r = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p));
    expect(r.out).toContain('rsgame may reach');
    expect(r.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    for (const want of [
      '== iptables-restore -w --noflush\n*filter\n:RSGAME-EGRESS - [0:0]\n-A RSGAME-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n',
      '-A RSGAME-EGRESS -o lo -d 127.0.0.53/32 -p udp --dport 53 -j ACCEPT',
      '-A RSGAME-EGRESS -o lo -d 127.0.0.53/32 -p tcp --dport 53 -j ACCEPT',
      '-A RSGAME-EGRESS -d 10.0.0.2/32 -p udp --dport 53 -j ACCEPT',
      '-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443 -j ACCEPT',
      '-A RSGAME-EGRESS6 -d 2001:db8::53/128 -p tcp --dport 53 -j ACCEPT',
      '-A RSGAME-EGRESS6 -d 2001:db8::5/128 -p tcp -m multiport --dports 443,7443 -j ACCEPT',
      '-A RSGAME-EGRESS6 -j REJECT --reject-with icmp6-port-unreachable',
      'iptables -w -I OUTPUT 1 -m owner --uid-owner rsgame -j RSGAME-EGRESS\n',
      'ip6tables -w -I OUTPUT 1 -m owner --uid-owner rsgame -j RSGAME-EGRESS6\n',
    ]) expect(log).toContain(want);
    expect(log).not.toContain('-A RSGAME-EGRESS -o lo -j ACCEPT');
    expect(log).not.toContain('RSBOX');
  });
}, 30_000);

test.skipIf(!bash)('a refresh with no answer from DNS keeps populated rules, and fails closed when chains lack game rules', () => {
  withDir(p => {
    firewallStubs(p);
    const kept = run([script('server-firewall.sh'), 'game-egress-refresh'], fwEnv(p, { GETENT_OUT: '', CHAIN_EXISTS: '1', GAME_RULE: '1' }));
    expect(kept.code).toBe(0);
    expect(kept.out).toContain('stay as they are');
    expect(readFileSync(p('log'), 'utf8')).not.toContain('restore');

    const emptyRefresh = run([script('server-firewall.sh'), 'game-egress-refresh'], fwEnv(p, { GETENT_OUT: '', CHAIN_EXISTS: '1', GAME_RULE: '' }));
    expect(emptyRefresh.code).toBe(1);

    const closed = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { GETENT_OUT: '' }));
    expect(closed.code).toBe(1);
    const log = readFileSync(p('log'), 'utf8');
    expect(log).toContain('-A RSGAME-EGRESS -o lo -d 127.0.0.53/32 -p udp --dport 53 -j ACCEPT');
    expect(log).not.toContain('-A RSGAME-EGRESS -o lo -j ACCEPT');
    expect(log).not.toContain('--dports 443,7443');
  });
}, 30_000);

test.skipIf(!bash)('undo game removes only the game chains, and a bad host name is refused', () => {
  withDir(p => {
    firewallStubs(p);
    const r = run([script('server-firewall.sh'), 'undo', 'game'], fwEnv(p, { CHAIN_EXISTS: '1' }));
    expect(r.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    expect(log).toContain('iptables -w -X RSGAME-EGRESS\n');
    expect(log).toContain('ip6tables -w -X RSGAME-EGRESS6\n');
    expect(log).not.toContain('RSBOX');
    const bad = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { RS_SERVER_HOST: 'x;rm -rf' }));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('not a host name');
  });
}, 30_000);

test.skipIf(!bash)('chrome prune keeps the version of RS_CHROME_PATH and deletes the rest only with --apply', () => {
  withDir(p => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    for (const v of ['140.0.1', '141.0.2', '142.0.3']) {
      mkdirSync(p(`chrome/${v}/chrome-linux64`), { recursive: true });
      writeFileSync(p(`chrome/${v}/chrome-linux64/chrome`), '#!/bin/sh\n');
      chmodSync(p(`chrome/${v}/chrome-linux64/chrome`), 0o755);
    }
    mkdirSync(p('proc'));
    writeFileSync(p('server.env'), `RS_CHROME_PATH=${p('chrome/141.0.2/chrome-linux64/chrome')}\n`);
    const env = { PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`, CHROME_ROOT: p('chrome'), SERVER_ENV: p('server.env'), PROC_DIR: p('proc'), RS_CHROME_PATH: '', GAMELINK_ENV: p('no-gamelink.env') };
    const dry = run([script('server-chrome-prune.sh')], env);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('keep   141.0.2');
    expect(dry.out).toContain('2 to delete (dry run)');
    expect(existsSync(p('chrome/140.0.1'))).toBe(true);
    const applied = run([script('server-chrome-prune.sh'), '--apply'], env);
    expect(applied.code).toBe(0);
    expect(existsSync(p('chrome/140.0.1'))).toBe(false);
    expect(existsSync(p('chrome/142.0.3'))).toBe(false);
    expect(existsSync(p('chrome/141.0.2/chrome-linux64/chrome'))).toBe(true);
    const outside = run([script('server-chrome-prune.sh'), '--apply'], { ...env, RS_CHROME_PATH: '/usr/bin/chrome' });
    expect(outside.code).toBe(1);
    expect(outside.out).toContain('nothing is deleted');
  });
}, 30_000);

test.skipIf(!bash)('restore test opens the database of the newest backup and leaves no files', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    // SQLITE3 names no binary, so the script uses bun:sqlite through BUN, as nobody (runuser),
    // whatever the uid of the test and whether sqlite3 is installed.
    runuserLogStub(p);
    stub(p, 'sqlite3', 'echo "sqlite3 must not run" >&2; exit 1');
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    const db = new Database(join(dir, 'stage', 'data', 'bot.sqlite'));
    db.run('CREATE TABLE t (a INTEGER)');
    db.close();
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    // Relative paths: the tar of Git Bash reads "C:" as a remote host.
    const tar = (name: string, parts: string) => run(['-c', `tar -czf bk/${name} -C stage ${parts}`], {}, dir);
    const newest = backupName(24);
    expect(tar('rs-discord-bot-20260101T000000Z.tar.gz', 'secrets').code).toBe(0);
    expect(tar(newest, 'secrets data').code).toBe(0);
    // A name that server-backup.sh does not write sorts last. It is not the newest backup.
    expect(tar('rs-discord-bot-keep.tar.gz', 'secrets').code).toBe(0);
    const env = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`, BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath),
      GAMELINK_ETC: 'no-gamelink-etc', SQLITE3: 'nonexistent-sqlite3', RUNUSER_LOG: p('runuser.log'),
    };
    const r = run([script('server-restore-test.sh')], env, dir);
    expect(r.out).toContain(`archive bk/${newest} (`);
    expect(r.out).toContain('integrity_check ok, 1 tables');
    expect(r.out).toContain('restore test passed');
    expect(r.code).toBe(0);
    expect(readFileSync(p('runuser.log'), 'utf8')).toContain(`-u nobody -- ${fwd(process.execPath)} --no-env-file --config=/dev/null ./check.mjs ./check.sqlite`);
    expect(run(['-c', 'ls -A t'], {}, dir).out.trim()).toBe('');
    const old = run([script('server-restore-test.sh'), 'bk/rs-discord-bot-20260101T000000Z.tar.gz'], env, dir);
    expect(old.code).toBe(1);
    expect(old.out).toContain('FAILED data/bot.sqlite is not in the archive');
  });
}, 30_000);

test.skipIf(!bash)('restore test fails on a newest backup that is older than 72 h, but not when the operator named the archive', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    runuserLogStub(p);
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    const db = new Database(join(dir, 'stage', 'data', 'bot.sqlite'));
    db.run('CREATE TABLE t (a INTEGER)');
    db.close();
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    const env = {
      PATH: stubPath(p), BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath), GAMELINK_ETC: 'no-gamelink-etc',
      SQLITE3: 'nonexistent-sqlite3', RUNUSER_LOG: p('runuser.log'),
    };
    const archive = (hoursAgo: number) => {
      const name = backupName(hoursAgo);
      expect(run(['-c', `tar -czf bk/${name} -C stage secrets data`], {}, dir).code).toBe(0);
      return name;
    };

    const old = archive(96);
    const stale = run([script('server-restore-test.sh')], env, dir);
    expect(stale.out).toContain('rs-restore-test: FAILED the newest backup is 96 h old (limit 72 h).');
    expect(stale.out).toContain('systemctl enable --now rs-backup.timer');
    // The archive itself is good, and the operator sees that too.
    expect(stale.out).toContain('integrity_check ok, 1 tables');
    expect(stale.out).toContain('restore test FAILED');
    expect(stale.code).toBe(1);

    const named = run([script('server-restore-test.sh'), `bk/${old}`], env, dir);
    expect(named.out).toContain('restore test passed');
    expect(named.code).toBe(0);

    // Two days: a host that was off for a day or two gives no false alert.
    archive(48);
    const recent = run([script('server-restore-test.sh')], env, dir);
    expect(recent.out).toContain('restore test passed');
    expect(recent.code).toBe(0);
  });
}, 30_000);

test('the script that pulls a backup warns at the age at which the restore test fails', () => {
  const pull = readFileSync(script('backup-pull.ps1'), 'utf8');
  const limit = /^MAX_AGE_H=(\d+)$/m.exec(readFileSync(script('server-restore-test.sh'), 'utf8').replace(/\r\n/g, '\n'))?.[1];
  expect(limit).toBe('72');
  const warning = pull.split(/\r?\n/).find(l => l.includes('Write-Warning'));
  expect(warning).toContain(`if ($ageHours -ge ${limit}) { Write-Warning "On the server, the newest backup is $ageHours h old (limit ${limit} h).`);
  expect(warning).not.toMatch(/exit|throw/);
});

test.skipIf(!bash)('restore test refuses a ".." path that comes before a long listing', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/evil'), 'x\n');
    // More names than a pipe buffer holds, so tar still writes after grep -q stops reading.
    const long = 'n'.repeat(60);
    for (let i = 0; i < 3_000; i++) writeFileSync(join(dir, 'stage', 'data', `${long}${i}`), '');
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    // -P keeps "secrets/../evil" as it is. The ".." entry is first in the archive.
    expect(run(['-c', 'tar -czPf bk/rs-discord-bot-20260103T000000Z.tar.gz -C stage secrets/../evil data'], {}, dir).code).toBe(0);
    const env = { PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`, BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath), GAMELINK_ETC: 'no-gamelink-etc' };
    const r = run([script('server-restore-test.sh')], env, dir);
    expect(r.out).toContain("the archive holds an absolute path or '..'; not extracted");
    expect(r.code).toBe(1);
    expect(run(['-c', 'ls -A t'], {}, dir).out.trim()).toBe('');
  });
}, 30_000);

test.skipIf(!bash)('restore test refuses an archive that contains a symbolic link', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    writeFileSync(p('stage/target'), 'not-a-db\n');
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    expect(run(['-c', 'ln -s ../target stage/data/bot.sqlite && tar -czf bk/rs-discord-bot-20260104T000000Z.tar.gz -C stage secrets data'], {}, dir).code).toBe(0);
    if (!lstatSync(join(dir, 'stage', 'data', 'bot.sqlite')).isSymbolicLink()) {
      writeSymlinkTarGz(p('bk/rs-discord-bot-20260104T000000Z.tar.gz'), 'data/bot.sqlite', '../target');
    }
    const env = { PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`, BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath), GAMELINK_ETC: 'no-gamelink-etc' };
    const r = run([script('server-restore-test.sh')], env, dir);
    expect(r.out).toContain('the archive holds a link; not extracted');
    expect(r.code).toBe(1);
    expect(run(['-c', 'ls -A t'], {}, dir).out.trim()).toBe('');
  });
}, 30_000);

test.skipIf(!bash)('game-egress moves an existing jump above earlier ufw OUTPUT rules', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'id', 'if [ "$1" = -u ] && [ "$#" -eq 1 ]; then echo 0; elif [ "$1" = -u ]; then echo 1001; fi; exit 0');
    const ipt = [
      'echo "$(basename "$0") $*" >>"$LOG"',
      'case " $* " in',
      '  *" -S OUTPUT "*) printf "%s\\n" "-P OUTPUT ACCEPT" "-A OUTPUT -j ufw-before-output" "-A OUTPUT -m owner --uid-owner 1001 -j RSGAME-EGRESS" ;;',
      '  *" -C OUTPUT "*) [ "$(basename "$0")" = iptables ]; exit ;;',
      'esac',
      'exit 0',
    ].join('\n');
    stub(p, 'iptables', ipt);
    stub(p, 'ip6tables', ipt);
    const r = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p));
    expect(r.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    // One step, and by the text of the rule: a line number can name another rule when another program changes OUTPUT.
    expect(log).toContain('== iptables-restore -w --noflush\n*filter\n-D OUTPUT -m owner --uid-owner 1001 -j RSGAME-EGRESS\n-I OUTPUT 1 -m owner --uid-owner rsgame -j RSGAME-EGRESS\nCOMMIT\n');
    expect(log).not.toMatch(/-D OUTPUT \d/);
  });
}, 30_000);

test.skipIf(!bash)('a jump that another program deletes during the move goes back in at once', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'id', 'if [ "$1" = -u ] && [ "$#" -eq 1 ]; then echo 0; elif [ "$1" = -u ]; then echo 1001; fi; exit 0');
    const ipt = (gone: string) => [
      'echo "$(basename "$0") $*" >>"$LOG"',
      'case " $* " in',
      '  *" -S OUTPUT "*) printf "%s\\n" "-P OUTPUT ACCEPT" "-A OUTPUT -j ufw-before-output" "-A OUTPUT -m owner --uid-owner 1001 -j RSBOX-EGRESS" ;;',
      `  *" -C OUTPUT "*) ${gone}; exit ;;`,
      'esac',
      'exit 0',
    ].join('\n');
    // The restore with the delete fails, as iptables-restore does for a rule that is gone.
    stub(p, 'iptables-restore', 'in="$(cat)"; echo "$in" >>"$LOG"; case "$in" in *"-D OUTPUT"*) : >"$GONE"; exit 2 ;; esac');
    stub(p, 'iptables', ipt('[ ! -e "$GONE" ]'));
    const env = fwEnv(p, { BOX_USERS: 'rsbox', GONE: p('gone') });
    const r = run([script('server-firewall.sh'), 'egress', '7790'], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('iptables: add jump OUTPUT -> RSBOX-EGRESS for user rsbox');
    expect(readFileSync(p('log'), 'utf8')).toContain('iptables -w -I OUTPUT 1 -m owner --uid-owner rsbox -j RSBOX-EGRESS\n');
    // The rule is there and the move still fails: the script tries twice, then says so.
    stub(p, 'iptables', ipt('true'));
    const stuck = run([script('server-firewall.sh'), 'egress', '7790'], env);
    expect(stuck.code).toBe(1);
    expect(stuck.out).toContain('cannot move the jump OUTPUT -> RSBOX-EGRESS');
  });
}, 30_000);

test.skipIf(!bash)('box egress replaces RSBOX-EGRESS and RSBOX-EGRESS6 atomically via iptables-restore', () => {
  withDir(p => {
    firewallStubs(p);
    const r = run([script('server-firewall.sh'), 'egress', '7790-7792'], fwEnv(p, { BOX_USERS: 'rsbox' }));
    expect(r.code).toBe(0);
    expect(r.out).toContain('rsbox may reach only 127.0.0.1 ports 7790-7792/tcp');
    const log = readFileSync(p('log'), 'utf8');
    expect(log).toContain('== iptables-restore -w --noflush\n*filter\n:RSBOX-EGRESS - [0:0]\n-A RSBOX-EGRESS -o lo -d 127.0.0.1/32 -p tcp -m multiport --dports 7790:7792 -j ACCEPT\n');
    expect(log).toContain('== ip6tables-restore -w --noflush\n*filter\n:RSBOX-EGRESS6 - [0:0]\n-A RSBOX-EGRESS6 -p tcp -j REJECT --reject-with tcp-reset\n');
    expect(log).not.toContain(' -F ');
  });
}, 30_000);

test.skipIf(!bash)('egress rejects reversed port ranges and more than 15 multiport slots', () => {
  withDir(p => {
    firewallStubs(p);
    const rev = run([script('server-firewall.sh'), 'egress', '7795-7790'], fwEnv(p, { BOX_USERS: 'rsbox' }));
    expect(rev.code).toBe(1);
    expect(rev.out).toContain('start must be <= end');

    const tooManySingles = run([script('server-firewall.sh'), 'egress', '1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16'], fwEnv(p, { BOX_USERS: 'rsbox' }));
    expect(tooManySingles.code).toBe(1);
    expect(tooManySingles.out).toContain('15');

    const tooManyRanges = run([script('server-firewall.sh'), 'egress', '1-2,3-4,5-6,7-8,9-10,11-12,13-14,15-16'], fwEnv(p, { BOX_USERS: 'rsbox' }));
    expect(tooManyRanges.code).toBe(1);
    expect(tooManyRanges.out).toContain('15');

    const exact15 = run([script('server-firewall.sh'), 'egress', '1-2,3-4,5-6,7-8,9-10,11-12,13-14,15'], fwEnv(p, { BOX_USERS: 'rsbox' }));
    expect(exact15.code).toBe(0);
  });
}, 30_000);

test.skipIf(!bash)('undo removes all OUTPUT jumps to the chain across multiple users from -S OUTPUT', () => {
  withDir(p => {
    firewallStubs(p);
    const ipt = [
      'echo "$(basename "$0") $*" >>"$LOG"',
      'case " $* " in',
      '  *" -S OUTPUT "*) printf "%s\\n" "-P OUTPUT ACCEPT" "-A OUTPUT -j ufw-before-output" "-A OUTPUT -m owner --uid-owner 1001 -j RSBOX-EGRESS" "-A OUTPUT -m owner --uid-owner 1002 -j RSBOX-EGRESS" ;;',
      '  *" -L "*) exit 0 ;;',
      'esac',
      'exit 0',
    ].join('\n');
    const ip6t = [
      'echo "$(basename "$0") $*" >>"$LOG"',
      'case " $* " in',
      '  *" -S OUTPUT "*) printf "%s\\n" "-P OUTPUT ACCEPT" "-A OUTPUT -m owner --uid-owner 1001 -j RSBOX-EGRESS6" "-A OUTPUT -m owner --uid-owner 1002 -j RSBOX-EGRESS6" ;;',
      '  *" -L "*) exit 0 ;;',
      'esac',
      'exit 0',
    ].join('\n');
    stub(p, 'iptables', ipt);
    stub(p, 'ip6tables', ip6t);
    const r = run([script('server-firewall.sh'), 'undo', 'box'], fwEnv(p, { BOX_USERS: 'rsbox' }));
    expect(r.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    expect(log).toContain('== iptables-restore -w --noflush\n*filter\n-D OUTPUT -m owner --uid-owner 1001 -j RSBOX-EGRESS\n-D OUTPUT -m owner --uid-owner 1002 -j RSBOX-EGRESS\nCOMMIT\n');
    expect(log).not.toMatch(/-D OUTPUT \d/);
    expect(log).toContain('iptables -w -X RSBOX-EGRESS\n');
    expect(log).toContain('== ip6tables-restore -w --noflush\n*filter\n-D OUTPUT -m owner --uid-owner 1001 -j RSBOX-EGRESS6\n-D OUTPUT -m owner --uid-owner 1002 -j RSBOX-EGRESS6\nCOMMIT\n');
    expect(log).toContain('ip6tables -w -X RSBOX-EGRESS6\n');
  });
}, 30_000);

test.skipIf(!bash)('alert handles an empty stamp file, validates env readability, suppresses inactive oneshot, and checks GUILDS_FILE', () => {
  withDir(p => {
    mkdirSync(p('bin'));
    mkdirSync(p('data'));
    stub(p, 'systemctl', 'echo "$UNIT_STATE"\n[ "$UNIT_STATE" = failed ]');
    stub(p, 'curl', 'for a; do last="$a"; done\necho "$last" >>"$CURL_LOG"\nprintf 200');
    writeFileSync(p('bot.env'), 'DISCORD_TOKEN=tok-123 # secret\nDISCORD_CHANNEL_ID=11111111111111111\nALERT_CHANNEL_ID=22222222222222222 # ops\n');
    writeFileSync(p('data/alert-rs-gamelink.service.last'), '');

    const missingEnv = run([script('server-alert.sh'), 'rs-gamelink.service'], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('.'), ENV_FILE: p('missing.env'), ALERT_WAIT_SEC: '0',
      SYSTEMCTL: p('bin/systemctl'), CURL: p('bin/curl'), CURL_LOG: p('curl.log'), UNIT_STATE: 'failed',
    });
    expect(missingEnv.code).toBe(1);

    const recoveredOneshot = run([script('server-alert.sh'), 'rs-backup.service'], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('.'), ENV_FILE: p('bot.env'), ALERT_WAIT_SEC: '0',
      SYSTEMCTL: p('bin/systemctl'), CURL: p('bin/curl'), CURL_LOG: p('curl.log'), UNIT_STATE: 'inactive',
    });
    expect(recoveredOneshot.code).toBe(0);
    expect(recoveredOneshot.out).toContain('runs again (inactive)');
    expect(existsSync(p('curl.log'))).toBe(false);

    writeFileSync(p('guilds.json'), '[{"name":"alpha","channelId":"22222222222222222"}]');
    const playerGuild = run([script('server-alert.sh'), 'rs-gamelink.service'], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('.'), ENV_FILE: p('bot.env'), GUILDS_FILE: p('guilds.json'), ALERT_WAIT_SEC: '0',
      SYSTEMCTL: p('bin/systemctl'), CURL: p('bin/curl'), CURL_LOG: p('curl.log'), UNIT_STATE: 'failed',
    });
    expect(playerGuild.code).toBe(0);
    expect(playerGuild.out).toContain('player channel');
    expect(existsSync(p('curl.log'))).toBe(false);

    // Relative GUILDS_FILE resolves against APP_DIR regardless of cwd.
    const relGuild = run([script('server-alert.sh'), 'rs-gamelink.service'], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('.'), ENV_FILE: p('bot.env'), GUILDS_FILE: 'guilds.json', ALERT_WAIT_SEC: '0',
      SYSTEMCTL: p('bin/systemctl'), CURL: p('bin/curl'), CURL_LOG: p('curl.log'), UNIT_STATE: 'failed',
    }, tmpdir());
    expect(relGuild.code).toBe(0);
    expect(relGuild.out).toContain('player channel');
    expect(existsSync(p('curl.log'))).toBe(false);

    const emptyStamp = run([script('server-alert.sh'), 'rs-gamelink.service'], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('.'), ENV_FILE: p('bot.env'), ALERT_WAIT_SEC: '0',
      SYSTEMCTL: p('bin/systemctl'), CURL: p('bin/curl'), CURL_LOG: p('curl.log'), UNIT_STATE: 'failed',
    });
    expect(emptyStamp.code).toBe(0);
    expect(emptyStamp.out).toContain('HTTP status 200');
    expect(readFileSync(p('curl.log'), 'utf8')).toBe('https://discord.com/api/v10/channels/22222222222222222/messages\n');
  });
}, 30_000);

test.skipIf(!bash)('alert: an outage of Discord ends with exit 75 so that systemd tries again, a refusal with exit 1, and only a delivered message leaves a stamp', () => {
  withDir(p => {
    mkdirSync(p('bin'));
    stub(p, 'systemctl', 'echo failed\nexit 0');
    // curl prints 000 and fails when it gets no answer.
    stub(p, 'curl', 'printf "%s" "$HTTP_CODE"\n[ "$HTTP_CODE" != 000 ]');
    writeFileSync(p('bot.env'), 'DISCORD_TOKEN=tok-123\nDISCORD_CHANNEL_ID=11111111111111111\nALERT_CHANNEL_ID=22222222222222222\n');
    const alert = (code: string) => run([script('server-alert.sh'), 'rs-discord-bot.service'], {
      APP_DIR: p('.'), ENV_FILE: p('bot.env'), ALERT_WAIT_SEC: '0', SYSTEMCTL: p('bin/systemctl'), CURL: p('bin/curl'), HTTP_CODE: code,
    });
    const stamp = p('data/alert-rs-discord-bot.service.last');
    for (const code of ['000', '429', '500', '503']) {
      const r = alert(code);
      expect({ code, exit: r.code }).toEqual({ code, exit: 75 });
      expect(r.out).toContain(`message about rs-discord-bot.service not delivered, HTTP status ${code}; the next try is in 5 min`);
      expect(r.out).not.toContain('sent to Discord');
      expect(existsSync(stamp)).toBe(false);
    }
    for (const code of ['401', '403', '404']) {
      const r = alert(code);
      expect({ code, exit: r.code }).toEqual({ code, exit: 1 });
      expect(r.out).toContain(`not delivered, HTTP status ${code}; check DISCORD_TOKEN, ALERT_CHANNEL_ID`);
      expect(existsSync(stamp)).toBe(false);
    }
    // Discord is back: the message goes out, and the next hour stays quiet.
    const sent = alert('200');
    expect(sent.code).toBe(0);
    expect(sent.out).toContain('sent to Discord, HTTP status 200');
    expect(existsSync(stamp)).toBe(true);
    expect(alert('200').out).toContain('less than an hour ago');
  });
}, 30_000);

test.skipIf(!bash)('restore test refuses an archive that contains a FIFO', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    expect(run(['-c', 'mkfifo stage/data/pipe && tar -czf bk/rs-discord-bot-20260105T000000Z.tar.gz -C stage secrets data'], {}, dir).code).toBe(0);
    const env = { PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`, BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath), GAMELINK_ETC: 'no-gamelink-etc' };
    const r = run([script('server-restore-test.sh')], env, dir);
    expect(r.out).toContain('the archive holds a non-regular entry; not extracted');
    expect(r.code).toBe(1);
    expect(run(['-c', 'ls -A t'], {}, dir).out.trim()).toBe('');
  });
}, 30_000);

test.skipIf(!bash)('server-backup quotes sqlite3 .backup destination when TMPDIR contains whitespace', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/data'));
    mkdirSync(p('bk'));
    mkdirSync(p('tmp with space'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');
    const db = new Database(join(dir, 'app', 'data', 'bot.sqlite'));
    db.run('CREATE TABLE t (a INTEGER)');
    db.run('INSERT INTO t (a) VALUES (42)');
    db.close();

    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    stub(p, 'stat', 'case "$1 $2" in "-c %U") echo rsbot ;; "-c %s") wc -c < "$3" | tr -d " " ;; *) exit 1 ;; esac');
    stub(p, 'chown', 'exit 0');
    stub(p, 'runuser', 'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');
    // Emulate sqlite3 dot-command argument parsing for .backup: unquoted whitespace fails,
    // while double-quoted paths unescape \\ and \".
    stub(p, 'sqlite3', [
      'src=""',
      'cmd=""',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -cmd) shift 2 ;;',
      '    -*) shift ;;',
      '    *) if [ -z "$src" ]; then src="$1"; else cmd="$1"; fi; shift ;;',
      '  esac',
      'done',
      'bs="\\\\"',
      'dq=\'"\'',
      'case "$cmd" in',
      '  ".backup $dq"*"$dq")',
      '    raw=${cmd#".backup $dq"}',
      '    raw=${raw%"$dq"}',
      '    dst=${raw//"$bs$dq"/"$dq"}',
      '    dst=${dst//"$bs$bs"/"$bs"}',
      '    ;;',
      '  ".backup "*)',
      '    raw=${cmd#".backup "}',
      '    case "$raw" in *[[:space:]]*) echo "Error: unknown database $raw" >&2; exit 1 ;; esac',
      '    dst="$raw"',
      '    ;;',
      '  *) exit 1 ;;',
      'esac',
      'printf "%s\\n" "$dst" >>"$SQLITE_LOG"',
      'cp "$src" "$dst"',
    ].join('\n'));

    const r = run([script('server-backup.sh')], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('app'),
      BACKUP_DIR: p('bk'),
      TMPDIR: p('tmp with space'),
      GAMELINK_ETC: p('no-gamelink-etc'),
      SQLITE_LOG: p('sqlite.log'),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain('database data/bot.sqlite: sqlite3 .backup');
    expect(r.out).not.toContain('failed; data/bot.sqlite is a plain copy');
    const dst = readFileSync(p('sqlite.log'), 'utf8').trim();
    expect(dst).toContain('/tmp with space/');
    expect(dst).toMatch(/\/1\.db$/);
  });
}, 30_000);

test.skipIf(!bash)('chrome prune keeps env, GAMELINK_ENV, SERVER_ENV, and running /proc versions and cleans stale .download.*', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    for (const v of ['140.0.1', '141.0.2', '142.0.3', '143.0.4', '144.0.5']) {
      mkdirSync(p(`chrome/${v}/chrome-linux64`), { recursive: true });
      writeFileSync(p(`chrome/${v}/chrome-linux64/chrome`), '#!/bin/sh\n');
      chmodSync(p(`chrome/${v}/chrome-linux64/chrome`), 0o755);
    }
    mkdirSync(p('chrome/.download.stale/x'), { recursive: true });
    writeFileSync(p('chrome/.download.stale/x/part'), 'stale');
    expect(run(['-c', 'touch -d "2 hours ago" chrome/.download.stale'], {}, dir).code).toBe(0);
    mkdirSync(p('proc/999'), { recursive: true });
    run(['-c', `ln -s "${p('chrome/143.0.4/chrome-linux64/chrome')}" proc/999/exe`], {}, dir);
    writeFileSync(p('gamelink.env'), `RS_CHROME_PATH=${p('chrome/141.0.2/chrome-linux64/chrome')}\n`);
    writeFileSync(p('server.env'), `RS_CHROME_PATH=${p('chrome/142.0.3/chrome-linux64/chrome')}\n`);
    const env = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      CHROME_ROOT: p('chrome'), GAMELINK_ENV: p('gamelink.env'), SERVER_ENV: p('server.env'),
      PROC_DIR: p('proc'), RS_CHROME_PATH: p('chrome/140.0.1/chrome-linux64/chrome'),
    };
    const r = run([script('server-chrome-prune.sh'), '--apply'], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('keep   140.0.1');
    expect(r.out).toContain(`in RS_CHROME_PATH of ${p('gamelink.env')}`);
    expect(r.out).toContain(`in RS_CHROME_PATH of ${p('server.env')}`);
    expect(r.out).toContain('skip   143.0.4');
    expect(r.out).toContain('delete 144.0.5');
    expect(r.out).toContain('delete .download.stale');
    expect(existsSync(p('chrome/140.0.1'))).toBe(true);
    expect(existsSync(p('chrome/141.0.2'))).toBe(true);
    expect(existsSync(p('chrome/142.0.3'))).toBe(true);
    expect(existsSync(p('chrome/143.0.4'))).toBe(true);
    expect(existsSync(p('chrome/144.0.5'))).toBe(false);
    expect(existsSync(p('chrome/.download.stale'))).toBe(false);
  });
}, 30_000);

test.skipIf(!bash)('server-backup uses bun:sqlite VACUUM INTO fallback, backs up GAMELINK_ETC, strips symlinks, and prunes KEEP', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/data'));
    mkdirSync(p('gl-etc'));
    mkdirSync(p('bk'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');
    writeFileSync(p('gl-etc/account.env'), 'RS_ACCOUNT=a\nRS_PASSWORD=secret\n');
    writeFileSync(p('bk/rs-discord-bot-20260101T000000Z.tar.gz'), 'old1');
    writeFileSync(p('bk/rs-discord-bot-20260102T000000Z.tar.gz'), 'old2');
    run(['-c', 'ln -s /etc/passwd app/data/evil.link'], {}, dir);

    const db = new Database(join(dir, 'app', 'data', 'bot.sqlite'));
    db.run('CREATE TABLE t (a INTEGER)');
    db.run('INSERT INTO t (a) VALUES (7)');
    db.close();

    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    stub(p, 'stat', 'case "$1 $2" in "-c %U") echo rsbot ;; "-c %s") wc -c < "$3" | tr -d " " ;; *) exit 1 ;; esac');
    // A file goes away during the first copy of the data.
    stub(p, 'cp', `case "$*" in *app/data*) [ -e "${p('gone')}" ] || { : >"${p('gone')}"; /bin/cp "$@"; exit 1; } ;; esac
exec /bin/cp "$@"`);
    stub(p, 'chown', 'exit 0');
    stub(p, 'runuser', 'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');
    const r = run([script('server-backup.sh')], {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: 'app',
      BACKUP_DIR: 'bk',
      GAMELINK_ETC: 'gl-etc',
      SQLITE3: 'nonexistent-sqlite3',
      BUN: fwd(process.execPath),
      KEEP: '2',
    }, dir);
    expect(r.code).toBe(0);
    // The first copy of data/ lost a file that went away.
    expect(r.out).toContain('a file changed during the copy; copying again');
    expect(r.out).toContain('VACUUM INTO (bun:sqlite)');
    expect(r.out).toContain('skipped non-regular entries in data/');
    expect(r.out).toContain('deleted old backup rs-discord-bot-20260101T000000Z.tar.gz');
    expect(existsSync(p('bk/rs-discord-bot-20260101T000000Z.tar.gz'))).toBe(false);
    expect(existsSync(p('bk/rs-discord-bot-20260102T000000Z.tar.gz'))).toBe(true);
    const list = run(['-c', 'tar -tzf bk/rs-discord-bot-2026*Z.tar.gz | sort'], {}, dir);
    // Find the newly created archive (not 20260102)
    const newest = run(['-c', 'ls -1 bk/rs-discord-bot-*.tar.gz | sort | tail -n 1'], {}, dir).out.trim();
    const contents = run(['-c', `tar -tzf "${newest}"`], {}, dir).out;
    expect(contents).toContain('rs-gamelink-etc/account.env');
    expect(contents).not.toContain('evil.link');
    expect(list.code).toBe(0);
  });
}, 30_000);

test.skipIf(!bash)('server-backup handles WAL active frames, excludes jobs dirs, fails on bot.sqlite error, and supports age encryption', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/data/jobs'), { recursive: true });
    mkdirSync(p('app/data/alpha/jobs'), { recursive: true });
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');
    writeFileSync(p('app/data/jobs/job-1.ts'), 'secret-scratch\n');
    writeFileSync(p('app/data/alpha/jobs/job-2.ts'), 'guild-scratch\n');

    // Keep WAL database open with uncheckpointed active frames during backup.
    const db = new Database(join(dir, 'app', 'data', 'bot.sqlite'));
    db.run('PRAGMA journal_mode = WAL');
    db.run('PRAGMA wal_autocheckpoint = 0');
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    db.run("INSERT INTO items (name) VALUES ('initial')");
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    db.run("INSERT INTO items (name) VALUES ('uncheckpointed_wal_frame')");

    try {
      stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
      stub(p, 'stat', 'case "$1 $2" in "-c %U") echo rsbot ;; "-c %s") wc -c < "$3" | tr -d " " ;; *) exit 1 ;; esac');
      stub(p, 'chown', 'exit 0');
      stub(p, 'runuser', 'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');

      const r = run([script('server-backup.sh')], {
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        APP_DIR: 'app',
        BACKUP_DIR: 'bk',
        GAMELINK_ETC: 'no-gamelink-etc',
        SQLITE3: 'nonexistent-sqlite3',
        BUN: fwd(process.execPath),
      }, dir);
      expect(r.code).toBe(0);

      const newest = run(['-c', 'ls -1 bk/rs-discord-bot-*.tar.gz | sort | tail -n 1'], {}, dir).out.trim();
      const contents = run(['-c', `tar -tzf "${newest}"`], {}, dir).out;
      expect(contents).toContain('data/bot.sqlite');
      expect(contents).not.toContain('data/bot.sqlite-wal');
      expect(contents).not.toContain('data/jobs');
      expect(contents).not.toContain('data/alpha/jobs');

      // Restore test passes and the restored DB contains the active WAL row.
      const rt = run([script('server-restore-test.sh')], {
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        BACKUP_DIR: 'bk',
        TMPDIR: 't',
        BUN: fwd(process.execPath),
        GAMELINK_ETC: 'no-gamelink-etc',
      }, dir);
      expect(rt.code).toBe(0);
      expect(rt.out).toContain('restore test passed');

      mkdirSync(p('extracted'));
      expect(run(['-c', `tar -xzf "${newest}" -C extracted`], {}, dir).code).toBe(0);
      const restoredDb = new Database(join(dir, 'extracted', 'data', 'bot.sqlite'), { readonly: true });
      const rows = restoredDb.query('SELECT name FROM items ORDER BY id').all() as { name: string }[];
      restoredDb.close();
      expect(rows.map(x => x.name)).toEqual(['initial', 'uncheckpointed_wal_frame']);

      // Failing consistent backup on bot.sqlite must exit non-zero instead of silent plain copy.
      const failRun = run([script('server-backup.sh')], {
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        APP_DIR: 'app',
        BACKUP_DIR: 'bk',
        GAMELINK_ETC: 'no-gamelink-etc',
        SQLITE3: 'nonexistent-sqlite3',
        BUN: '/nonexistent-bun',
      }, dir);
      expect(failRun.code).toBe(1);
      expect(failRun.out).toContain('cannot back up data/bot.sqlite consistently');

      // Archive containing bot.sqlite-wal alongside bot.sqlite must fail restore test.
      mkdirSync(p('badstage/secrets'), { recursive: true });
      mkdirSync(p('badstage/data'));
      writeFileSync(p('badstage/secrets/bot.env'), 'X=1\n');
      run(['-c', 'cp extracted/data/bot.sqlite badstage/data/bot.sqlite && printf "wal" > badstage/data/bot.sqlite-wal && tar -czf bk/rs-discord-bot-20990101T000000Z.tar.gz -C badstage secrets data'], {}, dir);
      const badRestore = run([script('server-restore-test.sh'), 'bk/rs-discord-bot-20990101T000000Z.tar.gz'], {
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        BACKUP_DIR: 'bk',
        TMPDIR: 't',
        BUN: fwd(process.execPath),
        GAMELINK_ETC: 'no-gamelink-etc',
      }, dir);
      expect(badRestore.code).toBe(1);
      expect(badRestore.out).toContain('FAILED data/bot.sqlite-wal is present in the archive');

      // Optional age encryption produces .tar.gz.age when BACKUP_AGE_RECIPIENT is set.
      stub(p, 'age', [
        'mode=""',
        'out=""',
        'in=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    -r) mode=enc; shift 2 ;;',
        '    -d) mode=dec; shift ;;',
        '    -i) shift 2 ;;',
        '    -o) out="$2"; shift 2 ;;',
        '    *) in="$1"; shift ;;',
        '  esac',
        'done',
        'if [ "$mode" = enc ]; then { printf "AGE1:"; cat "$in"; } > "$out";',
        'else tail -c +6 "$in" > "$out"; fi',
      ].join('\n'));
      writeFileSync(p('age.key'), 'AGE-SECRET-KEY-TEST\n');
      const encRun = run([script('server-backup.sh')], {
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        APP_DIR: 'app',
        BACKUP_DIR: 'bk',
        GAMELINK_ETC: 'no-gamelink-etc',
        SQLITE3: 'nonexistent-sqlite3',
        BUN: fwd(process.execPath),
        BACKUP_AGE_RECIPIENT: 'age1testrecipient',
        AGE: p('bin/age'),
      }, dir);
      expect(encRun.code).toBe(0);
      const newestAge = run(['-c', 'ls -1 bk/rs-discord-bot-*.tar.gz.age | sort | tail -n 1'], {}, dir).out.trim();
      expect(newestAge).toEndWith('.tar.gz.age');
      const decRestore = run([script('server-restore-test.sh'), newestAge], {
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        BACKUP_DIR: 'bk',
        TMPDIR: 't',
        BUN: fwd(process.execPath),
        GAMELINK_ETC: 'no-gamelink-etc',
        BACKUP_AGE_IDENTITY: p('age.key'),
        AGE: p('bin/age'),
      }, dir);
      expect(decRestore.code).toBe(0);
      expect(decRestore.out).toContain('restore test passed');
    } finally {
      db.close();
    }
  });
}, 30_000);

test.skipIf(!bash)('server-bootstrap create-account-env validates name, writes 20-char password mode 600, and refuses overwrite', () => {
  withDir(p => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 1000; exit 0');
    const env = { PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}` };

    const bad = run([script('server-bootstrap.sh'), 'create-account-env', 'BAD!', p('account.env')], env);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('must match');

    const ok = run([script('server-bootstrap.sh'), 'create-account-env', 'bot1', p('account.env')], env);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('RS_ACCOUNT=bot1');
    expect(ok.out).toContain('RS_PASSWORD length 20');
    const body = readFileSync(p('account.env'), 'utf8');
    expect(body).toMatch(/^RS_ACCOUNT=bot1\nRS_PASSWORD=[A-Za-z0-9]{20}\n$/);

    const second = run([script('server-bootstrap.sh'), 'create-account-env', 'bot1', p('account.env')], env);
    expect(second.code).toBe(1);
    expect(second.out).toContain('refusing to overwrite');

    expect(run(['-c', `ln -s nonexistent-target "${p('dangling.env')}"`], {}).code).toBe(0);
    const dangling = run([script('server-bootstrap.sh'), 'create-account-env', 'bot2', p('dangling.env')], env);
    expect(dangling.code).toBe(1);
    expect(dangling.out).toContain('refusing to overwrite');
  });
}, 30_000);

test.skipIf(!bash)('server-deploy-check detects matching vs drifted scripts, units, AppArmor, permissions, bun version, and verify failures', () => {
  withDir(p => {
    mkdirSync(p('bin'));
    mkdirSync(p('repo/scripts'), { recursive: true });
    mkdirSync(p('repo/deploy/systemd'), { recursive: true });
    mkdirSync(p('repo/deploy/apparmor'), { recursive: true });
    mkdirSync(p('sbin'));
    mkdirSync(p('systemd'));
    writeFileSync(p('repo/scripts/server-firewall.sh'), 'fw-v1\n');
    writeFileSync(p('repo/scripts/server-backup.sh'), 'bk-v1\n');
    writeFileSync(p('repo/scripts/server-restore-test.sh'), 'rt-v1\n');
    writeFileSync(p('repo/scripts/server-bootstrap.sh'), 'BUN_VERSION=1.5.0\n');
    const splitUnits: Record<string, string> = {
      'rs-discord-bot.service': '[Unit]\nDescription=bot\n',
      'rs-gamelink.service': '[Unit]\nDescription=test\n',
      'rsbox-egress.service': '[Unit]\nDescription=box egress\n',
      'rsbox-egress-watch.service': '[Unit]\nDescription=box watch\n',
      'rsbox-egress-watch.timer': '[Timer]\nOnUnitActiveSec=5min\n',
      'rsgame-egress.service': '[Unit]\nDescription=game egress\n',
      'rsgame-egress-refresh.service': '[Unit]\nDescription=game egress refresh\n',
      'rsgame-egress.timer': '[Timer]\nOnUnitActiveSec=1h\n',
      'rs-alert@.service': '[Unit]\nDescription=alert\n',
      'rs-backup.service': '[Unit]\nDescription=backup\n',
      'rs-backup.timer': '[Timer]\nOnCalendar=daily\n',
      'rs-revision-check.service': '[Unit]\nDescription=rev\n',
      'rs-revision-check.timer': '[Timer]\nOnCalendar=daily\n',
      'rs-restore-test.service': '[Unit]\nDescription=restore\n',
      'rs-restore-test.timer': '[Timer]\nOnCalendar=weekly\n',
    };
    for (const [name, content] of Object.entries(splitUnits)) {
      writeFileSync(p(`repo/deploy/systemd/${name}`), content);
      writeFileSync(p(`systemd/${name}`), content);
    }
    // Mode-exclusive/opt-in repo units that are NOT installed in split mode without rs-boxd:
    writeFileSync(p('repo/deploy/systemd/rs-discord-bot-single.service'), '[Unit]\nDescription=single\n');
    writeFileSync(p('repo/deploy/systemd/rs-boxd.service'), '[Unit]\nDescription=boxd\n');
    writeFileSync(p('repo/deploy/systemd/rs-boxd.socket'), '[Socket]\nListenStream=/run/rs-boxd/boxd.sock\n');
    writeFileSync(p('repo/deploy/apparmor/rsbot-chrome-for-testing'), 'profile {}\n');

    writeFileSync(p('sbin/rs-server-firewall'), 'fw-v1\n');
    writeFileSync(p('sbin/rs-server-backup'), 'bk-v1\n');
    writeFileSync(p('sbin/rs-server-restore-test'), 'rt-v1\n');
    writeFileSync(p('apparmor'), 'profile {}\n');
    writeFileSync(p('bin/bun-stub'), '#!/usr/bin/env bash\necho "${BUN_VER_OUT:-1.5.0}"\n');
    chmodSync(p('bin/bun-stub'), 0o755);
    stub(p, 'stat', 'echo "${STAT_OUT:-root 0 755}"');
    stub(p, 'systemd-analyze', '[ "${VERIFY_FAIL:-}" = 1 ] && exit 1; exit 0');
    stub(p, 'systemctl', 'echo active');

    const env = (extra: Record<string, string> = {}) => ({
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('repo'), SBIN_DIR: p('sbin'), SYSTEMD_DIR: p('systemd'),
      APPARMOR_FILE: p('apparmor'), SYSTEMD_ANALYZE: p('bin/systemd-analyze'),
      BUN_BIN: p('bin/bun-stub'), STAT: p('bin/stat'),
      ...extra,
    });

    const ok = run([script('server-deploy-check.sh')], env());
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('ok     unit:rsbox-egress.service');
    expect(ok.out).toContain('ok     unit:rsbox-egress-watch.timer');
    expect(ok.out).toContain('ok     unit:rsgame-egress.service');
    expect(ok.out).toContain('ok     bun-version (1.5.0)');
    expect(ok.out).toContain('deploy check passed');

    writeFileSync(p('sbin/rs-server-firewall'), 'fw-stale\n');
    const drifted = run([script('server-deploy-check.sh')], env());
    expect(drifted.code).toBe(1);
    expect(drifted.out).toContain('DRIFT rs-server-firewall');

    writeFileSync(p('sbin/rs-server-firewall'), 'fw-v1\n');
    writeFileSync(p('systemd/rsbox-egress.service'), '[Unit]\nDescription=stale\n');
    const unitDrifted = run([script('server-deploy-check.sh')], env());
    expect(unitDrifted.code).toBe(1);
    expect(unitDrifted.out).toContain('DRIFT unit:rsbox-egress.service');

    writeFileSync(p('systemd/rsbox-egress.service'), '[Unit]\nDescription=box egress\n');
    const verifyFail = run([script('server-deploy-check.sh')], env({ VERIFY_FAIL: '1' }));
    expect(verifyFail.code).toBe(1);
    expect(verifyFail.out).toContain('DRIFT systemd-analyze verify failed');

    const badBun = run([script('server-deploy-check.sh')], env({ BUN_VER_OUT: '1.3.0' }));
    expect(badBun.code).toBe(1);
    expect(badBun.out).toContain("version '1.3.0' != expected '1.5.0'");

    const badPerm = run([script('server-deploy-check.sh')], env({ STAT_OUT: 'rsbot 1000 777' }));
    expect(badPerm.code).toBe(1);
    expect(badPerm.out).toContain('must be root');
    expect(badPerm.out).toContain('unsafe mode 777');

    const noExec = run([script('server-deploy-check.sh')], env({ STAT_OUT: 'root 0 644' }));
    expect(noExec.code).toBe(1);
    expect(noExec.out).toContain('DRIFT rs-server-firewall');
    expect(noExec.out).toContain('missing owner execute bit');

    // Newly added repo unit missing from SYSTEMD_DIR is flagged.
    writeFileSync(p('repo/deploy/systemd/rs-new-feature.service'), '[Unit]\nDescription=new\n');
    const missingNew = run([script('server-deploy-check.sh')], env());
    expect(missingNew.code).toBe(1);
    expect(missingNew.out).toContain('unit:rs-new-feature.service');
  });
}, 30_000);

// The real programs that the swap stand-ins below run; found before any stand-in is on PATH.
const realTool = (name: string) => (process.platform !== 'win32' ? Bun.which(name) : null);
const swapTools = ['dd', 'sha256sum', 'grep'].map(name => [name, realTool(name)] as const);
const timeoutBin = realTool('timeout');

test.skipIf(!bash || !timeoutBin || swapTools.some(([, path]) => !path))('server-deploy-check reports a checkout file that is swapped for a FIFO or a symbolic link after its type check as drift, without waiting on the FIFO or following the link', () => {
  // A FIFO with no writer reads as empty, so its SHA-256 is that of no bytes.
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  // [file swapped in, what it becomes, the drift line, the ok line that must not appear]
  const cases: [string, 'fifo' | 'link', (f: string) => string, string][] = [
    ['repo/scripts/server-backup.sh', 'fifo', f => `DRIFT rs-server-backup: installed ${f.replace('repo/scripts/server-backup.sh', 'sbin/rs-server-backup')} (`, 'ok     rs-server-backup'],
    ['repo/scripts/server-firewall.sh', 'link', f => `DRIFT rs-server-firewall: cannot read repository source ${f} as a regular file`, 'ok     rs-server-firewall'],
    ['sbin/rs-server-restore-test', 'fifo', f => `DRIFT rs-server-restore-test: installed ${f} (${empty}) != repo`, 'ok     rs-server-restore-test'],
    ['repo/scripts/server-bootstrap.sh', 'fifo', f => `DRIFT bun-version: no BUN_VERSION= line in ${f}`, 'ok     bun-version'],
    ['repo/scripts/server-bootstrap.sh', 'link', f => `DRIFT bun-version: cannot read ${f} as a regular file`, 'ok     bun-version'],
  ];
  for (const [rel, kind, drift, ok] of cases) {
    withDir(p => {
      for (const d of ['bin', 'repo/scripts', 'repo/deploy/systemd', 'repo/deploy/apparmor', 'sbin', 'systemd']) mkdirSync(p(d), { recursive: true });
      const same: Record<string, string> = {
        'scripts/server-firewall.sh': 'fw-v1\n', 'scripts/server-backup.sh': 'bk-v1\n', 'scripts/server-restore-test.sh': 'rt-v1\n',
      };
      for (const [file, body] of Object.entries(same)) writeFileSync(p(`repo/${file}`), body);
      writeFileSync(p('sbin/rs-server-firewall'), same['scripts/server-firewall.sh']!);
      writeFileSync(p('sbin/rs-server-backup'), same['scripts/server-backup.sh']!);
      writeFileSync(p('sbin/rs-server-restore-test'), same['scripts/server-restore-test.sh']!);
      writeFileSync(p('repo/scripts/server-bootstrap.sh'), 'BUN_VERSION=1.5.0\n');
      // Outside the checkout: what a symbolic link swapped in for the bootstrap names.
      writeFileSync(p('elsewhere.sh'), 'BUN_VERSION=1.5.0\n');
      for (const name of ['rs-discord-bot.service', 'rs-gamelink.service', 'rsbox-egress.service', 'rsbox-egress-watch.service',
        'rsbox-egress-watch.timer', 'rsgame-egress.service', 'rsgame-egress-refresh.service', 'rsgame-egress.timer', 'rs-alert@.service',
        'rs-backup.service', 'rs-backup.timer', 'rs-revision-check.service', 'rs-revision-check.timer', 'rs-restore-test.service', 'rs-restore-test.timer']) {
        writeFileSync(p(`repo/deploy/systemd/${name}`), `[Unit]\nDescription=${name}\n`);
        writeFileSync(p(`systemd/${name}`), `[Unit]\nDescription=${name}\n`);
      }
      writeFileSync(p('repo/deploy/apparmor/rsbot-chrome-for-testing'), 'profile {}\n');
      writeFileSync(p('apparmor'), 'profile {}\n');
      writeFileSync(p('bin/bun-stub'), '#!/usr/bin/env bash\necho 1.5.0\n');
      chmodSync(p('bin/bun-stub'), 0o755);
      stub(p, 'stat', 'echo "root 0 755"');
      stub(p, 'systemd-analyze', 'exit 0');
      stub(p, 'systemctl', 'echo active');
      // Each program that can open the file swaps it first, once: the type check has passed by then,
      // and the open that follows meets the FIFO or the link.
      for (const [name, real] of swapTools) {
        stub(p, name, [
          'for a; do',
          '  if { [ "$a" = "$SWAP_PATH" ] || [ "$a" = "if=$SWAP_PATH" ]; } && [ ! -e "$SWAP_DONE" ]; then',
          '    : >"$SWAP_DONE"; rm -f "$SWAP_PATH"',
          '    if [ "$SWAP_KIND" = fifo ]; then mkfifo "$SWAP_PATH"; else ln -s "$SWAP_TARGET" "$SWAP_PATH"; fi',
          '  fi',
          'done',
          `exec "${real}" "$@"`,
        ].join('\n'));
      }
      const env = (extra: Record<string, string> = {}) => ({
        PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
        APP_DIR: p('repo'), SBIN_DIR: p('sbin'), SYSTEMD_DIR: p('systemd'),
        APPARMOR_FILE: p('apparmor'), SYSTEMD_ANALYZE: p('bin/systemd-analyze'),
        BUN_BIN: p('bin/bun-stub'), STAT: p('bin/stat'), BOXD_LIB_DIR: p('rs-boxd'),
        SWAP_PATH: p('none'), SWAP_DONE: p('swap.done'), SWAP_KIND: kind, SWAP_TARGET: '',
        ...extra,
      });
      const check = (extra: Record<string, string> = {}) => {
        const r = Bun.spawnSync([timeoutBin!, '-k', '2', '10', bash!, script('server-deploy-check.sh')], { env: { ...process.env, ...env(extra) } });
        return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
      };
      const clean = check();
      expect(clean.out).toContain(ok);
      expect(clean.code).toBe(0);

      // A link to the same bytes: only a read that follows it would match.
      const target = rel === 'repo/scripts/server-bootstrap.sh' ? p('elsewhere.sh')
        : rel.startsWith('repo/') ? p(`sbin/rs-${rel.slice('repo/scripts/'.length).replace(/\.sh$/, '')}`) : p('repo/scripts/server-restore-test.sh');
      const r = check({ SWAP_PATH: p(rel), SWAP_TARGET: target });
      expect(existsSync(p('swap.done'))).toBe(true);
      // 124 is the exit status of timeout: the check waited on the FIFO.
      expect({ rel, kind, code: r.code }).toEqual({ rel, kind, code: 1 });
      expect(r.out).toContain(drift(p(rel)));
      if (kind === 'fifo' && rel.startsWith('repo/') && !rel.endsWith('bootstrap.sh')) expect(r.out).toContain(`repo ${p(rel)} (${empty})`);
      expect(r.out).not.toContain(ok);
      // A failed read is one more drift: the check goes on to the end instead of stopping there.
      expect(r.out).toContain('ok     systemd-analyze verify');
      expect(r.out).toContain('rs-deploy-check: deploy check failed: ');
    });
  }
}, 120_000);

// The files of the root-owned rs-boxd copy, read from BOXD_FILES of scripts/server-deploy-check.sh.
const boxdFiles = () => (/^BOXD_FILES=\(([^)]*)\)$/m.exec(readFileSync(script('server-deploy-check.sh'), 'utf8').replace(/\r\n/g, '\n'))?.[1] ?? '')
  .split(/\s+/).filter(Boolean);

test.skipIf(!bash)('server-deploy-check validates rs-boxd.socket, optional drop-ins, symlinks, and unit/apparmor ownership and modes', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('repo/scripts'), { recursive: true });
    mkdirSync(p('repo/deploy/systemd'), { recursive: true });
    mkdirSync(p('repo/deploy/apparmor'), { recursive: true });
    mkdirSync(p('sbin'));
    mkdirSync(p('systemd'));
    writeFileSync(p('repo/scripts/server-firewall.sh'), 'fw-v1\n');
    writeFileSync(p('repo/scripts/server-backup.sh'), 'bk-v1\n');
    writeFileSync(p('repo/scripts/server-restore-test.sh'), 'rt-v1\n');
    writeFileSync(p('repo/scripts/server-bootstrap.sh'), 'BUN_VERSION=1.5.0\n');
    const splitUnits: Record<string, string> = {
      'rs-discord-bot.service': '[Unit]\nDescription=bot\n',
      'rs-gamelink.service': '[Unit]\nDescription=test\n',
      'rsbox-egress.service': '[Unit]\nDescription=box egress\n',
      'rsbox-egress-watch.service': '[Unit]\nDescription=box watch\n',
      'rsbox-egress-watch.timer': '[Timer]\nOnUnitActiveSec=5min\n',
      'rsgame-egress.service': '[Unit]\nDescription=game egress\n',
      'rsgame-egress-refresh.service': '[Unit]\nDescription=game egress refresh\n',
      'rsgame-egress.timer': '[Timer]\nOnUnitActiveSec=1h\n',
      'rs-alert@.service': '[Unit]\nDescription=alert\n',
      'rs-backup.service': '[Unit]\nDescription=backup\n',
      'rs-backup.timer': '[Timer]\nOnCalendar=daily\n',
      'rs-revision-check.service': '[Unit]\nDescription=rev\n',
      'rs-revision-check.timer': '[Timer]\nOnCalendar=daily\n',
      'rs-restore-test.service': '[Unit]\nDescription=restore\n',
      'rs-restore-test.timer': '[Timer]\nOnCalendar=weekly\n',
    };
    for (const [name, content] of Object.entries(splitUnits)) {
      writeFileSync(p(`repo/deploy/systemd/${name}`), content);
      writeFileSync(p(`systemd/${name}`), content);
    }
    writeFileSync(p('repo/deploy/systemd/rs-discord-bot-single.service'), '[Unit]\nDescription=single\n');
    writeFileSync(p('repo/deploy/systemd/rs-boxd.service'), '[Unit]\nDescription=boxd\n');
    writeFileSync(p('repo/deploy/systemd/rs-boxd.socket'), '[Socket]\nListenStream=/run/rs-boxd/boxd.sock\n');
    writeFileSync(p('repo/deploy/systemd/rs-discord-bot-boxd.conf'), '[Service]\nNoNewPrivileges=yes\n');
    writeFileSync(p('repo/deploy/systemd/ufw-rs-egress.conf'), '[Service]\nExecStartPost=-/usr/bin/systemctl reload\n');
    writeFileSync(p('repo/deploy/apparmor/rsbot-chrome-for-testing'), 'profile {}\n');

    writeFileSync(p('sbin/rs-server-firewall'), 'fw-v1\n');
    writeFileSync(p('sbin/rs-server-backup'), 'bk-v1\n');
    writeFileSync(p('sbin/rs-server-restore-test'), 'rt-v1\n');
    writeFileSync(p('apparmor'), 'profile {}\n');
    writeFileSync(p('bin/bun-stub'), '#!/usr/bin/env bash\necho "1.5.0"\n');
    chmodSync(p('bin/bun-stub'), 0o755);
    stub(p, 'stat', 'if [ -n "${BAD_STAT_PATH:-}" ] && [ "$3" = "$BAD_STAT_PATH" ]; then echo "$BAD_STAT_OUT"; else case "$3" in */rs-server-*) echo "root 0 755" ;; *) echo "root 0 644" ;; esac; fi');
    stub(p, 'systemd-analyze', 'shift; printf "%s\\n" "$@" >"$VERIFY_LOG"; exit 0');
    stub(p, 'systemctl', 'echo active');

    const env = (extra: Record<string, string> = {}) => ({
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('repo'), SBIN_DIR: p('sbin'), SYSTEMD_DIR: p('systemd'),
      APPARMOR_FILE: p('apparmor'), SYSTEMD_ANALYZE: p('bin/systemd-analyze'),
      BUN_BIN: p('bin/bun-stub'), STAT: p('bin/stat'), VERIFY_LOG: p('verify.log'), BOXD_LIB_DIR: p('rs-boxd'),
      ...extra,
    });

    // Optional rs-boxd.socket and drop-ins absent -> pass.
    expect(run([script('server-deploy-check.sh')], env()).code).toBe(0);

    // Install rs-boxd.socket + rs-boxd.service + both optional drop-ins -> pass and verify includes socket.
    writeFileSync(p('systemd/rs-boxd.service'), '[Unit]\nDescription=boxd\n');
    writeFileSync(p('systemd/rs-boxd.socket'), '[Socket]\nListenStream=/run/rs-boxd/boxd.sock\n');
    mkdirSync(p('systemd/rs-discord-bot.service.d'), { recursive: true });
    mkdirSync(p('systemd/ufw.service.d'), { recursive: true });
    writeFileSync(p('systemd/rs-discord-bot.service.d/boxd.conf'), '[Service]\nNoNewPrivileges=yes\n');
    writeFileSync(p('systemd/ufw.service.d/rs-egress.conf'), '[Service]\nExecStartPost=-/usr/bin/systemctl reload\n');
    // rs-boxd.service runs the root-owned copy of src/box/boxd.ts and its imports in BOXD_LIB_DIR.
    const files = boxdFiles();
    expect(files).toContain('src/box/boxd.ts');
    for (const rel of files) {
      mkdirSync(p(`repo/${rel}/..`), { recursive: true });
      mkdirSync(p(`rs-boxd/${rel}/..`), { recursive: true });
      writeFileSync(p(`repo/${rel}`), `// ${rel}\n`);
      writeFileSync(p(`rs-boxd/${rel}`), `// ${rel}\n`);
    }

    const withBoxd = run([script('server-deploy-check.sh')], env());
    expect(withBoxd.code).toBe(0);
    expect(withBoxd.out).toContain('ok     unit:rs-boxd.socket');
    expect(withBoxd.out).toContain('ok     dropin:rs-discord-bot.service.d/boxd.conf');
    expect(withBoxd.out).toContain('ok     dropin:ufw.service.d/rs-egress.conf');
    const verified = readFileSync(p('verify.log'), 'utf8');
    expect(verified.split('\n')).toContain('--man=no');
    expect(verified).toContain(p('systemd/rs-boxd.socket'));
    expect(verified).toContain(p('systemd/rs-boxd.service'));
    expect(verified).toContain(p('systemd/rsbox-egress-watch.timer'));
    expect(verified).toContain(p('systemd/rsgame-egress.timer'));
    expect(verified).toContain(p('systemd/rs-backup.timer'));
    expect(verified).toContain(p('systemd/rs-revision-check.timer'));
    expect(verified).toContain(p('systemd/rs-restore-test.timer'));

    // Drifted rs-boxd.socket and drifted optional drop-in fail.
    writeFileSync(p('systemd/rs-boxd.socket'), '[Socket]\nListenStream=/tmp/wrong.sock\n');
    const badSock = run([script('server-deploy-check.sh')], env());
    expect(badSock.code).toBe(1);
    expect(badSock.out).toContain('DRIFT unit:rs-boxd.socket');
    writeFileSync(p('systemd/rs-boxd.socket'), '[Socket]\nListenStream=/run/rs-boxd/boxd.sock\n');

    writeFileSync(p('systemd/ufw.service.d/rs-egress.conf'), '[Service]\nExecStartPost=/bin/false\n');
    const badDropin = run([script('server-deploy-check.sh')], env());
    expect(badDropin.code).toBe(1);
    expect(badDropin.out).toContain('DRIFT dropin:ufw.service.d/rs-egress.conf');
    writeFileSync(p('systemd/ufw.service.d/rs-egress.conf'), '[Service]\nExecStartPost=-/usr/bin/systemctl reload\n');

    // Non-root or unsafe mode on apparmor, installed unit, and drop-in fail.
    for (const target of [p('apparmor'), p('systemd/rsbox-egress.service'), p('systemd/rs-discord-bot.service.d/boxd.conf')]) {
      const r = run([script('server-deploy-check.sh')], env({ BAD_STAT_PATH: target, BAD_STAT_OUT: 'rsbot 1000 664' }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('must be root');
      expect(r.out).toContain('unsafe mode 664');
    }

    // Symlink on apparmor, installed unit, and drop-in fail.
    expect(run(['-c', 'rm -f apparmor && ln -s repo/deploy/apparmor/rsbot-chrome-for-testing apparmor'], {}, dir).code).toBe(0);
    const aaLink = run([script('server-deploy-check.sh')], env());
    expect(aaLink.code).toBe(1);
    expect(aaLink.out).toContain('must be a regular non-symlink file');
    expect(run(['-c', 'rm -f apparmor && cp repo/deploy/apparmor/rsbot-chrome-for-testing apparmor'], {}, dir).code).toBe(0);

    expect(run(['-c', 'rm -f systemd/rsbox-egress.service && ln -s ../repo/deploy/systemd/rsbox-egress.service systemd/rsbox-egress.service'], {}, dir).code).toBe(0);
    const unitLink = run([script('server-deploy-check.sh')], env());
    expect(unitLink.code).toBe(1);
    expect(unitLink.out).toContain('must be a regular non-symlink file');
    expect(run(['-c', 'rm -f systemd/rsbox-egress.service && cp repo/deploy/systemd/rsbox-egress.service systemd/rsbox-egress.service'], {}, dir).code).toBe(0);

    expect(run(['-c', 'rm -f systemd/rs-discord-bot.service.d/boxd.conf && ln -s ../../repo/deploy/systemd/rs-discord-bot-boxd.conf systemd/rs-discord-bot.service.d/boxd.conf'], {}, dir).code).toBe(0);
    const dropLink = run([script('server-deploy-check.sh')], env());
    expect(dropLink.code).toBe(1);
    expect(dropLink.out).toContain('must be a regular non-symlink file');
  });
}, 30_000);

test.skipIf(!bash)('dotenv parsers in server scripts agree on quotes, CR, inline comments, and export prefixes', () => {
  withDir(p => {
    const cases: Array<{ name: string; content: string; expected: string }> = [
      { name: 'double quoted + comment', content: 'RS_CHROME_PATH="/opt/chrome/a b" # comment\n', expected: '/opt/chrome/a b' },
      { name: 'single quoted + hash', content: "RS_CHROME_PATH='/opt/chrome/a#b' # trailing\n", expected: '/opt/chrome/a#b' },
      { name: 'unquoted + spaces + comment', content: 'RS_CHROME_PATH=  /opt/chrome/plain   # inline\n', expected: '/opt/chrome/plain' },
      { name: 'export prefix + CRLF', content: 'export RS_CHROME_PATH="/opt/chrome/exp"\r\n', expected: '/opt/chrome/exp' },
      { name: 'export unquoted + CRLF', content: 'export   RS_CHROME_PATH=/opt/chrome/exp2 # note\r\n', expected: '/opt/chrome/exp2' },
      { name: 'comment-only unquoted', content: 'RS_CHROME_PATH=#not-a-path\n', expected: '' },
      { name: 'last wins', content: 'RS_CHROME_PATH=/first\nRS_CHROME_PATH="/second"\n', expected: '/second' },
    ];
    for (const c of cases) {
      writeFileSync(p('test.env'), c.content);
      const harness = [
        'set -euo pipefail',
        'f="$1"',
        `eval "$(sed -n '/^read_env_file() {/,/^}/p' "${script('server-firewall.sh')}")"`,
        'v_fw="$(read_env_file "$f" RS_CHROME_PATH)"',
        `eval "$(sed -n '/^read_env() {/,/^}/p' "${script('server-chrome-prune.sh')}")"`,
        'v_prune="$(read_env "$f")"',
        'ENV_FILE="$f"',
        `eval "$(sed -n '/^read_env() {/,/^}/p' "${script('server-alert.sh')}")"`,
        'v_alert="$(read_env RS_CHROME_PATH)"',
        `eval "$(sed -n '/^read_env() {/,/^}/p' "${script('server-revision-check.sh')}")"`,
        'v_rev="$(read_env RS_CHROME_PATH "$f")"',
        'printf "%s\\n%s\\n%s\\n%s\\n" "$v_fw" "$v_prune" "$v_alert" "$v_rev"',
      ].join('\n');
      const r = run(['-c', harness, '_', p('test.env')], {});
      expect(r.code).toBe(0);
      expect(r.out).toBe(`${c.expected}\n${c.expected}\n${c.expected}\n${c.expected}\n`);
    }
  });
}, 30_000);

test.skipIf(!bash)('dev-stack cleans stale pids, rejects invalid options, and stops recorded pids', () => {
  withDir(p => {
    mkdirSync(p('raw'));
    mkdirSync(p('server/engine'), { recursive: true });
    mkdirSync(p('server/webclient/node_modules'), { recursive: true });
    mkdirSync(p('server/gateway'), { recursive: true });
    writeFileSync(p('raw/dev-stack.pids'), 'engine 999999\n');

    const env = {
      DEV_STACK_SERVER: p('server'),
      DEV_STACK_RAW: p('raw'),
      DEV_STACK_ENGINE_PORT: '58888',
      DEV_STACK_GATEWAY_PORT: '57780',
    };

    const badArg = run([script('dev-stack.sh'), 'start', '--bogus'], env);
    expect(badArg.code).toBe(2);

    const stoppedEmpty = run([script('dev-stack.sh'), 'stop'], env);
    expect(stoppedEmpty.code).toBe(0);
    expect(existsSync(p('raw/dev-stack.pids'))).toBe(false);

    // Put stale PID back and verify start cleans it up before failing on missing engine/script or timeout.
    writeFileSync(p('raw/dev-stack.pids'), 'engine 999999\n');
    mkdirSync(p('bin'));
    stub(p, 'bun', 'exit 0');
    stub(p, 'curl', 'echo 000');
    stub(p, 'setsid', 'shift; "$@" &');
    const stale = run([script('dev-stack.sh'), 'start'], {
      ...env,
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      DEV_STACK_TIMEOUT_S: '1',
    });
    expect(stale.out).toContain('removing stale');
  });
}, 30_000);

test.skipIf(!bash)('restore test fails on a 0-byte or 0-table bot.sqlite', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    runuserLogStub(p);
    stub(p, 'sqlite3', 'echo "sqlite3 must not run" >&2; exit 1');
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    const env = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`, BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath),
      GAMELINK_ETC: 'no-gamelink-etc', SQLITE3: 'nonexistent-sqlite3', RUNUSER_LOG: p('runuser.log'),
    };

    // 0-byte bot.sqlite
    writeFileSync(p('stage/data/bot.sqlite'), '');
    expect(run(['-c', 'tar -czf bk/rs-discord-bot-20260106T000000Z.tar.gz -C stage secrets data'], {}, dir).code).toBe(0);
    const emptyRes = run([script('server-restore-test.sh'), 'bk/rs-discord-bot-20260106T000000Z.tar.gz'], env, dir);
    expect(emptyRes.code).toBe(1);
    expect(emptyRes.out).toContain('FAILED data/bot.sqlite is empty');

    // Non-empty valid SQLite database with 0 tables
    const db = new Database(join(dir, 'stage', 'data', 'bot.sqlite'));
    db.run('CREATE TABLE tmp_drop (a INTEGER)');
    db.run('DROP TABLE tmp_drop');
    db.close();
    expect(run(['-c', 'tar -czf bk/rs-discord-bot-20260107T000000Z.tar.gz -C stage secrets data'], {}, dir).code).toBe(0);
    const zeroTables = run([script('server-restore-test.sh'), 'bk/rs-discord-bot-20260107T000000Z.tar.gz'], env, dir);
    expect(zeroTables.code).toBe(1);
    expect(zeroTables.out).toContain('FAILED data/bot.sqlite has no tables (0)');
    expect(readFileSync(p('runuser.log'), 'utf8')).toContain('-u nobody -- ');
  });
}, 30_000);

test.skipIf(!bash)('server-deploy-check ignores unrelated rs* units and allows optional rsgame-egress-refresh.service in single mode', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('repo/scripts'), { recursive: true });
    mkdirSync(p('repo/deploy/systemd'), { recursive: true });
    mkdirSync(p('repo/deploy/apparmor'), { recursive: true });
    mkdirSync(p('sbin'));
    mkdirSync(p('systemd'));
    writeFileSync(p('repo/scripts/server-firewall.sh'), 'fw-v1\n');
    writeFileSync(p('repo/scripts/server-backup.sh'), 'bk-v1\n');
    writeFileSync(p('repo/scripts/server-restore-test.sh'), 'rt-v1\n');
    writeFileSync(p('repo/scripts/server-bootstrap.sh'), 'BUN_VERSION=1.5.0\n');
    const commonUnits: Record<string, string> = {
      'rsbox-egress.service': '[Unit]\nDescription=box egress\n',
      'rsbox-egress-watch.service': '[Unit]\nDescription=box watch\n',
      'rsbox-egress-watch.timer': '[Timer]\nOnUnitActiveSec=5min\n',
      'rs-alert@.service': '[Unit]\nDescription=alert\n',
      'rs-backup.service': '[Unit]\nDescription=backup\n',
      'rs-backup.timer': '[Timer]\nOnCalendar=daily\n',
      'rs-revision-check.service': '[Unit]\nDescription=rev\n',
      'rs-revision-check.timer': '[Timer]\nOnCalendar=daily\n',
      'rs-restore-test.service': '[Unit]\nDescription=restore\n',
      'rs-restore-test.timer': '[Timer]\nOnCalendar=weekly\n',
    };
    const splitOnly: Record<string, string> = {
      'rs-discord-bot.service': '[Unit]\nDescription=bot\n',
      'rs-gamelink.service': '[Unit]\nDescription=test\n',
      'rsgame-egress.service': '[Unit]\nDescription=game egress\n',
      'rsgame-egress-refresh.service': '[Unit]\nDescription=game egress refresh\n',
      'rsgame-egress.timer': '[Timer]\nOnUnitActiveSec=1h\n',
    };
    for (const [name, content] of Object.entries({ ...commonUnits, ...splitOnly })) {
      writeFileSync(p(`repo/deploy/systemd/${name}`), content);
      writeFileSync(p(`systemd/${name}`), content);
    }
    writeFileSync(p('repo/deploy/systemd/rs-discord-bot-single.service'), '[Unit]\nDescription=single\n');
    writeFileSync(p('repo/deploy/systemd/rs-boxd.service'), '[Unit]\nDescription=boxd\n');
    writeFileSync(p('repo/deploy/systemd/rs-boxd.socket'), '[Socket]\nListenStream=/run/rs-boxd/boxd.sock\n');
    writeFileSync(p('repo/deploy/apparmor/rsbot-chrome-for-testing'), 'profile {}\n');
    writeFileSync(p('sbin/rs-server-firewall'), 'fw-v1\n');
    writeFileSync(p('sbin/rs-server-backup'), 'bk-v1\n');
    writeFileSync(p('sbin/rs-server-restore-test'), 'rt-v1\n');
    writeFileSync(p('apparmor'), 'profile {}\n');
    writeFileSync(p('bin/bun-stub'), '#!/usr/bin/env bash\necho "1.5.0"\n');
    chmodSync(p('bin/bun-stub'), 0o755);
    stub(p, 'stat', 'case "$3" in */rs-server-*) echo "root 0 755" ;; *) echo "root 0 644" ;; esac');
    stub(p, 'systemd-analyze', 'exit 0');
    stub(p, 'systemctl', 'echo active');

    // Unrelated masked system unit matching rs*.service must not be checked or fail.
    expect(run(['-c', 'ln -s /dev/null systemd/rsyslog.service'], {}, dir).code).toBe(0);
    const env = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: p('repo'), SBIN_DIR: p('sbin'), SYSTEMD_DIR: p('systemd'),
      APPARMOR_FILE: p('apparmor'), SYSTEMD_ANALYZE: p('bin/systemd-analyze'),
      BUN_BIN: p('bin/bun-stub'), STAT: p('bin/stat'),
    };
    const splitRes = run([script('server-deploy-check.sh')], env);
    expect(splitRes.code).toBe(0);
    expect(splitRes.out).not.toContain('rsyslog.service');

    // Single mode: rsgame-egress-refresh.service is optional when split units are removed.
    for (const name of Object.keys(splitOnly)) rmSync(p(`systemd/${name}`));
    writeFileSync(p('systemd/rs-discord-bot-single.service'), '[Unit]\nDescription=single\n');
    const singleRes = run([script('server-deploy-check.sh')], env);
    expect(singleRes.code).toBe(0);
  });
}, 30_000);

test.skipIf(!bash)('server-backup resolves custom DATA_DIR, rejects traversal/non-dir, and restores cleanly', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/custom-data'));
    mkdirSync(p('abs-data'));
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    writeFileSync(p('app/secrets/bot.env'), 'DATA_DIR=custom-data\n');
    writeFileSync(p('app/custom-data/notes.md'), 'custom notes\n');
    const db1 = new Database(join(dir, 'app', 'custom-data', 'bot.sqlite'));
    db1.run('CREATE TABLE t (v INTEGER)');
    db1.run('INSERT INTO t (v) VALUES (99)');
    db1.close();

    const db2 = new Database(join(dir, 'abs-data', 'bot.sqlite'));
    db2.run('CREATE TABLE t (v INTEGER)');
    db2.run('INSERT INTO t (v) VALUES (123)');
    db2.close();

    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    stub(p, 'stat', 'case "$1 $2" in "-c %U") echo rsbot ;; "-c %s") wc -c < "$3" | tr -d " " ;; *) exit 1 ;; esac');
    stub(p, 'chown', 'exit 0');
    stub(p, 'runuser', 'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');

    const baseEnv = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: 'app',
      BACKUP_DIR: 'bk',
      TMPDIR: 't',
      GAMELINK_ETC: 'no-gamelink-etc',
      SQLITE3: 'nonexistent-sqlite3',
      BUN: fwd(process.execPath),
    };

    // Relative DATA_DIR from ENV_FILE backs up into archive data/ and passes restore test.
    const relRun = run([script('server-backup.sh')], baseEnv, dir);
    expect(relRun.code).toBe(0);
    expect(relRun.out).toContain('database data/bot.sqlite: VACUUM INTO (bun:sqlite)');
    const newestRel = run(['-c', 'ls -1 bk/rs-discord-bot-*.tar.gz | sort | tail -n 1'], {}, dir).out.trim();
    const relContents = run(['-c', `tar -tzf "${newestRel}"`], {}, dir).out;
    expect(relContents).toContain('data/notes.md');
    expect(relContents).toContain('data/bot.sqlite');
    const rtRel = run([script('server-restore-test.sh'), newestRel], baseEnv, dir);
    expect(rtRel.code).toBe(0);
    expect(rtRel.out).toContain('restore test passed');
    mkdirSync(p('ext-rel'));
    expect(run(['-c', `tar -xzf "${newestRel}" -C ext-rel`], {}, dir).code).toBe(0);
    const checkDb1 = new Database(join(dir, 'ext-rel', 'data', 'bot.sqlite'), { readonly: true });
    expect((checkDb1.query('SELECT v FROM t').get() as { v: number }).v).toBe(99);
    checkDb1.close();

    // Absolute DATA_DIR from env overrides ENV_FILE.
    const absRun = run([script('server-backup.sh')], { ...baseEnv, DATA_DIR: p('abs-data') }, dir);
    expect(absRun.code).toBe(0);
    const newestAbs = run(['-c', 'ls -1 bk/rs-discord-bot-*.tar.gz | sort | tail -n 1'], {}, dir).out.trim();
    const rtAbs = run([script('server-restore-test.sh'), newestAbs], baseEnv, dir);
    expect(rtAbs.code).toBe(0);
    mkdirSync(p('ext-abs'));
    expect(run(['-c', `tar -xzf "${newestAbs}" -C ext-abs`], {}, dir).code).toBe(0);
    const checkDb2 = new Database(join(dir, 'ext-abs', 'data', 'bot.sqlite'), { readonly: true });
    expect((checkDb2.query('SELECT v FROM t').get() as { v: number }).v).toBe(123);
    checkDb2.close();

    // Rejects '..' traversal, missing directory, and symlink DATA_DIR.
    const trav = run([script('server-backup.sh')], { ...baseEnv, DATA_DIR: '../escape' }, dir);
    expect(trav.code).toBe(1);
    expect(trav.out).toContain("must not contain '..'");

    const missing = run([script('server-backup.sh')], { ...baseEnv, DATA_DIR: 'no-such-dir' }, dir);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain('not a real directory');

    expect(run(['-c', 'ln -s custom-data app/link-data'], {}, dir).code).toBe(0);
    const sym = run([script('server-backup.sh')], { ...baseEnv, DATA_DIR: 'link-data' }, dir);
    expect(sym.code).toBe(1);
    expect(sym.out).toContain('not a real directory');
  });
}, 30_000);

test.skipIf(!bash)('server-backup fails non-zero when bot.sqlite is a symlink, while allowing empty pre-first-boot data/', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/data'));
    mkdirSync(p('bk'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');

    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    stub(p, 'stat', 'case "$1 $2" in "-c %U") echo rsbot ;; "-c %s") wc -c < "$3" | tr -d " " ;; *) exit 1 ;; esac');
    stub(p, 'chown', 'exit 0');
    stub(p, 'runuser', 'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');

    const env = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      APP_DIR: 'app',
      BACKUP_DIR: 'bk',
      GAMELINK_ETC: 'no-gamelink-etc',
      SQLITE3: 'nonexistent-sqlite3',
      BUN: fwd(process.execPath),
    };

    // Fresh pre-first-boot empty data/ without bot.sqlite still succeeds.
    const emptyOk = run([script('server-backup.sh')], env, dir);
    expect(emptyOk.code).toBe(0);

    // Symlink bot.sqlite in data/ must fail non-zero instead of silently omitting DB.
    expect(run(['-c', 'ln -s ../secrets/bot.env app/data/bot.sqlite'], {}, dir).code).toBe(0);
    const symFail = run([script('server-backup.sh')], env, dir);
    expect(symFail.code).toBe(1);
    expect(symFail.out).toContain('data/bot.sqlite is not a regular file');

    // Multi-guild symlink data/alpha/bot.sqlite must also fail non-zero.
    expect(run(['-c', 'rm -f app/data/bot.sqlite && mkdir -p app/data/alpha && ln -s /etc/passwd app/data/alpha/bot.sqlite'], {}, dir).code).toBe(0);
    const guildSymFail = run([script('server-backup.sh')], env, dir);
    expect(guildSymFail.code).toBe(1);
    expect(guildSymFail.out).toContain('data/alpha/bot.sqlite is not a regular file');
  });
}, 30_000);

test.skipIf(!bash)('server-firewall parses multi-user BOX_USERS and extracts explicit URL ports in game_ports()', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'id', [
      'if [ "$1" = -u ] && [ "$#" -eq 1 ]; then echo 0; exit 0; fi',
      'case "${2:-$1}" in rsbox1|rsbox2|rsbox3|rsgame) echo 1001; exit 0 ;; esac',
      'exit 1',
    ].join('\n'));

    const multi = run([script('server-firewall.sh'), 'egress', '7790'], fwEnv(p, { BOX_USERS: 'rsbox1,rsbox2 rsbox3' }));
    expect(multi.code).toBe(0);
    const multiLog = readFileSync(p('log'), 'utf8');
    for (const user of ['rsbox1', 'rsbox2', 'rsbox3']) {
      expect(multiLog).toContain(`iptables -w -I OUTPUT 1 -m owner --uid-owner ${user} -j RSBOX-EGRESS\n`);
      expect(multiLog).toContain(`ip6tables -w -I OUTPUT 1 -m owner --uid-owner ${user} -j RSBOX-EGRESS6\n`);
    }

    const badUser = run([script('server-firewall.sh'), 'egress', '7790'], fwEnv(p, { BOX_USERS: 'rsbox1,BAD!' }));
    expect(badUser.code).toBe(1);
    expect(badUser.out).toContain('not a user name');

    writeFileSync(p('log'), '');
    writeFileSync(p('gamelink.env'), [
      'RS_SERVER_HOST=game.example.org',
      'RS_GATEWAY_URL=wss://game.example.org:8443/ws',
      'RS_BOT_PAGE_URL=https://game.example.org:9443/bot?world=1',
    ].join('\n') + '\n');
    const ports = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p));
    expect(ports.code).toBe(0);
    const portsLog = readFileSync(p('log'), 'utf8');
    expect(portsLog).toContain('-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443,8443,9443 -j ACCEPT\n');
    expect(portsLog).toContain('-A RSGAME-EGRESS6 -d 2001:db8::5/128 -p tcp -m multiport --dports 443,7443,8443,9443 -j ACCEPT\n');

    // Standard :443 in URL is not duplicated in --dports.
    writeFileSync(p('log'), '');
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=game.example.org\nRS_GATEWAY_URL=wss://game.example.org:443/ws\n');
    const dedup = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p));
    expect(dedup.code).toBe(0);
    expect(readFileSync(p('log'), 'utf8')).toContain('--dports 443,7443 -j ACCEPT');
  });
}, 30_000);

test.skipIf(!bash)('server-firewall game-egress reads per-guild GAMELINK_ETC/*.env and ignores .example and non-files', () => {
  withDir((p, dir) => {
    firewallStubs(p);
    stub(p, 'getent', [
      'case "$2" in',
      '  alpha.example.org) printf "203.0.113.10 STREAM alpha.example.org\\n" ;;',
      '  beta.example.org) printf "203.0.113.20 STREAM beta.example.org\\n2001:db8::20 STREAM\\n" ;;',
      '  ignored.example.org) printf "203.0.113.99 STREAM ignored.example.org\\n" ;;',
      'esac',
    ].join('\n'));
    mkdirSync(p('gl-etc/subdir.env'), { recursive: true });
    writeFileSync(p('gl-etc/alpha.env'), 'RS_SERVER_HOST=alpha.example.org\nRS_GATEWAY_URL=wss://alpha.example.org:8443/ws\n');
    writeFileSync(p('gl-etc/beta.env'), 'RS_SERVER_HOST=beta.example.org\nRS_BOT_PAGE_URL=https://beta.example.org:9443/bot\n');
    writeFileSync(p('gl-etc/ignored.env.example'), 'RS_SERVER_HOST=ignored.example.org\nRS_GATEWAY_URL=wss://ignored.example.org:6443/ws\n');
    writeFileSync(p('gl-etc/sample.example'), 'RS_SERVER_HOST=ignored.example.org\n');
    writeFileSync(p('symlink-target.env'), 'RS_SERVER_HOST=ignored.example.org\nRS_GATEWAY_URL=wss://ignored.example.org:5443/ws\n');
    run(['-c', `ln -s "${p('symlink-target.env')}" gl-etc/linked.env`], {}, dir);

    const r = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, {
      GAMELINK_ENV: p('no-gamelink.env'),
      GAMELINK_ACCOUNT_ENV: p('no-account.env'),
      GAMELINK_ETC: p('gl-etc'),
      GETENT_OUT: '',
    }));
    expect(r.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    expect(log).toContain('-A RSGAME-EGRESS -d 203.0.113.10/32 -p tcp -m multiport --dports 443,7443,8443,9443 -j ACCEPT\n');
    expect(log).toContain('-A RSGAME-EGRESS -d 203.0.113.20/32 -p tcp -m multiport --dports 443,7443,8443,9443 -j ACCEPT\n');
    expect(log).toContain('-A RSGAME-EGRESS6 -d 2001:db8::20/128 -p tcp -m multiport --dports 443,7443,8443,9443 -j ACCEPT\n');
    expect(log).not.toContain('203.0.113.99');
    expect(log).not.toContain('6443');
    expect(log).not.toContain('5443');
  });
}, 30_000);

test.skipIf(!bash)('a game host with no answer from DNS keeps its last addresses, and the others get their new ones', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'getent', 'case "$2" in new.example.org) printf "203.0.113.10 STREAM\\n" ;; esac');
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=new.example.org\nRS_GATEWAY_URL=wss://down.example.org/ws\n');
    mkdirSync(p('gl-etc'));
    writeFileSync(p('gl-etc/down.env'), 'RS_SERVER_HOST=down.example.org\n');
    // The last run: both hosts answered, and the first one had another address.
    mkdirSync(p('seen'));
    writeFileSync(p('seen/hosts'), 'new.example.org 203.0.113.9\ndown.example.org 203.0.113.5\ndown.example.org 2001:db8::5\n');
    const refresh = () => {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), 'game-egress-refresh'], fwEnv(p, { GAMELINK_ETC: p('gl-etc'), CHAIN_EXISTS: '1', GAME_RULE: '1' }));
      expect(r.code).toBe(0);
      return { out: r.out, ips: [...readFileSync(p('log'), 'utf8').matchAll(/-d (\S+)\/\d+ -p tcp -m multiport/g)].map(m => m[1]) };
    };
    // The old address of the host that answers goes away, also when the other host stays down.
    for (let i = 0; i < 2; i++) {
      const r = refresh();
      expect(r.out).toContain('down.example.org does not resolve');
      expect(r.ips).toEqual(['203.0.113.10', '203.0.113.5', '2001:db8::5']);
    }
    stub(p, 'getent', 'printf "203.0.113.10 STREAM\\n"');
    expect(refresh().ips).toEqual(['203.0.113.10']);
  });
}, 30_000);

test.skipIf(!bash)('server-bootstrap chrome_group, check_protected, and install_chrome handle permissions and symlink-in-zip rejection', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    mkdirSync(p('app'));
    mkdirSync(p('home'), { recursive: true });
    mkdirSync(p('apparmor'), { recursive: true });
    writeFileSync(p('home/.profile'), '');
    writeFileSync(p('fake-chrome.zip'), 'stub-chrome-zip');
    const zipSha = new Bun.CryptoHasher('sha256').update(readFileSync(join(dir, 'fake-chrome.zip'))).digest('hex');

    stub(p, 'id', '[ "$1" = -u ] && [ "$#" -eq 1 ] && echo 0 && exit 0; echo 1000; exit 0');
    stub(p, 'getent', 'exit 0');
    stub(p, 'chown', 'exit 0');
    stub(p, 'install', [
      'dir=0; mode=""; args=()',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -d) dir=1; shift ;;',
      '    -o|-g) shift 2 ;;',
      '    -m) mode="$2"; shift 2 ;;',
      '    *) args+=("$1"); shift ;;',
      '  esac',
      'done',
      'if [ "$dir" -eq 1 ]; then',
      '  mkdir -p "${args[@]}"',
      '  [ -n "$mode" ] && chmod "$mode" "${args[@]}"',
      'else',
      '  cp "${args[@]}"',
      '  [ -n "$mode" ] && chmod "$mode" "${args[${#args[@]}-1]}"',
      'fi',
    ].join('\n'));
    stub(p, 'apparmor_parser', 'exit 0');
    stub(p, 'aa-status', 'echo "   rsbot-chrome-for-testing"');
    stub(p, 'sysctl', 'echo "kernel.apparmor_restrict_unprivileged_userns = 1"');
    stub(p, 'curl', 'out=""; while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; shift 2; continue; fi; shift; done; cp "$ZIP_SRC" "$out"');
    stub(p, 'sudo', [
      'if [ "$1" = -u ]; then shift 2; fi',
      'if [ "${1:-}" = -H ]; then shift; fi',
      'if [ "${1:-}" = test ] && [ "${2:-}" = -w ]; then [ "${WRITABLE_PATH:-}" = "$3" ]; exit $?; fi',
      'exec "$@"',
    ].join('\n'));
    stub(p, 'unzip', [
      'dest=""',
      'while [ $# -gt 0 ]; do if [ "$1" = -d ]; then dest="$2"; shift 2; continue; fi; shift; done',
      'mkdir -p "$dest/chrome-linux64"',
      'printf "#!/bin/sh\\necho Chrome 158\\n" > "$dest/chrome-linux64/chrome"',
      'chmod 755 "$dest/chrome-linux64/chrome"',
      'if [ "${ZIP_SYMLINK:-}" = 1 ]; then ln -s /etc/passwd "$dest/chrome-linux64/badlink"; fi',
      'if [ "${ZIP_EXTRA:-}" = 1 ]; then mkdir -p "$dest/extra"; fi',
    ].join('\n'));
    const realFind = Bun.which('find') ?? '/usr/bin/find';
    stub(p, 'find', [
      `real_find=${JSON.stringify(realFind)}`,
      'case " $* " in',
      '  *" -user root "*)',
      '    case " $* " in',
      '      *" -maxdepth 0 "*) "$real_find" "$1" -maxdepth 0 \\( ! -type d -o -perm /027 -o -perm /6000 \\) -print ;;',
      '      *) "$real_find" "$1" -mindepth 1 \\( -type l -o -perm /022 -o -perm /6000 \\) -print ;;',
      '    esac',
      '    ;;',
      '  *) exec "$real_find" "$@" ;;',
      'esac',
    ].join('\n'));

    // Extract function/variable definitions from server-bootstrap.sh without executing top-level phase dispatch.
    const harness = [
      'set -euo pipefail',
      `sed -e '/^phase=/,/^as_app()/ { /^as_app()/!d; }' -e '/^case "\\$phase" in/,$d' "${script('server-bootstrap.sh')}" > "$LIB_SH"`,
      'source "$LIB_SH"',
      'APP_DIR="$TEST_APP"',
      'CHROME_ROOT="$TEST_CHROME"',
      'PROFILE_DEST="$TEST_AA/$PROFILE_NAME"',
      'SERVER_ENV="$APP_DIR/server.env"',
      'CHROME_ZIP_SHA256="$TEST_ZIP_SHA"',
      'as_app() { bash -lc "$1"; }',
      'eval "$TEST_CMD"',
    ].join('\n');

    const baseEnv = {
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      HOME: p('home'),
      LIB_SH: p('bootstrap-lib.sh'),
      TEST_APP: p('app'),
      TEST_CHROME: p('chrome'),
      TEST_AA: p('apparmor'),
      TEST_ZIP_SHA: zipSha,
      ZIP_SRC: p('fake-chrome.zip'),
      // The gamelink.env of split mode: absent here, so the host's /etc/rs-gamelink is never read.
      GAMELINK_ENV: p('no-gamelink.env'),
    };

    // chrome_group defaults to rsbot when GAMELINK_ENV (/etc/rs-gamelink/gamelink.env) is absent, and honours CHROME_GROUP.
    const grpDefault = run(['-c', harness], { ...baseEnv, CHROME_GROUP: '', TEST_CMD: 'chrome_group' });
    expect(grpDefault.code).toBe(0);
    expect(grpDefault.out).toBe('rsbot');
    const grpOverride = run(['-c', harness], { ...baseEnv, CHROME_GROUP: 'rsgame', TEST_CMD: 'chrome_group' });
    expect(grpOverride.code).toBe(0);
    expect(grpOverride.out).toBe('rsgame');

    // install_chrome succeeds cleanly and writes profile + server.env + .profile entry.
    const ok = run(['-c', harness], { ...baseEnv, CHROME_GROUP: 'rsbot', TEST_CMD: 'install_chrome' });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('chrome done');
    expect(readFileSync(p('app/server.env'), 'utf8')).toContain(`RS_CHROME_PATH=${p('chrome')}/`);
    expect(existsSync(p('apparmor/rsbot-chrome-for-testing'))).toBe(true);

    // Without CHROME_GROUP, chrome_group and install_chrome look at GAMELINK_ENV only: the trace
    // names the temporary path and no path of the host's /etc/rs-gamelink.
    const traced = run(['-x', '-c', harness], { ...baseEnv, CHROME_GROUP: '', TEST_CMD: 'install_chrome' });
    expect(traced.code).toBe(0);
    expect(traced.out).toContain(`'[' -e ${p('no-gamelink.env')} ']'`);
    expect(traced.out).not.toContain('/etc/rs-gamelink');

    // check_protected rejects writable parent path and symlinks inside CHROME_ROOT.
    const writable = run(['-c', harness], {
      ...baseEnv, CHROME_GROUP: 'rsbot', WRITABLE_PATH: p('chrome'),
      TEST_CMD: 'check_protected "$CHROME_ROOT/$CHROME_VERSION/chrome-linux64/chrome" rsbot',
    });
    expect(writable.code).toBe(1);
    expect(writable.out).toContain('writable by rsbot');

    expect(run(['-c', `ln -s /etc/passwd "${p('chrome')}/sym"`], {}).code).toBe(0);
    const symLoose = run(['-c', harness], {
      ...baseEnv, CHROME_GROUP: 'rsbot',
      TEST_CMD: 'check_protected "$CHROME_ROOT/$CHROME_VERSION/chrome-linux64/chrome" rsbot',
    });
    expect(symLoose.code).toBe(1);
    expect(symLoose.out).toContain('symbolic link');
    rmSync(p('chrome/sym'));

    // Symlink in downloaded chrome zip is rejected before moving into CHROME_ROOT.
    rmSync(p('chrome'), { recursive: true, force: true });
    const zipSym = run(['-c', harness], { ...baseEnv, CHROME_GROUP: 'rsbot', ZIP_SYMLINK: '1', TEST_CMD: 'install_chrome' });
    expect(zipSym.code).toBe(1);
    expect(zipSym.out).toContain('the archive holds a symbolic link');

    // Split mode: GAMELINK_ENV exists, so the Chrome group is rsgame, and install_chrome rewrites
    // RS_CHROME_PATH in that file only, keeping its other lines and leaving no temporary file.
    mkdirSync(p('etc-gamelink'));
    writeFileSync(p('etc-gamelink/gamelink.env'), 'RS_SERVER_HOST=game.example.org\nexport RS_CHROME_PATH=/old/chrome\nRS_CHROME_PATH=/older/chrome\n');
    const split = { ...baseEnv, CHROME_GROUP: '', GAMELINK_ENV: p('etc-gamelink/gamelink.env') };
    const grpSplit = run(['-c', harness], { ...split, TEST_CMD: 'chrome_group' });
    expect(grpSplit.code).toBe(0);
    expect(grpSplit.out).toBe('rsgame');
    const splitInstall = run(['-c', harness], { ...split, TEST_CMD: 'install_chrome' });
    expect(splitInstall.code).toBe(0);
    expect(splitInstall.out).toContain(`updated RS_CHROME_PATH in ${p('etc-gamelink/gamelink.env')}`);
    const chromeBin = readFileSync(p('app/server.env'), 'utf8').trim().slice('RS_CHROME_PATH='.length);
    expect(chromeBin.startsWith(`${p('chrome')}/`)).toBe(true);
    expect(readFileSync(p('etc-gamelink/gamelink.env'), 'utf8')).toBe(`RS_SERVER_HOST=game.example.org\nRS_CHROME_PATH=${chromeBin}\n`);
    expect((lstatSync(p('etc-gamelink/gamelink.env')).mode & 0o777).toString(8)).toBe('640');
    expect(run(['-c', `ls -A "${p('etc-gamelink')}"`], {}).out).toBe('gamelink.env\n');
  });
}, 30_000);

// --- Backup, restore, firewall and unit tests below share these helpers. ---

const stubPath = (p: (n: string) => string) => `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`;

// Stand-ins that server-backup.sh needs to run as "root" on a temporary app directory.
function backupStubs(p: (n: string) => string) {
  mkdirSync(p('bin'));
  stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
  stub(p, 'stat', 'case "$1 $2" in "-c %U") echo rsbot ;; "-c %s") wc -c < "$3" | tr -d " " ;; *) exit 1 ;; esac');
  stub(p, 'chown', 'exit 0');
  stub(p, 'runuser', 'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done; shift; exec "$@"');
}

function newestArchive(dir: string) {
  return run(['-c', 'ls -1 bk/rs-discord-bot-*.tar.gz | sort | tail -n 1'], {}, dir).out.trim();
}

// runuser stand-in: logs its arguments to RUNUSER_LOG, then runs the command after "--" as the
// test user, with RUNUSER_AS set to the -u user. chown does nothing, so it works without root.
function runuserLogStub(p: (n: string) => string) {
  stub(p, 'runuser', [
    'echo "$*" >>"$RUNUSER_LOG"',
    'as=""',
    'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do [ "$1" = -u ] && as="$2"; shift; done; shift',
    'RUNUSER_AS="$as" exec "$@"',
  ].join('\n'));
  stub(p, 'chown', 'exit 0');
}

test.skipIf(!bash)('restore test runs sqlite3 only as nobody, on a copy of the archived database', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    runuserLogStub(p);
    // Answers like sqlite3, but only when runuser started it as nobody.
    stub(p, 'sqlite3', [
      '[ "${RUNUSER_AS:-}" = nobody ] || { echo "sqlite3 ran as the caller" >&2; exit 1; }',
      'echo "$PWD $*" >>"$SQLITE_LOG"',
      'case "$*" in *integrity_check*) echo ok ;; *sqlite_master*) echo 1 ;; esac',
    ].join('\n'));
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    writeFileSync(p('stage/data/bot.sqlite'), 'SQLite format 3\0');
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    expect(run(['-c', `tar -czf bk/${backupName()} -C stage secrets data`], {}, dir).code).toBe(0);
    const r = run([script('server-restore-test.sh')], {
      PATH: stubPath(p), BACKUP_DIR: 'bk', TMPDIR: 't', BUN: '/nonexistent-bun', GAMELINK_ETC: 'no-gamelink-etc',
      RUNUSER_LOG: p('runuser.log'), SQLITE_LOG: p('sqlite.log'),
    }, dir);
    expect(r.out).toContain('integrity_check ok, 1 tables');
    expect(r.code).toBe(0);
    const runuser = readFileSync(p('runuser.log'), 'utf8');
    expect(runuser).toContain("-u nobody -- sqlite3 -readonly ./check.sqlite PRAGMA integrity_check;");
    expect(runuser).toContain("-u nobody -- sqlite3 -readonly ./check.sqlite SELECT count(*) FROM sqlite_master WHERE type = 'table';");
    // sqlite3 ran in the private copy directory, not in the extracted archive.
    for (const line of readFileSync(p('sqlite.log'), 'utf8').trim().split('\n')) expect(line).toMatch(/\/rs-restore-db\.[^/ ]+ -readonly \.\/check\.sqlite /);
    expect(run(['-c', 'ls -A t'], {}, dir).out.trim()).toBe('');
  });
}, 30_000);

test.skipIf(!bash)('restore test uses bun:sqlite as nobody when SQLITE3 names no binary, even with sqlite3 on PATH', () => {
  withDir((p, dir) => {
    mkdirSync(p('bin'));
    stub(p, 'id', '[ "$1" = -u ] && echo 0; exit 0');
    runuserLogStub(p);
    stub(p, 'sqlite3', 'echo "sqlite3 must not run" >&2; exit 1');
    mkdirSync(p('stage/secrets'), { recursive: true });
    mkdirSync(p('stage/data'));
    writeFileSync(p('stage/secrets/bot.env'), 'X=1\n');
    const db = new Database(join(dir, 'stage', 'data', 'bot.sqlite'));
    db.run('CREATE TABLE t (a INTEGER)');
    db.close();
    mkdirSync(p('bk'));
    mkdirSync(p('t'));
    expect(run(['-c', `tar -czf bk/${backupName()} -C stage secrets data`], {}, dir).code).toBe(0);
    const r = run([script('server-restore-test.sh')], {
      PATH: stubPath(p), BACKUP_DIR: 'bk', TMPDIR: 't', BUN: fwd(process.execPath), GAMELINK_ETC: 'no-gamelink-etc',
      SQLITE3: 'nonexistent-sqlite3', RUNUSER_LOG: p('runuser.log'),
    }, dir);
    expect(r.out).not.toContain('sqlite3 must not run');
    expect(r.out).toContain('integrity_check ok, 1 tables');
    expect(r.code).toBe(0);
    expect(readFileSync(p('runuser.log'), 'utf8')).toContain(`-u nobody -- ${fwd(process.execPath)} `);
  });
}, 30_000);

test.skipIf(!bash)('restore-gamelink-etc puts every file of a multi-guild split backup back into /etc/rs-gamelink with its owner and mode', () => {
  withDir((p, dir) => {
    backupStubs(p);
    // Logs "owner:group mode target" for each install call, then does the copy without chown.
    stub(p, 'install', [
      'dir=0; owner=""; group=""; mode=""; args=()',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    -d) dir=1; shift ;;',
      '    -o) owner="$2"; shift 2 ;;',
      '    -g) group="$2"; shift 2 ;;',
      '    -m) mode="$2"; shift 2 ;;',
      '    *) args+=("$1"); shift ;;',
      '  esac',
      'done',
      'last="${args[${#args[@]}-1]}"',
      'echo "$owner:$group $mode $last" >>"$INSTALL_LOG"',
      'if [ "$dir" -eq 1 ]; then mkdir -p "$last"; else cp "${args[0]}" "$last"; fi',
      'chmod "$mode" "$last"',
    ].join('\n'));
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/data'));
    mkdirSync(p('gl-etc'));
    mkdirSync(p('bk'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');
    const etc: Record<string, string> = {
      'account.env': 'RS_ACCOUNT=a\n',
      token: 'tok\n',
      'gamelink.env': 'RS_SERVER_HOST=game.example.org\n',
      'guilds.json': '[{"name":"alpha"}]\n',
      'alpha.env': 'GAMELINK_GUILD=alpha\n',
      // A file the operator added: no known gamelink name, so it comes back root-only, with a warning.
      'notes.txt': 'moved the box user on Monday\n',
    };
    for (const [name, body] of Object.entries(etc)) writeFileSync(p(`gl-etc/${name}`), body);

    const backup = run([script('server-backup.sh')], {
      PATH: stubPath(p), APP_DIR: 'app', BACKUP_DIR: 'bk', GAMELINK_ETC: 'gl-etc',
      SQLITE3: 'nonexistent-sqlite3', BUN: fwd(process.execPath),
    }, dir);
    expect(backup.code).toBe(0);
    mkdirSync(p('restore'));
    expect(run(['-c', `tar -xzf "${newestArchive(dir)}" -C restore`], {}, dir).code).toBe(0);

    const r = run([script('server-backup.sh'), 'restore-gamelink-etc', 'restore'], {
      PATH: stubPath(p), GAMELINK_ETC: 'new-etc', INSTALL_LOG: p('install.log'),
    }, dir);
    expect(r.code).toBe(0);
    for (const [name, body] of Object.entries(etc)) expect(readFileSync(p(`new-etc/${name}`), 'utf8')).toBe(body);
    const log = readFileSync(p('install.log'), 'utf8').split('\n');
    for (const want of [
      'root:rsgate 750 new-etc',
      'rsgame:rsgame 600 new-etc/account.env',
      'root:rsgate 640 new-etc/token',
      'root:rsgate 640 new-etc/guilds.json',
      'root:rsgame 640 new-etc/gamelink.env',
      'root:rsgame 640 new-etc/alpha.env',
      'root:root 600 new-etc/notes.txt',
    ]) expect(log).toContain(want);
    expect(r.out).toContain('rs-backup: warning: notes.txt is not a known gamelink file; set its owner by hand');
    expect(r.out).toContain('rs-backup: restored new-etc/notes.txt (root:root 600)');
    // The extracted copy stays for the operator to remove; nothing is restored from a link.
    expect(existsSync(p('restore/rs-gamelink-etc/token'))).toBe(true);
    expect(run(['-c', 'ln -s /etc/passwd restore/rs-gamelink-etc/evil.env'], {}, dir).code).toBe(0);
    const linked = run([script('server-backup.sh'), 'restore-gamelink-etc', 'restore'], {
      PATH: stubPath(p), GAMELINK_ETC: 'new-etc', INSTALL_LOG: p('install.log'),
    }, dir);
    expect(linked.code).toBe(0);
    expect(linked.out).toContain('evil.env is not a regular file; not restored');
    expect(existsSync(p('new-etc/evil.env'))).toBe(false);
  });
}, 30_000);

const unitFile = (name: string) => readFileSync(new URL(`../../deploy/systemd/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const unitValue = (unit: string, key: string) => unit.split('\n').find(l => l.startsWith(`${key}=`))?.slice(key.length + 1) ?? '';

test.skipIf(!bash)('at a boot with DNS down, rsgame-egress keeps the game user to DNS and fills in the game rules once DNS answers', () => {
  withDir(p => {
    firewallStubs(p);
    // getent answers nothing for the first two lookup rounds (IPv4 and IPv6 each), then the game host.
    stub(p, 'getent', 'n=$(( $(cat "$GETENT_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$GETENT_COUNT"; [ "$n" -le 4 ] || printf "%s" "$GETENT_OUT"');
    stub(p, 'sleep', 'echo "sleep $*" >>"$LOG"');
    const unit = unitFile('rsgame-egress.service');
    const exec = unitValue(unit, 'ExecStart').split(' ');
    expect(exec[0]).toBe('/usr/local/sbin/rs-server-firewall');
    const wait = Number(exec[exec.indexOf('--wait') + 1]);
    expect(wait).toBeGreaterThan(0);
    // The start may take the whole wait, so systemd must not time it out first.
    expect(Number(/^(\d+)min$/.exec(unitValue(unit, 'TimeoutStartSec'))?.[1]) * 60).toBeGreaterThan(wait);

    const boot = run([script('server-firewall.sh'), ...exec.slice(1)], fwEnv(p, { GETENT_COUNT: p('getent.count') }));
    expect(boot.code).toBe(0);
    expect(boot.out).toContain('does not resolve; rsgame gets DNS only (fail closed)');
    const log = readFileSync(p('log'), 'utf8');
    const dnsOnly = log.indexOf('== iptables-restore');
    const full = log.indexOf('-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443 -j ACCEPT');
    // DNS-only rules and the jump are in place before the first wait, the game rules come after.
    expect(dnsOnly).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('iptables -w -I OUTPUT 1 -m owner --uid-owner rsgame -j RSGAME-EGRESS\n')).toBeLessThan(log.indexOf('sleep '));
    expect(log.slice(dnsOnly, log.indexOf('sleep '))).not.toContain('--dports');
    expect(full).toBeGreaterThan(log.indexOf('sleep '));
    expect(log.match(/^sleep /gm)?.length).toBe(2);

    // DNS never answers: the rules stay DNS only and the unit fails, so OnFailure= alerts.
    writeFileSync(p('log'), '');
    const down = run([script('server-firewall.sh'), 'game-egress-refresh', '--wait', '45'], fwEnv(p, { GETENT_COUNT: p('getent.count'), GETENT_OUT: '', GAME_DNS_RETRY_SEC: '15' }));
    expect(down.code).toBe(1);
    const downLog = readFileSync(p('log'), 'utf8');
    expect(downLog.match(/^sleep 15$/gm)?.length).toBe(3);
    expect(downLog).not.toContain('--dports');

    // Without --wait (the hourly reload), a refresh does not wait.
    writeFileSync(p('log'), '');
    const reload = run([script('server-firewall.sh'), 'game-egress-refresh'], fwEnv(p, { GETENT_OUT: '', GETENT_COUNT: p('getent.count') }));
    expect(reload.code).toBe(1);
    expect(readFileSync(p('log'), 'utf8')).not.toContain('sleep');
  });
}, 30_000);

test.skipIf(!bash)('at a boot with slow DNS the wait for the game host ends by the clock, and a resolver that comes up during the wait gets DNS rules', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'sleep', 'echo "sleep $*" >>"$LOG"');
    // The start of rsgame-egress.service: the wait plus one more round of lookups fits in TimeoutStartSec.
    const unit = unitFile('rsgame-egress.service');
    const exec = unitValue(unit, 'ExecStart').split(' ');
    const wait = Number(exec[exec.indexOf('--wait') + 1]);
    expect(Number(/^(\d+)min$/.exec(unitValue(unit, 'TimeoutStartSec'))?.[1]) * 60).toBeGreaterThanOrEqual(wait + 120);

    // Each lookup takes a second of wall time and gets no answer. Two lookups (IPv4 and IPv6) already
    // take the whole wait of 2 s, so the start does not make the 2 tries that GAME_DNS_RETRY_SEC=1 allows.
    const realSleep = Bun.which('sleep') ?? '/bin/sleep';
    stub(p, 'getent', `${JSON.stringify(realSleep)} 1`);
    const slow = run([script('server-firewall.sh'), 'game-egress-refresh', '--wait', '2'], fwEnv(p, { GAME_DNS_RETRY_SEC: '1' }));
    expect(slow.code).toBe(1);
    expect(slow.out).toContain('does not resolve; rsgame gets DNS only (fail closed)');
    expect((readFileSync(p('log'), 'utf8').match(/^sleep /gm) ?? []).length).toBe(0);

    // The network comes up during the wait: DHCP writes a new resolver, then the game host resolves.
    // The game rules that follow the wait allow DNS to the resolvers of that moment.
    writeFileSync(p('log'), '');
    stub(p, 'getent', [
      'n=$(( $(cat "$GETENT_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$GETENT_COUNT"',
      '[ "$n" -le 2 ] && exit 0',
      'printf "nameserver 10.0.0.9\\n" >"$RESOLV_CONF"',
      'printf "%s" "$GETENT_OUT"',
    ].join('\n'));
    const late = run([script('server-firewall.sh'), 'game-egress-refresh', '--wait', '600'], fwEnv(p, { GETENT_COUNT: p('getent.count') }));
    expect(late.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    const rules = log.slice(log.lastIndexOf('== iptables-restore'));
    expect(rules).toContain('-A RSGAME-EGRESS -d 10.0.0.9/32 -p udp --dport 53 -j ACCEPT');
    expect(rules).toContain('-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443 -j ACCEPT');
    expect(rules).not.toContain('127.0.0.53');
  });
}, 30_000);

const repoFile = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

type Workflow = {
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs?: Record<string, { steps?: Array<{ uses?: string; run?: string; with?: Record<string, unknown> }> }>;
};

test('Dependabot updates bun.lock, keeps puppeteer pinned, and a weekly read-only audit runs without a push', () => {
  const dependabot = Bun.YAML.parse(repoFile('.github/dependabot.yml')) as { updates: Array<{ 'package-ecosystem': string; ignore?: Array<{ 'dependency-name': string }> }> };
  const ecosystems = dependabot.updates.map(u => u['package-ecosystem']);
  expect(ecosystems).toContain('bun');
  expect(ecosystems).not.toContain('npm');
  const bun = dependabot.updates.find(u => u['package-ecosystem'] === 'bun')!;
  expect(bun.ignore?.map(i => i['dependency-name'])).toEqual(['puppeteer', 'puppeteer-core']);

  const ci = Bun.YAML.parse(repoFile('.github/workflows/ci.yml')) as Workflow;
  const ciBun = ci.jobs!.check!.steps!.find(s => s.uses?.startsWith('oven-sh/setup-bun@'))!;
  const audit = Bun.YAML.parse(repoFile('.github/workflows/audit.yml')) as Workflow;
  expect(Object.keys(audit.on ?? {}).sort()).toEqual(['schedule', 'workflow_dispatch']);
  // Weekly: one cron entry with one minute and one hour, every day of the month and every month, and
  // one day of the week.
  const weekly = /^([0-9]|[1-5][0-9]) ([0-9]|1[0-9]|2[0-3]) \* \* ([0-6]|SUN|MON|TUE|WED|THU|FRI|SAT)$/;
  for (const notWeekly of ['* * * * *', '17 6 * * *', '17 6 * * 1-5', '17 6 * * 1,4', '*/15 6 * * 1', '17 */6 * * 1', '17 6 1 * 1', '17 6 * 1 1']) {
    expect(notWeekly).not.toMatch(weekly);
  }
  const schedule = audit.on?.schedule as Array<{ cron?: unknown }> | undefined;
  expect(schedule?.length).toBe(1);
  expect(schedule?.[0]?.cron).toMatch(weekly);
  expect(audit.permissions).toEqual({ contents: 'read' });
  const steps = Object.values(audit.jobs ?? {}).flatMap(j => j.steps ?? []);
  const auditBun = steps.find(s => s.uses?.startsWith('oven-sh/setup-bun@'))!;
  expect(auditBun.uses).toBe(ciBun.uses);
  expect(auditBun.with?.['bun-version']).toBe(ciBun.with?.['bun-version']);
  expect(steps.map(s => s.run)).toContain('bun audit --audit-level=high');
  // Actions stay SHA-pinned, as in ci.yml.
  for (const s of steps) if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
});

test('Dependabot proposes a new version of a package or an action only 7 days after its release', () => {
  const { updates } = Bun.YAML.parse(repoFile('.github/dependabot.yml')) as { updates: Array<{ 'package-ecosystem': string; cooldown?: unknown }> };
  expect(updates.map(u => [u['package-ecosystem'], u.cooldown])).toEqual([['github-actions', { 'default-days': 7 }], ['bun', { 'default-days': 7 }]]);
});

// The merge job reads GitHub through gh and jq. gh is a stand-in that answers from files.
test.skipIf(!bash || !Bun.which('jq'))('merge-dependabot.yml merges a minor or patch update, and leaves a change of the major version for a person', () => {
  const workflow = Bun.YAML.parse(repoFile('.github/workflows/merge-dependabot.yml')) as Workflow;
  const step = workflow.jobs!.merge!.steps![0]!.run!;
  withDir(p => {
    mkdirSync(p('bin'));
    stub(p, 'gh', [
      'expr=.; method=GET; url=""; shift',
      'while [ $# -gt 0 ]; do case "$1" in',
      '  --jq) expr="$2"; shift 2 ;; --method) method="$2"; shift 2 ;; -f) shift 2 ;; --paginate) shift ;; *) url="$1"; shift ;;',
      'esac; done',
      'case "$method $url" in',
      `  "PUT repos/owner/repo/pulls/46/merge") echo merged >>"$GH_DIR/log"; echo '{"merged":true}'; exit 0 ;;`,
      '  "GET repos/owner/repo/pulls/46") file=pr ;;',
      '  "GET repos/owner/repo/commits/headsha") file=commit ;;',
      '  "GET repos/owner/repo/actions/runs/7/jobs?per_page=100") file=jobs ;;',
      '  *) echo "unexpected: $method $url" >&2; exit 1 ;;',
      'esac',
      'jq -r "$expr" "$GH_DIR/$file.json"',
    ].join('\n'));
    const json = (name: string, value: unknown) => writeFileSync(p(`${name}.json`), JSON.stringify(value));
    json('event', { workflow_run: { id: 7, path: '.github/workflows/ci.yml', head_sha: 'headsha', pull_requests: [{ number: 46, base: { sha: 'basesha' } }] } });
    json('pr', {
      user: { login: 'dependabot[bot]', type: 'Bot' }, state: 'open', draft: false, mergeable: true, mergeable_state: 'clean',
      base: { ref: 'main', sha: 'basesha' }, head: { ref: 'dependabot/bun/a-1.23.0', sha: 'headsha', repo: { full_name: 'owner/repo' } },
    });
    json('jobs', { jobs: ['check', 'windows', 'browser-tests'].map(name => ({ name, conclusion: 'success' })) });
    /** Runs the step on a commit of Dependabot with these packages, and tells whether it merged. */
    const merge = (...types: (string | null)[]) => {
      const list = types.map((t, i) => `- dependency-name: package-${i}\n  dependency-version: 2.0.0\n  dependency-type: direct:production${t ? `\n  update-type: ${t}` : ''}`);
      json('commit', { commit: { message: `Bump package-0 from 1.0.0 to 2.0.0\n\nBumps package-0.\n\n---\nupdated-dependencies:\n${list.join('\n')}\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>` } });
      rmSync(p('log'), { force: true });
      const r = run(['-c', step], { PATH: stubPath(p), GH_DIR: p('.'), GITHUB_EVENT_PATH: p('event.json'), GITHUB_REPOSITORY: 'owner/repo' });
      return { code: r.code, merged: existsSync(p('log')), waits: r.out.includes('A person reviews and merges it.') };
    };
    const [major, minor, patch] = ['major', 'minor', 'patch'].map(t => `version-update:semver-${t}`) as [string, string, string];
    expect(merge(minor)).toEqual({ code: 0, merged: true, waits: false });
    expect(merge(patch, minor)).toEqual({ code: 0, merged: true, waits: false });
    // A waiting pull request is no failed run.
    expect(merge(major)).toEqual({ code: 0, merged: false, waits: true });
    expect(merge(patch, major)).toEqual({ code: 0, merged: false, waits: true });
    expect(merge(null)).toEqual({ code: 0, merged: false, waits: true });
    expect(merge()).toEqual({ code: 0, merged: false, waits: true });
  });
}, 30_000);

test('the backup header says, as the script does, that bot.sqlite needs sqlite3 or bun and only other databases fall back to a plain copy', () => {
  const text = repoFile('scripts/server-backup.sh');
  const header = text.slice(0, text.indexOf('# Environment overrides:')).replace(/\n# */g, ' ');
  // The script dies for bot.sqlite ('cannot back up ... consistently', tested with the backup above).
  expect(header).toContain('A bot.sqlite (the database of the bot) needs sqlite3 or bun');
  expect(header).toContain('Any other database then falls back to a plain file copy');
  expect(header).not.toContain('If neither sqlite3 nor bun is available, the script keeps a plain file copy');
});

test.skipIf(!bash)('without sqlite3 and bun, the backup keeps a plain copy of a database other than bot.sqlite and its warning names both tools', () => {
  withDir((p, dir) => {
    backupStubs(p);
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('app/data/alpha'), { recursive: true });
    mkdirSync(p('bk'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');
    writeFileSync(p('app/data/alpha/notes.sqlite'), 'SQLite format 3\0plain');
    const r = run([script('server-backup.sh')], {
      PATH: stubPath(p), APP_DIR: 'app', BACKUP_DIR: 'bk', GAMELINK_ETC: 'no-gamelink-etc',
      SQLITE3: 'nonexistent-sqlite3', BUN: '/nonexistent-bun',
    }, dir);
    expect(r.out).toContain('rs-backup: warning: neither sqlite3 nor /nonexistent-bun is available; data/alpha/notes.sqlite is a plain copy and can be inconsistent\n');
    expect(r.code).toBe(0);
    mkdirSync(p('restore'));
    expect(run(['-c', `tar -xzf "${newestArchive(dir)}" -C restore`], {}, dir).code).toBe(0);
    expect(readFileSync(p('restore/data/alpha/notes.sqlite'), 'utf8')).toBe('SQLite format 3\0plain');
  });
}, 30_000);

test.skipIf(!bash)('firewall apply allows the port that sshd listens on, and changes nothing when no SSH port to allow is listening', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'ufw', 'echo "ufw $*" >>"$LOG"');
    stub(p, 'sshd', '[ "$1" = -T ] && printf "port %s\\nlistenaddress 0.0.0.0:%s\\n" "$SSHD_PORT" "$SSHD_PORT"');
    stub(p, 'ss', 'for port in $LISTEN_PORTS; do printf "LISTEN 0 128 0.0.0.0:%s 0.0.0.0:*\\nLISTEN 0 128 [::]:%s [::]:*\\n" "$port" "$port"; done');
    const env = (extra: Record<string, string>) => fwEnv(p, { BOX_USERS: 'rsbox', SSH_PORT: '', ...extra });

    const moved = run([script('server-firewall.sh'), 'apply'], env({ SSHD_PORT: '2222', LISTEN_PORTS: '53 2222' }));
    expect(moved.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    expect(log).toContain('ufw allow 2222/tcp\n');
    expect(log).not.toContain('OpenSSH');
    expect(log.indexOf('ufw allow 2222/tcp')).toBeLessThan(log.indexOf('ufw --force enable'));

    // sshd -T says 22, but only 2222 listens (a socket drop-in): ufw is left as it is.
    writeFileSync(p('log'), '');
    const lockout = run([script('server-firewall.sh'), 'apply'], env({ SSHD_PORT: '22', LISTEN_PORTS: '2222' }));
    expect(lockout.code).toBe(1);
    expect(lockout.out).toContain('no SSH port to allow (22) is listening');
    expect(existsSync(p('log')) ? readFileSync(p('log'), 'utf8') : '').not.toContain('ufw ');

    // SSH_PORT names the port when sshd -T cannot.
    writeFileSync(p('log'), '');
    const named = run([script('server-firewall.sh'), 'apply'], env({ SSH_PORT: '2222', SSHD_PORT: '22', LISTEN_PORTS: '2222' }));
    expect(named.code).toBe(0);
    expect(readFileSync(p('log'), 'utf8')).toContain('ufw allow 2222/tcp\n');
    const bad = run([script('server-firewall.sh'), 'apply'], env({ SSH_PORT: '22;x', LISTEN_PORTS: '22' }));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('SSH_PORT');
  });
}, 30_000);

test.skipIf(!bash)('firewall apply refuses an SSH port with a leading zero by name, before it looks at what listens and before ufw changes', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'ufw', 'echo "ufw $*" >>"$LOG"');
    stub(p, 'ss', 'printf "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\\n"');
    // 022 alone listens nowhere ss can show; 22,02222 has a listening port and would reach ufw.
    for (const [ssh, bad] of [['022', '022'], ['22,02222', '02222']] as const) {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), 'apply', '7790'], fwEnv(p, { BOX_USERS: 'rsbox', BOX_PORT_MAP: '', SSH_PORT: ssh }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(`SSH_PORT (or the port of sshd -T) must have no leading zero (iptables reads a number with a leading zero as octal), not '${bad}'`);
      expect(r.out).not.toContain('is listening');
      expect(readFileSync(p('log'), 'utf8')).not.toContain('ufw ');
    }
  });
}, 30_000);

test('rsbox-egress.service sends every port and box user change to a drop-in, never to an inline edit', () => {
  const unit = unitFile('rsbox-egress.service');
  const comments = unit.split('\n').filter(l => l.startsWith('#')).join('\n');
  // deploy-check reports an edited unit as DRIFT, and a reinstall silently undoes the edit.
  expect(comments).not.toMatch(/change the port below|edit (this|the) unit/i);
  const header = unit.slice(0, unit.indexOf('\n[Unit]'));
  expect(header).toContain('sudo systemctl edit rsbox-egress.service');
  expect(unitValue(unit, 'ExecStart')).toBe('/usr/local/sbin/rs-server-firewall egress ${PROXY_PORTS}');
});

test('the rsbox-egress.service header quotes the whole reload command of the ufw drop-in that the guide installs with it', () => {
  const unit = unitFile('rsbox-egress.service');
  const header = unit.slice(0, unit.indexOf('\n[Unit]')).replace(/\n# */g, ' ');
  // ufw-rs-egress.conf reloads both egress units when ufw.service starts or restarts (ExecStartPost=, which
  // a reload of ufw.service does not run); the guide installs it in the same step as this unit, so it is
  // no optional extra.
  const reload = unitValue(unitFile('ufw-rs-egress.conf'), 'ExecStartPost').replace(/^-\/usr\/bin\//, '');
  expect(reload).toBe('systemctl reload --no-block rsbox-egress.service rsgame-egress.service');
  expect(header).toMatch(/\bthe ufw\.service drop-in ufw-rs-egress\.conf \([^)]*\bstep 3\b[^)]*\) also runs /);
  expect(header).toContain(`also runs ${reload} when ufw.service starts or restarts`);
  expect(header).not.toMatch(/optional ufw/i);
});

test.skipIf(!bash)('game egress accepts a game host the way loadConfig does: trailing dots and upper case are normalised', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'getent', 'echo "getent $*" >>"$LOG"; printf "%s" "$GETENT_OUT"');
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=Game.Example.org.\n');
    writeFileSync(p('account.env'), 'RS_SERVER_HOST=game.example.org\n');
    const r = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { GAMELINK_ACCOUNT_ENV: p('account.env'), GAMELINK_ETC: p('no-gl-etc') }));
    expect(r.out).not.toContain('not a host name');
    expect(r.code).toBe(0);
    const log = readFileSync(p('log'), 'utf8');
    // One host after normalisation, looked up once per family.
    expect(log.match(/^getent ahosts game\.example\.org$/gm)?.length).toBe(2);
    expect(log).toContain('-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443 -j ACCEPT');

    const env = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { RS_SERVER_HOST: 'GAME.example.org..' }));
    expect(env.code).toBe(0);
    expect(env.out).toContain('game.example.org [');
    const bad = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { RS_SERVER_HOST: 'x;rm -rf.' }));
    expect(bad.code).toBe(1);
    expect(bad.out).toContain('not a host name: RS_SERVER_HOST in the environment');
    expect(bad.out).not.toContain('rm -rf');

    // A bad value from a file: the error names the file, not the value.
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=game_x.example.org\n');
    const badFile = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { GAMELINK_ACCOUNT_ENV: p('account.env'), GAMELINK_ETC: p('no-gl-etc') }));
    expect(badFile.code).toBe(1);
    expect(badFile.out).toContain(`not a host name: RS_SERVER_HOST in ${p('gamelink.env')}`);
    expect(badFile.out).not.toContain('game_x');
  });
}, 30_000);

// The locales the firewall tests run under: C, and each of C.UTF-8, en_US.UTF-8 and tr_TR.UTF-8 that
// this machine has. A locale counts when bash can switch to it: bash warns on stderr when it cannot.
function firewallLocales() {
  const usable = (l: string) => Bun.spawnSync([bash!, '-c', 'LC_ALL=$1; :', '_', l]).stderr.toString() === '';
  return ['C', ...['C.UTF-8', 'en_US.UTF-8', 'tr_TR.UTF-8'].filter(usable)];
}

test.skipIf(!bash)('loadConfig and the game egress accept and refuse the same game hosts, so every host the bot and gamelink accept gets rules', () => {
  const long = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.org`;
  expect(long.length).toBe(253);
  const hosts: [string, 'accept' | 'refuse'][] = [
    ['game.example.org', 'accept'],
    ['GAME.Example.org.', 'accept'],
    [' game.example.org ', 'accept'],
    ['game_x.example.org', 'refuse'],
    ['[2001:db8::1]', 'refuse'],
    ['127.0.0.1', 'accept'],
    ['localhost', 'accept'],
    [long, 'accept'],
    ['-bad.example.org', 'refuse'],
    // A no-break space is not [[:space:]] to bash in any glibc locale, so the firewall keeps it.
    ['\u00a0game.example.org', 'refuse'],
    ['game.example.org\u00a0', 'refuse'],
    // An em space is [[:space:]] to bash in a UTF-8 locale, but not to loadConfig.
    ['\u2003game.example.org', 'refuse'],
    // The Kelvin sign lowercases to an ASCII k in a UTF-8 locale; loadConfig checks the host first.
    ['game.example.or\u212a', 'refuse'],
    ['GAME.EXAMPLE.ORG', 'accept'],
    // An upper-case I, which a tr_TR lower case would turn into a dotless i.
    ['GAMING.EXAMPLE.ORG', 'accept'],
  ];
  // The firewall runs under LC_ALL=C and each of C.UTF-8, en_US.UTF-8 and tr_TR.UTF-8 that this
  // machine has. In those, bash's lower case and [[:space:]] reach past ASCII, [A-Za-z] can match the
  // Kelvin sign, and under tr_TR [a-z] leaves out i; the firewall must give the C-locale answer.
  const locales = firewallLocales();
  withDir(p => {
    firewallStubs(p);
    for (const [host, want] of hosts) {
      let config: 'accept' | 'refuse' = 'accept';
      try {
        loadConfig({ RS_ACCOUNT: 'abc123', RS_PASSWORD: 'pw', RS_SERVER_HOST: host });
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        config = 'refuse';
      }
      for (const locale of locales) {
        const r = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { RS_SERVER_HOST: host, LC_ALL: locale }));
        const firewall = r.code === 0 ? 'accept' : 'refuse';
        if (firewall === 'refuse') expect(r.out).toContain('not a host name');
        expect({ host, locale, config, firewall }).toEqual({ host, locale, config: want, firewall: want });
      }
    }
  });
}, 60_000);

test.skipIf(!bash)('box egress and game egress accept a Box user and a game user whose names hold an i in every locale, and refuse a dotless i', () => {
  // systemd hands the system locale (LANG of /etc/locale.conf) to rsbox-egress and rsgame-egress.
  // Under tr_TR [a-z] leaves out i, so rsbox-mining would be refused and the unit would fail; under
  // en_US.UTF-8 [a-z] takes in a dotless i. The firewall must give the C-locale answer in each.
  withDir(p => {
    firewallStubs(p);
    const fw = (args: string[], extra: Record<string, string>) => {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), ...args], fwEnv(p, extra));
      return { ...r, log: readFileSync(p('log'), 'utf8') };
    };
    // Accepted: the run exits 0 and writes the rule. Refused: it exits 1 with the message and writes no rule.
    const accepted = (r: ReturnType<typeof fw>, ...rules: string[]) => r.code === 0 && rules.every(rule => r.log.includes(rule)) ? 'accept' : `code ${r.code}: ${r.out.trim()}`;
    const refused = (r: ReturnType<typeof fw>, msg: string) => r.code === 1 && r.out.includes(msg) && !r.log.includes('iptables-restore') ? 'refuse' : `code ${r.code}: ${r.out.trim()}`;
    const got = firewallLocales().map(locale => ({
      locale,
      boxUser: accepted(fw(['egress', '7790'], { BOX_USERS: 'rsbox-mining', BOX_PORT_MAP: '', LC_ALL: locale }),
        'iptables -w -I OUTPUT 1 -m owner --uid-owner rsbox-mining -j RSBOX-EGRESS\n'),
      boxPortMap: accepted(fw(['egress', '7790-7791'], { BOX_USERS: 'rsbox-mining', BOX_PORT_MAP: 'rsbox-mining:7791,rsbox-guild:7790', LC_ALL: locale }),
        '-A RSBOX-EGRESS -o lo -d 127.0.0.1/32 -p tcp --dport 7790 -m owner --uid-owner rsbox-guild -j ACCEPT\n',
        '-A RSBOX-EGRESS -o lo -d 127.0.0.1/32 -p tcp --dport 7791 -m owner --uid-owner rsbox-mining -j ACCEPT\n'),
      gameUser: accepted(fw(['game-egress'], { GAME_USER: 'rsgaming', LC_ALL: locale }),
        'iptables -w -I OUTPUT 1 -m owner --uid-owner rsgaming -j RSGAME-EGRESS\n'),
      // A dotless i is no ASCII letter: each check refuses it and no rule changes.
      dotlessBoxUser: refused(fw(['egress', '7790'], { BOX_USERS: 'rsbox-\u0131', BOX_PORT_MAP: '', LC_ALL: locale }), 'not a user name'),
      dotlessBoxPortMap: refused(fw(['egress', '7790'], { BOX_USERS: 'rsbox', BOX_PORT_MAP: 'rsbox:7790,rsbox-\u0131:7790', LC_ALL: locale }), 'BOX_PORT_MAP entries must be like'),
      dotlessGameUser: refused(fw(['game-egress'], { GAME_USER: 'rsgame-\u0131', LC_ALL: locale }), 'not a user name'),
    }));
    expect(got).toEqual(got.map(({ locale }) => ({
      locale, boxUser: 'accept', boxPortMap: 'accept', gameUser: 'accept', dotlessBoxUser: 'refuse', dotlessBoxPortMap: 'refuse', dotlessGameUser: 'refuse',
    })));
  });
}, 60_000);

const sh = process.platform !== 'win32' ? Bun.which('sh') : null;

test.skipIf(!bash || !sh)('the egress watch fails, so OnFailure= alerts, when reloading an active egress unit fails, and skips inactive units', () => {
  withDir(p => {
    mkdirSync(p('bin'));
    stub(p, 'systemctl', [
      'echo "$*" >>"$LOG"',
      'case "$1" in',
      '  is-active) case " $ACTIVE " in *" $3 "*) exit 0 ;; esac; exit 3 ;;',
      '  reload) case " $FAIL " in *" $2 "*) exit 1 ;; esac; exit 0 ;;',
      'esac',
      'exit 0',
    ].join('\n'));
    const unit = unitFile('rsbox-egress-watch.service');
    expect(unitValue(unit, 'OnFailure')).toBe('rs-alert@%n.service');
    const body = /^\/bin\/sh -c '([^']*)'$/.exec(unitValue(unit, 'ExecStart'))?.[1];
    expect(body).toBeDefined();
    const watch = (extra: Record<string, string>) => {
      writeFileSync(p('log'), '');
      const r = Bun.spawnSync([sh!, '-c', body!.replaceAll('/usr/bin/systemctl', p('bin/systemctl'))], { env: { ...process.env, LOG: p('log'), ...extra } });
      return { code: r.exitCode, log: readFileSync(p('log'), 'utf8') };
    };

    const failed = watch({ ACTIVE: 'rsbox-egress.service rsgame-egress.service', FAIL: 'rsbox-egress.service' });
    expect(failed.code).not.toBe(0);
    // A failed reload of one unit does not keep the other from being re-asserted.
    expect(failed.log).toContain('reload rsgame-egress.service\n');

    const ok = watch({ ACTIVE: 'rsbox-egress.service rsgame-egress.service', FAIL: '' });
    expect(ok.code).toBe(0);

    const inactive = watch({ ACTIVE: 'rsbox-egress.service', FAIL: 'rsgame-egress.service' });
    expect(inactive.code).toBe(0);
    expect(inactive.log).not.toContain('reload rsgame-egress.service');
    expect(`${failed.log}${ok.log}${inactive.log}`).not.toMatch(/\b(try-)?restart\b/);
  });
}, 30_000);

test.skipIf(!bash)('the firewall tests read no gamelink file of the host: every gamelink path points into the temporary directory', () => {
  withDir(p => {
    firewallStubs(p);
    // The xtrace shows every path that game_host and game_ports test or read.
    const r = run(['-x', script('server-firewall.sh'), 'game-egress'], fwEnv(p));
    expect(r.code).toBe(0);
    expect(r.out).toContain(p('gamelink.env'));
    expect(r.out).not.toContain('/etc/rs-gamelink');
  });
}, 30_000);

test.skipIf(!bash)('with BOX_PORT_MAP each Box user may reach only the Proxy port of its own Guild', () => {
  withDir(p => {
    firewallStubs(p);
    const egress = (ports: string, extra: Record<string, string>) => {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), 'egress', ports], fwEnv(p, extra));
      return { ...r, log: readFileSync(p('log'), 'utf8') };
    };

    const mapped = egress('7790-7791', { BOX_USERS: 'rsbox-a rsbox-b', BOX_PORT_MAP: 'rsbox-a:7790,rsbox-b:7791' });
    expect(mapped.code).toBe(0);
    expect(mapped.log).toContain([
      '== iptables-restore -w --noflush', '*filter', ':RSBOX-EGRESS - [0:0]',
      '-A RSBOX-EGRESS -o lo -d 127.0.0.1/32 -p tcp --dport 7790 -m owner --uid-owner rsbox-a -j ACCEPT',
      '-A RSBOX-EGRESS -o lo -d 127.0.0.1/32 -p tcp --dport 7791 -m owner --uid-owner rsbox-b -j ACCEPT',
      '-A RSBOX-EGRESS -p tcp -j REJECT --reject-with tcp-reset',
      '-A RSBOX-EGRESS -j REJECT --reject-with icmp-port-unreachable', 'COMMIT', '',
    ].join('\n'));
    expect(mapped.log).not.toContain('--dports');
    for (const user of ['rsbox-a', 'rsbox-b']) {
      expect(mapped.log).toContain(`iptables -w -I OUTPUT 1 -m owner --uid-owner ${user} -j RSBOX-EGRESS\n`);
      expect(mapped.log).toContain(`ip6tables -w -I OUTPUT 1 -m owner --uid-owner ${user} -j RSBOX-EGRESS6\n`);
    }
    expect(mapped.out).toContain('rsbox-a may reach only 127.0.0.1 port 7790/tcp');
    expect(mapped.out).not.toContain('cross-guild isolation is off');

    // A map user missing from BOX_USERS still gets its jump.
    const added = egress('7790-7791', { BOX_USERS: 'rsbox-a', BOX_PORT_MAP: 'rsbox-a:7790 rsbox-b:7791' });
    expect(added.code).toBe(0);
    expect(added.log).toContain('iptables -w -I OUTPUT 1 -m owner --uid-owner rsbox-b -j RSBOX-EGRESS\n');

    // Refused before any rule changes: a box user with no port, a port outside PORTS, a bad entry.
    for (const [extra, msg] of [
      [{ BOX_USERS: 'rsbox-a rsbox-c', BOX_PORT_MAP: 'rsbox-a:7790' }, 'box user rsbox-c has no port in BOX_PORT_MAP'],
      [{ BOX_USERS: 'rsbox-a', BOX_PORT_MAP: 'rsbox-a:7799' }, 'port 7799 of rsbox-a is not in PORTS (7790-7791)'],
      [{ BOX_USERS: 'rsbox-a', BOX_PORT_MAP: 'rsbox-a' }, "BOX_PORT_MAP entries must be like rsbox-a:7790, not 'rsbox-a'"],
      [{ BOX_USERS: 'rsbox-a', BOX_PORT_MAP: 'rsbox-a:7790;x' }, 'BOX_PORT_MAP entries must be like'],
    ] as const) {
      const r = egress('7790-7791', extra);
      expect(r.code).toBe(1);
      expect(r.out).toContain(msg);
      expect(r.log).not.toContain('iptables-restore');
    }

    // Without the map, every box user may reach every Proxy port, as before, and the script says so.
    const shared = egress('7790-7791', { BOX_USERS: 'rsbox-a rsbox-b', BOX_PORT_MAP: '' });
    expect(shared.code).toBe(0);
    expect(shared.log).toContain('-A RSBOX-EGRESS -o lo -d 127.0.0.1/32 -p tcp -m multiport --dports 7790:7791 -j ACCEPT\n');
    expect(shared.out).toContain('cross-guild isolation is off');
  });
}, 30_000);

test.skipIf(!bash)('server-backup leaves quarantined Job dirs out of the archive, next to the jobs dirs it already leaves out', () => {
  withDir((p, dir) => {
    backupStubs(p);
    mkdirSync(p('app/secrets'), { recursive: true });
    mkdirSync(p('bk'));
    writeFileSync(p('app/secrets/bot.env'), 'X=1\n');
    // An unremovable scratchDir is renamed aside to <scratchDir>.quarantine-<ts> before it moves inside.
    for (const rel of ['data/jobs/.quarantine-1/job.ts', 'data/jobs.quarantine-2/job.ts', 'data/alpha/jobs.quarantine-3/job.ts', 'data/alpha/notes.md']) {
      mkdirSync(p(`app/${rel}/..`), { recursive: true });
      writeFileSync(p(`app/${rel}`), 'x\n');
    }
    const r = run([script('server-backup.sh')], {
      PATH: stubPath(p), APP_DIR: 'app', BACKUP_DIR: 'bk', GAMELINK_ETC: 'no-gamelink-etc',
      SQLITE3: 'nonexistent-sqlite3', BUN: fwd(process.execPath),
    }, dir);
    expect(r.code).toBe(0);
    const contents = run(['-c', `tar -tzf "${newestArchive(dir)}"`], {}, dir).out;
    expect(contents).toContain('data/alpha/notes.md');
    expect(contents).not.toContain('jobs');
    expect(contents).not.toContain('quarantine');
  });
}, 30_000);

test.skipIf(!bash)('egress refuses a port too large for the shell to compare and changes no rule', () => {
  withDir(p => {
    firewallStubs(p);
    const huge = '99999999999999999999';
    for (const ports of [huge, `7790-${huge}`, `${huge}-7790`, `7790,${huge}`]) {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), 'egress', ports], fwEnv(p, { BOX_USERS: 'rsbox' }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(`port must be from 1 to 65535, not '${huge}'`);
      expect(readFileSync(p('log'), 'utf8')).not.toContain('iptables-restore');
    }
  });
}, 30_000);

test.skipIf(!bash)('a Proxy port or game port with a leading zero, which iptables reads as octal, is refused before any rule changes', () => {
  withDir(p => {
    firewallStubs(p);
    const fw = (args: string[], extra: Record<string, string>) => {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), ...args], fwEnv(p, extra));
      return { ...r, log: readFileSync(p('log'), 'utf8') };
    };

    // iptables reads 0100 as port 64 and refuses 07791; the script refuses both and writes no rule.
    for (const [args, extra, bad] of [
      [['egress', '0100'], { BOX_USERS: 'rsbox' }, '0100'],
      [['egress', '7790-07791'], { BOX_USERS: 'rsbox' }, '07791'],
      [['egress', '7790,0100'], { BOX_USERS: 'rsbox' }, '0100'],
      [['egress', '7790-7791'], { BOX_USERS: 'rsbox-a', BOX_PORT_MAP: 'rsbox-a:07790' }, '07790'],
      [['game-egress'], { GAME_PORTS: '0443,7443' }, '0443'],
    ] as const) {
      const r = fw([...args], extra);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`port must have no leading zero (iptables reads a number with a leading zero as octal), not '${bad}'`);
      expect(r.log).not.toContain('iptables-restore');
    }

    // The bot reads the port of a URL as a decimal number (new URL('wss://h:08443').port is '8443'),
    // so the game rules allow port 8443 for RS_GATEWAY_URL=wss://game.example.org:08443/ws.
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=game.example.org\nRS_GATEWAY_URL=wss://game.example.org:08443/ws\nRS_BOT_PAGE_URL=https://game.example.org:0443/bot\n');
    const url = fw(['game-egress'], {});
    expect(url.code).toBe(0);
    expect(url.log).toContain('-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443,8443 -j ACCEPT\n');

    // More zeros than fit in five digits are still port 8443 to the bot, so the rules allow it too.
    expect(new URL('wss://game.example.org:0008443/ws').port).toBe('8443');
    writeFileSync(p('gamelink.env'), 'RS_SERVER_HOST=game.example.org\nRS_GATEWAY_URL=wss://game.example.org:0008443/ws\n');
    const padded = fw(['game-egress'], {});
    expect(padded.code).toBe(0);
    expect(padded.log).toContain('-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports 443,7443,8443 -j ACCEPT\n');

    // The firewall reads each URL as the bot's URL parser does (new URL), even one that loadConfig refuses,
    // so the two never disagree on a port. A # fragment ends the port as it ends the URL: a port after the #
    // is no port to the parser. loadConfig refuses a fragment in a game URL (D-317) and any text that is not
    // plain scheme://host (D-300); the firewall still reads such a setting as the parser would.
    const plain = 'RS_BOT_PAGE_URL must be a plain URL: a lower-case scheme://host in printable ASCII, with no backslash or space';
    const fragment = 'RS_BOT_PAGE_URL must have no # fragment';
    for (const [page, port, dports, refusal] of [
      ['https://game.example.org:8443#x', '8443', '443,7443,8443', fragment],
      ['https://game.example.org#x:8443', '', '443,7443', fragment],
      // D-297: for https and wss a backslash ends the host as a slash does, and a tab or newline is dropped.
      ['https://game.example.org\\x:9999', '', '443,7443', plain],
      ['https://game.example.org:8443\\bot', '8443', '443,7443,8443', plain],
      ['https://game.example.org:84\t43/bot', '8443', '443,7443,8443', plain],
      // D-300: every / and \ right after the scheme is skipped, and spaces around the URL are dropped.
      ['https://\\game.example.org:8443/bot', '8443', '443,7443,8443', plain],
      ['https:\\\\game.example.org:8443/bot', '8443', '443,7443,8443', plain],
      ['https:///game.example.org:8443/bot', '8443', '443,7443,8443', plain],
      ['https:/game.example.org:8443/bot', '8443', '443,7443,8443', plain],
      ['https://game.example.org:8443 ', '8443', '443,7443,8443', plain],
      // A plain URL with a port, which loadConfig takes.
      ['https://game.example.org:8443/bot', '8443', '443,7443,8443', null],
    ] as const) {
      expect({ page, port: new URL(page).port }).toEqual({ page, port });
      const env = { RS_ACCOUNT: 'abc123', RS_PASSWORD: 'pw', RS_SERVER_HOST: 'game.example.org', RS_BOT_PAGE_URL: page };
      if (refusal === null) expect({ page, port: new URL(loadConfig(env).botPageUrl).port }).toEqual({ page, port });
      else expect(() => loadConfig(env)).toThrow(new ConfigError(refusal));
      for (const [file, extra] of [[`RS_BOT_PAGE_URL=${page}\n`, {}], ['', { RS_BOT_PAGE_URL: page }]] as const) {
        writeFileSync(p('gamelink.env'), `RS_SERVER_HOST=game.example.org\n${file}`);
        const r = fw(['game-egress'], { RS_GATEWAY_URL: '', RS_BOT_PAGE_URL: '', ...extra });
        const rule = r.log.match(/^-A RSGAME-EGRESS -d 203\.0\.113\.5\/32 .*$/m)?.[0];
        expect({ page, file, code: r.code, rule }).toEqual({ page, file, code: 0, rule: `-A RSGAME-EGRESS -d 203.0.113.5/32 -p tcp -m multiport --dports ${dports} -j ACCEPT` });
      }
    }
  });
}, 30_000);

test.skipIf(!bash)('game-egress refuses a game URL with port 0 by its setting name, without the URL, and changes no rule', () => {
  withDir(p => {
    firewallStubs(p);
    // Port 0 (also written 000) is no port a connection can use, so it is a broken setting, not one to leave out.
    for (const [file, extra, msg] of [
      ['RS_GATEWAY_URL=wss://game.example.org:0/ws?t=x\n', {}, `RS_GATEWAY_URL in ${p('gamelink.env')} has port 0`],
      ['', { RS_BOT_PAGE_URL: 'https://game.example.org:000/bot' }, 'RS_BOT_PAGE_URL has port 0'],
      // More zeros than five digits are port 0 to the bot as well (new URL(...).port is '0').
      ['', { RS_GATEWAY_URL: 'wss://game.example.org:0000000/ws' }, 'RS_GATEWAY_URL has port 0'],
    ] as const) {
      writeFileSync(p('gamelink.env'), `RS_SERVER_HOST=game.example.org\n${file}`);
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), 'game-egress'], fwEnv(p, { RS_GATEWAY_URL: '', RS_BOT_PAGE_URL: '', ...extra }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(msg);
      expect(r.out).not.toContain('://');
      expect(readFileSync(p('log'), 'utf8')).not.toContain('iptables-restore');
    }
  });
}, 30_000);

test.skipIf(!bash)('without BOX_PORT_MAP the cross-guild isolation note appears only when more than one Box user or Proxy port is set', () => {
  withDir(p => {
    firewallStubs(p);
    const note = 'cross-guild isolation is off';
    const egress = (ports: string, users: string) => run([script('server-firewall.sh'), 'egress', ports], fwEnv(p, { BOX_USERS: users, BOX_PORT_MAP: '' }));

    // One Box user and one Proxy port (one Guild): there is nothing to isolate, so no note on each reload.
    for (const ports of ['7790', '7790-7790']) {
      const one = egress(ports, 'rsbox');
      expect(one.code).toBe(0);
      expect(one.out).toContain('rsbox may reach only 127.0.0.1 ports');
      expect(one.out).not.toContain(note);
    }
    // More than one Box user, or more than one Proxy port: the note says that each may reach every port.
    for (const [ports, users] of [['7790-7791', 'rsbox'], ['7790,7792', 'rsbox'], ['7790', 'rsbox-a rsbox-b']] as const) {
      const many = egress(ports, users);
      expect(many.code).toBe(0);
      expect(many.out).toContain(note);
    }
  });
}, 30_000);

test.skipIf(!bash)('firewall lists from the environment are split on spaces and commas only, and apply refuses a bad Box user list before ufw changes', () => {
  withDir(p => {
    firewallStubs(p);
    stub(p, 'ufw', 'echo "ufw $*" >>"$LOG"');
    stub(p, 'ss', 'printf "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\\n"');
    // File names that a * in a list would turn into, in the working directory of the script.
    for (const name of ['users/rsbox', 'map/rsbox:7790', 'ports/22']) {
      mkdirSync(p(`cwd/${name}/..`), { recursive: true });
      writeFileSync(p(`cwd/${name}`), '');
    }
    const fw = (args: string[], cwd: string, extra: Record<string, string>) => {
      writeFileSync(p('log'), '');
      const r = run([script('server-firewall.sh'), ...args], fwEnv(p, { SSH_PORT: '22', BOX_PORT_MAP: '', ...extra }), p(`cwd/${cwd}`));
      return { ...r, log: readFileSync(p('log'), 'utf8') };
    };

    // A * stays a *: it names no Box user, no map entry and no SSH port, and no rule changes.
    for (const [args, cwd, extra, msg] of [
      [['egress', '7790'], 'users', { BOX_USERS: '*' }, "not a user name: '*'"],
      [['egress', '7790'], 'map', { BOX_USERS: 'rsbox', BOX_PORT_MAP: 'rsbox:779*' }, "BOX_PORT_MAP entries must be like rsbox-a:7790, not 'rsbox:779*'"],
      [['apply', '7790'], 'ports', { BOX_USERS: 'rsbox', SSH_PORT: '*' }, "not '*'"],
    ] as const) {
      const r = fw([...args], cwd, extra);
      expect(r.code).toBe(1);
      expect(r.out).toContain(msg);
      expect(r.log).not.toContain('iptables-restore');
      expect(r.log).not.toContain('ufw ');
    }

    // apply checks BOX_USERS and BOX_PORT_MAP before it touches ufw.
    for (const [extra, msg] of [
      [{ BOX_USERS: 'rsbox-a rsbox-c', BOX_PORT_MAP: 'rsbox-a:7790' }, 'box user rsbox-c has no port in BOX_PORT_MAP'],
      [{ BOX_USERS: 'rsbox,BAD!' }, "not a user name: 'BAD!'"],
    ] as const) {
      const r = fw(['apply', '7790'], 'ports', extra);
      expect(r.code).toBe(1);
      expect(r.out).toContain(msg);
      expect(r.log).not.toContain('ufw ');
      expect(r.log).not.toContain('iptables-restore');
    }

    // A good list still applies ufw first, then the egress rules.
    const ok = fw(['apply', '7790'], 'ports', { BOX_USERS: 'rsbox' });
    expect(ok.code).toBe(0);
    expect(ok.log).toContain('ufw allow 22/tcp\n');
    expect(ok.log.indexOf('ufw --force enable')).toBeLessThan(ok.log.indexOf('== iptables-restore'));
  });
}, 30_000);
