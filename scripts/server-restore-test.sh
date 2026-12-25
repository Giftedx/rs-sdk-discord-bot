#!/usr/bin/env bash
# Restore test of the newest backup of scripts/server-backup.sh. Run as root.
#
#   server-restore-test.sh [ARCHIVE]
#
# It extracts the archive (default: the newest rs-discord-bot-*.tar.gz in BACKUP_DIR) to a new
# temporary directory, checks that secrets/ and data/bot.sqlite are in it and that SQLite can
# open the database ("PRAGMA integrity_check" must give "ok"), prints the sizes and removes the
# temporary directory. It writes nothing to the live files of the bot.
# Without ARCHIVE it also fails when the newest backup is older than MAX_AGE_H hours: a stopped
# rs-backup.timer makes no unit fail, so nothing else tells the operator that the backups ended.
# SQLite: sqlite3 (SQLITE3) if it is installed, else bun:sqlite through BUN (default
# /usr/local/bin/bun). The database comes from the live bot.sqlite, which rsbot writes, so either
# one opens a private copy as nobody (runuser), never as root.
#
# Environment overrides:
#   BACKUP_DIR           Archive directory when ARCHIVE is omitted (default /var/backups/rs-discord-bot)
#   DB_REL               Relative database path inside the archive (default data/bot.sqlite)
#   GAMELINK_ETC         Split-mode gamelink config dir to check for account.env (default /etc/rs-gamelink)
#   BACKUP_AGE_IDENTITY  Optional age identity file for decrypting .tar.gz.age archives
#   AGE                  age binary name or path (default age)
#   BUN                  Bun binary path for bun:sqlite fallback (default /usr/local/bin/bun)
#   SQLITE3              sqlite3 binary name or absolute path (default sqlite3)
#   TMPDIR               Temporary directory for extraction (default /tmp)
set -euo pipefail
# The C locale throughout: under tr_TR, [a-z] leaves out i, so a name with an i fails a check.
export LC_ALL=C

BACKUP_DIR="${BACKUP_DIR:-/var/backups/rs-discord-bot}"
BUN="${BUN:-/usr/local/bin/bun}"
SQLITE3="${SQLITE3:-sqlite3}"
AGE_BIN="${AGE:-age}"
BACKUP_AGE_IDENTITY="${BACKUP_AGE_IDENTITY:-}"
DB_REL="${DB_REL:-data/bot.sqlite}"

die() { echo "rs-restore-test: $*" >&2; exit 1; }
say() { echo "rs-restore-test: $*"; }

[ "$#" -le 1 ] || { echo "usage: $0 [ARCHIVE]" >&2; exit 2; }
[[ "$DB_REL" != /* && ! "$DB_REL" =~ (^|/)\.\.(/|$) ]] || die "DB_REL '$DB_REL' must be a relative path without '..'"
[ "$(id -u)" -eq 0 ] || die "run this script as root"

# Not 48: after a day or two of downtime, the timers of the backup and of this test both fire at
# boot, each with its own random delay, and this test can be first.
MAX_AGE_H=72
fail=0
archive="${1:-}"
if [ -z "$archive" ]; then
  [ -d "$BACKUP_DIR" ] || die "$BACKUP_DIR does not exist"
  # The names hold the time (UTC) and sort by it, so the newest is last.
  name="$(find "$BACKUP_DIR" -maxdepth 1 -type f -regextype posix-extended -regex '.*/rs-discord-bot-[0-9]{8}T[0-9]{6}Z\.tar\.gz(\.age)?' -printf '%f\n' | sort | tail -n 1)"
  [ -n "$name" ] || die "no backup in $BACKUP_DIR"
  archive="$BACKUP_DIR/$name"
  t="${name#rs-discord-bot-}"
  made="$(date -u -d "${t:0:4}-${t:4:2}-${t:6:2} ${t:9:2}:${t:11:2}:${t:13:2}" +%s)" || die "cannot read the time in the name $name"
  age_h=$(( ($(date +%s) - made) / 3600 ))
  if [ "$age_h" -ge "$MAX_AGE_H" ]; then
    say "FAILED the newest backup is $age_h h old (limit $MAX_AGE_H h). Read: systemctl status rs-backup.timer rs-backup.service. Start a stopped timer with: systemctl enable --now rs-backup.timer"
    fail=1
  fi
fi
[ -f "$archive" ] || die "$archive is not a file"
say "archive $archive ($(stat -c %s "$archive") bytes)"

umask 077
tmp="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/rs-restore-test.XXXXXX")" && pwd -P)"
dbtmp=""
dec_archive=""
trap 'rm -rf "$tmp" ${dbtmp:+"$dbtmp"} ${dec_archive:+"$dec_archive"}' EXIT

tar_archive="$archive"
if [[ "$archive" == *.age ]]; then
  [ -n "$BACKUP_AGE_IDENTITY" ] || die "$archive is age-encrypted; set BACKUP_AGE_IDENTITY to decrypt it"
  [ -r "$BACKUP_AGE_IDENTITY" ] || die "BACKUP_AGE_IDENTITY $BACKUP_AGE_IDENTITY is not readable"
  command -v "$AGE_BIN" >/dev/null || die "$AGE_BIN is not installed"
  dec_archive="$(mktemp "${TMPDIR:-/tmp}/rs-restore-dec.XXXXXX.tar.gz")"
  "$AGE_BIN" -d -i "$BACKUP_AGE_IDENTITY" -o "$dec_archive" "$archive" || die "age decryption failed for $archive"
  tar_archive="$dec_archive"
fi

# The archive holds secrets/, data/ and, in split mode, rs-gamelink-etc/; refuse absolute paths and "..".
# Read the whole listing first. With pipefail, "tar | grep -q" can end with 141 (SIGPIPE) on a
# match, and then the check passes.
listing="$(tar -tzf "$tar_archive")" || die "cannot list $archive"
if grep -qE '(^/|(^|/)\.\.(/|$))' <<<"$listing"; then
  die "the archive holds an absolute path or '..'; not extracted"
fi
verbose="$(tar -tvzf "$tar_archive")" || die "cannot list $archive"
if grep -qE '^[lh]' <<<"$verbose"; then
  die "the archive holds a link; not extracted"
fi
if [ -n "$verbose" ] && grep -qEv '^[-d]' <<<"$verbose"; then
  die "the archive holds a non-regular entry; not extracted"
fi

tar -xzf "$tar_archive" -C "$tmp" --no-same-owner --no-same-permissions

if [ -d "$tmp/secrets" ]; then
  say "secrets/: $(find "$tmp/secrets" -type f | wc -l) files, $(du -sb "$tmp/secrets" | cut -f1) bytes"
else
  say "FAILED secrets/ is not in the archive"; fail=1
fi
# Split mode: the game account is in /etc/rs-gamelink, and the backup must hold it.
if [ -d "${GAMELINK_ETC:-/etc/rs-gamelink}" ]; then
  if [ -f "$tmp/rs-gamelink-etc/account.env" ]; then
    say "rs-gamelink-etc/: $(find "$tmp/rs-gamelink-etc" -type f | wc -l) files"
  else
    say "FAILED rs-gamelink-etc/account.env is not in the archive (split mode)"; fail=1
  fi
fi

db="$tmp/$DB_REL"
if [ -f "$db" ] && [ ! -L "$db" ]; then
  say "$DB_REL: $(stat -c %s "$db") bytes"
  if [ -e "${db}-wal" ]; then
    say "FAILED ${DB_REL}-wal is present in the archive (inconsistent WAL backup)"
    fail=1
  fi
  if command -v "$SQLITE3" >/dev/null || [ -x "$BUN" ]; then
    js='import { Database } from "bun:sqlite";
const db = new Database(process.argv[2], { readonly: true });
const q = (s) => Object.values(db.query(s).get())[0];
console.log(q("PRAGMA integrity_check"));
console.log(q("SELECT count(*) FROM sqlite_master WHERE type = '"'"'table'"'"'"));'
    dbtmp="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/rs-restore-db.XXXXXX")" && pwd -P)"
    cp "$db" "$dbtmp/check.sqlite"
    [ -f "${db}-wal" ] && cp "${db}-wal" "$dbtmp/check.sqlite-wal"
    [ -f "${db}-shm" ] && cp "${db}-shm" "$dbtmp/check.sqlite-shm"
    printf '%s\n' "$js" > "$dbtmp/check.mjs"
    chown -R nobody:nogroup "$dbtmp" 2>/dev/null || chown -R nobody "$dbtmp"
    if command -v "$SQLITE3" >/dev/null; then
      check="$( ( cd "$dbtmp" && runuser -u nobody -- "$SQLITE3" -readonly ./check.sqlite 'PRAGMA integrity_check;' ) 2>&1 || true )"
      tables="$( ( cd "$dbtmp" && runuser -u nobody -- "$SQLITE3" -readonly ./check.sqlite "SELECT count(*) FROM sqlite_master WHERE type = 'table';" ) 2>&1 || true )"
    else
      out="$( ( cd "$dbtmp" && runuser -u nobody -- "$BUN" --no-env-file --config=/dev/null ./check.mjs ./check.sqlite ) 2>&1 || true )"
      check="$(sed -n 1p <<<"$out")"
      tables="$(sed -n 2p <<<"$out")"
    fi
  else
    check="no $SQLITE3 and no $BUN"; tables=""
  fi
  if [ ! -s "$db" ]; then
    say "FAILED $DB_REL is empty (0 bytes)"; fail=1
  elif [ "$check" = ok ] && [[ "$tables" =~ ^[1-9][0-9]*$ ]]; then
    say "$DB_REL: integrity_check ok, $tables tables"
  elif [ "$check" = ok ]; then
    say "FAILED $DB_REL has no tables ($tables)"; fail=1
  else
    say "FAILED $DB_REL: SQLite gives: $check"; fail=1
  fi
else
  say "FAILED $DB_REL is not in the archive"; fail=1
fi

say "extracted size: $(du -sb "$tmp" | cut -f1) bytes; the temporary directory is removed"
if [ "$fail" -eq 0 ]; then say "restore test passed"; else say "restore test FAILED"; fi
exit "$fail"
