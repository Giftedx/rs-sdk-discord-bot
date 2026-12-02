import { describe, expect, test } from 'bun:test';
import { QueueVotes, isThumbsUp, moveUpOne, type ReactionInput } from './queue-votes';

describe('moveUpOne', () => {
  test('swaps with the one before; first or absent stays; input is not changed', () => {
    expect(moveUpOne([1, 2, 3], 3)).toEqual([1, 3, 2]);
    expect(moveUpOne([1, 2, 3], 1)).toEqual([1, 2, 3]);
    expect(moveUpOne([1, 2, 3], 9)).toEqual([1, 2, 3]);
    const src = [1, 2];
    moveUpOne(src, 2);
    expect(src).toEqual([1, 2]);
  });
});

describe('isThumbsUp', () => {
  test('with and without a skin tone', () => {
    expect(isThumbsUp('\u{1F44D}')).toBe(true);
    expect(isThumbsUp('\u{1F44D}\u{1F3FD}')).toBe(true);
    expect(isThumbsUp('\u{1F44E}')).toBe(false);
    expect(isThumbsUp('⏳')).toBe(false);
    expect(isThumbsUp(null)).toBe(false);
  });

  test('with and without U+FE0F (variation selector-16) after the thumbs-up or its skin tone, and nothing else after it', () => {
    // Discord may send the thumbs-up with U+FE0F, which renders as nothing. Accepted: after the
    // thumbs-up or after its skin tone, once. Refused: before a skin tone, twice, U+FE0E (text
    // presentation) in its place, another character after it, U+FE0F alone, or after a thumbs-down.
    const cases: [string, boolean][] = [
      ['\u{1F44D}', true],
      ['\u{1F44D}\u{FE0F}', true],
      ['\u{1F44D}\u{1F3FB}', true],
      ['\u{1F44D}\u{1F3FF}\u{FE0F}', true],
      ['\u{1F44D}\u{FE0F}\u{1F3FD}', false],
      ['\u{1F44D}\u{FE0F}\u{FE0F}', false],
      ['\u{1F44D}\u{FE0E}', false],
      ['\u{1F44D}\u{FE0F}\u{200D}', false],
      ['\u{1F44D}\u{FE0F}x', false],
      ['\u{FE0F}', false],
      ['\u{1F44E}\u{FE0F}', false],
    ];
    const hex = (s: string) => Array.from(s, (c) => c.codePointAt(0)!.toString(16).toUpperCase()).join(' ');
    for (const [emoji, accepted] of cases) expect({ emoji: hex(emoji), accepted: isThumbsUp(emoji) }).toEqual({ emoji: hex(emoji), accepted });
  });
});

function setup(allowed = new Set(['u1', 'u2'])) {
  let order = [10, 11, 12];
  const msgs: Record<string, number> = { m10: 10, m11: 11, m12: 12 };
  const v = new QueueVotes({
    requestFor: (m) => msgs[m] ?? null,
    mayTalk: async (u) => allowed.has(u),
    waitingOrder: () => order,
    setOrder: (ids) => {
      order = ids;
    },
    log: () => {},
  });
  return {
    v,
    order: () => order,
    drop: (id: number) => {
      order = order.filter((x) => x !== id);
    },
  };
}

const up = (messageId: string, userId: string, o: Partial<ReactionInput> = {}): ReactionInput => ({
  messageId,
  userId,
  userIsBot: false,
  emoji: '\u{1F44D}',
  ...o,
});

describe('QueueVotes', () => {
  test('each allowed member moves a request up one place, once per request', async () => {
    const s = setup();
    expect(await s.v.onReaction(up('m12', 'u1'))).toBe(true);
    expect(s.order()).toEqual([10, 12, 11]);
    expect(await s.v.onReaction(up('m12', 'u1'))).toBe(false);
    expect(s.order()).toEqual([10, 12, 11]);
    expect(await s.v.onReaction(up('m12', 'u2'))).toBe(true);
    expect(s.order()).toEqual([12, 10, 11]);
  });

  test('ignores bots, members who may not talk, other emoji and unknown messages', async () => {
    const s = setup();
    expect(await s.v.onReaction(up('m12', 'u1', { userIsBot: true }))).toBe(false);
    expect(await s.v.onReaction(up('m12', 'stranger'))).toBe(false);
    expect(await s.v.onReaction(up('m12', 'u1', { emoji: '❤' }))).toBe(false);
    expect(await s.v.onReaction(up('other', 'u1'))).toBe(false);
    expect(s.order()).toEqual([10, 11, 12]);
  });

  test('a request that is no longer waiting does not move', async () => {
    const s = setup();
    s.drop(12);
    expect(await s.v.onReaction(up('m12', 'u1'))).toBe(false);
    expect(s.order()).toEqual([10, 11]);
  });

  test('an error is logged, not thrown', async () => {
    const logs: string[] = [];
    const v = new QueueVotes({
      requestFor: () => {
        throw new Error('db closed');
      },
      mayTalk: () => true,
      waitingOrder: () => [],
      setOrder: () => {},
      log: (l) => logs.push(l),
    });
    expect(await v.onReaction(up('m', 'u'))).toBe(false);
    expect(logs[0]).toContain('db closed');
  });

  test('a no-op vote on the first item does not burn the member vote once another item passes it', async () => {
    const s = setup();
    expect(await s.v.onReaction(up('m10', 'u1'))).toBe(false);
    expect(await s.v.onReaction(up('m11', 'u2'))).toBe(true);
    expect(s.order()).toEqual([11, 10, 12]);
    expect(await s.v.onReaction(up('m10', 'u1'))).toBe(true);
    expect(s.order()).toEqual([10, 11, 12]);
  });

  test('isMovable protects priority non-instruction wakes from demotion', async () => {
    let order = [1, 10, 11];
    const msgs: Record<string, number> = { m1: 1, m10: 10, m11: 11 };
    let mayTalkCalls = 0;
    const v = new QueueVotes({
      requestFor: (m) => msgs[m] ?? null,
      mayTalk: () => { mayTalkCalls++; return true; },
      waitingOrder: () => order,
      setOrder: (ids) => { order = ids; },
      isMovable: (id) => id !== 1,
      log: () => {},
    });
    // m10 sits right behind priority wake 1 -> cannot demote 1, skips mayTalk.
    expect(await v.onReaction(up('m10', 'u1'))).toBe(false);
    expect(order).toEqual([1, 10, 11]);
    expect(mayTalkCalls).toBe(0);
    // m11 sits behind movable 10 -> moves ahead of 10, not ahead of 1.
    expect(await v.onReaction(up('m11', 'u1'))).toBe(true);
    expect(order).toEqual([1, 11, 10]);
    expect(await v.onReaction(up('m11', 'u2'))).toBe(false);
    expect(order).toEqual([1, 11, 10]);
    // Priority wake itself cannot be voted.
    expect(await v.onReaction(up('m1', 'u1'))).toBe(false);
  });

  test('requesterId blocks self-votes and per-user rate limit throttles before mayTalk', async () => {
    let now = 1_000;
    let mayTalkCalls = 0;
    let order = [10, 11, 12, 13];
    const msgs: Record<string, number> = { m10: 10, m11: 11, m12: 12, m13: 13 };
    const owners: Record<number, string> = { 11: 'owner1' };
    const v = new QueueVotes({
      requestFor: (m) => msgs[m] ?? null,
      mayTalk: () => { mayTalkCalls++; return true; },
      waitingOrder: () => order,
      setOrder: (ids) => { order = ids; },
      requesterId: (id) => owners[id],
      now: () => now,
      rateLimitMax: 2,
      rateLimitWindowMs: 5_000,
      log: () => {},
    });
    // Self-vote blocked before mayTalk and before rate limit.
    expect(await v.onReaction(up('m11', 'owner1'))).toBe(false);
    expect(mayTalkCalls).toBe(0);

    // u1 uses 2 reactions within 5s -> allowed; 3rd is rate-limited before mayTalk.
    expect(await v.onReaction(up('m11', 'u1'))).toBe(true);
    expect(await v.onReaction(up('m12', 'u1'))).toBe(true);
    expect(mayTalkCalls).toBe(2);
    expect(await v.onReaction(up('m13', 'u1'))).toBe(false);
    expect(mayTalkCalls).toBe(2);

    // After window passes, u1 can react again.
    now += 5_001;
    expect(await v.onReaction(up('m13', 'u1'))).toBe(true);
    expect(mayTalkCalls).toBe(3);

    // Reaction remove never refunds votes or demotes.
    expect(v.onReactionRemove(up('m13', 'u1'))).toBe(false);
  });

  test('D-04: persists votes via getVotes/addVote across restarts', async () => {
    const dbVotes = new Map<number, Set<string>>();
    let order = [10, 11];
    const msgs: Record<string, number> = { m10: 10, m11: 11 };
    const mk = () => new QueueVotes({
      requestFor: (m) => msgs[m] ?? null,
      mayTalk: () => true,
      waitingOrder: () => order,
      setOrder: (ids) => { order = ids; },
      getVotes: (id) => [...(dbVotes.get(id) ?? [])],
      addVote: (id, uid) => {
        const set = dbVotes.get(id) ?? new Set<string>();
        if (set.has(uid)) return false;
        set.add(uid);
        dbVotes.set(id, set);
        return true;
      },
      log: () => {},
    });

    const first = mk();
    expect(await first.onReaction(up('m11', 'u1'))).toBe(true);
    expect(order).toEqual([11, 10]);

    order = [10, 11];
    const restarted = mk();
    expect(await restarted.onReaction(up('m11', 'u1'))).toBe(false);
    expect(order).toEqual([10, 11]);
    expect(await restarted.onReaction(up('m11', 'u2'))).toBe(true);
    expect(order).toEqual([11, 10]);
  });

  test('F-029: evicts oldest tracked rate-limit keys when active users exceed rateLimitMaxKeys', async () => {
    const order = [10, 11, 12];
    const msgs: Record<string, number> = { m10: 10, m11: 11, m12: 12 };
    let mayTalkCalls = 0;
    const v = new QueueVotes({
      requestFor: (m) => msgs[m] ?? null,
      mayTalk: () => { mayTalkCalls++; return false; },
      waitingOrder: () => order,
      setOrder: () => {},
      now: () => 1_000,
      rateLimitMax: 1,
      rateLimitWindowMs: 10_000,
      rateLimitMaxKeys: 2,
      log: () => {},
    });

    await v.onReaction(up('m11', 'u1')); // tracked: [u1]
    await v.onReaction(up('m11', 'u1')); // u1 throttled
    expect(mayTalkCalls).toBe(1);

    await v.onReaction(up('m11', 'u2')); // tracked: [u1, u2]
    await v.onReaction(up('m11', 'u3')); // exceeds maxKeys 2 -> evicts u1, tracked: [u2, u3]
    expect(mayTalkCalls).toBe(3);

    // u1 was evicted, so u1 can reach mayTalk again.
    await v.onReaction(up('m11', 'u1'));
    expect(mayTalkCalls).toBe(4);
  });
});
