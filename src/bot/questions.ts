// Answers a question: the facts of the game for the small model, its answer, and the card or the
// picture that goes with it. No answer starts work in the game.
import type { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, Message } from 'discord.js';
import { searchKnowledge } from '../agent/knowledge';
import { lookupWorldFacts, placeFactsForQuestion } from '../agent/world-facts';
import { pictureFile } from '../discord/adapters';
import { createRateLimit, createSemaphore } from '../shared/concurrency';
import { formatPlace } from '../shared/regions';
import { errText } from '../shared/runtime';
import { questKey, questNames, worldKnowledge } from '../shared/world-knowledge';
import type { ChannelLine } from './addressee';
import { parseQuickAnswerRaw, questionParts, type QuickAnswer } from './answer';
import type { GuildContext, Inspection } from './guild-context';
import { pickInfoCard, type InfoKind } from './info-cards';
import { drawInspection, inspectionFilename } from './inspection-art';
import { questsText } from './quests';

const QUESTION_COOLDOWN_MS = 5_000;

const PERSONAL_STATE_RE = /\b(?:you|your|yours|you're|you've|we|our|ours|we're|we've|current(?:ly)?|right now|screenshot|recap|xp today|gains?|chart|show|check|view|open)\b|what(?:'s| is) in\b/i;
const isPersonalStateQuestion = (text: string): boolean => PERSONAL_STATE_RE.test(text);

/** "What should we do next?" gets the notice board. */
const BOARD_RE = /^(?:so |ok |now )?(?:what(?: else)? (?:should|can|shall|do) (?:we|i) do(?: next| now)?|what(?:['’]s| is)? next|(?:any )?ideas?(?: please)?|i(?:['’]?m| am) bored)[?.! ]*$/i;

/** What the router lends. */
interface Router {
  small(prompt: { system: string; user: string }, maxTokens: number): Promise<string>;
  /** The Status text that every player may see. */
  statusText(includeOperatorInfo: false): string;
  infoCard(kind: InfoKind): Inspection | null;
  boardReply(): Promise<{ content: string; files: AttachmentBuilder[]; components: ActionRowBuilder<ButtonBuilder>[] }>;
  checkBankRow(): ActionRowBuilder<ButtonBuilder>;
  capReachedMessage(): string;
}

export function createAnswerer(ctx: GuildContext, { small, statusText, infoCard, boardReply, checkBankRow, capReachedMessage }: Router) {
  const { cfg, budget, link, clean, log } = ctx;
  const questionLimit = createRateLimit(1, QUESTION_COOLDOWN_MS);
  const guildQuestionSemaphore = createSemaphore(2);

  function matchQuestForQuestion(text: string, history: readonly ChannelLine[]): string | null {
    const quests = worldKnowledge().quests();
    const findIn = (raw: string): string[] => {
      const hay = ` ${questKey(raw)} `;
      const matches: string[] = [];
      for (const q of quests) {
        if (questNames(q).map(questKey).some(name => name.length >= 4 && hay.includes(` ${name} `))) matches.push(q.name);
      }
      return matches;
    };
    const directHits = findIn(text);
    if (directHits.length === 1) return directHits[0]!;
    if (directHits.length === 0 && /\bquest\b/i.test(text)) {
      const recent = history.slice(-2).map(l => l.text).join(' ');
      const histHits = findIn(recent);
      if (histHits.length === 1) return histHits[0]!;
    }
    return null;
  }

  function matchDropFactsForQuestion(text: string): string | null {
    const wd = ctx.worldData;
    if (!wd || isPersonalStateQuestion(text)) return null;
    if (!/\b(?:drops?|dropped|loot|where)\b/i.test(text)) return null;

    const cleanTarget = (raw: string) => raw.replace(/[?!.,'"]+$/g, '').trim();
    // A loose lookup of a phrase such as "which monster" gives facts about an unrelated NPC, and the
    // small model then repeats them. So the phrase must hold a name that the game has.
    const nameIn = (kind: 'item' | 'npc', raw: string): string | null => {
      const phrase = cleanTarget(raw);
      if (phrase.length < 2) return null;
      return wd.findNameIn ? wd.findNameIn(kind, phrase) : phrase;
    };
    const found = (facts: string): string | null =>
      facts.startsWith('No rev-289 ') || facts.startsWith('Game data content')
        ? null
        : `Server code:\n${facts.slice(0, 1_500).toWellFormed()}`;
    const player = ctx.freshState()?.player;

    const itemPatterns = [
      /\b(?:who|what|which\s+(?:npc|monster|mob|enemy|creature)s?)\s+drops?\s+(?:a|an|the|some)?\s*([a-z][a-z0-9 '’()-]{1,40})/i,
      /\bwhere\s+(?:do|can|could|should)\s+(?:i|we|you)\s+(?:get|find|buy)\s+(?:a|an|the|some)?\s*([a-z][a-z0-9 '’()-]{1,40})/i,
      /\bwhere\s+to\s+(?:get|find|buy)\s+(?:a|an|the|some)?\s*([a-z][a-z0-9 '’()-]{1,40})/i,
    ];
    for (const re of itemPatterns) {
      const item = nameIn('item', re.exec(text)?.[1] ?? '');
      const facts = item && found(wd.findItemSource(item, player ? { x: player.worldX, z: player.worldZ } : undefined));
      if (facts) return facts;
    }

    const npcPatterns = [
      /\bwhat\s+(?:loot\s+|items?\s+)?(?:do|does|can|will)\s+(?:a|an|the)?\s*([a-z][a-z0-9 '’-]{1,40}?)\s+(?:usually\s+)?drop\b/i,
      /\b([a-z][a-z0-9 '’-]{1,40}?)\s+(?:drop\s+table|drops|loot)\b/i,
      /\b(?:drops?|drop\s+table|loot)\s+(?:of|from|for)\s+(?:a|an|the)?\s*([a-z][a-z0-9 '’-]{1,40})/i,
    ];
    for (const re of npcPatterns) {
      const npc = nameIn('npc', re.exec(text)?.[1] ?? '');
      const facts = npc && found(wd.inspectNpc(npc, player?.combatLevel));
      if (facts) return facts;
    }
    return null;
  }

  /**
   * Exact numbers for a question that names one NPC or item: "how strong is a black knight", "how much is
   * a rune scimitar". The guide search gives a page with similar words, and the answer is then wrong or empty.
   */
  function matchStatFactsForQuestion(text: string): string | null {
    const wd = ctx.worldData;
    if (!wd?.findNameIn) return null;
    const cut = (facts: string, max: number): string | null =>
      facts.startsWith('No rev-289 ') || facts.startsWith('Game data content') ? null : `Server code:\n${facts.slice(0, max).toWellFormed()}`;
    const player = ctx.freshState()?.player;
    if (/\b(?:hp|hit ?points|health|combat level|strong|tough|hard|weak|dangerous|safe|aggressive|kill|fight|beat|max hit)\b|\bwhat (?:level|lvl) (?:is|are)\b/i.test(text)) {
      const npc = wd.findNameIn('npc', text);
      if (npc) return cut(wd.inspectNpc(npc, player?.combatLevel), 1_200);
    }
    if (/\b(?:how much (?:is|are|does|do|for)|costs?|price|prices|worth|value|alch|alchemy|sells?|buy)\b/i.test(text)) {
      const item = wd.findNameIn('item', text);
      if (item) return cut(wd.findItemSource(item, player ? { x: player.worldX, z: player.worldZ } : undefined), 1_000);
    }
    return null;
  }

  /** "where is the nearest anvil", "how far is Falador", "what level for willow logs": the guide search has no places or distances. */
  function matchPlaceFactsForQuestion(text: string): string | null {
    if (isPersonalStateQuestion(text)) return null;
    const p = ctx.freshState()?.player;
    const facts = placeFactsForQuestion(text, p ? { x: p.worldX, z: p.worldZ, level: p.level } : undefined, undefined, ctx.worldData);
    return facts && `Server code:\n${facts.slice(0, 1_200).toWellFormed()}`;
  }

  async function answerQuestion(author: string, text: string, history: ChannelLine[], extra = ''): Promise<QuickAnswer> {
    if (budget.overCap()) return { text: capReachedMessage(), action: null };
    let knowledge = '';
    try { knowledge = searchKnowledge(ctx.knowledge, text.slice(0, 1_000), 5, 1_500, { minScore: 2.5 }); } catch (err) { log(`knowledge search failed: ${errText(err)}`); }
    try {
      const questName = matchQuestForQuestion(text, history);
      if (questName) {
        const qFacts = lookupWorldFacts('quest', questName);
        const hasBase = knowledge && knowledge !== 'No match.' && knowledge !== 'Give some search words.';
        knowledge = hasBase ? `${qFacts}\n\n---\n\n${knowledge}` : qFacts;
      }
    } catch (err) { log(`quest lookup failed: ${errText(err)}`); }
    try {
      // The shops and drops of an item do not know that it grows in a field, so the place comes first.
      const facts = [matchPlaceFactsForQuestion(text), matchDropFactsForQuestion(text) ?? matchStatFactsForQuestion(text)].filter(f => f !== null).join('\n\n');
      if (facts) {
        const hasBase = knowledge && knowledge !== 'No match.' && knowledge !== 'Give some search words.';
        knowledge = hasBase ? `${facts}\n\n---\n\n${knowledge}` : facts;
      }
    } catch (err) { log(`game data lookup failed: ${errText(err)}`); }
    const summary = ctx.gameStateSummary?.() ?? null;
    let questLine = '';
    try {
      const view = ctx.quests.view();
      // The facts of a Quests card hold the same lines.
      if (!extra?.includes('Finished quests') && (view.readAt || view.finished.length > 0)) questLine = `\n${clean(questsText(view, Date.now()))}`;
    } catch { /* ignore quest lookup failure */ }
    const qaStatus = (summary
      ? `${statusText(false)}\n\`\`\`\n${clean(summary).replace(/```/g, '`\u200b``').slice(0, 1_800)}\n\`\`\``
      : statusText(false)) + questLine;
    const parts = questionParts({
      status: qaStatus,
      extra,
      knowledge,
      history,
      author,
      text,
      personality: ctx.store.readPersonality(),
      readAll: cfg.readAll,
    });
    const shape = (raw: string) => `${raw.length} chars: ${JSON.stringify(raw.slice(0, 80))}`;
    try {
      const raw = await small(parts, 1_024);
      const first = parseQuickAnswerRaw(raw);
      if (first.parsed) return first.result;
      if (!budget.overCap()) {
        log(`quick answer: unparseable model reply (${shape(raw)}); asking again`);
        const retryRaw = await small(parts, 1_536);
        const second = parseQuickAnswerRaw(retryRaw);
        if (second.parsed) return second.result;
        log(`quick answer failed: unparseable model reply (${shape(retryRaw)})`);
        return second.result;
      }
      log(`quick answer failed: unparseable model reply (${shape(raw)})`);
      return first.result;
    } catch (err) {
      log(`answer failed: ${errText(err)}`);
      return { text: 'Sorry, I could not answer that right now.', action: null };
    }
  }

  async function handleQuestion(
    message: Message,
    text: string,
    author: string,
    history: ChannelLine[],
    direct: boolean,
    cardHint: InfoKind | null | undefined,
    reply: (content: string, files?: AttachmentBuilder[], untrusted?: boolean, components?: ActionRowBuilder<ButtonBuilder>[], proposed?: string | null) => Promise<unknown>,
    refuse: (content: string) => Promise<unknown>,
    tooSoon: (content: string) => Promise<void>,
  ): Promise<void> {
    if (!questionLimit(message.author.id)) {
      await tooSoon('Wait a few seconds before asking another question.');
      return;
    }
    if (budget.overCap()) {
      if (direct) await refuse(capReachedMessage());
      return;
    }
    if ('sendTyping' in message.channel) await message.channel.sendTyping().catch(() => {});
    if (BOARD_RE.test(text.trim())) {
      const board = await boardReply();
      await reply(board.content || 'Pick one, or tell me your own idea.', board.files, true, board.components);
      return;
    }
    const kind = cardHint !== undefined && cardHint !== null
      ? cardHint
      : (cardHint === undefined || isPersonalStateQuestion(text))
        ? pickInfoCard(text)
        : null;
    if (kind === 'frame') {
      const s = ctx.freshState();
      const p = s?.player;
      const frameFacts = p ? `Location: ${formatPlace(p.worldX, p.worldZ, p.level)}.` : '';
      const [answer, png] = await guildQuestionSemaphore.acquire(() =>
        Promise.all([
          answerQuestion(author, text, history, frameFacts),
          link.frame().catch(() => null),
        ]),
      );
      if (ctx.stopping) return;
      // With no view of now, the last picture still helps when its age is clear.
      const old = png ? null : link.latestFrame();
      if (old) {
        // First the picture: an offer stands at the end of the message, else nobody can accept it.
        await reply(`My last picture is from <t:${Math.floor(old.at / 1000)}:R>.\n${answer.text}`, [pictureFile(old.png, 'frame.png', 'An older game view of the account.')], true, [], answer.action);
        return;
      }
      await reply(answer.text, png ? [pictureFile(png, 'frame.png', `The game view of the account. ${frameFacts}`)] : [], true, [], answer.action);
      return;
    }
    const info = kind ? infoCard(kind) : null;
    const bankUnseen = kind === 'bank' && !info;
    const extraFacts = info?.facts.slice(0, 6_000)
      ?? (kind === 'xp_chart' ? 'No XP gained in the last 24 hours yet.'
        : bankUnseen ? 'The bank was never opened, so nobody knows what is in it yet. A "Go check the bank" button goes with this answer: pressing it sends me to the nearest bank to open it.'
          : '');
    const [answer, png] = await guildQuestionSemaphore.acquire(() =>
      Promise.all([
        answerQuestion(author, text, history, extraFacts),
        cfg.cards && info && !budget.overCap()
          ? drawInspection(ctx, info)
          : Promise.resolve(null),
      ]),
    );
    if (ctx.stopping) return;
    await reply(answer.text, png ? [pictureFile(png, inspectionFilename(info!.req.kind, png), clean(info!.facts))] : [], true, bankUnseen ? [checkBankRow()] : [], answer.action);
  }

  return { handleQuestion };
}
