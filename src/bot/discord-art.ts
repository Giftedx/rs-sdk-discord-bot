import type { Client } from 'discord.js';
import { IconCache } from '../cards/icons';
import { renderChathead } from '../cards/chathead';
import { createSemaphore } from '../shared/concurrency';
import { avatarSync, type AvatarRecord } from '../discord/avatar';
import { GameArt } from '../discord/game-art';
import type { GameLink } from '../gamelink/link';
import type { OrchestratorDb } from '../orchestrator/db';
import type { BotConfig } from './config';

// Discord gives the bot one avatar per server, even if several channels share that server.
export function startDiscordArt(client: Client<true>, cfg: BotConfig, art: GameArt,
  attached: readonly { name: string; channelId: string }[], link: GameLink,
  db: Pick<OrchestratorDb, 'getSeen' | 'setSeen'>, stopped: () => boolean, log: (s: string) => void) {
  const servers = new Set<string>();
  const renders = createSemaphore(1);
  const checks: Array<() => Promise<void>> = [];
  if (cfg.gameAvatar) for (const { name, channelId } of attached) {
    const channel = client.channels?.cache?.get(channelId);
    const game = link.guilds.get(name);
    if (!game?.chathead || !channel || !('guild' in channel) || !channel.guild) continue;
    const guild = channel.guild;
    if (servers.has(guild.id)) {
      log('Another channel already controls this server avatar. The first configured channel keeps it.');
      continue;
    }
    servers.add(guild.id);
    const key = 'chathead:' + client.user.id + ':' + guild.id;
    checks.push(avatarSync({
      stopped, log,
      render: head => renders.acquire(() => {
        if (stopped()) throw new Error('Bot stopped');
        return renderChathead(head);
      }),
      read: () => game.tabStatus() === 'in_game' ? game.chathead!() : Promise.resolve(null),
      upload: async avatar => (await guild.members.editMe({ avatar })).avatar,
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
  return (now: number) => {
    if (stopped()) return;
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
