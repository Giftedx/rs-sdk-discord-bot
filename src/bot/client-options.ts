// Discord.js client options: bounded caches and sweepers so long-running bot sessions do not
// accumulate unbounded messages, reactions, users, members, or unused guild sub-caches in RAM.
import { Client, GatewayIntentBits, Options, Partials, SimpleShardingStrategy, type ClientOptions } from 'discord.js';

export const DISCORD_CACHE_LIMITS = {
  MessageManager: 50,
  ReactionManager: 20,
  ReactionUserManager: 0,
  UserManager: 100,
  GuildMemberManager: {
    maxSize: 100,
    keepOverLimit: (member: { id: string; client: { user: { id: string } | null } }) =>
      member.id === member.client.user?.id,
  },
  PresenceManager: 0,
  VoiceStateManager: 0,
  StageInstanceManager: 0,
  GuildEmojiManager: 0,
  GuildStickerManager: 0,
  GuildBanManager: 0,
  GuildInviteManager: 0,
  GuildScheduledEventManager: 0,
  ThreadMemberManager: 0,
  AutoModerationRuleManager: 0,
  EntitlementManager: 0,
  PollManager: 0,
  PollAnswerManager: 0,
} as const;

export const DISCORD_SWEEPERS: NonNullable<ClientOptions['sweepers']> = {
  ...Options.DefaultSweeperSettings,
  messages: {
    interval: 300,
    lifetime: 900,
  },
  reactions: {
    interval: 300,
    filter: () => () => true,
  },
  users: {
    interval: 3_600,
    filter: () => user => user.id !== user.client.user?.id,
  },
};

export function discordClientOptions(content: boolean): ClientOptions {
  return {
    // Retry profile edits with the latest game state instead of queuing a stale image.
    rest: {
      rejectOnRateLimit: ({ method, route }) =>
        method === 'PATCH' && route.replace('%40', '@') === '/guilds/:id/members/@me',
    },
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      ...(content ? [GatewayIntentBits.MessageContent] : []),
    ],
    // Reactions on messages from before the start arrive as partials (queue votes).
    partials: [Partials.Message, Partials.Reaction, Partials.User],
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      ...DISCORD_CACHE_LIMITS,
    }),
    sweepers: DISCORD_SWEEPERS,
  };
}

/**
 * A Discord client that stays off after destroy(). In discord.js 14, a shard that waits between two
 * connections connects again after destroy(). Each login try uses a new client, so without this an
 * old one could come back and handle every message a second time.
 */
export function createDiscordClient(content: boolean): Client {
  let off = false;
  const client = new Client({
    ...discordClientOptions(content),
    ws: {
      buildStrategy: manager => {
        // A shard asks for its session before each connection.
        const { retrieveSessionInfo } = manager.options;
        manager.options.retrieveSessionInfo = id => (off ? new Promise(() => {}) : retrieveSessionInfo(id));
        return new SimpleShardingStrategy(manager);
      },
    },
  });
  const destroy = client.destroy.bind(client);
  client.destroy = () => {
    off = true;
    return destroy();
  };
  return client;
}
