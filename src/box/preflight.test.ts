import { describe, expect, test } from 'bun:test';
import { preflightJobCode, validateJobCode } from './preflight';

describe('preflightJobCode & validateJobCode', () => {
  test('inspects expressions inside template literal ${ ... } while ignoring static template text', () => {
    const blockedInInterp = preflightJobCode('const s = `prefix ${await bot.tradeWith("bob")} suffix`;');
    expect(blockedInInterp.errors.some(e => e.includes('bot.tradeWith'))).toBe(true);

    const nestedInterp = preflightJobCode('const s = `outer ${`inner ${(() => { return sdk.sendAcceptTrade(); })()}`} // not comment`;');
    expect(nestedInterp.errors.some(e => e.includes('sdk.sendAcceptTrade'))).toBe(true);

    const safeText = preflightJobCode('const s = `bot.tradeWith("bob") and while (true) {}`; return s;');
    expect(safeText.errors).toEqual([]);
  });

  test('detects optional chaining on blocked PvP/trade API calls', () => {
    const optObj = preflightJobCode('await bot?.attackPlayer("x");');
    expect(optObj.errors.some(e => e.includes('bot?.attackPlayer'))).toBe(true);

    const optCall = preflightJobCode('await sdk?.sendTradeRequest?.("x");');
    expect(optCall.errors.some(e => e.includes('sdk?.sendTradeRequest'))).toBe(true);
  });

  test('detects command injection in chat including template literals without false positives on normal text', () => {
    expect(preflightJobCode('await sdk.sendSay(`::pickup 995`);').errors).toHaveLength(1);
    expect(preflightJobCode('await sdk.sendSay(`hello ${"world"}`);').errors).toEqual([]);
  });

  test('validateJobCode allows args and helpers bindings and rejects syntax, brace-escape, and preflight errors', () => {
    const ok = validateJobCode('const p = helpers.SAFE_DESTINATIONS[args.place]; return p;');
    expect(ok.errors).toEqual([]);

    expect(() => validateJobCode('return 1; }', { preflight: false })).toThrow(/Invalid job code/);
    expect(() => validateJobCode('await bot?.trade("x");')).toThrow(/Blocked PvP\/trade/);
    expect(() => validateJobCode('await bot.trade("x");', { preflight: false })).not.toThrow();
  });
});
