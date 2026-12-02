// Facts that the documents state about the code, checked against the code. Each test reads a
// document as text and takes the fact from the code: through an import where src/README.md allows
// one from src/deploy/ (src/shared/ only), else from the source text of the file that defines it.
// A change on either side that makes a document untrue fails here.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WAKE_KINDS } from '../shared/runtime';
import * as sanitize from '../shared/sanitize';

const ROOT = resolve(import.meta.dir, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

/** The text from the heading line that starts with `heading` to the next heading of the same or a higher level. */
function section(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(heading));
  if (start < 0) return '';
  const level = heading.match(/^#+/)![0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i]!.match(/^(#+) /);
    if (m && m[1]!.length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

/**
 * The link anchors of the headings of a Markdown text, outside its code blocks, as GitHub makes them:
 * lower case, without punctuation other than '-' and '_', each space a '-', and '-1', '-2', ... after
 * a repeated one.
 */
function headingAnchors(text: string): string[] {
  let prose = '';
  let at = 0;
  for (const b of codeBlocks(text)) { prose += text.slice(at, b.start); at = b.end; }
  prose += text.slice(at);
  const seen = new Map<string, number>();
  return [...prose.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm)].map((m) => {
    const base = m[1]!.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  });
}

/** The line (a Markdown paragraph or list item) that contains `needle`. */
function lineWith(text: string, needle: string): string {
  return text.split('\n').find((l) => l.includes(needle)) ?? '';
}

interface CodeBlock { body: string; start: number; end: number }

/** The fenced code blocks of a Markdown text, dedented, in order. */
function codeBlocks(text: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  const re = /^([ \t]*)```[\w-]*[ \t]*\n([\s\S]*?)^\1```[ \t]*$/gm;
  for (const m of text.matchAll(re)) {
    const indent = m[1]!.length;
    const body = m[2]!.split('\n').map((l) => l.slice(Math.min(indent, l.length - l.trimStart().length))).join('\n');
    out.push({ body, start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

/**
 * The shell commands of a code block, one per entry: continuation lines joined, comments dropped,
 * and each `for v in a b; do ... done` loop written out once per item with $v replaced.
 */
function commands(body: string): string[] {
  const lines = body.replace(/\\\n\s*/g, ' ').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const loop = lines[i]!.match(/^for (\w+) in (.+?); do$/);
    if (!loop) { out.push(lines[i]!); continue; }
    const inner: string[] = [];
    for (i++; i < lines.length && lines[i] !== 'done'; i++) inner.push(lines[i]!);
    const v = loop[1]!;
    for (const item of loop[2]!.split(/\s+/)) {
      for (const l of inner) out.push(l.replaceAll(`\${${v}}`, item).replaceAll(`$${v}`, item));
    }
  }
  return out;
}

/** `X="${X:-default}"` lines of a shell script. */
function shellDefaults(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of src.matchAll(/^([A-Z_]+)="\$\{\1:-([^}]*)\}"$/gm)) out[m[1]!] = m[2]!;
  return out;
}

interface RootInstall { dest: string; mode: string; src: string }

/**
 * Root installs streamed from the operator's clone, in the form of docs/deploy-server.md:
 * ssh ... 'sudo tee DEST.new >/dev/null && sudo chmod MODE DEST.new && sudo mv -f DEST.new DEST' < SRC
 */
function rootInstalls(text: string): RootInstall[] {
  return codeBlocks(text).flatMap((b) => blockInstalls(b.body));
}

/** The root installs of one code block, as rootInstalls reads them. */
function blockInstalls(body: string): RootInstall[] {
  const re = /sudo tee (\S+)\.new >\/dev\/null && sudo chmod (\d{3}) \1\.new && sudo mv -f \1\.new \1["'] < "?([^"\s]+)"?$/;
  return commands(body).flatMap((c) => {
    const m = c.match(re);
    return m ? [{ dest: m[1]!, mode: m[2]!, src: m[3]! }] : [];
  });
}

/** The entries of the MIGRATIONS array of src/orchestrator/db.ts, from its source text. */
function migrations(src: string): string[] {
  const at = src.indexOf('const MIGRATIONS');
  let i = src.indexOf('[', src.indexOf('=', at)) + 1;
  const out: string[] = [];
  while (i > 0 && i < src.length) {
    const c = src[i]!;
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); continue; }
    if (c === '`' || c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      out.push(src.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (c === ']') break;
    i++;
  }
  return out;
}

/** The source text of the top-level function `name`, with all white space removed. */
function functionSource(src: string, name: string): string {
  const at = src.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\b`, 'm'));
  return at < 0 ? '' : src.slice(at, src.indexOf('\n}', at)).replace(/\s+/g, '');
}

/**
 * The pkill command of boxKillCommand in src/box/job-runner.ts, read from its returned array: `runAs`
 * is the last three arguments before pkill (['-u', 'opts.boxUser', '--'] when sudo runs it as the box
 * user), and `args` those after the signal (['-u', 'opts.boxUser'] for every process of that user).
 */
function boxKill(src: string): { runAs: string[]; args: string[] } {
  const body = functionSource(src, 'boxKillCommand');
  const list = body.slice(body.lastIndexOf('return[') + 'return['.length, body.lastIndexOf(']'));
  const tokens = list.split(',').filter((a) => a !== '').map((a) => a.replace(/^(['"])(.*)\1$/, '$2'));
  const at = tokens.findIndex((a) => /\bpkill['"]?$/.test(a));
  if (at < 0) return { runAs: tokens, args: [] };
  return { runAs: tokens.slice(Math.max(0, at - 3), at), args: tokens.slice(at + 1).filter((a) => !/^`-\$\{\w+\}`$|^-(?:TERM|KILL)$/.test(a)) };
}

const deployServer = read('docs/deploy-server.md');
const design = read('docs/design.md');
const security = read('docs/security.md');
const running = read('docs/running-the-bot.md');
const deployCheck = read('scripts/server-deploy-check.sh');
const checkDefaults = shellDefaults(deployCheck);

describe('design.md and the agent loop', () => {
  test('section 6 lists exactly the wake kinds of the code', () => {
    const s6 = section(design, '## 6. The agent loop');
    const list = s6.slice(s6.indexOf('The orchestrator queues a wake only for one of these'));
    const named = [...list.split('\n\n')[1]!.matchAll(/^- [^\n]*?\(`([a-z_]+)`\)/gm)].map((m) => m[1]);
    expect(named.sort()).toEqual([...WAKE_KINDS].sort());
  });

  test('section 8 and security.md name the link neutralisation by a function that src/shared/sanitize.ts exports', () => {
    const names = [...`${section(design, '## 8. Discord behaviour')}\n${security}`.matchAll(/`([a-z]\w*Links)`/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(0);
    for (const n of new Set(names)) expect({ n, exported: typeof (sanitize as Record<string, unknown>)[n] }).toEqual({ n, exported: 'function' });
  });

  test('the status card names both Discord permissions that finding and pinning the card need, and how far back it looks', () => {
    const code = read('src/discord/status-card.ts');
    expect(code).toContain('fetchPinned');
    const recent = code.match(/export const RECENT_CARD_LOOKUP = (\d+);/)![1]!;
    const card = lineWith(section(design, '## 8. Discord behaviour'), '**Status card.**');
    const invite = lineWith(running, 'create an invite URL');
    for (const l of [card, invite]) {
      expect(l).toContain('Read Message History');
      expect(l).toContain('Pin Messages');
      expect(l).toContain(`newest ${recent} messages`);
    }
  });

  test('section 8 says that both card lookups need the card header and the Status button, and both docs that a card found unpinned gets one pin per start', () => {
    const src = read('src/discord/status-card.ts');
    // One check for the pinned and for the newest messages: the header at the start and the Status button.
    const isCard = functionSource(src, 'isCard');
    expect(isCard).toContain('startsWith(CARD_HEADER)');
    expect(isCard).toContain('buttonIds.includes(STATUS_ID)');
    expect(src.replace(/\s+/g, ' ').match(/\.find\(isCard\)/g)?.length).toBe(2);
    // A card found among the newest messages is marked for one pin after its next edit.
    expect(src).toMatch(/\bpinAdopted = true\b/);
    const card = lineWith(section(design, '## 8. Discord behaviour'), '**Status card.**');
    const invite = lineWith(running, 'create an invite URL');
    for (const [where, l, words] of [['design.md', card, ['card header', '**Status** button', 'once per start']], ['running-the-bot.md', invite, ['once per start']]] as const) {
      for (const w of words) expect({ where, w, named: l.includes(w) }).toEqual({ where, w, named: true });
    }
  });

  test('the glossary, section 8, running-the-bot.md and the README call the status card normally pinned, since a card whose pin failed is reused', () => {
    // A card that is not among the pinned messages is looked for among the newest messages.
    expect(read('src/discord/status-card.ts')).toMatch(/\bfetchRecent\(\)/);
    const entry = read('GLOSSARY.md').match(/^\*\*Status card\*\*:\n(.+)$/m)![1]!;
    const card = lineWith(section(design, '## 8. Discord behaviour'), '**Status card.**');
    const output = lineWith(section(running, '### Output channels and status card'), '**Status card.**');
    const buttons = lineWith(read('README.md'), '**Slash commands and buttons.**');
    for (const [where, text] of [['GLOSSARY.md', entry], ['design.md', card], ['running-the-bot.md', output], ['README.md', buttons]] as const) {
      expect({ where, normally: text.includes('normally pinned'), single: /\b(?:single|one) pinned\b/i.test(text) }).toEqual({ where, normally: true, single: false });
    }
    // Every other README line that calls the card pinned, except the alt text that describes the illustration.
    for (const l of read('README.md').split('\n').filter((x) => !x.trimStart().startsWith('<img ') && /\bpinned status card\b/i.test(x))) {
      expect({ l, normally: /\bnormally pinned status card\b/i.test(l) }).toEqual({ l, normally: true });
    }
  });

  test('the state tap dates only the first state message after each sdk_connected by the gateway clock', () => {
    // The branch of the proxy for an sdk_connected from the gateway marks the next state message.
    const proxy = read('src/gamelink/proxy.ts').replace(/\s+/g, ' ');
    const at = proxy.indexOf("msg.type === 'sdk_connected'");
    expect(at).toBeGreaterThanOrEqual(0);
    const connected = proxy.slice(at);
    // The return of the branch. Without it, a slice to -1 or to a later return would read other branches.
    const end = connected.indexOf('return;');
    expect(end).toBeGreaterThanOrEqual(0);
    const branch = connected.slice(0, end);
    expect(branch.match(/\bmsg\.type === /g)?.length).toBe(1);
    expect(branch).toMatch(/\breplayNext = true\b/);
    const tap = lineWith(section(design, '### 5.2 Gamelink'), 'This copy is the state tap.');
    expect(tap).toContain('first state message after each `sdk_connected`');
  });

  test('the state tap gives the cases without a replay as examples, among them a game tab that connects and a gateway with no state yet', () => {
    // The pinned gateway replays its last state message after the sdk_connected of a handshake only
    // when it holds one, and sends sdk_connected with no replay each time a game tab connects.
    const gateway = read('vendor/rs-sdk/server/gateway/gateway.ts').replace(/\s+/g, ' ');
    expect(gateway).toMatch(/if \(botSession\?\.lastState\) \{ this\.sendToSDK\(session, \{ type: 'sdk_state'/);
    const tabConnects = gateway.slice(gateway.indexOf('completeBotConnection(ws'), gateway.indexOf('async handleBotMessage('));
    expect(tabConnects).toContain("type: 'sdk_connected'");
    expect(tabConnects).not.toContain('sdk_state');
    const tap = lineWith(section(design, '### 5.2 Gamelink'), 'This copy is the state tap.');
    const noReplay = tap.slice(tap.indexOf('When no replay comes'));
    for (const words of ['for example', 'a game tab connects', 'holds no state message']) expect({ words, named: noReplay.includes(words) }).toEqual({ words, named: true });
  });
});

describe('the glossary', () => {
  test('no entry uses a word that it tells writers to avoid', () => {
    const glossary = read('GLOSSARY.md');
    const entries = [...glossary.matchAll(/^\*\*(.+)\*\*:\n(.+)\n_Avoid_: (.+)$/gm)];
    expect(entries.map((m) => m[1])).toContain('Wake');
    // Every entry with an _Avoid_ list, so that a differently laid out entry is not skipped.
    expect(entries.length).toBe(glossary.match(/^_Avoid_: /gm)!.length);
    for (const [, term, text, avoid] of entries) {
      for (const word of avoid!.split(/,\s*/)) expect({ term, word, used: new RegExp(`\\b${word}\\b`, 'i').test(text!) }).toEqual({ term, word, used: false });
    }
  });

  test('the drawn card entry does not say that no part of a drawn card comes from the game canvas, since the receipt card can hold a frame', () => {
    // The instruction_receipt card of the card tab puts the frame it is given into its drawing.
    const renderer = read('src/cards/renderer.ts');
    const from = renderer.indexOf('instruction_receipt: function(c, d, icons, frame)');
    expect(from).toBeGreaterThanOrEqual(0);
    const to = renderer.indexOf('\n    },', from);
    expect(to).toBeGreaterThan(from);
    expect(renderer.slice(from, to)).toMatch(/\bif \(frame\) \{[^}]*\bimg\(frame\b/);
    const entry = read('GLOSSARY.md').match(/^\*\*Drawn card\*\*:\n(.+)$/m)![1]!;
    expect({ never: /\bnever\b/i.test(entry), receipt: /\binstruction receipt\b/i.test(entry) }).toEqual({ never: false, receipt: true });
  });
});

describe('security.md and the system prompt', () => {
  test('the untrusted-input paragraph names exactly the data tags that the system prompt marks', () => {
    const rules = read('src/agent/prompt.ts').match(/const dataTrustRules = `([^`]*)`/)![1]!;
    const fromCode = new Set([...rules.matchAll(/<([a-z_]+)>/g)].map((m) => m[1]));
    const paragraph = lineWith(security, 'A player in the game can try to direct the AI');
    const fromDoc = new Set([...paragraph.matchAll(/`<([a-z_]+)>`/g)].map((m) => m[1]));
    expect([...fromDoc].sort()).toEqual([...fromCode].sort());
  });

  test('wrapXmlData escapes every disguised closing tag that the paragraph names', () => {
    const sentence = lineWith(security, '`wrapXmlData`');
    const examples = [...sentence.matchAll(/`([^`]+)`/g)].map((m) => m[1]!).filter((s) => s.startsWith('<') && s.includes('/'));
    expect(examples.length).toBeGreaterThan(1);
    for (const ex of examples) {
      // `<U+200B/tag>` and `</ta<U+00AD>g>` write an invisible code point by its number.
      const real = ex.replace(/<U\+([0-9A-F]{4,6})>|U\+([0-9A-F]{4,6})/g, (_, a?: string, b?: string) => String.fromCodePoint(parseInt(a ?? b!, 16)));
      const wrapped = sanitize.wrapXmlData('tag', `a ${real} b`);
      const inner = wrapped.slice('<tag>\n'.length, -'\n</tag>'.length);
      const visible = inner.replace(/[\s\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').toLowerCase();
      expect({ ex, closes: visible.includes('</tag') }).toEqual({ ex, closes: false });
    }
  });

  test('the trusted vendor/rs-sdk bullet names each part of the submodule that the code runs or gives the AI', () => {
    const bullet = lineWith(section(security, '## Trust boundary'), 'The pinned `vendor/rs-sdk` submodule is trusted input');
    expect(bullet.length).toBeGreaterThan(0);
    const named = ['sdk/runner.ts', 'sdk/formatter.ts', 'sdk/types.ts', 'learnings/', 'wiki/', 'sdk/API.md'];
    for (const part of named) {
      expect(bullet).toContain(`\`${part}\``);
      expect(existsSync(join(ROOT, 'vendor', 'rs-sdk', part))).toBe(true);
    }
    // Where the code runs or reads them: a job, the orchestrator, the knowledge pack and the API sheet.
    expect(read('src/box/job-runner.ts')).toContain("'vendor', 'rs-sdk', 'sdk', 'runner.ts'");
    expect(read('src/agent/knowledge.ts')).toContain("'vendor', 'rs-sdk', 'learnings'");
    expect(read('src/agent/knowledge.ts')).toContain("'wiki'");
    expect(read('src/bot/main.ts')).toContain("'vendor', 'rs-sdk', 'sdk', 'API.md'");
    // Every module of the submodule that production code imports as a value runs in the orchestrator.
    const walk = (dir: string): string[] => readdirSync(join(ROOT, dir)).flatMap((n) => {
      const rel = `${dir}/${n}`;
      return statSync(join(ROOT, rel)).isDirectory() ? walk(rel) : rel.endsWith('.ts') && !rel.endsWith('.test.ts') ? [rel] : [];
    });
    const imported = new Set<string>();
    for (const f of walk('src')) {
      for (const m of read(f).matchAll(/^import\s+(?!type\b)[^;]*?from\s+'(?:\.\.\/)+vendor\/rs-sdk\/([^']+)'/gm)) imported.add(m[1]!);
    }
    expect(imported.size).toBeGreaterThan(0);
    for (const mod of imported) expect(bullet).toContain(`\`${mod}.ts\``);
  });
});

describe('security.md and the proxy', () => {
  test('the gateway handshake timeout of the proxy is the one that security.md gives', () => {
    const ms = Number(read('src/gamelink/proxy.ts').match(/const UPSTREAM_HANDSHAKE_TIMEOUT_MS = ([\d_]+);/)![1]!.replace(/_/g, ''));
    expect(lineWith(security, '`upstreamHandshakeTimeoutMs`')).toContain(`within ${ms / 1000} s (\`upstreamHandshakeTimeoutMs\``);
  });
});

describe('the stored data of the bot', () => {
  const db = read('src/orchestrator/db.ts');
  const steps = migrations(db);

  test('each schema version that the docs name is the migration that adds the column named beside it, and the newest is SCHEMA_VERSION', () => {
    expect(db).toContain('export const SCHEMA_VERSION = MIGRATIONS.length;');
    expect(steps.length).toBeGreaterThan(9);
    const named: number[] = [];
    for (const rel of ['README.md', 'docs/design.md', 'docs/running-the-bot.md', 'docs/security.md', 'docs/deploy-server.md']) {
      const text = read(rel);
      for (const m of text.matchAll(/schema version (\d+)/gi)) {
        const n = Number(m[1]);
        const near = [...text.slice(Math.max(0, m.index! - 160), m.index! + 160).matchAll(/`(\w+)\.(\w+)`/g)];
        expect({ rel, n, column: near.length > 0 }).toEqual({ rel, n, column: true });
        const [, table, column] = near.sort((a, b) => Math.abs(a.index! - 160) - Math.abs(b.index! - 160))[0]!;
        const step = steps[n - 1] ?? '';
        expect({ rel, n, adds: step.includes(table!) && step.includes(column!) }).toEqual({ rel, n, adds: true });
        named.push(n);
      }
    }
    expect(named.length).toBeGreaterThan(0);
    expect(Math.max(...named)).toBe(steps.length);
  });

  test('running-the-bot.md quotes the refusal of a newer schema as the code words it', () => {
    const template = db.match(/`(The database schema version \$\{[^}]+\} is newer than this program \(\$\{[^}]+\}\)\.)`/)![1]!;
    const pattern = template.replace(/[.*+?^()|[\]\\]/g, '\\$&').replace(/\$\\\{[^}]+\\\}|\$\{[^}]+\}/g, '<[a-z]+>');
    expect(lineWith(running, '**Schema upgrades.**')).toMatch(new RegExp(`\`${pattern}\``));
  });

  test('the retention table counts the instruction and the outcome of an instruction_done event as the code cuts them', () => {
    // The caps are the last number in the value of each field of the instruction_done event.
    const receipt = read('src/bot/receipt.ts').replace(/\s+/g, ' ');
    const from = receipt.slice(receipt.indexOf("kind: 'instruction_done'"));
    const event = from.slice(0, from.indexOf('}'));
    const cap = (field: string) => event.match(new RegExp(`\\b${field}: (.*?)(?:, \\w+: |$)`))?.[1]?.match(/(\d+)\D*$/)?.[1];
    const [instruction, outcome] = [cap('instruction'), cap('outcome')];
    expect({ instruction, outcome }).toEqual({ instruction: expect.stringMatching(/^\d+$/), outcome: expect.stringMatching(/^\d+$/) });
    const row = lineWith(section(security, '## Stored Discord data and retention'), '`instruction_done`');
    expect(row).toContain(`${instruction} characters of the cleaned instruction`);
    expect(row).toContain(`${outcome} characters`);
    expect(row).toContain('outcome');
  });

  test('the retention table says that a fired timer note moves into an instructions row', () => {
    // fireTimer deletes the timer and inserts an instructions row whose wake column gets 'timer'.
    const at = db.indexOf('fireTimer(');
    const fire = db.slice(at, db.indexOf('})()', at)).replace(/\\'/g, "'").replace(/\s+/g, ' ');
    expect(fire).toContain('DELETE FROM timers');
    const insert = fire.match(/INSERT INTO instructions ?\(([^)]*)\) ?VALUES ?\(([^)]*)\)/)!;
    const [columns, values] = [insert[1]!, insert[2]!].map((l) => l.split(',').map((s) => s.trim()));
    expect(values!.length).toBe(columns!.length);
    expect(values![columns!.indexOf('wake')]).toBe("'timer'");
    const row = lineWith(section(security, '## Stored Discord data and retention'), '`timers.note`');
    expect(row).toContain('`instructions`');
    expect(row).toContain('`timer`');
  });

  test('the erasure steps say how to get sqlite3, which the bootstrap does not install', () => {
    const pkgs = read('scripts/server-bootstrap.sh').match(/local pkgs=\(([^)]*)\)/)![1]!.split(/\s+/);
    expect(pkgs).not.toContain('sqlite3');
    expect(section(security, '## Stored Discord data and retention')).toContain('apt install sqlite3');
  });

  test('the docs say that only backups made with sqlite3 .backup keep freed pages', () => {
    const backup = read('scripts/server-backup.sh');
    expect(backup).toContain('how="sqlite3 .backup"');
    expect(backup).toContain('how="VACUUM INTO (bun:sqlite)"');
    const remnants = [lineWith(security, 'keep those remnants'), lineWith(running, 'remnants')];
    for (const l of remnants) {
      expect(l).toContain('`sqlite3 .backup`');
      expect(l).toContain('`VACUUM INTO`');
    }
  });
});

describe('the pinned rs-sdk commit', () => {
  test('THIRD_PARTY_NOTICES.md, design.md, development.md and the knowledge pages name the commit that is checked out', () => {
    const pin = read('THIRD_PARTY_NOTICES.md').match(/Pinned commit: `([0-9a-f]{40})`/)![1]!;
    const short: [string, string | undefined][] = [
      ['docs/design.md', section(design, '## 4.').match(/at commit `([0-9a-f]{7,40})`/)?.[1]],
      ['docs/development.md', read('docs/development.md').match(/pinned at commit `([0-9a-f]{7,40})`/)?.[1]],
    ];
    for (const n of readdirSync(join(ROOT, 'knowledge')).filter((f) => f.endsWith('.md'))) {
      for (const m of read(`knowledge/${n}`).matchAll(/vendor\/rs-sdk at ([0-9a-f]{7,40})/g)) short.push([`knowledge/${n}`, m[1]]);
    }
    for (const [rel, sha] of short) expect({ rel, pin: sha !== undefined && pin.startsWith(sha) }).toEqual({ rel, pin: true });
    // The checked-out submodule, when git metadata is there (a source archive has none). This reads the
    // HEAD file of vendor/rs-sdk, not the gitlink that the superproject records, so that the test only
    // reads files and spawns no git process, also on the Windows job of CI. After pulling a pin bump,
    // run `git submodule update` before the tests: until then the checkout still holds the old commit
    // and this check fails even though the docs are right.
    const dotGit = join(ROOT, 'vendor', 'rs-sdk', '.git');
    if (!existsSync(dotGit)) return;
    const gitDir = statSync(dotGit).isDirectory() ? dotGit : resolve(join(ROOT, 'vendor', 'rs-sdk'), readFileSync(dotGit, 'utf8').replace(/^gitdir:\s*/, '').trim());
    const head = existsSync(join(gitDir, 'HEAD')) ? readFileSync(join(gitDir, 'HEAD'), 'utf8').trim() : '';
    if (/^[0-9a-f]{40}$/.test(head)) expect(head).toBe(pin);
  });
});

describe('deploy-server.md and the deploy scripts', () => {
  const installs = rootInstalls(deployServer);
  const SYSTEMD_DIR = checkDefaults.SYSTEMD_DIR!;
  const SBIN_DIR = checkDefaults.SBIN_DIR!;

  /** The installed path that server-deploy-check.sh compares with each file of the checkout. */
  function comparedPath(src: string): string | null {
    for (const m of deployCheck.matchAll(/^(?:compare_sha|check_optional_dropin) "[^"]+" "\$(\w+)\/([^"]+)" "\$APP_DIR\/([^"]+)"$/gm)) {
      if (m[3] === src) return `${checkDefaults[m[1]!]}/${m[2]}`;
    }
    const unit = src.match(/^deploy\/systemd\/((?:rs-|rsbox-|rsgame-)[^/]*\.(?:service|timer|socket))$/);
    return unit ? `${SYSTEMD_DIR}/${unit[1]}` : null;
  }

  test('root installs nothing from the checkout that rsbot can write', () => {
    for (const b of codeBlocks(deployServer)) {
      for (const c of commands(b.body)) {
        expect({ c, fromCheckout: /\b(?:cp|install)\b(?:\s+-\S+)*(?:\s+-[a-z]\s+\S+)*\s+\/opt\/rs-discord-bot\//.test(c) }).toEqual({ c, fromCheckout: false });
      }
    }
  });

  test('root moves, copies or changes nothing in secrets/ or secrets/ itself, where rsbot can plant a symlink', () => {
    // rsbot owns /opt/rs-discord-bot and secrets/, so secrets/ or a file in it can be a symlink to any
    // file or directory on the server. A root cp or install reads or writes what it points to, a root
    // mv moves the link or moves a file into what it points to, and chmod or a chown without -R follow
    // the link. The same command run as rsbot can reach only what rsbot can.
    for (const b of codeBlocks(deployServer)) {
      for (const c of commands(b.body)) {
        for (const part of c.split(/&&|\|\||[;|()]/).map((p) => p.trim())) {
          if (/\b(?:sudo|runuser) -u rsbot\b/.test(part)) continue;
          const changes = /(?:^|[\s'"])(?:mv|cp|install|chown|chmod)\s[^'"]*?\/opt\/rs-discord-bot\/secrets(?![\w.-])/.test(part);
          expect({ part, changes }).toEqual({ part, changes: false });
        }
      }
    }
    // Split mode still puts account.env into /etc/rs-gamelink, owned by rsgame with mode 600.
    const split = codeBlocks(section(deployServer, '### Split mode')).flatMap((b) => commands(b.body));
    expect(split).toContain('( umask 077; sudo -u rsbot cat /opt/rs-discord-bot/secrets/account.env > /etc/rs-gamelink/account.env ) && sudo -u rsbot rm /opt/rs-discord-bot/secrets/account.env');
    expect(split).toContain('chown rsgame:rsgame /etc/rs-gamelink/account.env');
    expect(split).toContain('chmod 600 /etc/rs-gamelink/account.env');
  });

  test('restore puts secrets/ and data/ back through rsbot, and root only removes paths under /opt/rs-discord-bot', () => {
    // rsbot can swap secrets/ or data/ for a symlink between two commands of a step. rm removes the
    // link and never follows it. Root reads only its own copy in /root/rs-restore, and rsbot writes.
    const restore = section(deployServer, '### Restore a backup');
    const cmds = codeBlocks(restore).flatMap((b) => commands(b.body));
    const parts = cmds.flatMap((c) => c.split(/&&|\|\||[;|()]/).map((p) => p.trim()));
    const asRsbot = (p: string) => /^(?:sudo|runuser) -u rsbot\b/.test(p);
    const asRoot = parts.filter((p) => p.includes('/opt/rs-discord-bot') && !asRsbot(p));
    expect(asRoot.length).toBeGreaterThan(1);
    for (const part of asRoot) expect({ part, removes: /^rm -rf \/opt\/rs-discord-bot\/[\w.-]+$/.test(part) }).toEqual({ part, removes: true });
    for (const name of ['secrets', 'data']) {
      const copy = new RegExp(`\\btar -c\\b[^|]*/root/rs-restore\\b[^|]*\\b${name}\\b[^|]*\\| (?:sudo|runuser) -u rsbot (?:-- )?tar -x\\b[^|]*/opt/rs-discord-bot\\b`);
      expect({ name, copiedByRsbot: cmds.some((c) => copy.test(c)) }).toEqual({ name, copiedByRsbot: true });
    }
    // The mode of the bootstrap, set by rsbot after the copy.
    expect(parts.filter(asRsbot)).toContain('sudo -u rsbot chmod 700 /opt/rs-discord-bot/secrets');
  });

  test('restore steps 3 and 4 say which root commands follow a link, and that DATA_DIR is a direct child of /opt/rs-discord-bot or under root-only directories', () => {
    // GNU chown -R changes a symlink named on its command line, not what it points to (it implies -P
    // and --no-dereference); chmod, chown without -R, and cp or mv into the path follow the link.
    const restore = section(deployServer, '### Restore a backup');
    const step = (n: number) => {
      const [from, to] = [restore.indexOf(`\n${n}. `), restore.indexOf(`\n${n + 1}. `)];
      expect({ n, found: from >= 0 && to > from }).toEqual({ n, found: true });
      return restore.slice(from, to);
    };
    const step3 = step(3).slice(0, step(3).indexOf('```'));
    for (const words of ['`cp` or `mv` into', '`chmod`', '`chown` without `-R`', '`chown -R`', 'never follows it']) {
      expect({ words, named: step3.includes(words) }).toEqual({ words, named: true });
    }
    // Root's rm resolves every part of the path but the last, and rsbot can swap a directory it owns for a link.
    const root = codeBlocks(step(4)).flatMap((b) => commands(b.body)).flatMap((c) => c.split('&&').map((p) => p.trim())).filter((p) => p.startsWith('rm '));
    expect(root).toEqual(['rm -rf /opt/rs-discord-bot/data']);
    const step4 = step(4);
    for (const words of ['direct child of `/opt/rs-discord-bot`', 'only root can write', 'every part of the path but the last']) {
      expect({ words, named: step4.includes(words) }).toEqual({ words, named: true });
    }
  });

  test('the undo steps say to keep the age identity for any encrypted archive that is kept, wherever it is', () => {
    // The undo commands remove the identity at the example path, and an archive kept off the server needs it too.
    const undo = section(deployServer, '## Undo every change');
    expect(codeBlocks(undo).flatMap((b) => commands(b.body)).some((c) => /^sudo rm -f .*\s\/etc\/rs-backup-age\.key(?:\s|$)/.test(c))).toBe(true);
    const intro = undo.slice(0, undo.indexOf('```'));
    for (const words of ['encrypted archive', 'anywhere', 'copy of the `age` identity']) {
      expect({ words, named: intro.includes(words) }).toEqual({ words, named: true });
    }
  });

  test('each file that root installs from the operator clone lands where server-deploy-check.sh compares it, with a safe mode', () => {
    expect(deployCheck).toContain('for installed in "$SYSTEMD_DIR"/{rs-,rsbox-,rsgame-}*.{service,timer,socket}; do');
    expect(deployCheck).toContain('compare_sha "unit:$name" "$installed" "$APP_DIR/deploy/systemd/$name"');
    expect(installs.length).toBeGreaterThan(0);
    for (const i of installs) {
      expect({ src: i.src, exists: existsSync(join(ROOT, i.src)) }).toEqual({ src: i.src, exists: true });
      expect({ src: i.src, dest: i.dest }).toEqual({ src: i.src, dest: comparedPath(i.src)! });
      expect({ dest: i.dest, mode: i.mode }).toEqual({ dest: i.dest, mode: i.dest.startsWith(`${SBIN_DIR}/`) ? '755' : '644' });
    }
  });

  test('the guide installs every unit and drop-in of deploy/systemd/', () => {
    const installed = new Set(installs.map((i) => i.src));
    // Units and drop-ins only, so that a README or another note there needs no install.
    const units = readdirSync(join(ROOT, 'deploy', 'systemd')).filter((f) => /\.(?:service|timer|socket|conf)$/.test(f));
    expect(units.length).toBeGreaterThan(10);
    for (const f of units) expect({ f, installed: installed.has(`deploy/systemd/${f}`) }).toEqual({ f, installed: true });
  });

  test('the undo steps remove every file that root installed and that server-deploy-check.sh checks', () => {
    const undo = codeBlocks(section(deployServer, '## Undo every change')).flatMap((b) => commands(b.body));
    const removed = undo.flatMap((c) => {
      const m = c.match(/\brm\s+((?:-\w+\s+)*)(.+)$/);
      const recursive = /-\w*r/.test(m?.[1] ?? '');
      return m ? m[2]!.split(/\s+/).map((t) => ({ t: t.replace(/^['"]|['"]$/g, ''), recursive })) : [];
    });
    const hits = (t: string, p: string) => t === p || new Bun.Glob(t).match(p);
    // A path, or (with rm -r) one of its directories, matches a removed name or pattern.
    const covered = (p: string) => removed.some(({ t, recursive }) =>
      hits(t, p) || (recursive && p.split('/').slice(1, -1).some((_, i, parts) => hits(t, `/${parts.slice(0, i + 1).join('/')}`))));
    // The age identity of encrypted backups, at the example path that "Timers and backups" gives.
    const identity = section(deployServer, '### Timers and backups').match(/`BACKUP_AGE_IDENTITY` key file[^(]*\(for example `([^`]+)`/)![1]!;
    const wanted = [...installs.map((i) => i.dest), checkDefaults.BUN_BIN!, checkDefaults.APPARMOR_FILE!, checkDefaults.BOXD_LIB_DIR!, identity];
    for (const p of wanted) expect({ p, removed: covered(p) }).toEqual({ p, removed: true });
  });

  test('the drift advice says that a report for a file equal to the clone means the checkout changed, which phase install resets', () => {
    // The DRIFT line of a differing file prints the SHA-256 of the installed file, so the operator can
    // compare it with the clone. Reinstalling from the clone does not clear that report.
    expect(lineWith(deployCheck, 'fail_msg "$label: installed $installed (')).toContain('$inst_sha');
    expect(read('scripts/server-bootstrap.sh')).toMatch(/\bgit\b[^\n]*\breset\b[^\n]*--hard\b/);
    const advice = lineWith(section(deployServer, '## Deploy scripts'), 'shows as drift in `scripts/server-deploy-check.sh`');
    for (const words of ['SHA-256', 'your clone', 'checkout', 'compromised', 'phase `install`']) expect({ words, named: advice.includes(words) }).toEqual({ words, named: true });
  });

  test('rs-boxd step 4 says that a bot started before the drop-in still runs its jobs with sudo and kills the jobs of the check', () => {
    // The drop-in gives the bot BOXD_SOCKET, which the bot reads only when it starts.
    expect(read('deploy/systemd/rs-discord-bot-boxd.conf')).toMatch(/^Environment=BOXD_SOCKET=/m);
    expect(read('src/bot/config.ts')).toContain('env.BOXD_SOCKET');
    expect(boxKill(read('src/box/job-runner.ts'))).toEqual({ runAs: ['-u', 'opts.boxUser', '--'], args: ['-u', 'opts.boxUser'] });
    const step4 = section(deployServer, '### Optional: socket-activated `rs-boxd`').split('\n').find((l) => l.startsWith('4. ')) ?? '';
    for (const words of ['drop-in', '`sudo`', '`pkill -u rsbox`']) expect({ words, named: step4.includes(words) }).toEqual({ words, named: true });
  });

  test('box-check runs only while the bot is stopped', () => {
    // In sudo mode the job runner kills every process of the box user after each job, and rs-boxd
    // refuses a second job: a check beside a job of the bot breaks one of them.
    expect(read('src/box/boxd.ts')).toContain("'A job is already active for box user'");
    expect(boxKill(read('src/box/job-runner.ts'))).toEqual({ runAs: ['-u', 'opts.boxUser', '--'], args: ['-u', 'opts.boxUser'] });
    const isBot = (unit: string) => ['rs-discord-bot.service', 'rs-discord-bot-single.service'].some((u) => new Bun.Glob(unit.includes('.') ? unit : `${unit}.service`).match(u));
    let running = false;
    let checks = 0;
    let prev = 0;
    for (const b of codeBlocks(deployServer)) {
      const prose = deployServer.slice(prev, b.start);
      prev = b.end;
      for (const c of commands(b.body)) {
        for (const part of c.split(/&&|;/)) {
          if (part.includes('scripts/box-check.ts')) {
            checks++;
            expect({ part, running }).toEqual({ part, running: false });
            expect(prose).toMatch(/\bbot is stopped\b/);
          }
          const m = part.match(/\bsystemctl\s+(start|restart|stop|enable --now|disable --now)\s+(.+)/);
          if (!m) continue;
          const units = m[2]!.split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')).filter((t) => /^[\w@*.-]+$/.test(t));
          if (units.some(isBot)) running = m[1] === 'start' || m[1] === 'restart' || m[1] === 'enable --now';
        }
      }
    }
    expect(checks).toBeGreaterThan(1);
  });

  test('the restore header of server-backup.sh runs the commands of the first four restore steps of the guide', () => {
    // Steps 3 and 4 put secrets/ and data/ back through rsbot, so the short form must not keep a root copy.
    const backup = read('scripts/server-backup.sh');
    const [from, to] = [backup.indexOf('#   1. Stop'), backup.indexOf('#   5. ')];
    expect(from).toBeGreaterThanOrEqual(0);
    expect(to).toBeGreaterThan(from);
    const fromScript = backup.slice(from, to).split('\n').filter((l) => /^# {8}\S/.test(l)).map((l) => l.slice(1).trim());
    const restore = section(deployServer, '### Restore a backup');
    expect(restore.indexOf('\n5. ')).toBeGreaterThanOrEqual(0);
    const fromGuide = codeBlocks(restore.slice(0, restore.indexOf('\n5. '))).flatMap((b) => commands(b.body));
    expect(fromGuide.length).toBeGreaterThan(6);
    expect(fromScript).toEqual(fromGuide);
  });

  test('the header of rsbox-egress.service names every file that its install step in the guide installs with it', () => {
    // Step 3 of "Choose one-process or split mode" also installs the ufw.service drop-in.
    const blocks = codeBlocks(section(deployServer, '## Choose one-process or split mode')).map((b) => blockInstalls(b.body));
    const step = blocks.find((i) => i.some((x) => x.src === 'deploy/systemd/rsbox-egress.service')) ?? [];
    expect(step.length).toBeGreaterThan(3);
    const header = read('deploy/systemd/rsbox-egress.service').split('\n').filter((l) => l.startsWith('#')).join(' ');
    for (const { src } of step) {
      const name = src.slice(src.lastIndexOf('/') + 1);
      expect({ name, named: header.includes(name) }).toEqual({ name, named: true });
    }
  });

  test('the docs say that the firewall notes missing cross-guild isolation only for more than one box user or port', () => {
    expect(read('scripts/server-firewall.sh')).toMatch(/if many_box_users \|\| many_ports "\$ports"; then\n\s+say "note: BOX_PORT_MAP is not set, so cross-guild isolation is off/);
    for (const text of [deployServer, security]) {
      const notes = text.split('\n').filter((l) => /isolation is off/.test(l));
      expect(notes.length).toBeGreaterThan(0);
      for (const l of notes) expect(l).toContain('more than one box user or port');
    }
  });

  test('the guide names the ports that the firewall refuses: port 0 in a game URL and a leading zero', () => {
    const fw = read('scripts/server-firewall.sh');
    expect(fw).toContain('has port 0; set the port of the game server or leave the port out');
    expect(fw).toContain('must have no leading zero');
    const port0 = lineWith(deployServer, 'port 0');
    for (const name of ['`RS_GATEWAY_URL`', '`RS_BOT_PAGE_URL`', '`rsgame-egress.service`']) expect(port0).toContain(name);
    expect(lineWith(section(deployServer, '## Hardening advice'), '`SSH_PORT`')).toContain('leading zero');
  });
});

describe('CONTRIBUTING.md and the source text test', () => {
  test('a rule says to write invisible characters as escapes, except the two emoji cases that src/deploy/source-text.test.ts allows', () => {
    const src = read('src/deploy/source-text.test.ts');
    expect(src).toContain('const INVISIBLE = /[\\p{Cf}\\p{Default_Ignorable_Code_Point}]/gu;');
    const allowed = [...src.matchAll(/^const (?:VS16|ZWJ) = 0x([0-9a-f]{4});$/gm)].map((m) => `U+${m[1]!.toUpperCase()}`);
    expect(allowed.sort()).toEqual(['U+200D', 'U+FE0F']);
    const rules = section(read('CONTRIBUTING.md'), '## Rules');
    const rule = rules.split(/\n(?=\d+\. )/).find((r) => r.includes('`src/deploy/source-text.test.ts`')) ?? '';
    for (const words of [...allowed, '`\\u{200b}`', '`U+200B`', 'default-ignorable']) expect({ words, named: rule.includes(words) }).toEqual({ words, named: true });
    // The rule says the test fails on any other literal one, which holds only while its PENDING list is empty.
    expect(src).toContain('const PENDING: { path: string; codePoint: number; after: string }[] = [];');
  });
});

describe('the comment headers of deploy/systemd/', () => {
  // Units and drop-ins only, as the guide installs them, so that a README or another note there is not read.
  const units = readdirSync(join(ROOT, 'deploy', 'systemd')).filter((f) => /\.(?:service|timer|socket|conf)$/.test(f)).sort();
  const commentLines = (name: string) => read(`deploy/systemd/${name}`).split('\n').filter((l) => l.startsWith('#'));

  test('no comment line installs a file of deploy/systemd/ with install, cp or tee: the guide has the commands', () => {
    // Root installs each unit from the operator's own clone over ssh, never from /opt/rs-discord-bot,
    // which rsbot can write. A command in a header is copied as it stands, so the headers name the
    // section of docs/deploy-server.md with the command instead.
    expect(units.length).toBeGreaterThan(10);
    for (const name of units) {
      for (const line of commentLines(name)) {
        const installs = /(?<![\w./-])(?:install|cp|tee)\s.*\bdeploy\/systemd\//.test(line);
        expect({ name, line, installs }).toEqual({ name, line, installs: false });
      }
    }
  });

  test('each docs/deploy-server.md#anchor in a comment line is the anchor of a heading of the guide', () => {
    const anchors = headingAnchors(deployServer);
    expect(anchors).toContain('choose-one-process-or-split-mode');
    expect(anchors).toContain('optional-socket-activated-rs-boxd');
    let named = 0;
    for (const name of units) {
      for (const m of commentLines(name).join('\n').matchAll(/\bdocs\/deploy-server\.md#([\w-]*)/g)) {
        named++;
        expect({ name, anchor: m[1], heading: anchors.includes(m[1]!) }).toEqual({ name, anchor: m[1], heading: true });
      }
    }
    expect(named).toBeGreaterThan(5);
  });
});

describe('the settings of the bot and of rs-boxd', () => {
  test('the WATCHDOG_MINUTES notes name the progress that the progress watchdog looks for', () => {
    const wakes = read('src/orchestrator/wakes.ts');
    const tiles = wakes.match(/const PACING_BOX_TILES = (\d+);/)![1]!;
    expect(wakes).toContain('No XP, inventory or floor change, and no move out of a ${PACING_BOX_TILES}-tile area');
    // The comment lines right above the commented-out setting.
    const env = read('.env.example').split('\n');
    const at = env.findIndex((l) => l.startsWith('#WATCHDOG_MINUTES='));
    let from = at;
    while (from > 0 && env[from - 1]!.startsWith('# ')) from--;
    const comment = env.slice(from, at).map((l) => l.slice(2)).join(' ');
    for (const l of [comment, lineWith(running, '| `WATCHDOG_MINUTES` |')]) {
      expect(l).toContain(`${tiles}-tile area`);
      expect(l).toContain('floor (plane)');
      expect(l).not.toContain('position');
    }
  });

  test('the settings of rs-boxd name exactly the variables that scripts/box-check.ts reads', () => {
    // Code only: the job snippets in its strings read the environment of the job, not of the check.
    const src = read('scripts/box-check.ts');
    let code = '';
    for (let i = 0; i < src.length;) {
      const c = src[i]!;
      if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
      if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
      if (c === '"' || c === "'" || c === '`') {
        let j = i + 1;
        while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
        code += ' ';
        i = j + 1;
        continue;
      }
      code += c;
      i++;
    }
    const fromCode = new Set([...code.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]));
    const sentence = lineWith(section(running, '### Settings of `rs-boxd`'), '`scripts/box-check.ts` reads');
    const list = sentence.slice(sentence.indexOf('`scripts/box-check.ts` reads'), sentence.indexOf(' from its own environment'));
    const fromDoc = new Set([...list.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((m) => m[1]));
    expect([...fromDoc].sort()).toEqual([...fromCode].sort());
  });
});
