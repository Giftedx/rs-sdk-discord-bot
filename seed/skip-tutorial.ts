// Skip the tutorial (up to 3 tries) and report where the player ends up
const MAX_MS = 3 * 60_000;
const MAX_TRIES = 3;
const deadline = Date.now() + MAX_MS;
let last = 'not tried';
let succeeded = false;
for (let i = 1; i <= MAX_TRIES && Date.now() < deadline && !helpers.shouldWrapUp(10_000); i++) {
  const r = await bot.skipTutorial();
  last = `try ${i}: ${r.success ? 'ok' : 'failed'} ${r.message ?? ''}`.trim();
  console.log(last);
  if (r.success) { succeeded = true; break; }
  await helpers.waitTicks(sdk, 5, { deadline });
}
const p = helpers.isAlive(sdk) ? sdk.getState()?.player : null;
if (!succeeded) return helpers.fail(`${last}; at (${p?.worldX}, ${p?.worldZ})`);
return `${last}; at (${p?.worldX}, ${p?.worldZ})`;
