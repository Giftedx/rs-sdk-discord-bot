import { describe, expect, test } from 'bun:test';
import { preflightJobCode, validateJobCode } from './preflight';

// Job code in the style the agent writes: `depth` nested infinite loops, each with its own deadline check at its
// end (so the exit check reads every loop to the bottom), filled with awaits, comparisons, ternaries, arrow
// callbacks and inner bounded loops up to about `chars` characters, most of them in the innermost loop.
function nestedLoopJob(depth: number, chars: number): string {
  const step = [
    '{',
    'const inv = await bot.getInventory();',
    "const target = inv.length < 28 ? 'trees' : 'bank';",
    'if (inv.length < 28 && hp > 5) { await bot.chopTree(); } else { await bot.walkTo(3200, 3200); }',
    'const near = trees.filter(t => t.distance < 10).sort((a, b) => a.distance - b.distance);',
    'for (let i = 0; i < near.length; i++) { if (near[i].reachable) { await bot.interact(near[i]); break; } }',
    'log(`state ${inv.length} ${target}`);',
    '}',
  ].join('\n');
  const head = (d: number) => `const deadline${d} = Date.now() + ${60_000 * (d + 1)};\n${d % 2 === 0 ? 'while (true)' : 'for (;;)'} {\n${step}\n`;
  const tail = (d: number) => `${step}\nif (Date.now() > deadline${d}) break;\n}\n`;
  const heads = Array.from({ length: depth }, (_, d) => head(d)).join('');
  const tails = Array.from({ length: depth }, (_, d) => tail(depth - 1 - d)).join('');
  const fill = Math.max(0, Math.floor((chars - heads.length - tails.length) / (step.length + 1)));
  return `${heads}${Array(fill).fill(step).join('\n')}\n${tails}`;
}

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

  test('a labelled break to the infinite loop and a break after a ternary with a call both count as loop exits', () => {
    expect(preflightJobCode('outer: while (true) { for (const t of ts) { if (t) break outer; } await bot.wait(600); }').errors).toEqual([]);
    expect(preflightJobCode('outer: for (;;) { for (let i = 0; i < 3; i++) { if (x) break outer; } }').errors).toEqual([]);
    expect(preflightJobCode('outer: do { switch (x) { case 1: break outer; } } while (true);').errors).toEqual([]);
    expect(preflightJobCode('a: b: while (true) { for (const t of ts) { if (t) break a; } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const t = ok ? pick() : null; break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const t = ok ? pick() : null; return t; }').errors).toEqual([]);

    // Breaks that leave only an inner loop or block, continue, and exits inside nested functions still fail.
    expect(preflightJobCode('outer: while (true) { inner: for (const t of ts) { if (t) break inner; } }').errors).toHaveLength(1);
    expect(preflightJobCode('outer: while (true) { blk: { break blk; } }').errors).toHaveLength(1);
    expect(preflightJobCode('outer: while (true) { for (const t of ts) { if (t) continue outer; } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { for (const t of ts) { if (t) break; } }').errors).toHaveLength(1);
    // A break to the label of a sibling loop is a syntax error: the transpile step of validateJobCode refuses it
    // before preflight runs (preflight takes a label from outside the loop as an enclosing one).
    expect(() => validateJobCode('outer: while (true) { if (await bot.chopTree()) break; }\nother: for (;;) { break outer; }', { preflight: false }))
      .toThrow(/no containing label/);
    expect(preflightJobCode('while (true) { const t = ok ? pick() : null; await bot.chopTree(t); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function inner(): void { return; } inner(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const g = ok ? function (): void { return; } : null; g(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = ok ? { m(): void { return; } } : null; o.m(); }').errors).toHaveLength(1);
  });

  test('a break to the label of an enclosing loop or block leaves an inner infinite loop, a break to a label inside it does not', () => {
    expect(preflightJobCode('outer: while (true) { while (true) { if (x) break outer; } }').errors).toEqual([]);
    expect(preflightJobCode('outer: for (;;) { do { if (x) break outer; } while (true); }').errors).toEqual([]);
    expect(preflightJobCode('outer: do { while (true) { if (x) break outer; } } while (true);').errors).toEqual([]);
    expect(preflightJobCode('outer: for (const a of as) { while (true) { if (x) break outer; } }').errors).toEqual([]);
    expect(preflightJobCode('blk: { while (true) { if (x) break blk; } }').errors).toEqual([]);
    expect(preflightJobCode('outer: while (true) { while (true) { inner: for (const t of ts) { if (t) break inner; } if (x) break outer; } }').errors).toEqual([]);

    // A label declared inside the infinite loop, in any statement position or a do-while body, still names an inner statement.
    expect(preflightJobCode('while (true) { a: b: for (const t of ts) { if (t) break a; } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { lbl: if (x) { break lbl; } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { lbl: switch (x) { case 1: break lbl; } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { lbl: try { break lbl; } finally {} }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { x = y\nlbl: { break lbl; } }').errors).toHaveLength(1);
    expect(preflightJobCode('do { inner: for (const t of ts) { if (t) break inner; } } while (true);').errors).toHaveLength(1);
    expect(preflightJobCode('do { for (const t of ts) { if (t) break; } } while (true);').errors).toHaveLength(1);
    expect(preflightJobCode('outer: while (true) { while (true) { items.forEach(() => { break outer; }); } }').errors).toHaveLength(1);
  });

  test('a continue to the label of an enclosing loop leaves an inner infinite loop, a continue to its own or an inner label does not', () => {
    expect(preflightJobCode('outer: for (const a of as) { while (true) { if (x) continue outer; } }').errors).toEqual([]);
    expect(preflightJobCode('outer: for (const a of as) { for (;;) { for (const t of ts) { if (t) continue outer; } } }').errors).toEqual([]);
    expect(preflightJobCode('outer: for (;;) { while (true) { if (x) continue outer; } if (y) break; }').errors).toEqual([]);
    expect(preflightJobCode('outer: for (const a of as) { do { if (x) continue outer; } while (true); }').errors).toEqual([]);

    // The loop's own label (also in a label chain or on a do-while) and labels declared inside it do not leave it.
    expect(preflightJobCode('outer: while (true) { for (const t of ts) { if (t) continue outer; } }').errors).toHaveLength(1);
    expect(preflightJobCode('a: b: while (true) { for (const t of ts) { if (t) continue a; } }').errors).toHaveLength(1);
    expect(preflightJobCode('outer: do { for (const t of ts) { if (t) continue outer; } } while (true);').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { inner: for (const t of ts) { for (const u of t) { continue inner; } } }').errors).toHaveLength(1);
    expect(preflightJobCode('outer: for (const a of as) { while (true) { items.forEach(() => { continue outer; }); } }').errors).toHaveLength(1);
  });

  test('an object-type return annotation does not hide the function body that follows it', () => {
    // A return inside a nested function body never leaves the infinite loop.
    expect(preflightJobCode('while (true) { function f(): { a: number } { return { a: 1 }; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): { a: { b: number } }[] { return []; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): { a: number } | null { return null; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { async function f(): Promise<{ a: number }> { return { a: 1 }; } await f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { m(): { a: number } { return { a: 1 }; } }; o.m(); }').errors).toHaveLength(1);

    // Real exits around such a function still count.
    expect(preflightJobCode('while (true) { function f(): { a: number } { return { a: 1 }; } if (f().a) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case f(): { y(); } return; } }').errors).toEqual([]);
  });

  test('a return annotation with parentheses or a function type does not hide the function body that follows it', () => {
    // A return inside a nested function body never leaves the infinite loop.
    expect(preflightJobCode('while (true) { function f(): (A | B) { return 1; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): Array<(x: number) => void> { return []; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): (x: number) => void { return; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): (x: number) => { a: number } { return { a: 1 }; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { async function f(): Promise<(A | B)[]> { return []; } await f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { m(): (A | B) { return 1; } }; o.m(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { m(): (x: number) => void { return; } }; o.m(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const h = async (): (x: number) => void => { return; }; await h(); }').errors).toHaveLength(1);

    // Real exits around such a function, and arrow functions with a return annotation, still count.
    expect(preflightJobCode('while (true) { function f(): (A | B) { return 1; } if (f()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { function f(): Array<(x: number) => void> { return []; } if (f().length) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const g = async (): (A | B) => { return a; }; if (await g()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const g = async (x): number => x; if (await g(1)) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const g = async (): (A | B) => ({ a: 1 })\nbreak }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const t = ok ? pick() : (a | b); break; }').errors).toEqual([]);
  });

  test('a parenthesised type after extends in a return annotation does not hide the function body that follows it', () => {
    // A return inside a nested function body never leaves the infinite loop.
    expect(preflightJobCode('while (true) { function f(): T extends (A) ? B : C { return 1; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): T extends (A | B) ? C : D { return 1; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f(): <T extends (A | B)>(x: T) => T { return null; } f(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const h = async (): T extends (A) ? B : C => { return; }; await h(); }').errors).toHaveLength(1);

    // Real exits around such a function, and a class that extends a parenthesised expression, still count.
    expect(preflightJobCode('while (true) { function f(): T extends (A) ? B : C { return 1; } if (f()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const h = async (): T extends (A) ? B : C => { return; }; if (await h()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { class K extends (B) { m() { return 1; } } if (new K().m()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { class K extends (B) {} break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case f(): class K extends (B) {} return; } }').errors).toEqual([]);
  });

  test('the ? of a conditional or optional type in a method return annotation is no ternary, so the method body stays hidden', () => {
    // A return inside a nested method body never leaves the infinite loop.
    expect(preflightJobCode('while (true) { const o = { m(): T extends (A) ? B : C { return 1; } }; o.m(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { m(): T extends A ? B : C { return 1; } }; o.m(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { m(): T extends A ? B : C { return 1; } } new C().m(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { m(): [number, string?] { return 1; }, n(): void { return; } }; o.n(); }').errors).toHaveLength(1);

    // Real exits around such a method, and ternaries after it, still count.
    expect(preflightJobCode('while (true) { const o = { m(): T extends A ? B : C { return 1; } }; if (o.m()) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const o = { m(): T extends A ? B : C { return 1; } }; const v = ok ? o.m() : null; break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const v = ok ? pick() : null; const o = { m(): A { return 1; } }; if (v) break; }').errors).toEqual([]);
  });

  test('a name between the ? and the : of a conditional return type declares no label, so a break to the enclosing label of that name still leaves the infinite loop', () => {
    // `? B :` in the return annotation reads like the label declaration `B:` inside the loop.
    expect(preflightJobCode('B: for (const a of as) { while (true) { function f(): T extends A ? B : { x: 1 } { return null; } if (y) break B; } }').errors).toEqual([]);
    // A real label B declared inside the infinite loop still names an inner statement.
    expect(preflightJobCode('while (true) { function f(): T extends A ? B : { x: 1 } { return null; } B: for (const t of ts) { if (t) break B; } }').errors).toHaveLength(1);
  });

  test('a call in a case label is no function, so the exits in that case body still count', () => {
    expect(preflightJobCode('outer: while (true) { switch (x) { case f(): { break outer; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case f(): { a(); } { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case f(): return; } }').errors).toEqual([]);

    // A break that leaves only the switch, a continue to the loop's own label, and an exit inside a nested function still fail.
    expect(preflightJobCode('while (true) { switch (x) { case f(): { break; } } }').errors).toHaveLength(1);
    expect(preflightJobCode('outer: while (true) { switch (x) { case f(): { continue outer; } } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case f(): { items.forEach(() => { return; }); } } }').errors).toHaveLength(1);
  });

  test('a call after await, an operator or a ternary in a case label is no function either, so the exits in that case body still count', () => {
    expect(preflightJobCode('while (true) { switch (x) { case await f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case a + f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case await f(): return; } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case ok ? f() : g(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('outer: while (true) { switch (x) { case !f(): { break outer; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case await f(): case a + g(): { return; } } }').errors).toEqual([]);

    // A break that leaves only the switch, a continue to the loop's own label, and an exit inside a nested function still fail.
    expect(preflightJobCode('while (true) { switch (x) { case await f(): { break; } } }').errors).toHaveLength(1);
    expect(preflightJobCode('outer: while (true) { switch (x) { case a + f(): { continue outer; } } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case await f(): { items.forEach(() => { return; }); } } }').errors).toHaveLength(1);
    // A function or method written inside a case label, and a method named `case`, keep their return type and body.
    expect(preflightJobCode('while (true) { switch (x) { case function (): void { return; }: y(); } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case { m(): void { return; } }.m(): y(); } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { case(): void { return; } } new C().case(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { case(): void { return; } }; o.case(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case 1: y = o.case; function g(): void { return; } } }').errors).toHaveLength(1);
  });

  test('a private name #case or an optional tuple element earlier in a switch leaves no case label open, so a later generator body stays hidden', () => {
    // A named generator's return type is not exempt as a `function` parameter list is, so a label left open would expose its body.
    expect(preflightJobCode('while (true) { switch (x) { case 1: let t: [A, B?] = v\n case 2: function* g(): Iterator<number> { return; } g() } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case 1: type T = [A, B?]\n case 2: function* g(): Iterator<number> { return; } g() } }').errors).toHaveLength(1);
    expect(preflightJobCode('class K { #case = 0; async run() { while (true) { switch (x) { case 1: this.#case++; function* g(): Iterator<number> { return; } g(); } } } }').errors).toHaveLength(1);

    // A real case label after them still ends at its own colon, so the exits in its case body count.
    expect(preflightJobCode('while (true) { switch (x) { case 1: let t: [A, B?] = v\n case await f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('class K { #case = 0; async run() { while (true) { switch (x) { case 1: this.#case++; case await f(): { return; } } } } }').errors).toEqual([]);
  });

  test('a named generator keeps its return type in or after a case label, so its body stays hidden', () => {
    expect(preflightJobCode('while (true) { switch (x) { case function* g(): Iterator<number> { return; }.name: g(); } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case async function* g(): AsyncIterator<number> { return; }.name: g(); } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case x as [A, B?]: function* g(): Iterator<number> { return; } g(); } }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case x satisfies [A, B?]: function *g(): Iterator<number> { return; } g(); } }').errors).toHaveLength(1);

    // A call in a case label is still no generator, and the exits after a generator still count.
    expect(preflightJobCode('while (true) { switch (x) { case x * f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case function* g(): Iterator<number> { return; }.name: { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { function* g(): Iterator<number> { yield 1; } if (g().next().done) break; }').errors).toEqual([]);
  });

  test('a property named case inside a case label opens no second label, so the label still ends at its own colon', () => {
    // The first `:` after `o.case` belongs to the ternary; read as a label end, the `:` after `f()` would become a return type.
    expect(preflightJobCode('while (true) { switch (x) { case ok ? o.case : f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case ok ? o.case : f(): return; } }').errors).toEqual([]);

    // A continue to the loop's own label in that case body still fails.
    expect(preflightJobCode('outer: while (true) { switch (x) { case ok ? o.case : f(): { continue outer; } } }').errors).toHaveLength(1);
  });

  test('a case label still open when its switch closes ends there, so a method body after the switch stays hidden', () => {
    // The `?` of the optional tuple element keeps this label open past its colon until the switch brace closes.
    expect(preflightJobCode('while (true) { switch (x) { case x as [A, B?]: y(); } const o = { m(): void { return; } }; o.m(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { switch (x) { case x as [A, B?]: y(); } class C { m(): void { return; } } new C().m(); }').errors).toHaveLength(1);

    // A real exit after such a method still counts.
    expect(preflightJobCode('while (true) { switch (x) { case x as [A, B?]: y(); } const o = { m(): void { return; } }; if (o.m()) break; }').errors).toEqual([]);
  });

  test('a type-parameter list before the parameters keeps the body of a generic function or method hidden', () => {
    // A return inside a nested generic function or method body never leaves the infinite loop.
    expect(preflightJobCode('while (true) { function f<T>(x: T): T { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<T>(x: T) { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { async function f<T>(x: T): Promise<T> { return x; } await f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { m<T>(x: T): T { return x; } }; o.m(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { m<T>(x: T) { return x; } } new C().m(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<T extends (A | B), U = { a: T }>(x: T): U { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function* g<T>(x: T): Iterator<T> { return; } g(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const g = function <T>(x: T): T { return x; }; g(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const g = function* <T>(x: T): Iterator<T> { return; }; g(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<F extends () => void>(g: F): void { return; } f(h); }').errors).toHaveLength(1);
    // A type-parameter list may span lines.
    expect(preflightJobCode('while (true) { function f<\n  T,\n  U\n>(x: T): U { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<T\n  extends A\n  | B>(x: T): T { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<const T, K extends keyof\n  T = keyof T>(x: K): K { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<T extends { a: number }\n>(x: T): T { return x; } f(1); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { function f<F extends (x: unknown) => x is A>(g: F): void { return; } f(h); }').errors).toHaveLength(1);

    // Real exits around such a function, a generic call, and comparisons before a parenthesised expression still count.
    expect(preflightJobCode('while (true) { function f<T>(x: T): T { return x; } if (f(1)) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const v = a < b > (c); if (v) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const r = f<T>(x); if (r) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const v = i < n && m > (k); if (v) break; }').errors).toEqual([]);
    // A `<` and a later `>` in other statements or blocks are no type-parameter list, so the exits between them still count.
    expect(preflightJobCode('while (true) { x = a < b; if (c) break; y = d > (e); }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { for (const t of ts) { x = a < b } if (c > (d)) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { x = a < b\nif (c) break\ny = d > e }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case f<T>(y): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const g = async <T>(x: T): Promise<T> => x; if (await g(1)) break; }').errors).toEqual([]);
  });

  test('a comparison and a later > before a paren in statements split by newlines are no type list, so the exits between them still count', () => {
    // Without semicolons a newline ends the statement, so the `<` and the `>` sit in different statements or blocks.
    expect(preflightJobCode('while (true) { x = a < b\nif (c) break\ny = d > (e) }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { x = a < b\nif (c) { break }\ny = d > (e) }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { x = a < b\nif (c) f()\nelse break\ny = d > (e) }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { x = a < b\n{ break }\ny = d > (e) }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const low = hp < 10\nif (low) break\nconst far = dist > (range + 1)\nawait bot.wait(1) }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (v) {\ncase 1: x = a < b\ncase f > (g):\n{ return }\n} }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const v = a < b\nconst w = c > (d)\n{ break } }').errors).toEqual([]);

    // A hidden `?` would turn the ternary's `:` into a return type that hides the break after it.
    expect(preflightJobCode('while (true) { const low = hp < 10\nconst flee = low ? hp > (max / 2) : true\nbreak }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const low = hp < Math.max(a, b)\nconst flee = low ? hp > (max / 2) : true\nbreak }').errors).toEqual([]);
    expect(preflightJobCode("while (true) { const low = name < ''\nconst flee = low ? hp > (max / 2) : true\nbreak }").errors).toEqual([]);
    expect(preflightJobCode('while (true) { const low = hp < max--\nconst flee = low ? hp > (max / 2) : true\nbreak }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const low = hp < max!\nconst flee = low ? hp > (max / 2) : true\nbreak }').errors).toEqual([]);
    // A block statement after the `<` ends that statement too, even when no keyword follows it.
    expect(preflightJobCode('while (true) { x = a < b\n{ f() }\n[y] = ok ? c > (d) : e\nbreak }').errors).toEqual([]);

    // A variable spelled like a type modifier (`unique symbol`) does not let a statement keyword into the list.
    expect(preflightJobCode('while (true) { const fresh = seen < unique\nreturn (fresh) > (limit) }').errors).toEqual([]);
  });

  test('D-212: the look-ahead for a type-parameter list stops after a bounded span, so many comparisons stay linear', () => {
    // Each `<` once scanned to the end of the job: 8000 of them took about 7 s, synchronously in the bot process.
    const many = `while (true) {\nx = ${Array(8000).fill('a < b').join(', ')}\nbreak }`;
    const started = performance.now();
    expect(preflightJobCode(many).errors).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1500);

    // A list longer than the bound falls back to the reading without the skip: its body is no longer hidden.
    const params = Array.from({ length: 120 }, (_, i) => `T${i}`).join(', ');
    expect(preflightJobCode(`while (true) { function f<${params}>(x: T0): T0 { return x; } f(1); }`).errors).toEqual([]);
    expect(preflightJobCode('while (true) { function f<T0, T1, T2>(x: T0): T0 { return x; } f(1); }').errors).toHaveLength(1);
  });

  test('D-272: a property named do (x.do, x?.do) before a block is no do keyword, so a break in that block hides no exit-free loop after it', () => {
    // ASI ends `x.do` as a statement; the block after it is a plain block, and the while (true) after that has no exit.
    for (const recv of ['x.do', 'x?.do', 'x . do']) {
      const code = `for (const t of ts) { ${recv}\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }`;
      expect({ recv, errors: preflightJobCode(code).errors.length }).toEqual({ recv, errors: 1 });
    }
    // The keyword itself still opens a do-while whose body holds the exit.
    expect(preflightJobCode('do { if (done) break; } while (true)').errors).toEqual([]);
    expect(preflightJobCode('x.y; do\n{ if (done) break; }\nwhile (true)').errors).toEqual([]);
    // D-301: a dot after a number is read as a property access too, even where it ends a decimal literal (`1.`) and
    // ASI makes the do after it the keyword. That refuses such a do-while (fail closed). Reading the dot as part of
    // the number needs a lexer: the one-character look-back of D-279 let `1e+5.` and `x\u{41}1.` through.
    expect(preflightJobCode('let n = 1.\ndo { if (await bot.chopTree()) break; } while (true)').errors).toHaveLength(1);
    // After an identifier, a fraction, a hex literal or an exponent, the dot is a property access, so do is still a name.
    for (const recv of ['x1.do', '1.5.do', '0x1F.do', '1e5.do']) {
      const code = `for (const t of ts) { ${recv}\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }`;
      expect(() => validateJobCode(code, { preflight: false })).not.toThrow();
      expect({ recv, errors: preflightJobCode(code).errors.length }).toEqual({ recv, errors: 1 });
    }
    // A run of digits that starts with 0 is a legacy octal literal, which takes no fraction: the transpiler reads
    // `01.` as `1 .do`, so the do after it is a name and the block's break hides the exit-free while (true) after it.
    // It reads `018.` the same way, so a digit 8 or 9 in the run does not make the dot part of the number.
    for (const lit of ['01', '00', '07', '018']) {
      const code = `for (const t of ts) { let n = ${lit}.\ndo\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }`;
      expect(() => validateJobCode(code, { preflight: false })).not.toThrow();
      expect({ lit, errors: preflightJobCode(code).errors.length }).toEqual({ lit, errors: 1 });
    }
    // A lone 0 too (fail closed, as for `1.`).
    expect(preflightJobCode('for (const t of ts) { let n = 0.\ndo\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }').errors).toHaveLength(1);
    // A signed exponent is part of a complete number: the transpiler reads `1e+5.do` as `1e5 .do`.
    for (const lit of ['1e+5', '1e-5', '.5e-1']) {
      const code = `for (const t of ts) { let n = ${lit}.\ndo\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }`;
      expect(() => validateJobCode(code, { preflight: false })).not.toThrow();
      expect({ lit, errors: preflightJobCode(code).errors.length }).toEqual({ lit, errors: 1 });
    }
    // D-295: an identifier can end in digits after a `\u{...}` escape (`x\u{41}1` is xA1) or a non-ASCII letter, so a
    // dot after those digits is a property access and the do after it is a name.
    for (const recv of ['x\\u{41}1', 'x\\u00411', '\u00e91']) {
      const code = `const xA1 = {}; const \u00e91 = {};\nfor (const t of ts) { ${recv}.\ndo\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }`;
      expect(() => validateJobCode(code, { preflight: false })).not.toThrow();
      expect({ recv, errors: preflightJobCode(code).errors.length }).toEqual({ recv, errors: 1 });
    }
    // D-302: a non-ASCII letter or a \u{...} escape before `do` makes it the end of a name (\u00e9do, \u03b1do, \u{41}do),
    // not the keyword, so the block after it is a plain block and the while (true) after that has no exit.
    // D-308: an escape may have any number of leading zeros (`\u{0000041}`), and `#do` is a private name.
    for (const name of ['\u00e9do', '\u03b1do', '\\u{41}do', 'x\\u{41}do', 'x\\u{0000041}do', '\\u{00000000041}do']) {
      const code = `let \u00e9do = 1, \u03b1do = 2, Ado = 3, xAdo = 4;\nfor (const t of ts) { ${name}\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }`;
      expect(() => validateJobCode(code, { preflight: false })).not.toThrow();
      expect({ name, errors: preflightJobCode(code).errors.length }).toEqual({ name, errors: 1 });
    }
    for (const recv of ['this.#do', 'o?.#do']) {
      const code = `class C { #do = 1; m(ts: any[], o: C) { for (const t of ts) { ${recv}\n{ if (t) break; }\nwhile (true) { bot.chopTree(); } } } }`;
      expect(() => validateJobCode(code, { preflight: false })).not.toThrow();
      expect({ recv, errors: preflightJobCode(code).errors.length }).toEqual({ recv, errors: 1 });
    }
    // A `}` that closes a block, not an escape, still leaves `do` as the keyword.
    expect(validateJobCode('if (a) {}do { if (await bot.chopTree()) break; } while (true)').errors).toEqual([]);
  });

  test('D-271: the await/return look-back of the unawaited-call warning reads back only over white space, so many statements without semicolons stay linear', () => {
    // A regex over the whole job before each `bot.` line cost the number of lines times the job length:
    // 24 000 such lines (1.4 MB) took about 4.6 s, synchronously in the bot process.
    const many = ('a'.repeat(40) + '\nbot.getEquipment()\n').repeat(24_000);
    const started = performance.now();
    expect(preflightJobCode(many).errors).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1500);
    // The same warnings as before: a bot call right after await or return on the line above is awaited or returned.
    const warn = (code: string) => preflightJobCode(code).warnings;
    expect(warn('const x = await\nbot.chopTree()')).toEqual([]);
    expect(warn('return\nbot.chopTree()')).toEqual([]);
    expect(warn('x = await   \n\nbot.chopTree()')).toEqual([]);
    expect(warn('xawait\nbot.chopTree()')).toEqual(['bot.chopTree() returns a Promise and appears unawaited.']);
    expect(warn('_return\nbot.chopTree()')).toEqual(['bot.chopTree() returns a Promise and appears unawaited.']);
    expect(warn('foo()\nbot.chopTree()')).toEqual(['bot.chopTree() returns a Promise and appears unawaited.']);
    // As with the old \b, a $ before the word is a boundary.
    expect(warn('$await\nbot.chopTree()')).toEqual([]);
  });

  test('the :: client-command check of private messages reads the job once, so dm( text in a string literal and deeply nested dm calls stay linear', () => {
    // Each `dm(` was read again from there: one inside a string literal read on to the end of the job, and each call
    // of a nest read to its own closing paren, synchronously in the bot process. A saved script holds at most 40 000
    // characters, but run_code takes a job of any length.
    const jobs: Record<string, string> = {
      'dm( in a string literal, 39 KB': `const s = "${'dm('.repeat(13_000)}";\nawait bot.chopTree();`,
      'dm( in a string literal, 120 KB': `const s = "${'dm('.repeat(40_000)}";\nawait bot.chopTree();`,
      'nested dm calls, 40 KB': `await sdk.${'dm('.repeat(9_999)}x${')'.repeat(9_999)};`,
      'nested dm calls around a long argument, 118 KB': `await sdk.${'dm('.repeat(9_999)}[${'1, '.repeat(26_000)}]${')'.repeat(9_999)};`,
    };
    expect(jobs['dm( in a string literal, 39 KB']!.length).toBe(39_035);
    expect(jobs['nested dm calls, 40 KB']!.length).toBe(40_008);
    const slow: string[] = [];
    for (const [name, code] of Object.entries(jobs)) {
      const started = performance.now();
      expect(validateJobCode(code).errors).toEqual([]);
      const ms = performance.now() - started;
      if (ms >= 1500) slow.push(`${name}: ${Math.round(ms)} ms`);
    }
    expect(slow).toEqual([]);

    // Real calls are still read: nested, inside a template substitution, and after dm( text in a string literal.
    const injected = [
      "await sdk.dm(t, await sdk.dm(u, '::bank'));",
      "await sdk.dm(await sdk.dm(u, 'hi'), '::bank');",
      "const s = `${await sdk.dm(t, '::bank')}`;",
      'const s = `a ${`b ${await sdk.dm(t, "::bank")}`} c`;',
      'const s = "dm("; await sdk.dm(t, \'::bank\');',
      "const s = `dm(`; await bot['dm'](t, ' ::bank');",
      // A quote inside a regex literal is no string, so the second argument after it is still read.
      "await sdk.dm(/\"/.source, '::bank');",
    ];
    for (const code of injected) expect({ code, errors: preflightJobCode(code).errors.length }).toEqual({ code, errors: 1 });
    // The text of a string literal or template is no call, even when it reads like one.
    const text = [
      'const s = "dm(x, \'::y\')"; return s;',
      "const s = `dm(${x}, '::y')`; return s;",
      "const s = 'sendPrivateMessage(a, \"::b\")'; return s;",
    ];
    for (const code of text) expect({ code, errors: preflightJobCode(code).errors }).toEqual({ code, errors: [] });
  });

  test('D-315: the unawaited-call scan tries a run of blank lines once, so 80 000 of them stay linear', () => {
    // Each newline of a run was a start for the statement regex, whose \s* then read the rest of the run:
    // 80 000 blank lines took about 2 s, synchronously in the bot process.
    for (const nl of ['\n', '\r\n']) {
      const job = `x()${nl.repeat(80_000)}await bot.chopTree()${nl.repeat(80_000)}`;
      const started = performance.now();
      expect(preflightJobCode(job)).toEqual({ errors: [], warnings: [] });
      expect(performance.now() - started).toBeLessThan(1500);
    }
    // The same warnings as before around blank lines, after ; and after { as well as at the start.
    const warn = (code: string) => preflightJobCode(code).warnings;
    const chop = ['bot.chopTree() returns a Promise and appears unawaited.'];
    expect(warn('x()\n\n\n   bot.chopTree()')).toEqual(chop);
    expect(warn('x();\n\n  bot.chopTree()')).toEqual(chop);
    expect(warn('{\n\n bot.chopTree() }')).toEqual(chop);
    expect(warn('\n\nbot.chopTree()')).toEqual(chop);
    expect(warn('const a = await\n\n\nbot.chopTree()')).toEqual([]);
    expect(warn('f(\n\n bot.chopTree())')).toEqual([]);
  });

  test('the exit check of deeply nested infinite loops stops at its read budget and fails closed with one error, while a long job with six nested loops passes', () => {
    // Each infinite loop's body was read again for an exit: 3600 nested `for(;;)` (32 KB) took about 3 s,
    // synchronously in the bot process.
    const deep = 'for(;;){'.repeat(3600) + 'return;' + '}'.repeat(3600);
    const started = performance.now();
    const { errors } = preflightJobCode(deep);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('flatten or simplify the nested loops');

    const job = nestedLoopJob(6, 40_000);
    expect(job.length).toBeGreaterThan(39_000);
    expect(job.length).toBeLessThanOrEqual(40_000);
    expect(validateJobCode(job).errors).toEqual([]);
  });

  test('the label-chain and type-list look-aheads count against the loop-exit read budget, so a long label chain or many comparisons in nested loops fail closed with one error', () => {
    // Every word of a label chain read the rest of the chain again: 12 000 labels in one loop took 5-10 s,
    // synchronously in the bot process. Each `<` after a word reads up to 512 characters ahead, again at every
    // nesting level, so the cost grows with depth times comparisons (40 nested loops around 38 KB of comparisons
    // took about 6 s); five nested loops around 5000 comparisons already read past the budget.
    const inputs = [
      'while (true) {' + 'a:'.repeat(12_000) + '{}' + 'return; }',
      'while (true) {'.repeat(5) + 'a < b, '.repeat(5_000) + 'return;' + '}'.repeat(5),
    ];
    for (const code of inputs) {
      const started = performance.now();
      const { errors } = preflightJobCode(code);
      expect(performance.now() - started).toBeLessThan(1500);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('flatten or simplify the nested loops');
    }
  });

  test('the look-back for a do before each while after a block reads only the white space before that block, so many sibling loops in one job stay linear', () => {
    // Each `while` after a `}` matched a regex against the whole job before its block: the cost grew with the
    // number of loops times the job length, outside the loop-exit read budget. 8000 sibling loops after blocks
    // full of the letter d (352 000 characters) took about 4.7 s, synchronously in the bot process.
    const inputs = [
      '{}while(true){break}'.repeat(4000),
      '{dddddddddddddddddddddddd}while(true){break}'.repeat(8000),
    ];
    expect(inputs[0]!.length).toBe(80_000);
    for (const code of inputs) {
      const started = performance.now();
      const { errors } = preflightJobCode(code);
      expect(performance.now() - started).toBeLessThan(1500);
      expect(errors).toEqual([]);
    }
  });

  test('a while after a block starts a do-while only when the word do, after any white space or comments, ends right before that block', () => {
    // [job code, infinite-loop errors]. Most rows put the only exit on one side of the `}`, so reading the loop from
    // the wrong place flips the result. Every row gives the same result as the regex look-back it replaced.
    const rows: Array<[string, number]> = [
      ['do{if(x)break}while(true)', 0],
      ['do  \n { if (x) break; }\n while (true);', 0],
      ['do\t\r\n  { if (x) break; } while (true)', 0],
      ['do /* c */ { if (x) break; } while (true)', 0],
      ['do // c\n{ if (x) break; } while (true)', 0],
      ['x = 1;do { if (x) break; } while (true)', 0],
      ['if (a) {}do { if (x) break; } while (true)', 0],
      ['do { if (a) { b(); } if (x) break; } while (true)', 0],
      ['do { do { if (x) break; } while (true); if (y) break; } while (true)', 0],
      ['do { await bot.chopTree(); } while (true)', 1],
      ['undo {} while(true)', 1],
      ['undo { if (x) break; } while (true) {}', 1],
      ['_do { if (x) break; } while (true) {}', 1],
      ['dodo { if (x) break; } while (true) {}', 1],
      ['do1 { if (x) break; } while (true) {}', 1],
      ['const s = "do"; { if (x) break; } while (true) {}', 1],
      ['$do {} while (true)', 1],
      ['x.do {} while (true)', 1],
      ['if (a) { b(); }\nwhile (true) { if (x) break; }', 0],
      ['if (a) { if (x) break; }\nwhile (true) { b(); }', 1],
      ['if (a) {} else { if (x) break; } while (true) {}', 1],
      ['{ if (x) break; } while (true) {}', 1],
    ];
    for (const [code, count] of rows) {
      const { errors } = preflightJobCode(code);
      expect({ code, errors: errors.length }).toEqual({ code, errors: count });
      for (const e of errors) expect(e).toContain('must include a deadline');
    }
  });

  test('a $ before do makes one identifier, so the block after it is no do-while body and the while (true) after that block needs its own exit', () => {
    // The regex look-back read `$do` as the keyword (`\b` holds between `$` and `d`), so a break in that block hid
    // an infinite loop with no exit, and an exit in the loop's own body went unseen.
    expect(() => validateJobCode('for (const t of ts) { $do\n{ if (t) break; }\nwhile (true) { await bot.chopTree(); } }'))
      .toThrow(/must include a deadline/);
    expect(validateJobCode('const $do = 1;\n$do\n{}\nwhile (true) { if (await bot.chopTree()) break; }').errors).toEqual([]);
  });

  test('the ? of an optional class method is no ternary, so the method body stays hidden', () => {
    // A return inside a nested optional method body never leaves the infinite loop, and later members keep their return types.
    expect(preflightJobCode('while (true) { class C { m?(): void { return; } } new C().m?.(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { m?() { return; } n(): void { return; } } new C().n(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { static m?(): void { return; } } C.m?.(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { async m?(): Promise<void> { return; } } await new C().m?.(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { class C { m?<T>(x: T): T { return x; } } new C().m?.(1); }').errors).toHaveLength(1);

    // Ternaries with a parenthesised branch, in a block, a field initializer or a case label, still end where they did.
    expect(preflightJobCode('while (true) { const v = ok ? f() : g(); if (v) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const v = ok ? (a) : b; if (v) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { ok ? (a()) : b(); if (x) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { class C { x = ok ? (a) : b; m(): void { return; } } if (new C().x) break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (x) { case ok ? (a) : f(): { return; } } }').errors).toEqual([]);
  });

  test('the word class as a key or property name opens no class body, so a ternary in a later case label still ends where it did', () => {
    expect(preflightJobCode('while (true) { const o = { class: 1 }; switch (x) { case ok ? (a) : f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { const k = o.class\nswitch (x) { case ok ? (a) : f(): { return; } } }').errors).toEqual([]);
    expect(preflightJobCode('class K { #class = 0; async run() { while (true) { this.#class++\nswitch (x) { case ok ? (a) : f(): { return; } } } } }').errors).toEqual([]);
    expect(preflightJobCode('while (true) { switch (f({ class: 1 })) { case ok ? (a) : g(): { return; } } }').errors).toEqual([]);

    // A real class after such a key still has optional methods.
    expect(preflightJobCode('while (true) { const o = { class: 1 }; class C { m?(): void { return; } } new C(); }').errors).toHaveLength(1);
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

  test('warns on unawaited async sdk/helpers calls, .current anti-pattern, unknown helpers, and runs extraCheck', () => {
    const sdkUnawaited = preflightJobCode('sdk.sendWalk(3200, 3200);\nsdk.waitForTicks(2);\nsdk.scanNearbyLocs(10);\nsdk.scanGroundItems(10);');
    expect(sdkUnawaited.warnings).toEqual([
      'sdk.sendWalk() returns a Promise and appears unawaited.',
      'sdk.waitForTicks() returns a Promise and appears unawaited.',
      'sdk.scanNearbyLocs() returns a Promise and appears unawaited.',
      'sdk.scanGroundItems() returns a Promise and appears unawaited.',
    ]);

    const helperUnawaited = preflightJobCode('helpers.safeWalkTo(bot, sdk, "lumbridge");\nif (helpers.isAlive(sdk) && !helpers.shouldWrapUp()) { return helpers.ok("done"); }');
    expect(helperUnawaited.warnings).toEqual(['helpers.safeWalkTo() returns a Promise and appears unawaited.']);

    const curWarn = preflightJobCode('const h = player.hp.current + skill?.current; return h;');
    expect(curWarn.warnings.some(w => w.includes('.current'))).toBe(true);

    const unknownHelper = preflightJobCode('const x = helpers.doesNotExist(); return helpers.nearestBank(sdk);');
    expect(unknownHelper.warnings).toEqual(['helpers.doesNotExist is not an exported helper.']);

    const withExtra = validateJobCode('return helpers.formatPlace(3222, 3218);', {
      extraCheck: code => (code.includes('formatPlace') ? ['custom advisory'] : []),
    });
    expect(withExtra.warnings).toEqual(['custom advisory']);
  });
});

describe('own-deadline warning', () => {
  const warns = (code: string) => preflightJobCode(code).warnings.filter(w => w.includes('builds its own deadline'));

  test('warns on Date.now() + minutes without helpers.timeLeftMs/shouldWrapUp, and names the shouldWrapUp loop', () => {
    expect(warns('const end = Date.now() + (args?.minutes || 13) * 60 * 1000;\nwhile (Date.now() < end) { await bot.chopTree(); }')).toHaveLength(1);
    expect(warns('const end = Date.now() + 14 * 60000;\nwhile (Date.now() < end) { await bot.chopTree(); }')).toHaveLength(1);
    expect(warns('const end = Date.now()+args.mins*60_000;\nwhile (Date.now() < end) { await bot.chopTree(); }')[0]).toContain('while (!helpers.shouldWrapUp(90_000))');
  });

  test('stays quiet when the code also checks the job time limit, or the deadline is not minutes-based', () => {
    expect(warns('const end = Date.now() + args.minutes * 60_000;\nwhile (Date.now() < end && !helpers.shouldWrapUp()) { await bot.chopTree(); }')).toEqual([]);
    expect(warns('const end = Date.now() + args.minutes * 60_000;\nwhile (helpers.timeLeftMs() > 90_000 && Date.now() < end) { await bot.chopTree(); }')).toEqual([]);
    expect(warns('const deadline = Date.now() + MAX_MS;\nwhile (Date.now() < deadline) { await bot.chopTree(); }')).toEqual([]);
    expect(warns('// const end = Date.now() + args.minutes * 60000;\nreturn 1;')).toEqual([]);
  });
});

describe('M4 & M5 regression tests', () => {
  test('M4: skips literal spans for COMMAND_CHAT_SAY_RE while still blocking real calls', () => {
    expect(preflightJobCode('const note = "bot.say(\'::bank\')"; return note;').errors).toEqual([]);
    expect(preflightJobCode('const note = `sdk.sendSay(\'::bank\')`; return note;').errors).toEqual([]);
    expect(preflightJobCode("bot.say('::bank');").errors).toHaveLength(1);
    expect(preflightJobCode("const msg = 'ok'; bot.say('::noclip');").errors).toHaveLength(1);
  });

  test('M4: rejects property access and object-key syntax as loop exits in hasLoopExit', () => {
    expect(preflightJobCode('while (true) { obj.return(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { obj.throw(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { this.#return(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { this.#break(); }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { const o = { return: 1, throw: 2, break: 3, continue: 4 }; }').errors).toHaveLength(1);
    expect(preflightJobCode('while (true) { obj?.return(); }').errors).toHaveLength(1);
  });

  test('M4: extractLoopScope continues across catch/finally/while after } and else after ;', () => {
    expect(preflightJobCode('while (true) try { work(); } catch { return; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) try { work(); } finally { break; }').errors).toEqual([]);
    expect(preflightJobCode('while (true) do { break; } while (false);').errors).toEqual([]);
    expect(preflightJobCode('while (true) if (a) x(); else return;').errors).toEqual([]);
  });

  test('M5: dynamically detects all async helpers for unawaited-Promise warnings', () => {
    const res = preflightJobCode([
      'helpers.crossTollGate(bot, sdk);',
      'helpers.questDialogue(sdk, { npc: "Cook", choices: [] });',
      'helpers.exitVarrockGate(sdk);',
      'helpers.crossGuardedGate(sdk, { x: 3264, z: 3405 });',
      'helpers.walkExact(sdk, { x: 3200, z: 3200 });',
      'helpers.lootNearby(bot, sdk, { waitTicks: 2 });',
    ].join('\n'));
    expect(res.warnings).toEqual([
      'helpers.crossTollGate() returns a Promise and appears unawaited.',
      'helpers.questDialogue() returns a Promise and appears unawaited.',
      'helpers.exitVarrockGate() returns a Promise and appears unawaited.',
      'helpers.crossGuardedGate() returns a Promise and appears unawaited.',
      'helpers.walkExact() returns a Promise and appears unawaited.',
      'helpers.lootNearby() returns a Promise and appears unawaited.',
    ]);
    expect(res.errors).toEqual([]);
  });

  test('a loop body without braces and semicolon ends at the next statement on a new line', () => {
    const loop = (body: string) => preflightJobCode(`while (true) {\n${body}\n  await sdk.waitForTicks(1)\n}`).errors;
    expect(loop('  for (const i of items) await bot.dropItem(i)\n  if (done) break')).toEqual([]);
    expect(loop('  for (const i of items)\n    await bot.dropItem(i)\n  if (done) return 1')).toEqual([]);
    for (const inner of [
      '  for (const i of items)\n    if (i.x)\n      break',
      '  for (const i of items)\n    break',
      '  for (const i of items) if (i.x) f(i)\n  else\n  break',
      '  for (const i of items)\n    for (const j of i)\n      if (j) break',
    ]) expect(loop(inner).length).toBe(1);
  });
});
