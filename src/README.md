# `src/` Module Layout and Boundaries

Each immediate directory under `src/` is a flat domain module (`src/<domain>/`). Production files and their co-located `*.test.ts` files sit side-by-side at the domain root rather than in `lib/` or `tests/` subfolders, while shared test fakes and fixtures live in `src/testing/`.

## Barrel Files Are Avoided

Import the specific domain file you need (for example `../events/diff` or `../gamelink/link`) instead of adding `index.ts` barrel re-exports. Explicit file imports keep dependency edges visible, prevent tests and callers from pulling unrelated runtime side effects, and allow `dependency-cruiser` to catch cycles and layering violations directly.

## Enforced Rules

`.dependency-cruiser.cjs` enforces these rules across `src/`:

- **No cycles (`no-circular`)**: dependency cycles within or across domains are forbidden.
- **Bottom layers stay pure (`no-shared-to-domains`, `no-events-to-domains`, `no-measure-to-domains`, `no-measure-prod-to-domains`)**: `src/shared/` may import only within `src/shared/`; `src/events/` and `src/measure/` may import only within themselves and `src/shared/` (`src/measure/` production code imports zero other domains).
- **Leaf domains stay isolated (`no-cards-to-domains`, `no-box-to-domains`, `no-discord-to-domains`)**: `src/cards/` and `src/box/` may import only within themselves and `src/shared/`; `src/discord/` may import only within `src/discord/`, `src/cards/`, `src/events/`, and `src/shared/` (plus `src/testing/` in tests).
- **Gamelink split-mode isolation and entry-point seam (`no-gamelink-to-domains`, `bot-to-gamelink-entrypoints-only`)**: `src/gamelink/` may import only within `src/gamelink/`, `src/cards/`, `src/measure/`, and `src/shared/` (plus `src/testing/` in tests), enforcing ADR-0001 isolation from `bot`, `orchestrator`, `agent`, `box`, and `discord`. Production files in `src/bot/` may import `src/gamelink/` only through its entry points `src/gamelink/link.ts` and `src/gamelink/client.ts` (never internal modules).
- **One-way agent and orchestrator layering (`no-agent-to-domains`, `no-orchestrator-to-domains`)**: `src/agent/` production code may import only within `src/agent/`, `src/box/`, and `src/shared/`; `src/orchestrator/` production code may import only within `src/orchestrator/`, `src/agent/`, `src/events/`, and `src/shared/`, enforcing one-way `orchestrator -> agent` layering.
- **Bot, deploy, and script test isolation (`no-bot-to-domains`, `no-deploy-to-domains`, `no-scripts-to-domains`)**: `src/bot/` must not import `src/deploy/`, `src/measure/`, or `src/scripts/`; `src/deploy/` and `src/scripts/` may import only within themselves and `src/shared/` (plus `src/testing/` in tests, and `scripts/` outside `src/`).
- **Test isolation (`no-non-tests-to-testing`, `no-non-tests-to-test-files`)**: production files must not import `src/testing/` or `*.test.ts`.

## Checking Boundaries

Run the boundary linter standalone or as part of the full pre-commit gate:

```bash
bun run lint:boundaries
bun run check
```
