#!/usr/bin/env bash
# Posts one line to a private operator channel (ALERT_CHANNEL_ID) when a unit fails and stays
# down. A unit that systemd restarts and that runs again within ALERT_WAIT_SEC (default 300 s)
# gets no message: that is in the journal only. Without ALERT_CHANNEL_ID, it posts nothing.
# deploy/systemd/rs-alert@.service runs it as rsbot through OnFailure= of the bot units.
#   server-alert.sh <unit name>
# It reads DISCORD_TOKEN and ALERT_CHANNEL_ID (a private operator channel) from ENV_FILE (default
# /opt/rs-discord-bot/secrets/bot.env) without running the file, and sends the token only in
# an HTTP header from a file, never on a command line. At most one message per unit per hour.
# Exit 75: Discord gave no answer, 429 or 5xx, and the unit runs the script again after 5 minutes.
# Exit 1: a file or a setting is wrong, and a repeat would not help.
#
# Environment overrides:
#   APP_DIR                App root (default /opt/rs-discord-bot)
#   ENV_FILE               Bot env file (default $APP_DIR/secrets/bot.env)
#   DATA_DIR               Data directory for alert rate-limit stamps (default from ENV_FILE, else data)
#   GUILDS_FILE            Guilds JSON file to guard against alerting a player channel (default from ENV_FILE)
#   ALERT_WAIT_SEC         Seconds to wait before re-checking a failing unit (default 300)
#   ALERT_FAILED_WAIT_SEC  Shortened wait when the unit is already failed (default 10)
#   SYSTEMCTL              systemctl binary name or path (default systemctl)
#   CURL                   curl binary name or path (default curl)
set -euo pipefail
# The C locale throughout: under tr_TR, [a-z] leaves out i, so a name with an i fails a check.
export LC_ALL=C

APP_DIR="${APP_DIR:-/opt/rs-discord-bot}"
ENV_FILE="${ENV_FILE:-$APP_DIR/secrets/bot.env}"
ALERT_WAIT_SEC="${ALERT_WAIT_SEC:-300}"
ALERT_FAILED_WAIT_SEC="${ALERT_FAILED_WAIT_SEC:-10}"
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
CURL="${CURL:-curl}"
unit="${1:-unknown unit}"
[[ "$unit" =~ ^[A-Za-z0-9@._-]{1,100}$ ]] || unit="unknown unit"
[[ "$ALERT_WAIT_SEC" =~ ^[0-9]{1,4}$ ]] || ALERT_WAIT_SEC=300
[[ "$ALERT_FAILED_WAIT_SEC" =~ ^[0-9]{1,4}$ ]] || ALERT_FAILED_WAIT_SEC=10

[ -r "$ENV_FILE" ] || { echo "rs-alert: $ENV_FILE is not readable" >&2; exit 1; }

read_env() {
  local line value
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  value="${line#*=}"; value="${value%$'\r'}"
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

token="$(read_env DISCORD_TOKEN)"
# Alerts go to a private operator channel only, never to the channel where people play.
channel="$(read_env ALERT_CHANNEL_ID)"
if [ -z "$channel" ]; then echo "rs-alert: $unit failed; ALERT_CHANNEL_ID is not set, so no Discord message"; exit 0; fi
if [ -z "$token" ] || ! [[ "$channel" =~ ^[0-9]{17,20}$ ]]; then echo "rs-alert: DISCORD_TOKEN or ALERT_CHANNEL_ID is not valid" >&2; exit 1; fi
if [ "$channel" = "$(read_env DISCORD_CHANNEL_ID)" ]; then echo "rs-alert: ALERT_CHANNEL_ID is the player channel; no Discord message" >&2; exit 0; fi
guilds_file="${GUILDS_FILE:-$(read_env GUILDS_FILE)}"
if [ -n "$guilds_file" ]; then
  [[ "$guilds_file" = /* || "$guilds_file" =~ ^[A-Za-z]:/ ]] || guilds_file="$APP_DIR/$guilds_file"
  [ -r "$guilds_file" ] || { echo "rs-alert: GUILDS_FILE $guilds_file is not readable" >&2; exit 1; }
  if tr -d '\n\r' < "$guilds_file" | grep -Eq "\"channelId\"[[:space:]]*:[[:space:]]*\"$channel\""; then
    echo "rs-alert: ALERT_CHANNEL_ID is a player channel in $guilds_file; no Discord message" >&2
    exit 0
  fi
fi

# A failure that systemd repairs is not for the operator. If already failed (e.g. StartLimitBurst
# exhausted or oneshot exited non-zero), shorten the wait. Use `is-failed` so recovered Type=oneshot
# units (inactive + Result=success) do not trigger false alerts.
pre_state="$("$SYSTEMCTL" is-failed "$unit" 2>/dev/null || true)"
pre_state="${pre_state%%$'\n'*}"
wait_sec="$ALERT_WAIT_SEC"
if [ "$pre_state" = failed ] && [ "$ALERT_FAILED_WAIT_SEC" -lt "$wait_sec" ]; then
  wait_sec="$ALERT_FAILED_WAIT_SEC"
fi
echo "rs-alert: $unit failed; checking again in $wait_sec s"
sleep "$wait_sec"
state="$("$SYSTEMCTL" is-failed "$unit" 2>/dev/null || true)"
state="${state%%$'\n'*}"
[[ "$state" =~ ^[a-z-]{1,20}$ ]] || state=unknown
if [ "$state" != failed ] && [ "$state" != activating ]; then
  echo "rs-alert: $unit runs again ($state); no Discord message"
  exit 0
fi

DATA_DIR="${DATA_DIR:-$(read_env DATA_DIR)}"
DATA_DIR="${DATA_DIR:-data}"
[[ "$DATA_DIR" = /* || "$DATA_DIR" =~ ^[A-Za-z]:/ ]] || DATA_DIR="$APP_DIR/$DATA_DIR"
stamp="$DATA_DIR/alert-$unit.last"
now="$(date +%s)"
last=""
if [ -f "$stamp" ]; then
  last="$(cat "$stamp" 2>/dev/null || true)"
  last="${last%$'\r'}"
fi
[[ "$last" =~ ^[0-9]+$ ]] || last=0
if [ $(( now - last )) -lt 3600 ]; then
  echo "rs-alert: $unit is still down ($state); a message was sent less than an hour ago"
  exit 0
fi

hdr="$(mktemp)"; trap 'rm -f "$hdr"' EXIT
chmod 600 "$hdr"
printf 'Authorization: Bot %s\n' "$token" > "$hdr"
mins=$(( (wait_sec + 59) / 60 ))
text="Critical: the server unit ${unit} is down (${state}) and did not come back in ${mins} min. The operator can read: journalctl -u ${unit}"
esc="${text//\\/\\\\}"
esc="${esc//\"/\\\"}"
body="{\"content\":\"${esc}\",\"allowed_mentions\":{\"parse\":[]}}"
code="$("$CURL" -sS --max-time 15 -o /dev/null -w '%{http_code}' -X POST -H @"$hdr" -H 'Content-Type: application/json' \
  --data "$body" "https://discord.com/api/v10/channels/$channel/messages" || true)"
# curl prints 000 when it gets no answer.
case "${code:-000}" in
  200) echo "rs-alert: message about $unit sent to Discord, HTTP status 200" ;;
  000 | 429 | 5??)
    echo "rs-alert: message about $unit not delivered, HTTP status ${code:-000}; the next try is in 5 min" >&2
    exit 75 ;;
  *)
    echo "rs-alert: message about $unit not delivered, HTTP status $code; check DISCORD_TOKEN, ALERT_CHANNEL_ID and the access of the bot to that channel" >&2
    exit 1 ;;
esac
# The stamp only after a delivered message: a failed send must not hide the next alerts.
mkdir -p "$DATA_DIR"
echo "$now" > "$stamp"
