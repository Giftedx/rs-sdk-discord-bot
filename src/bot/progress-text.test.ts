import { describe, expect, test } from 'bun:test';
import { progressText } from './progress-text';

describe('progressText', () => {
  test('turns every agent tool progress line into a friendly line with an emoji', () => {
    const cases: [string, string][] = [
      ['Running: walk to Varrock.', '🚶 Walking to Varrock…'],
      ['Running: Walking to the Lumbridge bank', '🚶 Walking to the Lumbridge bank…'],
      ['Running: chopping willow logs.', '🎮 Chopping willow logs…'],
      ['Running new code.', '🎮 Trying something new in the game…'],
      ['Running saved script `walk-to`.', '🚶 Walking there with my saved "walk-to" route…'],
      ['Running saved script `shark-combo`.', '📜 Using my saved routine "shark-combo"…'],
      ['Saved script `chop-oaks`.', '💾 Saved a new routine "chop-oaks" for next time'],
      ['Edited script `chop-oaks`.', '🛠️ Improved my routine "chop-oaks"'],
      ['Restored script `chop-oaks` (last_good).', '♻️ Went back to a working copy of "chop-oaks"'],
      ['Searching knowledge for "axes".', '🔎 Checking the game wiki for "axes"…'],
      ['Looking up game data for "lobster".', '📖 Looking up "lobster" in the game data…'],
      ['Finding sources for "feather".', '🗺️ Working out where to get "feather"…'],
      ['Inspecting NPC "Hill Giant".', '👀 Sizing up "Hill Giant"…'],
      ['Checking game state.', '📋 Checking my health, bag and surroundings…'],
      ['Looking at the game view.', '👁️ Taking a look around…'],
      ['Set a timer for 20 min.', '⏰ I will check back in 20 min'],
      ['Switched to a stronger model: stuck on a door.', '🧠 Thinking harder about this one…'],
      ['Auto-escalated after repeated identical failures.', '🧠 Thinking harder about this one…'],
    ];
    for (const [raw, friendly] of cases) expect(progressText(raw)).toBe(friendly);
  });

  test('keeps an unknown line as it is, with its spaces collapsed', () => {
    expect(progressText('  Something   new.  ')).toBe('Something new.');
  });
});
