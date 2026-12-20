// Proxy proof: run the unchanged rs-sdk template script in a child process
// through the gamelink proxy, and capture one frame from the game tab.
// Usage (mode demo, a remote game server; read the rules in docs/development.md first).
// The subshell keeps the password out of the rest of the shell session. Add RS_ALLOW_DEMO=1
// before `bun` only after the person who runs the game server agreed:
//   ( set -a; . secrets/account.env; set +a; bun scripts/proxy-proof.ts demo )
// Usage (local stack): RS_ACCOUNT=prooflocal RS_PASSWORD=x bun scripts/proxy-proof.ts local
// (x is a dummy password: the local stack has the login server off and accepts any password.)
// Never type a real password on the command line: it stays in the shell history.
// stdout gets one JSON line, also written to measurements/raw/proof-<mode>.json with the git
// commit and the Chrome path. Progress and the child's output tail go to stderr.
// Exit 0 only when the child exits 0, the tap saw a state, and the child got at least one
// sdk_action_result from the gateway (a refusal of the proxy itself does not count).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTail } from '../src/box/supervise';
import { launchBrowserWithProfile, type ProfiledBrowser } from '../src/gamelink/browser-profile';
import { createActionPolicy } from '../src/gamelink/policy';
import { startProxy, type ProxyHandle } from '../src/gamelink/proxy';
import { openGameTab, safePageUrl, type GameTab } from '../src/gamelink/game-tab';
import { RAW, ROOT, boxChildCommand, boxChildEnv, loadModeConfig, makeRedact, newBootToken, parseMode, provenance, startCountingRelay, waitUntil, type CountingRelay } from './run-helpers';

const IN_GAME_TIMEOUT_MS = 120_000;
const UPSTREAM_TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 120_000;
const CHILD_TAIL_LINES = 25;
const CHILD_KILL_WAIT_MS = 5_000;
// runScript prints this header only when the SDK holds a game state at the end of the run.
const STATE_MARKER = '── State ──';

async function stopChild(c: ReturnType<typeof Bun.spawn>, waitMs = CHILD_KILL_WAIT_MS): Promise<void> {
  if (c.exitCode !== null) return;
  try { c.kill('SIGTERM'); } catch { /* already exited */ }
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exited = await Promise.race([
      c.exited.catch(() => -1).then(() => true),
      new Promise<false>(resolve => { killTimer = setTimeout(() => resolve(false), waitMs); }),
    ]);
    if (!exited) {
      try { c.kill('SIGKILL'); } catch { /* already exited */ }
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          c.exited.catch(() => -1),
          new Promise<void>(resolve => { hardTimer = setTimeout(resolve, waitMs); }),
        ]);
      } finally {
        clearTimeout(hardTimer);
      }
    }
  } finally {
    clearTimeout(killTimer);
  }
}

function readChildHasPassword(pid: number, password: string, childEnv: Record<string, string>): boolean {
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/environ`, 'utf8');
      return raw.split('\0').some(entry => {
        const eq = entry.indexOf('=');
        return eq >= 0 && entry.slice(eq + 1) === password;
      });
    } catch { /* fall back to childEnv if /proc/<pid>/environ is unreadable */ }
  }
  return Object.values(childEnv).some(v => v === password);
}

async function main() {
  const args = process.argv.slice(2);
  const mode = parseMode(args[0]);
  if (!mode || args.length !== 1) {
    console.error('usage: bun scripts/proxy-proof.ts local|demo');
    process.exit(2);
  }

  const config = loadModeConfig(mode);
  const account = config.account.name;
  const password = config.account.password;
  const bootToken = newBootToken();
  const redact = makeRedact(bootToken, password);
  const log = (line: string) => console.error(`[proxy-proof] ${redact(line)}`);

  mkdirSync(RAW, { recursive: true });

  let pb: ProfiledBrowser | null = null;
  let tab: GameTab | null = null;
  let proxy: ProxyHandle | null = null;
  let relay: CountingRelay | null = null;
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let upstreamPoll: ReturnType<typeof setInterval> | null = null;
  let loggedOut = false;
  let exitCode = 1;
  let cleanupPromise: Promise<void> | null = null;

  function cleanup(): Promise<void> {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (upstreamPoll) clearInterval(upstreamPoll);
      if (child) await stopChild(child, 2_000);
      proxy?.setJobActive(false);
      await relay?.stop().catch(() => {});
      await proxy?.stop().catch(() => {});
      if (!loggedOut && tab) {
        loggedOut = true;
        await tab.logout().catch(() => false);
      }
      await tab?.close().catch(() => {});
      await pb?.close().catch(() => {});
    })();
    return cleanupPromise;
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      log(`${sig}: stopping`);
      void cleanup().finally(() => process.exit(130));
    });
  }

  try {
    log(`mode ${mode}, account ${account}, gateway ${safePageUrl(config.gatewayUrl)}, bot page ${safePageUrl(config.botPageUrl)}`);
    pb = await launchBrowserWithProfile(config.chromePath ? { executablePath: config.chromePath } : {});
    const browser = pb.browser;
    tab = await openGameTab({ browser, botPageUrl: config.botPageUrl, account, password, fps: config.fps });
    const t = tab;
    await waitUntil('game tab inGame()', () => t.inGame(), IN_GAME_TIMEOUT_MS);
    await tab.selfCheck();
    log('game tab is in game');

    let tapFrames = 0;
    proxy = await startProxy({
      upstreamUrl: config.gatewayUrl,
      account,
      password,
      bootToken,
      listenPort: config.proxyPort,
      policy: createActionPolicy(),
      onState: () => { tapFrames++; },
    });
    const p = proxy;
    // Count transitions to "connected" to measure upstream connects.
    let upstreamConnects = 0;
    let wasConnected = false;
    upstreamPoll = setInterval(() => {
      const now = p.upstreamConnected();
      if (now && !wasConnected) upstreamConnects++;
      wasConnected = now;
    }, 100);
    await waitUntil('proxy upstreamConnected()', () => p.upstreamConnected(), UPSTREAM_TIMEOUT_MS);
    proxy.setJobActive(true);
    log(`proxy listens on 127.0.0.1:${proxy.port}, upstream connected`);

    // boxChildEnv throws if the game password is in the child environment.
    // The child connects through a relay that counts the sdk_action_result messages it gets.
    relay = startCountingRelay(proxy.port);
    const childEnv = boxChildEnv({ account, bootToken, proxyPort: relay.port, password });

    log('starting child: bun scripts/proof-script.ts');
    child = Bun.spawn(boxChildCommand('scripts/proof-script.ts'), {
      cwd: ROOT,
      env: childEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const c = child;
    const passwordInChildEnv = readChildHasPassword(c.pid, password, childEnv);
    const pipeAc = new AbortController();
    const outputs = Promise.all([
      readTail(c.stdout as ReadableStream<Uint8Array>, 64_000, pipeAc.signal).catch(() => ({ text: '', dropped: 0 })),
      readTail(c.stderr as ReadableStream<Uint8Array>, 64_000, pipeAc.signal).catch(() => ({ text: '', dropped: 0 })),
    ]);
    let childTimer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      c.exited,
      new Promise<'timeout'>(r => { childTimer = setTimeout(() => r('timeout'), CHILD_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(childTimer));
    if (first === 'timeout') {
      log(`child still running after ${CHILD_TIMEOUT_MS / 1000} s; stopping it`);
      await stopChild(c, CHILD_KILL_WAIT_MS);
    }
    proxy.setJobActive(false);
    const childExitCode = c.exitCode ?? -1;
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    const [outTail, errTail] = await Promise.race([
      outputs,
      new Promise<[{ text: string; dropped: number }, { text: string; dropped: number }]>(resolve => {
        pipeTimer = setTimeout(() => {
          pipeAc.abort();
          resolve([{ text: '', dropped: 0 }, { text: '', dropped: 0 }]);
        }, 5_000);
      }),
    ]).finally(() => clearTimeout(pipeTimer));
    const rawOut = outTail.text;
    const rawErr = errTail.text;
    const childSawState = rawOut.includes(STATE_MARKER);
    // All child output that leaves this process goes through redact() first.
    const out = redact(rawOut);
    const err = redact(rawErr);
    writeFileSync(join(RAW, `proof-${mode}-child.log`), `${out}\n--- stderr ---\n${err}`);
    log(`child exited with code ${childExitCode}; output tail (full log measurements/raw/proof-${mode}-child.log):`);
    for (const line of out.trimEnd().split('\n').slice(-CHILD_TAIL_LINES)) console.error(`  | ${line}`);

    const png = await tab.frame('view');
    writeFileSync(join(RAW, `proof-${mode}.png`), png);
    log(`frame written to measurements/raw/proof-${mode}.png`);

    const results = relay.counts();
    const line = JSON.stringify({
      ...(await provenance(browser, config.chromePath)),
      mode,
      childExitCode,
      childSawState,
      tapFrames,
      upstreamConnects,
      passwordInChildEnv,
      framePngBytes: png.byteLength,
      actionResultsFromGateway: results.gateway,
      actionResultsFromProxy: results.proxy,
    });
    console.log(line);
    writeFileSync(join(RAW, `proof-${mode}.json`), `${line}\n`);
    if (results.gateway === 0) log('FAILED the child got no sdk_action_result from the gateway');
    exitCode = childExitCode === 0 && tapFrames > 0 && results.gateway > 0 ? 0 : 1;
    loggedOut = true;
    await tab.logout().catch(() => false);
  } catch (error) {
    log(`failed: ${redact(error instanceof Error ? error.message : String(error))}`);
    exitCode = 1;
  } finally {
    await cleanup();
  }
  process.exit(exitCode);
}

if (import.meta.main) {
  void main();
}
