// Action types of the `switch (action.type)` in the pinned client's ActionExecutor.ts.
import { isPlainObject } from '../shared/runtime';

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
const INVENTORY_INTERFACE_ID = 3214;
const MAX_DIALOG_PAGE_ID_LEN = 256;
const MAX_GE_QUERY_LEN = 48;
// Free text goes to the third-party gateway as is, so it is bounded. Chat: above the wire ceiling
// of ~509 characters (engine WorldConfig.ts maxMessageLength), so every SDK say()/dm() chunk passes.
const MAX_CHAT_TEXT_LEN = 512;
const MAX_ACCOUNT_NAME_LEN = 12;
const MAX_REASON_LEN = 256;
// C0, DEL, C1 and the Unicode line and paragraph separators: none belongs in chat, a name, a reason,
// a searchGE query or a dialog page id.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const ACTION_ALLOWED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  none: ['reason'],
  wait: ['ticks', 'reason'],
  walkTo: ['x', 'z', 'running', 'reason'],
  talkToNpc: ['npcIndex', 'reason'],
  interactNpc: ['npcIndex', 'optionIndex', 'reason'],
  interactLoc: ['x', 'z', 'locId', 'optionIndex', 'reason'],
  useInventoryItem: ['slot', 'optionIndex', 'interfaceId', 'reason'],
  dropItem: ['slot', 'reason'],
  pickupItem: ['x', 'z', 'itemId', 'reason'],
  clickDialogOption: ['optionIndex', 'guard', 'reason'],
  searchGE: ['query', 'reason'],
  clickComponent: ['componentId', 'reason'],
  clickComponentWithOption: ['componentId', 'optionIndex', 'slot', 'reason'],
  useItemOnItem: ['sourceSlot', 'targetSlot', 'reason'],
  useItemOnLoc: ['itemSlot', 'x', 'z', 'locId', 'reason'],
  useItemOnNpc: ['itemSlot', 'npcIndex', 'reason'],
  useEquipmentItem: ['slot', 'optionIndex', 'reason'],
  shopBuy: ['slot', 'amount', 'reason'],
  shopSell: ['slot', 'amount', 'reason'],
  closeShop: ['reason'],
  closeModal: ['reason'],
  setCombatStyle: ['style', 'reason'],
  setSpecialAttack: ['on', 'reason'],
  spellOnNpc: ['npcIndex', 'spellComponent', 'reason'],
  spellOnItem: ['slot', 'spellComponent', 'reason'],
  spellOnGroundItem: ['x', 'z', 'itemId', 'spellComponent', 'reason'],
  spellOnLoc: ['x', 'z', 'locId', 'spellComponent', 'reason'],
  setTab: ['tabIndex', 'reason'],
  bankDeposit: ['slot', 'amount', 'reason'],
  bankWithdraw: ['slot', 'amount', 'reason'],
  submitCountDialog: ['value', 'reason'],
  acceptCharacterDesign: ['reason'],
  randomizeCharacterDesign: ['reason'],
  interactGroundItem: ['x', 'z', 'itemId', 'optionIndex', 'reason'],
  say: ['message', 'reason'],
  privateMessage: ['targetName', 'message', 'reason'],
  scanNearbyLocs: ['radius', 'reason'],
  scanGroundItems: ['radius', 'reason'],
  togglePrayer: ['prayerIndex', 'reason'],
};

const CHAT_TYPES: ReadonlySet<string> = new Set(['say', 'privateMessage']);
const WINDOW_MS = 60_000;

const deny = (reason: Exclude<Verdict, { allow: true }>['reason']): Verdict => ({ allow: false, reason });

const isUint16 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff;
const isFiniteInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isInt32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff;
const isPositiveInt32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 0x7fffffff;
const isBankAmount = (v: unknown): v is number => v === -1 || isPositiveInt32(v);
const isIntRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isOption1To5 = (v: unknown): v is number => isIntRange(v, 1, 5);
const isBackpackSlot = (v: unknown): v is number => isIntRange(v, 0, 27);
const isEquipmentSlot = (v: unknown): v is number => isIntRange(v, 0, 13);
const isBoundedText = (v: unknown, maxLen: number): v is string =>
  typeof v === 'string' && v.length <= maxLen && !CONTROL_CHARS.test(v);

/** Returns a fresh action object containing only allowlisted primitive fields (plus validated `guard` shape). */
export function sanitizeAction(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) return {};
  const type = raw.type;
  if (typeof type !== 'string') return {};
  const out: Record<string, unknown> = { type };
  const fields = Object.hasOwn(ACTION_ALLOWED_FIELDS, type) ? ACTION_ALLOWED_FIELDS[type] : undefined;
  if (!fields) return out;
  for (const key of fields) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
    if (key === 'guard') {
      const g = raw.guard;
      if (isPlainObject(g)) {
        const cleanGuard: Record<string, unknown> = {};
        if (Object.hasOwn(g, 'pageId') && typeof g.pageId === 'string') cleanGuard.pageId = g.pageId;
        if (Object.hasOwn(g, 'componentId') && typeof g.componentId === 'number') cleanGuard.componentId = g.componentId;
        out.guard = cleanGuard;
      }
      continue;
    }
    const v = raw[key];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
    }
  }
  return out;
}

function validateAllowedAction(a: Record<string, unknown>, type: string): 'ok' | 'malformed' | 'logout_component' | 'client_command' {
  if (a.reason !== undefined && !isBoundedText(a.reason, MAX_REASON_LEN)) return 'malformed';
  switch (type) {
    case 'none':
    case 'closeShop':
    case 'closeModal':
    case 'acceptCharacterDesign':
    case 'randomizeCharacterDesign':
      return 'ok';
    case 'wait':
      return a.ticks === undefined || isIntRange(a.ticks, 1, 100) ? 'ok' : 'malformed';
    case 'scanNearbyLocs':
    case 'scanGroundItems':
      return a.radius === undefined || isIntRange(a.radius, 1, 104) ? 'ok' : 'malformed';
    case 'walkTo':
      if (!isFiniteInt(a.x) || !isFiniteInt(a.z)) return 'malformed';
      if (a.running !== undefined && typeof a.running !== 'boolean') return 'malformed';
      return 'ok';
    case 'talkToNpc':
      return isUint16(a.npcIndex) ? 'ok' : 'malformed';
    case 'interactNpc':
      return isUint16(a.npcIndex) && isOption1To5(a.optionIndex) ? 'ok' : 'malformed';
    case 'interactLoc':
      return isUint16(a.x) && isUint16(a.z) && isUint16(a.locId) && isOption1To5(a.optionIndex) ? 'ok' : 'malformed';
    case 'useInventoryItem': {
      if (a.interfaceId !== undefined) {
        if (!isUint16(a.interfaceId)) return 'malformed';
        if (a.interfaceId === LOGOUT_COMPONENT) return 'logout_component';
      }
      const validSlot = a.interfaceId === undefined || a.interfaceId === INVENTORY_INTERFACE_ID
        ? isBackpackSlot(a.slot)
        : isUint16(a.slot);
      return validSlot && isOption1To5(a.optionIndex) ? 'ok' : 'malformed';
    }
    case 'dropItem':
      return isBackpackSlot(a.slot) ? 'ok' : 'malformed';
    case 'pickupItem':
      return isUint16(a.x) && isUint16(a.z) && isUint16(a.itemId) ? 'ok' : 'malformed';
    case 'interactGroundItem':
      return isUint16(a.x) && isUint16(a.z) && isUint16(a.itemId) && isOption1To5(a.optionIndex) ? 'ok' : 'malformed';
    case 'clickDialogOption':
      if (a.optionIndex !== undefined && !isUint16(a.optionIndex)) return 'malformed';
      if (a.guard !== undefined) {
        if (!isPlainObject(a.guard)) return 'malformed';
        if (!isBoundedText(a.guard.pageId, MAX_DIALOG_PAGE_ID_LEN) || a.guard.pageId.length === 0) return 'malformed';
        if (!isUint16(a.guard.componentId)) return 'malformed';
      }
      return 'ok';
    case 'searchGE':
      return isBoundedText(a.query, MAX_GE_QUERY_LEN) ? 'ok' : 'malformed';
    case 'clickComponent':
      if (!isUint16(a.componentId)) return 'malformed';
      return a.componentId === LOGOUT_COMPONENT ? 'logout_component' : 'ok';
    case 'clickComponentWithOption':
      if (!isUint16(a.componentId)) return 'malformed';
      if (a.componentId === LOGOUT_COMPONENT) return 'logout_component';
      if (a.optionIndex !== undefined && !isOption1To5(a.optionIndex)) return 'malformed';
      if (a.slot !== undefined && !isUint16(a.slot)) return 'malformed';
      return 'ok';
    case 'useItemOnItem':
      return isBackpackSlot(a.sourceSlot) && isBackpackSlot(a.targetSlot) ? 'ok' : 'malformed';
    case 'useItemOnLoc':
      return isBackpackSlot(a.itemSlot) && isUint16(a.x) && isUint16(a.z) && isUint16(a.locId) ? 'ok' : 'malformed';
    case 'useItemOnNpc':
      return isBackpackSlot(a.itemSlot) && isUint16(a.npcIndex) ? 'ok' : 'malformed';
    case 'useEquipmentItem':
      if (!isEquipmentSlot(a.slot)) return 'malformed';
      return a.optionIndex === undefined || isOption1To5(a.optionIndex) ? 'ok' : 'malformed';
    case 'shopBuy':
    case 'shopSell':
      return isUint16(a.slot) && isPositiveInt32(a.amount) ? 'ok' : 'malformed';
    case 'setCombatStyle':
      return isIntRange(a.style, 0, 3) ? 'ok' : 'malformed';
    case 'setSpecialAttack':
      return typeof a.on === 'boolean' ? 'ok' : 'malformed';
    case 'spellOnNpc':
      return isUint16(a.npcIndex) && isUint16(a.spellComponent) ? 'ok' : 'malformed';
    case 'spellOnItem':
      return isBackpackSlot(a.slot) && isUint16(a.spellComponent) ? 'ok' : 'malformed';
    case 'spellOnGroundItem':
      return isUint16(a.x) && isUint16(a.z) && isUint16(a.itemId) && isUint16(a.spellComponent) ? 'ok' : 'malformed';
    case 'spellOnLoc':
      return isUint16(a.x) && isUint16(a.z) && isUint16(a.locId) && isUint16(a.spellComponent) ? 'ok' : 'malformed';
    case 'setTab':
      return isIntRange(a.tabIndex, 0, 13) ? 'ok' : 'malformed';
    case 'bankDeposit':
      return isBackpackSlot(a.slot) && isBankAmount(a.amount) ? 'ok' : 'malformed';
    case 'bankWithdraw':
      return isUint16(a.slot) && isBankAmount(a.amount) ? 'ok' : 'malformed';
    case 'submitCountDialog':
      return isInt32(a.value) ? 'ok' : 'malformed';
    case 'say':
      if (typeof a.message !== 'string') return 'malformed';
      if (a.message.trimStart().startsWith('::')) return 'client_command';
      return isBoundedText(a.message, MAX_CHAT_TEXT_LEN) ? 'ok' : 'malformed';
    case 'privateMessage':
      if (typeof a.targetName !== 'string' || typeof a.message !== 'string') return 'malformed';
      if (a.message.trimStart().startsWith('::')) return 'client_command';
      return isBoundedText(a.targetName, MAX_ACCOUNT_NAME_LEN) && isBoundedText(a.message, MAX_CHAT_TEXT_LEN) ? 'ok' : 'malformed';
    case 'togglePrayer':
      return isIntRange(a.prayerIndex, 0, 14) ? 'ok' : 'malformed';
    default:
      return 'malformed';
  }
}

function createSlidingWindow(cap: number) {
  const size = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
  const buf = new Float64Array(size);
  let head = 0;
  let count = 0;
  const prune = (nowMs: number) => {
    if (size === 0 || count === 0) return;
    const newestIdx = (head + count - 1) % size;
    // If the clock moved backwards, reset so future-stamped entries do not pin quota.
    if (buf[newestIdx]! > nowMs) {
      head = 0;
      count = 0;
      return;
    }
    const cutoff = nowMs - WINDOW_MS;
    while (count > 0 && buf[head]! <= cutoff) {
      head = (head + 1) % size;
      count--;
    }
  };
  return {
    full(nowMs: number): boolean {
      if (size === 0) return true;
      prune(nowMs);
      return count >= size;
    },
    record(nowMs: number): void {
      if (size === 0) return;
      buf[(head + count) % size] = nowMs;
      count++;
    },
  };
}

export function createActionPolicy(opts: { chatPerMinute?: number; actionsPerMinute?: number } = {}): ActionPolicy {
  const chatWindow = createSlidingWindow(opts.chatPerMinute ?? 6);
  const actionWindow = createSlidingWindow(opts.actionsPerMinute ?? 300);

  return {
    check(action, ctx) {
      if (!isPlainObject(action)) return deny('malformed');
      const { type } = action;
      if (typeof type !== 'string') return deny('malformed');
      if (!ctx.jobActive) return deny('no_job');
      if (BLOCKED_ACTION_TYPES.has(type)) return deny('blocked_type');
      if (!ALLOWED_ACTION_TYPES.has(type)) return deny('unknown_type');
      const verdict = validateAllowedAction(action, type);
      if (verdict !== 'ok') return deny(verdict);
      const isChat = CHAT_TYPES.has(type);
      if (isChat && chatWindow.full(ctx.nowMs)) return deny('chat_rate');
      if (actionWindow.full(ctx.nowMs)) return deny('action_rate');
      if (isChat) chatWindow.record(ctx.nowMs);
      actionWindow.record(ctx.nowMs);
      return { allow: true };
    },
  };
}
