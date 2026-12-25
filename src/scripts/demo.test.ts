import { expect, test } from 'bun:test';
import { join } from 'node:path';

const demo = join(import.meta.dir, '../../scripts/demo.ts');

test('the demo shows one proven result and two reports of the AI that fall', () => {
  const run = Bun.spawnSync([process.execPath, '--no-env-file', demo]);
  expect(run.exitCode).toBe(0);
  const out = run.stdout.toString();
  expect([...out.matchAll(/^Result\s+(.+)$/gm)].map(m => m[1])).toEqual(['Proven', 'Unverified', 'Unsuccessful']);
  expect(out).toContain('✓ Oak logs +20');
  expect(out).toContain('– I saw 12 of 20 new oak logs.');
});

// The README offers the demo for the project ZIP, which has no node_modules/ and no vendor/rs-sdk.
test('the demo needs no package and no file of the SDK', async () => {
  const built = await Bun.build({ entrypoints: [demo], target: 'bun', packages: 'external' });
  expect(built.success).toBe(true);
  const code = await built.outputs[0]!.text();
  expect([...code.matchAll(/^import .*?from "([^"]+)"/gm)].map(m => m[1]!).filter(m => !/^(?:node:|bun(?::|$)|fs$|path$|url$|os$)/.test(m))).toEqual([]);
  expect(code).toContain('// src/bot/request-outcome.ts');
  expect(code).not.toMatch(/^\/\/ (?:\.\.\/)*vendor\//m);
});
