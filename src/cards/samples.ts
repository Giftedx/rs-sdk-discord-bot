import { SKILL_NAMES } from '../shared/goal';
import { xpForLevel, type CardDataMap, type CardKind } from './schema';

// Sample data for tests and for previews of each card.
// The recap and the hourly chart describe the same day.
const woodcutting = Array.from({ length: 24 }, (_, i) => i % 6 === 0 ? 0 : 1_500 + ((i * 611) % 1_500));
const firemaking = Array.from({ length: 24 }, (_, i) => i % 6 === 0 ? 0 : 240 + (i % 4) * 180);
const total = woodcutting.map((xp, i) => xp + firemaking[i]);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

export const SAMPLE_CARDS: { [K in CardKind]: CardDataMap[K] } = {
  board: {
    notes: [
      { title: 'Finish the Demon Slayer quest', why: 'Ask Sir Prysin in the palace about the sword Silverlight', icon: { quest: 'Demon Slayer' } },
      { title: 'Finish our Slayer task', why: 'Banshees: 23 left', icon: { skill: 'Slayer' } },
      { title: 'Get 61 Woodcutting', why: '1,204 XP to go', icon: { skill: 'Woodcutting' } },
      { title: 'Start and finish the Imp Catcher quest', why: 'New quest, 1 quest point', icon: { quest: 'Imp Catcher' } },
      { title: 'Bank everything', why: '26 of 28 bag slots are full', icon: { tab: 'inventory' } },
    ],
  },
  story: {
    day: 24, totalLevel: 1_012, quests: 58, players: 9,
    party: [
      { name: 'Robin', levels: 31, quests: 4, requests: 118 },
      { name: 'Alex', levels: 12, quests: 2, requests: 40 },
      { name: 'Sam', levels: 6, quests: 1, requests: 15 },
      { name: 'Mika', levels: 3, quests: 0, requests: 9 },
      { name: 'Kit', levels: 0, quests: 1, requests: 6 },
      { name: 'Noa', levels: 0, quests: 0, requests: 3 },
    ],
    feats: [
      { kind: 'level', name: 'Slayer', from: 38, value: 49, by: 'Robin', when: 'today' },
      { kind: 'quest', name: 'Demon Slayer', by: 'Alex', when: 'today' },
      { kind: 'total', value: 1_000, by: 'Robin', when: 'yesterday' },
      { kind: 'level', name: 'Woodcutting', value: 60, when: 'yesterday' },
      { kind: 'death', when: '20 Dec' },
      { kind: 'quest', name: 'Imp Catcher', by: 'Kit', when: '19 Dec' },
      { kind: 'level', name: 'Fishing', value: 40, by: 'Sam', when: '18 Dec' },
    ],
  },
  level_up: { by: 'Robin', skill: 'Woodcutting', level: 31, xp: 8_033, from: 30, totalLevel: 214 },
  death: {
    place: 'Lumbridge swamp, south of the church',
    time: '2026-11-27 14:05 UTC',
    killer: 'Giant rat',
    items: [
      { id: 1351, name: 'Bronze axe', count: 1 },
      { id: 995, name: 'Coins', count: 1_250 },
      { id: 590, name: 'Tinderbox', count: 1 },
    ],
  },
  instruction_receipt: {
    by: 'Robin',
    instruction: 'Buy a tinderbox for up to 5 coins. Chop 20 oak logs near Draynor, then stop.',
    summary: 'Bought a tinderbox for 1 coin in Lumbridge. Chopped 20 oak logs near Draynor and stopped with the logs in the bag.',
    turns: 14,
    costUsd: 0.37,
    durationMs: 720_000,
    proof: [{ state: 'yes', text: 'Bought: tinderbox for 1 gp' }, { state: 'yes', text: 'Oak logs +20' }],
    skills: [{ name: 'Woodcutting', before: 30, after: 31, xp: 750 }],
    inventory: [{ id: 1521, name: 'Oak logs', before: 0, after: 20 }, { id: 995, name: 'Coins', before: 120, after: 119 }, { id: 590, name: 'Tinderbox', before: 0, after: 1 }],
  },
  daily_recap: {
    date: '2026-11-27',
    counts: [
      { label: 'Level-ups', value: 3 },
      { label: 'Items', value: 212 },
      { label: 'Deaths', value: 1 },
      { label: 'Total XP', value: sum(total) },
    ],
    xp: [{ skill: 'Woodcutting', xp: sum(woodcutting) }, { skill: 'Firemaking', xp: sum(firemaking) }],
    party: [{ name: 'Robin', levels: 2, quests: 0, requests: 4 }, { name: 'Alex', levels: 1, quests: 0, requests: 2 }],
  },
  status: {
    hp: 7,
    maxHp: 31,
    goal: 'Reach level 40 Woodcutting at the willows south of Draynor.',
    skills: SKILL_NAMES.map((name, i) => ({ name, level: 1 + ((i * 7) % 45), xp: i * 1000 })),
    items: [
      { id: 1351, name: 'Bronze axe', count: 1 },
      { id: 995, name: 'Coins', count: 125_000 },
      { id: 1519, name: 'Willow logs', count: 1 },
      { id: 1519, name: 'Willow logs', count: 1 },
      { id: 590, name: 'Tinderbox', count: 1 },
    ],
  },
  equipment: {
    combatLevel: 21,
    style: 'Accurate (Chop)',
    worn: [
      { slot: 'head', id: 1139, name: 'Bronze med helm', count: 1 },
      { slot: 'weapon', id: 1353, name: 'Steel axe', count: 1 },
      { slot: 'body', id: 1117, name: 'Bronze platebody', count: 1 },
      { slot: 'shield', id: 1171, name: 'Wooden shield', count: 1 },
      { slot: 'legs', id: 1075, name: 'Bronze platelegs', count: 1 },
      { slot: 'ammo', id: 882, name: 'Bronze arrow', count: 150 },
    ],
  },
  inventory: {
    items: [
      { slot: 0, id: 1351, name: 'Bronze axe', count: 1 },
      { slot: 1, id: 590, name: 'Tinderbox', count: 1 },
      { slot: 2, id: 995, name: 'Coins', count: 1_250 },
      { slot: 4, id: 1521, name: 'Oak logs', count: 1 },
      { slot: 5, id: 1521, name: 'Oak logs', count: 1 },
      { slot: 27, id: 315, name: 'Shrimps', count: 1 },
    ],
  },
  bank: {
    seen: '2 hours ago',
    total: 94,
    items: Array.from({ length: 80 }, (_, i) => ({ id: 1500 + i, name: `Item ${i + 1}`, count: (i * 37) % 500 + 1 })),
  },
  skills: {
    combatLevel: 21,
    skills: SKILL_NAMES.map((name, i) => {
      const base = 1 + ((i * 7) % 45);
      const xp = xpForLevel(base) + Math.floor((xpForLevel(base + 1) - xpForLevel(base)) * ((i * 17 + 33) % 100) / 100);
      return { name, base, level: i === 3 ? base - 4 : i === 1 ? base + 3 : base, xp };
    }),
  },
  ge: {
    seen: '10 minutes ago',
    offers: [
      { id: 1521, name: 'Oak logs', side: 'sell', quantity: 200, price: 22, filled: 140, state: 'open' },
      { id: 1353, name: 'Steel axe', side: 'buy', quantity: 1, price: 210, filled: 1, state: 'completed' },
      { id: 317, name: 'Raw shrimps', side: 'buy', quantity: 500, price: 6, filled: 120, state: 'cancelled' },
    ],
  },
  shop: {
    title: "Bob's Brilliant Axes",
    seen: '3 minutes ago',
    items: [
      { id: 1265, name: 'Bronze pickaxe', count: 5, price: 1 },
      { id: 1351, name: 'Bronze axe', count: 10, price: 16 },
      { id: 1349, name: 'Iron axe', count: 5, price: 56 },
      { id: 1353, name: 'Steel axe', count: 0, price: 200 },
      { id: 1375, name: 'Bronze battleaxe', count: 4, price: 52 },
    ],
  },
  prayer: {
    points: 9,
    level: 12,
    prayers: [
      ['Thick Skin', 1], ['Burst of Strength', 4], ['Clarity of Thought', 7], ['Rock Skin', 10], ['Superhuman Strength', 13],
      ['Improved Reflexes', 16], ['Rapid Restore', 19], ['Rapid Heal', 22], ['Protect Items', 25], ['Steel Skin', 28],
      ['Ultimate Strength', 31], ['Incredible Reflexes', 34], ['Protect from Magic', 37], ['Protect from Missiles', 40], ['Protect from Melee', 43],
    ].map(([name, level], i) => ({ name: name as string, level: level as number, active: i === 0 || i === 2 })),
  },
  nearby: {
    npcs: [
      { name: 'Man', level: 2, distance: 3, hpPct: 100 },
      { name: 'Goblin', level: 2, distance: 6, hpPct: 40 },
      { name: 'Bob', level: 0, distance: 8 },
    ],
    players: [{ name: 'Woodcutter12', level: 34, distance: 5 }],
    items: [{ id: 526, name: 'Bones', count: 1, distance: 2 }, { id: 995, name: 'Coins', count: 12, distance: 4 }],
  },
  trade: {
    partner: 'Woodcutter12',
    seen: 'just now',
    screen: 'offer',
    mine: [{ id: 1521, name: 'Oak logs', count: 1 }, { id: 1521, name: 'Oak logs', count: 1 }, { id: 1521, name: 'Oak logs', count: 1 }],
    theirs: [{ id: 995, name: 'Coins', count: 75 }],
    myAccepted: true,
    theirAccepted: false,
  },
  xp_chart: {
    title: 'Last 24 hours, UTC',
    labels: Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0')),
    series: [
      { name: 'Total', values: total },
      { name: 'Woodcutting', values: woodcutting },
      { name: 'Firemaking', values: firemaking },
    ],
  },
  dialogue: { lines: [
    { player: false, speaker: 'Guide', text: 'Have you found the missing page?' },
    { player: true, speaker: 'Adventurer', text: 'Yes. It was in the library.' },
  ] },
  quests: {
    active: [
      {
        name: 'Biohazard', doneCount: 6, read: '4 minutes ago',
        done: ["I've found Elena's Distillator and returned it to her", 'Elena gave me some chemicals to take to Guidor'],
        next: ['The Varrock guards are out looking for someone carrying suspicious materials. I must smuggle the items to Guidor secretly'],
      },
      { name: 'Witch\'s House', doneCount: 1, done: ['A small boy has kicked his ball over the fence into the nearby garden, and I have agreed to retrieve it for him.'], next: ['I should find a way into the garden where the ball is'], read: '2 hours ago' },
    ],
    moreActive: ['Sheep Shearer'],
    notStarted: 61,
    read: '4 minutes ago',
    completed: [
      { name: 'Demon Slayer', qp: 3, date: '2026-12-06' },
      { name: 'Ernest the Chicken', qp: 4, date: '2026-12-03' },
      { name: 'Imp Catcher', qp: 1, date: '2026-12-03' },
      { name: 'Romeo & Juliet', qp: 5, date: '2026-12-03' },
      { name: 'The Cook\'s Quest', qp: 1, date: '2026-12-03' },
    ],
    questPoints: 14,
    totalQuests: 69,
    totalQp: 147,
  },
  live_status: {
    state: 'live',
    place: 'Draynor Village (3085, 3236)',
    headline: 'Chopping willows south of Draynor for level 40 Woodcutting.',
    detail: 'Walking to Draynor bank with 9 free slots',
    detailLabel: 'Step',
    goal: { title: 'Reach 40 Woodcutting', current: 31, target: 40, pct: 68, eta: '18m', autopilot: true },
    hp: { hp: 28, maxHp: 31 },
    prayer: { points: 12, level: 24, active: ['Rapid Heal'] },
    runEnergy: 62,
    inventory: { used: 19, max: 28 },
    quests: { done: 14, total: 69 },
    totalLevel: 312,
    combatLevel: 21,
    training: { name: 'Woodcutting', level: 31, xpPerHour: 14_200 },
    slayer: { name: 'Cave bugs', left: 17 },
    queueLength: 2,
    queue: [
      { text: 'cook the raw trout at Lumbridge', user: 'alice', votes: 2 },
      { text: 'check quest status', user: 'bob' },
    ],
    hint: 'Talk in this channel in plain words · /help',
  },
};
