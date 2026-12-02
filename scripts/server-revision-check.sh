#!/usr/bin/env bash
# Daily check for a new client revision of the game server.
# deploy/systemd/rs-revision-check.timer runs it as rsbot.
#
# It fetches the bot page, computes its SHA-256 and compares the hash with the last hash in
# STATE_FILE (default /opt/rs-discord-bot/data/revision.txt). When the hash changes, it logs a
# line that starts with "REVISION CHANGED" (in the journal: journalctl -u rs-revision-check).
# A new revision can break the vendored rs-sdk; check the bot before you let it play.
#
# URL of the bot page: RS_BOT_PAGE_URL, else https://<RS_SERVER_HOST>/bot, else the demo world
# (the default of the bot). It reads RS_SERVER_HOST as the bot does (trimmed, in lower case,
# without trailing dots) and refuses a value that is not a host name. It logs a URL without its
# userinfo, query or fragment, and it puts no secret on a command line.
#
# Each name below comes from the environment when it is not empty there (RS_SERVER_HOST: not
# empty after the trim), else from the first of its files, in this order, that gives it a value.
# The script reads only these three names from the files (which also hold secrets), the last
# NAME=value line of each, without running a file:
#   RS_BOT_PAGE_URL: ENV_FILE, GAMELINK_ENV, ACCOUNT_ENV_FILE
#   RS_SERVER_HOST: ENV_FILE, GAMELINK_ENV, ACCOUNT_ENV_FILE
#   DATA_DIR: ENV_FILE (else data, under APP_DIR)
# ENV_FILE defaults to /opt/rs-discord-bot/secrets/bot.env, GAMELINK_ENV to
# /etc/rs-gamelink/gamelink.env and ACCOUNT_ENV_FILE to /opt/rs-discord-bot/secrets/account.env.
#
# On a changed hash it also:
#   - writes FLAG_FILE (default data/revision-changed): one line "<time> <old hash> <new hash>",
#     for the bot to read;
#   - writes RESTART_FILE (default data/revision-restart under APP_DIR). ExecStartPost= of
#     rs-revision-check.service then restarts rs-gamelink.service and any active
#     rs-gamelink@*.service instances (fresh clients), if they run, and removes the file.
#     This script runs as rsbot and cannot restart a unit itself;
#   - posts nothing to Discord: gamelink restarts by itself, so this is not for the operator.
#
# Exit status: 0 when the page did not change, or on the first run; 0 when it changed (the
# log line is the signal); 1 on an error.
set -euo pipefail
# The C locale keeps the sed and grep ranges ASCII: under tr_TR, [a-z] leaves out i, so a cachebust
# token with an i would be cut short and a routine game-server restart would look like a new revision.
export LC_ALL=C

APP_DIR="${APP_DIR:-/opt/rs-discord-bot}"
ENV_FILE="${ENV_FILE:-$APP_DIR/secrets/bot.env}"
GAMELINK_ENV="${GAMELINK_ENV:-/etc/rs-gamelink/gamelink.env}"
ACCOUNT_ENV_FILE="${ACCOUNT_ENV_FILE:-$APP_DIR/secrets/account.env}"

log() { echo "rs-revision-check: $*"; }
die() { echo "rs-revision-check: $*" >&2; exit 1; }

# Read one NAME=value line from the env file without running the file.
read_env() {
  local name="$1" file="${2:-$ENV_FILE}" line value
  [ -r "$file" ] || return 0
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$name=" "$file" | tail -n 1 || true)"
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

# A host name as loadConfig of src/shared/config.ts reads it: trimmed, in lower case, and
# without trailing dots. A copy of normalize_host in server-firewall.sh (src/deploy/ops.test.ts
# checks that the two are the same).
normalize_host() {
  local LC_ALL=C h="$1"
  h="${h#"${h%%[![:space:]]*}"}"
  h="${h%"${h##*[![:space:]]}"}"
  h="${h,,}"
  while [[ "$h" == *. ]]; do h="${h%.}"; done
  printf '%s' "$h"
}

# The host rule of loadConfig for a normalised host, in the C locale so that [a-z] is ASCII.
is_host_name() {
  local LC_ALL=C
  [[ "$1" =~ ^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$ ]]
}

DATA_DIR="${DATA_DIR:-$(read_env DATA_DIR "$ENV_FILE")}"
DATA_DIR="${DATA_DIR:-data}"
[[ "$DATA_DIR" = /* ]] || DATA_DIR="$APP_DIR/$DATA_DIR"
STATE_FILE="${STATE_FILE:-$DATA_DIR/revision.txt}"
FLAG_FILE="${FLAG_FILE:-$DATA_DIR/revision-changed}"
RESTART_FILE="${RESTART_FILE:-$APP_DIR/data/revision-restart}"

url="${RS_BOT_PAGE_URL:-$(read_env RS_BOT_PAGE_URL "$ENV_FILE")}"
[ -n "$url" ] || url="$(read_env RS_BOT_PAGE_URL "$GAMELINK_ENV")"
[ -n "$url" ] || url="$(read_env RS_BOT_PAGE_URL "$ACCOUNT_ENV_FILE")"
if [ -z "$url" ]; then
  host="$(normalize_host "${RS_SERVER_HOST:-}")"
  [ -n "$host" ] || host="$(normalize_host "$(read_env RS_SERVER_HOST "$ENV_FILE")")"
  [ -n "$host" ] || host="$(normalize_host "$(read_env RS_SERVER_HOST "$GAMELINK_ENV")")"
  [ -n "$host" ] || host="$(normalize_host "$(read_env RS_SERVER_HOST "$ACCOUNT_ENV_FILE")")"
  # Same default as src/shared/config.ts: the rs-sdk demo world.
  host="${host:-rs-sdk.maxbittker.com}"
  # The error names the setting only: the value can come from a file that holds secrets.
  is_host_name "$host" || die "RS_SERVER_HOST must be a host name: letters, digits, dots and hyphens"
  url="https://$host/bot"
fi
case "$url" in
  https://*|http://*) ;;
  *) die "the bot page URL must start with https:// or http://" ;;
esac
# What the log and errors show of a URL: its scheme, host and path, never userinfo, a query or a
# fragment (the settings files also hold secrets). The fetches use the URL as it is. The authority is
# the text after :// up to the first /, ? or #, as the bot's URL parser and curl read it. An @ after
# the authority may belong to a password that holds a raw /, ? or # (or to a path, query or fragment):
# the shell cannot tell, so no part of such a URL is shown.
shown_url() {
  local rest auth tail
  case "$1" in
    *://*)
      rest="${1#*://}"; auth="${rest%%[/?#]*}"; tail="${rest#"$auth"}"
      if [[ "$tail" == *@* ]]; then printf '%s://(URL not shown)' "${1%%://*}"
      else printf '%s://%s%s' "${1%%://*}" "${auth##*@}" "${tail%%[?#]*}"; fi ;;
    *) printf '%s' "${1%%[?#]*}" ;;
  esac
}
shown="$(shown_url "$url")"

CURL="${CURL:-curl}"  # a test can name a stand-in
command -v "$CURL" >/dev/null || die "curl is not installed"
page="$(mktemp)"
norm_page="$(mktemp)"
client_js="$(mktemp)"
trap 'rm -f "$page" "$norm_page" "$client_js"' EXIT

fetch_url() {
  local target_url="$1" out_file="$2" quoted
  quoted="${target_url//\\/\\\\}"
  quoted="${quoted//\"/\\\"}"
  # --globoff: without it curl reads [ ] { } in a URL as a glob pattern and fetches other URLs than the
  # one written (several, one or none); with it curl sends them as written (the bot's URL parser
  # percent-encodes { }, which servers read as the same path).
  printf 'url = "%s"\n' "$quoted" | "$CURL" --silent --show-error --fail --location --globoff \
    --max-time 60 --proto '=https,http' --output "$out_file" --config -
}

# The URL goes to curl on stdin as a config line, so that it is not on the command line.
if ! fetch_url "$url" "$page"; then
  die "could not fetch $shown"
fi
[ -s "$page" ] || die "$shown returned an empty page"

# Strip the per-restart cachebust token (`?v=<token>`) from /bot before hashing, and fetch + hash
# client.js itself when present so routine game-server restarts do not trigger false restarts.
sed -E 's/(client\.js\?v=)[0-9A-Za-z_-]+/\1CACHEBUST/g' "$page" >"$norm_page"
client_path="$(grep -oE '(\./)?bot/client\.js\?v=[0-9A-Za-z_-]+' "$page" | head -n 1 || true)"
if [ -n "$client_path" ]; then
  # client.js comes from the authority of the bot page, its userinfo included. The rs-sdk bot page sits at
  # /bot and loads ./bot/client.js, which the browser resolves to /bot/client.js on that host; a page
  # under another path is no rs-sdk layout (D-314).
  scheme="${url%%://*}"
  hostpart="${url#*://}"
  hostpart="${hostpart%%[/?#]*}"
  client_rel="${client_path#./}"
  client_url="${scheme}://${hostpart}/${client_rel}"
  # When the page URL is not shown, neither is the authority it gave to client.js.
  if [ "$shown" = "${scheme}://(URL not shown)" ]; then client_shown="$shown"; else client_shown="$(shown_url "$client_url")"; fi
  if ! fetch_url "$client_url" "$client_js"; then
    die "could not fetch $client_shown"
  fi
  [ -s "$client_js" ] || die "$client_shown returned an empty file"
  hash="$(cat "$norm_page" "$client_js" | sha256sum | cut -d ' ' -f 1)"
else
  hash="$(sha256sum "$norm_page" | cut -d ' ' -f 1)"
fi
last=""
if [ -r "$STATE_FILE" ]; then
  last="$(tail -n 1 "$STATE_FILE" | cut -d ' ' -f 2)"
fi

now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [ -z "$last" ]; then
  mkdir -p "$(dirname "$STATE_FILE")"
  log "first check of $shown: sha256 $hash"
  echo "$now $hash" >>"$STATE_FILE"
elif [ "$hash" != "$last" ]; then
  mkdir -p "$(dirname "$STATE_FILE")" "$(dirname "$FLAG_FILE")" "$(dirname "$RESTART_FILE")"
  log "REVISION CHANGED: $shown sha256 $last -> $hash"
  echo "$now $hash" >>"$STATE_FILE"
  echo "$now $last $hash" >"$FLAG_FILE"
  echo "$now" >"$RESTART_FILE"
  log "restart of rs-gamelink.service requested ($RESTART_FILE)"
else
  log "no change: $shown sha256 $hash"
fi
