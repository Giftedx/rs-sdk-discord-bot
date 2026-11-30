#!/usr/bin/env bash
# Backup of the bot server. Run as root; deploy/systemd/rs-backup.timer runs it daily.
#
# It writes one tar.gz to BACKUP_DIR (default /var/backups/rs-discord-bot) with mode 600.
# The archive holds:
#   secrets/   the game account and the bot settings, with the tokens
#   data/      the notes, the scripts and the database of the bot
#   rs-gamelink-etc/  /etc/rs-gamelink in split mode: the game account and the socket token
# Each SQLite database (*.db, *.sqlite, *.sqlite3) is copied with "sqlite3 .backup", or with
# bun:sqlite "VACUUM INTO" when sqlite3 is not installed, which gives a consistent copy while
# the bot runs. If neither sqlite3 nor bun is available, the script keeps a plain file copy
# (which can be inconsistent if the bot writes at the same time) and logs a warning.
# The script keeps the newest KEEP archives (default 14) and deletes the older ones.
#
# Environment overrides:
#   APP_DIR               App root (default /opt/rs-discord-bot)
#   BACKUP_DIR            Archive output directory (default /var/backups/rs-discord-bot)
#   KEEP                  Number of archives to retain (default 14)
#   ENV_FILE              Bot env file for DATA_DIR lookup (default $APP_DIR/secrets/bot.env)
#   DATA_DIR              Bot data directory (default from ENV_FILE, else data under APP_DIR)
#   GAMELINK_ETC          Split-mode gamelink config dir (default /etc/rs-gamelink)
#   BACKUP_AGE_RECIPIENT  Optional age recipient public key (encrypts archive to .tar.gz.age)
#   AGE                   age binary name or path (default age)
#   BUN                   Bun binary path for bun:sqlite fallback (default /usr/local/bin/bun)
#   SQLITE3               sqlite3 binary name or path (default sqlite3)
#
# Restore:
#   1. sudo systemctl stop rs-discord-bot.service rs-gamelink.service
#   2. Look at the archive: sudo tar -tzf /var/backups/rs-discord-bot/rs-discord-bot-<time>.tar.gz
#   3. Extract it into the app directory:
#        sudo tar -xzpf /var/backups/rs-discord-bot/rs-discord-bot-<time>.tar.gz -C /opt/rs-discord-bot
#      This replaces secrets/ and data/. Databases are in data/ at their usual paths.
#   4. Make sure that the owner is correct:
#        sudo chown -R rsbot:rsbot /opt/rs-discord-bot/data
#        sudo chown -R rsbot:rsbot /opt/rs-discord-bot/secrets   (the owner that
#        scripts/server-bootstrap.sh gives, mode 700; tar -p keeps the modes)
#   5. Split mode only: the archive put rs-gamelink-etc/ in the app directory. Move it back to
#      /etc/rs-gamelink with its owners and modes, and delete the copy in the app directory:
#        sudo install -d -m 750 -o root -g rsgate /etc/rs-gamelink
#        sudo install -m 600 -o rsgame -g rsgame /opt/rs-discord-bot/rs-gamelink-etc/account.env /etc/rs-gamelink/
#        sudo install -m 640 -o root -g rsgate /opt/rs-discord-bot/rs-gamelink-etc/token /etc/rs-gamelink/
#        sudo install -m 640 -o root -g rsgame /opt/rs-discord-bot/rs-gamelink-etc/gamelink.env /etc/rs-gamelink/   (if it exists)
#        sudo rm -rf /opt/rs-discord-bot/rs-gamelink-etc
#   6. If a "*-wal" or "*-shm" file of an old database is next to a restored database, delete it.
#   7. sudo systemctl start rs-gamelink.service rs-discord-bot.service
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/rs-discord-bot}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/rs-discord-bot}"
KEEP="${KEEP:-14}"
BACKUP_AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
AGE_BIN="${AGE:-age}"

log() { echo "rs-backup: $*"; }
die() { echo "rs-backup: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run this script as root"
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || die "KEEP must be a positive number"
[ -d "$APP_DIR" ] || die "$APP_DIR does not exist"
APP_DIR="$(cd "$APP_DIR" && pwd -P)"
ENV_FILE="${ENV_FILE:-$APP_DIR/secrets/bot.env}"

# Read one NAME=value line from ENV_FILE without running the file.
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

data_dir_raw="${DATA_DIR:-$(read_env DATA_DIR "$ENV_FILE")}"
data_dir_raw="${data_dir_raw:-data}"
if [[ "$data_dir_raw" =~ (^|/)\.\.(/|$) ]]; then
  die "DATA_DIR '$data_dir_raw' must not contain '..'"
fi
if [[ "$data_dir_raw" = /* || "$data_dir_raw" =~ ^[A-Za-z]:/ ]]; then
  data_dir="$data_dir_raw"
else
  data_dir="$APP_DIR/$data_dir_raw"
fi
if [ -L "$data_dir" ] || [ ! -d "$data_dir" ]; then
  die "DATA_DIR $data_dir is not a real directory"
fi
data_dir="$(cd "$data_dir" && pwd -P)"

if [ -n "$BACKUP_AGE_RECIPIENT" ]; then
  command -v "$AGE_BIN" >/dev/null || die "BACKUP_AGE_RECIPIENT is set, but $AGE_BIN is not installed"
fi

umask 077
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd -P)"
chmod 700 "$BACKUP_DIR"
exec 9>"$BACKUP_DIR/.lock"
flock -n 9 || die "another backup is already running"

tar_name="rs-discord-bot-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
if [ -n "$BACKUP_AGE_RECIPIENT" ]; then
  name="$tar_name.age"
  tar_tmp="$BACKUP_DIR/.$tar_name.part"
  tmp="$BACKUP_DIR/.$name.part"
else
  name="$tar_name"
  tar_tmp="$BACKUP_DIR/.$name.part"
  tmp="$tar_tmp"
fi
stage="$(mktemp -d "$BACKUP_DIR/.stage.XXXXXX")"
# A failed tar (a full disk) must not leave its part file. After the mv, $tmp no longer exists.
work=""
trap 'rm -rf "$stage" "$tmp" "$tar_tmp" ${work:+"$work"}' EXIT
# Part files and stages of an earlier run that was killed.
find "$BACKUP_DIR" -maxdepth 1 \( -name '.rs-discord-bot-*.tar.gz.part' -o -name '.rs-discord-bot-*.tar.gz.age.part' -o -name '.stage.*' \) ! -path "$stage" -exec rm -rf {} +

parts=()
if [ -d "$APP_DIR/secrets" ] && [ ! -L "$APP_DIR/secrets" ]; then
  cp -R --no-dereference --preserve=mode,timestamps "$APP_DIR/secrets" "$stage/secrets"
  if [ -n "$(find "$stage/secrets" ! -type f ! -type d -print -quit)" ]; then
    find "$stage/secrets" ! -type f ! -type d -delete
    log "warning: skipped non-regular entries in secrets/"
  fi
  parts+=("secrets")
elif [ -L "$APP_DIR/secrets" ]; then
  log "warning: $APP_DIR/secrets is a symbolic link; not in the backup"
else
  log "warning: $APP_DIR/secrets does not exist; not in the backup"
fi

cp -R --no-dereference --preserve=mode,timestamps "$data_dir" "$stage/data"
find "$stage/data" -mindepth 1 -maxdepth 2 -name jobs -exec rm -rf -- {} +
bad_db="$(find "$stage/data" -name 'bot.sqlite' ! -type f -print -quit)"
if [ -n "$bad_db" ]; then
  die "${bad_db#"$stage"/} is not a regular file; refusing backup"
fi
if [ -n "$(find "$stage/data" ! -type f ! -type d -print -quit)" ]; then
  find "$stage/data" ! -type f ! -type d -delete
  log "warning: skipped non-regular entries in data/"
fi
parts+=("data")
# Split mode keeps the game account and the socket token in /etc/rs-gamelink.
GAMELINK_ETC="${GAMELINK_ETC:-/etc/rs-gamelink}"
if [ -d "$GAMELINK_ETC" ] && [ ! -L "$GAMELINK_ETC" ]; then
  cp -R --no-dereference --preserve=mode,timestamps "$GAMELINK_ETC" "$stage/rs-gamelink-etc"
  if [ -n "$(find "$stage/rs-gamelink-etc" ! -type f ! -type d -print -quit)" ]; then
    find "$stage/rs-gamelink-etc" ! -type f ! -type d -delete
    log "warning: skipped non-regular entries in rs-gamelink-etc/"
  fi
  parts+=("rs-gamelink-etc")
elif [ -L "$GAMELINK_ETC" ]; then
  log "warning: $GAMELINK_ETC is a symbolic link; not in the backup"
fi
[ "${#parts[@]}" -gt 0 ] || die "nothing to back up"

# Replace the plain copy of each database with a consistent one.
# - The list comes from the stage, which only root can write, and not from the live tree, which
#   rsbot can change during the run. find does not follow symbolic links, so each $stage/$rel is
#   a regular file in a real directory of the stage.
# - The copy runs as the owner of data/ (runuser), so it can read no file that the owner cannot
#   read, also when the owner swaps a live path for a symbolic link.
# - The copy goes to a numbered file in a private work directory. No file name from data/ goes
#   into a sqlite3 command, so a name with a quote or a newline cannot add a command.
# - Root reads that file back through the owner as well, and writes it into the stage only after
#   it removes what was at that path and checks that $out is a regular non-symlink file.
if [ -d "$stage/data" ]; then
  owner="$(stat -c %U "$data_dir")"
  [ -n "$owner" ] && [ "$owner" != root ] || die "$data_dir owner '$owner' is not allowed"
  work="$(cd "$(mktemp -d)" && pwd -P)"
  chown "$owner" "$work"
  as_owner() { runuser -u "$owner" -- "$@"; }
  BUN_BIN="${BUN:-/usr/local/bin/bun}"
  SQLITE3_BIN="${SQLITE3:-sqlite3}"
  i=0
  while IFS= read -r -d '' staged; do
    rel="${staged#"$stage"/}"
    db="$data_dir/${rel#data/}"
    i=$((i + 1))
    out="$work/$i.db"
    # Consistent backup is mandatory for bot.sqlite; other non-primary files warn on failure.
    backup_ok=1
    if command -v "$SQLITE3_BIN" >/dev/null; then
      how="sqlite3 .backup"
      bs="\\"
      dq='"'
      out_arg=${out//"$bs"/"$bs$bs"}
      out_arg=${out_arg//"$dq"/"$bs$dq"}
      as_owner "$SQLITE3_BIN" -cmd '.timeout 5000' "$db" ".backup \"$out_arg\"" || backup_ok=0
    elif [ -x "$BUN_BIN" ]; then
      # VACUUM INTO writes one consistent copy, also while the bot writes the database.
      how="VACUUM INTO (bun:sqlite)"
      ( cd "$work" && as_owner env DB_SRC="$db" DB_DST="$out" "$BUN_BIN" --no-env-file --config=/dev/null -e \
        'const { Database } = require("bun:sqlite"); const d = new Database(process.env.DB_SRC, { readonly: true }); d.exec("PRAGMA busy_timeout = 5000;"); d.run("VACUUM INTO ?", [process.env.DB_DST]); d.close();' ) || backup_ok=0
    else
      if [ "${rel##*/}" = bot.sqlite ]; then
        die "cannot back up $rel consistently: neither sqlite3 nor $BUN_BIN is available"
      fi
      log "warning: sqlite3 is not installed; $rel is a plain copy and can be inconsistent"
      continue
    fi
    rm -rf "$stage/$rel.consistent"
    if [ "$backup_ok" -eq 1 ] && [ -f "$out" ] && [ ! -L "$out" ] && as_owner cat -- "$out" > "$stage/$rel.consistent" && [ -s "$stage/$rel.consistent" ]; then
      mv -f "$stage/$rel.consistent" "$stage/$rel"
      rm -rf "$stage/$rel-wal" "$stage/$rel-shm" "$stage/$rel-journal"
      log "database $rel: $how"
    else
      rm -rf "$stage/$rel.consistent"
      as_owner rm -f -- "$out"
      if [ "${rel##*/}" = bot.sqlite ]; then
        die "$how of $rel failed; refusing inconsistent plain copy"
      fi
      log "warning: $how of $rel failed; $rel is a plain copy and can be inconsistent"
    fi
    as_owner rm -f -- "$out"
  done < <(find "$stage/data" -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \) -print0)
fi

tar -czf "$tar_tmp" -C "$stage" "${parts[@]}"
tar -tzf "$tar_tmp" >/dev/null || die "archive verification failed for $tar_tmp"
if [ -n "$BACKUP_AGE_RECIPIENT" ]; then
  "$AGE_BIN" -r "$BACKUP_AGE_RECIPIENT" -o "$tmp" "$tar_tmp" || die "age encryption failed"
  rm -f "$tar_tmp"
fi
chmod 600 "$tmp"
mv "$tmp" "$BACKUP_DIR/$name"
log "wrote $BACKUP_DIR/$name ($(stat -c %s "$BACKUP_DIR/$name") bytes)"

# The names sort by time, so the oldest are first.
mapfile -t all < <(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'rs-discord-bot-*.tar.gz' -o -name 'rs-discord-bot-*.tar.gz.age' \) -printf '%f\n' | sort)
excess=$(( ${#all[@]} - KEEP ))
for (( i = 0; i < excess; i++ )); do
  rm -f "$BACKUP_DIR/${all[$i]}"
  log "deleted old backup ${all[$i]}"
done
