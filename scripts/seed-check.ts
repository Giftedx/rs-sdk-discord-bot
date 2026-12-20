// Runs each seed script (seed/*.ts) on the local stack as a job, through the real proxy and
// job runner, with a short limit. The check sets each script's MAX_MS to SEED_CHECK_MS.
// Usage (local stack only): RS_ACCOUNT=seedlocal RS_PASSWORD=x bun scripts/seed-check.ts
// Optional: SEED_CHECK_MS (default 60000), SEED_ONLY=name,name, SEED_DIR (default seed/).
// The full output of each job goes to measurements/raw/seed-check-<name>.txt.
// stdout gets one JSON line per script and one summary line. Exit code 0 when every job exited 0.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJobRunner } from '../src/box/job-runner';
import { readSeeds } from '../src/agent/seed';
import { launchBrowserWithProfile, type ProfiledBrowser } from '../src/gamelink/browser-profile';
import { openGameTab, type GameTab } from '../src/gamelink/game-tab';
import { createActionPolicy } from '../src/gamelink/policy';
import { startProxy, type ProxyHandle } from '../src/gamelink/proxy';
import { createSupervisor, type Supervisor } from '../src/gamelink/supervisor';
import { RAW, ROOT, createScratchDir, loadModeConfig, makeRedact, newBootToken, waitUntil } from './run-helpers';

const log = (line: string) => console.error(`[seed-check] ${line}`);
// skip-tutorial first: the other scripts need a player off the tutorial island.
export const SEED_ORDER = ['skip-tutorial', 'walk-to', 'bank-deposit-all'] as const;

export function parseMaxMs(raw: string | undefined, fallback = 60_000): number {
  const ms = Number(raw ?? fallback);
  if (!Number.isFinite(ms) || ms < 1_000) {
    throw new Error(`seed-check: invalid SEED_CHECK_MS (${raw}); must be >= 1000`);
  }
  return ms;
}

export function parseSeedOnly(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

export function parseSeedOrder<T extends { name: string }>(
  seeds: readonly T[],
  only: readonly string[] = [],
  order: readonly string[] = SEED_ORDER,
): T[] {
  return seeds
    .filter(s => only.length === 0 || only.includes(s.name))
    .sort((a, b) => (order.indexOf(a.name) + 1 || 99) - (order.indexOf(b.name) + 1 || 99));
}

export function resultLine(output: string): string {
  const lines = output.split('\n').map(l => l.trim());
  const at = lines.lastIndexOf('── Result ──');
  if (at >= 0) return lines.slice(at + 1).find(l => l.length > 0)?.slice(0, 300) ?? '';
  const err = lines.find(l => l.startsWith('── Error ──'));
  return (err ?? lines.filter(Boolean).at(-1) ?? '').slice(0, 300);
}

export function isSeedSoftFailure(output: string): boolean {
  if (/"__jobOutcome"\s*:\s*"fail"|(?:^|\n)FAIL:/.test(output)) return true;
  const section = output.match(/(?:^|\n)── Result ──\r?\n([\s\S]*?)(?=\n── |$)/)?.[1];
  if (!section) return false;
  try {
    const parsed = JSON.parse(section) as { __jobOutcome?: unknown; ok?: unknown; success?: unknown } | null;
    if (parsed && typeof parsed === 'object') {
      return parsed.__jobOutcome === 'fail' || parsed.ok === false || parsed.success === false;
    }
  } catch { /* plain text result */ }
  return false;
}

const CLEANUP_WAIT_MS = 10_000;

async function main() {
  if (process.argv.slice(2).length > 0) {
    console.error('usage: RS_ACCOUNT=seedlocal RS_PASSWORD=x bun scripts/seed-check.ts');
    process.exit(2);
  }
  let seedMs: number;
  try {
    seedMs = parseMaxMs(process.env.SEED_CHECK_MS);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const only = parseSeedOnly(process.env.SEED_ONLY);
  const allSeeds = readSeeds(process.env.SEED_DIR || join(ROOT, 'seed'));
  const knownNames = new Set(allSeeds.map(s => s.name));
  const unknown = only.filter(name => !knownNames.has(name));
  if (unknown.length > 0) {
    console.error(`seed-check: unknown SEED_ONLY name(s): ${unknown.join(', ')}`);
    process.exit(2);
  }
  const seeds = parseSeedOrder(allSeeds, only);
  if (seeds.length === 0) {
    console.error('seed-check: no seed scripts matched');
    process.exit(2);
  }

  const config = loadModeConfig('local');
  const bootToken = newBootToken();
  const redact = makeRedact(bootToken, config.account.password);
  const dataDir = createScratchDir('seed-check');
  mkdirSync(RAW, { recursive: true });

  let pb: ProfiledBrowser | null = null;
  let tab: GameTab | null = null;
  let sup: Supervisor | null = null;
  let proxy: ProxyHandle | null = null;
  let activeRun: Promise<unknown> | null = null;
  let exitCode = 1;
  let cleanupPromise: Promise<void> | null = null;
  const shutdownAc = new AbortController();

  function cleanup(): Promise<void> {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (activeRun) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            activeRun.catch(() => {}),
            new Promise<void>(resolve => { timer = setTimeout(resolve, CLEANUP_WAIT_MS); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      sup?.stop();
      await proxy?.stop().catch(() => {});
      await tab?.close().catch(() => {});
      await pb?.close().catch(() => {});
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch (err) {
        log(`cleanup warning: failed to remove scratch dir: ${redact(err instanceof Error ? err.message : String(err))}`);
      }
    })();
    return cleanupPromise;
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      log(`${sig}: stopping`);
      shutdownAc.abort('shutdown');
      void cleanup().finally(() => process.exit(130));
    });
  }

  try {
    pb = await launchBrowserWithProfile(config.chromePath ? { executablePath: config.chromePath } : {});
    const browser = pb.browser;
    tab = await openGameTab({ browser, botPageUrl: config.botPageUrl, account: config.account.name, password: config.account.password, fps: config.fps });
    sup = createSupervisor({ tab, idleGuard: true, log, checkMs: 1_000 });
    sup.start();
    const s = sup;
    await waitUntil('supervisor in_game', () => s.status() === 'in_game', 180_000);
    proxy = await startProxy({
      upstreamUrl: config.gatewayUrl, account: config.account.name, password: config.account.password, bootToken,
      listenPort: 0, policy: createActionPolicy(),
    });
    const p = proxy;
    await waitUntil('proxy upstream', () => p.upstreamConnected(), 30_000);
    const runner = createJobRunner({
      rootDir: ROOT, scratchDir: join(dataDir, 'jobs'), account: config.account.name, bootToken, secrets: [config.account.password],
      proxy: { port: p.port, setJobActive: a => { p.setJobActive(a); } },
      boxUser: process.env.BOX_USER || null,
      ...(process.env.BOX_USER ? { bunPath: process.env.BOX_BUN_PATH || '/usr/local/bin/bun' } : {}),
    });
    log(`${seeds.length} seed scripts, MAX_MS=${seedMs}, jobs run as ${process.env.BOX_USER || 'the current user'}`);

    let failed = 0;
    for (const seed of seeds) {
      if (shutdownAc.signal.aborted) break;
      const body = seed.body.replace(/const MAX_MS = [^;]+;/, `const MAX_MS = ${seedMs};`);
      const runOpts = seed.name === 'walk-to' ? { args: { place: 'lumbridge' } } : undefined;
      // A walk inside a script can last up to 2 minutes after MAX_MS runs out.
      const run = runner.run(body, seedMs + 150_000, shutdownAc.signal, runOpts);
      activeRun = run;
      let r: Awaited<typeof run>;
      try {
        r = await run;
      } finally {
        if (activeRun === run) activeRun = null;
      }
      const softFail = isSeedSoftFailure(r.output);
      const line = { script: seed.name, exitCode: r.exitCode, timedOut: r.timedOut, softFail, seconds: Math.round(r.durationMs / 1000), result: resultLine(r.output) };
      writeFileSync(join(RAW, `seed-check-${seed.name}.txt`), r.output);
      if (r.exitCode !== 0 || r.timedOut || r.output.includes('── Error ──') || softFail) {
        failed++;
        log(`${seed.name} output tail:\n${r.output.slice(-1500)}`);
      }
      console.log(JSON.stringify(line));
    }
    console.log(JSON.stringify({ scripts: seeds.length, failed, supervisor: s.status() }));
    exitCode = failed === 0 && !shutdownAc.signal.aborted ? 0 : 1;
    await tab.logout().catch(() => false);
  } catch (err) {
    log(`failed: ${redact(err instanceof Error ? err.message : String(err))}`);
  } finally {
    await cleanup();
  }
  process.exit(exitCode);
}

if (import.meta.main) {
  void main();
}
