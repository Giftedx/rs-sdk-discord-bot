// The probes of scripts/box-check.ts, an operator-run live check of the box user. The live run needs
// BOX_USER (and rs-boxd for the NoNewPrivs check) on a Linux server; this tests the probe seam only.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noNewPrivsSnippet, reportsBoxUser, reportsNoNewPrivs, resolvePasswdUser, whoSnippet } from '../../scripts/box-check';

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

describe('box-check UID/GID probe', () => {
  test('resolvePasswdUser resolves non-root uid/gid and rejects root or missing users', () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-check-passwd-'));
    const passwd = join(dir, 'passwd');
    writeFileSync(passwd, [
      'root:x:0:0:root:/root:/bin/bash',
      'rsbox:x:1002:1002::/home/rsbox:/usr/sbin/nologin',
      'bad:x:notnum:100::/tmp:/bin/false',
    ].join('\n'));

    expect(resolvePasswdUser('rsbox', passwd)).toEqual({ uid: 1002, gid: 1002 });
    expect(resolvePasswdUser('root', passwd)).toBeNull();
    expect(resolvePasswdUser('bad', passwd)).toBeNull();
    expect(resolvePasswdUser('missing', passwd)).toBeNull();
    expect(resolvePasswdUser('rsbox', join(dir, 'missing-passwd'))).toBeNull();
  });

  test('reportsBoxUser matches exact uid/gid output without relying on USER env', () => {
    expect(whoSnippet()).toContain('process.geteuid');
    expect(reportsBoxUser('RESULT "uid=1002 gid=1002 <secret> none"\n', { uid: 1002, gid: 1002 })).toBe(true);
    expect(reportsBoxUser('RESULT "uid=0 gid=0 <secret> none"\n', { uid: 1002, gid: 1002 })).toBe(false);
    expect(reportsBoxUser('RESULT "uid=1002 gid=1002 <secret> leaked"\n', { uid: 1002, gid: 1002 })).toBe(false);
    expect(reportsBoxUser('RESULT "uid=1002 gid=1002 <secret> none"\n', null)).toBe(false);
  });
});
