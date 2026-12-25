// Watches every model call of the bot for the errors that only the operator can end.
import type Anthropic from '@anthropic-ai/sdk';
import { isAccountLimitError } from '../agent/api-errors';

export interface ModelWatchHooks {
  /** The provider refused a call because the account reached its spend or credit limit. */
  onAccountLimit(err: unknown): void;
  /** The provider refused the key, or does not know this model. */
  onSetupError(problem: 'key' | 'model', model: string): void;
  /** A call to this model succeeded, so the account limit no longer applies. */
  onSuccess(model: string): void;
}

function setupProblem(err: unknown): 'key' | 'model' | null {
  if (isAccountLimitError(err)) return null;
  const { status, name } = (err ?? {}) as { status?: unknown; name?: unknown };
  // The SDK itself throws CredentialsError when no key is set.
  if (status === 401 || status === 403 || name === 'CredentialsError') return 'key';
  return status === 404 ? 'model' : null;
}

/**
 * True for a model call that no later try can save: the key is missing or refused, the model is
 * unknown, or the account is at its limit. False for an outage, which goes away by itself.
 */
export function needsOperator(err: unknown): boolean {
  return isAccountLimitError(err) || setupProblem(err) !== null;
}

type Create = (...args: unknown[]) => Promise<unknown>;

function watchCreate(create: Create, self: object, hooks: ModelWatchHooks): Create {
  // A hook never changes the outcome of the call: its own error is dropped.
  const safely = (hook: () => void) => { try { hook(); } catch { /* the alert path must not break a model call */ } };
  return async (...args: unknown[]) => {
    const model = String((args[0] as { model?: unknown } | undefined)?.model);
    let result: unknown;
    try {
      result = await create.apply(self, args);
    } catch (err) {
      const problem = setupProblem(err);
      if (problem) safely(() => hooks.onSetupError(problem, model));
      else if (isAccountLimitError(err)) safely(() => hooks.onAccountLimit(err));
      throw err;
    }
    safely(() => hooks.onSuccess(model));
    return result;
  };
}

// Gives back `resource` with its `create` method watched. Other members pass through unchanged.
function watchResource<T extends object>(resource: T, hooks: ModelWatchHooks): T {
  const create = (resource as { create?: unknown }).create;
  if (typeof create !== 'function') return resource;
  const watched = watchCreate(create as Create, resource, hooks);
  return new Proxy(resource, {
    get: (target, prop, receiver) => (prop === 'create' ? watched : Reflect.get(target, prop, receiver)),
  });
}

/**
 * Wraps `messages.create` and `beta.messages.create` of the client. The bot calls only these
 * two methods. The wrapped calls give the same results and throw the same errors.
 */
export function watchModelCalls(client: Anthropic, hooks: ModelWatchHooks): Anthropic {
  const raw = client as unknown as { messages?: object; beta?: { messages?: object } };
  const messages = raw.messages ? watchResource(raw.messages, hooks) : undefined;
  const betaMessages = raw.beta?.messages ? watchResource(raw.beta.messages, hooks) : undefined;
  const beta = raw.beta && betaMessages
    ? new Proxy(raw.beta, { get: (t, p, r) => (p === 'messages' ? betaMessages : Reflect.get(t, p, r)) })
    : raw.beta;
  return new Proxy(client, {
    get: (target, prop, receiver) => {
      if (prop === 'messages' && messages) return messages;
      if (prop === 'beta' && beta) return beta;
      return Reflect.get(target, prop, receiver);
    },
  });
}
