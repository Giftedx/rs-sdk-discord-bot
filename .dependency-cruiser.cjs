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
      name: "no-cards-to-discord",
      comment: "Card rendering (src/cards/) must not depend on Discord formatting (src/discord/).",
      severity: "error",
      from: { path: "^src/cards/" },
      to: { path: "^src/discord/" },
    },
    {
      name: "no-box-to-agent",
      comment: "Box execution (src/box/) must not depend on the AI agent layer (src/agent/).",
      severity: "error",
      from: { path: "^src/box/" },
      to: { path: "^src/agent/" },
    },
    {
      name: "no-gamelink-to-bot",
      comment: "Gamelink (src/gamelink/) must not depend on the bot layer (src/bot/).",
      severity: "error",
      from: { path: "^src/gamelink/" },
      to: { path: "^src/bot/" },
    },
    {
      name: "no-shared-to-domains",
      comment: "Shared primitives (src/shared/) sit at the bottom and may only import within src/shared/.",
      severity: "error",
      from: { path: "^src/shared/" },
      to: { path: "^src/(agent|bot|box|cards|discord|events|gamelink|measure|orchestrator)/" },
    },
    {
      name: "no-events-to-domains",
      comment: "Event snapshot diffing (src/events/) may only import within src/events/ and src/shared/.",
      severity: "error",
      from: { path: "^src/events/" },
      to: { path: "^src/(agent|bot|box|cards|discord|gamelink|measure|orchestrator)/" },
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
