// Tests of scripts/server-deploy-check.sh and scripts/server-bootstrap.sh for the root-owned
// artifacts: the rs-boxd copy in /usr/local/lib/rs-boxd and the Bun binary /usr/local/bin/bun.
// They run bash with stand-ins for stat, systemd-analyze, curl, unzip, install and sudo, on
// temporary directories. They are skipped when bash is not found.
import { expect, test } from 'bun:test';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = (name: string) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
// Not Windows (Git Bash / MSYS2 lacks Linux tools like flock and native symlinks) and not System32 (WSL).
const found = process.platform !== 'win32' ? Bun.which('bash') : null;
const bash = found && !/[\\/]system32[\\/]/i.test(found) ? found : null;
const fwd = (p: string) => p.replace(/\\/g, '/');

function withDir(fn: (p: (n: string) => string, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'rs-srv-boxd-'));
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

// The files of the root-owned rs-boxd copy, read from BOXD_FILES of scripts/server-deploy-check.sh,
// so that the fixtures follow the list that the script checks.
const BOXD_FILES = (/^BOXD_FILES=\(([^)]*)\)$/m.exec(readFileSync(script('server-deploy-check.sh'), 'utf8').replace(/\r\n/g, '\n'))?.[1] ?? '')
  .split(/\s+/).filter(Boolean);

// A split-mode server whose installed scripts, units and AppArmor profile match the repository.
// The stat stand-in prints "root 0 755" unless BAD_STAT_PATH names the path it is asked about.
function deployCheckFixture(p: (n: string) => string) {
  for (const d of ['bin', 'repo/scripts', 'repo/deploy/systemd', 'repo/deploy/apparmor', 'sbin', 'systemd'])
    mkdirSync(p(d), { recursive: true });
  writeFileSync(p('repo/scripts/server-firewall.sh'), 'fw-v1\n');
  writeFileSync(p('repo/scripts/server-backup.sh'), 'bk-v1\n');
  writeFileSync(p('repo/scripts/server-restore-test.sh'), 'rt-v1\n');
  writeFileSync(p('repo/scripts/server-bootstrap.sh'), 'BUN_VERSION=1.5.0\n');
  for (const rel of BOXD_FILES) {
    mkdirSync(p(`repo/${rel}/..`), { recursive: true });
    writeFileSync(p(`repo/${rel}`), `// ${rel}\n`);
  }
  const units: Record<string, string> = {
    'rs-discord-bot.service': '[Unit]\nDescription=bot\n',
    'rs-gamelink.service': '[Unit]\nDescription=gamelink\n',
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
  for (const [name, content] of Object.entries(units)) {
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
  writeFileSync(p('bin/bun-stub'), '#!/usr/bin/env bash\necho 1.5.0\n');
  chmodSync(p('bin/bun-stub'), 0o755);
  stub(p, 'stat', 'for a; do last="$a"; done; if [ -n "${BAD_STAT_PATH:-}" ] && [ "$last" = "$BAD_STAT_PATH" ]; then echo "$BAD_STAT_OUT"; else echo "root 0 755"; fi');
  stub(p, 'systemd-analyze', 'exit 0');
  stub(p, 'systemctl', '[ "$1" = is-active ] || exit 1; [ "$2" = "${STOPPED:-}" ] && { echo inactive; exit 3; }; echo active');
  return (extra: Record<string, string> = {}) => ({
    PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
    APP_DIR: p('repo'), SBIN_DIR: p('sbin'), SYSTEMD_DIR: p('systemd'),
    APPARMOR_FILE: p('apparmor'), SYSTEMD_ANALYZE: p('bin/systemd-analyze'),
    BUN_BIN: p('bin/bun-stub'), STAT: p('bin/stat'), BOXD_LIB_DIR: p('rs-boxd'),
    ...extra,
  });
}

test.skipIf(!bash)('server-deploy-check reports code that the gamelink user cannot read', () => {
  withDir(p => {
    const env = deployCheckFixture(p);
    expect(run([script('server-deploy-check.sh')], env()).out).toContain('ok     read-access');

    stub(p, 'find-stub', 'case "$*" in *-maxdepth*) ;; *) echo "$APP_DIR/src/gamelink/link.ts"; echo "$APP_DIR/src/gamelink/main.ts";; esac');
    const closed = run([script('server-deploy-check.sh')], env({ FIND: p('bin/find-stub') }));
    expect(closed.code).toBe(1);
    expect(closed.out).toContain('DRIFT read-access: rsgame cannot read 2 path(s), first: ');
    expect(closed.out).toContain('src/gamelink/link.ts');

    stub(p, 'find-stub', 'exit 1');
    expect(run([script('server-deploy-check.sh')], env({ FIND: p('bin/find-stub') })).out).toContain('DRIFT read-access: cannot list');

    // The real modes: Windows has no such bits.
    if (process.platform !== 'win32') {
      chmodSync(p('repo/src/box/boxd.ts'), 0o640);
      const real = run([script('server-deploy-check.sh')], env());
      expect(real.out).toContain('DRIFT read-access: rsgame cannot read 1 path(s), first: ');
      expect(real.code).toBe(1);
    }
  });
}, 30_000);

test.skipIf(!bash)('server-deploy-check reports each installed rs-*.timer that is not active, with the command that starts it', () => {
  withDir(p => {
    const env = deployCheckFixture(p);
    const running = run([script('server-deploy-check.sh')], env());
    for (const t of ['rs-backup.timer', 'rs-restore-test.timer', 'rs-revision-check.timer']) expect(running.out).toContain(`ok     timer:${t} (active)`);
    expect(running.code).toBe(0);

    // After a restore: step 1 stopped the timers, and the last command of step 7 was forgotten.
    const stopped = run([script('server-deploy-check.sh')], env({ STOPPED: 'rs-backup.timer' }));
    expect(stopped.out).toContain('DRIFT timer:rs-backup.timer: the timer is not active (inactive). Start it with: systemctl enable --now rs-backup.timer');
    expect(stopped.out).toContain('ok     timer:rs-restore-test.timer (active)');
    expect(stopped.out).toContain('deploy check failed: 1 issue(s)');
    expect(stopped.code).toBe(1);

    const noSystemd = run([script('server-deploy-check.sh')], env({ SYSTEMCTL: 'nonexistent-systemctl' }));
    expect(noSystemd.out).toContain('skip   timers: nonexistent-systemctl not found on PATH');
    expect(noSystemd.code).toBe(0);
  });
}, 30_000);

test.skipIf(!bash)('server-deploy-check reports drift of the root-owned rs-boxd copy only when rs-boxd.service is installed', () => {
  withDir(p => {
    expect(BOXD_FILES).toContain('src/box/boxd.ts');
    const env = deployCheckFixture(p);

    // Without rs-boxd.service the copy is optional.
    const noBoxd = run([script('server-deploy-check.sh')], env());
    expect(noBoxd.out).toContain('deploy check passed');
    expect(noBoxd.code).toBe(0);

    // rs-boxd.service installed, but no copy: every file of the copy is missing.
    writeFileSync(p('systemd/rs-boxd.service'), '[Unit]\nDescription=boxd\n');
    writeFileSync(p('systemd/rs-boxd.socket'), '[Socket]\nListenStream=/run/rs-boxd/boxd.sock\n');
    const missing = run([script('server-deploy-check.sh')], env());
    expect(missing.code).toBe(1);
    for (const rel of BOXD_FILES) expect(missing.out).toContain(`DRIFT rs-boxd:${rel}: missing`);

    // A copy that matches the checkout passes.
    for (const rel of BOXD_FILES) {
      mkdirSync(p(`rs-boxd/${rel}/..`), { recursive: true });
      writeFileSync(p(`rs-boxd/${rel}`), readFileSync(p(`repo/${rel}`)));
    }
    const ok = run([script('server-deploy-check.sh')], env());
    expect(ok.out).toContain('ok     rs-boxd:src/box/boxd.ts');
    expect(ok.out).toContain('ok     perm:rs-boxd:src/shared/runtime.ts');
    expect(ok.out).toContain('deploy check passed');
    expect(ok.code).toBe(0);

    // A changed file of the copy is drift.
    writeFileSync(p('rs-boxd/src/box/boxd.ts'), '// stale\n');
    const stale = run([script('server-deploy-check.sh')], env());
    expect(stale.code).toBe(1);
    expect(stale.out).toContain('DRIFT rs-boxd:src/box/boxd.ts: installed');
    writeFileSync(p('rs-boxd/src/box/boxd.ts'), readFileSync(p('repo/src/box/boxd.ts')));

    // A file that the copy should not hold (here a Bun config with a preload) is drift.
    writeFileSync(p('rs-boxd/bunfig.toml'), 'preload = ["./x.ts"]\n');
    const extra = run([script('server-deploy-check.sh')], env());
    expect(extra.code).toBe(1);
    expect(extra.out).toContain(`DRIFT rs-boxd: unexpected ${p('rs-boxd/bunfig.toml')}`);
    rmSync(p('rs-boxd/bunfig.toml'));

    // A symbolic link in the copy, or a directory of the copy that is not root-owned, is drift.
    rmSync(p('rs-boxd/src/shared/config.ts'));
    symlinkSync(p('repo/src/shared/config.ts'), p('rs-boxd/src/shared/config.ts'));
    const link = run([script('server-deploy-check.sh')], env());
    expect(link.code).toBe(1);
    expect(link.out).toContain('rs-boxd:src/shared/config.ts: ');
    expect(link.out).toContain('must be a regular non-symlink file');
    rmSync(p('rs-boxd/src/shared/config.ts'));
    writeFileSync(p('rs-boxd/src/shared/config.ts'), readFileSync(p('repo/src/shared/config.ts')));

    const badDir = run([script('server-deploy-check.sh')], env({ BAD_STAT_PATH: p('rs-boxd/src/box'), BAD_STAT_OUT: 'rsbot 1000 775' }));
    expect(badDir.code).toBe(1);
    expect(badDir.out).toContain(`DRIFT rs-boxd:src/box/: ${p('rs-boxd/src/box')} is owned by rsbot (uid 1000), must be root`);
    expect(badDir.out).toContain('unsafe mode 775');

    expect(run([script('server-deploy-check.sh')], env()).code).toBe(0);
  });
}, 30_000);

test.skipIf(!bash)('server-deploy-check hashes only regular files of the checkout: a FIFO there is drift, not a hang, and a symbolic link is drift, not read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rs-srv-boxd-'));
  const p = (n: string) => fwd(join(dir, n));
  const fifos = ['repo/scripts/server-backup.sh', 'repo/scripts/server-bootstrap.sh', 'repo/src/box/boxd.ts'];
  // A reader that waits on a FIFO gets end of file once a writer opens and closes it.
  const release = () => {
    for (const rel of fifos) {
      try { closeSync(openSync(p(rel), constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader waits */ }
    }
  };
  try {
    const env = deployCheckFixture(p);
    // rs-boxd.service is installed with a copy that matches, so the sources of the copy are compared too.
    writeFileSync(p('systemd/rs-boxd.service'), readFileSync(p('repo/deploy/systemd/rs-boxd.service')));
    writeFileSync(p('systemd/rs-boxd.socket'), readFileSync(p('repo/deploy/systemd/rs-boxd.socket')));
    for (const rel of BOXD_FILES) {
      mkdirSync(p(`rs-boxd/${rel}/..`), { recursive: true });
      writeFileSync(p(`rs-boxd/${rel}`), readFileSync(p(`repo/${rel}`)));
    }
    expect(run([script('server-deploy-check.sh')], env()).code).toBe(0);

    // rsbot can write the checkout. FIFOs in place of sources, and symbolic links to the installed
    // files, whose bytes match.
    for (const rel of fifos) {
      rmSync(p(rel));
      expect(run(['-c', `mkfifo "${p(rel)}"`], {}).code).toBe(0);
    }
    const links = { 'repo/scripts/server-firewall.sh': 'sbin/rs-server-firewall', 'repo/deploy/systemd/rs-backup.service': 'systemd/rs-backup.service' };
    for (const [rel, target] of Object.entries(links)) {
      rmSync(p(rel));
      symlinkSync(p(target), p(rel));
    }

    const proc = Bun.spawn([bash!, script('server-deploy-check.sh')], { env: { ...process.env, ...env() }, stdout: 'pipe', stderr: 'pipe' });
    let hung = false;
    const timer = setTimeout(() => { hung = true; setInterval(release, 200).unref(); }, 10_000);
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    clearTimeout(timer);
    const out = stdout + stderr;

    expect(hung).toBe(false);
    expect(code).toBe(1);
    for (const rel of [...fifos, ...Object.keys(links)]) expect(out).toContain(`${p(rel)} is not a regular non-symlink file`);
    expect(out).not.toContain('ok     rs-server-firewall');
    expect(out).not.toContain('ok     unit:rs-backup.service');
    expect(out).not.toContain('ok     rs-boxd:src/box/boxd.ts');
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!bash)('server-deploy-check never runs a BUN_BIN that it flags as a symbolic link, not root-owned, or writable', () => {
  withDir(p => {
    const env = deployCheckFixture(p);
    // A Bun stand-in that leaves a marker when it runs.
    writeFileSync(p('bin/bun-marker'), '#!/usr/bin/env bash\necho ran >>"$BUN_MARKER"\necho 1.5.0\n');
    chmodSync(p('bin/bun-marker'), 0o755);
    const marker = p('bun-ran');
    const check = (extra: Record<string, string>) => {
      rmSync(marker, { force: true });
      const r = run([script('server-deploy-check.sh')], env({ BUN_MARKER: marker, ...extra }));
      return { ...r, ran: existsSync(marker) };
    };

    // A symbolic link into a directory that rsbot can write (here: to the stand-in) is drift and is not run.
    symlinkSync(p('bin/bun-marker'), p('bun-link'));
    const link = check({ BUN_BIN: p('bun-link') });
    expect(link.code).toBe(1);
    expect(link.out).toContain(`DRIFT bun: ${p('bun-link')} must be a regular non-symlink file`);
    expect(link.out).toContain('not run');
    expect(link.ran).toBe(false);

    // A regular file that rsbot owns, or that group or others can write, is drift and is not run.
    for (const statOut of ['rsbot 1000 755', 'root 0 775']) {
      const r = check({ BUN_BIN: p('bin/bun-marker'), BAD_STAT_PATH: p('bin/bun-marker'), BAD_STAT_OUT: statOut });
      expect(r.code).toBe(1);
      expect(r.out).toContain('DRIFT bun: ');
      expect(r.out).toContain('not run');
      expect(r.ran).toBe(false);
    }

    // A root-owned regular file that only root can write is run for its version.
    const ok = check({ BUN_BIN: p('bin/bun-marker') });
    expect(ok.out).toContain('ok     bun-version (1.5.0)');
    expect(ok.code).toBe(0);
    expect(ok.ran).toBe(true);
  });
}, 30_000);

// Runs one function of server-bootstrap.sh (TEST_CMD) without the phase dispatch and the root
// check, with BUN_BIN, the home of rsbot and the bare repository in the test directory.
const bootstrapHarness = [
  'set -euo pipefail',
  `sed -e '/^phase=/,/^as_app()/ { /^as_app()/!d; }' -e '/^case "\\$phase" in/,$d' "$BOOTSTRAP" > "$LIB_SH"`,
  'source "$LIB_SH"',
  'BUN_ZIP_SHA256="$TEST_ZIP_SHA"',
  'BUN_BIN="$TEST_BUN_BIN"',
  'APP_HOME="$HOME"',
  'BARE_REPO="$HOME/repo.git"',
  'facts() { :; }',
  'eval "$TEST_CMD"',
].join('\n');

// A server for phase prepare: the stand-ins answer for apt, useradd, git, sudo, curl, unzip,
// install and stat, the archive holds the verified binary, and the home of rsbot holds an older
// binary that rsbot can rewrite.
function bunPrepareFixture(p: (n: string) => string, dir: string) {
  for (const d of ['bin', 'home/.bun/bin', 'usr-local-bin', 'tmp']) mkdirSync(p(d), { recursive: true });
  writeFileSync(p('bun-linux-x64.zip'), 'stub-bun-zip');
  const zipSha = new Bun.CryptoHasher('sha256').update(readFileSync(join(dir, 'bun-linux-x64.zip'))).digest('hex');
  const verified = '#!/bin/sh\necho 1.5.0\n';
  // An older binary in the home of rsbot, which rsbot can rewrite.
  const rsbotOwned = '#!/bin/sh\necho "$0" >>"$TROJAN_LOG"\necho 1.5.0\n';
  writeFileSync(p('home/.bun/bin/bun'), rsbotOwned);
  chmodSync(p('home/.bun/bin/bun'), 0o755);

  // chmod stand-in: the real chmod inside the test directory only.
  const realChmod = Bun.which('chmod') ?? '/bin/chmod';
  stub(p, 'chmod', `for a; do case "$a" in /*) case "$a" in "$TEST_ROOT"/*) ;; *) echo "chmod outside the test: $*" >>"$LOG"; exit 0 ;; esac ;; esac; done\nexec ${JSON.stringify(realChmod)} "$@"`);
  stub(p, 'apt-get', 'echo "apt-get $*" >>"$LOG"');
  stub(p, 'apt-cache', 'echo "  Candidate: 1.0"');
  stub(p, 'useradd', 'echo "useradd $*" >>"$LOG"');
  stub(p, 'id', '[ "${1:-}" = -nG ] && { echo rsbot; exit 0; }; echo "uid=1000(rsbot) gid=1000(rsbot) groups=1000(rsbot)"');
  stub(p, 'git', 'echo "git $*" >>"$LOG"; [ "$1" = init ] && mkdir -p "${@: -1}"; exit 0');
  stub(p, 'sudo', [
    'if [ "${1:-}" = -u ]; then shift 2; fi',
    'if [ "${1:-}" = -H ]; then shift; fi',
    'exec "$@"',
  ].join('\n'));
  stub(p, 'curl', 'echo "curl $*" >>"$LOG"; out=""; while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out="$2"; shift 2; continue; fi; shift; done; cp "$ZIP_SRC" "$out"');
  stub(p, 'unzip', [
    'dest=""',
    'while [ $# -gt 0 ]; do if [ "$1" = -d ]; then dest="$2"; shift 2; continue; fi; shift; done',
    'mkdir -p "$dest/bun-linux-x64"',
    'printf "%s" "$VERIFIED_BIN" > "$dest/bun-linux-x64/bun"',
    'chmod 755 "$dest/bun-linux-x64/bun"',
    'if [ "${ZIP_SYMLINK:-}" = 1 ]; then ln -s /etc/passwd "$dest/bun-linux-x64/badlink"; fi',
  ].join('\n'));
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
    'exit 0',
  ].join('\n'));

  // stat stand-in: BUN_STAT ("<uid> <gid> <mode> <links>", default "0 0 755 1") for BUN_BIN, the
  // real stat for the rest.
  const realStat = Bun.which('stat') ?? '/usr/bin/stat';
  stub(p, 'stat', `for a; do last="$a"; done; if [ "$last" = "$TEST_BUN_BIN" ]; then echo "\${BUN_STAT-0 0 755 1}"; exit 0; fi\nexec ${JSON.stringify(realStat)} "$@"`);

  const env = (extra: Record<string, string> = {}) => ({
    PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
    HOME: p('home'), TMPDIR: p('tmp'), TEST_ROOT: fwd(dir), LOG: p('log'), TROJAN_LOG: p('trojan.log'),
    BOOTSTRAP: script('server-bootstrap.sh'), LIB_SH: p('bootstrap-lib.sh'),
    TEST_ZIP_SHA: zipSha, TEST_BUN_BIN: p('usr-local-bin/bun'), ZIP_SRC: p('bun-linux-x64.zip'), VERIFIED_BIN: verified,
    TEST_CMD: 'prepare',
    ...extra,
  });

  return { env, verified, rsbotOwned };
}

test.skipIf(!bash)('server-bootstrap prepare installs the root-owned Bun from the verified archive, never from the home of rsbot', () => {
  withDir((p, dir) => {
    const { env, verified, rsbotOwned } = bunPrepareFixture(p, dir);

    const first = run(['-c', bootstrapHarness], env());
    expect(first.out).toContain('prepare done');
    expect(first.code).toBe(0);
    // Root installs the binary of the verified archive; rsbot gets a copy of that binary.
    expect(readFileSync(p('usr-local-bin/bun'), 'utf8')).toBe(verified);
    expect(readFileSync(p('home/.bun/bin/bun'), 'utf8')).toBe(verified);
    expect(readFileSync(p('log'), 'utf8')).toContain('curl -fsSL --proto =https -o ');
    // The download directory is gone.
    expect(run(['-c', `ls -A "${p('tmp')}"`], {}).out).toBe('');

    // An archive with another SHA-256, or with a symbolic link, changes nothing.
    writeFileSync(p('usr-local-bin/bun'), 'old\n');
    const badSha = run(['-c', bootstrapHarness], env({ TEST_ZIP_SHA: '0'.repeat(64) }));
    expect(badSha.code).not.toBe(0);
    expect(badSha.out).toContain('FAILED');
    expect(readFileSync(p('usr-local-bin/bun'), 'utf8')).toBe('old\n');
    const zipLink = run(['-c', bootstrapHarness], env({ ZIP_SYMLINK: '1' }));
    expect(zipLink.code).toBe(1);
    expect(zipLink.out).toContain('the Bun archive holds a symbolic link');
    expect(readFileSync(p('usr-local-bin/bun'), 'utf8')).toBe('old\n');

    // A BUN_BIN that is a symbolic link into the home of rsbot is replaced by a regular file.
    rmSync(p('usr-local-bin/bun'));
    writeFileSync(p('home/.bun/bin/bun'), rsbotOwned);
    symlinkSync(p('home/.bun/bin/bun'), p('usr-local-bin/bun'));
    const relink = run(['-c', bootstrapHarness], env());
    expect(relink.code).toBe(0);
    expect(lstatSync(p('usr-local-bin/bun')).isSymbolicLink()).toBe(false);
    expect(readFileSync(p('usr-local-bin/bun'), 'utf8')).toBe(verified);
    expect(readFileSync(p('home/.bun/bin/bun'), 'utf8')).toBe(verified);

    // The old binary in the home of rsbot never ran, so its output decided nothing, and the
    // harness changed no mode outside the test directory.
    expect(existsSync(p('trojan.log'))).toBe(false);
    expect(readFileSync(p('log'), 'utf8')).not.toContain('chmod outside the test');
  });
}, 30_000);

test.skipIf(!bash)('server-bootstrap prepare reinstalls a BUN_BIN with the verified bytes unless it is root:root mode 755 with one link', () => {
  withDir((p, dir) => {
    const { env, verified } = bunPrepareFixture(p, dir);
    const installed = `installed ${p('usr-local-bin/bun')}`;
    expect(run(['-c', bootstrapHarness], env()).out).toContain(installed);

    // Same bytes, root:root, mode 755, one link: nothing to do.
    const current = run(['-c', bootstrapHarness], env());
    expect(current.code).toBe(0);
    expect(current.out).not.toContain(installed);

    // Same bytes, but another owner or group, a mode that others can write, a setuid bit, or a
    // second hard link: phase prepare replaces the file with a new root-owned one.
    for (const stat of ['1000 0 755 1', '0 1000 755 1', '0 0 775 1', '0 0 4755 1', '0 0 755 2', '']) {
      const r = run(['-c', bootstrapHarness], env({ BUN_STAT: stat }));
      expect(r.code).toBe(0);
      expect(r.out).toContain(installed);
      expect(readFileSync(p('usr-local-bin/bun'), 'utf8')).toBe(verified);
    }
  });
}, 30_000);
