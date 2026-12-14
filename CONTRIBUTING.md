# Contributing

For a bug or a large change, [open an issue](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose) so we can agree on an approach. For vulnerabilities, [report privately](SECURITY.md). Follow the [code of conduct](CODE_OF_CONDUCT.md).

## Setup

1. Use Bun 1.4.5. Follow the [Linux or WSL2 instructions](docs/development.md#prepare-linux-or-wsl2-ubuntu) for the local game.
2. Check the [game files](docs/development.md#game-files). A source ZIP alone supports the [card preview](docs/cards.md#render-the-cards) and queue tests.
3. From the project root, install the dependencies and Chrome for Testing.

```sh
bun install --frozen-lockfile
bunx puppeteer browsers install chrome
```

## Find a starting point

- For a command, start with [registration](src/bot/main.ts), [routing](src/bot/router.ts) and the [player guide](docs/playing-in-discord.md).
- For a card, compare the [samples](src/cards/samples.ts) with the [schema](src/cards/schema.ts). Check the [rendered output](docs/cards.md).
- For a documentation change, follow each edited link. Run the example from the stated folder. Label sample data and identify any steps you could not test.

Check the [module boundaries](src/README.md) before you add imports. [Choose a focused check](docs/development.md#choose-a-check) while you work. In the pull request, distinguish local tests from live observations.

Follow `.editorconfig` and `.gitattributes`: UTF-8, LF line endings, 2-space indentation, and no trailing whitespace outside Markdown files.

## Checks

Before each commit, run the full check. It runs the type check, boundary lint and tests in sequence. All three must pass.

```sh
bun run check
```

If Chromium reports `No usable sandbox!`, see the [browser test guide](docs/development.md#tests-that-launch-chromium).
For a partial check, use `RS_SKIP_BROWSER_TESTS=1 bun test`. Report the skipped tests and keep the sandbox on.

- If you change behaviour, add a test. Use the local stack for game tests.
- If you change `src/gamelink/game-tab.ts`, run the full `bun test` locally. Include the result in the pull request.
- If you change a shell script, also run `shellcheck scripts/*.sh` with shellcheck 0.9.0 or later. Disable no check in a `.shellcheckrc` or on the command line. Each inline `# shellcheck disable=` needs a reason after a second `#` on the same line.
- If you change `scripts/backup-pull.ps1`, run `Invoke-ScriptAnalyzer -Path scripts/backup-pull.ps1 -EnableExit` in PowerShell.
- For a change to a systemd unit, see the [CI verification steps](.github/workflows/ci.yml). CI prepares the paths and checks the units and drop-ins together.

See [CI jobs and platform differences](docs/development.md#ci) for the Linux, Windows and browser checks.

<details>
<summary>Running server-script tests as root</summary>

The tests in `src/deploy/` stub `id`, `runuser` and `chown`. Root can bypass file permissions. If a test depends on denied access, use a normal user or drop the DAC capabilities for the test.

```sh
setpriv --inh-caps=-dac_override,-dac_read_search --bounding-set=-dac_override,-dac_read_search env RS_SKIP_BROWSER_TESTS=1 bun test src/deploy/server-scripts.test.ts
```

</details>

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
6. **Keep the documents true.** Match docs to built code and verified behaviour. If your change closes a known gap, update [docs/security.md](docs/security.md).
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
