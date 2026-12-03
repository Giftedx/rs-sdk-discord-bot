// Test preload (bunfig.toml): each test run gets its own temporary directory, and the run
// removes it at the end. Tests make many temporary directories with os.tmpdir(); without this
// they stay in /tmp after every run.
import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runDir = mkdtempSync(join(tmpdir(), 'rs-t-'));
process.env.TMPDIR = runDir;
process.env.TMP = runDir;
process.env.TEMP = runDir;

function cleanup() {
  try { rmSync(runDir, { recursive: true, force: true }); } catch { /* a file can still be open on Windows */ }
}

// `bun test --parallel` runs this preload again for each test file and does not fire 'exit'
// for those per-file directories, so afterAll removes each one when its file ends.
// In a serial run, a preload afterAll runs once, after the last file.
afterAll(cleanup);
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (process.listenerCount(sig) === 1) {
      cleanup();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    }
  });
}
