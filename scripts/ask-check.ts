// Runs channel lines through the real message sorter and the real quick-answer prompt, with the
// real knowledge pack and the real small model, and prints each sort and answer. It sends
// nothing to Discord and runs no game action. It costs a few small-model calls.
//
//   bun --no-env-file scripts/ask-check.ts [lines.json]
//
// Needs ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) in the environment; SMALL_MODEL is optional.
// lines.json: [{ "author": "...", "text": "..." }, ...]. Without it, the script uses the built-in
// lines. The game state is the fixed text below, not the live account.
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createKnowledgePack, searchKnowledge } from '../src/agent/knowledge';
import { addresseeParts, parseAddressee, type ChannelLine } from '../src/bot/addressee';
import { parseQuickAnswer, questionParts } from '../src/bot/answer';

const ROOT = join(import.meta.dir, '..');
const model = process.env.SMALL_MODEL || 'claude-haiku-5-5';
const BOT = 'rs-bot';

// ASK_STATE names a text file with the game state to use; without it, this fixed state.
const STATE = process.env.ASK_STATE ? readFileSync(process.env.ASK_STATE, 'utf8').trim() : [
  'Player: combat 39, HP 35/35, at (3222, 3218) Lumbridge',
  'Skills: Attack 36, Strength 35, Defence 1, Hitpoints 35, Ranged 1, Prayer 1, Magic 1, Woodcutting 69, Firemaking 1, Mining 1, Fishing 1, Cooking 1',
  'Equipment: right hand Steel axe',
  'Inventory: Bronze axe, Logs x5',
].join('\n');
const STATUS = ['**Now:** nothing', '**Queue:** empty', '**Timers:** none', '**Spend:** $3.40 of $150.00 this period', '```', STATE, '```'].join('\n');

const DEFAULT_LINES = [
  { author: 'sam', text: 'Also OSRS has sword and long swords now' },
  { author: 'mia', text: 'lemme finish this last change and update it with the wiki fixes' },
  { author: 'mia', text: 'check which axe you can use' },
  { author: 'mia', text: 'whats the best axe you can use at your current level' },
  { author: 'mia', text: 'do you have access to the wiki knowledge?' },
  { author: 'mia', text: 'what can you tell me about woodcutting axes' },
  { author: 'mia', text: 'what defence level do you need for rune armour?' },
  { author: 'mia', text: 'whats the best melee weapon for stab' },
  { author: 'sam', text: 'no shared on that weapon, noob x' },
];

const CALL_TIMEOUT_MS = 30_000;
const args = process.argv.slice(2);
if (args.length > 1 || args.some(a => a.startsWith('--'))) {
  console.error('usage: bun --no-env-file scripts/ask-check.ts [lines.json]');
  process.exit(2);
}

function parseLines(raw: unknown): { author: string; text: string }[] {
  if (!Array.isArray(raw)) throw new Error('lines.json must be a JSON array');
  return raw.map((item, idx) => {
    if (typeof item === 'string') return { author: 'user', text: item };
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as { author?: unknown; text?: unknown };
      if (typeof obj.author === 'string' && typeof obj.text === 'string') {
        return { author: obj.author, text: obj.text };
      }
      if (obj.author === undefined && typeof obj.text === 'string') {
        return { author: 'user', text: obj.text };
      }
    }
    throw new Error(`lines.json entry ${idx} must be a string or { author, text } object`);
  });
}

let lines: { author: string; text: string }[];
if (args[0]) {
  try {
    lines = parseLines(JSON.parse(readFileSync(args[0], 'utf8')));
  } catch (err) {
    console.error(`ask-check: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
} else {
  lines = DEFAULT_LINES;
}
const client = new Anthropic();
const knowledge = createKnowledgePack(ROOT);
await knowledge.bodyReady;

async function small(prompt: { system: string; user: string }, maxTokens = 1_024): Promise<string> {
  const r = await client.messages.create({
    model,
    max_tokens: maxTokens,
    output_config: { effort: 'low' },
    system: prompt.system,
    messages: [{ role: 'user', content: prompt.user }],
  } as never, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  const res = r as { stop_reason?: string; content: { type: string; text?: string }[] };
  if (res.stop_reason === 'refusal') return '';
  return res.content.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n').trim();
}

const history: ChannelLine[] = [];
for (const l of lines) {
  const addr = parseAddressee(await small(addresseeParts({ botName: BOT, history, author: l.author, text: l.text, direct: false }), 256), false);
  console.log(`\n> ${l.author}: ${l.text}\n  sorted: ${addr.toBot ? addr.kind : 'not for the bot'}`);
  history.push({ author: l.author, isBot: false, text: l.text });
  if (addr.kind !== 'question') continue;
  const found = searchKnowledge(knowledge, l.text.slice(0, 1_000), 5, 1_500, { minScore: 2.5 });
  const answer = parseQuickAnswer(await small(questionParts({ status: STATUS, knowledge: found, history: history.slice(0, -1), author: l.author, text: l.text }), 1_024)).text;
  console.log(`  answer: ${answer.replace(/\s+/g, ' ')}`);
  history.push({ author: BOT, isBot: true, text: answer });
}
