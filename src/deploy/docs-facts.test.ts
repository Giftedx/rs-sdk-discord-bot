// Facts that the documents state about the code, checked against the code. Each test reads a
// document as text and takes the fact from the code: through an import where src/README.md allows
// one from src/deploy/ (src/shared/ only), else from the source text of the file that defines it.
// A change on either side that makes a document untrue fails here.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError, loadConfig } from '../shared/config';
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

/** The checkout that the bootstrap clones. rsbot owns it, so it can change any file in it. */
const CHECKOUT = '/opt/rs-discord-bot';
const inCheckout = (p: string) => p === CHECKOUT || p.startsWith(`${CHECKOUT}/`);
/** `p` read from the directory `cwd`, when `p` is relative and `cwd` is known. */
const resolvePath = (p: string, cwd: string | null) =>
  cwd === null || /^[/~$]/.test(p) ? p : `${cwd.replace(/\/+$/, '')}/${p.replace(/^\.(?:\/|$)/, '')}`.replace(/\/+$/, '');

/** The words of one stage of a shell pipeline, without quotes and redirections, and the files it reads on stdin. */
function stageWords(stage: string): { words: string[]; stdin: string[] } {
  const tokens = stage.replace(/['"]/g, ' ').split(/\s+/).filter((t) => t !== '');
  const words: string[] = [];
  const stdin: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const r = tokens[i]!.match(/^(?:\d*|&)(<|>>?)(&?\d*)(.*)$/);
    if (!r) { words.push(tokens[i]!); continue; }
    // `>/dev/null` and `< file` name their file; `2>&1` names none.
    const file = r[3] || (r[2] ? '' : tokens[++i] ?? '');
    if (r[1] === '<' && file !== '') stdin.push(file);
  }
  return { words, stdin };
}

/** The files that the cp, install, ln, mv or rsync at `words[at]` copies, moves or links to, and where it puts them. */
function copyArgs(words: string[], at: number): { from: string[]; to: string } {
  const args: string[] = [];
  let target: string | null = null;
  let options = true;
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i]!;
    if (options && w === '--') { options = false; continue; }
    if (options && w.startsWith('-') && w !== '-') {
      if (w === '-t' || w === '--target-directory') target = words[++i] ?? '';
      else if (w.startsWith('--target-directory=')) target = w.slice('--target-directory='.length);
      else if (/^-[mogSe]$/.test(w)) i++; // install -m MODE -o OWNER -g GROUP, -S SUFFIX, rsync -e COMMAND
      continue;
    }
    args.push(w);
  }
  if (target !== null) return { from: args, to: target };
  // One argument: the copy or link goes into the working directory.
  return args.length > 1 ? { from: args.slice(0, -1), to: args.at(-1)! } : { from: args, to: '.' };
}

/** The files that a stage of a pipeline writes through `>` or `>>` (not `>&N` or a device of /dev), with the offset of each `>` in it. */
function stageWrites(stage: string): { file: string; at: number }[] {
  return [...stage.matchAll(/(?<![\w=<>&-])(?:\d+|&)?>>?(?![&>|(])\s*['"]?([^\s'"|;&()<>]+)/g)]
    .filter((m) => !m[1]!.startsWith('/dev/'))
    .map((m) => ({ file: m[1]!, at: m.index! + m[0].indexOf('>') }));
}

/** `text` cut at each match of the global pattern `sep`, as String.split cuts it, with the offset of each piece from `base`. */
function splitAt(text: string, sep: RegExp, base = 0): { text: string; at: number }[] {
  const out: { text: string; at: number }[] = [];
  let from = 0;
  for (const m of text.matchAll(sep)) {
    out.push({ text: text.slice(from, m.index), at: base + from });
    from = m.index! + m[0].length;
  }
  out.push({ text: text.slice(from), at: base + from });
  return out;
}

/**
 * The quotes of a shell command: for each character, the offset of the innermost quote around it (-1
 * outside quotes), and for each opening quote, the offset of the quote around that one (-1 for none).
 * A quote of the other kind inside a quote opens a nested one, as it does for the shell that the outer
 * quote feeds (the remote shell of ssh, or sh -c).
 */
function quoteNesting(c: string): { inner: number[]; outer: Map<number, number> } {
  const inner: number[] = [];
  const outer = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < c.length; i++) {
    if (c[i] === "'" || c[i] === '"') {
      if (open.length > 0 && c[open.at(-1)!] === c[i]) open.pop();
      else { outer.set(i, open.at(-1) ?? -1); open.push(i); }
    }
    inner.push(open.at(-1) ?? -1);
  }
  return { inner, outer };
}

/**
 * Root writes from the checkout that the guide makes on purpose. Split-mode step 3 of
 * docs/deploy-server.md moves the data file secrets/account.env to /etc/rs-gamelink: rsbot reads it
 * (`sudo -u rsbot cat`), so a symbolic link that rsbot puts in secrets/ yields only what rsbot can
 * read, and root's shell writes the copy through a redirect in root's own directory. The copy is data
 * that gamelink reads, not a unit, script or profile that root runs. Root reading the file itself is
 * still caught.
 */
const ROOT_DATA_COPIES = [{ from: `${CHECKOUT}/secrets/account.env`, to: '/etc/rs-gamelink/account.env' }];

/**
 * The parts of the commands in the code blocks of a guide in which root puts a file of the checkout
 * outside it, where root owns the copy or the link: cp, install, ln, mv or rsync from the checkout to
 * a place outside it, `systemctl link` or `enable` of a unit file in the checkout, tee fed from the
 * checkout through a redirect or an earlier stage of its pipeline, dd with `if=` in the checkout and
 * an `of=`, and a `>` or `>>` of a root shell to a path outside the checkout in a pipeline whose
 * stages up to it read a path of the checkout. A part run as rsbot is left out, since rsbot can write
 * only where rsbot can; but the shell that runs `sudo -u rsbot cmd > file` opens the file itself, so
 * that redirect counts, unless it is one of ROOT_DATA_COPIES. A redirect inside the quoted command of
 * a shell that rsbot runs is rsbot's, and an unquoted redirect after ssh writes a file on the
 * operator's machine. A relative path counts from the directory of an earlier cd as root: in the same
 * command, or for a command run on the operator's machine, in the same block.
 */
function rootCopiesFromCheckout(guide: string): string[] {
  const found: string[] = [];
  for (const b of codeBlocks(guide)) {
    let localCwd: string | null = null;
    for (const c of commands(b.body)) {
      const remote = /^\(?\s*ssh\s/.test(c);
      // A redirect after a closing quote of an ssh command names a file on the operator's machine.
      const sshStdin = remote ? [...c.matchAll(/['"]\s*<\s*"?([^"\s]+)/g)].map((m) => resolvePath(m[1]!, localCwd)) : [];
      const quotes = quoteNesting(c);
      /** Who opens the file of the redirect at offset `p` of the command, in the part that starts at `from`. */
      const writer = (p: number, from: number): 'root' | 'rsbot' | 'operator' => {
        const q = quotes.inner[p]!;
        if (q < 0) return /(?:^|[\s|])ssh\s/.test(c.slice(from, p)) ? 'operator' : 'root';
        // The command right before the quote runs the quoted text: the remote shell of ssh, sh -c, or sudo -u rsbot bash -lc.
        const runner = c.slice(quotes.outer.get(q)! + 1, q).split(/&&|\|\||[;|()]/).at(-1)!;
        return /\b(?:sudo|runuser)\s+(?:-\S+\s+)*-u\s+rsbot\b/.test(runner) ? 'rsbot' : 'root';
      };
      // The remote shell starts in the home directory of the ssh user.
      let cwd: string | null = remote ? null : localCwd;
      for (const part of splitAt(c, /&&|\|\||[;()]/g)) {
        const texts = splitAt(part.text, /\|/g, part.at);
        const stages = texts.map((t) => stageWords(t.text));
        stages.forEach(({ words, stdin }, s) => {
          const at = (p: string) => inCheckout(resolvePath(p, cwd));
          let copies = false;
          if (!/\b(?:sudo|runuser) -u rsbot\b/.test(texts[s]!.text)) {
            words.forEach((w, i) => {
              if (w === 'cd' && words[i + 1] !== undefined) cwd = resolvePath(words[i + 1]!, cwd);
              if (['cp', 'install', 'ln', 'mv', 'rsync'].includes(w)) {
                const { from, to } = copyArgs(words, i);
                if (from.some(at) && !at(to)) copies = true;
              }
              if (w === 'systemctl') {
                const [verb, ...units] = words.slice(i + 1).filter((x) => !x.startsWith('-'));
                if (/^(?:link|enable|reenable)$/.test(verb ?? '') && units.some((u) => u.includes('/') && at(u))) copies = true;
              }
              if (w === 'tee') {
                const to = words.slice(i + 1).filter((x) => !x.startsWith('-'));
                const fed = [...stdin, ...stages.slice(0, s).flatMap((x) => [...x.words.filter((y) => y.includes('/')), ...x.stdin])];
                if ((fed.some(at) || sshStdin.some(inCheckout)) && to.some((t) => !at(t))) copies = true;
              }
              if (w === 'dd') {
                const operand = (k: string) => words.slice(i + 1).filter((x) => x.startsWith(`${k}=`)).map((x) => x.slice(k.length + 1));
                if (operand('if').some(at) && operand('of').length > 0) copies = true;
              }
            });
          }
          // What this stage and the stages before it read: path words (also as the value of name=PATH) and stdin.
          const read = stages.slice(0, s + 1).flatMap((x) => [...x.words.filter((y) => y.includes('/')).map((y) => y.replace(/^[\w-]+=(?=\/)/, '')), ...x.stdin]);
          const fromCheckout = read.some(at) || sshStdin.some(inCheckout);
          for (const { file, at: offset } of stageWrites(texts[s]!.text)) {
            if (!fromCheckout || at(file) || writer(texts[s]!.at + offset, part.at) !== 'root') continue;
            const dataCopy = s === 0 && ROOT_DATA_COPIES.some((d) => d.to === file && words.join(' ') === `sudo -u rsbot cat ${d.from}`);
            if (!dataCopy) copies = true;
          }
          if (copies) found.push(texts[s]!.text.trim());
        });
      }
      if (!remote) localCwd = cwd;
    }
  }
  return found;
}

/** The units of the bot: split mode, and one-process mode. */
const BOT_UNITS = ['rs-discord-bot.service', 'rs-discord-bot-single.service'];

type Mode = 'one-process' | 'split';
/**
 * The sections of docs/deploy-server.md that only one mode follows: the guide installs one of the two
 * bot units, and the drop-in of rs-boxd is for the bot unit of split mode only.
 */
const MODE_SECTIONS: Record<Mode, string[]> = {
  'one-process': ['### One-process mode'],
  split: ['### Split mode', '### Optional: socket-activated `rs-boxd`'],
};

/**
 * Each run of scripts/box-check.ts in the code blocks of a guide that an operator of `mode` follows
 * (all but the sections of the other mode), with the bot units that the systemctl commands before it
 * left running, and the prose between the code block before it and its own. Each unit counts on its
 * own: stopping one bot unit leaves the other running.
 */
function boxCheckSites(guide: string, mode: Mode): { part: string; running: string[]; prose: string }[] {
  const otherMode = MODE_SECTIONS[mode === 'split' ? 'one-process' : 'split'].flatMap((heading) => {
    const text = section(guide, heading);
    const from = text === '' ? -1 : guide.indexOf(text);
    return from < 0 ? [] : [[from, from + text.length] as const];
  });
  const running = new Set<string>();
  const sites: { part: string; running: string[]; prose: string }[] = [];
  let prev = 0;
  for (const b of codeBlocks(guide)) {
    const prose = guide.slice(prev, b.start);
    prev = b.end;
    if (otherMode.some(([from, to]) => b.start >= from && b.start < to)) continue;
    for (const c of commands(b.body)) {
      for (const part of c.split(/&&|;/)) {
        if (part.includes('scripts/box-check.ts')) sites.push({ part, running: [...running].sort(), prose });
        const m = part.match(/\bsystemctl\s+(start|restart|stop|enable --now|disable --now)\s+(.+)/);
        if (!m) continue;
        const named = m[2]!.split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')).filter((t) => /^[\w@*.-]+$/.test(t));
        for (const unit of named) {
          const glob = new Bun.Glob(unit.includes('.') ? unit : `${unit}.service`);
          for (const u of BOT_UNITS.filter((x) => glob.match(x))) {
            if (m[1] === 'stop' || m[1] === 'disable --now') running.delete(u);
            else running.add(u);
          }
        }
      }
    }
  }
  return sites;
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

test('every relative link and picture in the guides has a target, and every #anchor a heading', () => {
  const guides = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'GLOSSARY.md', 'AGENTS.md', 'src/README.md',
    ...readdirSync(join(ROOT, 'docs'), { recursive: true }).map(f => 'docs/' + String(f).replaceAll('\\', '/')).filter(f => f.endsWith('.md'))];
  const broken: string[] = [];
  let links = 0;
  for (const rel of guides) {
    const text = read(rel).replace(/^(\s*)```[\s\S]*?^\s*```$/gm, '').replace(/`[^`\n]*`/g, '');
    for (const m of text.matchAll(/\]\(([^)\s]+)\)|(?:src|href)="([^"]+)"/g)) {
      const [path, anchor] = (m[1] ?? m[2]!).split('#') as [string, string?];
      if (/^[a-z]+:/i.test(path)) continue;
      links++;
      const target = path ? join(ROOT, dirname(rel), path) : join(ROOT, rel);
      if (!existsSync(target) || (anchor && target.endsWith('.md') && !headingAnchors(readFileSync(target, 'utf8').replace(/\r\n/g, '\n')).includes(anchor))) broken.push(`${rel}: ${m[1] ?? m[2]}`);
    }
  }
  expect(links).toBeGreaterThan(300);
  expect(broken).toEqual([]);
});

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

  test('security.md names the /queue list among the texts whose links are neutralised, as the router neutralises it', () => {
    // The waiting rows of the /queue reply include fired timer notes that the AI wrote.
    const router = read('src/bot/router.ts');
    const empty = router.indexOf(": 'Queue is empty.';");
    expect(empty).toBeGreaterThan(0);
    const list = router.slice(router.lastIndexOf('const text = waiting.length > 0', empty), empty);
    expect(list).toContain('neutralizeLinks(');
    const bullet = lineWith(security, 'that text also goes through `neutralizeLinks`');
    expect(bullet).toContain('the `/queue` list, and small-model answers, that text also goes through `neutralizeLinks`');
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
  test('the README, design.md, running-the-bot.md and deploy-server.md call a Discord community a guild, with Discord\'s own word only in brackets after it', () => {
    expect(read('GLOSSARY.md')).toMatch(/^\*\*Guild\*\*:\n.+\n_Avoid_: server,/m);
    for (const rel of ['README.md', 'docs/design.md', 'docs/running-the-bot.md', 'docs/deploy-server.md']) {
      const lines = read(rel).split('\n').filter((l) => /\bDiscord servers?\b/i.test(l.replace(/\bguild \(Discord server\)/g, '')));
      expect({ rel, lines }).toEqual({ rel, lines: [] });
    }
    // Where the reader acts in Discord's own screens, its word stays beside the guild.
    const invite = lineWith(running, 'Open the invite URL');
    expect({ invite, guild: invite.includes('guild (Discord server)') }).toEqual({ invite, guild: true });
    expect(read('README.md')).toMatch(/^### 3\. .*\bguild \(Discord server\)$/m);
  });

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

  test('the roadmap calls a Discord community a guild where it says what "Live" means', () => {
    expect(read('GLOSSARY.md')).toMatch(/^\*\*Guild\*\*:\n.+\n_Avoid_: server,/m);
    const live = lineWith(read('docs/roadmap.md'), '"Live" means');
    expect({ live, guild: live.includes('in a real guild'), server: /\bDiscord server\b/.test(live) }).toEqual({ live, guild: true, server: false });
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

  test('the wrapXmlData sentence says what an escaped closing tag drops: the text up to its > on the same line, never a later line', () => {
    // A closing tag with its '>' on the same line becomes one escaped tag, and the text between its
    // name and the '>' is gone. One with no '>' on its line keeps everything after it.
    expect(sanitize.wrapXmlData('tag', 'a </tag junk> b')).toBe('<tag>\na &lt;/tag&gt; b\n</tag>');
    expect(sanitize.wrapXmlData('tag', 'a </tag junk\nb > c')).toBe('<tag>\na &lt;/tag junk\nb > c\n</tag>');
    const sentence = lineWith(security, '`wrapXmlData`');
    for (const words of ['never swallows the lines after it', 'between the tag name and that `>`', 'is dropped']) {
      expect({ words, named: sentence.includes(words) }).toEqual({ words, named: true });
    }
    expect(sentence).not.toContain('without deleting the text');
  });

  test('the untrusted-input paragraph names each data tag in which the bot nickname reaches the small model', () => {
    // The classifier gets the nickname in <bot_name> and as the author of the bot's own lines in
    // <history>; the question answer gets those lines too, whose author is the nickname (main.ts).
    const addressee = read('src/bot/addressee.ts');
    expect(addressee).toContain("wrapXmlData('bot_name', JSON.stringify(botName))");
    expect(addressee).toContain('from: l.isBot ? botName : l.author');
    expect(addressee).toContain("wrapXmlData('history', historyBody)");
    const answer = read('src/bot/answer.ts');
    expect(answer).toContain('JSON.stringify({ from: l.author, is_bot: l.isBot');
    expect(answer).toContain("wrapXmlData('history', historyLines");
    expect(read('src/bot/main.ts')).toContain('author: message.member?.displayName ?? message.author.username,');
    const sentence = lineWith(security, 'anyone with Manage Nicknames there can set it');
    for (const words of ['`<bot_name>`', '`<history>`', '`from`', 'question']) {
      expect({ words, named: sentence.includes(words) }).toEqual({ words, named: true });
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

  test('every line of design.md and security.md on the unauthenticated cap names the HTTP 429 while no unauthenticated socket has opened', () => {
    // At the unauthenticated cap a newcomer evicts the oldest opened unauthenticated socket; with none
    // opened yet (each upgraded but before its open handler), there is none to evict and it gets 429.
    const proxy = read('src/gamelink/proxy.ts').replace(/\s+/g, ' ');
    expect(proxy).toContain('const unauthedSockets = new Set<ServerWebSocket<BoxData>>(); // the opened ones');
    // The total cap is the constant MAX_BOX_CONNECTIONS, or its test override maxBoxConnections.
    const refused = /if \(openBoxConnections >= (?:maxBoxConnections|MAX_BOX_CONNECTIONS) \|\| \(unauthedFull && unauthedSockets\.size === 0\)\) \{ connectionsRefused\+\+;.{0,200}? return new Response\('too many connections', \{ status: 429 \}\);/;
    expect({ refused: refused.test(proxy) }).toEqual({ refused: true });
    const bullet = lineWith(security, '`MAX_UNAUTHED_CONNECTIONS = 4`');
    const cap = bullet.slice(bullet.indexOf('At the unauthenticated cap'));
    for (const words of ['closes the oldest idle unauthenticated socket', 'no unauthenticated socket has finished opening', 'HTTP 429']) {
      expect({ words, named: cap.includes(words) }).toEqual({ words, named: true });
    }
    // The 429 of the unauthenticated cap is named before the sentence of the total cap.
    expect(cap.indexOf('HTTP 429')).toBeLessThan(cap.indexOf('total cap'));
    // design.md gives the same rule in short.
    const short = lineWith(design, 'at the unauthenticated cap a new connection closes the oldest idle unauthenticated one');
    expect(short).toContain('at the unauthenticated cap a new connection closes the oldest idle unauthenticated one, or gets HTTP 429 while none has finished opening');
    // No line of either document says that the unauthenticated cap always closes a socket: each line
    // that names the cap also names the HTTP 429 while no unauthenticated socket has finished opening.
    const capLines = [['design.md', design], ['security.md', security]].flatMap(([where, text]) =>
      text!.split('\n').filter((l) => /\bunauthenticated cap\b|`MAX_UNAUTHED_CONNECTIONS\b/i.test(l)).map((l) => [where!, l] as const));
    expect(capLines.length).toBeGreaterThanOrEqual(3);
    for (const [where, l] of capLines) {
      expect({ where, l, opening: /\bfinished opening\b/.test(l), refused: /\bHTTP 429\b/.test(l) }).toEqual({ where, l, opening: true, refused: true });
    }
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

  test('the erasure steps delete each row of `seen` that the code keeps for one member', () => {
    // src/bot/guild.test.ts runs the steps. A new row with a user ID needs a statement there, and a line in the table.
    const files = [...new Bun.Glob('src/**/*.ts').scanSync({ cwd: ROOT })].filter((f) => !f.endsWith('.test.ts'));
    const saved = files.flatMap((f) => [...read(f).matchAll(/\.setSeen\(.*/g)].map((m) => m[0])).filter((call) => /user|member|author/i.test(call));
    expect([...new Set(saved)]).toEqual(['.setSeen(guildCfg.name, welcomeKey(userId), 1);']);
    expect(read('src/bot/router.ts')).toContain('const welcomeKey = (userId: string): string => `welcomed:${userId}`;');
    expect(section(security, '## Stored Discord data and retention')).toContain("DELETE FROM seen WHERE key = 'welcomed:<user id>';");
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

describe('running-the-bot.md and the bot', () => {
  test('the bot lock paragraph says that another DATA_DIR alone does not make a second bot beside the bot service safe', () => {
    // The bot locks DATA_DIR/bot.lock. Its Discord token, guild channel, account and box user have no lock.
    const main = read('src/bot/main.ts');
    expect(main.match(/\bacquireLock\(p\b/g)?.length).toBe(1);
    expect(main).toContain("join(cfg.dataDir, 'bot.lock')");
    const paragraph = lineWith(running, '`DATA_DIR/bot.lock`');
    for (const words of ['only `DATA_DIR`', '`DISCORD_TOKEN`', 'guild channel', 'game account', '`BOX_USER`', 'stop the service first']) {
      expect({ words, named: paragraph.includes(words) }).toEqual({ words, named: true });
    }
    expect(paragraph).not.toContain('give the manual run another `DATA_DIR`.');
  });

  test('the bot lock bullet of security.md keeps to one DATA_DIR and points to running-the-bot.md for the rest', () => {
    // The lock stops a second bot on the same DATA_DIR only; a second bot with its own DATA_DIR and the
    // same token, channel and account still drives the account (running-the-bot.md, "Run locally").
    const main = read('src/bot/main.ts');
    expect(main).toContain("join(cfg.dataDir, 'bot.lock')");
    const bullet = lineWith(security, '`DATA_DIR/bot.lock`');
    for (const words of ['two bots on one `DATA_DIR` cannot requeue each other\'s running instruction', 'The lock covers only `DATA_DIR`', '(running-the-bot.md#run-locally)']) {
      expect({ words, named: bullet.includes(words) }).toEqual({ words, named: true });
    }
    expect(bullet).not.toMatch(/\bcannot drive one account\b/);
    expect(headingAnchors(running)).toContain('run-locally');
    expect(section(running, '## Run locally')).toContain(lineWith(running, '`DATA_DIR/bot.lock`'));
  });

  test('the wakes bullet says that the daily allowance stops the queueing of wakes, and that only a pause or the monthly cap stops a queued wake from starting', () => {
    // The wake planner queues no timer, trigger or review wake while the budget allows none (canWake
    // is false once the daily allowance is used); runNext starts any queued row, an instruction too,
    // unless the guild is paused or at the monthly cap, which ends the queue.
    expect(read('src/bot/poller.ts')).toContain('budgetOk: bStatus.canWake,');
    const wakes = read('src/orchestrator/wakes.ts');
    expect(wakes).toContain('if (!input.budgetOk) return `No wake for "${kind}": the budget allows no wake.`;');
    expect(wakes).toContain('if (started || input.instructionRunning || input.paused) return actions;');
    // Past this point only the autopilot (no model call) may still be queued.
    expect(wakes).toContain('if (!input.budgetOk) return autopilot();');
    const runNext = functionSource(read('src/bot/executor.ts').replace(/^ {2}/gm, ''), 'runNext');
    expect(runNext).toContain("constoverCap=budgetSnap?budgetSnap.blocked==='month_cap':budget.overCap();");
    expect(runNext).toContain('if(ctx.stopping||ctx.current||!ch)return;');
    expect(runNext).toContain('if(overCap)returnendQueue(ch);if(paused??db.isPaused(guildCfg.name))return;');
    const bullet = lineWith(section(running, '### Autonomous wakes and protections'), '- **Wakes.**');
    for (const words of ['queues no new timer, trigger or review wake', 'safety wakes included', 'still runs', 'instructions from users still run until the monthly cap', 'No wake starts while the guild is paused or at the monthly cap']) {
      expect({ words, named: bullet.includes(words) }).toEqual({ words, named: true });
    }
    expect(bullet).not.toMatch(/No wake starts[^.]*daily spend allowance/);
    // Section 6 of design.md says the same of the wake rules.
    const rule = lineWith(section(design, '## 6. The agent loop'), 'No timer, trigger or review wake');
    expect(rule).toContain('No timer, trigger or review wake is queued while the guild is paused, after the daily allowance is used, or at the monthly cap.');
  });

  test('the login bullet gives the times after which the bot asks for the login again and ends the work', () => {
    const code = read('src/bot/idle-logout.ts');
    const seconds = Number(code.match(/LOGIN_WAIT_MS = ([\d_]+);/)![1]!.replaceAll('_', '')) / 1_000;
    const minutes = Number(code.match(/OUT_WAIT_MS = (\d+) \* 60_000;/)![1]);
    const bullet = lineWith(running, '- **Login before work.**');
    expect(bullet).toContain(`asks for the login again after ${seconds} seconds`);
    expect(bullet).toContain(`After ${minutes} minutes out of the game`);
  });

  test('a result shows its turns and its cost only with DISCORD_SHOW_SPEND=1, on the receipt card and in the guide', () => {
    expect(read('src/bot/guild.ts')).toContain('ctx.lastReceipt && cfg.showSpend ? { ...ctx.lastReceipt, showCost: true } : ctx.lastReceipt');
    expect(read('src/cards/renderer.ts')).toContain('if (d.showCost) meta.push(');
    expect(lineWith(running, '- **Instruction.**')).toContain('shows its turns and its cost only with `DISCORD_SHOW_SPEND=1`');
    expect(lineWith(running, '| `DISCORD_SHOW_SPEND` |')).toContain('on its receipt card or in its text');
  });
});

describe('the troubleshooting table of running-the-bot.md', () => {
  // An operator pastes a part of a log line or of an alert into the page search. Each entry is a fixed
  // part of a text that the code writes, with the file that writes it.
  const TEXTS: [file: string, text: string][] = [
    ['scripts/server-alert.sh', 'not delivered, HTTP status '],
    ['scripts/server-restore-test.sh', 'the newest backup is '],
    ['scripts/backup-pull.ps1', 'the newest backup is '],
    ['scripts/server-deploy-check.sh', 'the timer is not active'],
    ['src/bot/main.ts', 'Discord does not accept DISCORD_TOKEN'],
    ['src/bot/main.ts', 'start refused: cannot open the database '],
    ['src/shared/game-config.ts', 'dataSubdir (by default the name) cannot be '],
    ['src/bot/main.ts', 'No job can run as BOX_USER '],
    ['src/bot/main.ts', 'Discord login failed ('],
    ['src/bot/guild.ts', 'the bot lacks permissions in the channel'],
    ['src/bot/main.ts', 'the bot cannot post in the channel of ALERT_CHANNEL_ID'],
    ['src/bot/main.ts', 'ALERT_CHANNEL_ID cannot be used'],
    ['src/bot/main.ts', 'The Anthropic API refuses the key'],
    ['src/bot/main.ts', 'The bot has no key for the Anthropic API'],
    ['src/bot/main.ts', 'The Anthropic API does not know the model'],
    ['src/bot/main.ts', 'The disk is nearly full: '],
    ['src/bot/main.ts', 'The disk was full when the bot saved its data'],
    ['src/bot/config.ts', 'the bot does not know the setting '],
  ];

  test('holds the words of each line that asks the operator to act', () => {
    const table = section(running, '## Troubleshooting');
    for (const [file, text] of TEXTS) {
      expect({ text, code: read(file).includes(text), table: table.includes(text) }).toEqual({ text, code: true, table: true });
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
    // Nor does root link a file of the checkout into place, tee it, write it through a redirect or dd,
    // or copy it in any other position (the account.env data copy of split mode aside).
    expect(rootCopiesFromCheckout(deployServer)).toEqual([]);
  });

  test('the check of root copies from the checkout sees a link, a tee, a copy, a redirect and a dd, and not an install from the clone, a copy by rsbot or the account.env data copy', () => {
    const block = (c: string) => `\`\`\`bash\n${c}\n\`\`\`\n`;
    const caught = [
      "ssh <user>@<server> 'sudo systemctl link /opt/rs-discord-bot/deploy/systemd/rs-gamelink@.service && sudo ln -sf /opt/rs-discord-bot/deploy/systemd/rs-backup.timer /etc/systemd/system/rs-backup.timer'",
      'sudo systemctl enable --now /opt/rs-discord-bot/deploy/systemd/rs-backup.timer',
      'sudo ln -s /opt/rs-discord-bot/scripts/server-firewall.sh /usr/local/sbin/rs-server-firewall',
      'sudo cp -a /opt/rs-discord-bot/deploy/systemd/rs-boxd.service /etc/systemd/system/',
      'sudo install -m 644 -t /etc/systemd/system /opt/rs-discord-bot/deploy/systemd/rs-boxd.socket',
      'sudo rsync -a /opt/rs-discord-bot/src/box/ /usr/local/lib/rs-boxd/',
      'sudo -u rsbot cat /opt/rs-discord-bot/deploy/apparmor/rsbot-chrome-for-testing | sudo tee /etc/apparmor.d/rsbot-chrome-for-testing >/dev/null',
      "ssh <user>@<server> 'sudo tee /etc/systemd/system/rs-backup.timer < /opt/rs-discord-bot/deploy/systemd/rs-backup.timer'",
      'cd /opt/rs-discord-bot && sudo ln -s deploy/systemd/rs-backup.timer /etc/systemd/system/rs-backup.timer',
      'cd /opt/rs-discord-bot\nsudo cp deploy/systemd/rs-backup.timer /etc/systemd/system/',
      // A redirect of root's shell, and a dd, from a file of the checkout to a path outside it.
      'cat /opt/rs-discord-bot/deploy/systemd/rs-backup.timer > /etc/systemd/system/rs-backup.timer',
      "ssh <user>@<server> 'sudo dd if=/opt/rs-discord-bot/deploy/systemd/rs-backup.timer of=/etc/systemd/system/rs-backup.timer'",
      `ssh <user>@<server> 'sudo -u rsbot cat /opt/rs-discord-bot/deploy/systemd/rs-backup.timer | sudo sh -c "cat > /etc/systemd/system/rs-backup.timer"'`,
      'cd /opt/rs-discord-bot && cat deploy/systemd/rs-backup.timer >> /etc/systemd/system/rs-backup.timer',
      // rsbot reads, but root's shell opens the target of the redirect.
      'sudo -u rsbot cat /opt/rs-discord-bot/deploy/systemd/rs-backup.timer > /etc/systemd/system/rs-backup.timer',
      // Root itself reads account.env, so a symbolic link in secrets/ could hand it another file.
      '( umask 077; cat /opt/rs-discord-bot/secrets/account.env > /etc/rs-gamelink/account.env )',
    ];
    const passed = [
      `ssh <user>@<server> 'sudo tee /etc/systemd/system/rs-backup.timer.new >/dev/null && sudo chmod 644 /etc/systemd/system/rs-backup.timer.new && sudo mv -f /etc/systemd/system/rs-backup.timer.new /etc/systemd/system/rs-backup.timer' < deploy/systemd/rs-backup.timer`,
      "ssh <user>@<server> \"sudo -u rsbot -H bash -lc 'cd /opt/rs-discord-bot && cp deploy/systemd/rs-backup.timer data/'\"",
      'sudo -u rsbot cp /opt/rs-discord-bot/secrets/bot.env /opt/rs-discord-bot/data/bot.env.old',
      'sudo systemctl enable --now rs-backup.timer',
      'sudo cp /etc/systemd/system/rs-backup.timer /opt/rs-discord-bot/data/',
      // Split-mode step 3: rsbot reads the data file account.env and root writes the copy.
      '( umask 077; sudo -u rsbot cat /opt/rs-discord-bot/secrets/account.env > /etc/rs-gamelink/account.env ) && sudo -u rsbot rm /opt/rs-discord-bot/secrets/account.env',
      // The redirect after the closing quote of ssh writes a file on the operator's machine.
      `( umask 077; ssh <user>@<server> 'sudo cat /opt/rs-discord-bot/secrets/account.env' > "$HOME/account.env" )`,
      // The redirect inside the shell that rsbot runs is rsbot's.
      `ssh <user>@<server> "sudo -u rsbot -H bash -lc 'cat /opt/rs-discord-bot/deploy/systemd/rs-backup.timer > /home/rsbot/rs-backup.timer'"`,
      '( umask 027; openssl rand -hex 32 > /etc/rs-gamelink/token )',
      'sudo dd if=/dev/zero of=/opt/rs-discord-bot/data/zero bs=1k count=1',
    ];
    for (const c of caught) expect({ c, caught: rootCopiesFromCheckout(block(c)).length > 0 }).toEqual({ c, caught: true });
    for (const c of passed) expect({ c, found: rootCopiesFromCheckout(block(c)) }).toEqual({ c, found: [] });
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
    // An operator follows the sections of one mode: the guide installs one bot unit, and the rs-boxd
    // section puts its drop-in on the bot unit of split mode only.
    expect(deployServer).toContain('Install **one** of `rs-discord-bot-single.service`');
    for (const heading of Object.values(MODE_SECTIONS).flat()) expect({ heading, found: section(deployServer, heading) !== '' }).toEqual({ heading, found: true });
    const boxd = section(deployServer, '### Optional: socket-activated `rs-boxd`');
    expect(rootInstalls(boxd).map((i) => i.dest)).toContain('/etc/systemd/system/rs-discord-bot.service.d/boxd.conf');
    expect(boxd).not.toContain('rs-discord-bot-single');
    const checked = new Set<string>();
    for (const mode of ['one-process', 'split'] as const) {
      for (const { part, running, prose } of boxCheckSites(deployServer, mode)) {
        checked.add(part);
        expect({ mode, part, running }).toEqual({ mode, part, running: [] });
        expect(prose).toMatch(/\bbot is stopped\b/);
      }
    }
    expect(checked.size).toBeGreaterThan(1);
  });

  test('the box-check order keeps each bot unit running until a command stops that unit', () => {
    const guide = (...lines: string[]) => `The bot is stopped.\n\n\`\`\`bash\n${lines.join('\n')}\n\`\`\`\n`;
    const check = "ssh <user>@<server> \"sudo -u rsbot -H bash -lc 'cd /opt/rs-discord-bot && BOX_USER=rsbox \\$HOME/.bun/bin/bun scripts/box-check.ts'\"";
    const runningAtCheck = (...lines: string[]) => {
      // The sample has no section of either mode, so both operators follow all of it.
      const [oneProcess, split] = (['one-process', 'split'] as const).map((mode) => boxCheckSites(guide(...lines, check), mode).map((s) => s.running));
      expect(oneProcess).toEqual(split!);
      return split;
    };
    // Stopping the split-mode bot leaves the one-process bot running.
    expect(runningAtCheck('sudo systemctl enable --now rs-discord-bot-single', 'sudo systemctl stop rs-discord-bot')).toEqual([['rs-discord-bot-single.service']]);
    expect(runningAtCheck('sudo systemctl start rs-discord-bot rs-discord-bot-single', "ssh <user>@<server> 'sudo systemctl stop rs-discord-bot-single'")).toEqual([['rs-discord-bot.service']]);
    expect(runningAtCheck('sudo systemctl restart rs-discord-bot-single', 'sudo systemctl stop rs-discord-bot*')).toEqual([[]]);
    expect(runningAtCheck('sudo systemctl enable --now rs-discord-bot', 'sudo systemctl disable --now rs-discord-bot.service')).toEqual([[]]);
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

  test('update step 6 takes a backup after the stop of the bot and before the first start of the new build, and names it as the way back', () => {
    // The first start of a new build can migrate bot.sqlite, and an older build refuses the new schema.
    const update = section(deployServer, '## Update a running server');
    const cmds = codeBlocks(update).flatMap((b) => commands(b.body));
    const stop = cmds.findIndex((c) => /\bsystemctl stop rs-discord-bot\b/.test(c));
    const backup = cmds.findIndex((c) => /\bsystemctl start rs-backup\.service\b/.test(c));
    const start = cmds.findIndex((c) => /\bsystemctl (?:re)?start [^;&]*rs-discord-bot\b/.test(c));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(backup).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(backup);
    // systemctl waits for a oneshot unit and fails with it, so the command tells whether the backup worked.
    expect(read('deploy/systemd/rs-backup.service')).toMatch(/^Type=oneshot$/m);
    const step6 = update.slice(update.indexOf('\n6. '), update.indexOf('\n7. '));
    // An older commit is no fast-forward, so git refuses the plain push of step 2.
    for (const words of ['Go on only if this command succeeds', 'an older build then refuses to open it', '[restore](#restore-a-backup) that archive', 'Add `--force` to the `git push` of step 2']) {
      expect({ words, named: step6.includes(words) }).toEqual({ words, named: true });
    }
  });

  test('update step 6 and restore step 7 clear the count of failed starts before each start of the bot and gamelink', () => {
    // After 3 failed starts in 10 minutes, systemd refuses the start of the operator too, just when the cause is gone.
    for (const unit of ['rs-discord-bot', 'rs-discord-bot-single', 'rs-gamelink', 'rs-gamelink@']) {
      expect(read(`deploy/systemd/${unit}.service`)).toMatch(/^StartLimitIntervalSec=600\nStartLimitBurst=3$/m);
    }
    const named = (c: string, verb: string) => [...c.matchAll(new RegExp(`\\bsystemctl ${verb} ([\\w@. -]+)`, 'g'))].flatMap((m) => m[1]!.trim().split(/\s+/)).sort();
    const starts = (heading: string) => codeBlocks(section(deployServer, heading)).flatMap((b) => commands(b.body))
      .map((c) => c.replace(/\s+# .*$/, '')).filter((c) => /\bsystemctl (?:re)?start [^;&]*rs-(?:discord-bot|gamelink)/.test(c));
    const restore = starts('### Restore a backup');
    for (const cmds of [starts('## Update a running server'), restore]) {
      expect(cmds.flatMap((c) => named(c, 'reset-failed'))).toContain('rs-discord-bot-single');
      for (const c of cmds) {
        // With ";": reset-failed fails for a unit that is not loaded, and the start must still run.
        expect(c).toMatch(/systemctl reset-failed [\w@. -]+; /);
        expect({ c, reset: named(c, 'reset-failed') }).toEqual({ c, reset: named(c, '(?:re)?start') });
      }
    }
    // The short form in the header of server-backup.sh has the same commands, but for the per-guild one.
    const backup = read('scripts/server-backup.sh');
    const header = backup.slice(backup.indexOf('#   7. Start'), backup.indexOf('#   server-backup.sh restore-gamelink-etc DIR'));
    const short = header.split('\n').filter((l) => /^# {8}\S/.test(l)).map((l) => l.slice(1).trim());
    expect(short.filter((c) => c.includes('reset-failed'))).toEqual(restore.filter((c) => !c.includes('@')));

    const row = lineWith(section(running, '## Troubleshooting'), 'Start request repeated too quickly');
    expect(row).toContain('`sudo systemctl reset-failed <unit>; sudo systemctl start <unit>`');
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

describe('the shellcheck rule of CI and the contributor docs', () => {
  test('no check is disabled in a .shellcheckrc or on the command line, each inline disable gives its reason, and CI, CONTRIBUTING.md and the PR template say so', () => {
    // shellcheck reads a .shellcheckrc from the directory of each script and from its parents.
    for (const dir of ['', 'scripts']) expect({ dir, rc: existsSync(join(ROOT, dir, '.shellcheckrc')) }).toEqual({ dir, rc: false });
    const ci = read('.github/workflows/ci.yml').split('\n');
    const runs = ci.filter((l) => /^\s*(?:- )?run:.*\bshellcheck\b/.test(l));
    expect(runs.map((l) => l.trim())).toEqual(['- run: shellcheck --version && shellcheck scripts/*.sh']);
    // An inline directive is `# shellcheck disable=SC1234`, then `# <reason>` on the same line.
    let inline = 0;
    for (const f of readdirSync(join(ROOT, 'scripts')).filter((n) => n.endsWith('.sh'))) {
      for (const l of read(`scripts/${f}`).split('\n').filter((x) => /#\s*shellcheck\s+disable=/.test(x))) {
        inline++;
        expect({ f, l, reason: /#\s*shellcheck\s+disable=SC\d{4}(?:,SC\d{4})*\s+#\s*\S/.test(l) }).toEqual({ f, l, reason: true });
      }
    }
    expect(inline).toBeGreaterThan(0);
    // The comment lines right above the shellcheck step of CI.
    let from = ci.indexOf(runs[0]!);
    while (from > 0 && ci[from - 1]!.trimStart().startsWith('#')) from--;
    const comment = ci.slice(from, ci.indexOf(runs[0]!)).map((l) => l.trim().replace(/^#\s?/, '')).join(' ');
    const texts = [
      ['ci.yml', comment],
      ['CONTRIBUTING.md', lineWith(read('CONTRIBUTING.md'), 'also run `shellcheck scripts/*.sh`')],
      ['PULL_REQUEST_TEMPLATE.md', lineWith(read('.github/PULL_REQUEST_TEMPLATE.md'), '`shellcheck scripts/*.sh`')],
    ] as const;
    for (const [where, text] of texts) {
      for (const words of ['.shellcheckrc', 'on the command line', 'shellcheck disable=', 'reason']) {
        expect({ where, words, named: text.includes(words) }).toEqual({ where, words, named: true });
      }
    }
  });
});

describe('the game host', () => {
  test('the settings row of running-the-bot.md and the comment of .env.example give the RS_SERVER_HOST rule that the configuration applies', () => {
    const base = { RS_ACCOUNT: 'mybot1', RS_PASSWORD: 'x' };
    // ASCII white space around the name is dropped first, then trailing dots; the name is turned to lower case.
    // So a dot before a trailing space stays, and the space is refused.
    expect(loadConfig({ ...base, RS_SERVER_HOST: '\t Game-1.Example.org.. \r\n' }).serverHost).toBe('game-1.example.org');
    expect(() => loadConfig({ ...base, RS_SERVER_HOST: 'game.example.org. .' })).toThrow(ConfigError);
    // Only ASCII letters, digits, dots and hyphens, starting and ending with a letter or digit.
    for (const bad of ['game_1.example.org', 'game.example.org:7443', '[2001:db8::1]', '-game.example.org', 'game-.example.org-', 'bücher.example.org', ' game.example.org']) {
      expect(() => loadConfig({ ...base, RS_SERVER_HOST: bad })).toThrow(new ConfigError('RS_SERVER_HOST must be a host name: letters, digits, dots and hyphens'));
    }
    // The comment lines right above the commented-out setting.
    const env = read('.env.example').split('\n');
    const at = env.findIndex((l) => l.startsWith('#RS_SERVER_HOST='));
    expect(at).toBeGreaterThan(0);
    let from = at;
    while (from > 0 && env[from - 1]!.startsWith('# ')) from--;
    const comment = env.slice(from, at).map((l) => l.slice(2)).join(' ');
    const row = lineWith(running, '| `RS_SERVER_HOST`');
    expect(row).toContain('`RS_SERVER_HOST` must be a host name');
    for (const [where, text] of [['.env.example', comment], ['running-the-bot.md', row]] as const) {
      for (const words of ['ASCII letters, digits, dots and hyphens', 'starts and ends with a letter or digit', 'no underscore, port or IPv6 literal', 'ASCII white space around it is dropped first, then trailing dots', 'lower case']) {
        expect({ where, words, named: text.includes(words) }).toEqual({ where, words, named: true });
      }
    }
  });

  test('development.md and security.md give the RS_SERVER_HOST rule that the configuration and the server firewall apply', () => {
    const base = { RS_ACCOUNT: 'mybot1', RS_PASSWORD: 'x' };
    // Checked after trimming, lower case and dropping trailing dots.
    expect(loadConfig({ ...base, RS_SERVER_HOST: ' Game-1.Example.org.. ' }).serverHost).toBe('game-1.example.org');
    for (const bad of ['[2001:db8::1]', 'game_1.example.org', '-game.example.org']) {
      expect(() => loadConfig({ ...base, RS_SERVER_HOST: bad })).toThrow(new ConfigError('RS_SERVER_HOST must be a host name: letters, digits, dots and hyphens'));
    }
    // The firewall stops on any other name, so it builds game egress rules only for such names.
    const fw = read('scripts/server-firewall.sh');
    expect(fw).toContain('=~ ^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$ ]] || die "not a host name');
    const row = lineWith(read('docs/development.md'), '| `RS_SERVER_HOST` |');
    const bullet = lineWith(security, '`RS_SERVER_HOST` must be a host name');
    for (const [where, text] of [['development.md', row], ['security.md', bullet]] as const) {
      for (const words of ['letters, digits, dots and hyphens', 'starts and ends with a letter or digit', 'trims', 'lower case', 'trailing dots', 'IPv6 literal', 'underscore', 'firewall']) {
        expect({ where, words, named: text.includes(words) }).toEqual({ where, words, named: true });
      }
    }
    // The firewall error names the setting and where the value came from (the environment, a file or
    // the default); the revision check error names the setting only. Neither prints the value.
    expect(fw).toContain('|| die "not a host name: RS_SERVER_HOST in ${from[$i]}"');
    const rev = read('scripts/server-revision-check.sh');
    expect(rev).toContain('is_host_name "$host" || die "RS_SERVER_HOST must be a host name: letters, digits, dots and hyphens"');
    for (const [script, src] of [['server-firewall.sh', fw], ['server-revision-check.sh', rev]] as const) {
      for (const [error] of src.matchAll(/\bdie "[^"]*RS_SERVER_HOST[^"]*"/g)) {
        expect({ script, error, value: /\$\{?(?:h|host|hosts)\b/.test(error) }).toEqual({ script, error, value: false });
      }
    }
    for (const words of ['the firewall with an error that names `RS_SERVER_HOST` and where it came from', 'the revision check with one that names `RS_SERVER_HOST` only', 'Neither error prints the value']) {
      expect({ words, named: bullet.includes(words) }).toEqual({ words, named: true });
    }
    // Each sentence of the settings row is about its own subject: the revision check sits with the
    // firewall, and the refusal of the retired host is the configuration's alone.
    expect(() => loadConfig({ ...base, RS_SERVER_HOST: 'rs-sdk-demo.fly.dev' })).toThrow(new ConfigError('RS_SERVER_HOST names a retired host; use rs-sdk.maxbittker.com'));
    for (const src of [fw, rev]) expect(src).not.toContain('rs-sdk-demo.fly.dev');
    const sentences = row.split('|')[4]!.trim().split(/(?<=\.) (?=[A-Z`])/);
    const fwAt = sentences.findIndex((s) => s.includes('`scripts/server-firewall.sh`'));
    const revAt = sentences.findIndex((s) => s.includes('`scripts/server-revision-check.sh`'));
    expect({ fwAt, nextToFirewall: revAt === fwAt || revAt === fwAt + 1 }).toEqual({ fwAt, nextToFirewall: true });
    const retired = sentences.find((s) => s.includes('`rs-sdk-demo.fly.dev`')) ?? '';
    expect(retired).toStartWith('The configuration ');
  });
});

describe('the weekly audit workflow', () => {
  test('development.md and security.md give the 60-day rule for a scheduled workflow with its public-repository condition', () => {
    expect(read('.github/workflows/audit.yml')).toMatch(/^\s*schedule:\s*$/m);
    for (const rel of ['docs/development.md', 'docs/security.md']) {
      const sentence = lineWith(read(rel), 'turns off a scheduled workflow after 60 days');
      expect({ rel, public: sentence.includes('In a public repository, GitHub turns off a scheduled workflow after 60 days') }).toEqual({ rel, public: true });
    }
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

  test('the ALERT_CHANNEL_ID notes say that the alert for a detached guild goes only to the log while it is unset', () => {
    // sendNotice falls back to the guild channel it is given; detachGuild gives none.
    const main = read('src/bot/main.ts').replace(/\s+/g, ' ');
    expect(main).toContain('const targetId = cfg.alertChannelId ?? guildChannelId;');
    const detachAt = main.indexOf('const detachGuild = async');
    const detach = main.slice(detachAt, main.indexOf('const stopped = g.stop()', detachAt));
    expect({ noChannel: /\bvoid sendNotice\( `detach:\$\{g\.name\}`, `[^`]*`, \);/.test(detach) }).toEqual({ noChannel: true });
    // The comment lines right above the commented-out setting.
    const env = read('.env.example').split('\n');
    const at = env.findIndex((l) => l.startsWith('#ALERT_CHANNEL_ID='));
    let from = at;
    while (from > 0 && env[from - 1]!.startsWith('# ')) from--;
    const comment = env.slice(from, at).map((l) => l.slice(2)).join(' ');
    for (const l of [comment, lineWith(running, '| `ALERT_CHANNEL_ID` |')]) {
      expect({ l, detached: /\bdetached guild\b[^.]*\bonly\b[^.]*\blog\b|\bonly\b[^.]*\blog\b[^.]*\bdetached guild\b/.test(l) }).toEqual({ l, detached: true });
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

test('D-299: security.md and the deploy guide say, as the deploy-check header does, that only the file itself is not followed', () => {
  // O_NOFOLLOW guards the last path component only, so a symbolic link in a directory above the file is still followed.
  expect(deployCheck).toContain('iflag=nofollow,nonblock');
  expect(deployCheck).toContain('A symbolic link in a directory above that file is still followed.');
  expect(lineWith(security, 'reads each checkout file through one open')).toContain('a symbolic link in a directory above it is still followed');
  expect(lineWith(deployServer, '| `scripts/server-deploy-check.sh`')).toContain('A symbolic link in a directory above that file is still followed.');
});

test('D-300: development.md and security.md give the plain-URL rule that loadConfig applies to the game URLs', () => {
  const base = { RS_ACCOUNT: 'mybot1', RS_PASSWORD: 'x', RS_SERVER_HOST: 'game.example.org' };
  expect(() => loadConfig({ ...base, RS_GATEWAY_URL: 'wss://game.example.org\\gateway' })).toThrow(new ConfigError('RS_GATEWAY_URL must be a plain URL: a lower-case scheme://host in printable ASCII, with no backslash or space'));
  expect(() => loadConfig({ ...base, RS_BOT_PAGE_URL: 'https:/game.example.org/bot' })).toThrow(new ConfigError('RS_BOT_PAGE_URL must be a plain URL: a lower-case scheme://host in printable ASCII, with no backslash or space'));
  expect(() => loadConfig({ ...base, RS_BOT_PAGE_URL: 'HTTPS://game.example.org/bot' })).toThrow(ConfigError);
  expect(() => loadConfig({ ...base, RS_BOT_PAGE_URL: 'https://game.example.org/b\u00a0ot' })).toThrow(ConfigError);
  expect(() => loadConfig({ ...base, RS_BOT_PAGE_URL: 'https://game.example%2Eorg/bot' })).toThrow(new ConfigError('RS_BOT_PAGE_URL must write its host as the URL parser reads it: one @ at most before it, and no percent escape'));
  const rule = 'in printable ASCII, with the scheme in lower case, no backslash, space or # fragment, and the host written as the URL parser reads it (one @ at most before it, no percent escape)';
  const dev = read('docs/development.md');
  for (const name of ['RS_GATEWAY_URL', 'RS_BOT_PAGE_URL']) {
    expect(lineWith(dev, `| \`${name}\` |`)).toContain(`\`scheme://host\` ${rule}`);
  }
  expect(lineWith(security, '`RS_GATEWAY_URL` must be `wss://`')).toContain(`plain \`scheme://host\` text ${rule}`);
  // D-309: the settings row of running-the-bot.md and both URL comments of .env.example say it too.
  expect(lineWith(running, '| `RS_SERVER_HOST`, `RS_GATEWAY_URL`, `RS_BOT_PAGE_URL` |')).toContain(`plain \`scheme://host\` text ${rule}`);
  const env = read('.env.example');
  for (const name of ['RS_GATEWAY_URL', 'RS_BOT_PAGE_URL']) {
    const lines = env.split('\n');
    const at = lines.findIndex((l) => l.startsWith(`#${name}=`));
    let from = at;
    while (from > 0 && lines[from - 1]!.startsWith('# ')) from--;
    const comment = lines.slice(from, at).map((l) => l.slice(2)).join(' ');
    expect({ name, said: comment.includes(`Write it as plain \`scheme://host\` text ${rule}.`) }).toEqual({ name, said: true });
  }
});

test('D-318: the invite grants what the bot uses and no Manage Messages, and the boxUser and BOXD_SOCKET rows say that the bot refuses to start on a mismatch', () => {
  // F-120: the permission list itself, not only the sentence after it that names Pin Messages.
  // D-319: whole entries, so 'Send Messages in Threads' cannot stand in for 'Send Messages'.
  const list = running.match(/Grant these permissions: ([^.]*)\./)![1]!;
  const granted = list.split(/,\s*(?:and\s+)?|\s+and\s+/).map((s) => s.trim()).sort();
  // The bot checks this list at each start.
  const checked = [...read('src/discord/permissions.ts').matchAll(/\{ name: '([^']+)', flag: '/g)].map((m) => m[1]!);
  expect(granted).toEqual(checked.sort());
  expect(granted).toContain('Send Messages');
  // F-121: src/bot/config.ts refuses distinct per-guild boxUser values with BOXD_SOCKET.
  expect(read('src/bot/config.ts')).toContain("throw new ConfigError('BOXD_SOCKET runs every job as the BOX_USER of rs-boxd.service: set BOX_USER to it and leave each guild boxUser unset or equal to it')");
  expect(lineWith(running, '| `boxUser` |')).toContain('the bot refuses to start');
  expect(lineWith(running, '| `BOXD_SOCKET` | | unset |')).toContain('or the bot refuses to start');
  for (const [where, text] of [['running-the-bot.md', running], ['design.md', design], ['security.md', security], ['deploy-server.md', deployServer]] as const) {
    expect({ where, ignored: text.includes('ignored when `BOXD_SOCKET`') }).toEqual({ where, ignored: false });
  }
});
