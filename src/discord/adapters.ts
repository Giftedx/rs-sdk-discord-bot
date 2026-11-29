// discord.js implementations of the small channel interfaces. No logic here beyond the mapping.
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ThreadAutoArchiveDuration,
  type MessageCreateOptions,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextChannel,
  type ThreadChannel,
  type User,
} from 'discord.js';
import type { LogThread, LogThreadHost } from './adventure-log';
import type { PostChannel } from './posts';
import type { ReactionInput } from './queue-votes';
import type { CardChannel, CardMessage } from './status-card';

const NO_PINGS = { parse: [] as [] };
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function silentFlags(silent: boolean | undefined) {
  return silent ? { flags: MessageFlags.SuppressNotifications as const } : {};
}

function pngFiles(pngs: (Uint8Array | undefined)[], base: string): AttachmentBuilder[] {
  const list = pngs.filter((p): p is Uint8Array => p !== undefined).slice(0, 10);
  return list.map((p, i) => new AttachmentBuilder(asBuffer(p), { name: i === 0 ? `${base}.png` : `${base}-${i + 1}.png` }));
}

function cardPayload(msg: CardMessage, keepAttachment = false) {
  const capped = msg.buttons.slice(0, 10);
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < capped.length; i += 5) {
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        capped.slice(i, i + 5).map((b) =>
          b.url
            ? new ButtonBuilder().setURL(b.url).setLabel(b.label).setStyle(ButtonStyle.Link)
            : new ButtonBuilder()
                .setCustomId(b.id)
                .setLabel(b.label)
                .setStyle(b.danger ? ButtonStyle.Danger : ButtonStyle.Secondary),
        ),
      ),
    );
  }
  const files = !keepAttachment && msg.frame ? [new AttachmentBuilder(asBuffer(msg.frame), { name: 'frame.png' })] : [];
  return { content: msg.content, components, files, allowedMentions: NO_PINGS };
}

export function cardChannel(channel: TextChannel): CardChannel {
  return {
    async fetchPinned() {
      const own = channel.client.user?.id;
      const out: { id: string; content: string }[] = [];
      let before: Date | undefined;
      for (let page = 0; page < 5; page++) {
        const pins = await channel.messages.fetchPins({ limit: 50, ...(before ? { before } : {}) });
        for (const p of pins.items) {
          if (p.message.author.id === own) out.push({ id: p.message.id, content: p.message.content });
        }
        if (!pins.hasMore || pins.items.length === 0) break;
        before = pins.items[pins.items.length - 1]!.pinnedAt;
      }
      return out;
    },
    async send(msg) {
      const m = await channel.send(cardPayload(msg) as MessageCreateOptions);
      return m.id;
    },
    async edit(id, msg, opts) {
      const payload = cardPayload(msg, opts?.keepAttachment);
      // attachments: [] removes the old frame when replacing or clearing; omit it when keepAttachment is true to avoid re-uploading.
      await channel.messages.edit(id, opts?.keepAttachment ? payload : { ...payload, attachments: [] });
    },
    async pin(id) {
      await channel.messages.pin(id);
    },
  };
}

function logThread(t: ThreadChannel, channel: TextChannel): LogThread {
  const url = t.url ?? (channel.guildId ? `https://discord.com/channels/${channel.guildId}/${t.id}` : null);
  return {
    id: t.id,
    url,
    async send(content, opts) {
      const m = await t.send({ content, files: pngFiles([opts?.png, ...(opts?.extra ?? [])], 'frame'), allowedMentions: NO_PINGS, ...silentFlags(opts?.silent) });
      return m.id;
    },
    async edit(id, content) {
      await t.messages.edit(id, { content, allowedMentions: NO_PINGS });
    },
  };
}

export function logThreadHost(channel: TextChannel): LogThreadHost {
  return {
    async findThread(name) {
      const active = await channel.threads.fetchActive();
      let t = active.threads.find((x) => x.name === name && x.parentId === channel.id && !x.locked);
      if (!t) {
        // The archived threads come in pages. Read up to 10 pages of 100.
        let before: ThreadChannel | undefined;
        for (let page = 0; page < 10 && !t; page++) {
          const archived = await channel.threads.fetchArchived({ type: 'public', limit: 100, ...(before ? { before } : {}) });
          t = archived.threads.find((x) => x.name === name && (!x.parentId || x.parentId === channel.id) && !x.locked);
          if (!archived.hasMore || archived.threads.size === 0) break;
          before = archived.threads.last();
        }
      }
      return t ? logThread(t, channel) : null;
    },
    async createThread(name) {
      const t = await channel.threads.create({ name, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
      return logThread(t, channel);
    },
  };
}

export function postChannel(channel: TextChannel): PostChannel {
  return {
    async send(content, png, opts) {
      const files = pngFiles([png, ...(opts?.extra ?? [])], 'card');
      await channel.send({ content, files, allowedMentions: NO_PINGS, ...silentFlags(opts?.silent) });
    },
  };
}

export function createReactionRateLimiter(max = 5, windowMs = 10_000, now: () => number = Date.now, maxTrackedKeys = 512) {
  const cap = Math.max(1, maxTrackedKeys);
  const hits = new Map<string, number[]>();
  return (userId: string): boolean => {
    const t = now();
    const cutoff = t - windowMs;
    const prev = hits.get(userId);
    const list = prev ? prev.filter((x) => x > cutoff) : [];
    if (prev !== undefined) hits.delete(userId);
    if (list.length >= max) {
      hits.set(userId, list);
      return false;
    }
    list.push(t);
    hits.set(userId, list);
    if (hits.size > cap) {
      for (const [k, ts] of hits) {
        if (ts.every((x) => x <= cutoff)) hits.delete(k);
      }
      while (hits.size > cap) {
        hits.delete(hits.keys().next().value!);
      }
    }
    return true;
  };
}

const defaultReactionLimiter = createReactionRateLimiter();

export interface ReactionInputOptions {
  shouldCheckUser?: (messageId: string, emoji: string | null) => boolean;
  allowUser?: (userId: string) => boolean;
}

/** Maps a messageReactionAdd event to the input of QueueVotes.onReaction without fetching the message. */
export async function reactionInput(
  reaction: MessageReaction | PartialMessageReaction,
  user: User | PartialUser,
  shouldCheckUserOrOpts?: ((messageId: string, emoji: string | null) => boolean) | ReactionInputOptions,
): Promise<ReactionInput | null> {
  try {
    const messageId = reaction.message.id;
    const emoji = reaction.emoji.name;
    const opts = typeof shouldCheckUserOrOpts === 'function'
      ? { shouldCheckUser: shouldCheckUserOrOpts }
      : (shouldCheckUserOrOpts ?? {});
    if (opts.shouldCheckUser && !opts.shouldCheckUser(messageId, emoji)) return null;
    const allow = opts.allowUser ?? defaultReactionLimiter;
    if (typeof user.id === 'string' && user.id.length > 0 && !allow(user.id)) return null;
    const u = user.partial ? await user.fetch() : user;
    return { messageId, userId: u.id, userIsBot: u.bot, emoji };
  } catch {
    return null;
  }
}
