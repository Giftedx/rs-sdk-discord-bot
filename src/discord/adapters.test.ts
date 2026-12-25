import { describe, expect, test } from 'bun:test';
import {
  AttachmentBuilder,
  ButtonStyle,
  Client,
  MessageFlags,
  MessageManager,
  ThreadAutoArchiveDuration,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type TextChannel,
  type User,
} from 'discord.js';
import { createRateLimit } from '../shared/concurrency';
import { cardChannel, logThreadHost, pictureFile, postChannel, reactionInput } from './adapters';
import { RECENT_CARD_LOOKUP } from './status-card';

describe('cardChannel', () => {
  test('fetchPinned paginates and keeps only own messages', async () => {
    const calls: unknown[] = [];
    const d1 = new Date(1000);
    const channel = {
      client: { user: { id: 'bot-1' } },
      messages: {
        fetchPins: async (opts: { limit: number; before?: Date }) => {
          calls.push(opts);
          if (!opts.before) {
            return {
              hasMore: true,
              items: [
                { message: { id: 'm1', author: { id: 'bot-1' }, content: 'mine 1', components: [] }, pinnedAt: d1 },
                { message: { id: 'm2', author: { id: 'user-9' }, content: 'not mine', components: [] }, pinnedAt: d1 },
              ],
            };
          }
          return {
            hasMore: false,
            items: [{ message: { id: 'm3', author: { id: 'bot-1' }, content: 'mine 2', components: [] }, pinnedAt: new Date(500) }],
          };
        },
      },
    } as unknown as TextChannel;

    const cc = cardChannel(channel);
    expect(await cc.fetchPinned()).toEqual([
      { id: 'm1', content: 'mine 1', buttonIds: [] },
      { id: 'm3', content: 'mine 2', buttonIds: [] },
    ]);
    expect(calls).toEqual([{ limit: 50 }, { limit: 50, before: d1 }]);
  });

  test('fetchPinned keeps the button ids of own pinned messages, so the card lookup can require the Status button', async () => {
    // Real discord.js MessageManager: only the REST call is stubbed, so the test sees real Message objects.
    const client = new Client({ intents: [] });
    const gets: string[] = [];
    const raw = (id: string, authorId: string, content: string, components: unknown[] = []) => ({
      id,
      channel_id: 'c1',
      content,
      author: { id: authorId, username: authorId, discriminator: '0' },
      attachments: [],
      embeds: [],
      components,
      timestamp: new Date(0).toISOString(),
      type: 0,
    });
    const row = (...buttons: Record<string, unknown>[]) => ({ type: 1, components: buttons });
    (client.rest as unknown as { get: unknown }).get = async (route: string) => {
      gets.push(route);
      return {
        has_more: false,
        items: [
          { pinned_at: new Date(2000).toISOString(), message: raw('m3', 'bot-1', 'The [status card] shows my HP.') },
          { pinned_at: new Date(1500).toISOString(), message: raw('m2', 'user-9', '**Status** [status card]', [row({ type: 2, style: 2, custom_id: 'status', label: 'Status' })]) },
          {
            pinned_at: new Date(1000).toISOString(),
            message: raw('m1', 'bot-1', '**Status** [status card]', [
              row({ type: 2, style: 2, custom_id: 'status', label: 'Status' }, { type: 2, style: 5, url: 'https://discord.com/channels/1/2', label: 'Log' }),
            ]),
          },
        ],
      };
    };
    try {
      const host: Record<string, unknown> = { client, id: 'c1' };
      const RealMessageManager = MessageManager as unknown as new (channel: unknown) => MessageManager;
      host.messages = new RealMessageManager(host);
      (client as unknown as { user: unknown }).user = { id: 'bot-1' };
      const cc = cardChannel(host as unknown as TextChannel);
      expect(await cc.fetchPinned()).toEqual([
        { id: 'm3', content: 'The [status card] shows my HP.', buttonIds: [] },
        { id: 'm1', content: '**Status** [status card]', buttonIds: ['status'] },
      ]);
      expect(gets).toEqual(['/channels/c1/messages/pins']);
    } finally {
      await client.destroy();
    }
  });

  test('fetchRecent reads one page of the newest 50 channel messages and keeps only own messages with their button ids', async () => {
    // Real discord.js MessageManager: only the REST call is stubbed, so the test sees the request and real Message objects.
    const client = new Client({ intents: [] });
    const gets: { route: string; query: string }[] = [];
    const author = (id: string) => ({ id, username: id, discriminator: '0' });
    const raw = (id: string, authorId: string, content: string, components: unknown[] = []) => ({
      id,
      channel_id: 'c1',
      content,
      author: author(authorId),
      attachments: [],
      embeds: [],
      components,
      timestamp: new Date(0).toISOString(),
      type: 0,
    });
    const row = (...buttons: Record<string, unknown>[]) => ({ type: 1, components: buttons });
    (client.rest as unknown as { get: unknown }).get = async (route: string, o: { query?: URLSearchParams }) => {
      gets.push({ route, query: o.query?.toString() ?? '' });
      // Discord returns the newest message first.
      return [
        raw('m4', 'bot-1', 'I am chopping trees.'),
        raw('m3', 'user-9', `**Status** [status card]`, [row({ type: 2, style: 2, custom_id: 'status', label: 'Status' })]),
        raw('m2', 'bot-1', '**Working on** (from someone): chop', [row({ type: 2, style: 4, custom_id: 'stop:1', label: 'Stop' })]),
        raw('m1', 'bot-1', '**Status** [status card]', [
          row({ type: 2, style: 2, custom_id: 'status', label: 'Status' }, { type: 2, style: 5, url: 'https://discord.com/channels/1/2', label: 'Log' }),
          row({ type: 2, style: 2, custom_id: 'skills', label: 'Skills' }),
        ]),
      ];
    };
    try {
      const host: Record<string, unknown> = { client, id: 'c1' };
      const RealMessageManager = MessageManager as unknown as new (channel: unknown) => MessageManager;
      host.messages = new RealMessageManager(host);
      (client as unknown as { user: unknown }).user = { id: 'bot-1' };
      const cc = cardChannel(host as unknown as TextChannel);
      expect(await cc.fetchRecent()).toEqual([
        { id: 'm4', content: 'I am chopping trees.', buttonIds: [] },
        { id: 'm2', content: '**Working on** (from someone): chop', buttonIds: ['stop:1'] },
        { id: 'm1', content: '**Status** [status card]', buttonIds: ['status', 'skills'] },
      ]);
      expect(gets).toEqual([{ route: '/channels/c1/messages', query: `limit=${RECENT_CARD_LOOKUP}` }]);
      expect(RECENT_CARD_LOOKUP).toBe(50);
    } finally {
      await client.destroy();
    }
  });

  test('send omits ActionRow when buttons are empty and supports up to 3 ActionRows (15 buttons)', async () => {
    const sent: Record<string, unknown>[] = [];
    const channel = {
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
        return { id: `id-${sent.length}` };
      },
      messages: { edit: async () => {}, pin: async () => {}, fetchPins: async () => ({ hasMore: false, items: [] }) },
    } as unknown as TextChannel;

    const cc = cardChannel(channel);
    expect(await cc.send({ content: 'no buttons', buttons: [] })).toBe('id-1');
    expect(sent[0]!.components).toEqual([]);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [] });

    const buttons = [
      { id: 'b1', label: 'Status' },
      { id: 'b2', label: 'Stop', danger: true },
      { id: 'b3', label: 'Log', url: 'https://discord.com/channels/1/2' },
      { id: 'b4', label: 'Four' },
      { id: 'b5', label: 'Five' },
      { id: 'b6', label: 'Six' },
      { id: 'b7', label: 'Seven' },
      { id: 'b8', label: 'Eight' },
      { id: 'b9', label: 'Nine' },
      { id: 'b10', label: 'Ten' },
      { id: 'b11', label: 'Eleven' },
      { id: 'b12', label: 'Twelve' },
      { id: 'b13', label: 'Thirteen' },
      { id: 'b14', label: 'Fourteen' },
      { id: 'b15', label: 'Fifteen' },
      { id: 'b16', label: 'Sixteen (ignored)' },
    ];
    expect(await cc.send({ content: 'many buttons', frame: new Uint8Array([1, 2]), attachmentName: 'status.png', buttons })).toBe('id-2');
    const rows = sent[1]!.components as { components: { data: Record<string, unknown> }[] }[];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.components).toHaveLength(5);
    expect(rows[1]!.components).toHaveLength(5);
    expect(rows[2]!.components).toHaveLength(5);
    expect(rows[0]!.components[0]!.data.style).toBe(ButtonStyle.Secondary);
    expect(rows[0]!.components[1]!.data.style).toBe(ButtonStyle.Danger);
    expect(rows[0]!.components[2]!.data.style).toBe(ButtonStyle.Link);

    // A button can start a new row before the row is full, and one button can stand out.
    await cc.send({ content: 'two groups', buttons: [
      { id: 'b1', label: 'What next?', primary: true }, { id: 'b2', label: 'Status' }, { id: 'b3', label: 'Skills', newRow: true }, { id: 'b4', label: 'Bank' },
    ] });
    const groups = sent[2]!.components as typeof rows;
    expect(groups.map(r => r.components.map(b => b.data.label))).toEqual([['What next?', 'Status'], ['Skills', 'Bank']]);
    expect(groups[0]!.components.map(b => b.data.style)).toEqual([ButtonStyle.Primary, ButtonStyle.Secondary]);
    expect((sent[1]!.files as AttachmentBuilder[])[0]!.name).toBe('status.png');
  });

  test('edit omits the attachments and files keys when keepAttachment is true, and clears attachments otherwise', async () => {
    const edits: { id: string; payload: Record<string, unknown> }[] = [];
    const pinned: string[] = [];
    const channel = {
      messages: {
        edit: async (id: string, payload: Record<string, unknown>) => {
          edits.push({ id, payload });
        },
        pin: async (id: string) => {
          pinned.push(id);
        },
      },
    } as unknown as TextChannel;

    const cc = cardChannel(channel);
    const frame = new Uint8Array([9, 8]);
    await cc.edit('m1', { content: 'c1', frame, buttons: [] });
    expect(edits[0]!.payload.attachments).toEqual([]);
    expect(edits[0]!.payload.files).toHaveLength(1);
    expect((edits[0]!.payload.files as AttachmentBuilder[])[0]!.name).toBe('frame.png');

    await cc.edit('m1', { content: 'c2', frame, buttons: [] }, { keepAttachment: true });
    expect('attachments' in edits[1]!.payload).toBe(false);
    // An empty `files` array would become `attachments: []` in discord.js and delete the frame.
    expect('files' in edits[1]!.payload).toBe(false);

    await cc.edit('m1', { content: 'c3', buttons: [] });
    expect(edits[2]!.payload.attachments).toEqual([]);
    expect(edits[2]!.payload.files).toEqual([]);

    await cc.pin('m1');
    expect(pinned).toEqual(['m1']);
  });

  test('status card edits keep, replace or clear the frame attachment in the REST PATCH body sent to Discord', async () => {
    // Real discord.js MessageManager: only the REST call is stubbed, so the test sees the wire body.
    const client = new Client({ intents: [] });
    const patches: { body: { attachments?: { id: string }[] }; files: unknown[] }[] = [];
    (client.rest as unknown as { patch: unknown }).patch = async (_route: string, o: { body: { attachments?: { id: string }[] }; files?: unknown[] }) => {
      patches.push({ body: o.body, files: o.files ?? [] });
      return {
        id: 'm1',
        channel_id: 'c1',
        content: '',
        author: { id: 'bot-1', username: 'bot', discriminator: '0' },
        attachments: [],
        embeds: [],
        timestamp: new Date(0).toISOString(),
        type: 0,
      };
    };
    try {
      const host: Record<string, unknown> = { client, id: 'c1' };
      // The constructor is protected in the typings; a channel normally creates its own manager.
      const RealMessageManager = MessageManager as unknown as new (channel: unknown) => MessageManager;
      host.messages = new RealMessageManager(host);
      const cc = cardChannel(host as unknown as TextChannel);
      const frame = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

      // Text-only change, same frame: Discord keeps every attachment when `attachments` is absent.
      await cc.edit('m1', { content: 'idle', frame, buttons: [] }, { keepAttachment: true });
      expect(patches[0]!.body.attachments).toBeUndefined();
      expect(patches[0]!.files).toHaveLength(0);

      // New frame: the old attachment is dropped and exactly one new file is listed.
      await cc.edit('m1', { content: 'running', frame, buttons: [] });
      expect(patches[1]!.body.attachments).toEqual([expect.objectContaining({ id: '0' })]);
      expect(patches[1]!.body.attachments).toHaveLength(1);
      expect(patches[1]!.files).toHaveLength(1);

      // No frame: every attachment is removed.
      await cc.edit('m1', { content: 'no frame', buttons: [] });
      expect(patches[2]!.body.attachments).toEqual([]);
      expect(patches[2]!.files).toHaveLength(0);
    } finally {
      await client.destroy();
    }
  });
});

describe('logThreadHost', () => {
  test('findThread checks active threads then archived pages, ignoring locked threads', async () => {
    const sent: Record<string, unknown>[] = [];
    const edited: { id: string; payload: Record<string, unknown> }[] = [];
    const targetThread = {
      name: 'adventure-log',
      parentId: 'ch-1',
      locked: false,
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
        return { id: 'msg-1' };
      },
      messages: {
        edit: async (id: string, payload: Record<string, unknown>) => {
          edited.push({ id, payload });
        },
      },
    };
    const lockedThread = { name: 'adventure-log', parentId: 'ch-1', locked: true };
    const created: unknown[] = [];

    const channel = {
      id: 'ch-1',
      threads: {
        fetchActive: async () => ({
          threads: {
            find: (fn: (t: unknown) => boolean) => [lockedThread].find(fn),
          },
        }),
        fetchArchived: async () => ({
          hasMore: false,
          threads: {
            size: 1,
            find: (fn: (t: unknown) => boolean) => [targetThread].find(fn),
            last: () => targetThread,
          },
        }),
        create: async (opts: unknown) => {
          created.push(opts);
          return targetThread;
        },
      },
    } as unknown as TextChannel;

    const host = logThreadHost(channel);
    const found = await host.findThread('adventure-log');
    expect(found).not.toBeNull();
    expect(await found!.send('hello', { png: new Uint8Array([1]), silent: true })).toBe('msg-1');
    expect(sent[0]!.flags).toBe(MessageFlags.SuppressNotifications);
    expect(sent[0]!.allowedMentions).toEqual({ parse: [] });
    expect((sent[0]!.files as AttachmentBuilder[])[0]!.name).toBe('frame.png');

    await found!.edit!('msg-1', 'updated');
    expect(edited).toEqual([{ id: 'msg-1', payload: { content: 'updated', allowedMentions: { parse: [] } } }]);

    const made = await host.createThread('gallery');
    expect(made).toBeDefined();
    expect(created).toEqual([{ name: 'gallery', autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek }]);
  });
});

describe('postChannel', () => {
  test('attaches primary and extra PNGs in order with NO_PINGS and optional silent flag', async () => {
    const sent: Record<string, unknown>[] = [];
    const channel = {
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
      },
    } as unknown as TextChannel;

    const pc = postChannel(channel);
    await pc.send('milestone', new Uint8Array([1]), {
      extra: [new Uint8Array([2]), new Uint8Array([3])],
      silent: true,
    });
    expect(sent[0]!.content).toBe('milestone');
    expect(sent[0]!.allowedMentions).toEqual({ parse: [] });
    expect(sent[0]!.flags).toBe(MessageFlags.SuppressNotifications);
    expect((sent[0]!.files as AttachmentBuilder[]).map((f) => f.name)).toEqual(['card.png', 'card-2.png', 'card-3.png']);
  });

  test('F-029: pngFiles caps attachments to 10 per message', async () => {
    const sent: Record<string, unknown>[] = [];
    const channel = {
      send: async (payload: Record<string, unknown>) => {
        sent.push(payload);
      },
    } as unknown as TextChannel;

    const pc = postChannel(channel);
    const extra = Array.from({ length: 12 }, (_, i) => new Uint8Array([i + 2]));
    await pc.send('many', new Uint8Array([1]), { extra });
    const files = sent[0]!.files as AttachmentBuilder[];
    expect(files).toHaveLength(10);
    expect(files[0]!.name).toBe('card.png');
    expect(files[9]!.name).toBe('card-10.png');
  });
});

describe('reactionInput', () => {
  const anyone = { shouldCheckUser: () => true, allowUser: () => true };

  test('short-circuits with shouldCheckUser, fetches partial user, and returns null on error', async () => {
    let fetched = 0;
    const reaction = { message: { id: 'm1' }, emoji: { name: '👍' } } as unknown as MessageReaction;
    const partialUser = {
      partial: true,
      fetch: async () => {
        fetched++;
        return { id: 'u1', bot: false };
      },
    } as unknown as PartialUser;

    expect(await reactionInput(reaction, partialUser, { shouldCheckUser: () => false, allowUser: () => true })).toBeNull();
    expect(fetched).toBe(0);

    expect(await reactionInput(reaction, partialUser, anyone)).toEqual({
      messageId: 'm1',
      userId: 'u1',
      userIsBot: false,
      emoji: '👍',
    });
    expect(fetched).toBe(1);

    const fullUser = { partial: false, id: 'u2', bot: true } as unknown as User;
    expect(await reactionInput(reaction as unknown as PartialMessageReaction, fullUser, anyone)).toEqual({
      messageId: 'm1',
      userId: 'u2',
      userIsBot: true,
      emoji: '👍',
    });

    const brokenUser = {
      partial: true,
      fetch: async () => {
        throw new Error('Unknown User');
      },
    } as unknown as PartialUser;
    expect(await reactionInput(reaction, brokenUser, anyone)).toBeNull();
  });

  test('D-04: enforces per-user.id rate limit BEFORE user.fetch()', async () => {
    let fetches = 0;
    let now = 1_000;
    const allowUser = createRateLimit(2, 5_000, () => now);
    const reaction = { message: { id: 'm1' }, emoji: { name: '👍' } } as unknown as MessageReaction;
    const partialUser = {
      id: 'spammer-1',
      partial: true,
      fetch: async () => {
        fetches++;
        return { id: 'spammer-1', bot: false };
      },
    } as unknown as PartialUser;

    expect(await reactionInput(reaction, partialUser, { ...anyone, allowUser })).not.toBeNull();
    expect(await reactionInput(reaction, partialUser, { ...anyone, allowUser })).not.toBeNull();
    expect(await reactionInput(reaction, partialUser, { ...anyone, allowUser })).toBeNull();
    expect(fetches).toBe(2);

    now += 5_001;
    expect(await reactionInput(reaction, partialUser, { ...anyone, allowUser })).not.toBeNull();
    expect(fetches).toBe(3);
  });
});

test('every picture says what it shows, in at most 1024 characters', () => {
  expect(pictureFile(new Uint8Array([1]), 'a.png', 'Bank *card*\nwith 3 items').description).toBe('Bank card with 3 items');
  expect(pictureFile(new Uint8Array([1]), 'a.png', '\u{1f41f}'.repeat(1500)).description!).toMatch(/^(?:\u{1f41f}){499}…$/u);
  expect(pictureFile(new Uint8Array([1]), 'a.png', 'x'.repeat(1500)).description).toHaveLength(1000);
});
