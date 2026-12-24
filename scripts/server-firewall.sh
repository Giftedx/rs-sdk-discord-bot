#!/usr/bin/env bash
# Firewall of the bot server. Run as root.
#
#   server-firewall.sh apply [PORTS]   ufw: deny incoming, allow the SSH port, enable.
#                                      Then the egress rules of the box users (see below).
#                                      The SSH port is SSH_PORT (a list split by spaces or
#                                      commas), else the "port" of sshd -T, else 22. If none of
#                                      them is listening (ss), ufw is not changed.
#   server-firewall.sh egress [PORTS]  Only the egress rules. deploy/systemd/rsbox-egress.service
#                                     runs this at boot, because iptables rules do not persist.
#   server-firewall.sh game-egress    Egress rules of the game user (see "Game egress" below).
#   server-firewall.sh game-egress-refresh [--wait SECONDS]
#                                     The same, but if the game host does not resolve, keep the
#                                     rules that are there and exit 0. rsgame-egress.timer runs it.
#                                     With --wait and no populated game chain (at boot), put the
#                                     DNS-only rules in, then look the host up again every
#                                     GAME_DNS_RETRY_SEC (default 15) for up to SECONDS.
#   server-firewall.sh status         Show ufw, all egress rules and the failed SSH logins of 24 h.
#   server-firewall.sh undo [box|game] [--ufw]
#                                     Remove the egress rules: of the box users, of the game user,
#                                     or (no word) both. With --ufw, also disable ufw.
#
# PORTS: one port, a range or a list, such as 7790, 7790-7795 or 7790,7792. Default 7790. A port
# with a leading zero (such as 07790), here or in SSH_PORT, is refused, because iptables would read
# it as octal.
# A bot with GUILDS_FILE uses PROXY_PORT + 0, 1, 2 and so on: give the whole range.
# Egress rules: each box user (BOX_USERS, a list split by spaces or commas; default BOX_USER
# or rsbox) can open a connection only to 127.0.0.1 on PORTS (the proxies), over TCP. The
# kernel rejects every other packet that a process of a box user sends: other addresses, other loopback ports, UDP (also DNS),
# ICMP and all IPv6. Unix sockets are not IP traffic, so these rules do not apply to them.
# Cross-guild isolation: BOX_PORT_MAP (entries user:port, split by spaces or commas, such as
# "rsbox-a:7790,rsbox-b:7791") gives each box user only the proxy port of its own guild (guild n
# of GUILDS_FILE uses PROXY_PORT + n). Each port must be in PORTS, and each box user of BOX_USERS
# needs an entry; map users that BOX_USERS does not name are added. Without BOX_PORT_MAP, every
# box user may reach every port in PORTS, and the script says that the isolation is off when
# more than one box user or port is set.
#
# The rules are in their own chains (RSBOX-EGRESS and RSBOX-EGRESS6), with one jump from
# OUTPUT. ufw does not flush these chains. Each run rebuilds the chains, so a second run makes
# no other change.
#
# Game egress: the game user (GAME_USER, default rsgame) can send only:
#   - DNS (UDP and TCP 53) to the nameservers of /etc/resolv.conf (including loopback resolvers
#     such as 127.0.0.53 over -o lo);
#   - TCP to ports 443 and 7443 (GAME_PORTS) of the addresses of the game host;
#   - packets of connections that are already open (ESTABLISHED,RELATED, which covers inbound
#     proxy replies on loopback without allowing arbitrary NEW loopback connections).
# The game host is RS_SERVER_HOST (environment, else /etc/rs-gamelink/gamelink.env,
# /etc/rs-gamelink/account.env, and per-guild /etc/rs-gamelink/*.env under GAMELINK_ETC, else the
# default of src/shared/config.ts). "getent ahosts" gives its IPv4 and IPv6 addresses. The
# kernel rejects all other packets of the game user. The chains are RSGAME-EGRESS and
# RSGAME-EGRESS6; iptables-restore --noflush replaces each chain in one step.
# If the game host does not resolve and no populated game chain is there, the rules allow DNS
# only (fail closed), and the script exits 1. If only some of the game hosts resolve, each of the others
# keeps its last known addresses (GAME_SEEN).
set -euo pipefail
# The C locale throughout: under tr_TR [a-z] leaves out i, and under en_US.UTF-8 it takes in a dotless i.
export LC_ALL=C
# No pathname expansion: the lists from the environment (BOX_USERS, BOX_PORT_MAP, SSH_PORT and the
# like) are split on spaces, and a * in them must stay a * rather than become file names of the
# working directory. etc_env_files turns it on for its one pattern only.
set -f

BOX_USERS="$(echo "${BOX_USERS:-${BOX_USER:-rsbox}}" | tr "," " ")"
BOX_PORT_MAP="$(echo "${BOX_PORT_MAP:-}" | tr "," " ")"
CHAIN4=RSBOX-EGRESS
CHAIN6=RSBOX-EGRESS6
DEFAULT_PORT=7790
GAME_USER="${GAME_USER:-rsgame}"
GCHAIN4=RSGAME-EGRESS
GCHAIN6=RSGAME-EGRESS6
GAME_PORTS="${GAME_PORTS:-443,7443}"
GAMELINK_ENV="${GAMELINK_ENV:-/etc/rs-gamelink/gamelink.env}"
GAMELINK_ACCOUNT_ENV="${GAMELINK_ACCOUNT_ENV:-/etc/rs-gamelink/account.env}"
GAMELINK_ETC="${GAMELINK_ETC:-/etc/rs-gamelink}"
RESOLV_CONF="${RESOLV_CONF:-/etc/resolv.conf}"
GAME_DNS_RETRY_SEC="${GAME_DNS_RETRY_SEC:-15}"
# The last addresses of each game host, one "host address" a line. /run is empty after a boot, like the rules.
# rsgame-egress.service makes the directory (RuntimeDirectory=), so the unit can write it when /run is read-only.
GAME_SEEN="${GAME_SEEN:-/run/rs-game-egress/hosts}"
DEFAULT_GAME_HOST=rs-sdk.maxbittker.com

die() { echo "server-firewall: $*" >&2; exit 1; }
say() { echo "server-firewall: $*"; }

need_root() { [ "$(id -u)" -eq 0 ] || die "run this script as root"; }

# One port: a decimal number from 1 to 65535 without a leading zero. iptables reads a number with
# a leading zero as octal (0100 is port 64, and 07790 is no number), so such a port would open
# another port than the one written, or fail the rules. $1 = port, $2 = what the error names it
# (default "port").
check_port() {
  local p="$1" what="${2:-port}"
  if [[ "$p" =~ ^0[0-9]+$ ]]; then die "$what must have no leading zero (iptables reads a number with a leading zero as octal), not '$p'"; fi
  if ! [[ "$p" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$p" -gt 65535 ]; then die "$what must be from 1 to 65535, not '$p'"; fi
}

check_ports() {
  local spec="$1" part start end slots=0
  [[ "$spec" =~ ^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$ ]] || die "ports must be like 7790, 7790-7795 or 7790,7792, not '$spec'"
  for part in ${spec//,/ }; do
    if [[ "$part" == *-* ]]; then
      start="${part%-*}"
      end="${part#*-}"
      check_port "$start"
      check_port "$end"
      [ "$start" -le "$end" ] || die "port range start must be <= end, not '$part'"
      slots=$((slots + 2))
    else
      check_port "$part"
      slots=$((slots + 1))
    fi
  done
  [ "$slots" -le 15 ] || die "too many port entries ($slots > 15 iptables multiport slots) in '$spec'"
}

# iptables multiport form: 7790-7795 becomes 7790:7795.
multiport() { echo "${1//-/:}"; }

check_users() {
  local u
  [ -n "$BOX_USERS" ] || die "BOX_USERS is empty"
  for u in $BOX_USERS; do
    [[ "$u" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "not a user name: '$u'"
    id -u "$u" >/dev/null 2>&1 || die "user '$u' does not exist"
  done
}

# The SSH ports to allow, split by spaces: SSH_PORT, else the "port" lines of sshd -T, else 22.
ssh_ports() {
  local ports="${SSH_PORT:-}"
  if [ -z "$ports" ] && command -v sshd >/dev/null; then
    ports="$(sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }' | tr '\n' ' ' || true)"
  fi
  local -a list
  read -ra list <<<"${ports//,/ }"
  [ "${#list[@]}" -gt 0 ] || list=(22)
  echo "${list[*]}"
}

apply_ufw() {
  command -v ufw >/dev/null || die "ufw is not installed (apt-get install ufw)"
  command -v ss >/dev/null || die "ss is not installed (apt-get install iproute2)"
  local ports p listening up=no
  ports="$(ssh_ports)"
  for p in $ports; do
    check_port "$p" "SSH_PORT (or the port of sshd -T)"
  done
  # Default deny without a rule for the port that sshd listens on drops every new SSH login.
  listening="$(ss -Htln 2>/dev/null | awk '{ n = split($4, a, ":"); print a[n] }')"
  for p in $ports; do
    if grep -qx -- "$p" <<<"$listening"; then up=yes; fi
  done
  [ "$up" = yes ] || die "no SSH port to allow ($ports) is listening; ufw is not changed. Set SSH_PORT to the port of sshd"
  say "ufw: default deny incoming"
  ufw default deny incoming >/dev/null
  say "ufw: default allow outgoing"
  ufw default allow outgoing >/dev/null
  for p in $ports; do
    say "ufw: allow $p/tcp (SSH)"
    ufw allow "$p/tcp" >/dev/null
  done
  say "ufw: enable"
  ufw --force enable >/dev/null
}

# Prints the input for iptables-restore --noflush that deletes OUTPUT rules and adds one, in one step.
# $1 = the rules to delete, as -S prints them, one a line. $2 = the rule to put at the top (optional).
# It names each rule by its text: another program can change OUTPUT meanwhile, and then a line number
# names another rule.
output_edit() {
  local line
  echo '*filter'
  while IFS= read -r line; do
    [ -z "$line" ] || printf '%s\n' "-D ${line#-A }"
  done <<<"$1"
  [ -z "${2:-}" ] || printf '%s\n' "-I OUTPUT 1 $2"
  echo COMMIT
}

# Ensure the OUTPUT -> chain jump for a user sits above non-egress OUTPUT rules (e.g. ufw).
# $1 = iptables or ip6tables, $2 = chain name, $3 = user name, $4 = again on the second try
ensure_top_jump() {
  local ipt="$1" chain="$2" user="$3" uid rules line matches="" first_bad=no saw_non_egress=no
  if ! "$ipt" -w -C OUTPUT -m owner --uid-owner "$user" -j "$chain" 2>/dev/null; then
    "$ipt" -w -I OUTPUT 1 -m owner --uid-owner "$user" -j "$chain"
    say "$ipt: add jump OUTPUT -> $chain for user $user"
    return 0
  fi
  uid="$(id -u "$user" 2>/dev/null || true)"
  rules="$("$ipt" -w -S OUTPUT 2>/dev/null || true)"
  while IFS= read -r line; do
    case "$line" in
      "-A OUTPUT "*) ;;
      *) continue ;;
    esac
    case "$line" in
      *" -j $chain"|*" -j $chain "*)
        if [ -z "$uid" ] || [[ "$line" == *"--uid-owner $uid "* ]] || [[ "$line" == *"--uid-owner $user "* ]]; then
          if [ "$saw_non_egress" = yes ] && [ -z "$matches" ]; then
            first_bad=yes
          fi
          matches+="$line"$'\n'
        fi
        ;;
      *" -j RSBOX-EGRESS"|*" -j RSBOX-EGRESS6"|*" -j RSGAME-EGRESS"|*" -j RSGAME-EGRESS6") ;;
      *) saw_non_egress=yes ;;
    esac
  done <<<"$rules"
  if [ "$first_bad" = yes ]; then
    if ! output_edit "$matches" "-m owner --uid-owner $user -j $chain" | "$ipt-restore" -w --noflush; then
      # Another program deleted the jump meanwhile. This step changed nothing, so look at the rules again.
      [ -z "${4:-}" ] || die "$ipt: cannot move the jump OUTPUT -> $chain"
      ensure_top_jump "$ipt" "$chain" "$user" again
      return 0
    fi
    say "$ipt: moved jump OUTPUT -> $chain above earlier rules for user $user"
  fi
}

# $1 = port, $2 = PORTS (checked by check_ports). True if PORTS holds the port.
port_in_spec() {
  local port="$1" part
  for part in ${2//,/ }; do
    if [[ "$part" == *-* ]]; then
      if [ "$port" -ge "${part%-*}" ] && [ "$port" -le "${part#*-}" ]; then return 0; fi
    elif [ "$port" -eq "$part" ]; then
      return 0
    fi
  done
  return 1
}

# $1 = PORTS. Checks BOX_PORT_MAP and adds its users to BOX_USERS.
check_box_port_map() {
  local ports="$1" entry u p
  [ -n "$BOX_PORT_MAP" ] || return 0
  for entry in $BOX_PORT_MAP; do
    [[ "$entry" =~ ^([a-z_][a-z0-9_-]{0,31}):([0-9]{1,5})$ ]] || die "BOX_PORT_MAP entries must be like rsbox-a:7790, not '$entry'"
    u="${BASH_REMATCH[1]}"
    p="${BASH_REMATCH[2]}"
    check_port "$p"
    port_in_spec "$p" "$ports" || die "BOX_PORT_MAP: port $p of $u is not in PORTS ($ports)"
    case " $BOX_USERS " in *" $u "*) ;; *) BOX_USERS="$BOX_USERS $u" ;; esac
  done
  for u in $BOX_USERS; do
    case " $BOX_PORT_MAP" in *" $u:"*) ;; *) die "box user $u has no port in BOX_PORT_MAP" ;; esac
  done
}

# True if BOX_USERS names more than one user.
many_box_users() {
  local -a box_list
  read -ra box_list <<<"$BOX_USERS"
  [ "${#box_list[@]}" -gt 1 ]
}

# $1 = PORTS (checked by check_ports). True if PORTS is a list or a range of more than one port.
many_ports() {
  [[ "$1" == *,* ]] && return 0
  [[ "$1" == *-* ]] && [ "${1%-*}" -ne "${1#*-}" ]
}

box_rules4() {
  local ports="$1" entry
  echo "*filter"
  echo ":$CHAIN4 - [0:0]"
  if [ -n "$BOX_PORT_MAP" ]; then
    for entry in $BOX_PORT_MAP; do
      echo "-A $CHAIN4 -o lo -d 127.0.0.1/32 -p tcp --dport ${entry##*:} -m owner --uid-owner ${entry%%:*} -j ACCEPT"
    done
  else
    echo "-A $CHAIN4 -o lo -d 127.0.0.1/32 -p tcp -m multiport --dports $(multiport "$ports") -j ACCEPT"
  fi
  echo "-A $CHAIN4 -p tcp -j REJECT --reject-with tcp-reset"
  echo "-A $CHAIN4 -j REJECT --reject-with icmp-port-unreachable"
  echo "COMMIT"
}

box_rules6() {
  echo "*filter"
  echo ":$CHAIN6 - [0:0]"
  echo "-A $CHAIN6 -p tcp -j REJECT --reject-with tcp-reset"
  echo "-A $CHAIN6 -j REJECT --reject-with icmp6-port-unreachable"
  echo "COMMIT"
}

# Checks what apply_egress needs: the iptables tools, BOX_PORT_MAP (whose users it adds to
# BOX_USERS) and BOX_USERS. apply runs it before it changes ufw, so a bad list changes nothing.
check_egress() {
  local ports="$1" cmd
  for cmd in iptables ip6tables iptables-restore ip6tables-restore; do
    command -v "$cmd" >/dev/null || die "$cmd is not installed"
  done
  check_box_port_map "$ports"
  check_users
}

apply_egress() {
  local ports="$1" u entry
  check_egress "$ports"

  box_rules4 "$ports" | iptables-restore -w --noflush
  for u in $BOX_USERS; do
    ensure_top_jump iptables "$CHAIN4" "$u"
  done
  if [ -n "$BOX_PORT_MAP" ]; then
    for entry in $BOX_PORT_MAP; do
      say "iptables: ${entry%%:*} may reach only 127.0.0.1 port ${entry##*:}/tcp; all else is rejected"
    done
  else
    say "iptables: $BOX_USERS may reach only 127.0.0.1 ports $ports/tcp; all else is rejected"
    # One box user and one port is one guild: nothing to isolate, so no note on every reload.
    if many_box_users || many_ports "$ports"; then
      say "note: BOX_PORT_MAP is not set, so cross-guild isolation is off: each box user may reach every port in $ports"
    fi
  fi

  box_rules6 | ip6tables-restore -w --noflush
  for u in $BOX_USERS; do
    ensure_top_jump ip6tables "$CHAIN6" "$u"
  done
  say "ip6tables: all IPv6 traffic of $BOX_USERS is rejected"
}

# $1 = iptables or ip6tables, $2 = chain, $3 = the users (default BOX_USERS)
remove_chain() {
  local ipt="$1" chain="$2" users="${3:-$BOX_USERS}"
  command -v "$ipt" >/dev/null || return 0
  local rules line matches=""
  rules="$("$ipt" -w -S OUTPUT 2>/dev/null || true)"
  if [ -n "$rules" ]; then
    while IFS= read -r line; do
      case "$line" in
        "-A OUTPUT "*" -j $chain"|"-A OUTPUT "*" -j $chain "*)
          matches+="$line"$'\n'
          say "$ipt: remove jump OUTPUT -> $chain (${line#-A OUTPUT })"
          ;;
      esac
    done <<<"$rules"
    if [ -n "$matches" ]; then output_edit "$matches" | "$ipt-restore" -w --noflush; fi
  else
    local u
    for u in $users; do
      while "$ipt" -w -C OUTPUT -m owner --uid-owner "$u" -j "$chain" 2>/dev/null; do
        "$ipt" -w -D OUTPUT -m owner --uid-owner "$u" -j "$chain"
        say "$ipt: remove jump OUTPUT -> $chain for user $u"
      done
    done
  fi
  if "$ipt" -w -n -L "$chain" >/dev/null 2>&1; then
    "$ipt" -w -F "$chain"
    "$ipt" -w -X "$chain"
    say "$ipt: delete chain $chain"
  fi
}

# Read one NAME=value line from a file without running the file.
read_env_file() {
  local file="$1" name="$2" line value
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
# without trailing dots, so every host that the bot and gamelink accept gets rules. The C locale
# keeps the trim and the lower case to ASCII, as in loadConfig: in a UTF-8 locale ${h,,} turns
# the Kelvin sign into k, and under tr_TR it turns I into a dotless i.
normalize_host() {
  local LC_ALL=C h="$1"
  h="${h#"${h%%[![:space:]]*}"}"
  h="${h%"${h##*[![:space:]]}"}"
  h="${h,,}"
  while [[ "$h" == *. ]]; do h="${h%.}"; done
  printf '%s' "$h"
}

# Sets ETC_ENV_FILES to the per-guild files GAMELINK_ETC/*.env: regular files only, no symbolic
# links and no .example. The script runs with set -f, so this turns pathname expansion on for this
# one pattern.
ETC_ENV_FILES=()
etc_env_files() {
  local f
  local -a found=()
  ETC_ENV_FILES=()
  [ -d "$GAMELINK_ETC" ] || return 0
  set +f
  found=("$GAMELINK_ETC"/*.env)
  set -f
  for f in "${found[@]}"; do
    if [ ! -f "$f" ] || [ -L "$f" ]; then continue; fi
    case "$f" in *.example) continue ;; esac
    ETC_ENV_FILES+=("$f")
  done
}

# Collect unique configured game hosts from RS_SERVER_HOST, GAMELINK_ENV, GAMELINK_ACCOUNT_ENV,
# and per-guild GAMELINK_ETC/*.env files (skipping .example and non-regular/symlink entries).
game_host() {
  # The C locale keeps the host rule ASCII, as in loadConfig: in a UTF-8 locale [A-Za-z] can match
  # the Kelvin sign, and under tr_TR [a-z] leaves out i.
  local LC_ALL=C host f h i seen=" "
  host="$(normalize_host "${RS_SERVER_HOST:-}")"
  local -a files=("$GAMELINK_ENV" "$GAMELINK_ACCOUNT_ENV") hosts=() from=()
  if [ -z "$host" ]; then
    etc_env_files
    files+=("${ETC_ENV_FILES[@]}")
  fi
  if [ -n "$host" ]; then
    hosts+=("$host"); from+=("the environment")
  else
    for f in "${files[@]}"; do
      [ -r "$f" ] || continue
      h="$(normalize_host "$(read_env_file "$f" RS_SERVER_HOST)")"
      [ -n "$h" ] || continue
      case "$seen" in *" $h "*) ;; *) hosts+=("$h"); from+=("$f"); seen="$seen$h " ;; esac
    done
  fi
  [ "${#hosts[@]}" -gt 0 ] || { hosts=("$DEFAULT_GAME_HOST"); from=("the default"); }
  # The error names where the value came from, never the value (it can sit next to secrets).
  for i in "${!hosts[@]}"; do
    h="${hosts[$i]}"
    [[ "$h" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$ ]] || die "not a host name: RS_SERVER_HOST in ${from[$i]}"
  done
  printf '%s\n' "${hosts[@]}"
}

extract_url_port() {
  local url="$1" hostport port
  [ -n "$url" ] || return 0
  # Read the URL as the bot's URL parser does (loadConfig takes only plain scheme://host text, but this
  # reads any setting the same way): it drops every tab and newline and the controls and spaces at the
  # ends, skips every / and \ after the scheme, and ends the host at a /, \, ? or #.
  url="${url//[$'\t\n\r']/}"
  url="${url#"${url%%[![:cntrl:] ]*}"}"; url="${url%"${url##*[![:cntrl:] ]}"}"
  hostport="${url#*:}"; hostport="${hostport#"${hostport%%[!/\\]*}"}"
  hostport="${hostport%%[/\\?#]*}"; hostport="${hostport##*@}"
  case "$hostport" in
    *:*) port="${hostport##*:}" ;;
    *) return 0 ;;
  esac
  [[ "$port" =~ ^[0-9]+$ ]] || return 0
  # The bot reads the port of a URL in decimal (new URL('wss://h:0008443').port is '8443'), and
  # iptables would read a leading zero as octal: drop the zeros before the length check, so any
  # number of them is read as the bot reads it. All zeros print 0. check_ports refuses a value
  # over 65535.
  port="${port#"${port%%[!0]*}"}"
  port="${port:-0}"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || return 0
  printf '%s' "$port"
}

# GAME_PORTS plus any explicit port of RS_GATEWAY_URL and RS_BOT_PAGE_URL, so that a valid
# setting is never cut off by these rules.
game_ports() {
  local ports="$GAME_PORTS" name f port
  local -a files=("$GAMELINK_ENV" "$GAMELINK_ACCOUNT_ENV")
  etc_env_files
  files+=("${ETC_ENV_FILES[@]}")
  # Port 0 is no port a connection can use: refuse the setting by name (never print the URL).
  for name in RS_GATEWAY_URL RS_BOT_PAGE_URL; do
    port="$(extract_url_port "${!name:-}")"
    [ "$port" != 0 ] || die "$name has port 0; set the port of the game server or leave the port out"
    if [ -n "$port" ]; then
      case ",$ports," in *",$port,"*) ;; *) ports="$ports,$port" ;; esac
    fi
    for f in "${files[@]}"; do
      [ -r "$f" ] || continue
      port="$(extract_url_port "$(read_env_file "$f" "$name")")"
      [ "$port" != 0 ] || die "$name in $f has port 0; set the port of the game server or leave the port out"
      if [ -n "$port" ]; then
        case ",$ports," in *",$port,"*) ;; *) ports="$ports,$port" ;; esac
      fi
    done
  done
  printf '%s' "$ports"
}

is_ipv4() { [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; }
is_ipv6() { [[ "$1" =~ ^[0-9A-Fa-f:]+$ ]] && [[ "$1" == *:* ]]; }

# $1 = 4 or 6. The nameservers of RESOLV_CONF of that family, one per line.
resolvers() {
  local fam="$1" ip
  [ -r "$RESOLV_CONF" ] || return 0
  while read -r ip; do
    ip="${ip%%%*}"
    if [ "$fam" = 4 ] && is_ipv4 "$ip"; then echo "$ip"; fi
    if [ "$fam" = 6 ] && is_ipv6 "$ip"; then echo "$ip"; fi
  done < <(awk '$1 == "nameserver" { print $2 }' "$RESOLV_CONF")
}

# $1 = host, $2 = 4 or 6. The addresses of the host of that family, sorted, one per line.
host_ips() {
  local host="$1" fam="$2" ip
  while read -r ip; do
    if [ "$fam" = 4 ] && is_ipv4 "$ip"; then echo "$ip"; fi
    if [ "$fam" = 6 ] && is_ipv6 "$ip"; then echo "$ip"; fi
  done < <(getent ahosts "$host" 2>/dev/null | awk '{ print $1 }' | sort -u)
}

# $1 = 4 or 6, $2 = chain, $3 = the game addresses (split by spaces), $4 = the resolvers.
# Prints the input for iptables-restore --noflush. The chain line empties the chain.
game_rules() {
  local fam="$1" chain="$2" ips="$3" dns="$4" mask=32 reject=icmp-port-unreachable ip lo_flag
  [ "$fam" = 6 ] && { mask=128; reject=icmp6-port-unreachable; }
  echo "*filter"
  echo ":$chain - [0:0]"
  echo "-A $chain -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"
  for ip in $dns; do
    lo_flag=""
    if [[ "$ip" == 127.* ]] || [ "$ip" = ::1 ]; then
      lo_flag="-o lo "
    fi
    echo "-A $chain ${lo_flag}-d $ip/$mask -p udp --dport 53 -j ACCEPT"
    echo "-A $chain ${lo_flag}-d $ip/$mask -p tcp --dport 53 -j ACCEPT"
  done
  for ip in $ips; do
    echo "-A $chain -d $ip/$mask -p tcp -m multiport --dports $(multiport "$GAME_PORTS") -j ACCEPT"
  done
  echo "-A $chain -p tcp -j REJECT --reject-with tcp-reset"
  echo "-A $chain -j REJECT --reject-with $reject"
  echo "COMMIT"
}

# $1 = iptables or ip6tables, $2 = chain
add_game_jump() {
  ensure_top_jump "$1" "$2" "$GAME_USER"
}

has_game_rules() {
  iptables -w -n -L "$GCHAIN4" >/dev/null 2>&1 || return 1
  ip6tables -w -n -L "$GCHAIN6" >/dev/null 2>&1 || return 1
  { iptables -w -S "$GCHAIN4" 2>/dev/null || true; ip6tables -w -S "$GCHAIN6" 2>/dev/null || true; } | grep -q -- '--dports'
}

# Adds the addresses $2 (split by white space) of the host $1 to ips4, ips6 and seen of the caller.
add_game_ips() {
  local ip
  for ip in $2; do
    seen+="$1 $ip"$'\n'
    if is_ipv4 "$ip"; then ips4+="$ip "; elif is_ipv6 "$ip"; then ips6+="$ip "; fi
  done
}

# $1 = the game hosts, split by spaces. Sets ips4, ips6 and seen of the caller to their addresses, and
# unresolved to the hosts that have none.
resolve_game_hosts() {
  local h ips
  ips4=""; ips6=""; seen=""; unresolved=""
  for h in $1; do
    ips="$(host_ips "$h" 4; host_ips "$h" 6)"
    [ -n "$ips" ] || unresolved+="$h "
    add_game_ips "$h" "$ips"
  done
}

# Replaces both game chains with the rules for ips4/ips6 and dns4/dns6 of the caller.
write_game_rules() {
  game_rules 4 "$GCHAIN4" "$ips4" "$dns4" | iptables-restore -w --noflush
  game_rules 6 "$GCHAIN6" "$ips6" "$dns6" | ip6tables-restore -w --noflush
  add_game_jump iptables "$GCHAIN4"
  add_game_jump ip6tables "$GCHAIN6"
}

# $1 = egress or refresh, $2 = seconds to wait for DNS when no populated game chain is there.
apply_game_egress() {
  local how="$1" wait="${2:-0}" hosts h unresolved seen ips4 ips6 dns4 dns6 tries nap
  local ipt
  # The wait below ends by the clock: SECONDS counts from here (bash takes SECONDS from the
  # environment, so set it).
  SECONDS=0
  for ipt in iptables ip6tables iptables-restore ip6tables-restore getent; do
    command -v "$ipt" >/dev/null || die "$ipt is not installed"
  done
  [[ "$GAME_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "not a user name: '$GAME_USER'"
  id -u "$GAME_USER" >/dev/null 2>&1 || die "user '$GAME_USER' does not exist"
  [[ "$GAME_DNS_RETRY_SEC" =~ ^[1-9][0-9]{0,3}$ ]] || die "GAME_DNS_RETRY_SEC must be from 1 to 9999, not '$GAME_DNS_RETRY_SEC'"
  GAME_PORTS="$(game_ports)"
  check_ports "$GAME_PORTS"
  hosts="$(game_host | tr '\n' ' ')"
  hosts="${hosts% }"
  resolve_game_hosts "$hosts"
  dns4="$(resolvers 4 | tr '\n' ' ')"
  dns6="$(resolvers 6 | tr '\n' ' ')"
  if [ -z "${ips4// /}${ips6// /}" ]; then
    if has_game_rules; then
      add_game_jump iptables "$GCHAIN4"
      add_game_jump ip6tables "$GCHAIN6"
      say "warning: $hosts does not resolve; the game egress rules stay as they are"
      [ "$how" = refresh ] && return 0
      return 1
    fi
    say "warning: $hosts does not resolve; $GAME_USER gets DNS only (fail closed)"
    if [ "$wait" -gt 0 ]; then
      # At boot DNS can answer later than network-online.target. Units ordered after this one
      # (gamelink) wait for it, and the game user meanwhile reaches DNS only. The wait ends
      # $wait seconds after the start by the clock, so slow lookups cannot stretch it: the start
      # takes at most the wait plus one round of lookups, which TimeoutStartSec of
      # rsgame-egress.service leaves time for. The count of tries also ends it, in case the clock
      # is set back during the wait.
      write_game_rules
      tries=$(( (wait + GAME_DNS_RETRY_SEC - 1) / GAME_DNS_RETRY_SEC ))
      say "waiting up to ${wait} s for $hosts to resolve"
      while [ -z "${ips4// /}${ips6// /}" ] && [ "$tries" -gt 0 ] && [ "$SECONDS" -lt "$wait" ]; do
        nap=$(( wait - SECONDS ))
        if [ "$nap" -gt "$GAME_DNS_RETRY_SEC" ]; then nap="$GAME_DNS_RETRY_SEC"; fi
        if [ "$nap" -lt 1 ]; then break; fi
        sleep "$nap"
        tries=$((tries - 1))
        resolve_game_hosts "$hosts"
      done
      # The resolvers can change while the network comes up (DHCP writes resolv.conf late), so the
      # rules below allow those of this moment.
      dns4="$(resolvers 4 | tr '\n' ' ')"
      dns6="$(resolvers 6 | tr '\n' ' ')"
    fi
  fi
  # Several hosts, and not all of them answer: one lost answer must not cut a host, so its last addresses stay.
  if [ -n "$unresolved" ] && [ -n "${ips4// /}${ips6// /}" ]; then
    say "warning: ${unresolved% } does not resolve; its last known addresses stay"
    for h in $unresolved; do
      add_game_ips "$h" "$(awk -v h="$h" '$1 == h { print $2 }' "$GAME_SEEN" 2>/dev/null || true)"
    done
  fi
  # Two hosts can have the same address.
  ips4="$(tr ' ' '\n' <<<"$ips4" | sed '/^$/d' | sort -u | tr '\n' ' ')"
  ips6="$(tr ' ' '\n' <<<"$ips6" | sed '/^$/d' | sort -u | tr '\n' ' ')"
  write_game_rules
  if [ -n "$seen" ]; then
    { mkdir -p "$(dirname "$GAME_SEEN")" && printf '%s' "$seen" >"$GAME_SEEN.new" && mv -f "$GAME_SEEN.new" "$GAME_SEEN"; } 2>/dev/null || say "warning: cannot write $GAME_SEEN"
  fi
  say "iptables: $GAME_USER may reach DNS (${dns4:-none} ) and $hosts [${ips4:-none} ] ports $GAME_PORTS/tcp"
  say "ip6tables: $GAME_USER may reach DNS (${dns6:-none} ) and $hosts [${ips6:-none} ] ports $GAME_PORTS/tcp"
  [ -n "${ips4// /}${ips6// /}" ]
}

show_status() {
  if command -v ufw >/dev/null; then ufw status verbose; else echo "ufw: not installed"; fi
  local ipt chain
  for chain in "$CHAIN4" "$CHAIN6" "$GCHAIN4" "$GCHAIN6"; do
    ipt=iptables; [[ "$chain" == *6 ]] && ipt=ip6tables
    echo "--- $ipt $chain"
    if "$ipt" -w -n -L "$chain" >/dev/null 2>&1; then
      "$ipt" -w -S OUTPUT | grep -- "-j $chain\$" || echo "no jump from OUTPUT to $chain"
      "$ipt" -w -n -v -L "$chain"
    else
      echo "chain $chain: not present"
    fi
  done
  show_ssh_failures
}

# Optional: the count of failed SSH logins in the last 24 hours. Password login is off, so
# fail2ban adds little; this count only shows how much the port is tried.
show_ssh_failures() {
  command -v journalctl >/dev/null || { echo "--- ssh: journalctl not found"; return 0; }
  local n
  n="$(journalctl -q -u ssh -u sshd --since '24 hours ago' -o cat 2>/dev/null     | grep -cE 'Failed (password|publickey)|Invalid user|Connection closed by authenticating user|maximum authentication attempts' || true)"
  echo "--- ssh: ${n:-0} failed logins in the last 24 hours"
}

mode="${1:-}"
case "$mode" in
  apply)
    need_root
    port="${2:-$DEFAULT_PORT}"; check_ports "$port"
    check_egress "$port"
    apply_ufw
    apply_egress "$port"
    if [ ! -e /etc/systemd/system/rsbox-egress.service ]; then
      say "to keep the egress rules after a reboot, install deploy/systemd/rsbox-egress.service"
    fi
    ;;
  egress)
    need_root
    port="${2:-$DEFAULT_PORT}"; check_ports "$port"
    apply_egress "$port"
    ;;
  game-egress)
    need_root
    apply_game_egress egress
    ;;
  game-egress-refresh)
    need_root
    wait_sec=0
    if [ "$#" -gt 1 ]; then
      if [ "$#" -ne 3 ] || [ "$2" != --wait ]; then die "usage: $0 game-egress-refresh [--wait SECONDS]"; fi
      [[ "$3" =~ ^[0-9]{1,5}$ ]] || die "--wait takes seconds (0 to 99999), not '$3'"
      wait_sec="$3"
    fi
    apply_game_egress refresh "$wait_sec"
    ;;
  status)
    need_root
    show_status
    ;;
  undo)
    need_root
    shift
    scope=all ufw_off=no
    for arg in "$@"; do
      case "$arg" in
        box|game) scope="$arg" ;;
        --ufw) ufw_off=yes ;;
        *) die "undo takes box, game and --ufw, not '$arg'" ;;
      esac
    done
    if [ "$scope" != game ]; then
      remove_chain iptables "$CHAIN4"
      remove_chain ip6tables "$CHAIN6"
    fi
    if [ "$scope" != box ]; then
      remove_chain iptables "$GCHAIN4" "$GAME_USER"
      remove_chain ip6tables "$GCHAIN6" "$GAME_USER"
      rm -f "$GAME_SEEN"
    fi
    if [ "$ufw_off" = yes ]; then
      say "ufw: disable"
      ufw --force disable >/dev/null
    else
      say "ufw is not changed (use 'undo --ufw' to disable it)"
    fi
    ;;
  *)
    echo "usage: $0 apply [PORTS] | egress [PORTS] | game-egress | game-egress-refresh [--wait SECONDS] | status | undo [box|game] [--ufw]" >&2
    exit 2
    ;;
esac
