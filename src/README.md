# `src/` Module Layout and Boundaries

Each immediate directory under `src/` is a flat domain module (`src/<domain>/`). Production files and their `*.test.ts` files sit side-by-side at the domain root rather than in `lib/` or `tests/` subfolders. Shared test fakes and fixtures live in `src/testing/`.

## Follow an instruction

A player says `Try the west door once, then stop`. A locked door can end that request. For `Find a way inside` the same attempt falls short. Follow the [example test](bot/executor.test.ts) from the message to the result.

| Question | Read first | Check |
| --- | --- | --- |
| Did the bot hear a question or an instruction? | [Router](bot/router.ts) and [answers and offers](bot/answer.ts) | [Router tests](bot/router.test.ts) |
| Which facts does an answer get? | [Questions](bot/questions.ts) | [Router tests](bot/router.test.ts) |
| What does each request pass on its way into the queue? | [Submit](bot/submit.ts) | [Submit tests](bot/submit.test.ts) |
| What does a stop, a cancel or a reply to a request end? | [Stop](bot/stop.ts) | [Router tests](bot/router.test.ts) |
| Who can change the order? | [Votes](discord/queue-votes.ts) and [SQLite queue](orchestrator/db.ts) | [Queue tests](discord/queue-votes.test.ts) |
| What runs next? | [Wake rules](orchestrator/wakes.ts), [executor](bot/executor.ts) and [agent loop](agent/loop.ts) | [Guild simulations](bot/guild.test.ts) |
| How does a job reach the game? | [Job runner](box/job-runner.ts), [proxy](gamelink/proxy.ts) and [action policy](gamelink/policy.ts) | [Local smoke test](../docs/running-the-bot.md#smoke-test-without-discord) |
| What can the channel verify? | [Changes](events/diff.ts), [receipt](bot/receipt.ts) and [card renderer](cards/renderer.ts) | [Receipt tests](bot/receipt.test.ts) and [rendered samples](../docs/cards.md) |
| What does its message say after a stop, a crash or a change in the queue? | [Work message](bot/work-message.ts) and [next steps](bot/next-steps.ts) | [Guild simulations](bot/guild.test.ts), [next step tests](bot/next-steps.test.ts) and [random lives](bot/lives.test.ts) |

With the [SDK and dependencies](../CONTRIBUTING.md#setup), run the locked-door simulation from the project root.

```sh
bun --no-env-file test src/bot/executor.test.ts -t 'an attempt can succeed at a locked door'
```

The test checks **Done**, **Unsuccessful** and **Unverified** with a simulated job. See the [player’s view](../docs/playing-in-discord.md#read-the-result) and [process boundaries](../docs/design.md#5-architecture).

## Barrel Files Are Avoided

Import the specific domain file you need (for example `../events/diff` or `../gamelink/link`) instead of adding `index.ts` barrel re-exports. Explicit file imports keep dependency edges visible and stop tests from pulling unrelated side effects. They also let `dependency-cruiser` catch cycles and layering violations directly.

## Enforced Rules

`.dependency-cruiser.cjs` enforces these rules across `src/`:

- **No cycles (`no-circular`)**: The linter forbids dependency cycles within or across domains.
- **Bottom layers stay pure (`no-shared-to-domains`, `no-events-to-domains`, `no-measure-to-domains`, `no-measure-prod-to-domains`)**: `src/shared/` imports only within `src/shared/`. `src/events/` and `src/measure/` import only within themselves and `src/shared/`. Production code in `src/measure/` imports zero other domains.
- **Leaf domains stay isolated (`no-cards-to-domains`, `no-box-to-domains`, `no-discord-to-domains`)**: `src/cards/` and `src/box/` import only within themselves and `src/shared/`. `src/discord/` imports only within `src/discord/`, `src/cards/`, `src/events/`, and `src/shared/` (plus `src/testing/` in tests).
- **Gamelink split-mode isolation and entry-point seam (`no-gamelink-to-domains`, `bot-to-gamelink-entrypoints-only`)**: `src/gamelink/` imports only within `src/gamelink/`, `src/cards/`, `src/measure/`, and `src/shared/` (plus `src/testing/` in tests). This enforces ADR-0001 isolation from `bot`, `orchestrator`, `agent`, `box`, and `discord`. Production files in `src/bot/` import `src/gamelink/` only through `src/gamelink/link.ts` and `src/gamelink/client.ts`.
- **One-way agent and orchestrator layering (`no-agent-to-domains`, `no-orchestrator-to-domains`)**: `src/agent/` production code imports only within `src/agent/`, `src/box/`, and `src/shared/`. `src/orchestrator/` production code imports only within `src/orchestrator/`, `src/agent/`, `src/events/`, and `src/shared/`. This enforces one-way `orchestrator -> agent` layering.
- **Bot, deploy, and script test isolation (`no-bot-to-domains`, `no-deploy-to-domains`, `no-scripts-to-domains`)**: `src/bot/` must not import `src/deploy/`, `src/measure/`, or `src/scripts/`. `src/deploy/` and `src/scripts/` import only within themselves and `src/shared/` (plus `src/testing/` in tests, and `scripts/` outside `src/`).
- **Test isolation (`no-non-tests-to-testing`, `no-non-tests-to-test-files`)**: Production files must not import `src/testing/` or `*.test.ts`.

## Checking Boundaries

Run the boundary linter standalone or as part of the full pre-commit gate:

```bash
bun run lint:boundaries
bun run check
```
