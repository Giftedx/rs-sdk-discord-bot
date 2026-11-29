#!/usr/bin/env bash
# Read-only deployment drift check: compares the root-owned scripts, systemd units and AppArmor
# profile installed on the server against the repository checkout, and runs systemd-analyze verify.
#
# Usage (from your own machine, piped over SSH):
#   ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
#
# Exit 0 when every installed artifact matches the repository and systemd-analyze verify passes.
# Exit 1 when any installed file differs from the repository, is missing, or fails verify.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/rs-discord-bot}"
SBIN_DIR="${SBIN_DIR:-/usr/local/sbin}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
APPARMOR_FILE="${APPARMOR_FILE:-/etc/apparmor.d/rsbot-chrome-for-testing}"
SYSTEMD_ANALYZE="${SYSTEMD_ANALYZE:-systemd-analyze}"

say() { echo "rs-deploy-check: $*"; }
fail_msg() { echo "rs-deploy-check: DRIFT $*" >&2; drift=$((drift + 1)); }

[ -d "$APP_DIR" ] || { echo "rs-deploy-check: $APP_DIR does not exist" >&2; exit 1; }

drift=0

compare_sha() {
  local label="$1" installed="$2" repo="$3" inst_sha repo_sha
  if [ ! -e "$repo" ]; then
    fail_msg "$label: missing repository source $repo"
    return 0
  fi
  if [ ! -e "$installed" ]; then
    fail_msg "$label: missing installed file $installed"
    return 0
  fi
  inst_sha="$(sha256sum "$installed" | cut -d ' ' -f 1)"
  repo_sha="$(sha256sum "$repo" | cut -d ' ' -f 1)"
  if [ "$inst_sha" = "$repo_sha" ]; then
    say "ok     $label ($inst_sha)"
  else
    fail_msg "$label: installed $installed ($inst_sha) != repo $repo ($repo_sha)"
  fi
}

compare_sha "rs-server-firewall" "$SBIN_DIR/rs-server-firewall" "$APP_DIR/scripts/server-firewall.sh"
compare_sha "rs-server-backup" "$SBIN_DIR/rs-server-backup" "$APP_DIR/scripts/server-backup.sh"
compare_sha "apparmor" "$APPARMOR_FILE" "$APP_DIR/deploy/apparmor/rsbot-chrome-for-testing"

declare -a verify_units=()
for installed in "$SYSTEMD_DIR"/rs-*.service "$SYSTEMD_DIR"/rs-*.timer; do
  [ -e "$installed" ] || continue
  [ -f "$installed" ] || continue
  name="${installed##*/}"
  compare_sha "unit:$name" "$installed" "$APP_DIR/deploy/systemd/$name"
  case "$name" in
    *.service) verify_units+=("$installed") ;;
  esac
done

if [ "${#verify_units[@]}" -eq 0 ]; then
  fail_msg "units: no rs-*.service files installed in $SYSTEMD_DIR"
elif command -v "$SYSTEMD_ANALYZE" >/dev/null 2>&1; then
  if "$SYSTEMD_ANALYZE" verify "${verify_units[@]}"; then
    say "ok     systemd-analyze verify (${#verify_units[@]} units)"
  else
    fail_msg "systemd-analyze verify failed"
  fi
else
  say "skip   systemd-analyze not found on PATH"
fi

if [ "$drift" -eq 0 ]; then
  say "deploy check passed"
  exit 0
fi
say "deploy check failed: $drift issue(s)"
exit 1
