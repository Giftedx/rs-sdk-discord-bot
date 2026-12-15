## Summary

<!-- Say what changed and why. Use the terms in GLOSSARY.md. -->
<!-- Fixes # (or Closes #) if this addresses an issue. -->

## What changed for the reader or player?

<!-- For docs, link the first affected step and give the expected result. For play, use an invented request and state what the account did and what a spectator saw. -->

## Checks run

<!-- Give the command, platform and result. Name any skips or failures. Distinguish fixtures, a local game and a live guild. -->
- [ ] `bun run check` passed (type check, module boundaries and tests)
- [ ] For changes to `src/gamelink/game-tab.ts`, the full `bun test` ran locally with Chromium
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
- [ ] Updated affected guides and examples, checked links and labelled sample output where applicable
