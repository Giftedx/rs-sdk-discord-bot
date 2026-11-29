import { describe, expect, test } from 'bun:test';
import { boxChildCommand, boxChildEnv, makeRedact, newBootToken } from './script-secrets';

describe('script-secrets', () => {
  test('newBootToken produces unique 32-char base64url strings', () => {
    const a = newBootToken();
    const b = newBootToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
  });

  test('makeRedact handles overlapping secrets, case-insensitivity, and dynamic token providers', () => {
    let token = 'boot-token-first';
    const redact = makeRedact(() => token, 'GamePass1234');
    expect(redact('token=BOOT-TOKEN-FIRST pw=gamepass1234')).toBe('token=<boot token> pw=<game password>');

    token = 'boot-token-rotated';
    expect(redact('new=boot-token-rotated')).toBe('new=<boot token>');

    // Short (<4 char) password is not replaced.
    expect(makeRedact('boot-1234', 'abc')('abc boot-1234')).toBe('abc <boot token>');
  });

  test('boxChildCommand uses --no-env-file', () => {
    expect(boxChildCommand('/job.ts')).toEqual([process.execPath, '--no-env-file', '/job.ts']);
  });

  test('boxChildEnv isolates bootToken from secrets and supports optional tmpDir', () => {
    const env = boxChildEnv({ account: 'bot1', bootToken: 'tok-1234', proxyPort: 7790, password: 'secret-password' });
    expect(env.PASSWORD).toBe('tok-1234');
    expect(env.BOT_USERNAME).toBe('bot1');
    expect(env.GATEWAY_URL).toBe('ws://127.0.0.1:7790');
    expect(env.TMPDIR).toBeUndefined();

    const envWithTmp = boxChildEnv({
      account: 'bot1',
      bootToken: 'tok-1234',
      proxyPort: 7790,
      secrets: ['secret-api-key'],
      tmpDir: '/tmp/job-1',
    });
    expect(envWithTmp.TMPDIR).toBe('/tmp/job-1');

    expect(() => boxChildEnv({ account: 'bot1', bootToken: 'secret-pw', proxyPort: 7790, password: 'secret-pw' })).toThrow(/game password/);
    expect(() => boxChildEnv({ account: 'bot1', bootToken: 'secret-api', proxyPort: 7790, secrets: ['secret-api'] })).toThrow(/secret/);
  });
});
