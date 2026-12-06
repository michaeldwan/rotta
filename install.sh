#!/bin/sh
# Installs the rotta CLI from a GitHub release:
#
#   curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh
#
# It downloads this machine's binary, rotta-<os>-<cpu>, from the latest
# release, checks it against the release's SHA256SUMS, and installs it at
# $XDG_DATA_HOME/rotta/bin/rotta, else ~/.local/share/rotta/bin/rotta: the
# path `rotta setup` connects agents to. It links ~/.local/bin/rotta to it.
# It doesn't run setup.
#
# Running it again installs the release over the binary in place. Agents
# that `rotta setup` connected to that path run the new one from then on,
# with no setup.
#
# Environment:
#
#   ROTTA_VERSION       The release to install, such as 2026.12.2, instead of
#                       the latest.
#   ROTTA_RELEASES_URL  Where to download releases from, instead of
#                       https://github.com/michaeldwan/rotta/releases. It
#                       must serve files as GitHub does, at
#                       latest/download/<file> and download/v<version>/<file>.
set -eu

fail() {
  echo "install.sh: $*" >&2
  exit 1
}

[ -n "${HOME:-}" ] || fail "HOME isn't set"

case $(uname -s) in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "rotta is built for macOS and Linux, not $(uname -s)" ;;
esac
case $(uname -m) in
  arm64 | aarch64) cpu=arm64 ;;
  x86_64 | amd64) cpu=x64 ;;
  *) fail "rotta is built for arm64 and x64 CPUs, not $(uname -m)" ;;
esac
# A shell under Rosetta reports x86_64 on an Apple silicon Mac; install the
# native binary.
if [ "$os" = darwin ] && [ "$(/usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
  cpu=arm64
fi
asset=rotta-$os-$cpu

releases=${ROTTA_RELEASES_URL:-https://github.com/michaeldwan/rotta/releases}
releases=${releases%/}
if [ -n "${ROTTA_VERSION:-}" ]; then
  version=${ROTTA_VERSION#v}
  case $version in
    "" | *[!0-9A-Za-z.-]*) fail "ROTTA_VERSION is $ROTTA_VERSION, not a release version such as 2026.12.2" ;;
  esac
  from=$releases/download/v$version
else
  from=$releases/latest/download
fi

if command -v curl >/dev/null 2>&1; then
  download() { curl -fsSL --retry 3 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  download() { wget -q -O "$2" "$1"; }
else
  fail "downloading rotta needs curl or wget"
fi
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  fail "checking the download needs sha256sum or shasum"
fi

case ${XDG_DATA_HOME:-} in
  /*) data=$XDG_DATA_HOME ;;
  *) data=$HOME/.local/share ;;
esac
dir=$data/rotta/bin
target=$dir/rotta
bin=$HOME/.local/bin
link=$bin/rotta
[ ! -d "$target" ] || fail "$target is a directory, where the rotta binary goes. Remove it and run this again."

# Downloads go beside the binary, so the finished one is renamed into place:
# a relay still running the old binary keeps it.
mkdir -p "$dir"
tmp=$(mktemp -d "$dir/.install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'rm -rf "$tmp"; exit 1' HUP INT TERM

echo "Downloading $asset from $from"
download "$from/SHA256SUMS" "$tmp/SHA256SUMS" || fail "couldn't download $from/SHA256SUMS"
download "$from/$asset" "$tmp/rotta" || fail "couldn't download $from/$asset"

expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")
[ -n "$expected" ] || fail "$from/SHA256SUMS has no checksum for $asset"
actual=$(checksum "$tmp/rotta")
[ "$actual" = "$expected" ] ||
  fail "refusing to install $asset: its SHA-256 is $actual, but SHA256SUMS says $expected"

chmod 755 "$tmp/rotta"
# Run piped from curl, this script's stdin is the rest of the script.
printed=$("$tmp/rotta" --version </dev/null 2>&1) || fail "$asset didn't run on this machine: $printed"
mv -f "$tmp/rotta" "$target"
echo "Installed $printed at $target"

mkdir -p "$bin"
current=$(readlink "$link" 2>/dev/null || true)
if [ "$current" != "$target" ]; then
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    echo "Note: $link exists and isn't a link, so it's left as it is. Remove it and run this again to link it to $target." >&2
  else
    # -n replaces a link to a directory rather than linking inside it.
    ln -sfn "$target" "$link"
    if [ -n "$current" ]; then
      echo "Linked $link to it, replacing its link to $current"
    else
      echo "Linked $link to it"
    fi
  fi
fi

# How to run the installed binary by name, else by its path.
rotta=$target
case :$PATH: in
  *:"$bin":* | *:"$bin/":*)
    found=$(command -v rotta || true)
    if [ "$found" = "$link" ] || [ "$(readlink "$found" 2>/dev/null || true)" = "$target" ]; then
      rotta=rotta
    else
      echo "Note: $found comes before $link on your PATH, so \`rotta\` runs it." >&2
    fi
    ;;
  *)
    echo "Note: $bin isn't on your PATH. Add it in your shell's profile to run \`rotta\` by name:" >&2
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\"" >&2
    ;;
esac

# The relay file `rotta setup` writes beside its config file (config.ts).
case ${XDG_CONFIG_HOME:-} in
  /*) relay=$XDG_CONFIG_HOME/rotta/relay ;;
  *) relay=$HOME/.config/rotta/relay ;;
esac
if [ -f "$relay" ] && grep -qxF "command=$target" "$relay"; then
  echo
  echo "rotta setup connected your agents to $target, so they run this binary now."
elif [ -f "$relay" ]; then
  # An earlier setup recorded another command, such as an earlier CLI's Node and script.
  cat <<EOF

Your agents still run the CLI an earlier rotta setup recorded. Switch them to this one:

  $rotta setup
EOF
else
  cat <<EOF

Next, connect your agents to your rotta server:

  $rotta setup --url <server>
EOF
fi
