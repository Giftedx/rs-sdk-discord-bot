# Contributing

For a bug or a large change, [open an issue](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new/choose) so we can agree on an approach. For vulnerabilities, [report privately](SECURITY.md). Follow the [code of conduct](CODE_OF_CONDUCT.md).

## Find a starting point

You can help without a live guild, game account or API key. [Search existing issues](https://github.com/Giftedx/rs-sdk-discord-bot/issues) before you start.

| Pick one task | Where to start | What to show in your pull request |
| --- | --- | --- |
| Fix a confusing step | Follow [the guide](docs/README.md) from a fresh ZIP or clone. | Link the step. Give the first unexpected result and the corrected example. |
| Improve a Discord card | Compare [sample data](src/cards/samples.ts) with the [schema](src/cards/schema.ts) and [renderer](src/cards/renderer.ts). | [Render the samples](docs/cards.md#render-the-cards). Use only invented data and omit all game art. |
| Explain or test a vote | Read [the voting rules](docs/playing-in-discord.md#vote-cancel-or-stop) and [queue tests](src/discord/queue-votes.test.ts). | Give the queue order before and after one reaction. |
| Change a command or result | Start with [registration](src/bot/main.ts) and [trace an instruction](src/README.md#follow-an-instruction). | Give an invented conversation, the account action and the result another player should see. |

For a broken link or unclear step, [report a documentation problem](https://github.com/Giftedx/rs-sdk-discord-bot/issues/new?template=documentation.yml). Include no private messages or deployment details.

## Setup

1. [Clone with the pinned SDK](docs/development.md#fresh-clone). For an existing clone, [check the submodule](docs/development.md#existing-clone-without-the-sdk).
2. Use Bun 1.5.0. For the local game, follow the [Linux or WSL2 instructions](docs/development.md#prepare-linux-or-wsl2-ubuntu).
3. From the project root, install the dependencies and Chrome for Testing.

```sh
bun install --frozen-lockfile
bunx puppeteer browsers install chrome
```

For a first check, run the queue tests. A ZIP alone also supports this command with Bun.

```sh
bun --no-env-file test src/discord/queue-votes.test.ts
```

Expect `0 fail`. [Choose a focused check](docs/development.md#choose-a-check) for your change. Before you add imports, check the [module boundaries](src/README.md).

Follow `.editorconfig` and `.gitattributes`. Use UTF-8, LF line endings and two spaces for indentation. Avoid trailing whitespace outside Markdown files.

## Submit a pull request

1. Work on a branch in your fork. Keep the change focused on one problem.
2. Update the affected guides. Follow each edited link and run each example from its stated folder. Tests compare some sentences in the guides with the code, so run the [documentation check](docs/development.md#choose-a-check) after an edit.
3. Run the [checks](#checks) before you commit. Stage only the files for your change.
4. Open a pull request against `main`. Link the issue if one exists. [Describe your evidence](.github/PULL_REQUEST_TEMPLATE.md) and name any skips. Distinguish a simulation, a local game and a live guild.

## Checks

Before each commit, run the full check. It runs the type check, boundary lint and tests in sequence. All three must pass.

```sh
bun run check
```

If Chromium reports `No usable sandbox!`, see the [browser test guide](docs/development.md#tests-that-launch-chromium).
For a partial check, use `RS_SKIP_BROWSER_TESTS=1 bun test`, or in PowerShell `$env:RS_SKIP_BROWSER_TESTS='1'; bun test; Remove-Item Env:RS_SKIP_BROWSER_TESTS`. Report the skipped tests and keep the sandbox on.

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
   - In the same commit, run `bun scripts/build-links.ts`, so that the route planner knows the new ladders and caves.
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
