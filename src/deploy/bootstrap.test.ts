// Checks that the values in scripts/server-bootstrap.sh, CI, docs, and .env.example agree with the repository.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUPPETEER_REVISIONS } from 'puppeteer-core/internal/revisions.js';
import { JOB_LIMIT_RANGES } from '../shared/job-limits';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const script = read('../../scripts/server-bootstrap.sh');

function listTsFiles(dir: string, recursive: boolean, withTests = false): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) out.push(...listTsFiles(full, true, withTests));
    } else if (entry.name.endsWith('.ts') && (withTests || !entry.name.endsWith('.test.ts')) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

// The variable names that .env.example lists, commented out or not.
function documentedEnvNames(envExample: string): Set<string> {
  return new Set([...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1]!));
}

// The environment variable names that a TypeScript source reads: process.env.NAME, env.NAME,
// env['NAME'], and a helper call whose first two arguments are the environment and the literal
// name, such as int(env, 'QUEUE_MAX', ...) or parseBoolFlag(env, 'DISCORD_SILENT', ...).
function tsEnvReads(src: string): Set<string> {
  const out = new Set<string>();
  const patterns = [
    /\b(?:process\.env|env)\.([A-Z][A-Z0-9_]{2,})\b/g,
    /\b(?:process\.env|env)\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/g,
    /\(\s*(?:process\.)?env\s*,\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  ];
  for (const re of patterns) for (const m of src.matchAll(re)) out.add(m[1]!);
  return out;
}

// The variable names that a shell script expands: $NAME or ${NAME...}.
function shEnvReads(src: string): Set<string> {
  return new Set([...src.matchAll(/\$\{?([A-Z][A-Z0-9_]+)/g)].map(m => m[1]!));
}

// `missing`: names that the code needs and .env.example does not list. `stale`: names that
// .env.example lists and nothing reads.
function envExampleCoverage(envExample: string, required: Iterable<string>, read: Iterable<string>): { missing: string[]; stale: string[] } {
  const documented = documentedEnvNames(envExample);
  const readSet = new Set(read);
  return {
    missing: [...new Set(required)].filter(k => !documented.has(k)).sort(),
    stale: [...documented].filter(k => !readSet.has(k)).sort(),
  };
}

test('the .env.example check sees a variable read through a helper and a listed variable that nothing reads', () => {
  const src = [
    "const max = int(env, 'QUEUE_MAX', 5, 1, 50);",
    'const silent = parseBoolFlag(env, "DISCORD_SILENT", undefined);',
    "const fps = process.env.RS_FPS;",
  ].join('\n');
  expect([...tsEnvReads(src)].sort()).toEqual(['DISCORD_SILENT', 'QUEUE_MAX', 'RS_FPS']);
  const envExample = '#RS_FPS=15\n#QUEUE_MAX=5\n#UNREAD_SETTING=1\n';
  expect(envExampleCoverage(envExample, tsEnvReads(src), tsEnvReads(src))).toEqual({ missing: ['DISCORD_SILENT'], stale: ['UNREAD_SETTING'] });
});

test('the AppArmor profile in the bootstrap is identical to deploy/apparmor/rsbot-chrome-for-testing', () => {
  const m = /cat <<'PROFILE'\n([\s\S]*?\n)PROFILE\n/.exec(script);
  expect(m).not.toBeNull();
  expect(m![1]).toBe(read('../../deploy/apparmor/rsbot-chrome-for-testing'));
});

test('CHROME_VERSION in the bootstrap is the Chrome of the pinned puppeteer', () => {
  const m = /^CHROME_VERSION=(\S+)$/m.exec(script);
  expect(m?.[1]).toBe(PUPPETEER_REVISIONS.chrome);
});

test('CHROME_ZIP_SHA256 is a SHA-256 value', () => {
  expect(script).toMatch(/^CHROME_ZIP_SHA256=[0-9a-f]{64}$/m);
});

test('BUN_VERSION agrees across bootstrap, CI, package.json, and docs, and BUN_ZIP_SHA256 is pinned', () => {
  const m = /^BUN_VERSION=(\S+)$/m.exec(script);
  expect(m).not.toBeNull();
  const ver = m![1]!;
  expect(script).toMatch(/^BUN_ZIP_SHA256=[0-9a-f]{64}$/m);
  expect(script).not.toContain('bun.sh/install');

  const ci = read('../../.github/workflows/ci.yml');
  const ciMatches = [...ci.matchAll(/bun-version:\s*(\S+)/g)].map(x => x[1]);
  expect(ciMatches).toEqual([ver, ver, ver]);

  const pkg = JSON.parse(read('../../package.json')) as { devDependencies?: Record<string, string> };
  expect(pkg.devDependencies?.['@types/bun']?.replace(/^[^\d]*/, '')).toBe(ver);

  expect(read('../../README.md')).toContain(`Bun-${ver}-`);
  expect(read('../../docs/development.md')).toContain(`Bun ${ver}`);
  expect(read('../../docs/deploy-server.md')).toContain(`Bun ${ver}`);
});

// Internal child-env, OS env, systemd-protocol, or test-template helpers not set by operators in .env
const INTERNAL_ENV = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'LISTEN_FDS',
  'LISTEN_PID',
  'NOTIFY_SOCKET',
  'WATCHDOG_USEC',
  'PASSWORD',
  'GATEWAY_URL',
  'BOT_USERNAME',
  'SHOW_CHAT',
  'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
  'NO_AT_BRIDGE',
  'DBUS_SESSION_BUS_ADDRESS',
]);
// Listed in .env.example and read outside this repository's code: puppeteer's install step.
const READ_BY_DEPENDENCIES = new Set(['PUPPETEER_SKIP_DOWNLOAD']);

const srcDir = fileURLToPath(new URL('../../src', import.meta.url));
const scriptsDir = fileURLToPath(new URL('../../scripts', import.meta.url));
const readText = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

// The variables that the bot, gamelink, rs-boxd and scripts/*.ts read, and so .env.example must list.
function requiredEnvNames(): Set<string> {
  const used = new Set<string>();
  for (const p of [...listTsFiles(srcDir, true), ...listTsFiles(scriptsDir, false)]) {
    for (const name of tsEnvReads(readText(p))) if (!INTERNAL_ENV.has(name)) used.add(name);
  }
  // readJobLimits (src/shared/job-limits.ts) reads these names from its table.
  for (const name of Object.keys(JOB_LIMIT_RANGES)) used.add(name);
  used.add('DEV_STACK_SERVER');
  used.add('DEV_STACK_RAW');
  used.add('DEV_STACK_ENGINE_PORT');
  used.add('DEV_STACK_GATEWAY_PORT');
  used.add('DEV_STACK_TIMEOUT_S');
  used.add('RS_SKIP_BROWSER_TESTS');
  used.add('PUPPETEER_SKIP_DOWNLOAD');
  used.add('ANTHROPIC_API_KEY');
  used.add('ANTHROPIC_AUTH_TOKEN');
  used.add('ALERT_CHANNEL_ID');
  return used;
}

// Every variable that something in this repository reads: the TypeScript code and its tests (this
// file aside, whose fixtures name variables), the shell scripts, and the JOB_* table.
function readEnvNames(): Set<string> {
  const read = new Set<string>(READ_BY_DEPENDENCIES);
  const thisFile = fileURLToPath(import.meta.url);
  for (const p of [...listTsFiles(srcDir, true, true), ...listTsFiles(scriptsDir, false)]) {
    if (p === thisFile) continue;
    for (const name of tsEnvReads(readText(p))) read.add(name);
  }
  for (const entry of readdirSync(scriptsDir)) {
    if (entry.endsWith('.sh')) for (const name of shEnvReads(readText(join(scriptsDir, entry)))) read.add(name);
  }
  for (const name of Object.keys(JOB_LIMIT_RANGES)) read.add(name);
  return read;
}

test('.env.example documents every config and script environment variable', () => {
  expect(envExampleCoverage(read('../../.env.example'), requiredEnvNames(), readEnvNames()).missing).toEqual([]);
});

test('.env.example lists no variable that nothing in the repository reads', () => {
  expect(envExampleCoverage(read('../../.env.example'), requiredEnvNames(), readEnvNames()).stale).toEqual([]);
});

// The files of the root-owned rs-boxd copy that rs-boxd.service runs (BOXD_FILES of
// scripts/server-deploy-check.sh, which reports a copy that differs from them).
const boxdFiles = (/^BOXD_FILES=\(([^)]*)\)$/m.exec(read('../../scripts/server-deploy-check.sh'))?.[1] ?? '')
  .split(/\s+/).filter(Boolean);

test('phase install creates files that the users rsgame and rsbox can read, whatever the umask of the server is', () => {
  const body = script.slice(script.indexOf('\ninstall_app() {'), script.indexOf('\n}\n', script.indexOf('\ninstall_app() {')));
  const writers = body.split('\n').filter(line => /git clone|git reset|bun install --/.test(line));
  expect(writers).toHaveLength(3);
  for (const line of writers) expect(line).toMatch(/(?:bash -lc '|as_app ")umask 022 && /);
});

test('docs/deploy-server.md installs exactly the files of the root-owned rs-boxd copy', () => {
  expect(boxdFiles).toContain('src/box/boxd.ts');
  // A command that goes on over several lines with a trailing backslash counts as one line.
  const lines = read('../../docs/deploy-server.md').replace(/\\\n\s*/g, ' ').split('\n');
  const installs = lines.filter(l => l.includes('git archive') && l.includes('/usr/local/lib/rs-boxd'));
  expect(installs.length).toBeGreaterThan(0);
  for (const line of installs) {
    expect([...line.matchAll(/\bsrc\/[\w/.-]+\.ts\b/g)].map(m => m[0]).sort()).toEqual([...boxdFiles].sort());
  }
});

test('docs/deploy-server.md never copies the Bun of rsbot to /usr/local/bin/bun', () => {
  // Phase prepare installs /usr/local/bin/bun from the verified archive. Root never copies a binary that rsbot can rewrite.
  expect(read('../../docs/deploy-server.md')).not.toMatch(/\.bun\/bin\/bun\s+\/usr\/local\/bin\/bun/);
});

test('the sudo-mode box user setup in docs/deploy-server.md puts the bot user in the group of the box user', () => {
  // Without it, prepareJobTmpDir cannot give a job TMPDIR the box user's group and mode 0770.
  expect(read('../../docs/deploy-server.md')).toMatch(/^usermod -aG rsbox rsbot$/m);
});
