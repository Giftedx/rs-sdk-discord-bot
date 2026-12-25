import { describe, expect, test } from 'bun:test';
import { AdventureLog, LOG_THREAD_NAME, logLine, type LogThread, type LogThreadHost } from './adventure-log';
import { FakeTimers } from '../testing/fake-timers';
import { linkLeaks } from '../testing/link-leaks';

class FakeHost implements LogThreadHost {
  existing: string[] = [];
  created: string[] = [];
  messages: string[] = [];
  fail = false;
  private thread: LogThread = {
    send: async (c) => {
      if (this.fail) throw new Error('Missing Access');
      this.messages.push(c);
    },
  };
  async findThread(name: string) {
    return this.existing.includes(name) ? this.thread : null;
  }
  async createThread(name: string) {
    this.created.push(name);
    this.existing.push(name);
    return this.thread;
  }
}

function setup() {
  const host = new FakeHost();
  const timers = new FakeTimers();
  const logs: string[] = [];
  const log = new AdventureLog({ host, secrets: ['hunter22'], timers, log: (l) => logs.push(l) });
  return { host, timers, logs, log };
}

describe('AdventureLog', () => {
  test('creates the thread when it is missing and reuses one that exists', async () => {
    const a = setup();
    a.log.add('one');
    await a.timers.advance(0);
    expect(a.host.created).toEqual([LOG_THREAD_NAME]);
    const b = setup();
    b.host.existing = [LOG_THREAD_NAME];
    b.log.add('one');
    await b.timers.advance(0);
    expect(b.host.created).toEqual([]);
    expect(b.host.messages).toEqual(['one']);
  });

  test('at most one message per 10 s, holding all queued lines', async () => {
    const { host, timers, log } = setup();
    log.add('a');
    await timers.advance(0);
    log.add('b');
    log.add('c');
    await timers.advance(5_000);
    expect(host.messages).toEqual(['a']);
    await timers.advance(5_000);
    expect(host.messages).toEqual(['a', 'b\nc']);
  });

  test('lines are sanitized and newlines removed', async () => {
    const { host, timers, log } = setup();
    log.add('token hunter22\n@everyone look');
    await timers.advance(0);
    expect(host.messages[0]).not.toContain('hunter22');
    expect(host.messages[0]).not.toContain('\n');
    expect(host.messages[0]).not.toContain('@everyone');
  });

  test('a long queue is split across batches under the message limit', async () => {
    const { host, timers, log } = setup();
    for (let i = 0; i < 20; i++) log.add('x'.repeat(250));
    await timers.advance(0);
    expect(host.messages).toHaveLength(1);
    expect(host.messages[0]!.length).toBeLessThanOrEqual(2000);
    await timers.advance(20_000);
    expect(host.messages).toHaveLength(3);
    expect(log.queued).toBe(0);
  });

  test('a failed send keeps the lines, logs once and retries after the interval', async () => {
    const { host, timers, log, logs } = setup();
    host.fail = true;
    log.add('a');
    await timers.advance(30_000);
    expect(logs).toHaveLength(1);
    expect(log.queued).toBe(1);
    host.fail = false;
    await timers.advance(10_000);
    expect(host.messages).toEqual(['a']);
  });

  test('exponential backoff (10s -> 30s -> 60s -> 5m -> 15m) and resets on success', async () => {
    const attempts: number[] = [];
    const timers = new FakeTimers(0);
    const host: LogThreadHost = {
      findThread: async () => ({
        send: async () => {
          attempts.push(timers.now());
          if (attempts.length <= 5) throw new Error('503');
          return 'ok';
        },
      }),
      createThread: async () => { throw new Error('unused'); },
    };
    const log = new AdventureLog({ host, secrets: [], timers, log: () => {} });
    log.add('hello');
    await timers.advance(0); // t=0 (fail #1 -> wait 10s)
    await timers.advance(10_000); // t=10s (fail #2 -> wait 30s)
    await timers.advance(30_000); // t=40s (fail #3 -> wait 60s)
    await timers.advance(60_000); // t=100s (fail #4 -> wait 300s)
    await timers.advance(300_000); // t=400s (fail #5 -> wait 900s)
    await timers.advance(899_999);
    expect(attempts).toEqual([0, 10_000, 40_000, 100_000, 400_000]);
    await timers.advance(1); // t=1300s (succeeds -> resets backoff)
    expect(attempts).toEqual([0, 10_000, 40_000, 100_000, 400_000, 1_300_000]);
    log.add('after reset');
    await timers.advance(10_000);
    expect(attempts).toEqual([0, 10_000, 40_000, 100_000, 400_000, 1_300_000, 1_310_000]);
  });

  test('cardIsGone on thread.edit falls back to thread.send without clearing thread or failing drain', async () => {
    const sent: string[] = [];
    let findCalls = 0;
    let editShouldThrow = true;
    const thread: LogThread = {
      send: async (content) => {
        sent.push(content);
        return `m${sent.length}`;
      },
      edit: async () => {
        if (editShouldThrow) {
          editShouldThrow = false;
          throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        }
      },
    };
    const host: LogThreadHost = {
      findThread: async () => { findCalls++; return thread; },
      createThread: async () => thread,
    };
    const timers = new FakeTimers(0);
    const log = new AdventureLog({ host, secrets: [], timers, log: () => {} });
    log.add('first');
    await timers.advance(0);
    log.add('second');
    await log.drain();
    expect(sent).toEqual(['first', 'second']);
    expect(findCalls).toBe(1);
    expect(log.queued).toBe(0);
  });

  test('an append edit rejected with HTTP 400 (archived thread) sends the batch as a new message instead of dropping it', async () => {
    const sent: string[] = [];
    const edits: string[] = [];
    const logs: string[] = [];
    let archived = false;
    const thread: LogThread = {
      id: 'th-1',
      send: async (content) => {
        archived = false; // A new message to an unlocked archived thread unarchives it.
        sent.push(content);
        return `m${sent.length}`;
      },
      edit: async (_id, content) => {
        if (archived) throw Object.assign(new Error('Cannot edit a message in an archived thread'), { status: 400, code: 50083 });
        edits.push(content);
      },
    };
    const host: LogThreadHost = { findThread: async () => thread, createThread: async () => thread };
    const timers = new FakeTimers(0);
    const log = new AdventureLog({ host, secrets: [], timers, log: (l) => logs.push(l) });
    log.add('line one');
    await timers.advance(0);
    archived = true;
    log.add('line two');
    await timers.advance(10_000);
    expect(edits).toEqual([]);
    expect(sent).toEqual(['line one', 'line two']);
    expect(log.queued).toBe(0);
    expect(logs.filter((l) => l.includes('dropped'))).toEqual([]);
  });

  test('preserves drops accrued mid-send and sanitizes before collapsing newlines with code-point slice', async () => {
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((r) => { releaseSend = r; });
    const sent: string[] = [];
    const host: LogThreadHost = {
      findThread: async () => ({
        send: async (c) => {
          if (sent.length === 0) await sendGate;
          sent.push(c);
          return `m${sent.length}`;
        },
      }),
      createThread: async () => { throw new Error('unused'); },
    };
    const timers = new FakeTimers(0);
    const log = new AdventureLog({
      host,
      secrets: ['tok\nen99'],
      names: ['botname'],
      timers,
      log: () => {},
      maxQueue: 2,
    });
    log.add('1');
    log.add('2');
    log.add('3'); // drops 1 -> dropped = 1
    const flushing = log.flush();
    // While send is in flight, add 3 more lines -> drops another line mid-send!
    log.add('tok\nen99 botname_1');
    log.add('5');
    log.add('6');
    releaseSend();
    await flushing;
    await timers.advance(10_000);
    expect(sent[0]).toContain('(1 older lines were dropped)');
    expect(sent[1]).toContain('(1 older lines were dropped)');
    // Second batch also checks sanitization before newline collapse + embedded name redaction.
    log.add('tok\nen99 botname_2');
    await timers.advance(10_000);
    expect(sent[2]).not.toContain('tok');
    expect(sent[2]).not.toContain('en99');
    expect(sent[2]).not.toContain('botname');

    // Emoji requester in logLine is sliced cleanly without broken surrogates.
    const emojiReq = logLine({ kind: 'instruction_done', instruction: 'chop', outcome: 'done' }, '😀'.repeat(50));
    expect(emojiReq.isWellFormed()).toBe(true);
  });

  test('drain stops after a single failed flush and addItems is ignored after stop', async () => {
    let findCalls = 0;
    const host = new FakeHost();
    host.fail = true;
    const origFind = host.findThread.bind(host);
    host.findThread = (name) => { findCalls++; return origFind(name); };
    const timers = new FakeTimers();
    const log = new AdventureLog({ host, secrets: [], names: ['abc'], timers, log: () => {} });
    log.add('abc finished');
    await log.drain();
    expect(findCalls).toBe(1);
    expect(log.queued).toBe(1);
    log.stop();
    log.addItems([{ name: 'Logs', count: 1 }]);
    expect(timers.pending()).toBe(0);
  });

  test('append check with dropped lines does not emit a header-only edit', async () => {
    const host = new EditHost();
    const timers = new FakeTimers();
    const log = new AdventureLog({ host, secrets: [], timers, log: () => {}, maxQueue: 1 });
    // First message: length 1850
    log.add('a'.repeat(300));
    log.add('a'.repeat(300));
    await timers.advance(0);
    const firstLen = host.messages[0]!.content.length; // 601
    // Queue 2 lines so 1 is dropped: head = "(1 older lines were dropped)" (28 chars)
    log.add('b'.repeat(200));
    log.add('c'.repeat(300));
    await timers.advance(10_000);
    expect(host.messages.every((m) => !m.content.endsWith('(1 older lines were dropped)'))).toBe(true);
    expect(host.messages[0]!.content.length).toBeGreaterThanOrEqual(firstLen);
  });
});

class EditHost implements LogThreadHost {
  messages: { id: string; content: string; silent?: boolean }[] = [];
  edits = 0;
  private thread: LogThread = {
    send: async (content, opts) => {
      const id = String(this.messages.length + 1);
      this.messages.push({ id, content, silent: opts?.silent });
      return id;
    },
    edit: async (id, content) => {
      this.edits++;
      this.messages.find((m) => m.id === id)!.content = content;
    },
  };
  async findThread() {
    return this.thread;
  }
  async createThread() {
    return this.thread;
  }
}

describe('AdventureLog append and silent', () => {
  function edit(o: { silent?: boolean } = {}) {
    const host = new EditHost();
    const timers = new FakeTimers();
    const log = new AdventureLog({ host, secrets: [], timers, log: () => {}, ...o });
    return { host, timers, log };
  }

  test('a batch within 2 minutes is appended to the last message by an edit', async () => {
    const { host, timers, log } = edit();
    log.add('a');
    await timers.advance(0);
    log.add('b');
    await timers.advance(10_000);
    expect(host.messages.map((m) => m.content)).toEqual(['a\nb']);
    expect(host.edits).toBe(1);
  });

  test('a new message after 2 minutes', async () => {
    const { host, timers, log } = edit();
    log.add('a');
    await timers.advance(0);
    await timers.advance(120_000);
    log.add('b');
    await timers.advance(10_000);
    expect(host.messages.map((m) => m.content)).toEqual(['a', 'b']);
  });

  test('a new message when the text does not fit in 1900 characters', async () => {
    const { host, timers, log } = edit();
    for (let i = 0; i < 6; i++) log.add('x'.repeat(299));
    await timers.advance(0);
    expect(host.messages[0]!.content.length).toBe(6 * 300 - 1);
    log.add('y'.repeat(200));
    await timers.advance(10_000);
    expect(host.messages).toHaveLength(2);
    expect(host.messages[1]!.content).toBe('y'.repeat(200));
    expect(host.messages.every((m) => m.content.length <= 1900)).toBe(true);
  });

  test('silent by default; silent false notifies', async () => {
    const a = edit();
    a.log.add('a');
    await a.timers.advance(0);
    expect(a.host.messages[0]!.silent).toBe(true);
    const b = edit({ silent: false });
    b.log.add('a');
    await b.timers.advance(0);
    expect(b.host.messages[0]!.silent).toBe(false);
  });
});

describe('logLine', () => {
  test('first person lines with scannable emoji prefixes and humanized outcomes', () => {
    expect(logLine({ kind: 'level_up', skill: 'Woodcutting', from: 29, level: 30 })).toBe('⬆️ I reached Woodcutting 30.');
    expect(logLine({ kind: 'total_level', total: 250 })).toBe('🏆 I reached total level 250.');
    expect(logLine({ kind: 'item_gain', items: [{ name: 'Logs', count: 3 }] })).toBe('🎒 I got 3 x Logs.');
    expect(logLine({ kind: 'death', killer: 'Goblin', lost: [{ name: 'Coins', count: 5 }] })).toBe(
      "💀 Oh dear, I'm dead! Looks like Goblin got me. I lost 5 x Coins.",
    );
    expect(logLine({ kind: 'death' })).toBe("💀 Oh dear, I'm dead!");
  });

  test('the end of a request names its player, quotes the request and then tells the result', () => {
    const end = (outcome: string, who?: string) => logLine({ kind: 'instruction_done', instruction: 'chop oaks', outcome }, who);
    expect(end('finished: Got 28 logs.', 'Sam')).toBe('✅ I finished "chop oaks" for Sam. Got 28 logs.');
    expect(end('done')).toBe('✅ I finished "chop oaks".');
    expect(end('no_tools: Ready.')).toBe('💬 I answered "chop oaks". Ready.');
    expect(end('continuing: First bag banked.', 'Sam')).toBe('⏳ I made progress on "chop oaks" for Sam. The next step is queued. First bag banked.');
    expect(end('blocked: Which bank?', 'Sam')).toBe('❓ I paused "chop oaks" for Sam and need your input. Which bank?');
    expect(end('unverified: I could not check this in the game.')).toBe('❔ I could not verify "chop oaks". I could not check this in the game.');
    expect(end('unsuccessful: No axe.')).toBe('📝 I tried "chop oaks", without success. No axe.');
    expect(end('incomplete: Limit reached.')).toBe('📝 I did not finish "chop oaks". Limit reached.');
    expect(end('turn_cap: Ran out of turns.', 'Sam')).toBe('📝 I stopped "chop oaks" for Sam at the turn limit. Ran out of turns.');
    expect(end('time_cap')).toBe('📝 I stopped "chop oaks" at the time limit.');
    expect(end('aborted')).toBe('📝 I stopped "chop oaks".');
    expect(end('error: The game window closed.')).toBe('📝 I could not finish "chop oaks". The game window closed.');
    expect(end('done', `  ${'n'.repeat(60)}\n`)).toBe(`✅ I finished "chop oaks" for ${'n'.repeat(40)}.`);
  });

  test('a reason that the log does not know stays readable, and a request with $& stays as it is', () => {
    expect(logLine({ kind: 'instruction_done', instruction: 'pay $& and $1', outcome: 'constructor: x' })).toBe('📝 I ended "pay $& and $1" (constructor). x');
    expect(logLine({ kind: 'instruction_done', instruction: 'chop', outcome: 'new_reason' })).toBe('📝 I ended "chop" (new reason).');
  });
});

describe('item gains', () => {
  test('collect for 60 s and go out as one line, most first', async () => {
    const { host, timers, log } = setup();
    log.addItems([{ name: 'Logs', count: 1 }]);
    log.addItems([{ name: 'Logs', count: 2 }, { name: 'Feather', count: 1 }]);
    await timers.advance(59_000);
    expect(host.messages).toEqual([]);
    await timers.advance(1_000);
    await timers.advance(0);
    expect(host.messages).toEqual(['🎒 I got 3 x Logs, 1 x Feather.']);
  });
  test('drain sends the waiting items at once (shutdown)', async () => {
    const { host, log } = setup();
    log.addItems([{ name: 'Bones', count: 4 }]);
    await log.drain();
    expect(host.messages).toEqual(['🎒 I got 4 x Bones.']);
  });
});

describe('item gains and batches', () => {
  test('a log batch does not cut the 60 s item window', async () => {
    const { host, timers, log } = setup();
    log.addItems([{ name: 'Logs', count: 1 }]);
    log.add('⬆️ I reached Woodcutting 30.');
    await timers.advance(10_000);
    expect(host.messages).toEqual(['⬆️ I reached Woodcutting 30.']);
    log.addItems([{ name: 'Logs', count: 2 }]);
    await timers.advance(50_000);
    await timers.advance(0);
    expect(host.messages.join('\n')).toContain('🎒 I got 3 x Logs.');
  });
  test('many items split into lines of at most 280 characters', async () => {
    const { host, log } = setup();
    log.addItems(Array.from({ length: 40 }, (_, i) => ({ name: `Item number ${i}`, count: i + 1 })));
    await log.drain();
    const lines = host.messages.join('\n').split('\n').filter(l => l.startsWith('🎒 I got'));
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(280);
    expect(lines.join(' ')).toContain('1 x Item number 0');
  });

  test('C9: dynamic SecretSource function redacts secrets rotated after construction and before flush', async () => {
    const host = new FakeHost();
    const timers = new FakeTimers();
    let tok = 'initial-tok-1111';
    const log = new AdventureLog({ host, secrets: () => [tok], timers, log: () => {} });
    log.add('queued before rotation: rotated-tok-9999');
    tok = 'rotated-tok-9999';
    log.add('queued after rotation: rotated-tok-9999');
    await log.drain();
    const joined = host.messages.join('\n');
    expect(joined).not.toContain('rotated-tok-9999');
    expect(joined).toContain('<secret>');
  });

  test('D-04 + D-08: notifies onThreadResolved, clamps after redaction, and drops HTTP 400 batch without infinite retry', async () => {
    const resolved: { id: string; url: string | null }[] = [];
    const sent: string[] = [];
    let fail400 = false;
    const host: LogThreadHost = {
      async findThread() {
        return {
          id: 'th-1',
          url: 'https://discord.com/channels/1/th-1',
          async send(content) {
            if (fail400) throw Object.assign(new Error('Invalid Form Body'), { status: 400 });
            sent.push(content);
            return 'msg-1';
          },
        };
      },
      async createThread() { throw new Error('unused'); },
    };
    const timers = new FakeTimers();
    const logs: string[] = [];
    const adv = new AdventureLog({
      host,
      secrets: ['ab'], // expands from 2 chars to 10 chars (<secret>)
      timers,
      log: l => logs.push(l),
      onThreadResolved: info => resolved.push(info),
    });
    for (let i = 0; i < 8; i++) adv.add('ab '.repeat(90));
    await adv.drain();
    expect(resolved).toEqual([{ id: 'th-1', url: 'https://discord.com/channels/1/th-1' }]);
    expect(sent.every(m => m.length <= 2000)).toBe(true);

    fail400 = true;
    adv.add('bad payload');
    await adv.flush();
    expect(adv.queued).toBe(0);
    expect(logs.some(l => l.includes('HTTP 400'))).toBe(true);
  });

  test('F-026: add() skips empty/whitespace-only lines and drain() continues after HTTP 400 batch drop', async () => {
    const sent: string[] = [];
    const logs: string[] = [];
    const host: LogThreadHost = {
      async findThread() {
        return {
          id: 'th-1',
          async send(content) {
            if (content.includes('BAD_BATCH')) throw Object.assign(new Error('Invalid Form Body'), { status: 400 });
            sent.push(content);
            return `msg-${sent.length}`;
          },
        };
      },
      async createThread() { throw new Error('unused'); },
    };
    const timers = new FakeTimers();
    const adv = new AdventureLog({ host, secrets: [], timers, log: l => logs.push(l) });

    adv.add('');
    adv.add('   \n\t  ');
    expect(adv.queued).toBe(0);

    // Queue enough lines to span multiple batches: batch 1 (7*280+6 = 1966 chars) fails with 400, batch 2 succeeds.
    const goodLine = `GOOD_SECOND_BATCH_${'y'.repeat(30)}`;
    for (let i = 0; i < 7; i++) adv.add(`BAD_BATCH ${'x'.repeat(270)}`);
    adv.add(goodLine);
    await adv.drain();

    expect(adv.queued).toBe(0);
    expect(logs.some(l => l.includes('HTTP 400'))).toBe(true);
    expect(sent).toEqual([goodLine]);
  });

  test('F-030: HTTP 400 clears cached thread so subsequent batches resolve a fresh unlocked thread', async () => {
    const thread1Sent: string[] = [];
    const thread2Sent: string[] = [];
    const logs: string[] = [];
    let thread1Locked = false;
    let findCalls = 0;
    let createCalls = 0;

    const thread1: LogThread = {
      id: 'th-1',
      async send(content) {
        if (thread1Locked) throw Object.assign(new Error('Thread is archived/locked'), { status: 400 });
        thread1Sent.push(content);
        return `m1-${thread1Sent.length}`;
      },
    };
    const thread2: LogThread = {
      id: 'th-2',
      async send(content) {
        thread2Sent.push(content);
        return `m2-${thread2Sent.length}`;
      },
    };

    const host: LogThreadHost = {
      async findThread() {
        findCalls++;
        return findCalls === 1 ? thread1 : null;
      },
      async createThread() {
        createCalls++;
        return thread2;
      },
    };

    const timers = new FakeTimers();
    const adv = new AdventureLog({ host, secrets: [], timers, log: l => logs.push(l) });

    adv.add('batch 1');
    expect(await adv.flush()).toBe(true);
    expect(thread1Sent).toEqual(['batch 1']);

    thread1Locked = true;
    adv.add('batch 2');
    expect(await adv.flush()).toBe(false);
    expect(logs.some(l => l.includes('HTTP 400'))).toBe(true);

    adv.add('batch 3');
    expect(await adv.flush()).toBe(true);
    expect(findCalls).toBe(2);
    expect(createCalls).toBe(1);
    expect(thread2Sent).toEqual(['batch 3']);
    expect(adv.queued).toBe(0);
  });
});

describe('AdventureLog links from AI and game text', () => {
  test('a post with a masked link or a bare URL shows neither a masked link nor a link preview', async () => {
    const { host, timers, log } = setup();
    log.add('Claim your reward at [runescape.com/claim](https://evil.invalid/phish) or https://evil.invalid/b.');
    await timers.advance(0);
    expect(linkLeaks(host.messages[0]!)).toEqual({ masked: false, bare: [] });
    expect(host.messages[0]).toContain('<https://evil.invalid/b>.');
  });

  test('a URL cut at the line limit is still wrapped', async () => {
    const { host, timers, log } = setup();
    log.add(`${'x'.repeat(280)} https://evil.invalid/${'a'.repeat(60)}`);
    await timers.advance(0);
    expect(linkLeaks(host.messages[0]!)).toEqual({ masked: false, bare: [] });
  });
});
