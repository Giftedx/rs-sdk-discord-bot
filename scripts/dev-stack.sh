#!/usr/bin/env bash
# Start or stop the local rs-sdk stack (engine, webclient bundler, gateway).
# Usage: bash scripts/dev-stack.sh [start [--install]|stop]
# Logs and PIDs go to measurements/raw/. Run it on Linux or in WSL2 as a non-root user.
set -euo pipefail
# The C locale throughout: under tr_TR, [a-z] leaves out i, so a name with an i fails a check.
export LC_ALL=C

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER="${DEV_STACK_SERVER:-$ROOT/vendor/rs-sdk/server}"
RAW="${DEV_STACK_RAW:-$ROOT/measurements/raw}"
PIDS="$RAW/dev-stack.pids"
ENGINE_PORT="${DEV_STACK_ENGINE_PORT:-8888}"
GATEWAY_PORT="${DEV_STACK_GATEWAY_PORT:-7780}"
BOT_PAGE_URL="http://localhost:$ENGINE_PORT/bot"
READY_TIMEOUT_S="${DEV_STACK_TIMEOUT_S:-1800}"

mkdir -p "$RAW"

# Each part runs in its own session (setsid), so its PID is also its process
# group ID. Stop signals the whole group, which includes the children of `bun run`.
start_part() {
  local name="$1" dir="$2" cmd="$3"
  # shellcheck disable=SC2016  # the inner bash expands $1 and $2
  setsid bash -c 'cd "$1" && eval "$2"' _ "$dir" "$cmd" >"$RAW/dev-stack-$name.log" 2>&1 </dev/null &
  echo "$name $!" >>"$PIDS"
  echo "started $name (pid $!), log $RAW/dev-stack-$name.log"
}

stop_stack() {
  [ -f "$PIDS" ] || { echo "dev stack not running (no $PIDS)"; return 0; }
  local name pid
  while read -r name pid; do
    [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]] || continue
    if kill -TERM -- "-$pid" 2>/dev/null; then echo "stopping $name (pgid $pid)"; fi
  done <"$PIDS"
  for _ in $(seq 1 20); do
    local alive=0
    while read -r name pid; do
      [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]] || continue
      kill -0 -- "-$pid" 2>/dev/null && alive=1
    done <"$PIDS"
    [ "$alive" = 0 ] && break
    sleep 0.5
  done
  while read -r name pid; do
    [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]] || continue
    if kill -KILL -- "-$pid" 2>/dev/null; then echo "killed $name (pgid $pid)"; fi
  done <"$PIDS"
  rm -f "$PIDS"
  echo "dev stack stopped"
}

part_died() {
  local name pid
  while read -r name pid; do
    [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]] || { echo "$name"; return 0; }
    if ! kill -0 "$pid" 2>/dev/null; then echo "$name"; return 0; fi
  done <"$PIDS"
  return 1
}

wait_for() {
  local what="$1" check="$2" deadline=$((SECONDS + READY_TIMEOUT_S)) dead
  until eval "$check"; do
    if dead="$(part_died)"; then
      echo "dev stack failed: $dead exited; see $RAW/dev-stack-$dead.log" >&2
      stop_stack; exit 1
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "dev stack failed: $what not ready after ${READY_TIMEOUT_S}s" >&2
      stop_stack; exit 1
    fi
    sleep 2
  done
  echo "$what ready"
}

http_ok() { [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "$BOT_PAGE_URL" || true)" = 200 ]; }

# A WebSocket upgrade answered with "101 Switching Protocols" proves the gateway accepts
# connections. curl then waits on the open socket until -m stops it (exit 28), so ignore its exit code.
ws_ok() {
  local code
  code="$(curl -s -o /dev/null -m 2 -w '%{http_code}' --http1.1 \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: ZGV2LXN0YWNrLWNoZWNrIQ==' \
    "http://127.0.0.1:$GATEWAY_PORT/" 2>/dev/null || true)"
  [ "$code" = 101 ]
}

pids_alive() {
  local name pid
  while read -r name pid; do
    [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]] || continue
    if kill -0 "$pid" 2>/dev/null; then return 0; fi
  done <"$PIDS"
  return 1
}

port_busy() {
  (echo -n >/dev/tcp/127.0.0.1/"$1") 2>/dev/null
}

case "${1:-start}" in
  stop)
    stop_stack
    ;;
  start)
    force_install=no
    if [ "${2:-}" = --install ]; then
      force_install=yes
    elif [ -n "${2:-}" ]; then
      echo "usage: bash scripts/dev-stack.sh [start [--install]|stop]" >&2
      exit 2
    fi
    if [ -f "$PIDS" ]; then
      if pids_alive; then
        echo "dev stack already started ($PIDS exists); run: bash scripts/dev-stack.sh stop" >&2
        exit 1
      fi
      echo "removing stale $PIDS (no recorded process is running)"
      rm -f "$PIDS"
    fi
    command -v bun >/dev/null || { echo "bun not found on PATH" >&2; exit 1; }
    command -v curl >/dev/null || { echo "curl not found on PATH" >&2; exit 1; }
    command -v setsid >/dev/null || { echo "setsid not found on PATH" >&2; exit 1; }
    for port in "$ENGINE_PORT" "$GATEWAY_PORT"; do
      if port_busy "$port"; then
        echo "dev stack cannot start: port $port is already in use" >&2
        exit 1
      fi
    done
    : >"$PIDS"
    trap 'echo "interrupted" >&2; stop_stack; exit 130' INT TERM
    # rs-sdk modifies the game content, so the first cache pack fails the upstream
    # checksum check. The rs-sdk Dockerfile and server/PATCHES.md set BUILD_VERIFY=false too.
    start_part engine "$SERVER/engine" "BUILD_VERIFY=false bun run start"
    if [ "$force_install" = yes ] || [ ! -d "$SERVER/webclient/node_modules" ]; then
      start_part webclient "$SERVER/webclient" "bun install && bun run watch"
    else
      start_part webclient "$SERVER/webclient" "bun run watch"
    fi
    # The gateway imports engine source files, so it starts after the engine's
    # `bun install` is complete and the bot page answers.
    wait_for "$BOT_PAGE_URL" http_ok
    # shellcheck disable=SC2016  # wait_for expands $SERVER
    wait_for "webclient bundle" '[ -s "$SERVER/webclient/out/bot/client.js" ]'
    start_part gateway "$SERVER/gateway" "GATEWAY_HOSTNAME=127.0.0.1 AGENT_PORT=$GATEWAY_PORT bun run gateway"
    wait_for "ws://localhost:$GATEWAY_PORT" ws_ok
    trap - INT TERM
    echo "dev stack ready"
    ;;
  *)
    echo "usage: bash scripts/dev-stack.sh [start [--install]|stop]" >&2
    exit 2
    ;;
esac
