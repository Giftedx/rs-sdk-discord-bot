#!/usr/bin/env bash
# Remove old Chrome for Testing copies. Run as root.
#
#   server-chrome-prune.sh            Dry run: list the versions under CHROME_ROOT and say which
#                                     ones the script would delete.
#   server-chrome-prune.sh --apply    Delete them.
#
# scripts/server-bootstrap.sh puts each version in CHROME_ROOT/<version>/chrome-linux64 and
# writes the one in use to RS_CHROME_PATH in /opt/rs-discord-bot/server.env. The script keeps
# that version and deletes all other version directories. It does not delete a version while a
# running process executes a file from it (a gamelink that has not restarted yet).
set -euo pipefail
# The C locale throughout: under tr_TR, [a-z] leaves out i, so a name with an i fails a check.
export LC_ALL=C

CHROME_ROOT="${CHROME_ROOT:-/opt/rs-chrome}"
SERVER_ENV="${SERVER_ENV:-/opt/rs-discord-bot/server.env}"
PROC_DIR="${PROC_DIR:-/proc}"

die() { echo "server-chrome-prune: $*" >&2; exit 1; }
say() { echo "server-chrome-prune: $*"; }

apply=no
case "${1:-}" in
  "") ;;
  --apply) apply=yes ;;
  *) echo "usage: $0 [--apply]" >&2; exit 2 ;;
esac
[ "$(id -u)" -eq 0 ] || die "run this script as root"
[ -d "$CHROME_ROOT" ] || die "$CHROME_ROOT does not exist"

# Read one NAME=value line without running the file.
read_env() {
  local line value file="${1:-$SERVER_ENV}"
  [ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || return 0
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?RS_CHROME_PATH=" "$file" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  value="${line#*=}"
  value="${value%$'\r'}"
  value="${value#"${value%%[![:space:]]*}"}"
  if [[ "$value" =~ ^\"([^\"]*)\"([[:space:]]*(#.*)?)?$ ]]; then
    value="${BASH_REMATCH[1]}"
  elif [[ "$value" =~ ^\'([^\']*)\'([[:space:]]*(#.*)?)?$ ]]; then
    value="${BASH_REMATCH[1]}"
  else
    [[ "$value" == \#* ]] && value=""
    value="${value%%[[:space:]]#*}"
    value="${value%"${value##*[![:space:]]}"}"
  fi
  printf '%s' "$value"
}

root="${CHROME_ROOT%/}"
GAMELINK_ENV="${GAMELINK_ENV:-/etc/rs-gamelink/gamelink.env}"
gl_path=""
if [ -e "$GAMELINK_ENV" ] || [ -L "$GAMELINK_ENV" ]; then
  if [ ! -f "$GAMELINK_ENV" ] || [ -L "$GAMELINK_ENV" ] || [ ! -r "$GAMELINK_ENV" ]; then
    die "$GAMELINK_ENV exists but cannot be read; nothing is deleted"
  fi
  gl_path="$(read_env "$GAMELINK_ENV")"
fi
srv_path="$(read_env "$SERVER_ENV")"

# In split mode gamelink runs the browser; keep any version referenced by RS_CHROME_PATH,
# GAMELINK_ENV, or SERVER_ENV, tracking each version and its source label.
version_for_path() {
  local path="$1" rest ver
  case "$path" in
    "$root"/*) ;;
    *) return 1 ;;
  esac
  rest="${path#"$root"/}"
  ver="${rest%%/*}"
  [[ "$ver" =~ ^[0-9A-Za-z._-]+$ ]] && [ "$ver" != . ] && [ "$ver" != .. ] || return 1
  [ -f "$path" ] && [ ! -L "$path" ] && [ -x "$path" ] || return 2
  printf '%s' "$ver"
}

declare -a keep_vers=() keep_srcs=()
add_keep() {
  local path="$1" src="$2" ver rc=0
  ver="$(version_for_path "$path")" || rc=$?
  if [ "$rc" -eq 1 ]; then
    die "$src ($path) is not a valid version under $root; nothing is deleted"
  elif [ "$rc" -ne 0 ]; then
    die "$src ($path) is not an executable file under $root; nothing is deleted"
  fi
  local i
  for (( i = 0; i < ${#keep_vers[@]}; i++ )); do
    if [ "${keep_vers[i]}" = "$ver" ]; then
      keep_srcs[i]="${keep_srcs[i]}, $src"
      return 0
    fi
  done
  keep_vers+=("$ver")
  keep_srcs+=("$src")
}

[ -z "${RS_CHROME_PATH:-}" ] || add_keep "$RS_CHROME_PATH" "RS_CHROME_PATH"
[ -z "$gl_path" ] || add_keep "$gl_path" "RS_CHROME_PATH of $GAMELINK_ENV"
[ -z "$srv_path" ] || add_keep "$srv_path" "RS_CHROME_PATH of $SERVER_ENV"
[ "${#keep_vers[@]}" -gt 0 ] || die "RS_CHROME_PATH is not set and not in $GAMELINK_ENV or $SERVER_ENV; nothing is deleted"

# The version directories that running processes execute from.
in_use() {
  local exe
  for exe in "$PROC_DIR"/[0-9]*/exe; do
    exe="$(readlink "$exe" 2>/dev/null || true)"
    case "$exe" in
      "$root"/*) rest="${exe#"$root"/}"; echo "${rest%%/*}" ;;
    esac
  done | sort -u
}
busy="$(in_use)"

removed=0
declare -a kept_vers=()
for dir in "$root"/*/; do
  [ -d "$dir" ] || continue
  dir="${dir%/}"
  name="${dir##*/}"
  size="$(du -sh "$dir" 2>/dev/null | cut -f1)"
  matched_src=""
  for (( i = 0; i < ${#keep_vers[@]}; i++ )); do
    if [ "${keep_vers[i]}" = "$name" ]; then
      matched_src="${keep_srcs[i]}"
      break
    fi
  done
  if [ -n "$matched_src" ]; then
    say "keep   $name ($size): in $matched_src"
    kept_vers+=("$name")
  elif [ -L "$dir" ]; then
    say "skip   $name: a symbolic link"
  elif grep -qxF -- "$name" <<<"$busy"; then
    say "skip   $name ($size): a running process executes from it"
  elif [ "$apply" = yes ]; then
    rm -rf --one-file-system -- "$dir"
    say "delete $name ($size): done"
    removed=$((removed + 1))
  else
    say "delete $name ($size): dry run, use --apply"
    removed=$((removed + 1))
  fi
done

# Clean stale .download.* staging dirs left behind by interrupted phase chrome runs.
for dir in "$root"/.download.*; do
  [ -e "$dir" ] || continue
  dir="${dir%/}"
  name="${dir##*/}"
  if [ -L "$dir" ]; then
    say "skip   $name: a symbolic link"
    continue
  fi
  [ -d "$dir" ] || continue
  size="$(du -sh "$dir" 2>/dev/null | cut -f1)"
  if grep -qxF -- "$name" <<<"$busy"; then
    say "skip   $name ($size): a running process executes from it"
  elif [ -n "$(find "$dir" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then
    if [ "$apply" = yes ]; then
      rm -rf --one-file-system -- "$dir"
      say "delete $name ($size): stale download dir, done"
      removed=$((removed + 1))
    else
      say "delete $name ($size): stale download dir (dry run, use --apply)"
      removed=$((removed + 1))
    fi
  else
    say "skip   $name ($size): recent download dir"
  fi
done

for want in "${keep_vers[@]}"; do
  found_want=no
  for got in "${kept_vers[@]+"${kept_vers[@]}"}"; do
    [ "$got" = "$want" ] && found_want=yes
  done
  [ "$found_want" = yes ] || die "the version $want of RS_CHROME_PATH is not a directory in $root"
done
if [ "$apply" = yes ]; then say "$removed deleted"; else say "$removed to delete (dry run)"; fi
