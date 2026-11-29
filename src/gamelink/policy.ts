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
// Wire p2 / LocType.idx g2 bound (LocType.numDefinitions is loaded dynamically from the game server).
export const MAX_LOC_ID = 0xffff;
const COMPONENT_TYPES: ReadonlySet<string> = new Set(['clickComponent', 'clickComponentWithOption']);
const SCAN_TYPES: ReadonlySet<string> = new Set(['scanNearbyLocs', 'scanGroundItems']);
// Actions whose Client.ts handler requires optionIndex in 1..5 with no default.
const OPTION_REQUIRED_TYPES: ReadonlySet<string> = new Set(['interactNpc', 'interactLoc', 'useInventoryItem', 'interactGroundItem']);
// Actions whose Client.ts handler defaults optionIndex = 1 (clickInterfaceIop / clickEquipmentSlot).
const OPTION_OPTIONAL_TYPES: ReadonlySet<string> = new Set(['clickComponentWithOption', 'useEquipmentItem']);
const LOC_TYPES: ReadonlySet<string> = new Set(['interactLoc', 'useItemOnLoc', 'spellOnLoc']);
const SPELL_TYPES: ReadonlySet<string> = new Set(['spellOnNpc', 'spellOnItem', 'spellOnGroundItem', 'spellOnLoc']);
const BANK_TYPES: ReadonlySet<string> = new Set(['bankDeposit', 'bankWithdraw']);

const CHAT_TYPES: ReadonlySet<string> = new Set(['say', 'privateMessage']);
const WINDOW_MS = 60_000;

const deny = (reason: Exclude<Verdict, { allow: true }>['reason']): Verdict => ({ allow: false, reason });

const isUint16 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff;
const isFiniteInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isInt32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff;
const isBankAmount = (v: unknown): v is number => v === -1 || (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 0x7fffffff);
const isOption1To5 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 5;

export function createActionPolicy(opts: { chatPerMinute?: number; actionsPerMinute?: number } = {}): ActionPolicy {
  const limit = opts.chatPerMinute ?? 6;
  const actionLimit = opts.actionsPerMinute ?? 300;
  let chatTimes: number[] = [];
  let actionTimes: number[] = [];

  return {
    check(action, ctx) {
      if (typeof action !== 'object' || action === null) return deny('malformed');
      const {
        type, message, targetName, componentId, interfaceId, ticks, radius, optionIndex, locId,
        amount, value, tabIndex, prayerIndex, x, z, slot, itemSlot, sourceSlot, targetSlot,
        spellComponent, query,
      } = action as {
        type?: unknown;
        message?: unknown;
        targetName?: unknown;
        componentId?: unknown;
        interfaceId?: unknown;
        ticks?: unknown;
        radius?: unknown;
        optionIndex?: unknown;
        locId?: unknown;
        amount?: unknown;
        value?: unknown;
        tabIndex?: unknown;
        prayerIndex?: unknown;
        x?: unknown;
        z?: unknown;
        slot?: unknown;
        itemSlot?: unknown;
        sourceSlot?: unknown;
        targetSlot?: unknown;
        spellComponent?: unknown;
        query?: unknown;
      };
      if (typeof type !== 'string') return deny('malformed');
      if (!ctx.jobActive) return deny('no_job');
      if (BLOCKED_ACTION_TYPES.has(type)) return deny('blocked_type');
      if (!ALLOWED_ACTION_TYPES.has(type)) return deny('unknown_type');
      if (COMPONENT_TYPES.has(type)) {
        // A plain whole number only: the check and the client must see the same component.
        if (!isUint16(componentId)) return deny('malformed');
        if (componentId === LOGOUT_COMPONENT) return deny('logout_component');
      }
      if (type === 'useInventoryItem' && interfaceId !== undefined) {
        if (!isUint16(interfaceId)) return deny('malformed');
        if (interfaceId === LOGOUT_COMPONENT) return deny('logout_component');
      }
      if (OPTION_REQUIRED_TYPES.has(type) && !isOption1To5(optionIndex)) return deny('malformed');
      if (OPTION_OPTIONAL_TYPES.has(type) && optionIndex !== undefined && !isOption1To5(optionIndex)) return deny('malformed');
      // clickDialogOption defaults optionIndex to 0 (RESUME_PAUSEBUTTON continue) in Client.ts.
      if (type === 'clickDialogOption' && optionIndex !== undefined && !isUint16(optionIndex)) return deny('malformed');
      if (LOC_TYPES.has(type) && !isUint16(locId)) return deny('malformed');
      if (type === 'wait' && ticks !== undefined) {
        if (typeof ticks !== 'number' || !Number.isInteger(ticks) || ticks < 1 || ticks > 100) return deny('malformed');
      }
      if (SCAN_TYPES.has(type) && radius !== undefined) {
        if (typeof radius !== 'number' || !Number.isInteger(radius) || radius < 1 || radius > 104) return deny('malformed');
      }
      if (type === 'walkTo') {
        if (x !== undefined && !isFiniteInt(x)) return deny('malformed');
        if (z !== undefined && !isFiniteInt(z)) return deny('malformed');
      }
      if (slot !== undefined && !isUint16(slot)) return deny('malformed');
      if (itemSlot !== undefined && !isUint16(itemSlot)) return deny('malformed');
      if (sourceSlot !== undefined && !isUint16(sourceSlot)) return deny('malformed');
      if (targetSlot !== undefined && !isUint16(targetSlot)) return deny('malformed');
      if (SPELL_TYPES.has(type) && spellComponent !== undefined && !isUint16(spellComponent)) return deny('malformed');
      if (BANK_TYPES.has(type) && !isBankAmount(amount)) return deny('malformed');
      if (type === 'submitCountDialog' && !isInt32(value)) return deny('malformed');
      if (type === 'setTab' && (!isFiniteInt(tabIndex) || tabIndex < 0 || tabIndex > 13)) return deny('malformed');
      if (type === 'togglePrayer' && (!isFiniteInt(prayerIndex) || prayerIndex < 0 || prayerIndex > 14)) return deny('malformed');
      if (type === 'searchGE' && (typeof query !== 'string' || query.length > 48)) return deny('malformed');
      const isChat = CHAT_TYPES.has(type);
      if (isChat) {
        if (typeof message !== 'string') return deny('malformed');
        if (type === 'privateMessage' && typeof targetName !== 'string') return deny('malformed');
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
