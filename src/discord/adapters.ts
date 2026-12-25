// discord.js implementations of the small channel interfaces. No logic here beyond the mapping.
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  ThreadAutoArchiveDuration,
  type Message,
  type MessageCreateOptions,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextChannel,
  type ThreadChannel,
  type User,
} from 'discord.js';
import { createRateLimit } from '../shared/concurrency';
import { asBuffer } from '../shared/runtime';
import type { LogThread, LogThreadHost } from './adventure-log';
import type { PostChannel } from './posts';
import type { ReactionInput } from './queue-votes';
import { MAX_CARD_BUTTONS, RECENT_CARD_LOOKUP, type CardButton, type CardChannel, type CardMessage, type RecentMessage } from './status-card';

const NO_PINGS = { parse: [] as [] };

function silentFlags(silent: boolean | undefined) {
  return silent ? { flags: MessageFlags.SuppressNotifications as const } : {};
}

/** Discord refuses a description of more than 1024 characters. */
const ALT_MAX = 1000;

/** A picture for a message. `alt` says what it shows, for players who use a screen reader. Clean it first. */
export function pictureFile(bytes: Uint8Array, name: string, alt: string): AttachmentBuilder {
  const flat = alt.replace(/[*`]/g, '').replace(/\s+/g, ' ').trim();
  // The cut can land inside an emoji. Drop the half that is left.
  const description = flat.length > ALT_MAX ? `${flat.slice(0, ALT_MAX - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : flat;
  return new AttachmentBuilder(asBuffer(bytes), { name, ...(description ? { description } : {}) });
}

function pngFiles(pngs: (Uint8Array | undefined)[], base: string, alt: string): AttachmentBuilder[] {
  const list = pngs.filter((p): p is Uint8Array => p !== undefined).slice(0, 10);
  return list.map((p, i) => pictureFile(p, i === 0 ? `${base}.png` : `${base}-${i + 1}.png`, i === 0 ? alt : `${alt} (picture ${i + 1})`));
}

function cardPayload(msg: CardMessage, keepAttachment = false) {
  const rows: CardButton[][] = [];
  for (const b of msg.buttons.slice(0, MAX_CARD_BUTTONS)) {
    const row = rows.at(-1);
    if (!row || row.length === 5 || b.newRow) rows.push([b]);
    else row.push(b);
  }
  const components = rows.map(row => new ActionRowBuilder<ButtonBuilder>().addComponents(row.map((b) => {
    const button = b.url
      ? new ButtonBuilder().setURL(b.url).setLabel(b.label).setStyle(ButtonStyle.Link)
      : new ButtonBuilder()
          .setCustomId(b.id)
          .setLabel(b.label)
          .setStyle(b.danger ? ButtonStyle.Danger : b.primary ? ButtonStyle.Primary : ButtonStyle.Secondary);
    return b.emojiId ? button.setEmoji({ id: b.emojiId }) : button;
  })));
  const base = { content: msg.content, components, allowedMentions: NO_PINGS };
  // discord.js turns any `files` array, even an empty one, into an explicit `attachments` list, and
  // Discord removes every attachment that list leaves out. To keep the frame, send no `files` key.
  if (keepAttachment) return base;
  return { ...base, files: msg.frame ? [pictureFile(msg.frame, msg.attachmentName ?? 'frame.png', msg.alt ?? 'The game view of the account.')] : [] };
}

/** The custom ids of the buttons in the action rows of a message. Link buttons have none. */
function buttonIds(m: Message): string[] {
  const ids: string[] = [];
  for (const row of m.components) {
    if (row.type !== ComponentType.ActionRow) continue;
    for (const c of row.components) {
      if (c.type === ComponentType.Button && c.customId) ids.push(c.customId);
    }
  }
  return ids;
}

// Retry only an explicit rejection. Retrying a network timeout could send a duplicate card.
async function withButtonFallback<T>(msg: CardMessage, write: (value: CardMessage) => Promise<T>): Promise<T> {
  try { return await write(msg); }
  catch (err) {
    const code = (err as { code?: number })?.code;
    if ((code !== 50035 && code !== 10014) || !msg.buttons.some(b => b.emojiId)) throw err;
    return write({ ...msg, buttons: msg.buttons.map(({ emojiId, ...button }) => button) });
  }
}

export function cardChannel(channel: TextChannel): CardChannel {
  return {
    async fetchPinned() {
      const own = channel.client.user?.id;
      const out: RecentMessage[] = [];
      let before: Date | undefined;
      for (let page = 0; page < 5; page++) {
        const pins = await channel.messages.fetchPins({ limit: 50, ...(before ? { before } : {}) });
        for (const p of pins.items) {
          if (p.message.author.id === own) out.push({ id: p.message.id, content: p.message.content, buttonIds: buttonIds(p.message) });
        }
        if (!pins.hasMore || pins.items.length === 0) break;
        before = pins.items[pins.items.length - 1]!.pinnedAt;
      }
      return out;
    },
    async fetchRecent() {
      const own = channel.client.user?.id;
      // One page only: the card reads it once per start, when no pinned card is found (again on the next write after a failed read).
      const page = await channel.messages.fetch({ limit: RECENT_CARD_LOOKUP });
      const out: RecentMessage[] = [];
      for (const m of page.values()) {
        if (m.author.id === own) out.push({ id: m.id, content: m.content, buttonIds: buttonIds(m) });
      }
      return out;
    },
    async send(msg) {
      const m = await withButtonFallback(msg, value => channel.send(cardPayload(value) as MessageCreateOptions));
      return m.id;
    },
    async edit(id, msg, opts) {
      // attachments: [] removes the old frame when replacing or clearing. With keepAttachment the payload has
      // neither `attachments` nor `files`, so Discord keeps the uploaded frame and nothing is re-uploaded.
      await withButtonFallback(msg, value => {
        const payload = cardPayload(value, opts?.keepAttachment);
        return channel.messages.edit(id, opts?.keepAttachment ? payload : { ...payload, attachments: [] });
      });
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
      const m = await t.send({ content, files: pngFiles([opts?.png, ...(opts?.extra ?? [])], 'frame', `Picture for: ${content}`), allowedMentions: NO_PINGS, ...silentFlags(opts?.silent) });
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
      const files = pngFiles([png, ...(opts?.extra ?? [])], 'card', opts?.alt ?? `Picture for: ${content}`);
      const sent = await channel.send({ content, files, allowedMentions: NO_PINGS, ...silentFlags(opts?.silent) });
      // The main post already succeeded. A missing reaction permission cannot cause a second post.
      if (opts?.reaction) void sent.react(opts.reaction).catch(() => {});
    },
  };
}

const defaultReactionLimiter = createRateLimit(5, 10_000, Date.now, 512);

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
