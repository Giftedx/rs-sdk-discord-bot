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

  test('F-011: blocks sendSpellOnTarget and bracket access to blocked bot/sdk methods without false positives in strings', () => {
    expect(preflightJobCode('await sdk.sendSpellOnTarget(p, 1152);').errors.some(e => e.includes('sendSpellOnTarget'))).toBe(true);
    expect(preflightJobCode("await bot['tradeWith']('bob');").errors.some(e => e.includes("bot['tradeWith']"))).toBe(true);
    expect(preflightJobCode('await bot["attackPlayer"]("x");').errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode('await bot[`castSpellOnPlayer`]("x", 1);').errors.some(e => e.includes('castSpellOnPlayer'))).toBe(true);
    expect(preflightJobCode("await bot?.['trade']?.('bob');").errors.some(e => e.includes('trade'))).toBe(true);
    expect(preflightJobCode("await sdk['sendSpellOnPlayer'](1, 1152);").errors.some(e => e.includes('sendSpellOnPlayer'))).toBe(true);
    expect(preflightJobCode('await sdk?.["sendSpellOnTarget"](p, 1152);').errors.some(e => e.includes('sendSpellOnTarget'))).toBe(true);
    expect(preflightJobCode('const msg = "bot[\'tradeWith\'](\'bob\')"; const t = `sdk[\'sendSpellOnTarget\'](p, 1)`; return msg + t;').errors).toEqual([]);
  });

  test('F-011: catches while(1), do-while(true), for(;true;) without breaking loops with exit conditions', () => {
    expect(preflightJobCode('while (1) { await bot.chopTree(); }').errors).toHaveLength(1);
    expect(preflightJobCode('do { await bot.chopTree(); } while (true);').errors).toHaveLength(1);
    expect(preflightJobCode('for (;true;) { await bot.chopTree(); }').errors).toHaveLength(1);
    expect(preflightJobCode('for (let i = 0; ; i++) { await bot.chopTree(); }').errors).toHaveLength(1);

    expect(preflightJobCode('do { if (await bot.chopTree()) break; } while (true);').errors).toEqual([]);
    expect(preflightJobCode('while (1) { if (Date.now() > end) return; }').errors).toEqual([]);
    expect(preflightJobCode('for (;true;) { if (timeout) throw new Error("stop"); }').errors).toEqual([]);
    expect(preflightJobCode('for (let i = 0; i < 10; i++) { await bot.chopTree(); }').errors).toEqual([]);
  });

  test('F-011: catches "::" command injection in PM second arg even when first arg contains commas', () => {
    expect(preflightJobCode('await sdk.dm(pickTarget(a, b), "::pickup 995");').errors).toHaveLength(1);
    expect(preflightJobCode("await sdk.sendPrivateMessage('a,b', '::noclip');").errors).toHaveLength(1);
    expect(preflightJobCode('await sdk.dm(`${a}, ${b}`, `::tele 3222 3218`);').errors).toHaveLength(1);

    expect(preflightJobCode('await sdk.dm(pickTarget(a, b), "hello ::friend");').errors).toEqual([]);
    expect(preflightJobCode('await sdk.dm("::alice", "hello");').errors).toEqual([]);
  });
});
