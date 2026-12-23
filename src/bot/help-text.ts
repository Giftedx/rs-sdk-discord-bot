// Beginner texts of the bot: the /help guide (also the How to Play button), the one-time welcome
// reply, and level-scaled request ideas. Pure functions, so tests check the texts and Discord's limits.
import type { InfoState } from './info-cards';

/** Discord embed limits (https://discord.com/developers/docs/resources/message#embed-object-embed-limits). */
export const EMBED_LIMITS = { title: 256, description: 4_096, fieldName: 256, fieldValue: 1_024, fields: 25, total: 6_000 } as const;

export interface HelpEmbed {
  title: string;
  description: string;
  color: number;
  fields: { name: string; value: string }[];
}

/** Request ideas for the three most common starter skills, scaled to the account's levels. */
export function starterIdeas(s: InfoState | null): string[] {
  const lvl = (name: string): number => {
    const found = s?.skills?.find(k => k.name.toLowerCase() === name.toLowerCase());
    return found && Number.isFinite(found.baseLevel) ? found.baseLevel : 1;
  };
  const combat = Math.max(lvl('Attack'), lvl('Strength'), lvl('Defence'));
  const wc = lvl('Woodcutting');
  const fish = lvl('Fishing');
  const mine = lvl('Mining');
  const ideas: string[] = [];
  if (combat < 15) ideas.push('Kill chickens in Lumbridge and bury the bones');
  else if (combat < 40) ideas.push('Fight cows in Lumbridge and bank the cowhides');
  else ideas.push('Fight hill giants or train melee and bank the loot');
  if (wc < 15) ideas.push('Chop trees near Lumbridge and bank the logs');
  else if (wc < 30) ideas.push('Chop oak trees and bank the oak logs');
  else ideas.push('Chop willow trees in Draynor Village and bank them');
  if (fish < 15) ideas.push('Catch shrimps at Lumbridge Swamp and cook them');
  else if (fish < 40) ideas.push('Fish trout and salmon at Barbarian Village and cook them');
  else ideas.push('Catch lobsters and cook them');
  if (mine < 15) ideas.push('Mine copper and tin south-east of Varrock and smelt bronze');
  else if (mine < 30) ideas.push('Mine iron ore and bank it');
  else ideas.push('Mine coal and iron and smelt steel bars');
  return ideas;
}

/**
 * Eight example requests for the guide: three skills scaled to the account's levels, then money,
 * a quest, travel, and two questions.
 */
export function tryExamples(s: InfoState | null): string[] {
  const [combat, wc, fish] = starterIdeas(s);
  return [
    combat!,
    wc!,
    fish!,
    'Make us some money in a safe way',
    'Pick an easy quest we have not done and complete it',
    'Walk to Varrock and look around',
    'What is in the bank?',
    'What are you doing right now?',
  ];
}

const talkLine = (readAll: boolean): string => readAll
  ? 'Type in this channel in plain words, or use `/queue`.\nIf I did not answer a message of yours, react 🤖 to it within 10 minutes and I take it as if you had mentioned me.'
  : '@mention me or reply to one of my messages in plain words, or use `/queue`.';

export interface HelpInput {
  readAll: boolean;
  state: InfoState | null;
  /** The longest job in minutes (AI_MAX_JOB_MIN). */
  jobMinutes: number;
  /** Set when the member cannot give instructions (the player role is missing). */
  watchOnly?: boolean;
}

/** The beginner guide of /help and the How to Play button, as one embed within Discord's limits. */
export function helpEmbed(h: HelpInput): HelpEmbed {
  const examples = tryExamples(h.state).map(e => `• "${e}"`).join('\n');
  const fields = [
    {
      name: '💬 Try saying',
      value: examples,
    },
    {
      name: '💡 Try your own idea',
      value: [
        'You can pick the goal, the method or both. I can write a new script to try your idea.',
        '“Find a way into the building” lets me pick a route. “Try the west door once, then stop” leaves the next move to you.',
        'If I ask “Shall I try the west door?”, reply to that message with **yes** within two minutes. Only the person who asked can accept my latest offer.',
        'Reply to your **Unfinished** result with **continue** within 24 hours. For **Needs your input**, try **continue with the west gate**.',
      ].join('\n'),
    },
    {
      name: '🔘 What the buttons do',
      value: [
        '**Status**: private details, and buttons to cancel your requests',
        '**Our Story**: our latest feats, and the players whose requests made them. `/story` shows it too.',
        '**Skills · Inventory · Equipment · Bank · Quests**: pictures of our levels, items and quests with their next steps',
        '**Market (GE)**: the last market offers I saw · **Nearby**: local map, monsters, players and loot',
        '**Prayer** shows points, active prayers and unlock levels. **Equipment** shows my outfit turning. **Dialogue** shows recent NPC conversations.',
        '**Adventure Log · Gallery**: a feed of events, and pictures of big moments',
        '**Stop** (on my work message): stop what I am doing now',
        'React 👍 on a waiting request to move it up, or ❌ on your own request to cancel it.',
      ].join('\n'),
    },
    {
      name: '⏳ Long tasks',
      value: `Big goals run in ${h.jobMinutes}-minute chunks. For a request like "complete 3 quests", **Continuing** means the next step is queued. **Needs your input** means you get to decide. **Unfinished** means I stopped with work left. Check the status card or \`/goal\` for progress. Say "stop", press **Stop**, or use \`/stop\` at any time.`,
    },
    {
      name: '🚫 What I will not do',
      value: [
        'Trade with or follow other players, go into the Wilderness or fight players, gamble, or spam game chat.',
        'Why: we all share one account, so one scam or player-killer could lose everybody\'s progress.',
        'Shops are fine. The Grand Exchange may not be reachable on this server.',
      ].join('\n'),
    },
    {
      name: '📖 Words on the status card',
      value: [
        '**HP**: health. At 0 I die, wake up in Lumbridge and lose most of what I carry.',
        '**Inventory (🎒 n/28)**: the bag holds 28 slots of items.',
        '**XP**: experience. Enough XP raises a skill level (1 to 99).',
        '**xp/h**: XP per hour in the skill that I train now.',
        '**Queue**: requests that wait their turn. I do one at a time.',
      ].join('\n'),
    },
  ];
  if (h.watchOnly) {
    fields.push({ name: '👀 Watching only', value: 'You need the player role to give requests, but you can watch the status card, Adventure Log and Gallery.' });
  }
  return {
    title: '🗺️ How to Play',
    description: [
      'We all control **one adventurer** in a 2004-era RuneScape world. Tell me what you want in plain words, and the AI plays it for us, one request at a time. Each level and quest that your request earns goes into **our story** with your name.',
      talkLine(h.readAll),
    ].join('\n'),
    color: 0xc8a165,
    fields,
  };
}

/** The total length of an embed in the way Discord counts it (title, description, field names and values). */
export function embedLength(e: HelpEmbed): number {
  return e.title.length + e.description.length + e.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
}

/** The one-time welcome reply to a member's first message in the channel. */
export function welcomeText(readAll: boolean): string {
  return [
    '👋 Welcome! Everybody here shares **one adventurer** in a 2004-era RuneScape world, and an AI plays it for us.',
    readAll
      ? 'Tell me what you want in plain words in this channel. I do one request at a time and show progress on the pinned status card.'
      : '@mention me with what you want in plain words. I do one request at a time and show progress on the pinned status card.',
    'Try: "chop some trees" · "what is in the bank?" · "walk to Varrock". Type `/help` for more.',
  ].join('\n');
}
