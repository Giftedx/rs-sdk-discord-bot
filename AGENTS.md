# Agent Guide

Use canonical domain terms from [GLOSSARY.md](GLOSSARY.md) in code, docs, and commit messages.

## Agent skills

### Issue tracker

Use [GitHub Issues](docs/agents/issue-tracker.md) for bugs and feature requests.

### Domain docs

Channel Plays has [one domain glossary and one decision record directory](docs/agents/domain.md).
Start with the player's conversation. Check what the bot heard, what the account did and what everyone could see.

## Context Pointers

- **Module seams and boundaries**: read [src/README.md](src/README.md) before adding files under `src/`, importing across domains, or debugging `bun run lint:boundaries`.
- **Architecture and rs-sdk assumptions**: read [docs/design.md](docs/design.md) before modifying orchestrator, gamelink, box, agent loop, or Discord behaviour.
- **Irreversible choices**: read [docs/adr/](docs/adr/) before changing the split-mode gamelink seam, `BOX_USER` / `rs-boxd` isolation, card-tab placement, or Chromium launch flags.
- **Trust boundaries and gaps**: read [docs/security.md](docs/security.md) before touching secrets, proxy policy, box execution, or untrusted input; update it when closing a gap.
- **Checks, examples, and platform rules**: read [CONTRIBUTING.md](CONTRIBUTING.md) before committing shell, PowerShell, systemd, or `src/gamelink/game-tab.ts` changes, or picking example values and CI overrides.

## Hard Invariants

- **Run `bun run check` before committing**: typecheck, boundary lint, and tests must pass (see [CONTRIBUTING.md](CONTRIBUTING.md#checks) for sandbox-restricted CI skips and `game-tab.ts` local runs).
- **Keep the Chromium sandbox enabled**: launch Chromium sandboxed in every code path, test, and CI job (`--no-sandbox` and `--disable-setuid-sandbox` are forbidden).
- **Keep secrets out of logs, errors, and command lines**: name only the environment variable in error text, strip query strings from navigation errors, and pass game credentials only through `autoLogin` (see [CONTRIBUTING.md](CONTRIBUTING.md#rules) for approved example values).
- **Keep `vendor/` immutable**: leave `vendor/rs-sdk` untouched during normal work; pin updates belong in a dedicated commit (see [CONTRIBUTING.md](CONTRIBUTING.md#rules)).
- **Keep game art out of the repository**: load item icons and `vendor/` skill sprites at runtime; include an open licence file with any bundled font or original asset.
