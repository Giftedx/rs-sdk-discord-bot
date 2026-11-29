## Summary

<!-- Say what changed and why. Use the terms in docs/design.md. -->

## Checks run

- [ ] `bunx tsc --noEmit` passed
- [ ] `bun test` passed (if `src/gamelink/game-tab.ts` changed, state that the full `bun test` ran locally)
- [ ] `shellcheck scripts/*.sh` passed (if any shell script changed)
- [ ] Added or updated tests for any change in behaviour

## Rules

- [ ] No secret, token, password, or API key in code, logs, or PR text
- [ ] No edits under `vendor/` (unless this pull request only updates the submodule pin)
- [ ] No `--no-sandbox` or `--disable-setuid-sandbox` flag
- [ ] No game art, sprites, screenshots, recordings, or game fonts
- [ ] No personal server address, host name, account name, or local path
- [ ] Updated affected documentation (`docs/security.md`, `docs/development.md`, `docs/running-the-bot.md`)
