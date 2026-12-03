// Friendly progress lines for the "Working on" message and the status card. The agent tools
// (src/agent/tools.ts) report each step in developer words, such as "Running saved script `walk-to`.";
// progressText() turns a known line into a short sentence with an emoji, and keeps an unknown line.
// The executor logs the raw line, so the server log keeps the exact step.

const QUOTED = '"([^"]*)"';

/** The text after a leading verb, without a trailing period, with its first letter in capitals. */
const sentence = (s: string): string => {
  const t = s.trim().replace(/\.+$/, '');
  return t.charAt(0).toUpperCase() + t.slice(1);
};

interface Rule {
  re: RegExp;
  text: (m: RegExpExecArray) => string;
}

const RULES: Rule[] = [
  // run_code with a label: walking gets its own emoji, anything else keeps the AI's label.
  { re: /^Running: (?:walk(?:ing)?|head(?:ing)?|travel(?:ling|ing)?|go(?:ing)?)\s+(?:back\s+)?to\s+(.+?)\.?$/i, text: m => `🚶 Walking to ${m[1]}…` },
  { re: /^Running: (.+)$/i, text: m => `🎮 ${sentence(m[1]!)}…` },
  { re: /^Running new code\.?$/i, text: () => '🎮 Trying something new in the game…' },
  { re: /^Running saved script `walk-to`\.?$/i, text: () => '🚶 Walking there with my saved "walk-to" route…' },
  { re: /^Running saved script `([^`]+)`\.?$/i, text: m => `📜 Using my saved routine "${m[1]}"…` },
  { re: /^Saved script `([^`]+)`\.?$/i, text: m => `💾 Saved a new routine "${m[1]}" for next time` },
  { re: /^Edited script `([^`]+)`\.?$/i, text: m => `🛠️ Improved my routine "${m[1]}"` },
  { re: /^Restored script `([^`]+)`.*$/i, text: m => `♻️ Went back to a working copy of "${m[1]}"` },
  { re: new RegExp(`^Searching knowledge for ${QUOTED}\\.?$`, 'i'), text: m => `🔎 Checking the game wiki for "${m[1]}"…` },
  { re: new RegExp(`^Looking up game data for ${QUOTED}\\.?$`, 'i'), text: m => `📖 Looking up "${m[1]}" in the game data…` },
  { re: new RegExp(`^Finding sources for ${QUOTED}\\.?$`, 'i'), text: m => `🗺️ Working out where to get "${m[1]}"…` },
  { re: new RegExp(`^Inspecting NPC ${QUOTED}\\.?$`, 'i'), text: m => `👀 Sizing up "${m[1]}"…` },
  { re: /^Checking game state\.?$/i, text: () => '📋 Checking my health, bag and surroundings…' },
  { re: /^Looking at the game view\.?$/i, text: () => '👁️ Taking a look around…' },
  { re: /^Set a timer for (\d+) min\.?$/i, text: m => `⏰ I will check back in ${m[1]} min` },
  { re: /^(?:Switched to a stronger model\b.*|Auto-escalated\b.*)$/i, text: () => '🧠 Thinking harder about this one…' },
];

/** The friendly form of one agent progress line, or the line itself when no rule knows it. */
export function progressText(raw: string): string {
  const line = raw.replace(/\s+/g, ' ').trim();
  for (const r of RULES) {
    const m = r.re.exec(line);
    if (m) return r.text(m);
  }
  return line;
}
