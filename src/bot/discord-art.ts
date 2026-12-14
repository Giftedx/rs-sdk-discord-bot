import { type Client, RateLimitError, RequestMethod, Routes } from 'discord.js';
import { IconCache } from '../cards/icons';
import { renderChathead } from '../cards/chathead';
import { renderRouteMap } from '../cards/route-map';
import { bannerSync, type BannerRecord, type Route } from '../discord/banner';
import { createSemaphore } from '../shared/concurrency';
import { avatarSync, type AvatarRecord } from '../discord/avatar';
import { GameArt } from '../discord/game-art';
import type { GameLink } from '../gamelink/link';
import type { OrchestratorDb } from '../orchestrator/db';
import type { BotConfig } from './config';

// Avatar and banner edits share this route. Observe the server's retry time for both.
export function profileEditor(client: Pick<Client, 'rest'>, guildId: string) {
  let retryAt = 0;
  return async (body: { banner: string } | { avatar: string }) => {
    const limited = () => ({ status: 429, retryAfter: retryAt - Date.now() });
    if (Date.now() < retryAt) throw limited();
    try {
      const response = await client.rest.queueRequest({
        fullRoute: Routes.guildMember(guildId, '@me'), method: RequestMethod.Patch, body,
      });
      const member = await response.json() as { banner: string | null; avatar: string | null };
      return { banner: member.banner, avatar: member.avatar, headers: response.headers };
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
      retryAt = Date.now() + Math.max(error.retryAfter, error.timeToReset, error.sublimitTimeout, 1000) + 1000;
      throw limited();
    }
  };
}

// Discord gives the bot one avatar per server, even if several channels share that server.
export function startDiscordArt(client: Client<true>, cfg: BotConfig, art: GameArt,
  attached: readonly { name: string; channelId: string; currentInstruction(): number | null }[], link: GameLink,
  db: Pick<OrchestratorDb, 'getSeen' | 'setSeen'>, stopped: () => boolean, log: (s: string) => void) {
  const servers = new Set<string>();
  const renders = createSemaphore(1);
  const checks: Array<() => Promise<void>> = [];
  const banners = new Map<string, () => Promise<void>>();
  if (cfg.gameAvatar || cfg.gameBanner) for (const { name, channelId, currentInstruction } of attached) {
    const channel = client.channels?.cache?.get(channelId);
    const game = link.guilds.get(name);
    if (!game || !channel || !('guild' in channel) || !channel.guild) continue;
    const guild = channel.guild;
    if (servers.has(guild.id)) {
      log('The first configured channel controls this server profile.');
      continue;
    }
    servers.add(guild.id);
    const edit = profileEditor(client, guild.id);
    if (cfg.gameBanner) {
      const key = 'banner:' + client.user.id + ':' + guild.id;
      const saved = db.getSeen<BannerRecord>(name, key)?.value;
      banners.set(name, bannerSync({
        stopped, log,
        instruction: currentInstruction,
        read: () => game.tabStatus() === 'in_game' ? game.state() : null,
        render: points => renders.acquire(() => renderRouteMap(points)),
        upload: image => edit({ banner: 'data:image/png;base64,' + Buffer.from(image).toString('base64') }),
        saved: guild.members.me && guild.members.me.banner !== saved?.banner ? undefined : saved,
        save: record => db.setSeen(name, key, record),
        route: db.getSeen<Route>(name, 'route')?.value,
        checkpoint: route => db.setSeen(name, 'route', route),
        observe: route => art.observeRoute(name, route),
      }));
    }
    if (!cfg.gameAvatar || !game.chathead) continue;
    const key = 'chathead:' + client.user.id + ':' + guild.id;
    checks.push(avatarSync({
      stopped, log,
      render: head => renders.acquire(() => {
        if (stopped()) throw new Error('Bot stopped');
        return renderChathead(head);
      }),
      read: () => game.tabStatus() === 'in_game' ? game.chathead!() : Promise.resolve(null),
      upload: async avatar => (await edit({ avatar })).avatar,
      load: () => {
        const saved = db.getSeen<AvatarRecord>(name, key)?.value;
        return saved && (!guild.members.me || guild.members.me.avatar === saved.avatar) ? saved : null;
      },
      save: value => db.setSeen(name, key, value),
    }));
  }
  const manager = cfg.gameEmojis ? client.application?.emojis : undefined;
  const icons = manager ? new IconCache({ iconHost: cfg.game.botPageUrl, maxBytes: 65536 }) : undefined;
  let nextSync = 0;
  let nextLook = 0;
  return (now: number, eventGuild?: string) => {
    if (stopped()) return;
    if (eventGuild !== undefined) {
      void banners.get(eventGuild)?.();
      return;
    }
    for (const check of banners.values()) void check();
    if (manager && icons && now >= nextSync) {
      nextSync = now + 30 * 60_000;
      void art.sync({
        list: async () => (await manager.fetch()).values(),
        create: (name, attachment) => manager.create({ name, attachment }),
      }, icons, stopped, log);
    }
    if (now >= nextLook) {
      nextLook = now + 15_000;
      for (const check of checks) void check();
    }
  };
}
