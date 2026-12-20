#!/bin/sh
# Installs Badger on Linux for you, as a systemd user service, or updates the one installed. No root needed:
#
#   curl -fsSL https://github.com/ria8651/badger/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/ria8651/badger/releases/latest/download/install.sh | sh -s -- --host 0.0.0.0
#
# or ./install.sh in an unpacked badger-linux-<arch>.tar.gz, to install that build.
#
#   --host ADDR       the interface it listens on (default 127.0.0.1): see Security in the README before widening it
#   --port N          the port it listens on (default 3001)
#   --version X.Y.Z   that release, rather than the latest
#   --no-service      don't set up or (re)start the service
#
# Everything goes in ~/.badger: each version in versions/, current pointing at the one that runs, and its data.
# Settings are in ~/.badger/badger.env, written the first time and only changed after by --host and --port.
# Installed, Badger updates itself: it offers to restart into a new release once it's downloaded it.
set -eu

# Where releases are published, as GitHub lays them out: another to follow a fork's (Badger's updates follow it too).
RELEASES=${BADGER_RELEASES:-https://github.com/ria8651/badger/releases}
DIR=$HOME/.badger
ENV_FILE=$DIR/badger.env
UNIT=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/badger.service
BIN=$HOME/.local/bin

say() { printf '==> %s\n' "$*"; }
warn() { printf '\n' >&2; printf '  %s\n' "$@" >&2; }
die() { printf 'badger: %s\n' "$*" >&2; exit 1; }

host='' port='' version='' service=1
while [ $# -gt 0 ]; do
  case $1 in
    --host) host=${2:?--host needs an address}; shift ;;
    --port) port=${2:?--port needs a number}; shift ;;
    --version) version=${2#v}; shift ;;
    --no-service) service='' ;;
    -h | --help)
      [ -f "$0" ] && sed -n '2,/^set -eu$/p' "$0" | sed '$d; s/^# \{0,1\}//' || echo 'options: --host ADDR, --port N, --version X.Y.Z, --no-service'
      exit 0
      ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done

case $host in *[!0-9A-Za-z.:-]*) die "--host $host isn't an address" ;; esac
case $port in *[!0-9]*) die "--port $port isn't a number" ;; esac
case $version in *[!0-9.]*) die "--version $version isn't a version, like 1.2.3" ;; esac
[ "$(uname -s)" = Linux ] || die 'this installs the Linux build; on a Mac, download the app from the releases'
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "there's no build for $(uname -m)" ;;
esac
if ldd --version 2>&1 | grep -qi musl; then
  die "it needs glibc, so not Alpine: use the Docker image there"
fi
missing=''
for tool in git tar; do command -v "$tool" > /dev/null || missing="$missing $tool"; done
command -v curl > /dev/null || command -v wget > /dev/null || missing="$missing curl"
[ -z "$missing" ] || die "install$missing first"

# ── The build: this one, when run from an unpacked build, else a release's ──

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Piped into sh, $0 is the shell, so it's a download.
case $0 in */install.sh | install.sh) here=$(dirname "$0") ;; *) here=/nonexistent ;; esac
if [ -f "$here/bin/badger" ] && [ -f "$here/app/package.json" ] && [ -z "$version" ]; then
  src=$(cd "$here" && pwd)
else
  if [ -n "$version" ]; then url=$RELEASES/download/v$version; else url=$RELEASES/latest/download; fi
  name="badger-linux-$arch.tar.gz"
  say "downloading ${version:-the latest} Badger for $arch"
  for file in "$name" "$name.sha256"; do
    if command -v curl > /dev/null; then
      curl -fsSL -o "$tmp/$file" "$url/$file" || die "couldn't download $url/$file"
    else
      wget -q -O "$tmp/$file" "$url/$file" || die "couldn't download $url/$file"
    fi
  done
  (cd "$tmp" && sha256sum -c --quiet "$name.sha256") || die "$name doesn't match its checksum"
  tar -xzf "$tmp/$name" -C "$tmp"
  src=$tmp/badger
fi
# Its Node needs a few libraries from the system: say which are missing, rather than install a Badger that can't start.
if ! "$src/bin/node" --version > /dev/null 2>&1; then
  libs=$(ldd "$src/bin/node" 2> /dev/null | sed -n 's/^[[:space:]]*\([^ ]*\) => not found$/\1/p' | tr '\n' ' ')
  case $libs in *libatomic*) hint=' (on Debian and Ubuntu: sudo apt install libatomic1)' ;; *) hint='' ;; esac
  die "its Node can't start here${libs:+, missing $libs}$hint"
fi
release=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$src/app/package.json")
commit=$(cut -c1-12 "$src/COMMIT")
name="$release-$commit"

# ── Into ~/.badger/versions/<version>, with ~/.badger/current pointing at it ──

mkdir -p "$DIR/versions"
if [ ! -d "$DIR/versions/$name" ]; then
  say "installing Badger $release in $DIR"
  rm -rf "$DIR/versions/$name.partial"
  cp -a "$src" "$DIR/versions/$name.partial"
  mv "$DIR/versions/$name.partial" "$DIR/versions/$name"
fi
# The version it replaces is previous, to go back to, and kept by Badger's updates till the next one (server/update.ts).
if [ -L "$DIR/current" ] && [ "$(readlink "$DIR/current")" != "versions/$name" ]; then
  ln -sfn "$(readlink "$DIR/current")" "$DIR/previous.next"
  mv -T "$DIR/previous.next" "$DIR/previous"
fi
ln -sfn "versions/$name" "$DIR/current.next"
mv -T "$DIR/current.next" "$DIR/current"
mkdir -p "$BIN"
ln -sfn "$DIR/current/bin/badger" "$BIN/badger"

# ── Settings ──

if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" << EOF
# Badger's settings, for its service. After changing them: systemctl --user restart badger

# The interface it listens on. It has no login of its own: keep 127.0.0.1 unless something that checks who's asking,
# like an auth proxy, is in front of it (see Security in the README).
HOST=${host:-127.0.0.1}
PORT=${port:-3001}
# The folder new chats are offered, if not your home.
#WORKSPACE_DIR=
# Claude's login: an API key, or leave it unset to use the one from running \`claude\` in a Badger terminal.
#ANTHROPIC_API_KEY=
EOF
  chmod 600 "$ENV_FILE"
else
  [ -z "$host" ] || sed -i "s/^#\{0,1\}HOST=.*/HOST=$host/" "$ENV_FILE"
  [ -z "$port" ] || sed -i "s/^#\{0,1\}PORT=.*/PORT=$port/" "$ENV_FILE"
fi
if [ -n "${BADGER_RELEASES:-}" ] && ! grep -q '^BADGER_RELEASES=' "$ENV_FILE"; then
  printf '# Where updates come from.\nBADGER_RELEASES=%s\n' "$RELEASES" >> "$ENV_FILE"
fi

# ── The service ──

by_hand="set -a; . $ENV_FILE; exec $BIN/badger"
if [ -z "$service" ]; then
  say "installed; start it with: sh -c '$by_hand'"
  exit 0
fi
systemctl --user show-environment > /dev/null 2>&1 ||
  die "there's no systemd user session to run it in (no logind, or no login session); installed, so start it with: sh -c '$by_hand'"

mkdir -p "$(dirname "$UNIT")"
cat > "$UNIT" << EOF
[Unit]
Description=Badger: Claude Code in your browser
Documentation=https://github.com/ria8651/badger

[Service]
WorkingDirectory=%h
EnvironmentFile=$ENV_FILE
ExecStart="$DIR/current/bin/badger"
# Restarting to update is Badger exiting, to be started again on the version current now points to.
Restart=always
RestartSec=2
# Only Badger itself: the terminals live in a process of their own that outlives its restarts (server/ptyHost.ts).
KillMode=process

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --quiet badger
if systemctl --user is-active --quiet badger; then
  say 'restarting Badger (chats that were running stop, and carry on once you send them something)'
  systemctl --user restart badger
else
  systemctl --user start badger
fi

listen=$(sed -n 's/^HOST=//p' "$ENV_FILE"):$(sed -n 's/^PORT=//p' "$ENV_FILE")
say "Badger $release is running on http://$listen"
cat << EOF

  Settings:  $ENV_FILE
  Logs:      journalctl --user -u badger -f
  Next:      open a terminal in Badger and log in with \`claude\`, then set up git (\`git config --global …\`)
EOF

me=$(id -un 2> /dev/null) || me=$(id -u)
# Without lingering, user services stop at logout and don't start at boot.
if [ "$(loginctl show-user "$me" --property=Linger --value 2> /dev/null)" != yes ] && ! loginctl enable-linger 2> /dev/null; then
  warn "It stops when you log out, and won't start at boot, until you let it linger:" "  sudo loginctl enable-linger $me"
fi
case ":$PATH:" in
  *":$BIN:"*) ;;
  *) warn "$BIN isn't on your PATH, so \`badger\` (for \`badger remote\`) isn't either." ;;
esac
if [ "$(id -u)" = 0 ]; then
  warn "It runs as root, so Claude Code won't offer bypass permissions mode. If this machine is a sandbox (a container" \
    "or VM for Badger), add IS_SANDBOX=1 to $ENV_FILE; otherwise, install it as a user of its own."
fi
