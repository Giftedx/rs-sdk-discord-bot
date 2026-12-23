// One pinned status message per guild. It is edited on a timer while an instruction runs and on state/idle updates.
import { isValidSkillEntry, type LiveStatusCard, type LiveStatusQueueItem, type LiveStatusState, type SkillSample } from '../cards/schema';
import { progressBar, shortDuration } from '../shared/goal';
import { errText } from '../shared/runtime';
import { capCodePoints, DISCORD_MAX, sanitizeDiscordText, type SecretSource } from '../shared/sanitize';
import type { Handle, Logger, Timers } from './types';

export const CARD_MARKER = '[status card]';
const LEGACY_HEADER = `**Status** ${CARD_MARKER}`;
/** The constant start of every card. */
const CARD_HEADER = '🧭 **Adventurer Status**';
export const STATUS_ID = 'status';
/** The last line of the card: the card's words in plain language, for players who are new to the game. */
export const CARD_LEGEND = '📖 ❤️ HP = health · 🎒 = bag slots used (28 max) · ⭐ xp/h = experience per hour in the skill I train · /help explains the rest';
/** How many of the newest channel messages the card reads, in one page, when no pinned card is found. */
export const RECENT_CARD_LOOKUP = 50;
export const MAX_CARD_BUTTONS = 15;
export const CARD_INTERVAL_MS = 15_000;
export const XP_RATE_WINDOW_MS = 15 * 60_000;
const MIN_RATE_SPAN_MS = 60_000;

export interface CardButton {
  emojiId?: string;
  id: string;
  label: string;
  danger?: boolean;
  url?: string;
}

export interface CardEditOptions {
  keepAttachment?: boolean;
}

export interface CardView {
  goal: string;
  /** The running request, when the account also has a goal. The card then shows both. */
  request?: string;
  /** The measured progress of a structured goal; the card draws a bar. */
  goalProgress?: { current: number; target: number; pct: number; met: boolean; etaMs?: number; autopilot: boolean };
  step: string;
  hp: { hp: number; maxHp: number } | null;
  prayer?: LiveStatusCard['prayer'];
  opponent?: LiveStatusCard['opponent'];
  runEnergy?: number;
  queueLength: number;
  spend: { usedUsd: number; capUsd: number };
  /** Whether the public card shows the month's spend (DISCORD_SHOW_SPEND). Hidden when unset. */
  showSpend?: boolean;
  running: boolean;
  /** A short reason, for example "spend cap reached". */
  note?: string;
  /** A PNG frame from the game tab. */
  frame?: Uint8Array;
  /** Used inventory slots. The game has 28. */
  inventory?: { used: number; max: number };
  /** Skill snapshots; the card uses the last 15 minutes for the current skill and its XP per hour. */
  xpSamples?: SkillSample[];
  /** The text of the last event. */
  lastEvent?: string;
  /** The name of the running script. */
  script?: string;
  /** Short previews of queued requests. */
  queuePreview?: string[];
  /** Epoch ms when the current instruction started (rendered with Discord <t:unix:R>). */
  startedAt?: number;
  /** Epoch ms of the last event (rendered with Discord <t:unix:R>). */
  lastEventAt?: number;
  /** Epoch ms of this card update (rendered with Discord <t:unix:R>). */
  updatedAt?: number;
  /** Optional extra buttons (thread links / inspection buttons), up to 15 total (3 ActionRows) including Status. */
  buttons?: CardButton[];
  /** Whether the bot reads all channel messages (true/undefined) or requires an @mention (false). */
  readAll?: boolean;
  /** Optional current in-game place/area label. */
  place?: string;
  /** Optional structured queue items for richer preview rendering. */
  queueItems?: { text: string; user?: string; votes?: number }[];
  /** High-level card state badge ('live' | 'idle' | 'resting' | 'paused' | 'offline'). */
  stateKind?: LiveStatusState;
  /** Notice severity tone for the graphical card banner. */
  noteTone?: 'warn' | 'error' | 'info';
  /** Completed quest count vs total known quests. */
  quests?: { done: number; total?: number };
  /** The open Slayer task, as the game last said it. */
  slayer?: { name: string; left: number };
  /** Total skill level across all skills. */
  totalLevel?: number;
  /** Player combat level. */
  combatLevel?: number;
}

export type StatusCardInput = CardView;

export interface CardMessage {
  content: string;
  frame?: Uint8Array;
  /** Uploaded attachment filename when frame is present. Defaults to 'frame.png'. */
  attachmentName?: string;
  /** What the picture shows, for players who use a screen reader. */
  alt?: string;
  /** A button with url is a link button and sends no interaction. */
  buttons: CardButton[];
}

/** A pinned or recent message of this bot, with the custom ids of its buttons (link buttons have none). */
export interface RecentMessage {
  id: string;
  content: string;
  buttonIds: string[];
}

/** The part of a Discord channel the card needs. fetchPinned and fetchRecent return only the messages of this bot. */
export interface CardChannel {
  fetchPinned(): Promise<RecentMessage[]>;
  /** One page of the newest RECENT_CARD_LOOKUP channel messages, newest first. */
  fetchRecent(): Promise<RecentMessage[]>;
  send(msg: CardMessage): Promise<string>;
  edit(id: string, msg: CardMessage, opts?: CardEditOptions): Promise<void>;
  pin(id: string): Promise<void>;
}

export interface StatusCardOptions {
  channel: CardChannel;
  view: () => CardView | Promise<CardView>;
  secrets: SecretSource;
  /** Character/account names to redact as whole words (even when 3 characters). */
  names?: string[];
  /** Strip embedded occurrences of names too. Defaults to true when names is non-empty. */
  embedNames?: boolean;
  timers: Timers;
  log: Logger;
  intervalMs?: number;
  /** Renders the pinned Status Card as a graphical PNG (`status.png`). Returns null to fall back to plain text. */
  renderImage?: (data: LiveStatusCard, frame: Uint8Array | null) => Promise<Uint8Array | null>;
}

/** The skill with the most XP gained in the last 15 minutes of samples, and its XP per hour. */
export function currentSkill(samples: SkillSample[], windowMs = XP_RATE_WINDOW_MS): { name: string; level: number; xpPerHour: number } | null {
  const sorted = samples.filter((s) => Number.isFinite(s.time)).sort((a, b) => a.time - b.time);
  if (sorted.length < 2) return null;
  const last = sorted.at(-1)!;
  const startIdx = sorted.findIndex((s) => s.time >= last.time - windowMs);
  if (startIdx < 0) return null;
  const first = sorted[startIdx]!;
  const span = last.time - first.time;
  if (span < MIN_RATE_SPAN_MS) return null;
  let best: { name: string; level: number; gain: number } | null = null;
  for (const [name, k] of Object.entries(last.skills)) {
    if (!isValidSkillEntry(k)) continue;
    let baseXp: number | undefined;
    for (let i = startIdx; i < sorted.length; i++) {
      const entry = sorted[i]!.skills[name];
      if (isValidSkillEntry(entry)) {
        baseXp = entry.xp;
        break;
      }
    }
    const gain = k.xp - (baseXp ?? k.xp);
    if (gain > 0 && (!best || gain > best.gain)) best = { name, level: k.level, gain };
  }
  return best ? { name: best.name, level: best.level, xpPerHour: Math.round((best.gain * 3_600_000) / span) } : null;
}

const tsRel = (ms: number | undefined): string | null =>
  typeof ms === 'number' && Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:R>` : null;

const SCRIPT_VERB_ING: Record<string, string> = {
  attack: 'attacking', bake: 'baking', bank: 'banking', brew: 'brewing', burn: 'burning',
  bury: 'burying', buy: 'buying', cast: 'casting', chop: 'chopping', collect: 'collecting',
  cook: 'cooking', craft: 'crafting', cut: 'cutting', deposit: 'depositing', drink: 'drinking',
  drop: 'dropping', eat: 'eating', equip: 'equipping', farm: 'farming', fight: 'fighting',
  fish: 'fishing', fletch: 'fletching', gather: 'gathering', grind: 'grinding', heal: 'healing',
  hunt: 'hunting', kill: 'killing', loot: 'looting', make: 'making', mine: 'mining',
  open: 'opening', pick: 'picking', pray: 'praying', restock: 'restocking', run: 'running',
  sell: 'selling', smelt: 'smelting', smith: 'smithing', spin: 'spinning', steal: 'stealing',
  talk: 'talking', tan: 'tanning', thieve: 'thieving', trade: 'trading', train: 'training',
  walk: 'walking', withdraw: 'withdrawing',
};

const SLUG_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i;

/** Turns kebab/snake script slugs like `chop-and-bank` into `Chopping & banking`. */
export function humanizeScriptName(name: string): string {
  const words = name.trim().split(/[-_]+/).filter(Boolean);
  if (words.length === 0) return name;
  const out = words.map((w, i) => {
    const low = w.toLowerCase();
    if (low === 'and') return '&';
    if (i === 0 || words[i - 1]?.toLowerCase() === 'and') {
      const ing = SCRIPT_VERB_ING[low];
      if (ing) return ing;
    }
    return w;
  });
  const joined = out.join(' ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function formatStepAndScript(step: string, script: string | null | undefined): string {
  const cleanStep = step.trim() || 'working';
  if (script) {
    const slug = SLUG_RE.test(script);
    const niceScript = slug ? humanizeScriptName(script) : script;
    const stepLow = cleanStep.toLowerCase();
    const scriptLow = script.toLowerCase();
    if (/^running (?:saved )?script\b/i.test(cleanStep) && stepLow.includes(scriptLow)) {
      return niceScript;
    }
    if (stepLow.includes(scriptLow) || (slug && stepLow.includes(niceScript.toLowerCase()))) {
      return cleanStep;
    }
    return slug ? `${cleanStep} (${niceScript})` : `${cleanStep} (script \`${script}\`)`;
  }
  const m = /^running (?:saved )?script\s+([a-z0-9]+(?:[-_][a-z0-9]+)+)\.?$/i.exec(cleanStep);
  if (m) return humanizeScriptName(m[1]!);
  return cleanStep;
}

function capCleanText(
  s: string | null | undefined,
  n: number,
  secrets: SecretSource,
  names: string[],
  embedNames: boolean,
): string | null {
  if (!s) return s ?? null;
  const clean = sanitizeDiscordText(s, secrets, names, 'my character', Number.MAX_SAFE_INTEGER, embedNames);
  const flat = clean.replace(/\s+/g, ' ').replace(/[*`]/g, '').trim();
  return flat ? capCodePoints(flat, n) : '';
}

function collectButtons(
  rawButtons: CardButton[] | undefined,
  cap: (s: string | null | undefined, n?: number) => string | null,
): CardButton[] {
  const buttons: CardButton[] = [{ id: STATUS_ID, label: 'Status' }];
  const seenIds = new Set<string>();
  for (const b of rawButtons ?? []) {
    if (buttons.length >= MAX_CARD_BUTTONS) break;
    const label = cap(b.label, 80);
    if (!label) continue;
    if (!b.url && b.id === STATUS_ID) {
      buttons[0] = { id: STATUS_ID, label, ...(b.danger ? { danger: true } : {}), ...(b.emojiId ? { emojiId: b.emojiId } : {}) };
      continue;
    }
    if (seenIds.has(b.id)) continue;
    seenIds.add(b.id);
    buttons.push(b.url ? { id: b.id, label, url: b.url } : {
      id: b.id, label, ...(b.danger ? { danger: true } : {}), ...(b.emojiId ? { emojiId: b.emojiId } : {}),
    });
  }
  return buttons;
}

/** Single-line Discord message header above a rendered Status Card PNG (or plain-text body). */
export function renderCardHeader(updatedAt?: number): string {
  const updatedRel = tsRel(updatedAt);
  // The header is constant text plus a timestamp. It skips redaction: an account name or secret
  // such as "status" or "adventurer" would alter the header, and each restart would pin a new card.
  return `${CARD_HEADER}${updatedRel ? ` · ${updatedRel}` : ''}`;
}

/** Builds and sanitizes the structured `live_status` card payload from a guild `CardView`. */
export function buildLiveStatusData(
  v: CardView,
  secrets: SecretSource,
  names: string[] = [],
  embedNames = names.length > 0,
): LiveStatusCard {
  const cap = (s: string | null | undefined, n = 200) => capCleanText(s, n, secrets, names, embedNames);
  const state: LiveStatusState = v.stateKind ?? (v.running ? 'live' : 'idle');
  let headline: string;
  let detail: string | undefined;
  let detailLabel: string | undefined;
  if (v.running) {
    const rawGoal = cap(v.request ?? v.goal, 120);
    const activity = formatStepAndScript(cap(v.step, 160) || 'working', cap(v.script, 60));
    headline = rawGoal || activity || 'Working on request.';
    if (rawGoal && activity && activity.toLowerCase() !== rawGoal.toLowerCase()) {
      detailLabel = 'Step';
      detail = cap(activity, 180) || undefined;
    }
  } else {
    headline = state === 'resting'
      ? 'Logged out (idle). Send a request to log back in.'
      : state === 'paused'
        ? 'Paused by operator.'
        : state === 'offline'
          ? (v.noteTone === 'error' && cap(v.note, 120)) || 'Reconnecting to the game...'
          : 'Idle — ready for your next request.';
    const last = cap(v.lastEvent, 180);
    if (last) {
      detailLabel = 'Last';
      detail = last;
    }
  }

  let goal: LiveStatusCard['goal'];
  const gp = v.goalProgress;
  if (gp) {
    const eta = gp.etaMs !== undefined ? shortDuration(gp.etaMs) : undefined;
    goal = {
      title: cap(v.goal, 110) || 'Active goal',
      current: gp.current,
      target: gp.target,
      pct: gp.pct,
      met: gp.met,
      ...(eta ? { eta } : {}),
      autopilot: gp.autopilot,
    };
  } else if (!v.running || v.request) {
    const gTitle = cap(v.goal, 110);
    if (gTitle && gTitle !== 'Waiting for an instruction.') goal = { title: gTitle };
  }

  const queue: LiveStatusQueueItem[] = (v.queueItems ?? [])
    .slice(0, 3)
    .map((q): LiveStatusQueueItem | null => {
      const text = cap(q.text, 55);
      if (!text) return null;
      const user = cap(q.user, 20) || undefined;
      return {
        text,
        ...(user ? { user } : {}),
        ...(typeof q.votes === 'number' && q.votes > 0 ? { votes: q.votes } : {}),
      };
    })
    .filter((q): q is LiveStatusQueueItem => q !== null);
  if (queue.length === 0) {
    for (const raw of (v.queuePreview ?? []).slice(0, 3)) {
      const text = cap(raw, 55);
      if (text) queue.push({ text });
    }
  }

  const rawNote = cap(v.note, 280);
  const redundantIdleNote = !v.running && rawNote && (
    (state === 'resting' && rawNote.startsWith('Logged out (idle)'))
    || (state === 'paused' && rawNote === 'Paused by operator.')
    || (state === 'offline' && (rawNote.startsWith('Reconnecting') || rawNote === headline))
  );
  const note = rawNote && !redundantIdleNote ? rawNote : undefined;
  const place = cap(v.place, 60) || undefined;
  const skill = v.xpSamples ? currentSkill(v.xpSamples) : null;
  const hint = `${v.readAll === false ? '@mention me in this channel' : 'Talk in this channel in plain words'} · /help${v.queueLength >= 2 ? ' · React 👍 to vote' : ''}`;

  return {
    state,
    ...(place ? { place } : {}),
    headline,
    ...(detail ? { detail } : {}),
    ...(detailLabel ? { detailLabel } : {}),
    ...(goal ? { goal } : {}),
    ...(v.hp ? { hp: { hp: v.hp.hp, maxHp: v.hp.maxHp } } : {}),
    ...(v.opponent ? { opponent: { ...v.opponent, name: cap(v.opponent.name, 40) || 'NPC' } } : {}),
    ...(v.prayer ? { prayer: {
      points: v.prayer.points, level: v.prayer.level,
      active: v.prayer.active.map(name => cap(name, 32)).filter((name): name is string => Boolean(name)),
    } } : {}),
    ...(v.runEnergy !== undefined ? { runEnergy: v.runEnergy } : {}),
    ...(v.inventory ? { inventory: { used: v.inventory.used, max: v.inventory.max } } : {}),
    ...(v.quests ? { quests: v.quests } : {}),
    ...(v.totalLevel !== undefined ? { totalLevel: v.totalLevel } : {}),
    ...(v.combatLevel !== undefined ? { combatLevel: v.combatLevel } : {}),
    ...(skill ? { training: { name: skill.name, level: skill.level, xpPerHour: skill.xpPerHour } } : {}),
    ...(v.slayer ? { slayer: { name: cap(v.slayer.name, 40) || 'Slayer task', left: v.slayer.left } } : {}),
    queueLength: Math.max(0, v.queueLength),
    ...(queue.length > 0 ? { queue } : {}),
    ...(note ? { note, noteTone: v.noteTone ?? 'warn' } : {}),
    ...(v.showSpend ? { spend: { usedUsd: v.spend.usedUsd, capUsd: v.spend.capUsd } } : {}),
    hint,
  };
}

export function renderCard(
  v: CardView,
  secrets: SecretSource,
  names: string[] = [],
  embedNames = names.length > 0,
): CardMessage {
  const hp = v.hp ? `${v.hp.hp}/${v.hp.maxHp}` : '?';
  // Hide secrets first (before collapsing whitespace or stripping [*`]), then slice by code points.
  const cap = (s: string | null | undefined, n = 200) => capCleanText(s, n, secrets, names, embedNames);
  const header = renderCardHeader(v.updatedAt);
  const lines: string[] = [];
  // The mode follows the work: the bot keeps a goal text also while it waits.
  if (v.running) {
    const step = cap(v.step) || 'working';
    const goal = cap(v.request ?? v.goal);
    const script = cap(v.script, 60);
    const startedRel = tsRel(v.startedAt);
    const activity = formatStepAndScript(step, script);
    lines.push(`▶️ ${goal ? `**${goal}**: ` : ''}${activity}${startedRel ? ` · started ${startedRel}` : ''}`);
  } else {
    lines.push('💤 Idle. Ready for your next request.');
  }
  const gp = v.goalProgress;
  if (gp) {
    const tail = [
      `${gp.current.toLocaleString('en-US')}/${gp.target.toLocaleString('en-US')}`,
      ...(gp.met ? ['reached'] : gp.etaMs !== undefined ? [`about ${shortDuration(gp.etaMs)} left`] : []),
      ...(gp.autopilot ? ['autopilot on'] : []),
    ];
    lines.push(`🎯 ${v.running && !v.request ? '' : `${cap(v.goal, 80)}: `}${progressBar(gp.pct)} (${tail.join(' · ')})`);
  } else if (v.running && v.request) lines.push(`🎯 Goal: ${cap(v.goal, 110)}`);
  const stats = [`❤️ HP ${hp}`];
  if (v.opponent) stats.push(`Opponent ${cap(v.opponent.name, 40) || 'NPC'} · ${v.opponent.hpPct}% HP`);
  if (v.prayer) stats.push(`Prayer ${v.prayer.points}/${v.prayer.level}`);
  if (v.runEnergy !== undefined) stats.push(`Run energy ${v.runEnergy}%`);
  if (v.inventory) stats.push(`🎒 ${v.inventory.used}/${v.inventory.max}`);
  const place = cap(v.place, 60);
  if (place) stats.push(`📍 ${place}`);
  const skill = v.xpSamples ? currentSkill(v.xpSamples) : null;
  if (skill) stats.push(`⭐ ${skill.name} ${skill.level} (+${skill.xpPerHour.toLocaleString('en-US')} xp/h)`);
  lines.push(stats.join(' · '));
  if (v.lastEvent) {
    const eventRel = tsRel(v.lastEventAt);
    lines.push(`🕑 Last${eventRel ? ` (${eventRel})` : ''}: ${cap(v.lastEvent, 200)}`);
  }
  const spendText = v.showSpend ? ` · 💰 $${v.spend.usedUsd.toFixed(2)} of $${v.spend.capUsd.toFixed(2)} this month` : '';
  lines.push(`📋 Queue: ${v.queueLength === 0 ? 'empty' : `${v.queueLength} waiting`}${spendText}`);
  const structuredPreview = (v.queueItems ?? [])
    .slice(0, 3)
    .map((q) => {
      const text = cap(q.text, 45);
      if (!text) return '';
      const user = cap(q.user, 20);
      const votes = typeof q.votes === 'number' && q.votes > 0 ? ` (👍 ${q.votes})` : '';
      return `${text}${user ? ` (${user})` : ''}${votes}`;
    })
    .filter(Boolean);
  const preview = structuredPreview.length > 0
    ? structuredPreview
    : (v.queuePreview ?? []).slice(0, 3).map((q) => cap(q, 50)).filter((q): q is string => Boolean(q));
  if (preview.length > 0) lines.push(`↳ Next: ${preview.join(' · ')}`);
  if (v.note) lines.push(`⚠️ ${cap(v.note, 300)}`);
  const talkHint = v.readAll === false
    ? '@mention me in this channel in plain words (e.g. "chop some trees" or "what are you doing?").'
    : 'Talk to me in this channel in plain words (e.g. "chop some trees" or "what are you doing?").';
  const voteHint = v.queueLength >= 2 ? ' · React 👍 on a request to vote it next!' : '';
  lines.push(`-# 💬 ${talkHint}${voteHint}`);
  lines.push(`-# ${CARD_LEGEND}`);

  const buttons = collectButtons(v.buttons, cap);

  // breakLinks: goal, step, script, last event and note come from the AI or the game.
  const body = sanitizeDiscordText(lines.join('\n'), secrets, names, 'my character', DISCORD_MAX - header.length - 1, embedNames, true);
  return {
    content: `${header}\n${body}`,
    frame: v.frame,
    buttons,
  };
}

/** The status card in words. */
export function statusAlt(d: LiveStatusCard): string {
  return [
    `Status card. ${d.headline}`,
    d.detail ? `${d.detailLabel ?? 'Now'}: ${d.detail}` : '',
    d.goal ? `Goal: ${d.goal.title}${d.goal.pct !== undefined ? `, ${Math.round(d.goal.pct)}%` : ''}` : '',
    d.hp ? `Hitpoints ${d.hp.hp} of ${d.hp.maxHp}` : '',
    d.place ? `Place: ${d.place}` : '',
    d.note ?? '',
  ].filter(Boolean).map(s => (/[.!?…]$/.test(s) ? s : `${s}.`)).join(' ');
}

export class StatusCard {
  private id: string | null = null;
  private timer: Handle | null = null;
  private busy: Promise<void> | null = null;
  private again = false;
  private lookupFailed = false;
  /** The card was found among the recent messages, so it is not pinned: the next successful edit tries one pin. */
  private pinAdopted = false;
  private stopped = false;
  private warned = new Set<string>();
  private lastContent: string | null = null;
  private lastSemanticContent: string | null = null;
  private lastCardKey: string | null = null;
  private lastImageMode: 'card' | 'text' | null = null;
  private lastButtonsKey: string | null = null;
  private lastFrameRef: Uint8Array | undefined = undefined;
  private readonly intervalMs: number;

  constructor(private readonly o: StatusCardOptions) {
    this.intervalMs = o.intervalMs ?? CARD_INTERVAL_MS;
  }

  get messageId(): string | null {
    return this.id;
  }

  /**
   * Looks for the card among the pins, then among the newest messages. False when a read failed: the bot
   * sends no card then, and the next write looks again, so that a passing error does not add a second card.
   */
  private async resolveCardId(): Promise<boolean> {
    let old: RecentMessage | undefined;
    try {
      const pinned = await this.o.channel.fetchPinned();
      old = pinned.find(isCard);
      this.warned.delete('fetch');
    } catch (err) {
      this.lookupFailed = true;
      this.warnOnce('fetch', `status card: cannot read pinned messages: ${errText(err)}`);
      return false;
    }
    if (old) {
      this.id = old.id;
      this.pinAdopted = false;
    } else if (!this.id && !(await this.resolveRecentId())) {
      this.lookupFailed = true;
      return false;
    }
    this.lookupFailed = false;
    return true;
  }

  /**
   * A failed pin (missing permission, or the 50-pin cap) leaves the card unpinned. Looks for it among the
   * newest messages, so that each restart does not send another card. False when they cannot be read.
   */
  private async resolveRecentId(): Promise<boolean> {
    let recent: RecentMessage[];
    try {
      recent = await this.o.channel.fetchRecent();
      this.warned.delete('fetch-recent');
    } catch (err) {
      this.warnOnce('fetch-recent', `status card: cannot read recent messages, the next write tries again: ${errText(err)}`);
      return false;
    }
    const old = recent.find(isCard);
    if (old) {
      this.id = old.id;
      this.pinAdopted = true;
    }
    return true;
  }

  /**
   * Finds the card of an earlier run by its header, among the pins and then the newest messages, or sends and
   * pins a new card. When a read fails, it sends nothing and the next write looks again.
   */
  init(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = (async () => {
      if (!(await this.resolveCardId())) return;
      do {
        if (this.stopped) break;
        this.again = false;
        await this.write();
      } while (this.again);
    })().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  instructionStarted(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.timer === null) this.timer = this.o.timers.setInterval(() => void this.update(), this.intervalMs);
    return this.update();
  }

  instructionEnded(): Promise<void> {
    this.stopTimer();
    return this.update();
  }

  stopTimer(): void {
    if (this.timer !== null) this.o.timers.clearInterval(this.timer);
    this.timer = null;
  }

  stop(): void {
    this.stopped = true;
    this.stopTimer();
  }

  get ticking(): boolean {
    return this.timer !== null;
  }

  /** Players can delete the card. The bot then sends a new one at once, also while nothing runs. */
  messageDeleted(id: string): void {
    if (this.stopped || this.id !== id) return;
    this.forgetCard();
    void this.update();
  }

  private forgetCard(): void {
    this.id = null;
    this.pinAdopted = false;
    this.lastContent = null;
    this.lastSemanticContent = null;
    this.lastCardKey = null;
    this.lastImageMode = null;
    this.lastButtonsKey = null;
    this.lastFrameRef = undefined;
  }

  /** Edits the card now. A call during an edit runs once more after it, never in parallel. */
  update(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = (async () => {
      do {
        if (this.stopped) break;
        this.again = false;
        if (!this.id && this.lookupFailed && !(await this.resolveCardId())) break;
        await this.write();
      } while (this.again);
    })().finally(() => {
      this.busy = null;
    });
    return this.busy;
  }

  private async write(): Promise<void> {
    let rawView: CardView;
    const names = this.o.names ?? [];
    const embedNames = this.o.embedNames ?? names.length > 0;
    try {
      rawView = await this.o.view();
      this.warned.delete('view');
    } catch (err) {
      this.warnOnce('view', `status card: cannot build the view: ${errText(err)}`);
      return;
    }
    if (this.stopped) return;
    const cap = (s: string | null | undefined, n = 200) => capCleanText(s, n, this.o.secrets, names, embedNames);
    const buttons = collectButtons(rawView.buttons, cap);
    const buttonsKey = JSON.stringify(buttons);

    let msg: CardMessage | null = null;
    let semanticContent: string | null = null;
    let cardData: LiveStatusCard | null = null;
    let cardKey: string | null = null;
    let imageMode: 'card' | 'text' = 'text';
    let keepAttachment = false;

    if (this.o.renderImage) {
      cardData = buildLiveStatusData(rawView, this.o.secrets, names, embedNames);
      const nextCardKey = JSON.stringify(cardData);
      const unchangedCard = this.id !== null
        && this.lastImageMode === 'card'
        && this.lastCardKey === nextCardKey
        && rawView.frame === this.lastFrameRef;

      if (unchangedCard && buttonsKey === this.lastButtonsKey) return;

      if (unchangedCard) {
        msg = { content: renderCardHeader(rawView.updatedAt), frame: rawView.frame, buttons };
        cardKey = nextCardKey;
        imageMode = 'card';
        keepAttachment = true;
      } else {
        try {
          let rendered: Uint8Array | null;
          try {
            rendered = await this.o.renderImage(cardData, rawView.frame ?? null);
          } catch (firstErr) {
            if (this.stopped) return;
            rendered = await this.o.renderImage(cardData, rawView.frame ?? null);
          }
          if (this.stopped) return;
          this.warned.delete('render-image');
          if (rendered) {
            msg = {
              content: renderCardHeader(rawView.updatedAt),
              frame: rendered,
              attachmentName: 'status.png',
              alt: statusAlt(cardData),
              buttons,
            };
            cardKey = nextCardKey;
            imageMode = 'card';
            keepAttachment = false;
          }
        } catch (err) {
          if (this.stopped) return;
          this.warnOnce('render-image', `status card: card image failed, falling back to text: ${errText(err)}`);
        }
      }
    }

    if (!msg) {
      const rendered = renderCard(rawView, this.o.secrets, names, embedNames);
      const bodyStart = rendered.content.indexOf('\n');
      const semantic = bodyStart >= 0 ? rendered.content.slice(bodyStart + 1) : rendered.content;
      if (
        this.id
        && this.lastImageMode === 'text'
        && this.lastSemanticContent !== null
        && semantic === this.lastSemanticContent
        && buttonsKey === this.lastButtonsKey
        && rendered.frame === this.lastFrameRef
      ) {
        return;
      }
      msg = rendered;
      semanticContent = semantic;
      imageMode = 'text';
      keepAttachment = this.id !== null && this.lastImageMode === 'text' && this.lastContent !== null && msg.frame === this.lastFrameRef;
    }

    const recordSuccess = () => {
      this.lastContent = msg!.content;
      this.lastSemanticContent = semanticContent;
      this.lastCardKey = cardKey;
      this.lastImageMode = imageMode;
      this.lastButtonsKey = buttonsKey;
      this.lastFrameRef = rawView.frame;
    };

    if (this.id) {
      const id = this.id;
      let edited = false;
      try {
        await this.o.channel.edit(id, msg, keepAttachment ? { keepAttachment: true } : undefined);
        this.warned.delete('edit-retry');
        this.warned.delete('edit');
        recordSuccess();
        edited = true;
      } catch (err) {
        // Only a deleted card gets a new one. Other errors (a 5xx, a reset, a timeout) keep the
        // card, and the next edit tries again: a new card for each error would fill the pins.
        if (!cardIsGone(err)) {
          this.warnOnce('edit-retry', `status card: edit failed, the next edit tries again: ${errText(err)}`);
          return;
        }
        this.warnOnce('edit', `status card: the card is gone, sending a new card: ${errText(err)}`);
        this.forgetCard();
        if (keepAttachment && imageMode === 'card' && this.o.renderImage && cardData) {
          let reRendered: Uint8Array | null = null;
          try {
            reRendered = await this.o.renderImage(cardData, rawView.frame ?? null);
          } catch (renderErr) {
            if (this.stopped) return;
            this.warnOnce('render-image', `status card: card image failed, falling back to text: ${errText(renderErr)}`);
          }
          if (this.stopped) return;
          if (reRendered) {
            msg = {
              content: renderCardHeader(rawView.updatedAt),
              frame: reRendered,
              attachmentName: 'status.png',
              alt: statusAlt(cardData),
              buttons,
            };
            imageMode = 'card';
          } else {
            msg = renderCard(rawView, this.o.secrets, names, embedNames);
            const bodyStart = msg.content.indexOf('\n');
            semanticContent = bodyStart >= 0 ? msg.content.slice(bodyStart + 1) : msg.content;
            cardKey = null;
            imageMode = 'text';
          }
          keepAttachment = false;
        }
      }
      if (edited) {
        // One pin per start for a card found among the recent messages: the permission or a free pin slot may be back.
        if (this.pinAdopted) {
          this.pinAdopted = false;
          await this.pin(id);
        }
        return;
      }
    }
    if (this.stopped) return;
    try {
      this.id = await this.o.channel.send(msg);
      this.warned.delete('send');
      recordSuccess();
    } catch (err) {
      this.warnOnce('send', `status card: send failed: ${errText(err)}`);
      return;
    }
    await this.pin(this.id);
  }

  /**
   * A failed pin (missing permission, or the 50-pin cap) leaves the card unpinned; it is logged once until
   * a pin works, so that a later failed pin of a new card is logged again.
   */
  private async pin(id: string): Promise<void> {
    try {
      await this.o.channel.pin(id);
      this.warned.delete('pin');
      this.warned.delete('pin-cap');
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 30003) {
        this.warnOnce('pin-cap', `status card: pin failed (channel reached 50-pin cap, code 30003): ${errText(err)}`);
      } else {
        this.warnOnce('pin', `status card: pin failed (missing permission?): ${errText(err)}`);
      }
    }
  }

  private warnOnce(key: string, line: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.o.log(line);
  }
}

/**
 * Only a message that starts with the card header (current or legacy) and carries the Status button
 * is the card: other messages of the bot (an answer, a "Working on" message) can quote the header.
 */
export function isCard(m: RecentMessage): boolean {
  return (m.content.startsWith(CARD_HEADER) || m.content.startsWith(LEGACY_HEADER)) && m.buttonIds.includes(STATUS_ID);
}

// Discord's "Unknown Message" (code 10008): the card was deleted.
export function cardIsGone(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 10008 || (typeof e?.message === 'string' && e.message.includes('Unknown Message'));
}
