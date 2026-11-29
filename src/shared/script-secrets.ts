// Security helpers of the scripts that run a game tab, the proxy and a box child.
// scripts/run-helpers.ts re-exports them.
import { randomBytes } from 'node:crypto';
import { DEFAULT_MIN_SECRET_LENGTH, redactLabeledSecrets } from './sanitize';

// 24 random bytes give 32 base64url characters.
export function newBootToken(): string {
  return randomBytes(24).toString('base64url');
}

// A box child holds only the boot token, but remove both secrets in case an SDK version prints one.
// A password shorter than 4 characters (such as the local dummy "x") is not replaced:
// replacing it would change ordinary words in the output and hide the result.
export function makeRedact(bootToken: string | (() => string), password: string): (text: string) => string {
  return text => {
    const token = typeof bootToken === 'function' ? bootToken() : bootToken;
    return redactLabeledSecrets(text, [
      { secret: token, replacement: '<boot token>' },
      { secret: password, replacement: '<game password>' },
    ], DEFAULT_MIN_SECRET_LENGTH);
  };
}

// The command line of a box child. Bun loads a .env file from the working directory into
// every process that it starts, a child with an explicit environment included. --no-env-file
// stops that, so a .env file in the repository root cannot add a variable to the child.
export function boxChildCommand(script: string): string[] {
  return [process.execPath, '--no-env-file', script];
}

export interface BoxChildEnvOptions {
  account: string;
  bootToken: string;
  proxyPort: number;
  password?: string;
  secrets?: readonly string[];
  tmpDir?: string;
}

// The explicit environment allow list of a box child. It holds the boot token, never the game password or other secrets.
export function boxChildEnv(opts: BoxChildEnvOptions): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? process.env.USERPROFILE ?? '',
    BOT_USERNAME: opts.account,
    PASSWORD: opts.bootToken,
    GATEWAY_URL: `ws://127.0.0.1:${opts.proxyPort}`,
    SHOW_CHAT: 'true',
    AUTO_LAUNCH_BROWSER: 'false',
    TELEMETRY: 'false',
  };
  if (opts.tmpDir) {
    env.TMPDIR = opts.tmpDir;
    if (process.platform === 'win32') {
      env.TEMP = opts.tmpDir;
      env.TMP = opts.tmpDir;
    }
  }
  if (process.platform === 'win32' && process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  const values = Object.values(env);
  if (opts.password && opts.password.length > 0 && values.some(v => v === opts.password)) {
    throw new Error('the game password is in the child environment');
  }
  if (opts.secrets?.some(s => s.length > 0 && values.some(v => v === s))) {
    throw new Error('a secret is in the job environment');
  }
  return env;
}
