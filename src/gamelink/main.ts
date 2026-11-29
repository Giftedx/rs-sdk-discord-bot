// The gamelink process: the game parts of every guild (browser, game tab, supervisor, proxy, frame
// store, card tab) behind an authenticated Unix socket (service.ts). It holds the game passwords
// and Chromium. It needs no Discord token and no API key. Start: bun src/gamelink/main.ts
// (docs/running-the-bot.md, "Split mode"). On SIGTERM it logs every account out of the game.
// Operator signals: SIGHUP logs every tab out and in again; SIGUSR1 reconnects every proxy to the
// gateway. A lock file beside the socket stops a second gamelink.
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createShutdownLifecycle } from '../shared/concurrency';
import { loadGameConfig, type GameConfig } from '../shared/game-config';
import { redactSecrets, sanitizeDiscordText } from '../shared/sanitize';
import type { ProfiledBrowser } from './browser-profile';
import { openLocalGameLink, readTokenFile, reconnectAll, relogAll, type LocalGameLink, type LocalLinkOptions } from './link';
import { sdNotify, startWatchdog, type WatchdogHandle } from './sd-notify';
import { acquireLock, lockPathFor, serveGameLink, type ServiceHandle, type ServiceOptions } from './service';

const ROOT = resolve(dirname(import.meta.path), '..', '..');
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface GamelinkMainDeps {
  loadConfig?: () => { cfg: GameConfig; token: string };
  env?: Record<string, string | undefined>;
  acquireLock?: (path: string) => () => void;
  openLink?: (opts: LocalLinkOptions) => Promise<LocalGameLink>;
  serve?: (opts: ServiceOptions) => ServiceHandle;
  notify?: (state: string) => boolean;
  startWatchdog?: (onTick: () => boolean) => WatchdogHandle | null;
  exit?: (code: number) => void;
  safetyTimeoutMs?: number;
  pbCloseSafetyMs?: number;
  writeErr?: (line: string) => void;
  registerSignals?: (handlers: {
    onTerm: () => void;
    onHup: () => void;
    onUsr1: () => void;
    onUncaught: (err: unknown) => void;
    onUnhandled: (err: unknown) => void;
  }) => () => void;
}

export async function runGamelinkMain(deps: GamelinkMainDeps = {}): Promise<{ shutdown: (code: number) => Promise<void> }> {
  const exit = deps.exit ?? (code => process.exit(code));
  const writeErr = deps.writeErr ?? (line => console.error(line));
  const notify = deps.notify ?? (s => sdNotify(s));
  const safetyTimeoutMs = deps.safetyTimeoutMs ?? 28_000;
  const pbCloseSafetyMs = deps.pbCloseSafetyMs ?? 1_500;

  let token = '';
  let cfg: GameConfig;
  const env = deps.env ?? process.env;
  const guildFilter = env.GAMELINK_GUILD?.trim();
  try {
    if (deps.loadConfig) {
      const loaded = deps.loadConfig();
      cfg = loaded.cfg;
      token = loaded.token;
    } else {
      cfg = loadGameConfig(env, ROOT, undefined, guildFilter);
      token = readTokenFile(cfg.tokenFile);
    }
    if (guildFilter) {
      const matched = cfg.guilds.filter(g => g.name === guildFilter);
      if (matched.length === 0) {
        throw new Error(`unknown GAMELINK_GUILD "${guildFilter}" (configured: ${cfg.guilds.map(g => g.name).join(', ')})`);
      }
      cfg = { ...cfg, guilds: matched };
    }
  } catch (err) {
    writeErr(`configuration error: ${errText(err)}`);
    exit(2);
    return { shutdown: async () => {} };
  }

  const secrets = [...cfg.guilds.map(g => g.game.account.password), token].filter(s => s.length >= 4);
  const accounts = cfg.guilds.map(g => g.game.account.name);
  const log = (line: string) => {
    const clean = sanitizeDiscordText(`[gamelink ${new Date().toISOString()}] ${line}`, secrets, accounts, '<account>');
    const out = clean.split('<account>').map(part => redactSecrets(part, accounts, { replacement: '<account>' })).join('<account>');
    writeErr(out);
  };

  let link: LocalGameLink | null = null;
  let activePb: ProfiledBrowser | null = null;
  let releaseLock: (() => void) | null = null;
  let service: ServiceHandle | null = null;
  let watchdog: WatchdogHandle | null = null;
  let unregister = () => {};

  const lifecycle = createShutdownLifecycle({
    capMs: safetyTimeoutMs,
    capOnCapMs: Math.max(2_500, pbCloseSafetyMs + 500),
    onShutdown: () => {
      notify('STOPPING=1');
      watchdog?.stop();
      watchdog = null;
      unregister();
      log('shutting down');
    },
    // A stop that hangs (a browser, a logout) must not keep the process alive.
    onCap: async () => {
      try {
        if (activePb) {
          await Promise.race([
            (activePb.forceKill ? activePb.forceKill() : activePb.close()).catch(() => {}),
            new Promise<void>(r => setTimeout(r, pbCloseSafetyMs)),
          ]);
          try { activePb.profile.dispose(); } catch {}
        } else if (link?.forceClose) {
          await Promise.race([
            link.forceClose().catch(() => {}),
            new Promise<void>(r => setTimeout(r, pbCloseSafetyMs)),
          ]);
        }
      } catch {}
      try { releaseLock?.(); } catch {}
      try {
        if (existsSync(cfg.socketPath) && lstatSync(cfg.socketPath).isSocket()) rmSync(cfg.socketPath, { force: true });
      } catch {}
    },
    cleanup: async () => {
      await service?.stop().catch(() => {});
      await link?.close().catch(err => log(`stop failed: ${errText(err)}`));
      releaseLock?.();
    },
    exit,
  });
  const shutdown = (code: number) => lifecycle.shutdown(code);

  let relogging = false;
  const onTerm = () => { void shutdown(0); };
  const onHup = () => {
    if (!link || lifecycle.isShuttingDown() || relogging) return;
    relogging = true;
    log('SIGHUP: every tab logs out and in again');
    void relogAll(link, log).finally(() => { relogging = false; });
  };
  const onUsr1 = () => {
    if (!link || lifecycle.isShuttingDown()) return;
    log('SIGUSR1: every proxy reconnects to the gateway');
    reconnectAll(link, log);
  };
  const onUncaught = (err: unknown) => { log(`uncaught exception: ${errText(err)}`); void shutdown(1); };
  const onUnhandled = (err: unknown) => { log(`unhandled rejection: ${errText(err)}`); void shutdown(1); };

  unregister = deps.registerSignals
    ? deps.registerSignals({ onTerm, onHup, onUsr1, onUncaught, onUnhandled })
    : (() => {
        process.on('SIGINT', onTerm);
        process.on('SIGTERM', onTerm);
        process.on('SIGHUP', onHup);
        if (process.platform !== 'win32') process.on('SIGUSR1', onUsr1);
        process.on('uncaughtException', onUncaught);
        process.on('unhandledRejection', onUnhandled);
        return () => {
          process.off('SIGINT', onTerm);
          process.off('SIGTERM', onTerm);
          process.off('SIGHUP', onHup);
          if (process.platform !== 'win32') process.off('SIGUSR1', onUsr1);
          process.off('uncaughtException', onUncaught);
          process.off('unhandledRejection', onUnhandled);
        };
      })();

  try {
    releaseLock = (deps.acquireLock ?? acquireLock)(lockPathFor(cfg.socketPath));
  } catch (err) {
    log(`start refused: ${errText(err)}`);
    unregister();
    exit(2);
    return { shutdown };
  }

  try {
    log(`${cfg.guilds.length} guild(s)`);
    const openFn = deps.openLink ?? openLocalGameLink;
    const startPromise = openFn({
      guilds: cfg.guilds,
      idleGuard: cfg.idleGuard,
      cards: cfg.cards,
      log,
      signal: lifecycle.startupSignal,
      onBrowserGone: () => { void shutdown(1); },
      deps: { onBrowser: pb => { activePb = pb; } },
    });
    link = await lifecycle.trackStartup(startPromise, l => { link = l; });
    if (!lifecycle.isShuttingDown()) {
      service = (deps.serve ?? serveGameLink)({ link, socketPath: cfg.socketPath, token, log });
      log(`listening on ${cfg.socketPath}`);
      notify('READY=1');
      watchdog = (deps.startWatchdog ?? (onTick => startWatchdog({ onTick })))(() => !lifecycle.isShuttingDown() && link?.browserConnected?.() !== false);
    }
  } catch (err) {
    if (!lifecycle.isShuttingDown()) log(`start failed: ${errText(err)}`);
    await shutdown(1);
  }
  return { shutdown };
}

if (import.meta.main) {
  void runGamelinkMain();
}
