// Action types of the `switch (action.type)` in the pinned client's ActionExecutor.ts.
export const BLOCKED_ACTION_TYPES: ReadonlySet<string> = new Set(['interactPlayer', 'spellOnPlayer']);

export const ALLOWED_ACTION_TYPES: ReadonlySet<string> = new Set([
  'none', 'wait', 'walkTo', 'talkToNpc', 'interactNpc', 'interactLoc',
  'useInventoryItem', 'dropItem', 'pickupItem', 'clickDialogOption', 'searchGE',
  'clickComponent', 'clickComponentWithOption', 'useItemOnItem', 'useItemOnLoc',
  'useItemOnNpc', 'useEquipmentItem', 'shopBuy', 'shopSell', 'closeShop', 'closeModal',
  'setCombatStyle', 'setSpecialAttack', 'spellOnNpc', 'spellOnItem', 'spellOnGroundItem',
  'spellOnLoc', 'setTab', 'bankDeposit', 'bankWithdraw', 'submitCountDialog',
  'acceptCharacterDesign', 'randomizeCharacterDesign', 'interactGroundItem',
  'say', 'privateMessage', 'scanNearbyLocs', 'scanGroundItems', 'togglePrayer',
]);

export interface PolicyContext { jobActive: boolean; nowMs: number; }

export type Verdict =
  | { allow: true }
  | { allow: false; reason: 'no_job' | 'blocked_type' | 'unknown_type' | 'client_command' | 'chat_rate' | 'action_rate' | 'malformed' | 'logout_component' };

export interface ActionPolicy { check(action: unknown, ctx: PolicyContext): Verdict; }

// The logout button of the client. Only gamelink logs the account out (game-tab.ts), never a job.
export const LOGOUT_COMPONENT = 2458;
const COMPONENT_TYPES: ReadonlySet<string> = new Set(['clickComponent', 'clickComponentWithOption']);
const SCAN_TYPES: ReadonlySet<string> = new Set(['scanNearbyLocs', 'scanGroundItems']);

const CHAT_TYPES: ReadonlySet<string> = new Set(['say', 'privateMessage']);
const WINDOW_MS = 60_000;

const deny = (reason: Exclude<Verdict, { allow: true }>['reason']): Verdict => ({ allow: false, reason });

const isComponentId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff;

export function createActionPolicy(opts: { chatPerMinute?: number; actionsPerMinute?: number } = {}): ActionPolicy {
  const limit = opts.chatPerMinute ?? 6;
  const actionLimit = opts.actionsPerMinute ?? 300;
  let chatTimes: number[] = [];
  let actionTimes: number[] = [];

  return {
    check(action, ctx) {
      if (typeof action !== 'object' || action === null) return deny('malformed');
      const { type, message, componentId, interfaceId, ticks, radius } = action as {
        type?: unknown;
        message?: unknown;
        componentId?: unknown;
        interfaceId?: unknown;
        ticks?: unknown;
        radius?: unknown;
      };
      if (typeof type !== 'string') return deny('malformed');
      if (!ctx.jobActive) return deny('no_job');
      if (BLOCKED_ACTION_TYPES.has(type)) return deny('blocked_type');
      if (!ALLOWED_ACTION_TYPES.has(type)) return deny('unknown_type');
      if (COMPONENT_TYPES.has(type)) {
        // A plain whole number only: the check and the client must see the same component.
        if (!isComponentId(componentId)) return deny('malformed');
        if (componentId === LOGOUT_COMPONENT) return deny('logout_component');
      }
      if (type === 'useInventoryItem' && interfaceId !== undefined) {
        if (!isComponentId(interfaceId)) return deny('malformed');
        if (interfaceId === LOGOUT_COMPONENT) return deny('logout_component');
      }
      if (type === 'wait' && ticks !== undefined) {
        if (typeof ticks !== 'number' || !Number.isInteger(ticks) || ticks < 1 || ticks > 100) return deny('malformed');
      }
      if (SCAN_TYPES.has(type) && radius !== undefined) {
        if (typeof radius !== 'number' || !Number.isInteger(radius) || radius < 1 || radius > 104) return deny('malformed');
      }
      const isChat = CHAT_TYPES.has(type);
      if (isChat) {
        if (typeof message !== 'string') return deny('malformed');
        if (message.trimStart().startsWith('::')) return deny('client_command');
        chatTimes = chatTimes.filter(t => t > ctx.nowMs - WINDOW_MS);
        if (chatTimes.length >= limit) return deny('chat_rate');
      }
      actionTimes = actionTimes.filter(t => t > ctx.nowMs - WINDOW_MS);
      if (actionTimes.length >= actionLimit) return deny('action_rate');
      if (isChat) chatTimes.push(ctx.nowMs);
      actionTimes.push(ctx.nowMs);
      return { allow: true };
    },
  };
}
