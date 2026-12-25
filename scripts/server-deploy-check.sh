#!/usr/bin/env bash
# Read-only deployment drift check: compares the root-owned scripts, systemd units, Bun binary,
# AppArmor profile, and (when rs-boxd.service is installed) the root-owned rs-boxd copy installed
# on the server against the repository checkout, checks required units for split vs single mode,
# checks that each installed rs-*.timer is active, and runs systemd-analyze verify.
#
# Usage (from your own machine, piped over SSH):
#   ssh <user>@<server> 'sudo bash -s --' < scripts/server-deploy-check.sh
#
# Exit 0 when every installed artifact matches the repository and systemd-analyze verify passes.
# Exit 1 when any installed file differs from the repository, is missing, has unsafe permissions,
# or fails verify, when an installed rs-*.timer is not active, or when a file of the checkout that it
# compares is not a regular file. It reads each such file through one open that neither follows a
# symbolic link nor waits on a FIFO, so a file that is swapped in during the check is reported as
# drift, and is never followed or waited on (a FIFO reads as empty).
# A symbolic link in a directory above that file is still followed.
set -euo pipefail
# The C locale throughout: under tr_TR, [a-z] leaves out i, so a name with an i fails a check.
export LC_ALL=C

APP_DIR="${APP_DIR:-/opt/rs-discord-bot}"
SBIN_DIR="${SBIN_DIR:-/usr/local/sbin}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
APPARMOR_FILE="${APPARMOR_FILE:-/etc/apparmor.d/rsbot-chrome-for-testing}"
SYSTEMD_ANALYZE="${SYSTEMD_ANALYZE:-systemd-analyze}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
BUN_BIN="${BUN_BIN:-/usr/local/bin/bun}"
STAT="${STAT:-stat}"
FIND="${FIND:-find}"
BOXD_LIB_DIR="${BOXD_LIB_DIR:-/usr/local/lib/rs-boxd}"
# The root-owned copy that rs-boxd.service runs: src/box/boxd.ts and every module it imports, at
# the same paths under BOXD_LIB_DIR. src/deploy/ops.test.ts checks that this is the import closure.
BOXD_FILES=(src/box/boxd.ts src/box/cgroup.ts src/box/supervise.ts src/shared/config.ts src/shared/job-limits.ts src/shared/runtime.ts)

say() { echo "rs-deploy-check: $*"; }
fail_msg() { echo "rs-deploy-check: DRIFT $*" >&2; drift=$((drift + 1)); }

[ -d "$APP_DIR" ] || { echo "rs-deploy-check: $APP_DIR does not exist" >&2; exit 1; }

drift=0

# True for a regular file that is not a symbolic link. Root runs this check, and rsbot can write the
# checkout, so the check reads only such files there: a plain read of a FIFO would hang, and of a
# symbolic link would make root read a file that the link names. read_once guards the read itself.
regular_file() { [ -f "$1" ] && [ ! -L "$1" ]; }

# Prints a file through one open that does not follow a final symbolic link (O_NOFOLLOW: the open
# fails) and does not wait on a FIFO (O_NONBLOCK: one with no writer reads as empty, one with a
# writer fails). regular_file filters first; this open also covers a file that rsbot swaps in after
# that check. Fails when the open or a read fails.
read_once() { dd if="$1" iflag=nofollow,nonblock status=none; }

# The SHA-256 of a file read through read_once. Fails, and prints nothing, when the read fails.
sha_once() {
  local sum
  sum="$(read_once "$1" | sha256sum)" || return 1
  printf '%s' "${sum%% *}"
}

compare_sha() {
  local label="$1" installed="$2" repo="$3" inst_sha repo_sha
  if [ ! -e "$repo" ] && [ ! -L "$repo" ]; then
    fail_msg "$label: missing repository source $repo"
    return 0
  fi
  if [ ! -e "$installed" ] && [ ! -L "$installed" ]; then
    fail_msg "$label: missing installed file $installed"
    return 0
  fi
  if ! regular_file "$repo"; then
    fail_msg "$label: repository source $repo is not a regular non-symlink file"
    return 0
  fi
  if ! regular_file "$installed"; then
    fail_msg "$label: installed $installed is not a regular non-symlink file"
    return 0
  fi
  if ! inst_sha="$(sha_once "$installed")"; then
    fail_msg "$label: cannot read installed $installed as a regular file"
    return 0
  fi
  if ! repo_sha="$(sha_once "$repo")"; then
    fail_msg "$label: cannot read repository source $repo as a regular file"
    return 0
  fi
  if [ "$inst_sha" = "$repo_sha" ]; then
    say "ok     $label ($inst_sha)"
  else
    fail_msg "$label: installed $installed ($inst_sha) != repo $repo ($repo_sha)"
  fi
}

# check_root_entry <label> <path> <missing kind> <f|d> [require_exec]: the path must exist, must not
# be a symbolic link, must be a regular file (f) or a directory (d), must be owned by root, and must
# not be group/world writable or setuid/setgid. With require_exec=1, the owner execute bit must also
# be set. Returns 1 after it reports drift, so that a caller can refuse to use the path; a caller that
# only reports appends || true.
check_root_entry() {
  local label="$1" path="$2" missing_kind="$3" type="$4" require_exec="${5:-0}" info owner uid mode ok=1
  if [ ! -e "$path" ] && [ ! -L "$path" ]; then
    fail_msg "$label: missing $missing_kind $path"
    return 1
  fi
  if [ "$type" = d ]; then
    if [ -L "$path" ] || [ ! -d "$path" ]; then
      fail_msg "$label: $path must be a non-symlink directory"
      return 1
    fi
  elif [ -L "$path" ] || [ ! -f "$path" ]; then
    fail_msg "$label: $path must be a regular non-symlink file"
    return 1
  fi
  info="$("$STAT" -c '%U %u %a' "$path" 2>/dev/null || true)"
  read -r owner uid mode <<<"$info"
  if [ -z "$mode" ]; then
    fail_msg "$label: cannot stat $path"
    return 1
  fi
  if [ "$owner" != root ] && [ "$uid" != 0 ]; then
    fail_msg "$label: $path is owned by $owner (uid $uid), must be root"
    ok=0
  fi
  if ! [[ "$mode" =~ ^[0-7]+$ ]]; then
    fail_msg "$label: unexpected mode '$mode' on $path"
    return 1
  fi
  if (( (8#$mode & 022) != 0 )) || (( (8#$mode & 06000) != 0 )); then
    fail_msg "$label: $path has unsafe mode $mode (must not be group/world writable or setuid/setgid)"
    ok=0
  fi
  if [ "$require_exec" -eq 1 ] && (( (8#$mode & 0100) == 0 )); then
    fail_msg "$label: $path has mode $mode (missing owner execute bit)"
    ok=0
  fi
  if [ "$ok" -ne 1 ]; then
    return 1
  fi
  say "ok     perm:$label (root mode $mode)"
}

check_root_file() { check_root_entry "$1" "$2" "${3:-file}" f; }
check_root_dir() { check_root_entry "$1" "$2" "${3:-directory}" d; }

check_optional_dropin() {
  local label="$1" installed="$2" repo="$3"
  [ -e "$installed" ] || [ -L "$installed" ] || return 0
  check_root_file "$label" "$installed" "drop-in" || true
  if [ -f "$installed" ] && [ ! -L "$installed" ]; then
    compare_sha "$label" "$installed" "$repo"
  fi
}

compare_sha "rs-server-firewall" "$SBIN_DIR/rs-server-firewall" "$APP_DIR/scripts/server-firewall.sh"
compare_sha "rs-server-backup" "$SBIN_DIR/rs-server-backup" "$APP_DIR/scripts/server-backup.sh"
compare_sha "rs-server-restore-test" "$SBIN_DIR/rs-server-restore-test" "$APP_DIR/scripts/server-restore-test.sh"
check_root_file "apparmor" "$APPARMOR_FILE" "installed file" || true
if [ -f "$APPARMOR_FILE" ] && [ ! -L "$APPARMOR_FILE" ]; then
  compare_sha "apparmor" "$APPARMOR_FILE" "$APP_DIR/deploy/apparmor/rsbot-chrome-for-testing"
fi

for f in "$SBIN_DIR"/rs-server-*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  name="${f##*/}"
  check_root_entry "$name" "$f" "binary/script" f 1 || true
done

# This script runs as root, and the version check runs BUN_BIN. It runs it only when BUN_BIN and
# its directory pass the checks, so only root can have written or replaced it.
bun_safe=1
check_root_file "bun" "$BUN_BIN" "binary/script" || bun_safe=0
check_root_dir "bun-dir" "$(dirname -- "$BUN_BIN")" || bun_safe=0
if [ "$bun_safe" -ne 1 ]; then
  say "skip   bun-version: $BUN_BIN failed the checks above, so it is not run"
elif [ ! -x "$BUN_BIN" ]; then
  fail_msg "bun: $BUN_BIN is not executable"
elif [ ! -e "$APP_DIR/scripts/server-bootstrap.sh" ] && [ ! -L "$APP_DIR/scripts/server-bootstrap.sh" ]; then
  say "skip   bun-version: no $APP_DIR/scripts/server-bootstrap.sh to read BUN_VERSION from"
elif ! regular_file "$APP_DIR/scripts/server-bootstrap.sh"; then
  fail_msg "bun-version: $APP_DIR/scripts/server-bootstrap.sh is not a regular non-symlink file"
elif [ -r "$APP_DIR/scripts/server-bootstrap.sh" ]; then
  if ! bootstrap="$(read_once "$APP_DIR/scripts/server-bootstrap.sh")"; then
    fail_msg "bun-version: cannot read $APP_DIR/scripts/server-bootstrap.sh as a regular file"
  else
    want_bun="$(grep -E '^BUN_VERSION=' <<<"$bootstrap" | head -n 1 | cut -d= -f2- | tr -d '"\r' || true)"
    got_bun="$("$BUN_BIN" --version 2>/dev/null | head -n 1 | tr -d '\r' || true)"
    if [ -z "$want_bun" ]; then
      fail_msg "bun-version: no BUN_VERSION= line in $APP_DIR/scripts/server-bootstrap.sh"
    elif [ "$got_bun" = "$want_bun" ]; then
      say "ok     bun-version ($got_bun)"
    else
      fail_msg "bun: $BUN_BIN version '$got_bun' != expected '$want_bun'"
    fi
  fi
fi

# rs-boxd.service runs as root, so it runs a root-owned copy, never the checkout that rsbot can
# write. The copy must hold exactly BOXD_FILES and their directories, root-owned, each file equal
# to the checkout.
if [ -e "$SYSTEMD_DIR/rs-boxd.service" ] || [ -L "$SYSTEMD_DIR/rs-boxd.service" ]; then
  declare -A boxd_expected=() boxd_dirs=()
  for rel in "${BOXD_FILES[@]}"; do
    boxd_expected[$rel]=1
    d="$rel"
    while [[ "$d" == */* ]]; do
      d="${d%/*}"
      boxd_expected[$d]=1
      boxd_dirs[$d]=1
    done
  done
  check_root_dir "rs-boxd:./" "$BOXD_LIB_DIR" || true
  for rel in "${!boxd_dirs[@]}"; do
    check_root_dir "rs-boxd:$rel/" "$BOXD_LIB_DIR/$rel" || true
  done
  for rel in "${BOXD_FILES[@]}"; do
    check_root_file "rs-boxd:$rel" "$BOXD_LIB_DIR/$rel" || true
    if [ -f "$BOXD_LIB_DIR/$rel" ] && [ ! -L "$BOXD_LIB_DIR/$rel" ]; then
      compare_sha "rs-boxd:$rel" "$BOXD_LIB_DIR/$rel" "$APP_DIR/$rel"
    fi
  done
  if [ -d "$BOXD_LIB_DIR" ] && [ ! -L "$BOXD_LIB_DIR" ]; then
    while IFS= read -r -d '' entry; do
      if [ -z "${boxd_expected[${entry#"$BOXD_LIB_DIR"/}]:-}" ]; then
        fail_msg "rs-boxd: unexpected $entry"
      fi
    done < <(find "$BOXD_LIB_DIR" -mindepth 1 -print0)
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

# rs-gamelink runs the checkout as rsgame, which is not the owner of it. A file that others cannot
# read stops the unit at its next start, so report it before the restart. data/, secrets/ and the env
# file stay private. A symbolic link has no mode of its own, so find checks only files and directories.
if [ "$mode" = split ]; then
  declare -a run_paths=()
  for rel in src vendor node_modules package.json tsconfig.json bunfig.toml; do
    [ -e "$APP_DIR/$rel" ] && run_paths+=("$APP_DIR/$rel")
  done
  if ! unreadable="$("$FIND" "$APP_DIR" -maxdepth 0 ! -perm -005 -print &&
    "$FIND" "${run_paths[@]}" \( -type d ! -perm -005 -o -type f ! -perm -004 \) -print)"; then
    fail_msg "read-access: cannot list the files under $APP_DIR"
  elif [ -n "$unreadable" ]; then
    fail_msg "read-access: rsgame cannot read $(wc -l <<<"$unreadable" | tr -d ' ') path(s), first: $(head -n 1 <<<"$unreadable")"
  else
    say "ok     read-access (rsgame can read the code)"
  fi
fi

declare -a verify_units=()
for installed in "$SYSTEMD_DIR"/{rs-,rsbox-,rsgame-}*.{service,timer,socket}; do
  [ -e "$installed" ] || [ -L "$installed" ] || continue
  name="${installed##*/}"
  check_root_file "unit:$name" "$installed" "unit" || true
  if [ ! -f "$installed" ] || [ -L "$installed" ]; then
    continue
  fi
  compare_sha "unit:$name" "$installed" "$APP_DIR/deploy/systemd/$name"
  case "$name" in
    *@*.service) ;;
    *.service|*.socket|*.timer) verify_units+=("$installed") ;;
  esac
done

# A stopped timer makes no unit fail, so no alert tells the operator that the backups, the restore
# test or the revision check ended. The restore steps stop these timers and start them again last.
if command -v "$SYSTEMCTL" >/dev/null 2>&1; then
  for installed in "$SYSTEMD_DIR"/rs-*.timer; do
    [ -e "$installed" ] || continue
    name="${installed##*/}"
    state="$("$SYSTEMCTL" is-active "$name" 2>/dev/null || true)"
    if [ "$state" = active ]; then
      say "ok     timer:$name (active)"
    else
      fail_msg "timer:$name: the timer is not active (${state:-unknown}). Start it with: systemctl enable --now $name"
    fi
  done
else
  say "skip   timers: $SYSTEMCTL not found on PATH"
fi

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
