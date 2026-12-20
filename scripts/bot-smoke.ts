// Smoke test of the bot on the local stack, without Discord and without a paid AI call.
// A scripted model drives the real agent loop: game_state, run_code, look, save_script,
// run_script, finish. The jobs run real rs-sdk code through the proxy in a child process.
// Then the script checks the job flag between jobs and logs out through the page.
// Usage (local stack only): RS_ACCOUNT=smokelocal RS_PASSWORD=x bun scripts/bot-smoke.ts
// It also checks the parts that main.ts wires around the loop: the browser profile on tmpfs,
// the seed scripts, the frame store behind the look tool, the SQLite spend record and a
// snapshot, and a drawn receipt card.
// stdout gets one JSON line. Exit code 0 when every check passed.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'puppeteer';
import { createJobRunner } from '../src/box/job-runner';
import { runInstruction, type AgentDeps } from '../src/agent/loop';
import { readSeeds, seedStore } from '../src/agent/seed';
import { createStore } from '../src/agent/store';
import { isPng } from '../src/cards/icons';
import { launchBrowserWithProfile, type ProfiledBrowser } from '../src/gamelink/browser-profile';
import { openCardTab, type CardTab } from '../src/gamelink/card-tab';
import { createFrameStore } from '../src/gamelink/frame-store';
import { openGameTab, type GameTab } from '../src/gamelink/game-tab';
import { createBudget } from '../src/orchestrator/budget';
import { openDb } from '../src/orchestrator/db';
import { compactState } from '../src/orchestrator/wakes';
import { createActionPolicy } from '../src/gamelink/policy';
import { startProxy, type ProxyHandle } from '../src/gamelink/proxy';
import { createSupervisor, type Supervisor } from '../src/gamelink/supervisor';
import { formatWorldState } from '../vendor/rs-sdk/sdk/formatter';
import type { BotWorldState } from '../vendor/rs-sdk/sdk/types';
import { RAW, ROOT, createScratchDir, loadModeConfig, makeRedact, newBootToken, waitUntil } from './run-helpers';

const log = (line: string) => console.error(`[bot-smoke] ${line}`);
const CLEANUP_WAIT_MS = 10_000;

const CHOP = `await bot.skipTutorial();
const tree = sdk.findNearbyLoc(/^tree$/i);
if (!tree) return 'no tree near';
const r = await bot.chopTree(tree);
return 'chop: ' + r.message;`;

async function main() {
  if (process.argv.slice(2).length > 0) {
    console.error('usage: RS_ACCOUNT=smokelocal RS_PASSWORD=x bun scripts/bot-smoke.ts');
    process.exit(2);
  }
  const config = loadModeConfig('local');
  const bootToken = newBootToken();
  const redact = makeRedact(bootToken, config.account.password);
  const dataDir = createScratchDir('bot-smoke');
  mkdirSync(RAW, { recursive: true });

  const checks: Record<string, boolean | string> = {};
  let pb: ProfiledBrowser | null = null;
  let cards: CardTab | null = null;
  let tab: GameTab | null = null;
  let sup: Supervisor | null = null;
  let proxy: ProxyHandle | null = null;
  let db: ReturnType<typeof openDb> | null = null;
  let frames: ReturnType<typeof createFrameStore> | null = null;
  let activeRun: Promise<unknown> | null = null;
  let exitCode = 1;
  let cleanupPromise: Promise<void> | null = null;
  const shutdownAc = new AbortController();

  function trackRun<T>(run: Promise<T>): Promise<T> {
    activeRun = run;
    return run.finally(() => {
      if (activeRun === run) activeRun = null;
    });
  }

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
      frames?.stop();
      try { db?.close(); } catch { /* already closed */ }
      sup?.stop();
      await proxy?.stop().catch(() => {});
      await cards?.close().catch(() => {});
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
    checks.profileOnTmpfs = pb.profile.onTmpfs;
    const browser: Browser = pb.browser;
    tab = await openGameTab({ browser, botPageUrl: config.botPageUrl, account: config.account.name, password: config.account.password, fps: config.fps });
    const t = tab;
    sup = createSupervisor({ tab, idleGuard: true, log, checkMs: 1_000 });
    sup.start();
    const s = sup;
    await waitUntil('supervisor in_game', () => s.status() === 'in_game', 180_000);
    log('game tab in game');

    let lastState: BotWorldState | null = null;
    let lastAt = 0;
    proxy = await startProxy({
      upstreamUrl: config.gatewayUrl, account: config.account.name, password: config.account.password, bootToken,
      listenPort: 0, policy: createActionPolicy(), onState: (st, at) => { lastState = st as BotWorldState; lastAt = at; },
    });
    const p = proxy;
    await waitUntil('proxy upstream', () => p.upstreamConnected(), 30_000);
    await waitUntil('state tap', () => lastState !== null, 30_000);
    log('proxy up, state tap has a state');

    const flags: boolean[] = [];
    const runner = createJobRunner({
      rootDir: ROOT, scratchDir: join(dataDir, 'jobs'), account: config.account.name, bootToken, secrets: [config.account.password],
      proxy: { port: p.port, setJobActive: a => { flags.push(a); p.setJobActive(a); } },
      boxUser: process.env.BOX_USER || null,
      ...(process.env.BOX_USER ? { bunPath: process.env.BOX_BUN_PATH || '/usr/local/bin/bun' } : {}),
    });
    log(`jobs run as ${process.env.BOX_USER || 'the current user'}`);

    const script = [
      [{ type: 'tool_use', id: 'a1', name: 'game_state', input: {} }],
      [{ type: 'tool_use', id: 'a2', name: 'run_code', input: { code: CHOP, timeout_s: 120 } }],
      [{ type: 'tool_use', id: 'a3', name: 'look', input: {} },
       { type: 'tool_use', id: 'a4', name: 'save_script', input: { name: 'chop-one', description: 'Chop one tree', code: CHOP } }],
      [{ type: 'tool_use', id: 'a5', name: 'run_script', input: { name: 'chop-one', timeout_s: 120 } }],
      [{ type: 'tool_use', id: 'a6', name: 'finish', input: { summary: 'smoke done', status: 'done' } }],
    ];
    const store = createStore(dataDir);
    const expectedSeeds = readSeeds(join(ROOT, 'seed')).length;
    checks.seedScripts = expectedSeeds > 0 && seedStore(store, join(ROOT, 'seed')).length === expectedSeeds && store.listScripts().length === expectedSeeds;
    db = openDb(join(dataDir, 'bot.sqlite'));
    const budget = createBudget(db, 1, { context: () => ({ guild: 'smoke', instructionId: 1 }) });
    frames = createFrameStore({ source: t, log, intervalMs: 2_000 });
    frames.start();
    await waitUntil('a stored frame', () => frames!.latest() !== null, 30_000);
    db.addSnapshot('smoke', compactState(lastState));
    const toolResults: string[] = [];
    const deps: AgentDeps = {
      model: 'scripted', effort: 'low',
      callModel: async params => {
        const last = params.messages.at(-1);
        if (last && last.role === 'user' && Array.isArray(last.content)) toolResults.push(JSON.stringify(last.content));
        const content = script.shift() ?? [{ type: 'text', text: 'out of script' }];
        return { id: 'x', type: 'message', role: 'assistant', model: 'scripted', content, stop_reason: 'tool_use', usage: { input_tokens: 0, output_tokens: 0 } } as never;
      },
      runJob: (code, ms, signal) => trackRun(runner.run(code, ms, signal)),
      store, knowledge: [], apiReference: '',
      gameState: () => (lastState ? formatWorldState(lastState, Date.now() - lastAt, { brief: true }) : 'none'),
      frame: async () => frames!.latest()?.png ?? null,
      spend: budget,
      maxTurns: 10, maxInstructionUsd: 1, onProgress: line => log(`progress: ${line}`),
    };
    const result = await trackRun(runInstruction(deps, 'chop a tree', 'smoke', shutdownAc.signal));
    writeFileSync(join(RAW, 'bot-smoke-tool-results.json'), redact(JSON.stringify(toolResults, null, 2)));
    if (result.lastFrame) writeFileSync(join(RAW, 'bot-smoke.png'), result.lastFrame);

    frames.stop();
    checks.frameStoreFrames = frames.all().length >= 2;
    checks.spendRows = (db.raw.query('SELECT COUNT(*) AS n FROM spend WHERE guild = ?').get('smoke') as { n: number }).n === result.turns;
    checks.snapshot = db.latestSnapshot('smoke') !== null;
    db.close();
    db = null;
    cards = await openCardTab(browser, { iconHost: new URL(config.botPageUrl).origin });
    const receipt = await cards.draw('instruction_receipt', { instruction: 'chop a tree', summary: result.summary, turns: result.turns, costUsd: result.usd });
    writeFileSync(join(RAW, 'bot-smoke-receipt.png'), receipt);
    checks.receiptCard = isPng(receipt);

    checks.finished = result.stopReason === 'finished';
    checks.finishDone = result.finishStatus === 'done';
    checks.gameStateHasPlayer = (toolResults[0] ?? '').includes('Position') || (toolResults[0] ?? '').includes('HP');
    checks.job1Ran = /exit code 0/.test(toolResults[1] ?? '');
    checks.job1Chopped = /chop: /.test(toolResults[1] ?? '');
    checks.lookImage = (toolResults[2] ?? '').includes('"type":"image"');
    checks.job2Ran = /exit code 0/.test(toolResults[3] ?? '');
    checks.flagOnlyDuringJobs = JSON.stringify(flags) === JSON.stringify([true, false, true, false]);
    checks.supervisorInGame = s.status() === 'in_game';

    // Inside a job the flag is on: an action is allowed.
    const allowed = await trackRun(runner.run('const r = await sdk.sendWalk(3222, 3218); return JSON.stringify(r);', 30_000, shutdownAc.signal));
    checks.flagRestoredAfterJob = flags.at(-1) === false;
    checks.walkInsideJobAllowed = allowed.exitCode === 0 && !/blocked by policy/.test(allowed.output);
    log(`walk job output tail: ${allowed.output.slice(-300).replace(/\n/g, ' | ')}`);

    // Between jobs the flag is off: a direct action while no job runs must get "blocked by policy".
    checks.blockedWhenNoJob = await new Promise<boolean>(resolve => {
      let settled = false;
      const ws = new WebSocket(`ws://127.0.0.1:${p.port}`);
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* already closed */ }
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 5_000);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'sdk_connect', username: config.account.name, password: bootToken, mode: 'control', clientId: 'smoke-probe' }));
      });
      ws.addEventListener('message', ev => {
        let msg: { type?: string; actionId?: number; result?: { success?: boolean; message?: string } };
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg.type === 'sdk_connected') {
          ws.send(JSON.stringify({ type: 'sdk_action', actionId: 999, action: { type: 'walkTo', x: 3222, z: 3218, running: true } }));
        } else if (msg.type === 'sdk_action_result' && msg.actionId === 999) {
          done(msg.result?.success === false && /^blocked by policy/.test(msg.result.message ?? ''));
        }
      });
      ws.addEventListener('error', () => done(false));
      ws.addEventListener('close', () => done(false));
    });

    // With a box user, a job must not read a file that only the bot user can read.
    if (process.env.BOX_USER) {
      const secretFile = join(dataDir, 'secret-probe.txt');
      writeFileSync(secretFile, 'probe-secret-value', { mode: 0o600 });
      const probe = await trackRun(runner.run(`const f = await Bun.file(${JSON.stringify(secretFile)}).text().catch(e => 'DENIED ' + e.code); return f;`, 30_000, shutdownAc.signal));
      checks.boxCannotReadBotFile = /DENIED/.test(probe.output) && !probe.output.includes('probe-secret-value');
      const env = await trackRun(runner.run(
        `try { return require('node:fs').readFileSync('/proc/${process.pid}/environ', 'utf8').length > 0 ? 'READ' : 'EMPTY'; } catch (e) { return 'DENIED ' + ((e && (e as { code?: string }).code) || String(e)); }`,
        30_000,
        shutdownAc.signal,
      )).catch(() => null);
      checks.boxCannotReadParentEnv = env !== null && /DENIED (?:EACCES|EPERM|ENOENT)/.test(env.output) && !env.output.includes('READ');
    }

    checks.logout = await t.logout();
    const results = { checks, stopReason: result.stopReason, turns: result.turns };
    console.log(JSON.stringify(results));
    exitCode = Object.values(checks).every(v => v === true) ? 0 : 1;
  } catch (err) {
    log(`failed: ${redact(err instanceof Error ? err.message : String(err))}`);
    console.log(JSON.stringify({ checks, error: true }));
  } finally {
    await cleanup();
  }
  process.exit(exitCode);
}

if (import.meta.main) {
  void main();
}
