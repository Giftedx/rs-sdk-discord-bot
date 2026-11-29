// Checks that the values in scripts/server-bootstrap.sh, CI, docs, and .env.example agree with the repository.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PUPPETEER_REVISIONS } from 'puppeteer-core/internal/revisions.js';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const script = read('../../scripts/server-bootstrap.sh');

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

test('.env.example documents every config and script environment variable', () => {
  const envExample = read('../../.env.example');
  const documented = new Set([...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1]!));

  const sources = [
    read('../../src/shared/config.ts'),
    read('../../src/shared/game-config.ts'),
    read('../../src/bot/config.ts'),
    read('../../src/gamelink/main.ts'),
    read('../../src/box/boxd.ts'),
    read('../../scripts/ask-check.ts'),
    read('../../scripts/seed-check.ts'),
    read('../../scripts/ai-check.ts'),
    read('../../scripts/bot-smoke.ts'),
    read('../../scripts/box-check.ts'),
    read('../../scripts/run-helpers.ts'),
  ];
  const used = new Set<string>();
  for (const src of sources) {
    for (const m of src.matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]{2,})\b/g)) {
      const name = m[1]!;
      // Internal child-env, OS env, systemd-protocol, or test-template helpers not set by operators in .env
      if (
        name === 'PATH' ||
        name === 'HOME' ||
        name === 'TEMP' ||
        name === 'TMP' ||
        name === 'TMPDIR' ||
        name === 'SYSTEMROOT' ||
        name === 'LISTEN_FDS' ||
        name === 'PASSWORD'
      ) continue;
      used.add(name);
    }
  }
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

  const missing = [...used].filter(k => !documented.has(k)).sort();
  expect(missing).toEqual([]);
});
