#!/bin/sh
# Installs or upgrades ovc on Linux and macOS. Running it again upgrades in place.
#
#   curl -fsSL https://github.com/shooting-star-studio/ovc_cli/releases/latest/download/install.sh | sh
#   ... | sh -s -- --version 0.2.0     a specific release
#   ... | sh -s -- --beta              the newest release, prereleases included
#   ... | sh -s -- --yes               install missing system packages without asking
#
# Environment overrides:
#   OVC_REPO         GitHub repository to download from (default shooting-star-studio/ovc_cli)
#   OVC_INSTALL_DIR  where ovc lives (default ~/.local/share/ovc); fixed, so autostart entries survive upgrades
#   OVC_BIN_DIR      where the ovc link goes (default ~/.local/bin)
#   OVC_ARCHIVE      install this local archive instead of downloading (testing)
set -eu

REPO="${OVC_REPO:-shooting-star-studio/ovc_cli}"
INSTALL_DIR="${OVC_INSTALL_DIR:-$HOME/.local/share/ovc}"
BIN_DIR="${OVC_BIN_DIR:-$HOME/.local/bin}"
VERSION=""
BETA=0
YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:?--version needs a value}"; shift 2 ;;
    --beta) BETA=1; shift ;;
    --yes | -y) YES=1; shift ;;
    -h | --help) sed -n '2,15p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

# ---------------------------------------------------------------- platform

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) die "unsupported OS $(uname -s); on Windows use install.ps1" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac
ASSET="ovc-$OS-$ARCH.tar.gz"

if [ "$OS" = linux ]; then
  # the release is built on glibc 2.28 (AlmaLinux 8); musl (Alpine) can't run it
  libc="$(ldd --version 2>&1 | head -n 1 || true)"
  case "$libc" in
    *musl*) die "musl libc (e.g. Alpine) is not supported; ovc needs glibc 2.28 or newer" ;;
  esac
  glibc="$(printf '%s' "$libc" | grep -oE '[0-9]+\.[0-9]+$' || true)"
  if [ -n "$glibc" ]; then
    major="${glibc%%.*}"; minor="${glibc#*.}"
    if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 28 ]; }; then
      die "glibc $glibc is too old; ovc needs 2.28 or newer"
    fi
  fi
fi

# ---------------------------------------------------------------- system packages

# Runs a command as root: directly when already root, otherwise through sudo.
as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"
  elif has sudo; then sudo "$@"
  else die "need root to run: $*"
  fi
}

# Asks before running a command that installs packages. No terminal and no --yes: print it and move on.
offer() {
  say "ovc needs: $1"
  say "  install with: $2"
  if [ "$YES" -eq 0 ]; then
    if [ ! -r /dev/tty ]; then
      warn "no terminal to ask on; run the command above (or rerun with --yes), then mounts will work"
      return 0
    fi
    printf 'Run it now? [Y/n] '
    read -r answer </dev/tty || answer=n
    case "$answer" in
      "" | y | Y | yes) ;;
      *) warn "skipped; mounts won't work until it's installed"; return 0 ;;
    esac
  fi
  # a failed package install doesn't stop ovc installing: plain-folder commands work without it
  sh -c "$2" || warn "that failed; mounts won't work until $1 is installed"
}

linux_deps() {
  # fuse-native links libfuse 2 (libfuse.so.2), which mounts through the setuid fusermount helper
  lib=0; helper=0
  { ldconfig -p 2>/dev/null || /sbin/ldconfig -p 2>/dev/null; } | grep -q 'libfuse\.so\.2 ' && lib=1
  { has fusermount || [ -x /usr/bin/fusermount ] || [ -x /bin/fusermount ]; } && helper=1
  [ "$lib" -eq 1 ] && [ "$helper" -eq 1 ] && return 0

  id=""; like=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    id="$(. /etc/os-release && printf '%s' "${ID:-}")"
    # shellcheck disable=SC1091
    like="$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")"
  fi
  sudo=""; [ "$(id -u)" -eq 0 ] || sudo="sudo "
  case " $id $like " in
    *" debian "* | *" ubuntu "*)
      # Ubuntu 24.04+ renamed libfuse2 to libfuse2t64; apt picks it when asked for libfuse2.
      # fuse3 provides fusermount.
      offer "libfuse2, fuse3" "${sudo}apt-get update && ${sudo}apt-get install -y libfuse2 fuse3" ;;
    *" fedora "* | *" rhel "* | *" centos "*)
      offer "fuse-libs, fuse" "${sudo}dnf install -y fuse-libs fuse" ;;
    *)
      # only apt and dnf are handled; elsewhere the user installs the two pieces themselves
      warn "'${id:-unknown}' isn't a Debian/Ubuntu or Fedora/RHEL system: install libfuse 2 (libfuse.so.2) and fusermount with your package manager" ;;
  esac
}

darwin_deps() {
  [ -d /Library/Filesystems/macfuse.fs ] && return 0
  if has brew; then
    offer "macFUSE" "brew install --cask macfuse"
  else
    warn "ovc needs macFUSE for mounts: install it from https://macfuse.github.io"
  fi
  say "then enable it in System Settings > General > Login Items & Extensions"
}

if [ "$OS" = linux ]; then linux_deps; else darwin_deps; fi

# ---------------------------------------------------------------- download

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
trap 'exit 130' INT TERM

fetch() { # url dest
  if has curl; then curl -fsSL --retry 3 -o "$2" "$1"
  elif has wget; then wget -q -O "$2" "$1"
  else die "need curl or wget"
  fi
}

sha256() {
  if has sha256sum; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

if [ -n "${OVC_ARCHIVE:-}" ]; then
  cp "$OVC_ARCHIVE" "$TMP/$ASSET"
  # package.ts writes <archive>.sha256 next to it
  [ -r "$OVC_ARCHIVE.sha256" ] && cp "$OVC_ARCHIVE.sha256" "$TMP/SHA256SUMS"
  say "installing $OVC_ARCHIVE"
else
  if [ -n "$VERSION" ]; then
    base="https://github.com/$REPO/releases/download/v${VERSION#v}"
  elif [ "$BETA" -eq 1 ]; then
    # newest release of any kind; the list comes newest first
    tag="$(fetch "https://api.github.com/repos/$REPO/releases?per_page=1" - 2>/dev/null | grep -m1 '"tag_name"' | cut -d'"' -f4 || true)"
    [ -n "$tag" ] || die "could not find a release of $REPO"
    base="https://github.com/$REPO/releases/download/$tag"
  else
    base="https://github.com/$REPO/releases/latest/download"
  fi
  say "downloading $base/$ASSET"
  fetch "$base/$ASSET" "$TMP/$ASSET" || die "download failed: $base/$ASSET"
  fetch "$base/SHA256SUMS" "$TMP/SHA256SUMS" || die "download failed: $base/SHA256SUMS"
fi

if [ -r "$TMP/SHA256SUMS" ]; then
  want="$(grep " $ASSET\$" "$TMP/SHA256SUMS" | cut -d' ' -f1)"
  [ -n "$want" ] || die "no checksum for $ASSET"
  [ "$(sha256 "$TMP/$ASSET")" = "$want" ] || die "checksum mismatch for $ASSET; not installing"
else
  warn "no checksum file next to the archive; skipping verification"
fi

# ---------------------------------------------------------------- install

tar -xzf "$TMP/$ASSET" -C "$TMP"
[ -x "$TMP/ovc-$OS-$ARCH/ovc" ] || die "archive has no ovc-$OS-$ARCH/ovc"

# Swap the whole folder. A running daemon keeps its open files, so this is safe while it runs;
# it's restarted below so mounts move to the new version.
mkdir -p "$(dirname "$INSTALL_DIR")"
rm -rf "$INSTALL_DIR.new" "$INSTALL_DIR.old"
mv "$TMP/ovc-$OS-$ARCH" "$INSTALL_DIR.new"
[ -e "$INSTALL_DIR" ] && mv "$INSTALL_DIR" "$INSTALL_DIR.old"
mv "$INSTALL_DIR.new" "$INSTALL_DIR"
rm -rf "$INSTALL_DIR.old"

mkdir -p "$BIN_DIR"
ln -sf "$INSTALL_DIR/ovc" "$BIN_DIR/ovc"
say "installed $("$INSTALL_DIR/ovc" --version) to $INSTALL_DIR"

# ---------------------------------------------------------------- daemon

# Upgrades restart the service; a first install sets it up so mounts come back at login. Without a
# systemd user manager (e.g. WSL without systemd) ovc starts the daemon itself, so restart one only if it was running.
unit="$HOME/.config/systemd/user/ovc-daemon.service"
plist="$HOME/Library/LaunchAgents/com.ovc.daemon.plist"
if [ "$OS" = linux ] && [ -f "$unit" ] && has systemctl; then
  systemctl --user restart ovc-daemon.service && say "restarted the ovc daemon service"
elif [ "$OS" = darwin ] && [ -f "$plist" ]; then
  launchctl kickstart -k "gui/$(id -u)/com.ovc.daemon" && say "restarted the ovc daemon agent"
elif { [ "$OS" = darwin ] || systemctl --user show-environment >/dev/null 2>&1; } && "$INSTALL_DIR/ovc" daemon install; then
  say "the ovc daemon starts at login"
elif "$INSTALL_DIR/ovc" daemon status 2>/dev/null | grep -q "daemon running"; then
  "$INSTALL_DIR/ovc" daemon restart >/dev/null && say "restarted the ovc daemon"
fi

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say ""; say "add $BIN_DIR to your PATH, e.g.:"; say "  echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.profile" ;;
esac
