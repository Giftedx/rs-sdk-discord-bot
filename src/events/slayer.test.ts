import { describe, expect, test } from 'bun:test';
import { createSlayerWatcher, isSlayerDoneMessage, nextSlayerTask, slayerSpeech } from './slayer';

const NPC = 4887;
const page = (text: string[], tick: number, interfaceId = NPC) => ({ text: ['Turael', ...text], tick, interfaceId });
const sys = (text: string, tick: number, extra = {}) => ({ type: 0, text, sender: '', tick, fromSelf: false, ...extra });
const DONE = "You've completed your task, return to a Slayer Master.";

describe('slayerSpeech', () => {
  test('reads the four texts of the server, also when a line breaks inside them', () => {
    expect(slayerSpeech(page(["We'll start you off hunting Crawling", "Hands, you'll need to kill 17 of them."], 1))).toEqual({ kind: 'assigned', name: 'Crawling Hands', count: 17 });
    expect(slayerSpeech(page(["Excellent, you're doing great. Your new task is to", 'kill 45 Moss Giant.'], 1))).toEqual({ kind: 'assigned', name: 'Moss Giant', count: 45 });
    expect(slayerSpeech(page(["You're currently assigned to kill moss giant; only 9", 'more to go.'], 1))).toEqual({ kind: 'left', name: 'moss giant', count: 9 });
    expect(slayerSpeech(page(["You need something new to hunt. Come and see me when you can and I'll give you a new task."], 1))).toEqual({ kind: 'none' });
  });
  test('ignores the words of the player and other speech', () => {
    expect(slayerSpeech(page(['Your new task is to kill 45 Goblins.'], 1, 968))).toBeNull();
    expect(slayerSpeech(page(["I'm one of the elite Slayer Masters."], 1))).toBeNull();
  });
});

test('only the system message ends a task', () => {
  expect(isSlayerDoneMessage(sys(DONE, 1))).toBe(true);
  expect(isSlayerDoneMessage(sys(DONE, 1, { type: 2, sender: 'prankster' }))).toBe(false);
  expect(isSlayerDoneMessage(sys(DONE, 1, { fromSelf: true }))).toBe(false);
});

test('the watcher skips what the client showed before, then gives each event once and in order', () => {
  const w = createSlayerWatcher();
  const old = page(['Your new task is to kill 45 Goblins.'], 10);
  expect(w.observe([], [old])).toEqual([]);
  const next = page(['Your new task is to kill 20 Bats.'], 30);
  expect(w.observe([sys(DONE, 20)], [next, old])).toEqual([{ kind: 'done' }, { kind: 'assigned', name: 'Bats', count: 20 }]);
  expect(w.observe([sys(DONE, 20)], [next, old])).toEqual([]);
  w.reset();
  expect(w.observe([sys(DONE, 40)], [])).toEqual([]);
});

test('nextSlayerTask keeps the name of a finished task', () => {
  const bats = nextSlayerTask(null, { kind: 'assigned', name: 'Bats', count: 20 });
  expect(bats).toEqual({ name: 'Bats', left: 20 });
  expect(nextSlayerTask(bats, { kind: 'left', name: 'bats', count: 3 })).toEqual({ name: 'bats', left: 3 });
  expect(nextSlayerTask(bats, { kind: 'done' })).toEqual({ name: 'Bats', left: 0 });
  expect(nextSlayerTask(bats, { kind: 'none' })).toBeNull();
});
