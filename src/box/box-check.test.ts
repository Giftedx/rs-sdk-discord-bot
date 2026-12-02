// The probes of scripts/box-check.ts, an operator-run live check of the box user. The live run needs
// BOX_USER (and rs-boxd for the NoNewPrivs check) on a Linux server; this tests the probe seam only.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noNewPrivsSnippet, reportsNoNewPrivs } from '../../scripts/box-check';

// Runs a job body the way the stand-in rs-sdk runner of box-check reports it: `RESULT <JSON>` on stdout.
function runProbe(body: string): string {
  const fn = new Function('require', body) as (req: NodeJS.Require) => unknown;
  return `RESULT ${JSON.stringify(fn(createRequire(import.meta.url)))}\n`;
}

describe('box-check NoNewPrivs probe', () => {
  test('a job launched through rs-boxd passes only when its process status says NoNewPrivs: 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-check-nnp-'));
    const statusFile = (name: string, noNewPrivsLine: string): string => {
      const path = join(dir, name);
      writeFileSync(path, `Name:\tbun\nUid:\t2147483000\t2147483000\t2147483000\t2147483000\n${noNewPrivsLine}Seccomp:\t2\n`);
      return path;
    };

    expect(reportsNoNewPrivs(runProbe(noNewPrivsSnippet(statusFile('set', 'NoNewPrivs:\t1\n'))))).toBe(true);
    expect(reportsNoNewPrivs(runProbe(noNewPrivsSnippet(statusFile('unset', 'NoNewPrivs:\t0\n'))))).toBe(false);
    expect(reportsNoNewPrivs(runProbe(noNewPrivsSnippet(statusFile('absent', ''))))).toBe(false);
    expect(reportsNoNewPrivs(runProbe(noNewPrivsSnippet(join(dir, 'missing-file'))))).toBe(false);
    // The live check reads the job's own status.
    expect(noNewPrivsSnippet()).toContain(JSON.stringify('/proc/self/status'));
  });
});
