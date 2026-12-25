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
  else if (combat < 40) ideas.push('Kill 20 cows in Lumbridge and bank the cowhides');
  else ideas.push('Kill 20 hill giants and bank the big bones');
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
    'Complete a new quest',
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
  const fields = [
    { name: '💬 Try saying', value: tryExamples(h.state).map(e => `• "${e}"`).join('\n') },
    {
      name: '💡 Your own idea',
      value: [
        'Name a goal, a limit or a way to do it: "Buy a tinderbox for at most 5 coins, then get 20 oak logs and stop." If I have no script for it, I write a new one.',
        'If I ask "Shall I try the west door?", press **Yes, do it** or say "yes" within two minutes. Only the person who asked can accept.',
      ].join('\n'),
    },
    {
      name: '✅ When I finish',
      value: [
        'You can leave while I play. If it takes two minutes or more, I call you when it is over.',
        '**Proven**: the game shows every part of your request. Without this seal, I could not check it all.',
        `**Continuing**: the next step is queued. A big goal runs in steps of up to ${h.jobMinutes} minutes.`,
        '**Unfinished**: I stopped with work left. Press **Continue**, or reply "continue" within 24 hours.',
        '**Needs your input**: the next move is yours. Press **Answer**, or reply with your choice.',
      ].join('\n'),
    },
    {
      name: '🤝 One adventurer for all of us',
      value: [
        'I do one request at a time, and the others wait their turn.',
        'React 👍 to a waiting request to move it up, or ❌ to your own to take it back.',
        'Press **Stop**, or reply "stop" to a request, to end that one. `/stop` ends all that runs, also for the others.',
      ].join('\n'),
    },
    {
      name: '👀 Look around',
      value: [
        '**What next?** has ideas that fit us now. **Our Story** has our feats and the players who made them.',
        '**Skills**, **Inventory**, **Bank** and **Quests** show what we have. **More…** has the rest: equipment, nearby, prayer, dialogue, market and the threads.',
        'The game view on the pinned card shows health, prayer, run energy and free bag slots at its lower edge. A red number is a warning.',
        'XP raises a skill from level 1 to 99. At 0 health I wake up in Lumbridge without most of what I carried.',
      ].join('\n'),
    },
    {
      name: '🚫 What I will not do',
      value: [
        'Trade with, follow or fight other players, go into the Wilderness, gamble, or spam the game chat.',
        'We share one account, so one scam or player-killer could cost everybody the progress. Shops are fine.',
      ].join('\n'),
    },
  ];
  if (h.watchOnly) {
    fields.push({ name: '👀 Watching only', value: 'You need the player role to give requests, but you can watch the status card, Adventure Log and Gallery.' });
  }
  return {
    title: '🗺️ How to Play',
    description: [
      'One channel, **one adventurer**. Tell me in plain words what to do in this 2004-style RuneScape world. I play it, the game itself shows what came true, and your name goes into **our story**.',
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
    '👋 Welcome! This whole channel plays **one adventurer** in a 2004-style RuneScape world. You say what to do, I play it, and the game itself shows what came true.',
    readAll
      ? 'Tell me what you want in plain words in this channel. I do one request at a time and show progress on the pinned status card.'
      : '@mention me with what you want in plain words. I do one request at a time and show progress on the pinned status card.',
    'Try: "chop some trees" · "what is in the bank?" · "walk to Varrock". Type `/help` for more.',
  ].join('\n');
}
