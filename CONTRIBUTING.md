# Contributing

Thank you for your help. Before a large change, open an issue using the templates in [.github/ISSUE_TEMPLATE/](.github/ISSUE_TEMPLATE/) so that we can agree on the approach.

[docs/development.md](docs/development.md) has the tools, the local stack and the scripts.

## Setup

Clone with submodules so git fetches `vendor/rs-sdk`:

```bash
git clone --recurse-submodules https://github.com/Giftedx/rs-sdk-discord-bot.git
```

If you already cloned without submodules, run `git submodule update --init`.

Install dependencies:

```bash
bun install
```

Before running tests or scripts that launch Chromium, install Chrome for Testing once:

```bash
bunx puppeteer browsers install chrome
```

Follow `.editorconfig` and `.gitattributes`: UTF-8, LF line endings, 2-space indentation, and no trailing whitespace outside Markdown files.

## Checks

Run `bun run check` before each commit (shorthand for `bun run typecheck && bun run lint:boundaries && bun test --parallel`, which runs `tsc --noEmit`, `depcruise src`, and the tests in `src/` with one worker process per CPU core). All three must pass.

```bash
bun run check
```

- If Chromium stops with `No usable sandbox!` on your machine, read [docs/development.md#tests-that-launch-chromium](docs/development.md#tests-that-launch-chromium) or run `RS_SKIP_BROWSER_TESTS=1 bun test` instead of disabling the sandbox.

- If you change a shell script, also run `shellcheck scripts/*.sh`. It must pass with shellcheck 0.9.0 (the Ubuntu 24.04 package) or later, with no check disabled in a `.shellcheckrc` or on the command line. An inline `# shellcheck disable=` gives its reason after a second `#` on the same line. CI uses the shellcheck of the GitHub runner, whose version is not pinned.
- If you change `scripts/backup-pull.ps1`, also run `Invoke-ScriptAnalyzer -Path scripts/backup-pull.ps1 -EnableExit` in PowerShell.
- A change in behaviour needs a test.
- Test on the local stack rather than against the demo world or another operator's game server.
- If you change `src/gamelink/game-tab.ts`, run the full `bun test` on your own machine and say so in the pull request.
- The server-script tests in `src/deploy/` stub `id`, `runuser` and `chown`, so they pass as root and as a normal user. Root ignores file modes, so a test that removes a permission to provoke a failure can behave differently as root: run it as a normal user, or as root with the DAC capabilities dropped (`setpriv --inh-caps=-dac_override,-dac_read_search --bounding-set=-dac_override,-dac_read_search env RS_SKIP_BROWSER_TESTS=1 bun test <files>`).

CI has three jobs. `check` runs `bun audit --audit-level=high`, `tsc --noEmit`, `bun run lint:boundaries` (`depcruise src`), `shellcheck`, `systemd-analyze verify`, an `apparmor_parser` check of the Chrome AppArmor profile, and the tests that do not launch Chromium (`bun test --parallel` with `RS_SKIP_BROWSER_TESTS=1`), after it generates the `en_US.UTF-8` and `tr_TR.UTF-8` locales that the game-host, user-name, alert and revision-check tests also run under. `windows` runs `tsc --noEmit`, `bun run lint:boundaries`, `bun test` (`RS_SKIP_BROWSER_TESTS=1`), and `PSScriptAnalyzer` (`Invoke-ScriptAnalyzer`) on `scripts/backup-pull.ps1`. `browser-tests` runs `src/gamelink/game-tab.test.ts` and `src/gamelink/card-tab.test.ts` on Ubuntu with the Chromium sandbox on; no CI job launches Chromium on Windows. A separate workflow, `.github/workflows/audit.yml`, runs `bun audit --audit-level=high` weekly and on demand.

## Rules

1. **Keep secrets out of logs, errors, and commits.** Store game passwords, tokens, API keys, and private keys in ignored environment files (`secrets/` or `/etc/rs-gamelink/`), never in code, logs, or command lines.
   - Name only the environment variable in error text, never its value.
   - In navigation errors, name a URL by its origin and path only (no userinfo, query or fragment), and sign in via `gameClient.autoLogin()` rather than putting the password in the URL or on a command line.
   - Use the example values `prooflocal` and `x` for the local stack, and `mybot1` or `<account>` elsewhere.
2. **Leave `vendor/` untouched.** `vendor/rs-sdk` is a pinned submodule. Move the pin only in a dedicated commit whose message names the old and new commit SHAs.
   - Review the whole submodule diff before you move the pin. Its `learnings/`, `wiki/` and `sdk/API.md` reach the AI with no untrusted data tag, as part of the trusted knowledge pack, and its `sdk/runner.ts` and `sdk/formatter.ts` run in every job and in the orchestrator ([docs/security.md](docs/security.md#trust-boundary)).
   - In the same commit, update the pinned commit in `THIRD_PARTY_NOTICES.md`, `docs/design.md` (section 4) and `docs/development.md`. Check against the new source the files that name the old commit (the `knowledge/*.md` pages and `scripts/proof-script.ts`) and the client constants in `src/gamelink/policy.ts` (`LOGOUT_COMPONENT`, `INVENTORY_INTERFACE_ID`).
3. **Launch Chromium with its sandbox enabled.** Keep `--no-sandbox` and `--disable-setuid-sandbox` out of code, tests, and CI.
4. **Load game assets at runtime.** Fetch item icons and read `vendor/` skill sprite sheets at runtime rather than committing game art, sprites, screenshots, recordings, or game fonts. Include an open licence file beside any bundled font or original asset.
5. **Keep deployment details generic.** Use placeholders (`<server>`, `<user>`, `<account>`) instead of real server addresses, host names, account names, or local paths.
6. **Keep the documents true.** Match docs to built code and verified behaviour; when your change closes a known gap, remove that gap from [docs/security.md](docs/security.md).
7. **Write invisible characters as escapes.** A format character or another default-ignorable code point shows as nothing in a diff, yet it changes what a string holds or what a regular expression matches.
   - Write it as an escape such as `\u{200b}` in code, and by its number such as `U+200B` in prose.
   - Only U+FE0F right after an emoji and U+200D between two emoji stay literal, as in the emoji of the status card.
   - `src/deploy/source-text.test.ts` checks this and fails on any other literal one.

## Commit messages

- Start with an imperative verb: "Add", "Fix", "Remove".
- Keep the first line under 72 characters.
- Say what changed and why.
- Use the canonical terms in [GLOSSARY.md](GLOSSARY.md).

## Licence

Your contribution has the MIT licence of this project.
