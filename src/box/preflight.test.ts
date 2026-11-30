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

  test('F-010: blocks non-call property references on blocked bot/sdk methods', () => {
    expect(preflightJobCode('await bot.tradeWith.call(bot, "bob");').errors.some(e => e.includes('bot.tradeWith'))).toBe(true);
    expect(preflightJobCode('await (bot.tradeWith)("bob");').errors.some(e => e.includes('bot.tradeWith'))).toBe(true);
    expect(preflightJobCode('const f = bot.tradeWith; return f;').errors.some(e => e.includes('bot.tradeWith'))).toBe(true);
    expect(preflightJobCode('const g = sdk?.sendSpellOnTarget; return g;').errors.some(e => e.includes('sdk?.sendSpellOnTarget'))).toBe(true);
    expect(preflightJobCode('const h = bot["attackPlayer"]; return h;').errors.some(e => e.includes('attackPlayer'))).toBe(true);

    // Non-blocked prefix methods and string literals are still allowed.
    expect(preflightJobCode('const ok = await bot.tradeHelper(); const s = "bot.tradeWith"; return ok + s;').errors).toEqual([]);
  });

  test('F-010: avoids unawaited-call warnings for multiline calls inside (/[/await/return while keeping real warnings', () => {
    const promiseAll = preflightJobCode('await Promise.all([\n  bot.walkTo(3222, 3218),\n  bot.chopTree(),\n]);');
    expect(promiseAll.warnings).toEqual([]);

    const parenAwait = preflightJobCode('await (\n  bot.walkTo(3222, 3218)\n);');
    expect(parenAwait.warnings).toEqual([]);

    const newlineAfterAwait = preflightJobCode('await\n  bot.walkTo(3222, 3218);');
    expect(newlineAfterAwait.warnings).toEqual([]);

    const newlineAfterReturn = preflightJobCode('return\n  bot.walkTo(3222, 3218);');
    expect(newlineAfterReturn.warnings).toEqual([]);

    // Unawaited calls inside blocks (even nested inside Promise.all) or on statement lines still warn.
    const nestedUnawaited = preflightJobCode(
      'await Promise.all([\n  bot.walkTo(3222, 3218),\n  (async () => {\n    await bot.mineRock()\n    bot.chopTree()\n  })(),\n]);',
    );
    expect(nestedUnawaited.warnings).toEqual(['bot.chopTree() returns a Promise and appears unawaited.']);

    const topLevelUnawaited = preflightJobCode('await bot.chopTree();\nbot.walkTo(3222, 3218);');
    expect(topLevelUnawaited.warnings).toEqual(['bot.walkTo() returns a Promise and appears unawaited.']);
  });

  test('F-007: scopes infinite-loop exit check to each loop header/body', () => {
    expect(preflightJobCode('const timeout = 1; while (true) {}').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { await bot.chopTree(); } return;').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { break; } while (true) {}').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { if (Date.now() > deadline) break; }').errors).toEqual([]);
  });

  test('F-019: catches non-null/parenthesized receivers, bracket say/dm command injection, and nested false-positive loop exits', () => {
    // Non-null assertion and parenthesized receiver bypasses.
    expect(preflightJobCode('await bot!.attackPlayer("x");').errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode('await (bot).attackPlayer("x");').errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode('await (bot!).attackPlayer("x");').errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode('await ((bot))!.attackPlayer("x");').errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode("await bot!['attackPlayer']('x');").errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode("await (bot)['attackPlayer']('x');").errors.some(e => e.includes('attackPlayer'))).toBe(true);
    expect(preflightJobCode('await sdk!.sendAcceptTrade();').errors.some(e => e.includes('sendAcceptTrade'))).toBe(true);
    expect(preflightJobCode('await (sdk).sendTradeRequest("x");').errors.some(e => e.includes('sendTradeRequest'))).toBe(true);
    expect(preflightJobCode("await (sdk)!['sendSpellOnTarget'](p, 1152);").errors.some(e => e.includes('sendSpellOnTarget'))).toBe(true);

    // Bracket-indexed say / dm command injection.
    expect(preflightJobCode("await bot['say']('::bank');").errors).toHaveLength(1);
    expect(preflightJobCode('await sdk["sendSay"]?.(" ::pickup 995");').errors).toHaveLength(1);
    expect(preflightJobCode("await (bot)['say']('::noclip');").errors).toHaveLength(1);
    expect(preflightJobCode("await bot!.say('::bank');").errors).toHaveLength(1);
    expect(preflightJobCode("await bot['dm'](target, '::tele 3222 3218');").errors).toHaveLength(1);
    expect(preflightJobCode("await sdk['sendPrivateMessage']('a,b', '::bank');").errors).toHaveLength(1);

    // Nested false-positive loop exits must still fail.
    expect(preflightJobCode('while (true) { const timeout = 1; }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const deadline = Date.now() + 1000; }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const f = () => { return 1; }; f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { items.forEach(() => { return; }); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function inner(): void { return; } inner(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { for (let i = 0; i < 3; i++) { break; } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case 1: break; } }').errors).toHaveLength(1);

    // Valid code remains allowed.
    expect(preflightJobCode('while (true) { const f = () => { return 1; }; if (f()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { for (const x of arr) { if (x) break; } return; }').errors).toEqual([]);
    expect(preflightJobCode("await bot['say']('hello ::friend'); await bot['dm'](target, 'hello');").errors).toEqual([]);
    expect(preflightJobCode('const ok = helpers.safe(bot).attack(); return ok;').errors).toEqual([]);
  });
});
