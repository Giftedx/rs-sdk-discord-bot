// The story of the account: its feats and the players whose requests made them. The database keeps
// both for good. This file turns them into the Story card and into text.
import type { PartyMember, StoryCard, StoryFeat } from '../cards/schema';
import type { GameEvent } from '../events/diff';
import type { FeatKind, FeatRow, InstructionRow, Story } from '../orchestrator/db';
import { hasVisible } from '../shared/sanitize';

const DAY = 24 * 3_600_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const UNKNOWN_PLAYER = 'a player';

/** The player whose request runs now, or null for a timer, a trigger or the autopilot. */
export function playerOf(row: InstructionRow | null | undefined): { user: string; userId: string | null } | null {
  return row?.userId && (row.wake === 'instruction' || row.wake === 'continue') ? { user: row.user, userId: row.userId } : null;
}

/** The feat of a game event, or null. A quest event has no name, so record_quest adds that feat. */
export function featOf(e: GameEvent): { kind: FeatKind; name?: string; value?: number; gain?: number } | null {
  if (e.kind === 'level_up') return { kind: 'level', name: e.skill, value: e.level, gain: e.level - e.from };
  if (e.kind === 'total_level') return { kind: 'total', value: e.total };
  return e.kind === 'death' ? { kind: 'death' } : null;
}

export interface StoryFacts {
  totalLevel?: number;
  /** Every quest that the account finished, also the ones that no feat names. */
  quests?: number;
}

/** The UTC day of a feat: "today", "yesterday" or a date such as "20 Dec". */
export function dayOf(at: number, now: number): string {
  const days = Math.floor(now / DAY) - Math.floor(at / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  const d = new Date(at);
  const year = d.getUTCFullYear() === new Date(now).getUTCFullYear() ? '' : ` ${d.getUTCFullYear()}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year}`;
}

// A display name is any text. Without these signs it cannot format or hide the text around it.
export const playerName = (raw: string, clean: (s: string) => string): string => clean(raw).replace(/[*`~|\\]/g, '').replace(/\s+/g, ' ').trim();

/** The party with names that are safe to show. */
function partyData(party: Story['party'], clean: (s: string) => string): PartyMember[] {
  return party.map(p => {
    const name = playerName(p.name, clean);
    return { ...p, name: hasVisible(name) ? name : UNKNOWN_PLAYER };
  });
}

const FEATS_SHOWN = 8;
const RECAP_FEATS = 5;
const RECAP_HEROES = 4;

type MergedFeat = Omit<FeatRow, 'by'> & { by: string[] };

/**
 * Joins the levels of a skill in a day: eleven Slayer levels are one feat, "Slayer 38 to 49".
 * Levels with a player and levels without one stay apart, so a line thanks nobody for more than they gave.
 * Of the total levels of a day, the last one stays, with its own player. `feats` is newest first.
 * `byDay` false takes the whole list as one day.
 */
export function mergeFeats(feats: FeatRow[], byDay = true): MergedFeat[] {
  const out: MergedFeat[] = [];
  const lines = new Map<string, (typeof out)[number]>();
  for (const f of feats) {
    const by = f.by === null ? [] : [f.by];
    const key = `${f.kind}:${f.name}:${byDay ? Math.floor(f.at / DAY) : ''}`;
    const line = f.kind === 'level' || f.kind === 'total' ? lines.get(key) : undefined;
    if (line && f.kind === 'total') continue;
    if (line && (line.by.length > 0) === (by.length > 0)) {
      line.gain += f.gain;
      for (const name of by) if (!line.by.includes(name)) line.by.push(name);
      continue;
    }
    const added = { ...f, by };
    lines.set(key, added);
    out.push(added);
  }
  return out;
}

function cardFeat(f: MergedFeat, now: number, clean: (s: string) => string): StoryFeat {
  const names = f.by.map(n => playerName(n, clean)).filter(hasVisible);
  const from = f.value - f.gain;
  return {
    kind: f.kind,
    ...(f.name ? { name: clean(f.name) } : {}),
    ...(f.value > 0 ? { value: f.value } : {}),
    ...(f.kind === 'level' && f.gain > 1 && from > 0 ? { from } : {}),
    ...(names.length > 0 ? { by: names.length === 1 ? names[0]! : `${names.length} players` } : {}),
    when: dayOf(f.at, now),
  };
}

export function storyData(story: Story, facts: StoryFacts, now: number, clean: (s: string) => string): StoryCard {
  const feats = mergeFeats(story.feats);
  return {
    day: story.since === null ? 1 : Math.floor(now / DAY) - Math.floor(story.since / DAY) + 1,
    ...(facts.totalLevel ? { totalLevel: facts.totalLevel } : {}),
    ...(facts.quests ? { quests: facts.quests } : {}),
    players: story.players,
    party: partyData(story.party, clean),
    feats: feats.slice(0, FEATS_SHOWN).map(f => cardFeat(f, now, clean)),
    ...(feats.length > FEATS_SHOWN ? { moreFeats: feats.length - FEATS_SHOWN } : {}),
  };
}

/** The part of the story that a daily recap tells: its heroes, its best feats and the count of its requests. */
export function dayStory(story: Story, now: number, clean: (s: string) => string): { party: PartyMember[]; feats: StoryFeat[]; requests: number } {
  const order: FeatKind[] = ['quest', 'total', 'level'];
  return {
    party: partyData(story.party.slice(0, RECAP_HEROES), clean),
    feats: mergeFeats(story.feats, false).filter(f => order.includes(f.kind))
      .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.gain - a.gain || b.value - a.value)
      .slice(0, RECAP_FEATS).map(f => cardFeat(f, now, clean)),
    requests: story.party.reduce((n, p) => n + p.requests, 0),
  };
}

const count = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

/** What one player gave, for example "3 levels, 1 quest, 5 requests". Zero counts are left out. */
export function deedsText(p: Omit<PartyMember, 'name'>): string {
  return [
    ...(p.levels > 0 ? [count(p.levels, 'level')] : []),
    ...(p.quests > 0 ? [count(p.quests, 'quest')] : []),
    ...(p.requests > 0 ? [count(p.requests, 'request')] : []),
  ].join(', ');
}

export function featText(f: StoryFeat): string {
  switch (f.kind) {
    case 'level': return `${f.name ?? 'Skill'} ${f.from ? `${f.from} to ` : ''}${f.value ?? '?'}`;
    case 'total': return `Total level ${(f.value ?? 0).toLocaleString('en-US')}`;
    case 'quest': return `Finished ${f.name ?? 'a quest'}`;
    case 'death': return 'Died';
  }
}

/** The story as text: the facts for an answer, the description of the picture and the reply without cards. */
export function storyText(d: StoryCard): string {
  if (d.party.length === 0 && d.feats.length === 0) return 'The story is still empty. It starts with your first request.';
  const head = [`Our story, day ${d.day}`, ...(d.totalLevel ? [`total level ${d.totalLevel.toLocaleString('en-US')}`] : []), ...(d.quests ? [count(d.quests, 'quest')] : [])].join(', ');
  const party = d.party.map(p => `${p.name} (${deedsText(p)})`).join('; ');
  const rest = d.players - d.party.length;
  const feats = d.feats.map(f => `${featText(f)}${f.by ? `, by a request of ${f.by}` : ''} (${f.when})`).join('; ');
  return [
    `${head}.`,
    ...(party ? [`The party: ${party}${rest > 0 ? `; and ${rest} more` : ''}.`] : []),
    ...(feats ? [`Latest feats: ${feats}${d.moreFeats ? `; and ${d.moreFeats.toLocaleString('en-US')} more` : ''}.`] : []),
  ].join('\n');
}
