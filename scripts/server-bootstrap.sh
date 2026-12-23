#!/usr/bin/env bash
# Prepare the Ubuntu server for this project: system facts, packages, the user rsbot,
# Bun, the repository clone in /opt/rs-discord-bot, and Chrome for Testing.
#
# Requirements: Ubuntu 26.04 (the only tested version), and an admin SSH user whose sudo
# does not ask for a password. docs/deploy-server.md is the guide to this script.
#
# Usage (from your own machine, in a clone of this repository). The remote shell reads the
# whole script first, so no command in the script can read the rest of the script from stdin:
#   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap prepare' < scripts/server-bootstrap.sh
#   git push over SSH to the bare repository /home/rsbot/repo.git as rsbot:
#     git push --receive-pack='sudo -u rsbot git-receive-pack' <user>@<server>:/home/rsbot/repo.git <branch>
#   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap install <branch>' < scripts/server-bootstrap.sh
#   ssh <user>@<server> 'sudo bash -c "$(cat)" bootstrap chrome' < scripts/server-bootstrap.sh
#
# facts:   prints the CPU count, the memory, the disk, the kernel, the OS and two sysctl
#          values. It changes nothing.
# prepare: prints the facts, installs packages, creates rsbot (no sudo right), installs Bun
#          (verified against BUN_ZIP_SHA256) as the root-owned /usr/local/bin/bun that every
#          unit runs and gives rsbot a copy of it, and creates the empty bare repository.
# install: clones the branch with submodules to /opt/rs-discord-bot as rsbot (or updates
#          the clone) and runs bun install with the frozen lockfile and without a browser
#          download.
# chrome:  downloads Chrome for Testing CHROME_VERSION as root, checks the archive SHA-256,
#          extracts it to the root-owned /opt/rs-chrome/<version>/chrome-linux64, sets
#          /opt/rs-chrome to mode 0750 owned by root:<chrome-group> (rsgame in split mode,
#          else rsbot; override with CHROME_GROUP), installs and loads the AppArmor profile
#          that this script holds (profile_text), sets /home/rsbot/.cache to mode 700, and
#          writes RS_CHROME_PATH to /opt/rs-discord-bot/server.env and, in split mode, to
#          /etc/rs-gamelink/gamelink.env (GAMELINK_ENV). After a puppeteer update
#          that brings a new Chrome, change CHROME_VERSION and CHROME_ZIP_SHA256 (see the
#          comment above them) and run it again.
# create-account-env <name>: run as rsbot, not root (see create_account_env). Writes
#          /opt/rs-discord-bot/secrets/account.env once; refuses to replace an existing file.
# Run the phases only as shown: root executes the script text that comes over SSH, never a
# copy in /opt/rs-discord-bot, which rsbot can write.
# Outside apt packages, /opt/rs-discord-bot and the home of rsbot, the script changes only
# /usr/local/bin/bun, /opt/rs-chrome, /etc/apparmor.d/rsbot-chrome-for-testing and, when it
# exists, the RS_CHROME_PATH line of /etc/rs-gamelink/gamelink.env.
set -euo pipefail
# The C locale throughout: under tr_TR, [a-z] leaves out i, so a name with an i fails a check.
export LC_ALL=C

BUN_VERSION=1.4.5
BUN_ZIP_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
BUN_ZIP_URL=https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip
BUN_BIN=/usr/local/bin/bun
APP_USER=rsbot
APP_HOME=/home/$APP_USER
APP_DIR=/opt/rs-discord-bot
BARE_REPO=$APP_HOME/repo.git

phase=${1:-}
if [ "$phase" = create-account-env ]; then
  if [ "$(id -u)" -eq 0 ]; then
    echo "run create-account-env as $APP_USER, not as root" >&2
    exit 2
  fi
elif [ "$(id -u)" -ne 0 ]; then
  echo "run as root (sudo bash -c \"\$(cat)\" bootstrap <phase>)" >&2
  exit 2
fi

as_app() { sudo -u "$APP_USER" -H bash -lc "$1"; }

facts() {
  echo "== facts"
  echo "nproc: $(nproc)"
  grep '^MemTotal:' /proc/meminfo
  df -h / | tail -n 1 | awk '{print "disk /: size " $2 ", used " $3 ", available " $4}'
  echo "kernel: $(uname -r)"
  cat /etc/os-release
  sysctl kernel.apparmor_restrict_unprivileged_userns kernel.unprivileged_userns_clone 2>&1 || true
}

# Chrome for Testing needs these libraries. Ubuntu 24.04 and later rename some of them with
# the suffix t64; for each entry, install the first name that apt knows and print the choice.
CHROME_LIBS=(
  "libasound2t64 libasound2"
  "libatk-bridge2.0-0t64 libatk-bridge2.0-0"
  "libatk1.0-0t64 libatk1.0-0"
  "libcups2t64 libcups2"
  "libdrm2"
  "libgbm1"
  "libgtk-3-0t64 libgtk-3-0"
  "libnss3"
  "libxcomposite1"
  "libxdamage1"
  "libxfixes3"
  "libxkbcommon0"
  "libxrandr2"
  "libpango-1.0-0"
  "libcairo2"
  "libxshmfence1"
  "fonts-liberation"
  "fonts-noto-cjk"
  "fonts-noto-color-emoji"
)

pick_package() {
  local name
  for name in $1; do
    if [ -n "$(apt-cache policy "$name" 2>/dev/null | awk '/Candidate:/ && $2 != "(none)" {print $2}')" ]; then
      echo "$name"
      return 0
    fi
  done
  return 1
}

prepare() {
  facts
  echo "== packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  local pkgs=(git unzip curl ca-certificates) entry chosen
  for entry in "${CHROME_LIBS[@]}"; do
    if chosen=$(pick_package "$entry"); then
      echo "library: wanted '$entry', using $chosen"
      pkgs+=("$chosen")
    else
      echo "library: no candidate for '$entry'" >&2
      exit 1
    fi
  done
  apt-get install -y -q --no-install-recommends "${pkgs[@]}"

  echo "== user $APP_USER"
  if ! id "$APP_USER" >/dev/null 2>&1; then
    useradd -m -s /bin/bash "$APP_USER"
  fi
  chmod 750 "$APP_HOME"
  id "$APP_USER"
  if id -nG "$APP_USER" | tr ' ' '\n' | grep -qx -e sudo -e admin -e wheel; then
    echo "$APP_USER is in a sudo group" >&2
    exit 1
  fi

  install_bun

  echo "== bare repository $BARE_REPO"
  if [ ! -d "$BARE_REPO" ]; then
    as_app "git init -q --bare $BARE_REPO"
  fi
  chmod 700 "$BARE_REPO"
  echo "prepare done"
}

# Bun for every unit (BUN_BIN, root-owned) and for rsbot. Root downloads the archive into a
# root-owned temporary directory, checks BUN_ZIP_SHA256, and installs the binary from there. Root
# never copies or runs a Bun binary from the home of rsbot, which rsbot can rewrite; rsbot gets a
# copy of the root-owned binary, and the version check runs as rsbot on that copy.
BUN_DL_TMP=""
cleanup_bun_temps() {
  [ -z "${BUN_DL_TMP:-}" ] || rm -rf -- "$BUN_DL_TMP"
}

install_bun() {
  echo "== bun $BUN_VERSION"
  trap cleanup_bun_temps EXIT
  BUN_DL_TMP=$(mktemp -d)
  curl -fsSL --proto '=https' -o "$BUN_DL_TMP/bun-linux-x64.zip" "$BUN_ZIP_URL"
  printf '%s  %s\n' "$BUN_ZIP_SHA256" "$BUN_DL_TMP/bun-linux-x64.zip" | sha256sum -c -
  unzip -q "$BUN_DL_TMP/bun-linux-x64.zip" -d "$BUN_DL_TMP/x"
  if [ -n "$(find "$BUN_DL_TMP/x" -type l -print -quit)" ]; then
    echo "refusing to continue: the Bun archive holds a symbolic link" >&2
    exit 1
  fi
  local new=$BUN_DL_TMP/x/bun-linux-x64/bun
  if [ ! -f "$new" ]; then
    echo "refusing to continue: the Bun archive holds no bun-linux-x64/bun" >&2
    exit 1
  fi
  # Replace a symbolic link, another file, or a file with the right bytes but another owner, group
  # or mode, or a second hard link, by a new root-owned file with mode 755 and one link; the rename
  # is atomic, so a running unit keeps its binary.
  if [ -L "$BUN_BIN" ] || ! cmp -s "$new" "$BUN_BIN" \
    || [ "$(stat -c '%u %g %a %h' -- "$BUN_BIN" 2>/dev/null || true)" != '0 0 755 1' ]; then
    install -m 755 -o root -g root "$new" "$BUN_BIN.new"
    mv -f "$BUN_BIN.new" "$BUN_BIN"
    echo "installed $BUN_BIN"
  fi
  sha256sum "$BUN_BIN"
  rm -rf -- "$BUN_DL_TMP"
  BUN_DL_TMP=""
  trap - EXIT
  as_app "install -d -m 755 \$HOME/.bun/bin && { cmp -s '$BUN_BIN' \$HOME/.bun/bin/bun || install -m 755 '$BUN_BIN' \$HOME/.bun/bin/bun; } && ln -sf bun \$HOME/.bun/bin/bunx"
  as_app "\$HOME/.bun/bin/bun --version"
}

install_app() {
  local branch=${1:?usage: install <branch>}
  if ! { [[ "$branch" =~ ^[A-Za-z0-9._/-]+$ ]] && [[ "$branch" != -* ]] && [[ "$branch" != *..* ]]; }; then
    echo "invalid branch name: '$branch'" >&2
    exit 1
  fi
  echo "== clone $branch to $APP_DIR"
  # The users rsgame and rsbox read this checkout. Under a server umask of 027 they cannot read a new file,
  # and rs-gamelink fails with EACCES.
  if [ ! -d "$APP_DIR/.git" ]; then
    install -d -o "$APP_USER" -g "$APP_USER" -m 755 "$APP_DIR"
    sudo -u "$APP_USER" -H bash -lc 'umask 022 && git clone -q --recurse-submodules --branch "$1" "$2" "$3"' _ "$branch" "$BARE_REPO" "$APP_DIR"
  else
    sudo -u "$APP_USER" -H bash -lc 'umask 022 && cd "$2" && git fetch -q origin && git checkout -q "$1" && git reset -q --hard "origin/$1" && git submodule update -q --init --recursive' _ "$branch" "$APP_DIR"
  fi
  as_app "cd $APP_DIR && git log -1 --format='commit %h %s' && git -C vendor/rs-sdk log -1 --format='rs-sdk %h'"
  as_app "install -d -m 700 $APP_DIR/secrets && install -d -m 750 $APP_DIR/measurements/raw"

  echo "== bun install (no browser download)"
  # Chromium runs only from the root-owned copy of phase chrome. puppeteer downloads no browser
  # into the cache of rsbot, and a copy from an earlier run is removed.
  as_app "umask 022 && cd $APP_DIR && PUPPETEER_SKIP_DOWNLOAD=1 \$HOME/.bun/bin/bun install --frozen-lockfile"
  as_app "rm -rf \$HOME/.cache/puppeteer"
  echo "install done"
}

# Chrome for Testing in a root-owned directory, and the AppArmor profile that lets only that copy
# create user namespaces (the Chromium sandbox needs them; the sysctl
# kernel.apparmor_restrict_unprivileged_userns stays 1).
#
# Nothing in this phase that runs as root reads a program, a policy or a path from a place that
# rsbot can write. Its inputs are this script text (piped from your machine) and the archive
# from the official Chrome for Testing storage, which must match CHROME_ZIP_SHA256.
#
# CHROME_VERSION is the Chrome that the pinned puppeteer uses (PUPPETEER_REVISIONS.chrome in
# node_modules/puppeteer-core/lib/puppeteer/revisions.js / puppeteer-core/internal/revisions.js); src/deploy/bootstrap.test.ts
# checks that the two agree. Chrome for Testing publishes no SHA-256 for its archives. The value
# below is trust on first use: it is the SHA-256 of one download, whose MD5 matched the
# x-goog-hash header of the storage object. Verify it yourself with the procedure below
# before you rely on it.
# To change the version or to verify the value: set CHROME_VERSION, download
#   https://storage.googleapis.com/chrome-for-testing-public/<version>/linux64/chrome-linux64.zip
# on your machine, compare `openssl dgst -md5 -binary <zip> | base64` with the md5 of
# `curl -sI <url> | grep x-goog-hash`, put `sha256sum <zip>` in CHROME_ZIP_SHA256, and run phase chrome.
CHROME_VERSION=158.0.8127.88
CHROME_ZIP_SHA256=59e3b43f8b3aaa292238fbdcfb36a93127debd53e212510dcdc2cc8812b4b57e
CHROME_ZIP_URL=https://storage.googleapis.com/chrome-for-testing-public/$CHROME_VERSION/linux64/chrome-linux64.zip
CHROME_ROOT=/opt/rs-chrome
PROFILE_NAME=rsbot-chrome-for-testing
PROFILE_DEST=/etc/apparmor.d/$PROFILE_NAME
SERVER_ENV=$APP_DIR/server.env
# The gamelink environment of split mode (root:rsgame, mode 640). The tests point it into a
# temporary directory; on a server it stays /etc/rs-gamelink/gamelink.env.
GAMELINK_ENV="${GAMELINK_ENV:-/etc/rs-gamelink/gamelink.env}"

# The profile text. deploy/apparmor/rsbot-chrome-for-testing is the readable copy in the
# repository; src/deploy/bootstrap.test.ts checks that the two are identical.
profile_text() {
  cat <<'PROFILE'
# This profile allows everything and only exists to give the root-owned copy of
# Chrome for Testing a name instead of the label "unconfined", so that it can
# create the user namespaces of the Chromium sandbox while
# kernel.apparmor_restrict_unprivileged_userns stays 1.
# Same form as the chrome profile that Ubuntu 26.04 ships in /etc/apparmor.d/chrome.
# Installed by scripts/server-bootstrap.sh (phase chrome).
# This profile does not confine Chrome. Every local user who can run this binary
# can create user namespaces through it. See docs/security.md.
# Tested on Ubuntu 26.04 only.

abi <abi/5.0>,
include <tunables/global>

profile rsbot-chrome-for-testing /opt/rs-chrome/*/chrome-linux64/chrome flags=(unconfined) {
  userns,
  @{exec_path} mr,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/rsbot-chrome-for-testing>
}
PROFILE
}

# Choose the group allowed to enter CHROME_ROOT (0750 root:<group>): rsgame in split mode (when
# GAMELINK_ENV exists), else rsbot in one-process mode. Override with CHROME_GROUP.
chrome_group() {
  if [ -n "${CHROME_GROUP:-}" ]; then
    printf '%s' "$CHROME_GROUP"
  elif [ -e "$GAMELINK_ENV" ] && id -u rsgame >/dev/null 2>&1; then
    printf 'rsgame'
  else
    printf 'rsbot'
  fi
}

# Fail if APP_USER (or chrome_group) can write any directory on the path to the file or the file
# itself, if CHROME_ROOT is not 0750 root:<group>, or if anything inside CHROME_ROOT is a symbolic
# link, not owned by root:root, writable by group or others, or setuid/setgid.
check_protected() {
  local target=$1 grp=$2 p=$1 bad=0 u
  while :; do
    for u in "$APP_USER" "$grp"; do
      if id -u "$u" >/dev/null 2>&1 && sudo -u "$u" test -w "$p"; then
        echo "writable by $u: $p" >&2
        bad=1
      fi
      [ "$u" = "$APP_USER" ] && [ "$grp" = "$APP_USER" ] && break
    done
    [ "$p" = / ] && break
    p=$(dirname "$p")
  done
  local top_bad loose
  top_bad=$(find "$CHROME_ROOT" -maxdepth 0 \( ! -type d -o ! -user root -o ! -group "$grp" -o -perm /027 -o -perm /6000 \) -print)
  if [ -n "$top_bad" ]; then
    echo "$CHROME_ROOT must be mode 0750 owned by root:$grp" >&2
    bad=1
  fi
  loose=$(find "$CHROME_ROOT" -mindepth 1 \( -type l -o ! -user root -o ! -group root -o -perm /022 -o -perm /6000 \) -print | head -n 5)
  if [ -n "$loose" ]; then
    echo "under $CHROME_ROOT: a symbolic link, not root-owned, writable by group or others, or setuid/setgid:" >&2
    echo "$loose" >&2
    bad=1
  fi
  if [ "$bad" -ne 0 ]; then
    echo "refusing to continue: $target is not protected" >&2
    exit 1
  fi
}

CHROME_DL_TMP=""
CHROME_TMP_PROFILE=""
CHROME_GL_TMP=""
cleanup_chrome_temps() {
  [ -z "${CHROME_DL_TMP:-}" ] || rm -rf -- "$CHROME_DL_TMP"
  [ -z "${CHROME_TMP_PROFILE:-}" ] || rm -f -- "$CHROME_TMP_PROFILE"
  [ -z "${CHROME_GL_TMP:-}" ] || rm -f -- "$CHROME_GL_TMP"
}

install_chrome() {
  echo "== protected Chrome for Testing $CHROME_VERSION"
  local grp dest_dir dest_bin marker
  grp=$(chrome_group)
  getent group "$grp" >/dev/null 2>&1 || { echo "group $grp does not exist" >&2; exit 1; }
  dest_dir=$CHROME_ROOT/$CHROME_VERSION/chrome-linux64
  dest_bin=$dest_dir/chrome
  marker=$CHROME_ROOT/$CHROME_VERSION/verified-sha256
  if [ -d "$CHROME_ROOT" ]; then
    find "$CHROME_ROOT" -maxdepth 1 -mindepth 1 -type d -name '.download.*' -exec rm -rf --one-file-system -- {} +
  fi
  install -d -o root -g "$grp" -m 750 "$CHROME_ROOT"
  trap cleanup_chrome_temps EXIT
  if [ -f "$marker" ] && [ "$(cat "$marker")" = "$CHROME_ZIP_SHA256" ] && [ -x "$dest_bin" ]; then
    echo "copy is current: $dest_dir (from the archive with SHA-256 $CHROME_ZIP_SHA256)"
  else
    CHROME_DL_TMP=$(mktemp -d "$CHROME_ROOT/.download.XXXXXX")
    curl -fsSL --proto '=https' -o "$CHROME_DL_TMP/chrome-linux64.zip" "$CHROME_ZIP_URL"
    echo "$CHROME_ZIP_SHA256  $CHROME_DL_TMP/chrome-linux64.zip" | sha256sum -c -
    unzip -q "$CHROME_DL_TMP/chrome-linux64.zip" -d "$CHROME_DL_TMP/x"
    if [ -n "$(find "$CHROME_DL_TMP/x" -type l -print -quit)" ]; then
      echo "refusing to continue: the archive holds a symbolic link" >&2
      exit 1
    fi
    if [ "$(ls -A "$CHROME_DL_TMP/x")" != chrome-linux64 ]; then
      echo "refusing to continue: the archive holds more than chrome-linux64/" >&2
      exit 1
    fi
    rm -rf "${CHROME_ROOT:?}/$CHROME_VERSION"
    install -d -o root -g root -m 755 "$CHROME_ROOT/$CHROME_VERSION"
    mv "$CHROME_DL_TMP/x/chrome-linux64" "$dest_dir"
    rm -rf "$CHROME_DL_TMP"
    CHROME_DL_TMP=""
    echo "$CHROME_ZIP_SHA256" > "$marker"
    echo "extracted $CHROME_ZIP_URL to $dest_dir"
  fi
  chown -R root:root "$CHROME_ROOT/$CHROME_VERSION"
  chmod -R u+rwX,go+rX,go-w,ug-s "$CHROME_ROOT/$CHROME_VERSION"
  chown "root:$grp" "$CHROME_ROOT"
  chmod 750 "$CHROME_ROOT"
  check_protected "$dest_bin" "$grp"
  # Root never executes the downloaded binary. The version check runs as the Chrome service user,
  # which also proves that user can execute this copy.
  local test_user=$APP_USER
  if id -u "$grp" >/dev/null 2>&1; then
    test_user=$grp
  fi
  sudo -u "$test_user" -H "$dest_bin" --version

  echo "== AppArmor profile $PROFILE_NAME"
  CHROME_TMP_PROFILE=$(mktemp)
  profile_text > "$CHROME_TMP_PROFILE"
  if ! cmp -s "$CHROME_TMP_PROFILE" "$PROFILE_DEST"; then
    install -o root -g root -m 644 "$CHROME_TMP_PROFILE" "$PROFILE_DEST"
    echo "installed $PROFILE_DEST"
  fi
  rm -f "$CHROME_TMP_PROFILE"
  CHROME_TMP_PROFILE=""
  sha256sum "$PROFILE_DEST"
  apparmor_parser -r "$PROFILE_DEST"
  # Read the whole output first: with pipefail, a grep that exits early can fail the pipe.
  local loaded
  loaded=$(aa-status)
  grep -q "^ *$PROFILE_NAME$" <<<"$loaded" || { echo "profile $PROFILE_NAME is not loaded" >&2; exit 1; }
  sysctl kernel.apparmor_restrict_unprivileged_userns

  echo "== cache directory and environment of $APP_USER"
  # shellcheck disable=SC2016  # $HOME is the home of the app user
  as_app 'mkdir -p "$HOME/.cache" && chmod 700 "$HOME/.cache" && stat -c "%A %U %n" "$HOME/.cache"'
  as_app "rm -rf \$HOME/.cache/puppeteer && test ! -e \$HOME/.cache/puppeteer && echo 'no puppeteer cache in the home of $APP_USER'"
  as_app "printf 'RS_CHROME_PATH=%s\n' '$dest_bin' > $SERVER_ENV && chmod 640 $SERVER_ENV && cat $SERVER_ENV"
  if [ -e "$GAMELINK_ENV" ]; then
    CHROME_GL_TMP=$(mktemp "$(dirname -- "$GAMELINK_ENV")/.gamelink.env.XXXXXX")
    grep -v -E '^[[:space:]]*(export[[:space:]]+)?RS_CHROME_PATH=' "$GAMELINK_ENV" > "$CHROME_GL_TMP" || true
    printf 'RS_CHROME_PATH=%s\n' "$dest_bin" >> "$CHROME_GL_TMP"
    chown root:rsgame "$CHROME_GL_TMP" && chmod 640 "$CHROME_GL_TMP"
    mv -f "$CHROME_GL_TMP" "$GAMELINK_ENV"
    CHROME_GL_TMP=""
    echo "updated RS_CHROME_PATH in $GAMELINK_ENV"
  fi
  trap - EXIT
  local line="[ -f $SERVER_ENV ] && set -a && . $SERVER_ENV && set +a"
  if ! as_app "grep -qxF '$line' \$HOME/.profile"; then
    as_app "printf '%s\n' '$line' >> \$HOME/.profile"
  fi
  as_app "echo RS_CHROME_PATH in a login shell: \$RS_CHROME_PATH"
  echo "chrome done"
}

# Write the account file: RS_ACCOUNT=<name> and RS_PASSWORD=<20 characters A-Za-z0-9 from
# /dev/urandom>. The rs-sdk client and engine refuse a password longer than 20 characters.
# The password goes only through pipes, a shell variable and the printf builtin into the file:
# never on a command line, never on the screen. umask 077 gives mode 600. noclobber makes
# the write fail if the file exists, so an existing account (and its password) is never replaced.
# Run as rsbot:
#   ssh <user>@<server> 'sudo -u rsbot bash -c "$(cat)" bootstrap create-account-env <name>' < scripts/server-bootstrap.sh
create_account_env() {
  local name=${1:?usage: create-account-env <name> [file]}
  local file=${2:-$APP_DIR/secrets/account.env}
  if ! [[ $name =~ ^[a-z0-9]{1,12}$ ]]; then
    echo "the account name must match ^[a-z0-9]{1,12}\$" >&2
    exit 1
  fi
  if [ -e "$file" ] || [ -L "$file" ]; then
    echo "refusing to overwrite $file: the account exists already" >&2
    exit 1
  fi
  umask 077
  local pw
  pw=$(head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20 || true)
  if [ "${#pw}" -ne 20 ]; then
    echo "password generation failed" >&2
    exit 1
  fi
  ( set -o noclobber; printf 'RS_ACCOUNT=%s\nRS_PASSWORD=%s\n' "$name" "$pw" > "$file" ) || {
    echo "refusing to overwrite $file" >&2
    exit 1
  }
  pw=
  chmod 600 "$file"
  awk -F= '/^RS_ACCOUNT=/{print "RS_ACCOUNT=" $2} /^RS_PASSWORD=/{print "RS_PASSWORD length " length($2)}' "$file"
}

case "$phase" in
  create-account-env) create_account_env "${2:-}" "${3:-}" ;;
  facts) facts ;;
  prepare) prepare ;;
  install) install_app "${2:-}" ;;
  chrome) install_chrome ;;
  *) echo "usage: server-bootstrap.sh facts|prepare|install <branch>|chrome|create-account-env <name> [file]" >&2; exit 2 ;;
esac
