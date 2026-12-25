import { describe, expect, test } from 'bun:test';
import type { LogThread, LogThreadHost, ThreadSendOptions } from './adventure-log';
import { FakeTimers } from '../testing/fake-timers';
import { linkLeaks } from '../testing/link-leaks';
import { GALLERY_THREAD_NAME, Gallery, isGalleryEvent } from './gallery';

const PNG = new Uint8Array([1, 2, 3]);

class Host implements LogThreadHost {
  created: string[] = [];
  sent: { content: string; opts?: ThreadSendOptions }[] = [];
  fail = false;
  private thread: LogThread = {
    send: async (content, opts) => {
      if (this.fail) throw new Error('Missing Access');
      this.sent.push({ content, opts });
      return 'id';
    },
  };
  async findThread(name: string) {
    return this.created.includes(name) ? this.thread : null;
  }
  async createThread(name: string) {
    this.created.push(name);
    return this.thread;
  }
}

function setup(o: { frame?: Uint8Array | null; portrait?: Uint8Array; name?: string } = {}) {
  const host = new Host();
  const timers = new FakeTimers(0);
  const logs: string[] = [];
  const g = new Gallery({
    host,
    secrets: ['hunter22'],
    timers,
    log: (l) => logs.push(l),
    name: o.name,
    frame: async () => (o.frame === undefined ? PNG : o.frame),
    portrait: o.portrait === undefined ? undefined : async () => o.portrait!,
  });
  return { host, timers, logs, g };
}

const LV = { kind: 'level_up', skill: 'Mining', from: 9, level: 10 } as const;

describe('Gallery', () => {
  test('only level milestones, major total levels, and deaths', () => {
    expect(isGalleryEvent(LV)).toBe(true);
    expect(isGalleryEvent({ kind: 'death' })).toBe(true);
    expect(isGalleryEvent({ kind: 'total_level', total: 50 })).toBe(true);
    expect(isGalleryEvent({ kind: 'total_level', total: 250 })).toBe(true);
    expect(isGalleryEvent({ kind: 'total_level', total: 400 })).toBe(true);
    expect(isGalleryEvent({ kind: 'total_level', total: 25 })).toBe(false);
    expect(isGalleryEvent({ kind: 'total_level', total: 350 })).toBe(false);
    expect(isGalleryEvent({ kind: 'level_up', skill: 'Mining', from: 10, level: 11 })).toBe(false);
    expect(isGalleryEvent({ kind: 'item_gain', items: [] })).toBe(false);
    expect(isGalleryEvent({ kind: 'instruction_done', instruction: 'x', outcome: 'done' })).toBe(false);
  });

  test('uses the milestone levels of its options, the same as the main posts', async () => {
    const host = new Host();
    const g = new Gallery({
      host, secrets: [], timers: new FakeTimers(0), log: () => {}, frame: async () => PNG, milestoneLevels: [20],
    });
    expect(await g.onEvent(LV)).toBe(false);
    expect(await g.onEvent({ kind: 'level_up', skill: 'Mining', from: 19, level: 20 })).toBe(true);
    expect(host.sent).toHaveLength(1);
  });

  test('posts the frame in the default thread, silent, in the first person', async () => {
    const { host, g } = setup();
    expect(await g.onEvent(LV)).toBe(true);
    expect(await g.onEvent({ kind: 'total_level', total: 300 })).toBe(true);
    expect(await g.onEvent({ kind: 'item_gain', items: [] })).toBe(false);
    expect(host.created).toEqual([GALLERY_THREAD_NAME]);
    expect(host.sent).toEqual([
      { content: '⬆️ I reached Mining 10.', opts: { png: PNG, silent: true } },
      { content: '🏆 I reached total level 300.', opts: { png: PNG, silent: true } },
    ]);
  });

  test('a configured name; the portrait when there is no frame; nothing without either', async () => {
    const a = setup({ name: 'pics', frame: null, portrait: new Uint8Array([9]) });
    expect(await a.g.onEvent({ kind: 'death' })).toBe(true);
    expect(a.host.created).toEqual(['pics']);
    expect(a.host.sent[0]!.opts?.png).toEqual(new Uint8Array([9]));
    const b = setup({ frame: null });
    expect(await b.g.onEvent({ kind: 'death' })).toBe(false);
    expect(b.host.sent).toHaveLength(0);
  });

  test('at most 6 per hour', async () => {
    const { host, timers, logs, g } = setup();
    for (let i = 0; i < 8; i++) await g.onEvent({ kind: 'death' });
    expect(host.sent).toHaveLength(6);
    expect(logs.some((l) => l.includes('hourly cap'))).toBe(true);
    await timers.advance(3_600_001);
    expect(await g.onEvent({ kind: 'death' })).toBe(true);
  });

  test('a failed send logs, refunds the hourly cap slot, and returns false', async () => {
    const { host, logs, g } = setup();
    host.fail = true;
    for (let i = 0; i < 6; i++) expect(await g.onEvent({ kind: 'death' })).toBe(false);
    expect(logs.length).toBe(6);
    expect(logs[0]).toContain('Missing Access');
    host.fail = false;
    expect(await g.onEvent({ kind: 'death' })).toBe(true);
    expect(host.sent).toHaveLength(1);
  });

  test('enforces the hourly cap when events arrive concurrently', async () => {
    const host = new Host();
    const g = new Gallery({
      host,
      secrets: [],
      timers: new FakeTimers(0),
      log: () => {},
      frame: async () => {
        await Promise.resolve();
        return PNG;
      },
    });
    const results = await Promise.all(Array.from({ length: 10 }, () => g.onEvent({ kind: 'death' })));
    expect(results.filter(Boolean)).toHaveLength(6);
    expect(host.sent).toHaveLength(6);
  });

  test('C9: dynamic SecretSource function redacts rotated secrets after construction', async () => {
    const host = new Host();
    let tok = 'initial-tok-1111';
    const g = new Gallery({
      host,
      secrets: () => [tok],
      timers: new FakeTimers(0),
      log: () => {},
      frame: async () => PNG,
    });
    tok = 'rotated-tok-9999';
    expect(await g.onEvent({ kind: 'death', killer: 'mob rotated-tok-9999' })).toBe(true);
    expect(host.sent[0]!.content).not.toContain('rotated-tok-9999');
    expect(host.sent[0]!.content).toContain('<secret>');
  });

  test('a picture that the post shows already does not come twice', async () => {
    const t = setup();
    const older = new Uint8Array([9]);
    await t.g.onEvent(LV, undefined, [older, new Uint8Array(PNG)]);
    await t.g.onEvent(LV, undefined, [new Uint8Array(PNG)]);
    expect(t.host.sent.map(s => [s.opts?.png, s.opts?.extra])).toEqual([[PNG, [older]], [PNG, undefined]]);
  });

  test('D-04 + D-08 + D-09: supports frameOverride, extraFrames multi-attach, and onThreadResolved', async () => {
    const sent: { content: string; opts?: ThreadSendOptions }[] = [];
    const resolved: { id: string; url: string | null }[] = [];
    const thread: LogThread = {
      id: 'gal-9',
      url: 'https://discord.com/channels/1/gal-9',
      send: async (content, opts) => { sent.push({ content, opts }); return 'm1'; },
    };
    const host: LogThreadHost = {
      findThread: async () => thread,
      createThread: async () => thread,
    };
    let fallbackCalled = 0;
    const g = new Gallery({
      host,
      secrets: [],
      timers: new FakeTimers(0),
      log: () => {},
      frame: async () => { fallbackCalled++; return PNG; },
      onThreadResolved: info => resolved.push(info),
    });
    const override = new Uint8Array([7, 7, 7]);
    const extra1 = new Uint8Array([5, 5]);
    const extra2 = new Uint8Array([6, 6]);
    expect(await g.onEvent({ kind: 'death' }, Promise.resolve(override), [extra1, extra2])).toBe(true);
    expect(fallbackCalled).toBe(0);
    expect(resolved).toEqual([{ id: 'gal-9', url: 'https://discord.com/channels/1/gal-9' }]);
    expect(sent[0]!.opts?.png).toEqual(override);
    expect(sent[0]!.opts?.extra).toEqual([extra1, extra2]);
  });
});

describe('Gallery links from game text', () => {
  test('a death line with a masked link or a bare URL shows neither a masked link nor a link preview', async () => {
    const { host, g } = setup();
    expect(await g.onEvent({ kind: 'death', killer: '[Guard](https://evil.invalid/g) https://evil.invalid/k' })).toBe(true);
    expect(linkLeaks(host.sent[0]!.content)).toEqual({ masked: false, bare: [] });
  });
});
