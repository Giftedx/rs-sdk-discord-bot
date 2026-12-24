import { expect, test } from 'bun:test';
import type { DialogState } from '../../vendor/rs-sdk/sdk/types';
import { createPageReader } from './speech';
import { createSlayerWatcher } from './slayer';

const TASK = ["You're doing great. Your new task is to", 'kill 45 Goblins.'];
const open = (pageId: string, text = TASK, id = 4887): DialogState => ({
  isOpen: true, isWaiting: false, options: [], pageId,
  allComponents: [{ id, type: 0 }, { id: id + 1, type: 6 }, ...['Turael', ...text, 'Click here to continue'].map((t, i) => ({ id: id + 2 + i, type: 4, text: t }))] as DialogState['allComponents'],
});
const entry = (observationId: number, text = TASK) => ({ tick: observationId, observationId, interfaceId: 4887, text: ['Turael', ...text] });

function reader() {
  const pages = createPageReader(), slayer = createSlayerWatcher();
  return (s: Parameters<typeof pages>[0]) => slayer.observe([], pages(s)).map(e => e.kind);
}

test('a page counts once: while it is open, or when the history gets it', () => {
  const read = reader();
  expect(read({ tick: 1, revision: 1 })).toEqual([]);
  expect(read({ tick: 2, revision: 2, dialog: open('p1') })).toEqual(['assigned']);
  expect(read({ tick: 3, revision: 3, dialog: open('p1') })).toEqual([]);
  expect(read({ tick: 4, revision: 4, dialog: open('p1'), recentDialogs: [entry(4)] })).toEqual([]);
  expect(read({ tick: 5, revision: 5, recentDialogs: [entry(4)] })).toEqual([]);
  // The same words in a later conversation are a new page.
  expect(read({ tick: 6, revision: 6, dialog: open('p2'), recentDialogs: [entry(4)] })).toEqual(['assigned']);
  expect(read({ tick: 7, revision: 7, recentDialogs: [entry(7), entry(4)] })).toEqual([]);
  // The history can be first.
  expect(read({ tick: 9, revision: 9, dialog: open('p3'), recentDialogs: [entry(9), entry(7), entry(4)] })).toEqual(['assigned']);
  expect(read({ tick: 10, revision: 10, dialog: open('p3'), recentDialogs: [entry(9), entry(7), entry(4)] })).toEqual([]);
});

test('a click on "continue" does not make a new page', () => {
  const read = reader();
  read({ tick: 1, revision: 1 });
  expect(read({ tick: 2, revision: 2, dialog: open('p1') })).toEqual(['assigned']);
  expect(read({ tick: 3, revision: 3, dialog: open('p1'), recentDialogs: [entry(3)] })).toEqual([]);
  expect(read({ tick: 4, revision: 4, dialog: { ...open('p2'), isWaiting: true }, recentDialogs: [entry(3)] })).toEqual([]);
  expect(read({ tick: 5, revision: 5, recentDialogs: [entry(3)] })).toEqual([]);
  expect(read({ tick: 6, revision: 6, dialog: open('p3'), recentDialogs: [entry(3)] })).toEqual(['assigned']);
});

test('a page that was open before the start is old, and the pages of the player are no speech of an NPC', () => {
  const read = reader();
  expect(read({ tick: 2, revision: 2, dialog: open('p1') })).toEqual([]);
  expect(read({ tick: 3, revision: 3, recentDialogs: [entry(3)] })).toEqual([]);
  expect(read({ tick: 4, revision: 4, dialog: open('p2', TASK, 968) })).toEqual([]);
  expect(read({ tick: 5, revision: 5, dialog: { ...open('p3'), isOpen: false } })).toEqual([]);
  expect(read({ tick: 6, revision: 6, dialog: { ...open('p4'), allComponents: [] } })).toEqual([]);
});
