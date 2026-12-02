// Tests of scripts/server-deploy-check.sh and scripts/server-bootstrap.sh for the root-owned
// artifacts: the rs-boxd copy in /usr/local/lib/rs-boxd and the Bun binary /usr/local/bin/bun.
// They run bash with stand-ins for stat, systemd-analyze, curl, unzip, install and sudo, on
// temporary directories. They are skipped when bash is not found.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

const BOXD_FILES = ['src/box/boxd.ts', 'src/box/cgroup.ts', 'src/box/supervise.ts', 'src/shared/config.ts', 'src/shared/runtime.ts'];

// A split-mode server whose installed scripts, units and AppArmor profile match the repository.
// The stat stand-in prints "root 0 755" unless BAD_STAT_PATH names the path it is asked about.
function deployCheckFixture(p: (n: string) => string) {
  for (const d of ['bin', 'repo/scripts', 'repo/deploy/systemd', 'repo/deploy/apparmor', 'repo/src/box', 'repo/src/shared', 'sbin', 'systemd'])
    mkdirSync(p(d), { recursive: true });
  writeFileSync(p('repo/scripts/server-firewall.sh'), 'fw-v1\n');
  writeFileSync(p('repo/scripts/server-backup.sh'), 'bk-v1\n');
  writeFileSync(p('repo/scripts/server-restore-test.sh'), 'rt-v1\n');
  writeFileSync(p('repo/scripts/server-bootstrap.sh'), 'BUN_VERSION=1.4.5\n');
  for (const rel of BOXD_FILES) writeFileSync(p(`repo/${rel}`), `// ${rel}\n`);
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
  writeFileSync(p('bin/bun-stub'), '#!/usr/bin/env bash\necho 1.4.5\n');
  chmodSync(p('bin/bun-stub'), 0o755);
  stub(p, 'stat', 'for a; do last="$a"; done; if [ -n "${BAD_STAT_PATH:-}" ] && [ "$last" = "$BAD_STAT_PATH" ]; then echo "$BAD_STAT_OUT"; else echo "root 0 755"; fi');
  stub(p, 'systemd-analyze', 'exit 0');
  return (extra: Record<string, string> = {}) => ({
    PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
    APP_DIR: p('repo'), SBIN_DIR: p('sbin'), SYSTEMD_DIR: p('systemd'),
    APPARMOR_FILE: p('apparmor'), SYSTEMD_ANALYZE: p('bin/systemd-analyze'),
    BUN_BIN: p('bin/bun-stub'), STAT: p('bin/stat'), BOXD_LIB_DIR: p('rs-boxd'),
    ...extra,
  });
}

test.skipIf(!bash)('server-deploy-check reports drift of the root-owned rs-boxd copy only when rs-boxd.service is installed', () => {
  withDir(p => {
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

test.skipIf(!bash)('server-deploy-check never runs a BUN_BIN that it flags as a symbolic link, not root-owned, or writable', () => {
  withDir(p => {
    const env = deployCheckFixture(p);
    // A Bun stand-in that leaves a marker when it runs.
    writeFileSync(p('bin/bun-marker'), '#!/usr/bin/env bash\necho ran >>"$BUN_MARKER"\necho 1.4.5\n');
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
    expect(ok.out).toContain('ok     bun-version (1.4.5)');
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

test.skipIf(!bash)('server-bootstrap prepare installs the root-owned Bun from the verified archive, never from the home of rsbot', () => {
  withDir((p, dir) => {
    for (const d of ['bin', 'home/.bun/bin', 'usr-local-bin', 'tmp']) mkdirSync(p(d), { recursive: true });
    writeFileSync(p('bun-linux-x64.zip'), 'stub-bun-zip');
    const zipSha = new Bun.CryptoHasher('sha256').update(readFileSync(join(dir, 'bun-linux-x64.zip'))).digest('hex');
    const verified = '#!/bin/sh\necho 1.4.5\n';
    // An older binary in the home of rsbot, which rsbot can rewrite.
    const rsbotOwned = '#!/bin/sh\necho "$0" >>"$TROJAN_LOG"\necho 1.4.5\n';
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

    const env = (extra: Record<string, string> = {}) => ({
      PATH: `${join(p('bin'))}${delimiter}${process.env.PATH ?? ''}`,
      HOME: p('home'), TMPDIR: p('tmp'), TEST_ROOT: fwd(dir), LOG: p('log'), TROJAN_LOG: p('trojan.log'),
      BOOTSTRAP: script('server-bootstrap.sh'), LIB_SH: p('bootstrap-lib.sh'),
      TEST_ZIP_SHA: zipSha, TEST_BUN_BIN: p('usr-local-bin/bun'), ZIP_SRC: p('bun-linux-x64.zip'), VERIFIED_BIN: verified,
      TEST_CMD: 'prepare',
      ...extra,
    });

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
