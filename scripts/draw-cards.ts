// Draws every card with sample data, so that you can look at them without Discord or a game.
//   bun run cards [folder]        (default folder: measurements/cards)
// It uses the same page and the same sandboxed Chrome as the bot, and it downloads nothing: the item
// slots show names in place of the game pictures.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SAMPLE_CARDS } from '../src/cards/samples';
import { CARD_KINDS } from '../src/cards/schema';
import { openCardTab } from '../src/gamelink/card-tab';
import { launchBrowser } from '../src/gamelink/game-tab';

const dir = resolve(process.argv[2] ?? 'measurements/cards');
mkdirSync(dir, { recursive: true });
const noIcons = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 404 }) });
const browser = await launchBrowser();
try {
  const tab = await openCardTab(browser, { iconHost: `http://127.0.0.1:${noIcons.port}` });
  for (const kind of CARD_KINDS) {
    writeFileSync(join(dir, `${kind}.png`), await tab.draw(kind, SAMPLE_CARDS[kind] as never));
  }
  await tab.close();
  console.log(`Drew ${CARD_KINDS.length} cards in ${dir}. Open story.png first.`);
} finally {
  await browser.close();
  await noIcons.stop(true);
}
