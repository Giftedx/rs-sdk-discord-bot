// Rare posts in the main channel: level milestones, deaths, receipts and a daily recap.
// A hard limit caps milestone, death, and receipt posts per hour. Quest posts, goal announcements and the daily recap are exempt (exemptCap = true); DISCORD_RECAP_HOUR_UTC sets the recap hour.
import { isValidSkillEntry, type PartyMember, type SkillSample, type StoryFeat, type XpChartCard } from '../cards/schema';
import { xpChartData } from '../cards/xp-chart';
import { eventText, type GameEvent } from '../events/diff';
import { errText } from '../shared/runtime';
import { capCodePoints, neutralizeLinks, sanitizeDiscordText, sanitizeForDiscord, type SecretSource } from '../shared/sanitize';
import type { Handle, Logger, Timers } from './types';

// The skill levels that get a post in the main channel. The demo world gives fast XP, so a post
// every 10 levels floods the channel. Settable with MILESTONE_LEVELS.
export const MILESTONE_LEVELS: readonly number[] = [10, 25, 50, 75, 90, 99];
export const DEFAULT_MAX_PER_HOUR = 4;
/** Quest posts skip DEFAULT_MAX_PER_HOUR but keep their own bound. */
export const QUEST_MAX_PER_HOUR = 6;
export const DEFAULT_MERGE_WINDOW_SEC = 60;
export const MAX_IN_MEMORY_EVENTS = 10_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The adapter must send with allowedMentions { parse: [] }. */
export interface PostChannel {
  /** extra: more PNGs after png. alt: what the pictures show, when the content does not say it. silent: send with MessageFlags.SuppressNotifications. */
  send(content: string, png?: Uint8Array, opts?: { extra?: Uint8Array[]; alt?: string; silent?: boolean; reaction?: string }): Promise<void>;
}

/** What a drawn card can show: one event, or the daily recap. */
export type CardSubject = GameEvent | { kind: 'recap'; recap: Recap };

/** One row of the events table: type is the event kind, data the GameEvent when it was stored. */
export interface StoredEvent {
  time: number;
  type: string;
  data?: unknown;
}

type LevelUp = Extract<GameEvent, { kind: 'level_up' }>;

export interface MainPostsOptions {
  reaction?: (subject?: CardSubject) => string | undefined;
  channel: PostChannel;
  secrets: SecretSource;
  /** Character/account names to redact as whole words (even when 3 characters). */
  names?: string[];
  /** Strip embedded occurrences of names too. Defaults to true when names is non-empty. */
  embedNames?: boolean;
  timers: Timers;
  log: Logger;
  maxPerHour?: number;
  /** UTC hour (0-23) of the daily recap. Undefined turns the recap off. */
  recapHourUtc?: number;
  /** Spend in USD since a time in ms. Without it the recap names no cost. */
  spendSince?: (sinceMs: number) => number;
  /** Draws a PNG card for a post. Null or an error sends the text alone. */
  draw?: (subject: CardSubject) => Promise<Uint8Array | null>;
  /** Level-ups within this time become one post. 0 posts each at once. */
  mergeWindowSec?: number;
  // The skill levels that get a post. Default MILESTONE_LEVELS.
  milestoneLevels?: readonly number[];
  /** Rows of the events table since a time in ms. With it the recap survives a restart. */
  eventsSince?: (sinceMs: number) => StoredEvent[];
  /** XP gained per skill since a time in ms, for example xpGains() of the stored snapshots. */
  xpGainedSince?: (sinceMs: number) => Record<string, number>;
  /** Skill samples since a time in ms. With drawChart the recap gets an XP chart of the last 24 hours. */
  xpSamplesSince?: (sinceMs: number) => SkillSample[];
  /** Draws the XP chart card. Null or an error sends the recap without it. */
  drawChart?: (data: XpChartCard) => Promise<Uint8Array | null>;
  /** Default false: main posts notify the members. */
  silent?: boolean;
  /** A close picture of the character. A death post attaches it after the card. */
  portrait?: () => Promise<Uint8Array | null>;
  /** The part of the story since a time in ms: its heroes, its best feats and the count of its requests. */
  storySince?: (sinceMs: number) => { party: PartyMember[]; feats: StoryFeat[]; requests: number };
  /** Optional account summary levels for the daily recap. */
  levelsSummary?: () => { totalLevel?: number; combatLevel?: number } | null;
}

export interface Recap {
  levelUps: number;
  items: number;
  /** Distinct non-coin item names gained during the period. */
  distinctItems?: number;
  /** Total Coins quantity gained separately from item drops. */
  coins?: number;
  deaths: number;
  /** Requests of players that the account did. */
  requests?: number;
  /** Quests finished in the period. */
  quests?: number;
  /** Null without a public cost. */
  spendUsd: number | null;
  /** The count of events in the period. The recap is not posted when it is 0. */
  events?: number;
  /** XP gained per skill, most first. */
  xpBySkill?: { skill: string; xp: number }[];
  /** The players whose requests made the period, most levels and quests first. */
  party?: PartyMember[];
  /** The best feats of the period: finished quests, then levels. */
  feats?: StoryFeat[];
  totalLevel?: number;
  combatLevel?: number;
}

/** XP gained per skill from the first to the last valid sample per skill. */
export function xpGains(samples: SkillSample[]): Record<string, number> {
  const sorted = samples.filter((s) => Number.isFinite(s.time)).sort((a, b) => a.time - b.time);
  if (sorted.length < 2) return {};
  const firstXp = new Map<string, number>();
  const lastXp = new Map<string, number>();
  for (const s of sorted) {
    for (const [name, k] of Object.entries(s.skills)) {
      if (!isValidSkillEntry(k)) continue;
      if (!firstXp.has(name)) firstXp.set(name, k.xp);
      lastXp.set(name, k.xp);
    }
  }
  const out: Record<string, number> = {};
  for (const [name, end] of lastXp) {
    const start = firstXp.get(name) ?? end;
    const gain = end - start;
    if (gain > 0) out[name] = gain;
  }
  return out;
}

/** Joins level-ups of one burst: one entry per skill, from the lowest level to the highest. */
export function mergeLevelUps(list: LevelUp[], levels: readonly number[] = MILESTONE_LEVELS): LevelUp[] {
  const merged = new Map<string, LevelUp>();
  for (const e of list) {
    const m = merged.get(e.skill);
    // The thanks go to the player whose request passed the milestone, also when another request went on from there.
    const thanked = !m || (passedMilestone(e, levels) ?? 0) >= (passedMilestone(m, levels) ?? 0) ? e.by : m.by;
    const { by: _, ...top } = m && m.level > e.level ? m : e;
    merged.set(e.skill, { ...top, from: Math.min(m?.from ?? e.from, e.from), ...(thanked ? { by: thanked } : {}) });
  }
  return [...merged.values()];
}

// The highest milestone level that a level-up passed, or null.
export function passedMilestone(e: LevelUp, levels: readonly number[] = MILESTONE_LEVELS): number | null {
  let best: number | null = null;
  for (const m of levels) if (e.from < m && e.level >= m) best = best === null ? m : Math.max(best, m);
  return best;
}

function milestonePhrase(e: LevelUp, levels: readonly number[]): string {
  const m = passedMilestone(e, levels) ?? e.level;
  return m === e.level ? `${e.skill} ${e.level}` : `${e.skill} ${m} (now ${e.level})`;
}

/** " Thanks to Robin and Sam." for the players whose requests did it, or nothing. */
function thanks(by: (string | undefined)[]): string {
  const names = [...new Set(by.map((n) => cleanAdventurerName(n ?? '')).filter(Boolean))].slice(0, 3);
  const last = names.pop();
  return last ? ` Thanks to ${names.length > 0 ? `${names.join(', ')} and ` : ''}${last}.` : '';
}

function levelsText(list: LevelUp[], levels: readonly number[]): string {
  const hit = list.filter((e) => passedMilestone(e, levels) !== null);
  return `🎉 Milestone: ${hit.map((e) => milestonePhrase(e, levels)).join(', ')}!${thanks(hit.map((e) => e.by))}`;
}

/** True for major total-level milestones promoted to the main channel and gallery. */
export function isMajorTotalLevel(total: number): boolean {
  if (!Number.isInteger(total) || total < 50) return false;
  if (total <= 300) return total % 50 === 0;
  return total % 100 === 0;
}

export function isMilestone(e: GameEvent, levels: readonly number[] = MILESTONE_LEVELS): boolean {
  if (e.kind === 'level_up') return passedMilestone(e, levels) !== null;
  if (e.kind === 'total_level') return isMajorTotalLevel(e.total);
  return e.kind === 'death' || e.kind === 'instruction_done' || e.kind === 'quest';
}

export function postText(e: GameEvent, levels: readonly number[] = MILESTONE_LEVELS): string {
  if (e.kind === 'level_up') return levelsText([e], levels);
  if (e.kind === 'total_level') return `🏆 Total level ${e.total}!${thanks([e.by])}`;
  if (e.kind === 'instruction_done') return `Receipt: ${eventText(e)}`;
  if (e.kind === 'quest') return `📜🎉 Quest complete${e.name ? `: **${e.name}**!` : '! Another one for the quest log.'}${thanks([e.by]) || ' Nice work, team!'}`;
  return eventText(e);
}

const plural = (n: number, singular: string, pluralWord = `${singular}s`): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? singular : pluralWord}`;

function cleanAdventurerName(raw: string): string {
  const flat = raw
    .toWellFormed()
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, (m, offset: number, s: string) =>
      m === '\u200b' && offset > 0 && (s[offset - 1] === '@' || s[offset - 1] === '<' || s[offset - 1] === ']') ? '\u200b' : ' ',
    )
    .replace(/[*`~|]/g, '')
    .trim();
  if (!flat) return '';
  return neutralizeLinks(sanitizeForDiscord(capCodePoints(flat, 32), []));
}

export function recapText(r: Recap): string {
  const parts: string[] = [];
  if (r.levelUps > 0) parts.push(plural(r.levelUps, 'level-up'));
  if (r.items > 0) {
    parts.push(
      r.distinctItems !== undefined && r.distinctItems > 0 && r.distinctItems !== r.items
        ? `${r.items.toLocaleString('en-US')} items of ${plural(r.distinctItems, 'kind')}`
        : plural(r.items, 'item'),
    );
  }
  if (r.coins && r.coins > 0) parts.push(plural(r.coins, 'coin'));
  if (r.quests && r.quests > 0) parts.push(plural(r.quests, 'quest'));
  if (r.deaths > 0) parts.push(plural(r.deaths, 'death'));
  if (r.requests) parts.push(plural(r.requests, 'request'));
  if (r.spendUsd !== null) parts.push(`$${r.spendUsd.toFixed(2)} spent`);

  const sections: string[] = [];
  if (parts.length > 0) sections.push(`Last 24 hours: ${parts.join(', ')}.`);
  if (r.xpBySkill && r.xpBySkill.length > 0) {
    sections.push(`XP: ${r.xpBySkill.map((x) => `${x.skill} +${x.xp.toLocaleString('en-US')}`).join(', ')}.`);
  }
  const lvlParts: string[] = [];
  if (typeof r.totalLevel === 'number' && Number.isFinite(r.totalLevel) && r.totalLevel > 0) {
    lvlParts.push(`Total level ${r.totalLevel.toLocaleString('en-US')}`);
  }
  if (typeof r.combatLevel === 'number' && Number.isFinite(r.combatLevel) && r.combatLevel > 0) {
    lvlParts.push(`Combat ${r.combatLevel}`);
  }
  if (lvlParts.length > 0) sections.push(`${lvlParts.join(', ')}.`);
  const heroes = (r.party ?? []).map((p) => {
    const deeds = [
      ...(p.levels > 0 ? [plural(p.levels, 'level')] : []),
      ...(p.quests > 0 ? [plural(p.quests, 'quest')] : []),
      ...(p.requests > 0 ? [plural(p.requests, 'request')] : []),
    ].join(', ');
    return { name: cleanAdventurerName(p.name), deeds };
  }).filter((p) => p.name && p.deeds);
  if (heroes.length > 0) sections.push(`Heroes of the day: ${heroes.map((p) => `${p.name} (${p.deeds})`).join(', ')}.`);
  if (sections.length === 0) return 'Last 24 hours: quiet day.';
  return parts.length > 0 ? sections.join(' ') : `Last 24 hours: ${sections.join(' ')}`;
}

/** The words above the recap card. The card shows the rest, and its description is recapText(). */
export function recapCaption(r: Recap): string {
  const xp = (r.xpBySkill ?? []).reduce((sum, x) => sum + x.xp, 0);
  const facts = [
    ...(xp > 0 ? [`${xp.toLocaleString('en-US')} XP`] : []),
    ...(r.levelUps > 0 ? [plural(r.levelUps, 'level-up')] : []),
    ...(r.quests ? [plural(r.quests, 'quest')] : []),
    ...(r.deaths > 0 ? [plural(r.deaths, 'death')] : []),
  ];
  return `📜 Our last 24 hours: ${facts.join(', ') || 'a quiet day'}.${thanks((r.party ?? []).map((p) => p.name))}`;
}

function isValidItemCount(v: unknown): v is { name: string; count: number } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.name === 'string' && typeof o.count === 'number' && Number.isFinite(o.count) && o.count >= 0;
}

function asEvent(row: StoredEvent): GameEvent | null {
  const d = row.data;
  if (typeof d !== 'object' || d === null || Array.isArray(d)) return null;
  const o = d as Record<string, unknown>;
  if (o.kind !== row.type) return null;
  switch (o.kind) {
    case 'level_up':
      if (
        typeof o.skill !== 'string'
        || typeof o.from !== 'number' || !Number.isFinite(o.from)
        || typeof o.level !== 'number' || !Number.isFinite(o.level)
        || o.level < o.from
      ) return null;
      return d as GameEvent;
    case 'total_level':
      if (typeof o.total !== 'number' || !Number.isFinite(o.total)) return null;
      return d as GameEvent;
    case 'item_gain':
      if (!Array.isArray(o.items) || !o.items.every(isValidItemCount)) return null;
      return d as GameEvent;
    case 'death':
      if (o.lost !== undefined && (!Array.isArray(o.lost) || !o.lost.every(isValidItemCount))) return null;
      if (o.killer !== undefined && typeof o.killer !== 'string') return null;
      return d as GameEvent;
    case 'instruction_done':
      if (typeof o.instruction !== 'string' || typeof o.outcome !== 'string') return null;
      return d as GameEvent;
    case 'quest':
      return typeof o.name === 'string' ? { kind: 'quest', name: o.name } : { kind: 'quest' };
    default:
      return null;
  }
}

export function msUntilUtcHour(now: number, hour: number): number {
  const d = new Date(now);
  let at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour);
  if (at <= now) at += DAY;
  return at - now;
}

export class MainPosts {
  private events: { at: number; e: GameEvent }[] = [];
  private sent: { at: number }[] = [];
  private questSent: { at: number }[] = [];
  private recapTimer: Handle | null = null;
  private mergeTimer: Handle | null = null;
  private pendingLevels: LevelUp[] = [];
  // After stop(), a recap that was posting does not arm the next one.
  private stopped = false;
  private lastRecapSlot: number | null = null;
  private readonly maxPerHour: number;
  private readonly mergeMs: number;
  private readonly levels: readonly number[];

  constructor(private readonly o: MainPostsOptions) {
    this.maxPerHour = o.maxPerHour ?? DEFAULT_MAX_PER_HOUR;
    this.mergeMs = Math.max(0, (o.mergeWindowSec ?? DEFAULT_MERGE_WINDOW_SEC) * 1000);
    this.levels = o.milestoneLevels && o.milestoneLevels.length > 0 ? o.milestoneLevels : MILESTONE_LEVELS;
    if (o.recapHourUtc !== undefined && !(Number.isInteger(o.recapHourUtc) && o.recapHourUtc >= 0 && o.recapHourUtc <= 23)) {
      throw new Error('recapHourUtc must be an integer from 0 to 23');
    }
  }

  start(): void {
    if (this.stopped || this.o.recapHourUtc === undefined || this.recapTimer !== null) return;
    const hour = this.o.recapHourUtc;
    const now = this.o.timers.now();
    let delay = msUntilUtcHour(now, hour);
    const targetAt = now + delay;
    const slot = Math.floor(targetAt / HOUR);
    // Avoid double-firing or spinning when a timer wakes slightly early around the target hour.
    if (this.lastRecapSlot === slot || (this.lastRecapSlot !== null && delay < 60_000)) {
      delay += DAY;
    }
    this.recapTimer = this.o.timers.setTimeout(() => {
      this.recapTimer = null;
      this.lastRecapSlot = Math.floor((now + delay) / HOUR);
      // A synchronous throw in postRecap() must not stop the later recaps.
      void Promise.resolve()
        .then(() => this.postRecap())
        .catch((err) => this.o.log(`posts: recap failed: ${errText(err)}`))
        .finally(() => this.start());
    }, delay);
  }

  /** Stops the timers. Level-ups that wait for the merge window are dropped; call flushLevels() first to post them. */
  stop(): void {
    this.stopped = true;
    if (this.recapTimer !== null) this.o.timers.clearTimeout(this.recapTimer);
    this.recapTimer = null;
    if (this.mergeTimer !== null) this.o.timers.clearTimeout(this.mergeTimer);
    this.mergeTimer = null;
    this.pendingLevels = [];
  }

  /**
   * Records the event for the recap and posts it when it is a milestone. Returns true if it was posted.
   * A level-up waits for the merge window and then returns false; the merged post follows.
   */
  async onEvent(e: GameEvent): Promise<boolean> {
    if (this.stopped) return false;
    this.record(e);
    if (e.kind === 'level_up' && this.mergeMs > 0) {
      this.pendingLevels.push(e);
      if (this.mergeTimer === null) {
        this.mergeTimer = this.o.timers.setTimeout(() => {
          this.mergeTimer = null;
          void this.flushLevels();
        }, this.mergeMs);
      }
      return false;
    }
    if (!isMilestone(e, this.levels)) return false;
    const portrait = this.o.portrait;
    // A quest is rare (a few dozen in the game), so its post never waits behind level-ups. Its own
    // cap still bounds a false quest signal that repeats.
    if (e.kind === 'quest' && this.postsOn()) {
      const now = this.o.timers.now();
      this.questSent = this.questSent.filter((s) => s.at > now - HOUR);
      if (this.questSent.length >= QUEST_MAX_PER_HOUR) {
        this.o.log(`posts: quest cap of ${QUEST_MAX_PER_HOUR} per hour reached, quest post dropped`);
        return false;
      }
      const slot = { at: now };
      this.questSent.push(slot);
      const ok = await this.post(postText(e, this.levels), e, undefined, true);
      if (!ok) {
        const i = this.questSent.indexOf(slot);
        if (i >= 0) this.questSent.splice(i, 1);
      }
      return ok;
    }
    return this.post(postText(e, this.levels), e, e.kind === 'death' && portrait ? () => portrait() : undefined);
  }

  /** Posts the waiting level-ups as one post if one of them is a milestone. */
  flushLevels(): Promise<boolean> {
    if (this.mergeTimer !== null) this.o.timers.clearTimeout(this.mergeTimer);
    this.mergeTimer = null;
    const merged = mergeLevelUps(this.pendingLevels, this.levels);
    this.pendingLevels = [];
    const milestones = merged.filter((x) => isMilestone(x, this.levels));
    const first = milestones[0];
    if (!first) return Promise.resolve(false);
    const rest = milestones.slice(1, 4);
    const draw = this.o.draw;
    return this.post(
      levelsText(merged, this.levels),
      first,
      rest.length > 0 && draw
        ? async () => {
            const drawn = await Promise.all(
              rest.map((m) =>
                draw(m).catch((err) => {
                  this.o.log(`posts: extra card not drawn: ${errText(err)}`);
                  return null;
                }),
              ),
            );
            return drawn.filter((p): p is Uint8Array => p !== null);
          }
        : undefined,
    );
  }

  /** Posts one line of the bot, such as a reached goal, outside the hourly cap. Returns true if it was posted. */
  announce(text: string): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    return this.post(text, undefined, undefined, this.postsOn());
  }

  /** DISCORD_POSTS_PER_HOUR=0 turns off every event post, the cap-exempt quest and goal posts too. */
  private postsOn(): boolean {
    return this.maxPerHour > 0;
  }

  /** Records the event for the recap only. For events that already have their own message. */
  record(e: GameEvent): void {
    const now = this.o.timers.now();
    this.events.push({ at: now, e });
    const cutoff = now - DAY;
    let drop = 0;
    while (drop < this.events.length && this.events[drop]!.at <= cutoff) drop++;
    if (this.events.length - drop > MAX_IN_MEMORY_EVENTS) {
      drop = this.events.length - MAX_IN_MEMORY_EVENTS;
    }
    if (drop > 0) this.events.splice(0, drop);
  }

  recap(): Recap {
    const now = this.o.timers.now();
    const r: Recap = { levelUps: 0, items: 0, distinctItems: 0, coins: 0, deaths: 0, spendUsd: null, events: 0 };
    const distinctNames = new Set<string>();
    let rows: { type: string; e: GameEvent | null }[] | null = null;
    if (this.o.eventsSince) {
      try {
        rows = this.o.eventsSince(now - DAY).map((x) => ({ type: x.type, e: asEvent(x) }));
      } catch (err) {
        this.o.log(`posts: cannot read events, the recap uses the events since the start: ${errText(err)}`);
      }
    }
    rows ??= this.events.filter((x) => x.at > now - DAY).map((x) => ({ type: x.e.kind, e: x.e }));
    for (const { type, e } of rows) {
      if (type === 'level_up') { r.events!++; r.levelUps += e?.kind === 'level_up' ? e.level - e.from : 1; }
      else if (type === 'item_gain') {
        r.events!++;
        if (e?.kind === 'item_gain') {
          for (const it of e.items) {
            if (it.name.trim().toLowerCase() === 'coins') r.coins = (r.coins ?? 0) + it.count;
            else {
              r.items += it.count;
              if (it.count > 0) distinctNames.add(it.name);
            }
          }
        }
      }
      else if (type === 'death') { r.events!++; r.deaths++; }
      else if (type === 'quest') { r.events!++; r.quests = (r.quests ?? 0) + 1; }
      else if (type === 'instruction_done') r.events!++;
    }
    r.distinctItems = distinctNames.size;
    if (this.o.xpGainedSince) {
      try {
        const xp = this.o.xpGainedSince(now - DAY);
        r.xpBySkill = Object.entries(xp).filter(([, n]) => n > 0).map(([skill, n]) => ({ skill, xp: n })).sort((a, b) => b.xp - a.xp);
      } catch (err) {
        this.o.log(`posts: cannot read xp: ${errText(err)}`);
      }
    }
    if (this.o.spendSince) {
      try {
        r.spendUsd = this.o.spendSince(now - DAY);
      } catch (err) {
        this.o.log(`posts: cannot read spend: ${errText(err)}`);
      }
    }
    if (this.o.storySince) {
      try {
        const { party, feats, requests } = this.o.storySince(now - DAY);
        if (party.length > 0) r.party = party;
        if (feats.length > 0) r.feats = feats;
        r.requests = requests;
      } catch (err) {
        this.o.log(`posts: cannot read the story: ${errText(err)}`);
      }
    }
    if (this.o.levelsSummary) {
      try {
        const lv = this.o.levelsSummary();
        if (lv) {
          if (typeof lv.totalLevel === 'number' && Number.isFinite(lv.totalLevel) && lv.totalLevel > 0) {
            r.totalLevel = Math.round(lv.totalLevel);
          }
          if (typeof lv.combatLevel === 'number' && Number.isFinite(lv.combatLevel) && lv.combatLevel > 0) {
            r.combatLevel = Math.round(lv.combatLevel);
          }
        }
      } catch (err) {
        this.o.log(`posts: cannot read levels summary: ${errText(err)}`);
      }
    }
    return r;
  }

  /** Posts the recap, or nothing on a day with no events or XP. Exempt from the hourly event burst cap. */
  postRecap(): Promise<boolean> {
    const recap = this.recap();
    if (recap.events === 0 && (recap.xpBySkill?.length ?? 0) === 0) {
      this.o.log('posts: no events in the last 24 hours, recap skipped');
      return Promise.resolve(false);
    }
    return this.post(recapText(recap), { kind: 'recap', recap }, () => this.chart(), true, recapCaption(recap));
  }

  private async chart(): Promise<Uint8Array | null> {
    if (!this.o.xpSamplesSince || !this.o.drawChart) return null;
    const now = this.o.timers.now();
    const data = xpChartData(this.o.xpSamplesSince(now - DAY), now);
    return data ? this.o.drawChart(data) : null;
  }

  /** `caption` takes the place of `text` above a drawn card. `text` then describes the card. */
  private async post(
    text: string,
    subject?: CardSubject,
    more?: () => Promise<Uint8Array | Uint8Array[] | null>,
    exemptCap = false,
    caption?: string,
  ): Promise<boolean> {
    const now = this.o.timers.now();
    this.sent = this.sent.filter((s) => s.at > now - HOUR);
    if (!exemptCap && this.sent.length >= this.maxPerHour) {
      this.o.log(`posts: hourly cap of ${this.maxPerHour} reached, ${subject?.kind ?? 'text'} post dropped`);
      return false;
    }
    const slot = exemptCap ? null : { at: now };
    if (slot) this.sent.push(slot);
    try {
      let png: Uint8Array | null = null;
      if (subject && this.o.draw) {
        png = await this.o.draw(subject).catch((err) => {
          this.o.log(`posts: card not drawn: ${errText(err)}`);
          return null;
        });
      }
      const rawExtra = more ? await more().catch((err) => {
        this.o.log(`posts: extra picture not drawn: ${errText(err)}`);
        return null;
      }) : null;
      const extra = Array.isArray(rawExtra) ? rawExtra : rawExtra ? [rawExtra] : [];
      const names = this.o.names ?? [];
      const embedNames = this.o.embedNames ?? names.length > 0;
      const safe = (s: string): string => sanitizeDiscordText(s, this.o.secrets, names, 'my character', undefined, embedNames, true);
      const short = png && caption;
      const reaction = this.o.reaction?.(subject);
      await this.o.channel.send(safe(short || text), png ?? undefined, {
        ...(extra.length > 0 ? { extra } : {}), ...(short ? { alt: safe(text) } : {}), silent: this.o.silent ?? false,
        ...(reaction ? { reaction } : {}),
      });
      return true;
    } catch (err) {
      if (slot) {
        const i = this.sent.indexOf(slot);
        if (i >= 0) this.sent.splice(i, 1);
      }
      this.o.log(`posts: send failed: ${errText(err)}`);
      return false;
    }
  }
}
