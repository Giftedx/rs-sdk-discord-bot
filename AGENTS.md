# Agent Guide

Use canonical domain terms from [GLOSSARY.md](GLOSSARY.md) in code, docs, and commit messages.

## Context Pointers

- **Module seams and boundaries**: read [src/README.md](src/README.md) before adding files under `src/`, importing across domains, or debugging `bun run lint:boundaries`.
- **System architecture and rs-sdk assumptions**: read [docs/design.md](docs/design.md) before modifying orchestrator, gamelink, box, agent loop, or Discord behaviour.
- **Irreversible design choices**: read [docs/adr/](docs/adr/) before changing the split-mode gamelink seam, `BOX_USER` / `rs-boxd` isolation, or Chromium launch flags.
- **Trust boundaries and known gaps**: read [docs/security.md](docs/security.md) before touching secrets, proxy policy, box execution, or untrusted input, and update it when closing a gap.
- **Contribution rules and platform checks**: read [CONTRIBUTING.md](CONTRIBUTING.md) before committing shell, PowerShell, systemd, or `src/gamelink/game-tab.ts` changes.

## Hard Invariants

- **Run `bun run check` before committing**: all type, boundary, and test checks must pass. Set `RS_SKIP_BROWSER_TESTS=1` only on sandbox-restricted runners that block unprivileged user namespaces; run the full suite locally after changing `src/gamelink/game-tab.ts`.
- **Keep the Chromium sandbox enabled**: launch Chromium with its sandbox active in every code path, test, and CI job (`--no-sandbox` and `--disable-setuid-sandbox` are forbidden).
- **Keep secrets out of logs, errors, and command lines**: name only the environment variable in error text, strip query strings from navigation errors, pass game credentials only through `autoLogin`, and use `prooflocal`/`x` or `<account>` in examples.
- **Keep `vendor/` immutable**: leave `vendor/rs-sdk` untouched inside normal work; update the submodule pin only in a dedicated commit naming the old and new commits.
- **Keep game art out of the repository**: fetch item icons and read `vendor/` skill sprite sheets at runtime; include an open licence file alongside any bundled font or original asset.
