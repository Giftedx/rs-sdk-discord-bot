// The channel permissions that the bot needs. The invite step of docs/running-the-bot.md lists the
// same names, and src/deploy/docs-facts.test.ts compares the two.
import type { ClientUser, PermissionsString } from 'discord.js';

export interface ChannelPermission {
  /** The name in the settings of Discord. */
  name: string;
  flag: PermissionsString;
  /** What stops without it. null: nobody can see an answer, so the bot cannot serve the channel. */
  without: string | null;
}

const CHANNEL_PERMISSIONS: readonly ChannelPermission[] = [
  { name: 'View Channels', flag: 'ViewChannel', without: null },
  { name: 'Send Messages', flag: 'SendMessages', without: null },
  { name: 'Read Message History', flag: 'ReadMessageHistory', without: 'no reply to a message, and a new status card after each start' },
  { name: 'Add Reactions', flag: 'AddReactions', without: 'no reaction on a message' },
  { name: 'Attach Files', flag: 'AttachFiles', without: 'no status card and no pictures' },
  { name: 'Pin Messages', flag: 'PinMessages', without: 'the status card is not pinned' },
  { name: 'Create Public Threads', flag: 'CreatePublicThreads', without: 'no new thread for the adventure log or the gallery' },
  { name: 'Send Messages in Threads', flag: 'SendMessagesInThreads', without: 'no posts in the adventure log and the gallery' },
];

export interface ChannelWithPermissions {
  permissionsFor?(user: ClientUser): { has(flag: PermissionsString): boolean } | null;
}

/**
 * The permissions that the bot lacks in this channel. Discord.js answers null while it does not know
 * the bot's own member: that is unknown, not missing, so the list is empty.
 */
export function missingPermissions(channel: ChannelWithPermissions, bot: ClientUser | null): ChannelPermission[] {
  const granted = bot && channel.permissionsFor?.(bot);
  return granted ? CHANNEL_PERMISSIONS.filter(p => !granted.has(p.flag)) : [];
}
