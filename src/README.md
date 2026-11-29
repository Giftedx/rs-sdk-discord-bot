# `src/` Module Layout and Boundaries

Each immediate directory under `src/` is a flat domain module (`src/<domain>/`). Production files and their co-located `*.test.ts` files sit side-by-side at the domain root rather than in `lib/` or `tests/` subfolders, while shared test fakes and fixtures live in `src/testing/`.

## Barrel Files Are Avoided

Import the specific domain file you need (for example `../events/diff` or `../gamelink/link`) instead of adding `index.ts` barrel re-exports. Explicit file imports keep dependency edges visible, prevent tests and callers from pulling unrelated runtime side effects, and allow `dependency-cruiser` to catch cycles and layering violations directly.

## Enforced Rules

`.dependency-cruiser.cjs` enforces these rules across `src/`:

- **No cycles (`no-circular`)**: dependency cycles within or across domains are forbidden.
- **Cards stay presentation-only (`no-cards-to-discord`)**: `src/cards/` must not import `src/discord/`.
- **Box stays agent-free (`no-box-to-agent`)**: `src/box/` must not import `src/agent/`.
- **Gamelink stays bot-free (`no-gamelink-to-bot`)**: `src/gamelink/` must not import `src/bot/`; `src/bot/` talks to `src/gamelink/` through the `GuildLink` / `GameLink` seam in `src/gamelink/link.ts`.
- **Bottom layers stay pure (`no-shared-to-domains`, `no-events-to-domains`)**: `src/shared/` may import only within `src/shared/`; `src/events/` may import only within `src/events/` and `src/shared/`.
- **Test isolation (`no-non-tests-to-testing`, `no-non-tests-to-test-files`)**: production files must not import `src/testing/` or `*.test.ts`.

## Checking Boundaries

Run the boundary linter standalone or as part of the full pre-commit gate:

```bash
bun run lint:boundaries
bun run check
```
