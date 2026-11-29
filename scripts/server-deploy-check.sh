#!/usr/bin/env bash
# Read-only deployment drift check: compares the root-owned scripts, systemd units, Bun binary,
# and AppArmor profile installed on the server against the repository checkout, checks required
# units for split vs single mode, and runs systemd-analyze verify.
#
# Usage (from your own machine, piped over SSH):
#   ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
#
# Exit 0 when every installed artifact matches the repository and systemd-analyze verify passes.
# Exit 1 when any installed file differs from the repository, is missing, has unsafe permissions,
# or fails verify.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/rs-discord-bot}"
SBIN_DIR="${SBIN_DIR:-/usr/local/sbin}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
APPARMOR_FILE="${APPARMOR_FILE:-/etc/apparmor.d/rsbot-chrome-for-testing}"
SYSTEMD_ANALYZE="${SYSTEMD_ANALYZE:-systemd-analyze}"
BUN_BIN="${BUN_BIN:-/usr/local/bin/bun}"
STAT="${STAT:-stat}"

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

check_root_file() {
  local label="$1" path="$2" missing_kind="${3:-file}" info owner uid mode ok=1
  if [ ! -e "$path" ] && [ ! -L "$path" ]; then
    fail_msg "$label: missing $missing_kind $path"
    return 0
  fi
  if [ -L "$path" ] || [ ! -f "$path" ]; then
    fail_msg "$label: $path must be a regular non-symlink file"
    return 0
  fi
  info="$("$STAT" -c '%U %u %a' "$path" 2>/dev/null || true)"
  read -r owner uid mode <<<"$info"
  if [ -z "$mode" ]; then
    fail_msg "$label: cannot stat $path"
    return 0
  fi
  if [ "$owner" != root ] && [ "$uid" != 0 ]; then
    fail_msg "$label: $path is owned by $owner (uid $uid), must be root"
    ok=0
  fi
  if ! [[ "$mode" =~ ^[0-7]+$ ]]; then
    fail_msg "$label: unexpected mode '$mode' on $path"
    return 0
  fi
  if (( (8#$mode & 022) != 0 )) || (( (8#$mode & 06000) != 0 )); then
    fail_msg "$label: $path has unsafe mode $mode (must not be group/world writable or setuid/setgid)"
    ok=0
  fi
  if [ "$ok" -eq 1 ]; then
    say "ok     perm:$label (root mode $mode)"
  fi
}

check_optional_dropin() {
  local label="$1" installed="$2" repo="$3"
  [ -e "$installed" ] || [ -L "$installed" ] || return 0
  check_root_file "$label" "$installed" "drop-in"
  if [ -f "$installed" ] && [ ! -L "$installed" ]; then
    compare_sha "$label" "$installed" "$repo"
  fi
}

compare_sha "rs-server-firewall" "$SBIN_DIR/rs-server-firewall" "$APP_DIR/scripts/server-firewall.sh"
compare_sha "rs-server-backup" "$SBIN_DIR/rs-server-backup" "$APP_DIR/scripts/server-backup.sh"
compare_sha "rs-server-restore-test" "$SBIN_DIR/rs-server-restore-test" "$APP_DIR/scripts/server-restore-test.sh"
check_root_file "apparmor" "$APPARMOR_FILE" "installed file"
if [ -f "$APPARMOR_FILE" ] && [ ! -L "$APPARMOR_FILE" ]; then
  compare_sha "apparmor" "$APPARMOR_FILE" "$APP_DIR/deploy/apparmor/rsbot-chrome-for-testing"
fi

for f in "$SBIN_DIR"/rs-server-*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  name="${f##*/}"
  check_root_file "$name" "$f" "binary/script"
done

check_root_file "bun" "$BUN_BIN" "binary/script"
if [ -x "$BUN_BIN" ] && [ -r "$APP_DIR/scripts/server-bootstrap.sh" ]; then
  want_bun="$(grep -E '^BUN_VERSION=' "$APP_DIR/scripts/server-bootstrap.sh" | head -n 1 | cut -d= -f2- | tr -d '"\r' || true)"
  got_bun="$("$BUN_BIN" --version 2>/dev/null | head -n 1 | tr -d '\r' || true)"
  if [ -n "$want_bun" ]; then
    if [ "$got_bun" = "$want_bun" ]; then
      say "ok     bun-version ($got_bun)"
    else
      fail_msg "bun: $BUN_BIN version '$got_bun' != expected '$want_bun'"
    fi
  fi
fi

mode='unknown'
if [ -e "$SYSTEMD_DIR/rs-discord-bot.service" ] && [ -e "$SYSTEMD_DIR/rs-discord-bot-single.service" ]; then
  fail_msg "units: both split (rs-discord-bot.service) and single (rs-discord-bot-single.service) units are installed"
elif [ -e "$SYSTEMD_DIR/rs-discord-bot.service" ]; then
  mode='split'
elif [ -e "$SYSTEMD_DIR/rs-discord-bot-single.service" ]; then
  mode='single'
else
  fail_msg "units: neither rs-discord-bot.service nor rs-discord-bot-single.service is installed in $SYSTEMD_DIR"
fi

declare -a required_units=(
  rsbox-egress.service
  rsbox-egress-watch.service
  rsbox-egress-watch.timer
  rs-alert@.service
  rs-backup.service
  rs-backup.timer
  rs-revision-check.service
  rs-revision-check.timer
  rs-restore-test.service
  rs-restore-test.timer
)
declare -A optional_for_mode=(
  [rs-boxd.service]=1
  [rs-boxd.socket]=1
)
if [ "$mode" = split ]; then
  required_units+=(rs-discord-bot.service rsgame-egress.service rsgame-egress-refresh.service rsgame-egress.timer)
  optional_for_mode[rs-discord-bot-single.service]=1
  if [ -e "$SYSTEMD_DIR/rs-gamelink@.service" ]; then
    required_units+=(rs-gamelink@.service)
    optional_for_mode[rs-gamelink.service]=1
  else
    required_units+=(rs-gamelink.service)
    optional_for_mode[rs-gamelink@.service]=1
  fi
elif [ "$mode" = single ]; then
  required_units+=(rs-discord-bot-single.service)
  optional_for_mode[rs-discord-bot.service]=1
  optional_for_mode[rs-gamelink.service]=1
  optional_for_mode[rs-gamelink@.service]=1
  optional_for_mode[rsgame-egress.service]=1
  optional_for_mode[rsgame-egress-refresh.service]=1
  optional_for_mode[rsgame-egress.timer]=1
fi

for req in "${required_units[@]}"; do
  if [ ! -e "$SYSTEMD_DIR/$req" ] && [ ! -L "$SYSTEMD_DIR/$req" ]; then
    fail_msg "unit:$req: missing required $mode-mode unit in $SYSTEMD_DIR"
  fi
done

for repo_unit in "$APP_DIR/deploy/systemd"/{rs-,rsbox-,rsgame-}*.{service,timer,socket}; do
  [ -e "$repo_unit" ] || continue
  name="${repo_unit##*/}"
  if [ ! -e "$SYSTEMD_DIR/$name" ] && [ ! -L "$SYSTEMD_DIR/$name" ] && [ -z "${optional_for_mode[$name]:-}" ]; then
    # Avoid double-reporting if already caught in required_units loop.
    already=0
    for req in "${required_units[@]}"; do
      [ "$req" = "$name" ] && { already=1; break; }
    done
    if [ "$already" -eq 0 ]; then
      fail_msg "unit:$name: repository unit is not installed in $SYSTEMD_DIR"
    fi
  fi
done

declare -a verify_units=()
for installed in "$SYSTEMD_DIR"/{rs-,rsbox-,rsgame-}*.{service,timer,socket}; do
  [ -e "$installed" ] || [ -L "$installed" ] || continue
  name="${installed##*/}"
  check_root_file "unit:$name" "$installed" "unit"
  [ -f "$installed" ] && [ ! -L "$installed" ] || continue
  compare_sha "unit:$name" "$installed" "$APP_DIR/deploy/systemd/$name"
  case "$name" in
    *@*.service) ;;
    *.service|*.socket|*.timer) verify_units+=("$installed") ;;
  esac
done

check_optional_dropin "dropin:rs-discord-bot.service.d/boxd.conf" "$SYSTEMD_DIR/rs-discord-bot.service.d/boxd.conf" "$APP_DIR/deploy/systemd/rs-discord-bot-boxd.conf"
check_optional_dropin "dropin:ufw.service.d/rs-egress.conf" "$SYSTEMD_DIR/ufw.service.d/rs-egress.conf" "$APP_DIR/deploy/systemd/ufw-rs-egress.conf"

if [ "${#verify_units[@]}" -eq 0 ]; then
  fail_msg "units: no rs*.service files installed in $SYSTEMD_DIR"
elif command -v "$SYSTEMD_ANALYZE" >/dev/null 2>&1; then
  if "$SYSTEMD_ANALYZE" verify --man=no "${verify_units[@]}"; then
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
