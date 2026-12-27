// The agent loop of one instruction. The AI gets tools that start jobs in the box, manage
// saved scripts and notes, search the knowledge pack, and read the game state and a frame.
// The loop ends when the AI calls `finish`, stops calling tools, hits the turn cap, hits the
// spend cap, hits the time cap, or the orchestrator aborts it.
import type Anthropic from '@anthropic-ai/sdk';
import { wrapXmlData } from '../shared/sanitize';
import {
  defaultSleep, isMonthlySpendCapError, isPromptTooLongError, isTransientApiError,
  MAX_RETRY_AFTER_MS, MAX_TRANSIENT_RETRIES, MAX_TURN_TIMEOUT_RETRIES, MONTH_CAP_SUMMARY, parseRetryAfterMs,
  sanitizeApiErrorSummary, TRANSIENT_BASE_MS, turnTimeoutOf,
} from './api-errors';
import { compactMessagesForOverflow, pruneOldImages, stripThinkingBlocks, textPruner } from './compaction';
import { firstMessage, knowledgeBlock, systemPrompt, wakeContextBlock } from './prompt';
import { roughInputTokens, usageAttempts } from './spend';
import { directShopping, orderTool, resolveOrder, reviewData, reviewPrompt, reviewTools } from './shop-order';
import type { ShopStep } from './shops';
import { requestedSteps, runSteps, stepsDescription } from './steps';
import { requestedWalk, requiresWalkMode, walkDescription, walkRoute } from './walk';
import { parseContinuation, singleAttempt } from '../shared/continuation';
import { executeToolCall, FINAL_TURN_TOOLS, hashFailure, maxJobS, READ_ONLY_TOOLS, REVIEW_ONLY_TOOLS, REVIEW_TOOLS, toolsFor, type ToolRunOutcome } from './tools';
import type {
  AgentDeps, AgentJobResult, AgentTimerInfo, InstructionResult,
  MessageParam, ModelMessage, ModelParams, RunOptions, ToolResult, WakeKind,
} from './types';

export type { AgentDeps, AgentJobResult, AgentTimerInfo, InstructionResult, RunOptions, WakeKind };

/** The summary of a request that the model refused. A new try gets the same answer. */
export const REFUSED_SUMMARY = 'I cannot carry out this request as asked.';
/** The summary of a request that ran into the time limit, here or in the backstop of the caller. */
export const TIME_LIMIT_SUMMARY = 'This request used its time limit, so I stopped.';

function budgetWarningText(
  deps: Pick<AgentDeps, 'maxTurns' | 'maxInstructionUsd'>,
  turns: number,
  usd: number,
  limitMs: number | undefined,
  leftMs: number,
  warnedFinalTurn: boolean,
  warnedLowBudget: boolean,
): { text: string; finalTurn: boolean } | null {
  const turnsLeft = deps.maxTurns - turns;
  const isFinalNext = deps.maxTurns > 1 && turnsLeft === 1;
  if (isFinalNext && !warnedFinalTurn) {
    return { text: 'Budget low: 1 turn remaining (final turn allows notes_write, diary_append, and finish only). Wrap up now.', finalTurn: true };
  }
  if (warnedLowBudget) return null;
  const lowParts: string[] = [];
  if (deps.maxTurns > 0 && turnsLeft > 0 && turnsLeft / deps.maxTurns < 0.25) lowParts.push(`${turnsLeft}/${deps.maxTurns} turns`);
  if (Number.isFinite(deps.maxInstructionUsd) && deps.maxInstructionUsd > 0) {
    const usdLeft = deps.maxInstructionUsd - usd;
    if (usdLeft > 0 && usdLeft / deps.maxInstructionUsd < 0.25) lowParts.push(`$${usdLeft.toFixed(2)} USD`);
  }
  if (limitMs !== undefined && limitMs > 0 && leftMs > 0 && leftMs / limitMs < 0.25) {
    lowParts.push(`${Math.max(1, Math.round(leftMs / 1000))}s`);
  }
  if (lowParts.length === 0) return null;
  return { text: `Budget low (${lowParts.join(', ')} remaining). Wrap up soon with notes_write, diary_append, and finish.`, finalTurn: false };
}

export async function runInstruction(
  deps: AgentDeps,
  instruction: string,
  user: string,
  signal: AbortSignal,
  wake: WakeKind = 'instruction',
  options: RunOptions = {},
): Promise<InstructionResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const logErr = deps.log ?? console.error;
  const startedAt = now();
  // A Discord instruction (and a continuation of one, whose text holds the request) always gets a
  // high-relevance knowledge search first. A wake (timer, trigger, review) has the AI's own note as its
  // text, so it gets none.
  const request = wake === 'continue' ? parseContinuation(instruction)?.request ?? instruction : instruction;
  const fromStart = !!((options.escalateFromStart || wake === 'review') && deps.escalationModel);
  // Review wakes get only the explicit safe allowlist; other wakes drop review-only tools; escalated runs drop escalate.
  const playerRequest = wake === 'instruction' || wake === 'continue';
  const route = playerRequest && deps.playerPos ? requestedWalk(request) : null;
  // A fixed plan does the whole request, so it would do a part that is done a second time.
  const planned = wake === 'instruction' && !options.restarted;
  const steps = planned && !route && deps.interactionState && deps.playerPos ? requestedSteps(request, deps.interactionState()?.bank?.isOpen === true) : null;
  const itinerary = route && route.steps.length > 1;
  const walkOnly = itinerary || (playerRequest && requiresWalkMode(request));
  const canOrder = planned && !route && !steps && !walkOnly &&
    deps.interactionState && deps.playerPos && deps.worldData?.shopCatalog;
  const shopping = canOrder && directShopping(request);
  let order: ShopStep[] | null = null;
  const facts = wake === 'instruction' || wake === 'continue' ? knowledgeBlock(deps.knowledge, request) : '';
  const planHint = route ? `Available walk_route plan: ${walkDescription(route)}`
    : steps ? `Available run_steps plan: ${stepsDescription(steps)}` : '';
  const context = [wakeContextBlock(deps, wake), facts, planHint].filter(Boolean).join('\n\n');
  const messages: MessageParam[] = [{ role: 'user', content: firstMessage(instruction, user, wake, context, options.recentChat) }];
  const pruneText = textPruner(messages);
  const systemCacheControl: Anthropic.Beta.BetaTextBlockParam['cache_control'] =
    wake === 'review' ? { type: 'ephemeral' } : { type: 'ephemeral', ttl: '1h' };
  const systemBlocks: Anthropic.Beta.BetaTextBlockParam[] = [
    { type: 'text', text: systemPrompt(deps.apiReference, { wake, personality: deps.store.readPersonality() }), cache_control: systemCacheControl },
  ];
  const tools = toolsFor(deps).filter(t => {
    if (wake === 'review') return REVIEW_TOOLS.has(t.name);
    if (itinerary || steps || shopping) return READ_ONLY_TOOLS.has(t.name) || t.name === 'finish';
    if (walkOnly && (t.name === 'run_code' || t.name === 'run_script')) return false;
    return !REVIEW_ONLY_TOOLS.has(t.name) && !(fromStart && t.name === 'escalate');
  });
  if (route) {
    tools.push({
      name: 'walk_route',
      description: 'Execute and verify the requested walking route listed in the prompt, step by step, then stop. Walking is on foot. Use only if all legs and limits match, otherwise finish blocked.',
      input_schema: { type: 'object', properties: {}, additionalProperties: false },
    });
  }
  if (steps) tools.push({
    name: 'run_steps',
    description: 'Execute and verify the full ordered step plan listed in the prompt, then stop. No other actions. Use only if all steps and limits match, otherwise finish blocked.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  });
  if (canOrder) tools.push(orderTool);
  const allowed = new Set(tools.map(t => t.name));
  const maxS = maxJobS(deps.maxJobMin);
  let model = fromStart ? deps.escalationModel! : deps.model;
  let escalated = fromStart;
  const limitMs = deps.maxInstructionMs;
  const leftMs = () => (limitMs === undefined ? Infinity : limitMs - (now() - startedAt));
  let usd = 0;
  let turns = 0;
  let contextCompactedOnce = false;
  let lastFrame: Uint8Array | null = null;
  // A finish in the same response as a tool call cannot have seen that call's result.
  let observedAt = 0;
  let lastActionAt = 0;
  let entryDenied = false;
  let changedBy: string | undefined;
  let acted = false;
  let repeatedFailure = false;
  let lastFailureHash: string | null = null;
  let lastFailureTool: string | null = null;
  let consecutiveFailures = 0;
  let warnedLowBudget = false;
  let warnedFinalTurn = false;
  const done = (summary: string, stopReason: InstructionResult['stopReason'], finishStatus?: InstructionResult['finishStatus']): InstructionResult =>
    ({ summary, turns, usd, model, escalated, stopReason, ...(finishStatus ? { finishStatus } : {}), lastFrame });
  // The check of each step decided. The state at the end must not overrule it.
  const unproven = (summary: string): InstructionResult => ({ ...done(summary, 'finished', 'unverified'), verifiedSteps: false });
  // The caller gives the reason as signal.reason: 'user' (someone said stop), 'time_cap'
  // (the backstop of the time limit) or 'shutdown' (the bot restarts).
  const stopped = (): InstructionResult => {
    const why = signal.reason;
    if (why === 'time_cap') return done(TIME_LIMIT_SUMMARY, 'time_cap');
    if (why === 'shutdown') return done('The bot is restarting. This request waits in the queue.', 'aborted');
    return done('Stopped by a user.', 'aborted');
  };

  const switchModel = (nextModel: string) => {
    if (nextModel === model) return;
    stripThinkingBlocks(messages);
    model = nextModel;
  };
  const checkLimits = (): InstructionResult | null => {
    if (deps.spend.overCap()) return done(MONTH_CAP_SUMMARY, 'month_cap');
    if (usd >= deps.maxInstructionUsd) return done('I hit the budget limit for this request and stopped here.', 'spend_cap');
    if (leftMs() <= 0) return done(TIME_LIMIT_SUMMARY, 'time_cap');
    return null;
  };

  const executeSteps = async (plan: NonNullable<typeof steps>) => {
    if (signal.aborted) return stopped();
    const limitHit = checkLimits();
    if (limitHit) return limitHit;
    const result = await runSteps(deps, plan, signal, leftMs, maxS)
      .catch(() => ({ ok: false, summary: 'I could not verify the steps after a game error.' }));
    if (signal.aborted) return stopped();
    return result.ok ? { ...done(result.summary, 'finished', 'done'), verifiedSteps: true }
      : unproven(result.summary);
  };

  while (true) {
    if (signal.aborted) return stopped();
    const limitHit = checkLimits();
    if (limitHit) return limitHit;
    if (turns >= deps.maxTurns) return done('I ran out of moves before I finished. Ask me for a smaller part of it.', 'turn_cap');
    turns++;
    // The final turn keeps the same `tools` (an edit of the tool set invalidates every earlier thinking block);
    // the budget warning tells the model, and the tool loop below runs only FINAL_TURN_TOOLS.
    const finalWrapUpTurn = deps.maxTurns > 1 && turns >= deps.maxTurns;

    let response!: ModelMessage;
    let callErr: unknown = null;
    let turnTimeouts = 0;
    // Reuse normal turn, retry, time and spend accounting. This check gets
    // only the original instruction and the resolved order, never agent notes.
    const params: ModelParams = order ? {
      model, max_tokens: 4096, system: reviewPrompt, tools: reviewTools,
      messages: [{ role: 'user', content: reviewData(request, order) }],
      output_config: { effort: deps.effort },
    } : {
      model,
      max_tokens: 16_000,
      system: systemBlocks,
      tools,
      messages,
      output_config: { effort: deps.effort },
      cache_control: { type: 'ephemeral' },
    } as ModelParams;
    for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
      try {
        response = await deps.callModel(params, signal);
        callErr = null;
        break;
      } catch (err) {
        if (signal.aborted) return stopped();
        // The instruction is live, so an aborted request hit the per-turn time limit of callModel.
        const turnTimeout = turnTimeoutOf(err);
        callErr = turnTimeout ?? err;
        if (turnTimeout) {
          turnTimeouts++;
          // The provider can bill the work of an aborted call. No usage comes back, so the spend record cannot show it.
          logErr(`[agent] a model call timed out (${model}, about ${roughInputTokens(params).toLocaleString('en-US')} input tokens). The spend record has no row for it.`);
        }
        const retryable = turnTimeout ? turnTimeouts <= MAX_TURN_TIMEOUT_RETRIES : isTransientApiError(err);
        if (attempt < MAX_TRANSIENT_RETRIES && retryable) {
          const expDelay = TRANSIENT_BASE_MS * 2 ** attempt * (0.5 + Math.random());
          const retryAfter = parseRetryAfterMs(err, now());
          const rawDelay = retryAfter !== null && retryAfter > 0 ? Math.max(expDelay, retryAfter) : expDelay;
          const delay = Math.min(rawDelay, MAX_RETRY_AFTER_MS, Math.max(0, leftMs() - 50));
          if (delay > 0) {
            await sleep(delay, signal);
            if (signal.aborted) return stopped();
            if (deps.spend.overCap()) return done(MONTH_CAP_SUMMARY, 'month_cap');
            if (leftMs() <= 0) return done(TIME_LIMIT_SUMMARY, 'time_cap');
            continue;
          }
          if (leftMs() - 50 <= 0) {
            if (deps.spend.overCap()) return done(MONTH_CAP_SUMMARY, 'month_cap');
            return done(TIME_LIMIT_SUMMARY, 'time_cap');
          }
        }
        break;
      }
    }
    if (callErr !== null) {
      if (deps.spend.overCap() || isMonthlySpendCapError(callErr)) return done(MONTH_CAP_SUMMARY, 'month_cap');
      if (!order && isPromptTooLongError(callErr) && !contextCompactedOnce && compactMessagesForOverflow(messages)) {
        contextCompactedOnce = true;
        turns--;
        continue;
      }
      logErr(`[agent] callModel failed: ${callErr instanceof Error ? callErr.stack ?? callErr.message : String(callErr)}`);
      return done(sanitizeApiErrorSummary(callErr), 'error');
    }
    try {
      // One spend row per attempt: a server-side fallback bills the declined attempt and the fallback model's attempt.
      for (const a of usageAttempts(model, response.model ?? model, response.usage)) usd += deps.spend.add(a.model, a.usage);
    } catch (err) {
      logErr(`[agent] spend.add failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      return done('I ran into trouble saving my cost notes and had to stop.', 'error');
    }

    if (response.stop_reason === 'refusal') return done(REFUSED_SUMMARY, 'refusal');
    if (response.stop_reason === 'model_context_window_exceeded') {
      if (!order && !contextCompactedOnce && compactMessagesForOverflow(messages)) {
        contextCompactedOnce = true;
        turns--;
        continue;
      }
      return done('That got too long for me to hold in mind at once. Please try a fresh or smaller request!', 'error');
    }

    let lastFallbackIdx = -1;
    for (let i = response.content.length - 1; i >= 0; i--) {
      if (response.content[i]!.type === 'fallback') { lastFallbackIdx = i; break; }
    }
    // After a mid-output fallback, the blocks the declined model wrote before the last fallback block
    // that the next request may not replay are omitted: thinking, redacted_thinking and tool_use (and
    // empty text). Text before the boundary, the fallback block itself (in place, since the API checks
    // the thinking around it by its position) and everything after it are kept.
    const omitBeforeFallback = (b: (typeof response.content)[number]): boolean =>
      b.type === 'thinking' || b.type === 'redacted_thinking' || b.type === 'tool_use' || (b.type === 'text' && b.text.trim() === '');
    const assistantContent = lastFallbackIdx === -1
      ? response.content
      : response.content.filter((b, i) => i >= lastFallbackIdx || !omitBeforeFallback(b));

    messages.push({ role: 'assistant', content: assistantContent as unknown as Extract<MessageParam, { role: 'assistant' }>['content'] });

    const uses = (lastFallbackIdx === -1 ? response.content : response.content.slice(lastFallbackIdx + 1))
      .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (order) {
      if (uses.length !== 1 || uses[0]?.name !== 'approve_order' || response.stop_reason !== 'tool_use') {
        return unproven('The proposed shop order did not match the full request. No purchase was made.');
      }
      return executeSteps(order);
    }
    if (canOrder && uses.length > 1 && uses.some(u => u.name === 'shop_order')) {
      return unproven('I could not check a shop order alongside other actions.');
    }
    if (canOrder && uses.length === 1 && uses[0]?.name === 'shop_order' && response.stop_reason === 'tool_use' &&
        !lastActionAt && !changedBy && !finalWrapUpTurn) {
      const here = deps.playerPos?.();
      order = here && deps.worldData ? resolveOrder(uses[0].input, deps.worldData, here) : null;
      if (!order) return unproven('I could not match the entire order to one shop within the requested limits. No purchase was made.');
      deps.onProgress('Checking the shop, quantities and price limits against your request.');
      continue;
    }
    if (uses.length === 0) {
      if (response.stop_reason === 'pause_turn') continue;
      const text = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('\n').trim();
      if (response.stop_reason === 'max_tokens') return done(text || 'I tried to say too much at once and had to stop here.', 'error');
      if (walkOnly) return done('I could not verify this walking route.', 'error');
      return done(text || 'I could not verify the outcome.', 'no_tools');
    }

    const results: Anthropic.Beta.BetaContentBlockParam[] = [];
    let finished: string | null = null;
    let finishStatus: InstructionResult['finishStatus'];
    let stuckHint: string | null = null;
    let autoStopped: string | null = null;
    // At max_tokens the last tool call can be cut off: its input is not complete.
    const cutOff = response.stop_reason === 'max_tokens' ? uses.at(-1) : undefined;
    for (const use of uses) {
      if (finished === null && signal.aborted) return stopped();
      const input = (use.input ?? {}) as Record<string, unknown>;
      let content: ToolResult['content'];
      let isError = false;
      let jobFailureDetail: string | null = null;
      let evidenceKind: ToolRunOutcome['evidence'];
      const action = use.name === 'run_code' || use.name === 'run_script';
      if (action) {
        entryDenied = false;
        lastActionAt = turns;
        observedAt = 0;
      }
      try {
        if (finished !== null) throw new Error('Already finished in this turn.');
        if (use === cutOff) throw new Error(`Your reply was cut off at the output limit, so ${use.name} did not run. Send it again, shorter.`);
        if (!allowed.has(use.name)) throw new Error(`${use.name} is not available in this wake.`);
        if (finalWrapUpTurn && !FINAL_TURN_TOOLS.has(use.name)) {
          throw new Error('Final turn: only notes_write, diary_append, and finish are allowed.');
        }
        if (use.name === 'shop_order') throw new Error('Submit a single order before any game actions.');
        if (use.name === 'run_steps' && steps) return executeSteps(steps);
        if (use.name === 'walk_route' && route) {
          const walkLimitHit = checkLimits();
          if (walkLimitHit) return walkLimitHit;
          const walk = await walkRoute(deps, route, signal, leftMs, maxS)
            .catch(() => ({ ok: false, summary: 'I could not verify the walk after a game error.' }));
          if (signal.aborted) return stopped();
          return walk.ok ? { ...done(walk.summary, 'finished', 'done'), verifiedWalk: true } : done(walk.summary, 'error');
        }
        const out = await executeToolCall(use.name, input, {
          deps, signal, maxS, usd, leftMs, escalated,
          onEscalate: nextModel => { escalated = true; switchModel(nextModel); },
          onFrame: png => { lastFrame = png; },
        });
        content = out.content;
        isError = out.isError;
        jobFailureDetail = out.jobFailureDetail;
        evidenceKind = out.evidence;
        if (out.entryDenied) entryDenied = true;
        if (out.evidence === 'change') changedBy = use.name;
        // An autopilot that repeats a script that worked before is a step too: the next step waits for its end.
        if (out.evidence === 'action' || out.evidence === 'timeout' || (use.name === 'set_goal' && out.evidence === 'change' && (use.input as { autopilot?: unknown } | null)?.autopilot)) acted = true;
        if (out.evidence === 'action' || out.evidence === 'state' || (out.evidence === 'change' && !lastActionAt)) {
          // Keep the first read after an action. A read that comes with finish must not hide it.
          observedAt ||= turns;
        }
        if (out.finished !== null) {
          if ((steps || shopping) && out.finishStatus !== 'blocked' && !(shopping && out.finishStatus === 'unsuccessful')) {
            return unproven('I could not verify the steps.');
          }
          if (walkOnly && out.finishStatus !== 'blocked') return done('I could not verify this walking route.', 'error');
          finished = out.finished;
          finishStatus = out.finishStatus;
          const unsupported = finishStatus === 'done' && (!observedAt || observedAt === turns);
          const noStep = finishStatus === 'more' && (!acted || lastActionAt === turns);
          if (playerRequest && (unsupported || noStep)) {
            finishStatus = 'unverified';
            // The report stays: the player asked what happened.
            finished += '\nI could not check this in the game.';
          } else if (playerRequest && finishStatus === 'done' && entryDenied &&
            /\b(?:enter|inside|get in|way in|open|unlock|through)\b/i.test(request) &&
            !singleAttempt(request)) {
            finishStatus = 'unsuccessful';
            finished = 'The last attempt reported blocked access. I could not confirm success.';
          }
        }
      } catch (err) {
        content = err instanceof Error ? err.message : String(err);
        isError = true;
      }

      if (finished === null && use !== cutOff) {
        const failDetail = isError ? (typeof content === 'string' ? content : 'error') : jobFailureDetail;
        if (failDetail !== null) {
          const invalidatesObservation = jobFailureDetail !== null || action ||
            evidenceKind === 'action' || evidenceKind === 'state' || evidenceKind === 'change' || evidenceKind === 'timeout' ||
            use.name === 'game_state' || use.name === 'record_quest' || use.name === 'set_goal' ||
            use.name === 'set_timer' || use.name === 'cancel_timer' ||
            use.name === 'save_script' || use.name === 'edit_script' || use.name === 'restore_script' ||
            use.name === 'delete_script' || use.name === 'archive_script';
          if (invalidatesObservation) observedAt = 0;
          const h = hashFailure(use.name, input, failDetail);
          consecutiveFailures = h === lastFailureHash ? consecutiveFailures + 1 : 1;
          lastFailureHash = h;
          lastFailureTool = use.name;
          if (consecutiveFailures === 2) {
            repeatedFailure = true;
            deps.onProgress('That failed twice. I need to change my approach or stop here.');
            stuckHint = `Repeated identical failure (${consecutiveFailures}x on ${use.name}). Stop repeating the same call: inspect the error, check lookup_api or search_knowledge, and change approach or finish.`;
          } else if (consecutiveFailures >= 3) {
            if (!escalated && deps.escalationModel && (!deps.canEscalate || deps.canEscalate())) {
              escalated = true;
              switchModel(deps.escalationModel);
              consecutiveFailures = 0;
              lastFailureHash = null;
              lastFailureTool = null;
              deps.onProgress('Auto-escalated after repeated identical failures.');
              stuckHint = `Auto-escalated to ${model} after repeated identical failures on ${use.name}. Diagnose the root cause and take a different approach.`;
            } else {
              autoStopped = 'I kept hitting the same snag and could not get past it, so I stopped here.';
            }
          }
        } else if (!READ_ONLY_TOOLS.has(use.name) || use.name === lastFailureTool) {
          lastFailureHash = null;
          lastFailureTool = null;
          consecutiveFailures = 0;
        }
      }

      results.push({ type: 'tool_result', tool_use_id: use.id, content, ...(isError ? { is_error: true } : {}) });
      if (autoStopped !== null) break;
    }

    if (autoStopped !== null) return done(autoStopped, 'error');

    if (finished === null) {
      if (deps.consumeAlerts) {
        const alerts = deps.consumeAlerts().map(a => a.trim()).filter(Boolean);
        if (alerts.length > 0) results.push({ type: 'text', text: wrapXmlData('orchestrator_alert', alerts.join('\n').toWellFormed()) });
      }
      if (stuckHint !== null) results.push({ type: 'text', text: wrapXmlData('stuck_loop_hint', stuckHint) });
      const warning = budgetWarningText(deps, turns, usd, limitMs, leftMs(), warnedFinalTurn, warnedLowBudget);
      if (warning) {
        if (warning.finalTurn) warnedFinalTurn = true;
        warnedLowBudget = true;
        results.push({ type: 'text', text: warning.text });
      }
    }

    // All results of one turn go back in one user message. The pruners edit only older turns, and an edit also
    // removes every thinking block, so the next request replays no thinking block whose history changed.
    messages.push({ role: 'user', content: results });
    pruneOldImages(messages);
    pruneText();
    if (finished !== null) {
      if (repeatedFailure && finishStatus !== 'done' && finishStatus !== 'more') {
        finished = 'That approach failed twice. I stopped to avoid another repeat. ' + finished;
      }
      const result = done(finished, 'finished', finishStatus);
      if (changedBy && finishStatus === 'done') result.changedBy = changedBy;
      return result;
    }
    if (signal.aborted) return stopped();
  }
}
