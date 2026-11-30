// @ts-check
// Module boundary and cycle enforcement for dependency-cruiser.
//
// `src/<domain>/` uses a flat module layout (no nested `lib/` or `tests/`
// subfolders): production files and `*.test.ts` sit side-by-side, and shared
// test helpers live in `src/testing/`. Barrel `index.ts` re-exports are
// avoided; callers import the specific domain file they need.

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      comment: "No dependency cycles across modules or domains.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-shared-to-domains",
      comment: "Shared primitives (src/shared/) sit at the bottom and may only import within src/shared/.",
      severity: "error",
      from: { path: "^src/shared/" },
      to: { path: "^src/(agent|bot|box|cards|deploy|discord|events|gamelink|measure|orchestrator|scripts|testing)/" },
    },
    {
      name: "no-events-to-domains",
      comment: "Event snapshot diffing (src/events/) may only import within src/events/ and src/shared/.",
      severity: "error",
      from: { path: "^src/events/" },
      to: { path: "^src/(agent|bot|box|cards|deploy|discord|gamelink|measure|orchestrator|scripts|testing)/" },
    },
    {
      name: "no-measure-to-domains",
      comment: "Process measurement (src/measure/) may only import within src/measure/ and src/shared/.",
      severity: "error",
      from: { path: "^src/measure/" },
      to: { path: "^src/", pathNot: "^src/(measure|shared)/" },
    },
    {
      name: "no-measure-prod-to-domains",
      comment: "Production code in src/measure/ must import zero other domains.",
      severity: "error",
      from: { path: "^src/measure/", pathNot: "\\.test\\.ts$" },
      to: { path: "^src/", pathNot: "^src/measure/" },
    },
    {
      name: "no-cards-to-domains",
      comment: "Card rendering (src/cards/) may only import within src/cards/ and src/shared/.",
      severity: "error",
      from: { path: "^src/cards/" },
      to: { path: "^src/", pathNot: "^src/(cards|shared)/" },
    },
    {
      name: "no-box-to-domains",
      comment: "Box execution (src/box/) may only import within src/box/ and src/shared/.",
      severity: "error",
      from: { path: "^src/box/" },
      to: { path: "^src/", pathNot: "^src/(box|shared)/" },
    },
    {
      name: "no-discord-to-domains",
      comment: "Discord UI/adapters (src/discord/) may only import within src/discord/, src/cards/, src/events/, and src/shared/ (plus src/testing/ in tests).",
      severity: "error",
      from: { path: "^src/discord/" },
      to: { path: "^src/", pathNot: "^src/(discord|cards|events|shared|testing)/" },
    },
    {
      name: "no-gamelink-to-domains",
      comment: "Gamelink (src/gamelink/) enforces ADR-0001 split-mode isolation: only src/gamelink/, src/cards/, src/measure/, and src/shared/ (plus src/testing/ in tests).",
      severity: "error",
      from: { path: "^src/gamelink/" },
      to: { path: "^src/", pathNot: "^src/(gamelink|cards|measure|shared|testing)/" },
    },
    {
      name: "no-agent-to-domains",
      comment: "Agent loop/knowledge (src/agent/) production code may only import within src/agent/, src/box/, and src/shared/ (1-way orchestrator -> agent layering).",
      severity: "error",
      from: { path: "^src/agent/", pathNot: "\\.test\\.ts$" },
      to: { path: "^src/", pathNot: "^src/(agent|box|shared)/" },
    },
    {
      name: "no-orchestrator-to-domains",
      comment: "Orchestrator (src/orchestrator/) production code may only import within src/orchestrator/, src/agent/, src/events/, and src/shared/.",
      severity: "error",
      from: { path: "^src/orchestrator/", pathNot: "\\.test\\.ts$" },
      to: { path: "^src/", pathNot: "^src/(orchestrator|agent|events|shared)/" },
    },
    {
      name: "bot-to-gamelink-entrypoints-only",
      comment: "Bot production code (src/bot/) may import src/gamelink/ only via its public entry points (link.ts, client.ts).",
      severity: "error",
      from: { path: "^src/bot/", pathNot: "\\.test\\.ts$" },
      to: { path: "^src/gamelink/", pathNot: "^src/gamelink/(link|client)\\.ts$" },
    },
    {
      name: "no-bot-to-domains",
      comment: "Bot wiring (src/bot/) may not import from src/deploy/, src/measure/, or src/scripts/.",
      severity: "error",
      from: { path: "^src/bot/" },
      to: { path: "^src/(deploy|measure|scripts)/" },
    },
    {
      name: "no-deploy-to-domains",
      comment: "Deploy tests/helpers (src/deploy/) may only import within src/deploy/ and src/shared/ (plus src/testing/ in tests).",
      severity: "error",
      from: { path: "^src/deploy/" },
      to: { path: "^src/", pathNot: "^src/(deploy|shared|testing)/" },
    },
    {
      name: "no-scripts-to-domains",
      comment: "Script test/helper modules (src/scripts/) may only import within src/scripts/ and src/shared/ (plus src/testing/ in tests).",
      severity: "error",
      from: { path: "^src/scripts/" },
      to: { path: "^src/", pathNot: "^src/(scripts|shared|testing)/" },
    },
    {
      name: "no-non-tests-to-testing",
      comment: "Production code must not import test helpers in src/testing/.",
      severity: "error",
      from: { pathNot: "\\.test\\.ts$|^src/testing/" },
      to: { path: "^src/testing/" },
    },
    {
      name: "no-non-tests-to-test-files",
      comment: "Production code must not import *.test.ts files.",
      severity: "error",
      from: { pathNot: "\\.test\\.ts$" },
      to: { path: "\\.test\\.ts$" },
    },
  ],
  options: {
    parser: "swc",
    doNotFollow: { path: "^(node_modules|vendor)/" },
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      extensions: [".ts", ".tsx", ".js", ".jsx", ".json"],
    },
  },
};
