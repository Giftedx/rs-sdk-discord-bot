// What the channel can do next: the button that takes an unfinished request further, and ideas that fit
// the account now. Both cost no model call. An idea is a normal request in words that the bot can check
// afterwards (src/bot/request-outcome.ts). The button holds only the key of the idea. A press makes the
// words again from the state of that moment, so an old button cannot start work that no longer fits.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { BoardCard, BoardNote } from '../cards/schema';
import type { SlayerTask } from '../events/slayer';
import { xpForLevel, type GoalProgress, type GoalSpec } from '../shared/goal';
import { capCodePoints } from '../shared/sanitize';
import { questKey, worldKnowledge } from '../shared/world-knowledge';
import { starterIdeas } from './help-text';
import type { InfoState } from './info-cards';
import type { QuestView } from './quests';
import type { Ended } from './receipt';

export const STOP_BTN_PREFIX = 'stop_current:';
export const CONTINUE_BTN_PREFIX = 'next:';
export const ANSWER_BTN_PREFIX = 'answer:';
export const ANSWER_MODAL_PREFIX = 'answer_form:';
export const ANSWER_INPUT_ID = 'answer';
export const IDEA_BTN_PREFIX = 'idea:';
export const BOARD_BTN_ID = 'board';

export interface Idea {
  /** Names the idea in a button: letters, digits and "-" after one ":". */
  key: string;
  /** The request that a press sends. */
  text: string;
  /** The reason, for the notice board. */
  why: string;
  icon?: BoardNote['icon'];
}

export interface IdeaFacts {
  state: InfoState | null;
  quests: Pick<QuestView, 'active' | 'notStarted'>;
  slayer: SlayerTask | null;
  goal: { spec: GoalSpec; progress: GoalProgress | null } | null;
}

/** The ideas on one notice board. Discord shows five buttons in a row. */
export const BOARD_SIZE = 5;
const BAG_SLOTS = 28;
const BAG_FULL = 24;
/** Hitpoints, Slayer and Runecraft have no short way to train. */
const TRAINABLE = ['Woodcutting', 'Fishing', 'Mining', 'Cooking', 'Firemaking', 'Attack', 'Strength', 'Defence', 'Ranged', 'Magic', 'Prayer', 'Crafting', 'Smithing', 'Fletching', 'Thieving', 'Agility', 'Herblore'];

const slug = (s: string) => questKey(s).replace(/[^a-z0-9]+/g, '-').slice(0, 60);
/** "the Demon Slayer quest", "The Cooks' quest". */
const questWords = (name: string) => (/^the /i.test(name) ? '' : 'the ') + name.replace(/ quest$/i, '') + ' quest';
const num = (n: number) => n.toLocaleString('en-US');
/** More than one of an item, in words that the outcome check can count: "raw sharks", "balls of wool", "iron ore". */
const many = (item: string): string => {
  if (/ of /.test(item)) return item.replace(/s? of /, 's of ');
  if (/(?:s|ore|coal|essence|clay|wool|flax|leather|silk|meat|fish|trout|salmon|tuna|cod|pike|bass|mackerel|herring|[^a-z])$/.test(item)) return item;
  return /[^aeiou]y$/.test(item) ? item.slice(0, -1) + 'ies' : item + (/(?:o|x|ch|sh)$/.test(item) ? 'es' : 's');
};

/** Quests that need no skill level and no other quest, the easy ones first. */
export const OPEN_QUESTS = [
  "The Cooks' Quest", 'Sheep Shearer', 'Romeo & Juliet', "Witch's Potion", 'Rune Mysteries', 'Imp Catcher', 'The Restless Ghost',
  'Ernest the Chicken', 'Goblin Diplomacy', "Dorics' Quest", "Pirate's Treasure", 'Druidic Ritual', "Monk's Friend", "Gertrude's Cat",
  'The Rescue Of Prince Ali', 'Vampire Slayer', 'Plague City',
];
function newQuests(names: readonly string[]): { name: string; qp: number }[] {
  const all = worldKnowledge().quests();
  return OPEN_QUESTS.flatMap(name => (names.includes(name) ? [{ name, qp: all.find(x => x.name === name)?.qp ?? 1 }] : []));
}

/** Every idea that fits the account, the most useful first. */
export function allIdeas(f: IdeaFacts): Idea[] {
  const out: Idea[] = [];
  const used = f.state?.inventory.length ?? 0;
  if (used >= BAG_FULL) out.push({ key: 'bank', text: 'Bank everything', why: `${used} of ${BAG_SLOTS} bag slots are full`, icon: { tab: 'inventory' } });

  const p = f.goal?.progress;
  if (f.goal && p && !p.met && f.goal.spec.autopilot === null) {
    const { metric, key, target } = f.goal.spec;
    const left = Math.max(1, p.target - p.current);
    const item = key.toLowerCase();
    const text = metric === 'skill_level' ? `Get ${target} ${key}`
      : metric === 'quests' ? `Complete ${left} more quest${left > 1 ? 's' : ''}`
      : `Get ${num(left)} more ${metric === 'skill_xp' ? `${key} XP` : left > 1 ? many(item) : item}`;
    out.push({ key: 'goal', text, why: `Our goal is at ${p.pct}%`, icon: { tab: 'skills' } });
  }
  if (f.slayer && f.slayer.left > 0 && f.slayer.name) {
    out.push({ key: 'slayer', text: 'Finish our Slayer task', why: `${f.slayer.name}: ${num(f.slayer.left)} left`, icon: { skill: 'Slayer' } });
  }
  const open = f.quests.active.map((q): Idea => ({
    key: `quest:${slug(q.name)}`, text: `Finish ${questWords(q.name)}`,
    why: q.journal?.next[0] ?? 'We started this quest', icon: { quest: q.name },
  }));
  const fresh = newQuests(f.quests.notStarted).map((q): Idea => ({
    key: `start:${slug(q.name)}`, text: `Start and finish ${questWords(q.name)}`,
    why: `New quest, ${q.qp} quest point${q.qp === 1 ? '' : 's'}`, icon: { quest: q.name },
  }));
  const levels = (f.state?.skills ?? []).flatMap(s => {
    if (!TRAINABLE.includes(s.name) || !(s.baseLevel >= 1 && s.baseLevel < 99) || s.experience === undefined || !Number.isFinite(s.experience)) return [];
    return [{ name: s.name, next: s.baseLevel + 1, left: Math.max(1, xpForLevel(s.baseLevel + 1) - s.experience) }];
  }).sort((a, b) => a.left - b.left).map((s): Idea => ({
    key: `level:${s.name.toLowerCase()}`, text: `Get ${s.next} ${s.name}`, why: `${num(s.left)} XP to go`, icon: { skill: s.name },
  }));
  // The starter ideas come in this order: fight, chop, fish, mine.
  const starters = starterIdeas(f.state).map((text, i): Idea => {
    const skill = ['Attack', 'Woodcutting', 'Fishing', 'Mining'][i]!;
    const level = f.state?.skills?.find(s => s.name === skill)?.baseLevel;
    return { key: `try:${i + 1}`, text, why: level ? `Our ${skill} level is ${level}` : `Trains ${skill}`, icon: { skill } };
  });

  // A new account has no levels worth a goal. It gets the starter ideas first.
  const young = !(f.state?.skills ?? []).some(s => TRAINABLE.includes(s.name) && s.baseLevel >= 15);
  const [near, far] = young ? [starters, levels] : [levels, starters];
  out.push(...open.slice(0, 2), ...near.slice(0, 1), ...fresh.slice(0, 1), ...near.slice(1), ...open.slice(2), ...fresh.slice(1), ...far);
  return out;
}

/** The first ideas, without the one that the last request already was. */
export function nextIdeas(f: IdeaFacts, limit: number, lastRequest = ''): Idea[] {
  const last = lastRequest.trim().toLowerCase();
  return allIdeas(f).filter(i => i.text.toLowerCase() !== last).slice(0, limit);
}

/** The idea of a button, or null when it no longer fits: the quest is finished, the task is over. */
export const ideaByKey = (f: IdeaFacts, key: string): Idea | null => allIdeas(f).find(i => i.key === key) ?? null;

export const boardData = (ideas: readonly Idea[], clean: (text: string) => string): BoardCard => ({
  notes: ideas.map(i => ({ title: clean(i.text), why: capCodePoints(clean(i.why).replace(/\s+/g, ' '), 90), ...(i.icon ? { icon: i.icon } : {}) })),
});
export const boardText = (board: BoardCard): string => board.notes.map((n, i) => `${i + 1}. ${n.title} (${n.why})`).join('\n');

type Row = ActionRowBuilder<ButtonBuilder>;
const button = (id: string, label: string, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id).setLabel(capCodePoints(label, 80)).setStyle(style);
const row = (buttons: ButtonBuilder[]): Row[] => (buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(0, 5))] : []);

export const ideaRow = (ideas: readonly Idea[], numbered = false): Row[] =>
  row(ideas.map((i, n) => button(IDEA_BTN_PREFIX + i.key, numbered ? `${n + 1}. ${i.text}` : i.text)));

/** The results that a press can take further. An unverified result can be finished work, so its button says what it does. */
const FURTHER: Partial<Record<Ended, string>> = {
  incomplete: 'Continue', stopped: 'Continue', unverified: 'Do it again', unsuccessful: 'Try again', failed: 'Try again',
};
export const RESUMABLE: readonly Ended[] = ['blocked', ...Object.keys(FURTHER) as Ended[]];

/** The buttons under a result. `ideas` false gives only the button for this request. */
export function resultRow(id: number, ended: Ended, ideas: readonly Idea[] | false): Row[] {
  if (ended === 'reply') return [];
  if (ended === 'continuing') return row([button(STOP_BTN_PREFIX + id, 'Stop', ButtonStyle.Danger)]);
  const label = FURTHER[ended];
  return row([
    ...(ended === 'blocked' ? [button(ANSWER_BTN_PREFIX + id, 'Answer', ButtonStyle.Primary)] : []),
    ...(label ? [button(CONTINUE_BTN_PREFIX + id, label, ButtonStyle.Primary)] : []),
    ...(ideas ? [...ideas.map(i => button(IDEA_BTN_PREFIX + i.key, i.text)), button(BOARD_BTN_ID, 'What next?')] : []),
  ]);
}
