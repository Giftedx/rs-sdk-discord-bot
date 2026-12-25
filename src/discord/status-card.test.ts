import { describe, expect, test } from 'bun:test';
import { FakeTimers } from '../testing/fake-timers';
import { linkLeaks } from '../testing/link-leaks';
import { CARD_LEGEND, CARD_MARKER, STATUS_ID, StatusCard, buildLiveStatusData, cardIsGone, currentSkill, humanizeScriptName, isCard, renderCard, renderCardHeader, statusAlt, type CardChannel, type CardMessage, type CardView, type RecentMessage } from './status-card';

class FakeChannel implements CardChannel {
  pinned: RecentMessage[] = [];
  /** The newest messages of this bot, newest first. */
  recent: RecentMessage[] = [];
  recentError: Error | null = null;
  recentFetches = 0;
  sent: CardMessage[] = [];
  edits: { id: string; msg: CardMessage; opts?: { keepAttachment?: boolean } }[] = [];
  pins: string[] = [];
  /** Every pin call, also the failed ones. */
  pinAttempts: string[] = [];
  pinFails: boolean | Error = false;
  editFails = false;
  editError: Error | null = null;
  async fetchPinned() {
    return this.pinned;
  }
  async fetchRecent() {
    this.recentFetches++;
    if (this.recentError) throw this.recentError;
    return this.recent;
  }
  async send(msg: CardMessage) {
    this.sent.push(msg);
    return `m${this.sent.length}`;
  }
  async edit(id: string, msg: CardMessage, opts?: { keepAttachment?: boolean }) {
    if (this.editFails) throw new Error('Unknown Message');
    if (this.editError) throw this.editError;
    this.edits.push({ id, msg, opts });
  }
  async pin(id: string) {
    this.pinAttempts.push(id);
    if (this.pinFails instanceof Error) throw this.pinFails;
    if (this.pinFails) throw new Error('Missing Permissions');
    this.pins.push(id);
  }
}

const view: CardView = {
  goal: '',
  request: 'reach 10 attack',
  step: 'fighting chickens',
  hp: { hp: 8, maxHp: 10 },
  queueLength: 2,
  spend: { usedUsd: 1.5, capUsd: 20 },
  running: true,
  frame: new Uint8Array([1, 2]),
};

/** A sent card as the channel returns it later: its id, text and the custom ids of its buttons. */
function seen(m: CardMessage, id: string): RecentMessage {
  return { id, content: m.content, buttonIds: m.buttons.filter((b) => !b.url).map((b) => b.id) };
}

function setup(secrets: string[] = []) {
  const ch = new FakeChannel();
  const timers = new FakeTimers();
  const logs: string[] = [];
  let v = view;
  const card = new StatusCard({ channel: ch, view: () => v, secrets, timers, log: (l) => logs.push(l) });
  return { ch, timers, logs, card, setView: (n: CardView) => (v = n) };
}

describe('StatusCard', () => {
  test('sends and pins a new card with content and buttons', async () => {
    const { ch, card } = setup();
    await card.init();
    expect(ch.sent).toHaveLength(1);
    expect(ch.pins).toEqual(['m1']);
    const m = ch.sent[0]!;
    expect(m.content).toStartWith('🧭 **Adventurer Status**');
    expect(m.content).not.toContain(CARD_MARKER);
    expect(m.content).toContain('**reach 10 attack**: fighting chickens');
    expect(m.content).not.toContain('Idle');
    expect(m.content).toContain('❤️ HP 8/10');
    expect(m.content).toContain('📋 Queue: 2 waiting');
    expect(m.content).not.toContain('💰');
    expect(m.content).not.toContain('$1.50');
    expect(m.content.endsWith(`-# ${CARD_LEGEND}`)).toBe(true);
    expect(m.frame).toEqual(new Uint8Array([1, 2]));
    expect(m.buttons.map((b) => b.id)).toEqual([STATUS_ID]);
  });

  test('reuses the old pinned card after a restart', async () => {
    const { ch, card } = setup();
    ch.pinned = [
      { id: 'other', content: 'hello', buttonIds: [] },
      { id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] },
    ];
    await card.init();
    expect(ch.sent).toHaveLength(0);
    expect(ch.edits.map((e) => e.id)).toEqual(['old']);
  });

  test('edits every 15 s only while an instruction runs, then one final edit', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    let tick = 0;
    const card = new StatusCard({
      channel: ch,
      view: () => ({ ...view, step: `step ${tick}` }),
      secrets: [],
      timers,
      log: () => {},
    });
    await card.init();
    await timers.advance(60_000);
    expect(ch.edits).toHaveLength(0);
    tick++;
    await card.instructionStarted();
    expect(ch.edits).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      tick++;
      await timers.advance(15_000);
    }
    expect(ch.edits).toHaveLength(4);
    tick++;
    await card.instructionEnded();
    expect(ch.edits).toHaveLength(5);
    expect(card.ticking).toBe(false);
    tick++;
    await timers.advance(60_000);
    expect(ch.edits).toHaveLength(5);
  });

  test('a passing edit error keeps the card; only a deleted card gets a new one', async () => {
    const { ch, card, logs, setView } = setup();
    await card.init();
    setView({ ...view, step: 'step 2' });
    ch.editError = Object.assign(new Error('Service Unavailable'), { status: 503 });
    await card.update();
    await card.update();
    expect(ch.sent).toHaveLength(1);
    expect(ch.pins).toEqual(['m1']);
    expect(logs.filter((l) => l.includes('the next edit tries again'))).toHaveLength(1);
    ch.editError = Object.assign(new Error('x'), { code: 10008 });
    await card.update();
    expect(ch.sent).toHaveLength(2);
    expect(ch.pins).toEqual(['m1', 'm2']);
  });

  test('cardIsGone accepts only Unknown Message', () => {
    expect(cardIsGone(Object.assign(new Error('x'), { code: 10008 }))).toBe(true);
    expect(cardIsGone(new Error('Unknown Message'))).toBe(true);
    expect(cardIsGone(Object.assign(new Error('Internal Server Error'), { code: 0 }))).toBe(false);
    expect(cardIsGone(null)).toBe(false);
  });

  test('a failed pin is logged once and distinguishes 50-pin cap (30003)', async () => {
    const { ch, card, logs, setView } = setup();
    ch.pinFails = true;
    ch.editFails = true;
    await card.init();
    setView({ ...view, step: 'step 2' });
    await card.update();
    expect(ch.sent).toHaveLength(2);
    expect(logs.filter((l) => l.includes('pin failed'))).toHaveLength(1);

    ch.pinFails = Object.assign(new Error('Maximum number of pins reached'), { code: 30003 });
    setView({ ...view, step: 'step 3' });
    await card.update();
    expect(ch.sent).toHaveLength(3);
    expect(logs.some((l) => l.includes('50-pin cap') && l.includes('30003'))).toBe(true);
  });

  test('memoizes unchanged cards and passes keepAttachment when only text or buttons change', async () => {
    const { ch, card, setView } = setup();
    await card.init();
    // Same content, buttons, and frame ref -> edit skipped.
    await card.update();
    await card.update();
    expect(ch.edits).toHaveLength(0);

    // Text changes while frame ref stays identical -> keepAttachment: true.
    setView({ ...view, step: 'new step' });
    await card.update();
    expect(ch.edits).toHaveLength(1);
    expect(ch.edits[0]!.opts).toEqual({ keepAttachment: true });

    // Frame ref changes -> keepAttachment omitted.
    setView({ ...view, step: 'new step', frame: new Uint8Array([3, 4]) });
    await card.update();
    expect(ch.edits).toHaveLength(2);
    expect(ch.edits[1]!.opts).toBeUndefined();
  });

  test('secrets are removed from the content', async () => {
    const { ch, card, setView } = setup(['hunter22']);
    setView({ ...view, request: 'say hunter22 @everyone' });
    await card.init();
    expect(ch.sent[0]!.content).not.toContain('hunter22');
    expect(ch.sent[0]!.content).not.toContain('@everyone');
  });

  test('overlapping updates do not run in parallel', async () => {
    const { ch, card } = setup();
    await card.init();
    await Promise.all([card.update(), card.update(), card.update()]);
    expect(ch.edits.length).toBeLessThanOrEqual(2);
  });

  test('an account name or secret that occurs in the card header keeps the header intact, so a restart reuses the pinned card', async () => {
    // Every 3+ char substring of the header text, used as an account name.
    const header = 'adventurer status';
    const names = new Set<string>();
    for (let i = 0; i < header.length; i++) {
      for (let j = i + 3; j <= header.length; j++) {
        const n = header.slice(i, j);
        if (/^[a-z0-9]+$/.test(n)) names.add(n);
      }
    }
    expect(names.has('status')).toBe(true);
    for (const name of names) {
      const ch = new FakeChannel();
      for (let run = 0; run < 2; run++) {
        // A fresh StatusCard per bot run; the channel keeps the pinned card between runs.
        const card = new StatusCard({ channel: ch, view: () => view, secrets: [], names: [name], timers: new FakeTimers(), log: () => {} });
        await card.init();
        ch.pinned = ch.sent.map((m, i) => seen(m, `m${i + 1}`));
      }
      expect({ name, content: ch.sent[0]!.content.startsWith('🧭 **Adventurer Status**') }).toEqual({ name, content: true });
      expect({ name, sends: ch.sent.length, pins: ch.pins.length }).toEqual({ name, sends: 1, pins: 1 });
      expect(ch.edits.map((e) => e.id)).toEqual(['m1']);
    }
    for (const secret of ['adventurer', 'status', 'Adventurer Status']) {
      expect(renderCard(view, [secret]).content).toStartWith('🧭 **Adventurer Status**');
    }
  });

  test('account names and secrets in the goal, step and last event are still removed when the name occurs in the header', () => {
    const m = renderCard({ ...view, goal: 'card hunter22', request: 'the card of hunter22', step: 'stat_1 walks', lastEvent: 'stat said hunter22' }, ['hunter22'], ['card', 'stat']);
    const body = m.content.slice(m.content.indexOf('\n') + 1);
    expect(body).not.toContain('hunter22');
    expect(body).not.toMatch(/card|stat_1|stat said/i);
    expect(body).toContain('my character');
  });

  test('a restart after a failed pin (missing permission or the 50-pin cap) edits the earlier card instead of sending a second one', async () => {
    const pinErrors = [new Error('Missing Permissions'), Object.assign(new Error('Maximum number of pins reached'), { code: 30003 })];
    for (const pinError of pinErrors) {
      const ch = new FakeChannel();
      ch.pinFails = pinError;
      const timers = new FakeTimers();
      for (let run = 0; run < 3; run++) {
        // A fresh StatusCard per bot run. The channel history keeps the unpinned card, and newer
        // messages of the bot (an answer, a "Working on" message) follow it.
        const card = new StatusCard({ channel: ch, view: () => ({ ...view, step: `run ${run}` }), secrets: [], timers, log: () => {} });
        await card.init();
        await card.instructionStarted();
        await timers.advance(60_000);
        await card.instructionEnded();
        ch.recent = [
          { id: `answer-${run}`, content: 'I am chopping trees.', buttonIds: [] },
          { id: `working-${run}`, content: '**Working on** (from someone): chop trees', buttonIds: ['stop:1'] },
          ...ch.sent.map((m, i) => ({ id: `m${i + 1}`, content: m.content, buttonIds: m.buttons.filter((b) => !b.url).map((b) => b.id) })).reverse(),
        ];
      }
      expect({ code: (pinError as { code?: number }).code, sends: ch.sent.length }).toEqual({ code: (pinError as { code?: number }).code, sends: 1 });
      expect(ch.pins).toEqual([]);
      expect(new Set(ch.edits.map((e) => e.id))).toEqual(new Set(['m1']));
      expect(ch.edits.at(-1)!.msg.content).toContain('run 2');
      // One page of recent messages per start, never on a timer tick.
      expect(ch.recentFetches).toBe(3);
    }
  });

  test('a pinned card wins over a card among the recent messages, and the recent messages are not read', async () => {
    const { ch, card } = setup();
    ch.pinned = [{ id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    ch.recent = [{ id: 'newer', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    await card.init();
    expect(ch.sent).toHaveLength(0);
    expect(ch.edits.map((e) => e.id)).toEqual(['old']);
    expect(ch.recentFetches).toBe(0);
  });

  test('a message of the bot that only quotes the card header, or has no Status button, is not taken for the card', async () => {
    const { ch, card } = setup();
    ch.recent = [
      // A small-model answer that repeats the header: no Status button.
      { id: 'answer', content: `**Status** ${CARD_MARKER} · fake`, buttonIds: [] },
      // A "Working on" message that echoes a request with the marker: a Stop button only.
      { id: 'working', content: `**Working on** (from someone): ${CARD_MARKER}`, buttonIds: ['stop:1'] },
      // The marker inside the text, not as the header.
      { id: 'quote', content: `see **Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] },
    ];
    await card.init();
    expect(ch.edits).toHaveLength(0);
    expect(ch.sent).toHaveLength(1);
    expect(ch.pins).toEqual(['m1']);
  });

  test('a pinned message of the bot that quotes the marker, or the card header without the Status button, is not taken for the card', async () => {
    const { ch, card } = setup();
    ch.pinned = [
      // A pinned small-model answer that quotes the marker inside its text.
      { id: 'answer', content: `The ${CARD_MARKER} shows my HP.`, buttonIds: [] },
      // A pinned "Working on" message that echoes a request with the marker: a Stop button only.
      { id: 'working', content: `**Working on** (from someone): ${CARD_MARKER}`, buttonIds: ['stop:1'] },
      // A pinned answer that repeats the header: no Status button.
      { id: 'echo', content: `**Status** ${CARD_MARKER} · fake`, buttonIds: [] },
    ];
    await card.init();
    expect(ch.edits).toHaveLength(0);
    expect(ch.sent).toHaveLength(1);
    expect(ch.pins).toEqual(['m1']);
  });

  test('a pinned card of the current format, with its timestamp and buttons, is found after a restart', async () => {
    const first = setup();
    first.setView({ ...view, updatedAt: 1_700_000_000_000, buttons: [{ id: 'skills', label: 'Skills' }, { id: 'log', label: 'Adventure Log', url: 'https://discord.com/channels/1/2' }] });
    await first.card.init();
    const ch = new FakeChannel();
    ch.pinned = [{ id: 'quote', content: `see ${CARD_MARKER}`, buttonIds: [] }, seen(first.ch.sent[0]!, 'old')];
    const card = new StatusCard({ channel: ch, view: () => view, secrets: [], timers: new FakeTimers(), log: () => {} });
    await card.init();
    expect(ch.sent).toHaveLength(0);
    expect(ch.edits.map((e) => e.id)).toEqual(['old']);
    expect(ch.recentFetches).toBe(0);
  });

  test('a card found among the recent messages is pinned once per start, and not again on later edits', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    // The FakeChannel never moves a pinned id into `pinned`, so each start finds the card among the
    // recent messages again, as after a failed pin, and pins it once more. A real channel lists the
    // card among its pins after a pin that works, and the next start finds it there and does not pin it.
    ch.recent = [{ id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    for (let run = 0; run < 2; run++) {
      let tick = 0;
      const card = new StatusCard({ channel: ch, view: () => ({ ...view, step: `run ${run} step ${tick}` }), secrets: [], timers, log: () => {} });
      await card.init();
      await card.instructionStarted();
      for (let i = 0; i < 4; i++) {
        tick++;
        await timers.advance(15_000);
      }
      await card.instructionEnded();
      expect({ run, pinAttempts: ch.pinAttempts }).toEqual({ run, pinAttempts: run === 0 ? ['old'] : ['old', 'old'] });
    }
    expect(ch.sent).toHaveLength(0);
    expect(new Set(ch.edits.map((e) => e.id))).toEqual(new Set(['old']));
  });

  test('a failed pin of a card found among the recent messages is logged once and not tried again on each tick or edit', async () => {
    for (const pinError of [new Error('Missing Permissions'), Object.assign(new Error('Maximum number of pins reached'), { code: 30003 })]) {
      const { ch, card, logs, timers, setView } = setup();
      ch.pinFails = pinError;
      ch.recent = [{ id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
      await card.init();
      await card.instructionStarted();
      for (let i = 0; i < 4; i++) {
        setView({ ...view, step: `step ${i}` });
        await timers.advance(15_000);
      }
      await card.instructionEnded();
      setView({ ...view, step: 'after' });
      await card.update();
      expect(ch.pinAttempts).toEqual(['old']);
      expect(logs.filter((l) => l.includes('pin failed'))).toHaveLength(1);
      expect(ch.sent).toHaveLength(0);
      expect(ch.edits.length).toBeGreaterThan(4);
    }
  });

  test('a card found among the recent messages that is gone at the first edit gets a new card, pinned once when sent and not again on later edits', async () => {
    const { ch, card, logs, timers, setView } = setup();
    ch.recent = [{ id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    ch.editError = Object.assign(new Error('Unknown Message'), { code: 10008 });
    await card.init();
    expect({ sent: ch.sent.length, pinAttempts: ch.pinAttempts }).toEqual({ sent: 1, pinAttempts: ['m1'] });
    ch.editError = null;
    await card.instructionStarted();
    for (let i = 0; i < 4; i++) {
      setView({ ...view, step: `step ${i}` });
      await timers.advance(15_000);
    }
    await card.instructionEnded();
    setView({ ...view, step: 'after' });
    await card.update();
    expect({ sent: ch.sent.length, pins: ch.pins, pinAttempts: ch.pinAttempts }).toEqual({ sent: 1, pins: ['m1'], pinAttempts: ['m1'] });
    expect(ch.edits.length).toBeGreaterThan(4);
    expect(new Set(ch.edits.map((e) => e.id))).toEqual(new Set(['m1']));
    // One page of recent messages at the start, never on a timer tick.
    expect(ch.recentFetches).toBe(1);
    expect(logs).toEqual(['status card: the card is gone, sending a new card: Unknown Message']);
  });

  test('a failed pin after a successful pin is logged again, for a missing permission and for the 50-pin cap', async () => {
    const cases: [Error, string][] = [
      [new Error('Missing Permissions'), 'status card: pin failed (missing permission?): Missing Permissions'],
      [Object.assign(new Error('Maximum number of pins reached'), { code: 30003 }), 'status card: pin failed (channel reached 50-pin cap, code 30003): Maximum number of pins reached'],
    ];
    for (const [pinError, line] of cases) {
      const { ch, card, logs, setView } = setup();
      // Every edit finds the card gone, so each write sends a new card and pins it.
      ch.editError = Object.assign(new Error('Unknown Message'), { code: 10008 });
      ch.pinFails = pinError;
      await card.init();                       // m1: the pin fails
      ch.pinFails = false;
      setView({ ...view, step: 'step 2' });
      await card.update();                     // m2: the pin works
      ch.pinFails = pinError;
      setView({ ...view, step: 'step 3' });
      await card.update();                     // m3: the pin fails again
      setView({ ...view, step: 'step 4' });
      await card.update();                     // m4: the same failure again, not logged
      expect({ pins: ch.pins, pinAttempts: ch.pinAttempts }).toEqual({ pins: ['m2'], pinAttempts: ['m1', 'm2', 'm3', 'm4'] });
      expect({ line, logged: logs.filter((l) => l.includes('pin failed')) }).toEqual({ line, logged: [line, line] });
    }
  });

  test('when the recent messages cannot be read, the start sends no card and logs it once, and the next write looks again and reuses the card', async () => {
    const { ch, card, logs, timers, setView } = setup();
    ch.recentError = Object.assign(new Error('Service Unavailable'), { status: 503 });
    await card.init();
    expect(ch.sent).toHaveLength(0);
    expect(ch.edits).toHaveLength(0);
    setView({ ...view, step: 'step 2' });
    await card.update();
    expect(ch.sent).toHaveLength(0);
    expect(ch.recentFetches).toBe(2);
    expect(logs.filter((l) => l.includes('cannot read recent messages'))).toEqual(['status card: cannot read recent messages, the next write tries again: Service Unavailable']);

    ch.recentError = null;
    ch.recent = [{ id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    setView({ ...view, step: 'step 3' });
    await card.update();
    expect(ch.sent).toHaveLength(0);
    expect(ch.edits.map((e) => e.id)).toEqual(['old']);
    // Once the lookup works, the timer ticks read no messages.
    await card.instructionStarted();
    for (let i = 0; i < 4; i++) {
      setView({ ...view, step: `tick ${i}` });
      await timers.advance(15_000);
    }
    await card.instructionEnded();
    expect(ch.recentFetches).toBe(3);
    expect(ch.sent).toHaveLength(0);
    expect(new Set(ch.edits.map((e) => e.id))).toEqual(new Set(['old']));
  });

  test('when the recent messages can be read again and hold no card, the next write sends and pins one new card', async () => {
    const { ch, card, timers } = setup();
    ch.recentError = new Error('read ECONNRESET');
    await card.init();
    expect(ch.sent).toHaveLength(0);
    ch.recentError = null;
    await card.instructionStarted();
    expect(ch.sent).toHaveLength(1);
    expect(ch.pins).toEqual(['m1']);
    await timers.advance(60_000);
    await card.instructionEnded();
    expect(ch.sent).toHaveLength(1);
    expect(ch.recentFetches).toBe(2);
  });

  test('update during init does not create a duplicate pinned card', async () => {
    const ch = new FakeChannel();
    ch.pinned = [{ id: 'old', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => { releaseFetch = r; });
    ch.fetchPinned = async () => { await gate; return ch.pinned; };
    const card = new StatusCard({ channel: ch, view: () => view, secrets: [], names: ['abc'], timers: new FakeTimers(), log: () => {} });
    const pInit = card.init();
    const pUpdate = card.update();
    releaseFetch();
    await Promise.all([pInit, pUpdate]);
    expect(ch.sent).toHaveLength(0);
    expect(ch.pins).toHaveLength(0);
    expect(ch.edits.map((e) => e.id)).toEqual(['old']);
  });
});

describe('status card content', () => {
  const MIN = 60_000;
  const sample = (time: number, xp: number, atk = 100) => ({ time, skills: { Woodcutting: { level: 36, xp }, Attack: { level: 10, xp: atk } } });

  test('current skill and XP per hour from the last 15 minutes', () => {
    // The sample 20 minutes old is outside the window.
    const s = [sample(0, 0, 0), sample(5 * MIN, 1000), sample(10 * MIN, 1300), sample(20 * MIN, 2000)];
    expect(currentSkill(s)).toEqual({ name: 'Woodcutting', level: 36, xpPerHour: 4000 });
    expect(currentSkill([sample(0, 0), sample(30_000, 500)])).toBeNull();
    expect(currentSkill([sample(0, 10), sample(10 * MIN, 10)])).toBeNull();
  });

  test('inventory, skill rate, last event and script name', () => {
    const msg = renderCard({
      ...view, inventory: { used: 19, max: 28 }, script: 'chop-willows', lastEvent: 'I reached 36 Woodcutting.',
      xpSamples: [sample(0, 0), sample(15 * MIN, 535)],
    }, []);
    expect(msg.content).toContain('fighting chickens (Chopping willows)');
    expect(msg.content).toContain('❤️ HP 8/10 · 🎒 19/28 · ⭐ Woodcutting 36 (+2,140 xp/h)');
    expect(msg.content).toContain('🕑 Last: I reached 36 Woodcutting.');
    expect(msg.buttons).toEqual([{ id: STATUS_ID, label: 'Status' }]);
  });

  test('isCard matches both legacy and current headers with STATUS_ID button only', () => {
    expect(isCard({ id: '1', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] })).toBe(true);
    expect(isCard({ id: '2', content: '🧭 **Adventurer Status** · <t:1700000000:R>', buttonIds: [STATUS_ID] })).toBe(true);
    expect(isCard({ id: '3', content: '🧭 **Adventurer Status**', buttonIds: [] })).toBe(false);
    expect(isCard({ id: '4', content: 'see 🧭 **Adventurer Status**', buttonIds: [STATUS_ID] })).toBe(false);
  });

  test('humanizeScriptName, step/script deduplication, place, queueItems, and footer hints', () => {
    expect(humanizeScriptName('chop-and-bank')).toBe('Chopping & banking');
    expect(humanizeScriptName('mine-and-bank')).toBe('Mining & banking');

    const deduped = renderCard({
      ...view,
      step: 'Running saved script `chop-and-bank`.',
      script: 'chop-and-bank',
      place: 'Draynor Village',
      readAll: false,
      queueLength: 2,
      queueItems: [
        { text: 'mine iron', user: 'alice', votes: 2 },
        { text: 'cook trout', user: 'bob' },
      ],
    }, []);
    expect(deduped.content).toContain('**reach 10 attack**: Chopping & banking');
    expect(deduped.content).not.toContain('(script');
    expect(deduped.content).not.toContain('chop-and-bank');
    expect(deduped.content).toContain('📍 Draynor Village');
    expect(deduped.content).toContain('↳ Next: mine iron (alice) (👍 2) · cook trout (bob)');
    expect(deduped.content).toContain('-# 💬 @mention me in this channel in plain words');
    expect(deduped.content).toContain('React 👍 on a request to move it up');

    const runningReadAll = renderCard({ ...view, queueLength: 1, readAll: true }, []);
    expect(runningReadAll.content).toContain('-# 💬 Talk to me in this channel in plain words');
    expect(runningReadAll.content).not.toContain('React 👍');
  });


  test('the spend shows only with showSpend, and the legend explains HP, the bag and xp/h on the last line', () => {
    const shown = renderCard({ ...view, showSpend: true }, []);
    expect(shown.content).toContain('📋 Queue: 2 waiting · 💰 $1.50 of $20.00 this month');
    const hidden = renderCard({ ...view, queueLength: 0 }, []);
    expect(hidden.content).toContain('📋 Queue: empty\n');
    expect(hidden.content).not.toContain('💰');
    expect(CARD_LEGEND).toContain('HP = health');
    expect(CARD_LEGEND).toContain('bag slots used (28 max)');
    expect(CARD_LEGEND).toContain('xp/h = experience per hour');
    expect(hidden.content.split('\n').at(-1)).toBe(`-# ${CARD_LEGEND}`);
  });

  test('secrets and 3-char account names are removed from the script name and the last event', () => {
    const msg = renderCard({ ...view, script: 'hunter22', lastEvent: 'said hunter22 for abc' }, ['hunter22'], ['abc']);
    expect(msg.content).not.toContain('hunter22');
    expect(msg.content).not.toContain('abc');
    expect(msg.content).toContain('my character');
  });
});

describe('idle card', () => {
  test('tells people how to talk to the bot', () => {
    const m = renderCard({ goal: '', step: null, running: false, hp: { hp: 10, maxHp: 10 }, queueLength: 0, spend: { usedUsd: 0, capUsd: 30 }, frame: null } as never, []);
    expect(m.content).toContain('🟢 Ready for your next request.');
    expect(m.content).toContain('Talk to me in this channel in plain words');
    expect(m.content).toContain('📋 Queue: empty');
  });
});

describe('long text on the card', () => {
  test('a long goal and step keep the queue, spend and warning lines on the card', () => {
    const m = renderCard({ goal: 'g'.repeat(1500), request: 'r'.repeat(1500), step: 's'.repeat(1500), running: true, hp: { hp: 1, maxHp: 10 }, queueLength: 1, spend: { usedUsd: 1, capUsd: 2 }, frame: null, note: 'game tab: login_refused' } as never, []);
    expect(m.content.length).toBeLessThanOrEqual(2000);
    expect(m.content).toContain('📋 Queue: 1 waiting');
    expect(m.content).toContain('⚠️ game tab: login_refused');
  });
});

describe('secrets and cuts on the card', () => {
  test('a secret at the cut point of the goal is hidden, not cut in half', () => {
    const secret = 'hunter2secretvalue';
    const m = renderCard({ goal: `${'g'.repeat(100)}${secret}`, request: `${'r'.repeat(150)}${secret}`, step: 'x', running: true, hp: null, queueLength: 0, spend: { usedUsd: 0, capUsd: 1 }, frame: null } as never, [secret]);
    expect(m.content).not.toContain('hunter2');
  });

  test('init defers creating a new card when fetchPinned fails, and flattens newlines in cap', async () => {
    const ch = new FakeChannel();
    let failPins = true;
    ch.pinned = [{ id: 'existing', content: `**Status** ${CARD_MARKER}`, buttonIds: [STATUS_ID] }];
    ch.fetchPinned = async () => {
      if (failPins) throw new Error('503');
      return ch.pinned;
    };
    const card = new StatusCard({ channel: ch, view: () => ({ ...view, request: 'line1\n⚠️ forged' }), secrets: [], timers: new FakeTimers(), log: () => {} });
    await card.init();
    expect(ch.sent).toHaveLength(0);
    failPins = false;
    await card.update();
    expect(ch.sent).toHaveLength(0);
    expect(ch.edits.map((e) => e.id)).toEqual(['existing']);
    expect(ch.edits[0]!.msg.content).toContain('**line1 ⚠️ forged**');
  });

  test('currentSkill ignores a skill entry with negative XP, the same as the recap chart', () => {
    const MIN = 60_000;
    const withEntry = (xp: number | null) => [
      { time: 0, skills: { Mining: { level: 5, xp: 900 }, ...(xp === null ? {} : { Woodcutting: { level: 30, xp } }) } },
      { time: 5 * MIN, skills: { Mining: { level: 5, xp: 1_000 }, Woodcutting: { level: 30, xp: 13_000 } } },
      { time: 10 * MIN, skills: { Mining: { level: 5, xp: 1_100 }, Woodcutting: { level: 30, xp: 13_300 } } },
    ];
    expect(currentSkill(withEntry(-50_000))).toEqual(currentSkill(withEntry(null)));
  });

  test('cap runs sanitizeDiscordText before stripping markdown/whitespace and slices by code points', () => {
    const m = renderCard(
      {
        ...view,
        request: 'tok*en99 and botname_1',
        step: `${'🔥'.repeat(210)}\ud800`,
      },
      ['tok*en99'],
      ['botname'],
    );
    expect(m.content).not.toContain('tok');
    expect(m.content).not.toContain('en99');
    expect(m.content).not.toContain('botname');
    expect(m.content.isWellFormed()).toBe(true);
  });

  test('currentSkill ignores uninitialized skill entries (level < 1 or non-finite xp)', () => {
    const MIN = 60_000;
    expect(
      currentSkill([
        { time: 0, skills: { Attack: { level: 0, xp: 0 }, Woodcutting: { level: 1, xp: 100 } } },
        { time: 5 * MIN, skills: { Attack: { level: 50, xp: 101_333 }, Woodcutting: { level: 1, xp: 150 } } },
        { time: 10 * MIN, skills: { Attack: { level: 50, xp: 101_533 }, Woodcutting: { level: 1, xp: Number.NaN } } },
      ]),
    ).toEqual({ name: 'Attack', level: 50, xpPerHour: 1200 });
  });

  test('supports queueItems, live <t:unix:R> timestamps, and up to 15 buttons', () => {
    const m = renderCard(
      {
        ...view,
        queueItems: ['mine iron', 'cook trout', 'bank logs', 'ignored 4th'].map(text => ({ text })),
        startedAt: 1_700_000_000_000,
        lastEvent: 'Killed Goblin',
        lastEventAt: 1_700_000_120_000,
        updatedAt: 1_700_000_180_000,
        buttons: [
          { id: 'log', label: 'Adventure Log', url: 'https://discord.com/channels/1/2' },
          { id: 'inv', label: 'Inventory' },
          { id: 'eq', label: 'Equipment' },
          { id: 'sk', label: 'Skills' },
          { id: 'b5', label: 'Bank' },
          { id: 'b6', label: 'Quests' },
          { id: 'b7', label: 'GE' },
          { id: 'b8', label: 'Nearby' },
          { id: 'b9', label: 'Nine' },
          { id: 'b10', label: 'Ten' },
          { id: 'b11', label: 'Eleven' },
          { id: 'b12', label: 'Twelve' },
          { id: 'b13', label: 'Thirteen' },
          { id: 'b14', label: 'Fourteen' },
          { id: 'extra', label: 'Overflow' },
        ],
      },
      [],
    );
    expect(m.content).toContain('<t:1700000180:R>');
    expect(m.content).toContain('started <t:1700000000:R>');
    expect(m.content).toContain('Last (<t:1700000120:R>): Killed Goblin');
    expect(m.content).toContain('↳ Next: mine iron · cook trout · bank logs');
    expect(m.content).not.toContain('ignored 4th');
    expect(m.buttons).toHaveLength(15);
    expect(m.buttons[0]!.id).toBe(STATUS_ID);
    expect(m.buttons[1]!.url).toBe('https://discord.com/channels/1/2');
    expect(m.buttons.map((b) => b.id)).toEqual([STATUS_ID, 'log', 'inv', 'eq', 'sk', 'b5', 'b6', 'b7', 'b8', 'b9', 'b10', 'b11', 'b12', 'b13', 'b14']);
  });

  test('D-08: memoizes across advancing updatedAt clock and updates updatedAt on semantic change', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers(1_700_000_000_000);
    let step = 'chopping';
    const card = new StatusCard({
      channel: ch,
      view: () => ({ ...view, step, updatedAt: timers.now() }),
      secrets: [],
      timers,
      log: () => {},
    });
    await card.init();
    expect(ch.sent).toHaveLength(1);
    expect(ch.sent[0]!.content).toContain('<t:1700000000:R>');

    await timers.advance(15_000);
    await card.update();
    expect(ch.edits).toHaveLength(0);

    step = 'banking';
    await card.update();
    expect(ch.edits).toHaveLength(1);
    expect(ch.edits[0]!.msg.content).toContain('<t:1700000015:R>');
  });

  test('C9: dynamic SecretSource function redacts rotated secrets after construction', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    let tok = 'initial-tok-1111';
    let step = 'running';
    const card = new StatusCard({
      channel: ch,
      view: () => ({ ...view, step }),
      secrets: () => [tok],
      timers,
      log: () => {},
    });
    await card.init();
    tok = 'rotated-tok-9999';
    step = 'failed with rotated-tok-9999';
    await card.update();
    expect(ch.edits.at(-1)!.msg.content).not.toContain('rotated-tok-9999');
    expect(ch.edits.at(-1)!.msg.content).toContain('<secret>');
  });

  test('F-024: clears warnOnce keys on subsequent success for fetch, view, edit-retry, edit, and send', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    const logs: string[] = [];
    let failFetch = true;
    let failView = false;
    let failSend = false;
    let step = 's1';
    ch.fetchPinned = async () => {
      if (failFetch) throw new Error('fetch down');
      return ch.pinned;
    };
    const origSend = ch.send.bind(ch);
    ch.send = async (msg) => {
      if (failSend) throw new Error('send down');
      return origSend(msg);
    };
    const card = new StatusCard({
      channel: ch,
      view: () => {
        if (failView) throw new Error('view broken');
        return { ...view, step };
      },
      secrets: [],
      timers,
      log: (l) => logs.push(l),
    });

    // fetch: fail twice (logs once), succeed, fail again -> logs a second time.
    await card.init();
    await card.update();
    expect(logs.filter((l) => l.includes('cannot read pinned messages'))).toHaveLength(1);
    failFetch = false;

    // view: fail twice (logs once), succeed -> clears 'view'.
    failView = true;
    await card.update();
    await card.update();
    expect(logs.filter((l) => l.includes('cannot build the view'))).toHaveLength(1);
    failView = false;

    // send: fail twice (logs once), succeed -> clears 'send'.
    failSend = true;
    await card.update();
    await card.update();
    expect(logs.filter((l) => l.includes('send failed'))).toHaveLength(1);
    failSend = false;
    await card.update();
    expect(ch.sent).toHaveLength(1);

    // view fails again after prior view success -> logs again.
    failView = true;
    await card.update();
    expect(logs.filter((l) => l.includes('cannot build the view'))).toHaveLength(2);
    failView = false;

    // edit-retry: fail twice (logs once), succeed -> clears 'edit-retry', fail again -> logs again.
    step = 's2';
    ch.editError = new Error('503');
    await card.update();
    await card.update();
    expect(logs.filter((l) => l.includes('the next edit tries again'))).toHaveLength(1);
    ch.editError = null;
    await card.update();
    step = 's3';
    ch.editError = new Error('503');
    await card.update();
    expect(logs.filter((l) => l.includes('the next edit tries again'))).toHaveLength(2);
    ch.editError = null;

    // edit (card gone): fail -> sends m2 -> edit m2 succeeds (clears 'edit') -> fail again -> logs again.
    step = 's4';
    ch.editFails = true;
    await card.update();
    expect(logs.filter((l) => l.includes('the card is gone'))).toHaveLength(1);
    ch.editFails = false;
    step = 's5';
    await card.update();
    step = 's6';
    ch.editFails = true;
    await card.update();
    expect(logs.filter((l) => l.includes('the card is gone'))).toHaveLength(2);
    ch.editFails = false;

    // send fails again after prior send success -> logs again.
    step = 's7';
    ch.editFails = true;
    failSend = true;
    await card.update();
    expect(logs.filter((l) => l.includes('send failed'))).toHaveLength(2);
  });

  test('the Status button keeps the place that the view gives it', () => {
    const m = renderCard({ ...view, buttons: [{ id: 'board', label: 'What next?', primary: true }, { id: STATUS_ID, label: 'Status' }, { id: 'skills', label: 'Skills', newRow: true }] }, []);
    expect(m.buttons).toEqual([{ id: 'board', label: 'What next?', primary: true }, { id: STATUS_ID, label: 'Status' }, { id: 'skills', label: 'Skills', newRow: true }]);
  });

  test('F-026: omits whitespace-only and markdown-only button labels', () => {
    const m = renderCard(
      {
        ...view,
        buttons: [
          { id: STATUS_ID, label: '  ***  ' },
          { id: 'blank', label: '   \n\t  ' },
          { id: 'md', label: '`` ** ``' },
          { id: 'valid', label: '  Inventory  ' },
        ],
      },
      [],
    );
    expect(m.buttons).toEqual([
      { id: STATUS_ID, label: 'Status' },
      { id: 'valid', label: 'Inventory' },
    ]);
  });

  test('F-022: deduplicates non-STATUS_ID button IDs keeping first occurrence without wasting slots', () => {
    const m = renderCard(
      {
        ...view,
        buttons: [
          { id: 'inv', label: 'Inventory' },
          { id: 'inv', label: 'Duplicate Inv' },
          { id: 'eq', label: 'Equipment' },
          { id: 'eq', label: 'Duplicate Eq' },
          { id: 'b3', label: 'Three' },
          { id: 'b4', label: 'Four' },
          { id: 'b5', label: 'Five' },
          { id: 'b6', label: 'Six' },
          { id: 'b7', label: 'Seven' },
          { id: 'b8', label: 'Eight' },
          { id: 'b9', label: 'Nine' },
        ],
      },
      [],
    );
    expect(m.buttons).toHaveLength(10);
    expect(m.buttons).toEqual([
      { id: STATUS_ID, label: 'Status' },
      { id: 'inv', label: 'Inventory' },
      { id: 'eq', label: 'Equipment' },
      { id: 'b3', label: 'Three' },
      { id: 'b4', label: 'Four' },
      { id: 'b5', label: 'Five' },
      { id: 'b6', label: 'Six' },
      { id: 'b7', label: 'Seven' },
      { id: 'b8', label: 'Eight' },
      { id: 'b9', label: 'Nine' },
    ]);
  });
});

describe('status card links from AI and game text', () => {
  test('goal, step, last event and note show neither a masked link nor a link preview, and timestamps still render', () => {
    const m = renderCard({
      ...view,
      goal: 'Go [here](https://evil.invalid/x)',
      request: 'Look [there](https://evil.invalid/r)',
      by: '[Robin](https://evil.invalid/w)',
      step: 'Claim at [runescape.com/claim](https://evil.invalid/p) https://evil.invalid/b',
      lastEvent: 'see https://evil.invalid/e.',
      note: '[n](http://evil.invalid/n)',
      queueItems: [{ text: '[q](https://evil.invalid/q)' }],
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_060_000,
    }, []);
    expect(linkLeaks(m.content)).toEqual({ masked: false, bare: [] });
    expect(m.content).toContain('<https://evil.invalid/e>.');
    expect(m.content).toContain('started <t:1700000000:R>');
    expect(m.content).toContain('🧭 **Adventurer Status** · <t:1700000060:R>');
  });

  test('a request that ends with a URL keeps the bold marks outside the link', () => {
    const m = renderCard({ ...view, request: 'visit https://evil.invalid', script: 'https://evil.invalid/s' }, []);
    expect(m.content).toContain('**visit <https://evil.invalid>**: ');
    expect(m.content).toContain('(script <https://evil.invalid/s>)');
    expect(linkLeaks(m.content)).toEqual({ masked: false, bare: [] });
  });
});

describe('the goal progress bar', () => {
  const gp = { current: 340, target: 500, pct: 68, met: false, etaMs: 2 * 3_600_000, autopilot: true };

  test('a running card shows a bar, the count, the time left and the autopilot', () => {
    const m = renderCard({ ...view, goal: '500 cooked sharks', goalProgress: gp }, []);
    expect(m.content).toContain('🎯 Goal: 500 cooked sharks: ▓▓▓▓▓▓▓░░░ 68% (340/500 · about 2h left · autopilot on)');
  });

  test('an idle card names the goal beside the bar, and a met goal says reached', () => {
    const m = renderCard({ ...view, running: false, goal: '500 cooked sharks', goalProgress: { ...gp, current: 500, pct: 100, met: true, autopilot: false } }, []);
    expect(m.content).toContain('🎯 Goal: 500 cooked sharks: ▓▓▓▓▓▓▓▓▓▓ 100% (500/500 · reached)');
  });

  test('a card without a structured goal has no bar', () => {
    expect(renderCard(view, []).content).not.toContain('🎯');
  });
});

describe('live_status graphical pinned card mode', () => {
  test('the opponent name uses the same public redaction in images and text', () => {
    const opponent = { name: 'Spider hunter22', level: 44, npcId: 62, hpPct: 52 };
    const snapshot = { ...view, opponent };
    const target = buildLiveStatusData(snapshot, ['hunter22']).opponent!;
    expect(target.name).toContain('Spider');
    expect(target.name).not.toContain('hunter22');
    expect(renderCard(snapshot, ['hunter22']).content).not.toContain('hunter22');
    expect(buildLiveStatusData(view, []).opponent).toBeUndefined();
  });

  test('meter changes edit the same status card even without a newer game frame', async () => {
    const ch = new FakeChannel();
    let v: CardView = { ...view, runEnergy: 100, prayer: { level: 44, points: 10, active: [] } };
    const draws: unknown[] = [];
    const card = new StatusCard({
      channel: ch, view: () => v, secrets: [], timers: new FakeTimers(), log: () => {},
      renderImage: async data => {
        draws.push([data.runEnergy, data.prayer?.active]);
        return new Uint8Array([1]);
      },
    });
    await card.init();
    v = { ...v, runEnergy: 0 };
    await card.update();
    v = { ...v, prayer: { level: 44, points: 10, active: ['Rapid Heal'] } };
    await card.update();
    await card.update();
    card.stop();
    expect(draws).toEqual([[100, []], [0, []], [0, ['Rapid Heal']]]);
    expect(ch.sent).toHaveLength(1);
    expect(ch.edits.map(e => e.id)).toEqual(['m1', 'm1']);
    const text = renderCard(v, []).content;
    expect(text).toContain('Prayer 10/44');
    expect(text).toContain('Run energy 0%');
  });

  test('buildLiveStatusData sanitizes secrets/account names, preserves stateKind and quests, and shows the reason of a rest once', () => {
    const data = buildLiveStatusData({
      stateKind: 'resting',
      running: false,
      goal: 'Complete 5 new quests',
      goalProgress: { current: 2, target: 5, pct: 40, met: false, etaMs: 9 * 3_600_000, autopilot: true },
      step: 'Idle.',
      hp: { hp: 99, maxHp: 99 },
      inventory: { used: 19, max: 28 },
      quests: { done: 14, total: 68 },
      totalLevel: 312,
      combatLevel: 42,
      place: 'Lumbridge',
      lastEvent: 'hero42acct talked to Duke with hunter22',
      xpSamples: [
        { time: 0, skills: { Cooking: { level: 30, xp: 13_363 } } },
        { time: 120_000, skills: { Cooking: { level: 31, xp: 14_863 } } },
      ],
      queueLength: 2,
      queueItems: [{ text: 'cook trout for hero42acct', user: 'alice', votes: 3 }],
      note: 'Resting. Send a request and I log back in.',
      spend: { usedUsd: 5.54, capUsd: 10 },
      showSpend: true,
    }, ['hunter22'], ['hero42acct'], true);

    expect(data.state).toBe('resting');
    expect(data.headline).toBe('Resting. Send a request and I log back in.');
    expect(data.note).toBeUndefined();
    expect(data.detailLabel).toBe('Last');
    expect(data.detail).not.toContain('hunter22');
    expect(data.detail).not.toContain('hero42acct');
    expect(data.detail).toContain('my character');
    expect(data.goal).toEqual({
      title: 'Complete 5 new quests',
      current: 2,
      target: 5,
      pct: 40,
      met: false,
      autopilot: true,
    });
    expect(data.quests).toEqual({ done: 14, total: 68 });
    expect(data.queue).toEqual([{ text: 'cook trout for my character', user: 'alice', votes: 3 }]);
    expect(data.spend).toEqual({ usedUsd: 5.54, capUsd: 10 });
  });

  test('renderImage posts the header, the request and status.png, skips unchanged draws, uses keepAttachment when only buttons change, and falls back to text on null or error', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    const logs: string[] = [];
    const png1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
    const png2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]);
    let frameRef = new Uint8Array([1, 2]);
    let v: CardView = { ...view, updatedAt: 1_700_000_000_000, frame: frameRef, buttons: [{ id: 'skills', label: 'Skills' }] };
    let drawMode: 'ok' | 'null' | 'throw' = 'ok';
    let drawCount = 0;
    const card = new StatusCard({
      channel: ch,
      view: () => v,
      secrets: [],
      timers,
      log: l => logs.push(l),
      renderImage: async () => {
        drawCount++;
        if (drawMode === 'null') return null;
        if (drawMode === 'throw') throw new Error('renderer busy');
        return drawCount === 1 ? png1 : png2;
      },
    });

    await card.init();
    expect(ch.sent).toHaveLength(1);
    expect(ch.sent[0]!.content).toBe([
      renderCardHeader(1_700_000_000_000),
      '▶️ **reach 10 attack**',
      '-# 💬 Talk to me in this channel in plain words · /help has examples · React 👍 on a request to move it up',
    ].join('\n'));
    expect(ch.sent[0]!.attachmentName).toBe('status.png');
    expect(ch.sent[0]!.frame).toBe(png1);
    expect(drawCount).toBe(1);

    // Same semantic state, frame ref, and buttons (even if updatedAt ticks) -> no draw, no edit.
    v = { ...v, updatedAt: 1_700_000_015_000 };
    await card.update();
    expect(drawCount).toBe(1);
    expect(ch.edits).toHaveLength(0);

    // Only buttons change -> edit with keepAttachment: true and zero redraws.
    v = { ...v, buttons: [{ id: 'skills', label: 'Skills' }, { id: 'quests', label: 'Quests' }] };
    await card.update();
    expect(drawCount).toBe(1);
    expect(ch.edits).toHaveLength(1);
    expect(ch.edits[0]!.opts).toEqual({ keepAttachment: true });

    // State or frame changes -> redraws status.png and uploads new attachment.
    frameRef = new Uint8Array([3, 4]);
    v = { ...v, frame: frameRef };
    await card.update();
    expect(drawCount).toBe(2);
    expect(ch.edits).toHaveLength(2);
    expect(ch.edits[1]!.opts).toBeUndefined();
    expect(ch.edits[1]!.msg.frame).toBe(png2);
    expect(ch.edits[1]!.msg.attachmentName).toBe('status.png');

    // renderImage throwing falls back cleanly to full plain-text renderCard once per warning.
    drawMode = 'throw';
    v = { ...v, step: 'chopping oaks' };
    await card.update();
    expect(ch.edits).toHaveLength(3);
    expect(ch.edits[2]!.msg.content).toContain('chopping oaks');
    expect(ch.edits[2]!.msg.attachmentName).toBeUndefined();
    expect(logs.some(l => l.includes('falling back to text'))).toBe(true);

    // Subsequent null fallback keeps plain text intact.
    drawMode = 'null';
    v = { ...v, step: 'banking oaks' };
    await card.update();
    expect(ch.edits).toHaveLength(4);
    expect(ch.edits[3]!.msg.content).toContain('banking oaks');
  });

  test('picture() gives the same picture and its description for a private reply, and null when it cannot draw', async () => {
    const drawn: unknown[] = [];
    let png: Uint8Array | null | Error = new Uint8Array([0x89, 0x50]);
    const opts = {
      channel: new FakeChannel(), view: () => ({ ...view, by: 'Robin' }), secrets: ['attack'], timers: new FakeTimers(), log: () => {},
      renderImage: async (data: unknown, frame: unknown) => { drawn.push([data, frame]); if (png instanceof Error) throw png; return png; },
    };
    const card = new StatusCard(opts);
    expect(await card.picture()).toEqual({
      png: new Uint8Array([0x89, 0x50]), alt: expect.stringContaining('Status card. Robin: reach 10 <secret>. Step: fighting chickens.'),
    });
    expect(drawn).toEqual([[expect.objectContaining({ state: 'live', by: 'Robin', headline: 'reach 10 <secret>' }), view.frame]]);
    expect(opts.channel.sent).toEqual([]);
    png = null;
    expect(await card.picture()).toBeNull();
    png = new Error('the browser restarts');
    expect(await card.picture()).toBeNull();
    expect(await new StatusCard({ ...opts, renderImage: undefined }).picture()).toBeNull();
  });

  test('retries renderImage once on a transient error before falling back to text', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    const logs: string[] = [];
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7]);
    let calls = 0;
    const card = new StatusCard({
      channel: ch,
      view: () => ({ ...view, updatedAt: 1_700_000_000_000 }),
      secrets: [],
      timers,
      log: l => logs.push(l),
      renderImage: async () => {
        calls++;
        if (calls === 1) throw new Error('card draw timed out');
        return png;
      },
    });

    await card.init();
    expect(calls).toBe(2);
    expect(ch.sent).toHaveLength(1);
    expect(ch.sent[0]!.attachmentName).toBe('status.png');
    expect(ch.sent[0]!.frame).toBe(png);
    expect(logs).toEqual([]);
  });

  test('re-renders status.png when edit returns 10008 on keepAttachment card update, and falls back to text if render fails', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    const png1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]);
    const png2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]);
    let draws = 0;
    let mode: 'ok' | 'null' = 'ok';
    let v: CardView = { ...view, updatedAt: 1_700_000_000_000, buttons: [{ id: 'skills', label: 'Skills' }] };
    const card = new StatusCard({
      channel: ch,
      view: () => v,
      secrets: [],
      timers,
      log: () => {},
      renderImage: async () => {
        draws++;
        return mode === 'null' ? null : draws === 1 ? png1 : png2;
      },
    });
    await card.init();
    expect(ch.sent).toHaveLength(1);
    expect(ch.sent[0]!.attachmentName).toBe('status.png');

    // Only buttons change (keepAttachment path) and the pinned card was deleted (10008).
    ch.editError = Object.assign(new Error('Unknown Message'), { code: 10008 });
    v = { ...v, buttons: [{ id: 'skills', label: 'Skills' }, { id: 'quests', label: 'Quests' }] };
    await card.update();
    expect(draws).toBe(2);
    expect(ch.sent).toHaveLength(2);
    expect(ch.sent[1]!.attachmentName).toBe('status.png');
    expect(ch.sent[1]!.frame).toBe(png2);

    // Same path again, but renderImage returns null -> falls back to full text card before send.
    mode = 'null';
    v = { ...v, buttons: [{ id: 'skills', label: 'Skills' }] };
    await card.update();
    expect(ch.sent).toHaveLength(3);
    expect(ch.sent[2]!.attachmentName).toBeUndefined();
    expect(ch.sent[2]!.content).toContain('fighting chickens');
  });

  test('stop() during view() or renderImage() aborts without editing or sending', async () => {
    const ch = new FakeChannel();
    const timers = new FakeTimers();
    let releaseView!: () => void;
    const card1 = new StatusCard({
      channel: ch,
      view: () => new Promise<CardView>(r => { releaseView = () => r(view); }),
      secrets: [],
      timers,
      log: () => {},
    });
    const p1 = card1.init();
    await new Promise(r => setTimeout(r, 0));
    card1.stop();
    releaseView();
    await p1;
    expect(ch.sent).toHaveLength(0);

    let releaseRender!: () => void;
    const card2 = new StatusCard({
      channel: ch,
      view: () => view,
      secrets: [],
      timers,
      log: () => {},
      renderImage: () => new Promise<Uint8Array | null>(r => { releaseRender = () => r(new Uint8Array([1, 2, 3])); }),
    });
    const p2 = card2.init();
    await new Promise(r => setTimeout(r, 0));
    card2.stop();
    releaseRender();
    await p2;
    expect(ch.sent).toHaveLength(0);
  });

  test('buildLiveStatusData filters empty prayer names after sanitization', () => {
    const data = buildLiveStatusData({
      ...view,
      prayer: { points: 5, level: 10, active: ['Protect from Melee', '   ', 'hunter22'] },
    }, ['hunter22']);
    expect(data.prayer?.active).toEqual(['Protect from Melee', '<secret>']);
    const dataEmpty = buildLiveStatusData({
      ...view,
      prayer: { points: 5, level: 10, active: ['***', '   ', 'Smite'] },
    }, []);
    expect(dataEmpty.prayer?.active).toEqual(['Smite']);
  });
});

describe('status card: request, goal and deletion', () => {
  const measured: CardView = {
    ...view, goal: 'Reach 40 Cooking',
    goalProgress: { current: 31, target: 40, pct: 40, met: false, etaMs: 3 * 3_600_000, autopilot: false },
    xpSamples: [
      { time: 0, skills: { Cooking: { level: 30, xp: 13_363 } } },
      { time: 120_000, skills: { Cooking: { level: 31, xp: 14_863 } } },
    ],
  };

  test('the XP rate and the time left show only while the account works', () => {
    const working = buildLiveStatusData(measured, []);
    expect(working.training).toEqual({ name: 'Cooking', level: 31, xpPerHour: 45_000 });
    expect(working.goal?.eta).toBe('3h');
    // Between two runs of an autopilot nothing runs for a moment, but the work goes on.
    const autopilot: CardView = { ...measured, running: false, stateKind: 'idle', goalProgress: { ...measured.goalProgress!, autopilot: true } };
    expect(buildLiveStatusData(autopilot, []).goal?.eta).toBe('3h');
    for (const v of [
      { ...measured, running: false, stateKind: 'idle' },
      { ...autopilot, stateKind: 'paused' }, { ...autopilot, stateKind: 'resting' }, { ...autopilot, stateKind: 'offline' },
    ] as CardView[]) {
      const d = buildLiveStatusData(v, []);
      expect([v.stateKind, d.training, d.goal?.eta]).toEqual([v.stateKind!, undefined, undefined]);
      expect(renderCard(v, []).content).not.toMatch(/xp\/h\)|left/);
    }
  });

  test('the card names the player whose request runs, in the picture data, the text and the description', () => {
    const v: CardView = { ...view, by: 'Robin' };
    expect(buildLiveStatusData(v, []).by).toBe('Robin');
    expect(renderCard(v, []).content).toContain('▶️ Robin: **reach 10 attack**: fighting chickens');
    expect(statusAlt(buildLiveStatusData(v, []))).toStartWith('Status card. Robin: reach 10 attack.');
    expect(buildLiveStatusData({ ...v, running: false }, []).by).toBeUndefined();
  });

  test('a request that is the goal shows its words once', () => {
    expect(buildLiveStatusData({ ...view, goal: 'reach 10 attack' }, []).goal).toBeUndefined();
  });

  test('a running request and the goal of the account both show, on the card and in the text', () => {
    const v: CardView = { ...view, goal: 'reach 10 attack', request: 'cook 5 shrimps' };
    const data = buildLiveStatusData(v, []);
    expect(data).toMatchObject({ headline: 'cook 5 shrimps', goal: { title: 'reach 10 attack' } });
    const measured = { ...v, goalProgress: { current: 4, target: 10, pct: 40, met: false, autopilot: false } };
    expect(buildLiveStatusData(measured, [])).toMatchObject({ headline: 'cook 5 shrimps', goal: { title: 'reach 10 attack', pct: 40 } });
    for (const x of [v, measured]) {
      const text = renderCard(x, []).content;
      expect(text).toContain('**cook 5 shrimps**');
      expect(text).toContain('reach 10 attack');
    }
    expect(statusAlt(data)).toContain('Status card. cook 5 shrimps. Step: fighting chickens. Goal: reach 10 attack.');
    const queued = buildLiveStatusData({ ...v, queueItems: [{ text: 'cook trout', user: 'Alex' }] }, []);
    expect(statusAlt(queued)).toContain('Next: Alex: cook trout, and 1 more.');
  });

  test('a refused login is the headline, not "Reconnecting"', () => {
    const note = 'Game login refused. Check the account settings.';
    const data = buildLiveStatusData({ ...view, running: false, stateKind: 'offline', note, noteTone: 'error' }, []);
    expect(data.headline).toBe(note);
    expect(data.note).toBeUndefined();
  });

  test('a deleted card comes back at once while nothing runs, and another message changes nothing', async () => {
    const ch = new FakeChannel();
    const card = new StatusCard({ channel: ch, view: () => ({ ...view, running: false }), secrets: [], timers: new FakeTimers(), log: () => {} });
    await card.init();
    expect(ch.sent).toHaveLength(1);
    card.messageDeleted('other');
    await card.update();
    expect(ch.sent).toHaveLength(1);
    card.messageDeleted('m1');
    await card.update();
    expect(ch.sent).toHaveLength(2);
    expect(card.messageId).toBe('m2');
    expect(ch.pins).toEqual(['m1', 'm2']);
  });
});
