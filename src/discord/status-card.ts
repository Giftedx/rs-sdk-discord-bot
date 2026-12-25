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
  /** The one button that a new player should press. */
  primary?: boolean;
  /** Starts a new row. A row holds five buttons at most. */
  newRow?: boolean;
  url?: string;
}

export interface CardEditOptions {
  keepAttachment?: boolean;
}

export interface CardView {
  /** The goal of the account. Empty when it has none. */
  goal: string;
  /** What runs now, in words for players: a request, or the work of a wake. */
  request?: string;
  /** The player whose request runs. */
  by?: string;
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
  /** The buttons under the card, up to 15. Without a Status button among them, the card adds one in front. */
  buttons?: CardButton[];
  /** Whether the bot reads all channel messages (true/undefined) or requires an @mention (false). */
  readAll?: boolean;
  /** The name of the area, without coordinates. */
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
  const raw = rawButtons ?? [];
  // isCard() knows the card by its Status button, so the card always has one.
  const buttons: CardButton[] = raw.some(b => b.id === STATUS_ID) ? [] : [{ id: STATUS_ID, label: 'Status' }];
  const seenIds = new Set(buttons.map(b => b.id));
  for (const b of raw) {
    if (buttons.length >= MAX_CARD_BUTTONS) break;
    const label = cap(b.label, 80) || (b.id === STATUS_ID ? 'Status' : '');
    if (!label || seenIds.has(b.id)) continue;
    seenIds.add(b.id);
    buttons.push({ ...b, label });
  }
  return buttons;
}

/** True while the account works: only then an XP rate and the time left mean something. */
const atWork = (v: CardView): boolean => v.running
  || (v.goalProgress?.autopilot === true && (v.stateKind === undefined || v.stateKind === 'live' || v.stateKind === 'idle'));

/** The first line of the card message. isCard() finds the card of an earlier run by it. */
export function renderCardHeader(updatedAt?: number): string {
  const updatedRel = tsRel(updatedAt);
  // The header is constant text plus a timestamp. It skips redaction: an account name or secret
  // such as "status" or "adventurer" would alter the header, and each restart would pin a new card.
  return `${CARD_HEADER}${updatedRel ? ` · ${updatedRel}` : ''}`;
}

/** How to take part, on every card. */
const talkLine = (v: CardView): string =>
  `-# 💬 ${v.readAll === false ? '@mention me' : 'Talk to me'} in this channel in plain words · /help has examples${v.queueLength >= 2 ? ' · React 👍 on a request to move it up' : ''}`;

/** What runs and who asked for it. */
const nowLine = (d: LiveStatusCard): string => `▶️ ${d.by ? `${d.by}: ` : ''}**${d.headline}**`;

/**
 * The header with the lines below it. The lines hold text of players, of the AI and of the game, so no
 * link in them works. The header is constant and stays out of the redaction.
 */
function cardContent(v: CardView, lines: string[], secrets: SecretSource, names: string[], embedNames: boolean): string {
  const header = renderCardHeader(v.updatedAt);
  return `${header}\n${sanitizeDiscordText(lines.join('\n'), secrets, names, 'my character', DISCORD_MAX - header.length - 1, embedNames, true)}`;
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
  const rawNote = cap(v.note, 280);
  let headline: string;
  let note = rawNote;
  let detail: string | undefined;
  let detailLabel: string | undefined;
  if (v.running) {
    const request = cap(v.request, 160);
    const activity = formatStepAndScript(cap(v.step, 160) || 'working', cap(v.script, 60));
    headline = request || activity;
    if (request && activity.toLowerCase() !== request.toLowerCase()) {
      detailLabel = 'Step';
      detail = cap(activity, 180) || undefined;
    }
  } else {
    // Out of the game or paused, the reason is the news. It does not repeat below.
    if (state === 'idle' || state === 'live') headline = 'Ready for your next request.';
    else {
      headline = rawNote || (state === 'offline' ? 'Reconnecting to the game...' : 'Send a request and I go on.');
      note = null;
    }
    const last = cap(v.lastEvent, 180);
    if (last) {
      detailLabel = 'Last';
      detail = last;
    }
  }

  const working = atWork(v);
  let goal: LiveStatusCard['goal'];
  const gp = v.goalProgress;
  if (gp) {
    const eta = working && gp.etaMs !== undefined ? shortDuration(gp.etaMs) : undefined;
    goal = {
      title: cap(v.goal, 110) || 'Our goal',
      current: gp.current,
      target: gp.target,
      pct: gp.pct,
      met: gp.met,
      ...(eta ? { eta } : {}),
      autopilot: gp.autopilot,
    };
  } else {
    const title = cap(v.goal, 110);
    if (title && title !== headline) goal = { title };
  }

  const queue: LiveStatusQueueItem[] = (v.queueItems ?? [])
    .slice(0, 3)
    .map((q): LiveStatusQueueItem | null => {
      const text = cap(q.text, 60);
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
      const text = cap(raw, 60);
      if (text) queue.push({ text });
    }
  }

  const place = cap(v.place, 60) || undefined;
  const by = v.running ? cap(v.by, 32) || undefined : undefined;
  const skill = working && v.xpSamples ? currentSkill(v.xpSamples) : null;

  return {
    state,
    ...(place ? { place } : {}),
    ...(by ? { by } : {}),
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
  };
}

const STATE_ICONS: Record<LiveStatusState, string> = { live: '🟢', idle: '🟢', resting: '💤', paused: '⏸️', offline: '🔌' };

/** The card without a picture: the same facts in words. */
export function renderCard(
  v: CardView,
  secrets: SecretSource,
  names: string[] = [],
  embedNames = names.length > 0,
): CardMessage {
  const cap = (s: string | null | undefined, n = 200) => capCleanText(s, n, secrets, names, embedNames);
  const d = buildLiveStatusData(v, secrets, names, embedNames);
  const started = tsRel(v.startedAt), eventAt = tsRel(v.lastEventAt), lastEvent = cap(v.lastEvent);
  const gp = d.goal;
  const progress = gp?.pct === undefined ? '' : `: ${progressBar(gp.pct)} (${[
    ...(gp.current !== undefined && gp.target !== undefined ? [`${gp.current.toLocaleString('en-US')}/${gp.target.toLocaleString('en-US')}`] : []),
    ...(gp.met ? ['reached'] : gp.eta ? [`about ${gp.eta} left`] : []),
    ...(gp.autopilot ? ['autopilot on'] : []),
  ].join(' · ')})`;
  const next = (d.queue ?? []).map(q => `${q.text}${q.user ? ` (${q.user})` : ''}${q.votes ? ` (👍 ${q.votes})` : ''}`);
  const lines = [
    v.running ? `${nowLine(d)}${d.detail ? `: ${d.detail}` : ''}${started ? ` · started ${started}` : ''}` : `${STATE_ICONS[d.state]} ${d.headline}`,
    ...(gp ? [`🎯 Goal: ${gp.title}${progress}`] : []),
    [
      `❤️ HP ${d.hp ? `${d.hp.hp}/${d.hp.maxHp}` : '?'}`,
      ...(d.opponent ? [`Opponent ${d.opponent.name} · ${d.opponent.hpPct}% HP`] : []),
      ...(d.prayer ? [`Prayer ${d.prayer.points}/${d.prayer.level}`] : []),
      ...(d.runEnergy === undefined ? [] : [`Run energy ${d.runEnergy}%`]),
      ...(d.inventory ? [`🎒 ${d.inventory.used}/${d.inventory.max}`] : []),
      ...(d.place ? [`📍 ${d.place}`] : []),
      ...(d.training ? [`⭐ ${d.training.name} ${d.training.level} (+${d.training.xpPerHour.toLocaleString('en-US')} xp/h)`] : []),
    ].join(' · '),
    ...(lastEvent ? [`🕑 Last${eventAt ? ` (${eventAt})` : ''}: ${lastEvent}`] : []),
    `📋 Queue: ${d.queueLength === 0 ? 'empty' : `${d.queueLength} waiting`}${d.spend ? ` · 💰 $${d.spend.usedUsd.toFixed(2)} of $${d.spend.capUsd.toFixed(2)} this month` : ''}`,
    ...(next.length > 0 ? [`↳ Next: ${next.join(' · ')}`] : []),
    ...(d.note ? [`⚠️ ${d.note}`] : []),
    talkLine(v),
    `-# ${CARD_LEGEND}`,
  ];
  return { content: cardContent(v, lines, secrets, names, embedNames), frame: v.frame, buttons: collectButtons(v.buttons, cap) };
}

/** What the picture shows, for players who use a screen reader. */
export function statusAlt(d: LiveStatusCard): string {
  const next = d.queue?.[0];
  return [
    `Status card. ${d.by ? `${d.by}: ` : ''}${d.headline}`,
    d.detail ? `${d.detailLabel ?? 'Now'}: ${d.detail}` : '',
    d.goal ? `Goal: ${d.goal.title}${d.goal.pct !== undefined ? `, ${Math.round(d.goal.pct)}%` : ''}` : '',
    d.hp ? `Hitpoints ${d.hp.hp} of ${d.hp.maxHp}` : '',
    d.place ? `Place: ${d.place}` : '',
    next ? `Next: ${next.user ? `${next.user}: ` : ''}${next.text}${d.queueLength > 1 ? `, and ${d.queueLength - 1} more` : ''}` : '',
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

  /** The card as it is now, for a private reply. Null without drawn cards, or when the picture fails. */
  async picture(): Promise<{ png: Uint8Array; alt: string } | null> {
    if (this.stopped || !this.o.renderImage) return null;
    try {
      const v = await this.o.view();
      const names = this.o.names ?? [];
      const data = buildLiveStatusData(v, this.o.secrets, names, this.o.embedNames ?? names.length > 0);
      const png = await this.o.renderImage(data, v.frame ?? null);
      return png && { png, alt: statusAlt(data) };
    } catch (err) {
      this.o.log(`status card: no picture for a private reply: ${errText(err)}`);
      return null;
    }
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
    let caption = '';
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
      // Discord shows the picture small, and a search or a screen reader reads only text.
      caption = cardContent(rawView, [...(rawView.running ? [nowLine(cardData)] : []), talkLine(rawView)], this.o.secrets, names, embedNames);

      if (unchangedCard) {
        msg = { content: caption, frame: rawView.frame, buttons };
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
              content: caption,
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
              content: caption,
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
