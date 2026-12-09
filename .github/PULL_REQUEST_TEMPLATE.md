## Summary

<!-- Say what changed and why. Use the terms in GLOSSARY.md. -->
<!-- Fixes # (or Closes #) if this addresses an issue. -->

## Checks run

- [ ] `bun run check` (`tsc --noEmit`, `bun run lint:boundaries`, and `bun test`) passed (or `RS_SKIP_BROWSER_TESTS=1 bun test` when Chromium cannot launch locally; if `src/gamelink/game-tab.ts` changed, state that the full `bun test` ran locally)
- [ ] `shellcheck scripts/*.sh` passed with shellcheck 0.9.0 or later, with no check disabled in a `.shellcheckrc` or on the command line, and each inline `# shellcheck disable=` gives its reason (if any shell script changed)
- [ ] `Invoke-ScriptAnalyzer -Path scripts/backup-pull.ps1 -EnableExit` passed (if `scripts/backup-pull.ps1` changed)
- [ ] `systemd-analyze verify` passed (if any file under `deploy/systemd/` changed)
- [ ] Added or updated tests for any change in behaviour (if applicable)

## Rules

- [ ] No secret, token, password, or API key in code, logs, or PR text
- [ ] No edits under `vendor/` (unless this pull request only updates the submodule pin, after a review of the whole submodule diff)
- [ ] No `--no-sandbox` or `--disable-setuid-sandbox` flag
- [ ] No game art, sprites, screenshots, recordings, or game fonts
- [ ] No personal server address, host name, account name, or local path
- [ ] Updated affected documentation under `docs/` (`design.md`, `development.md`, `deploy-server.md`, `running-the-bot.md`, `security.md`, `roadmap.md`, `measurements.md`)
