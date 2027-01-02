#!/bin/bash
# Starts Orbit with a double-click on a Mac that may have nothing installed: gets
# Docker Desktop, then ./orbit up does the rest, and the browser opens.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin"

stop() { printf '\n  %s\n\n' "$*"; exit 1; }

install_docker() {
  echo "  Orbit runs inside Docker Desktop, which is not on this Mac yet."
  echo "  It is a download of about 600 MB, from docker.com. It is free for personal use and"
  echo "  small companies; larger ones need a paid plan: https://www.docker.com/pricing"
  read -rp "  Install it now? (y/n) " yes
  case "$yes" in [Yy]*) ;; *) stop "Nothing was installed." ;; esac

  local arch=amd64 tmp ok=0
  # Asked of the hardware: a Terminal running under Rosetta says x86_64.
  [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] && arch=arm64
  tmp="$(mktemp -d)"
  echo "  Downloading Docker Desktop..."
  curl -fL --progress-bar -o "$tmp/Docker.dmg" "https://desktop.docker.com/mac/main/$arch/Docker.dmg" ||
    { rm -rf "$tmp"; stop "The download failed. Check the internet connection, then start Orbit again."; }
  echo "  Installing Docker Desktop..."
  if hdiutil attach -quiet -nobrowse -mountpoint "$tmp/disk" "$tmp/Docker.dmg"; then
    # About to be run, so it has to be what Docker published.
    if codesign --verify --strict "$tmp/disk/Docker.app" &&
      codesign -dvv "$tmp/disk/Docker.app" 2>&1 | grep -q '^Authority=Developer ID Application: Docker Inc'; then
      cp -R "$tmp/disk/Docker.app" /Applications/ && ok=1
    else
      echo "  The download is not signed by Docker."
    fi
    hdiutil detach -quiet "$tmp/disk"
  fi
  rm -rf "$tmp"
  [ "$ok" = 1 ] || stop "Docker Desktop could not be installed."
}

echo
command -v docker >/dev/null 2>&1 || install_docker
docker info >/dev/null 2>&1 || echo "  Starting Docker. If it shows its terms, accept them to carry on..."
# Ten minutes, because someone has to read and accept those terms the first time.
export ORBIT_DOCKER_WAIT=600
# On a new Mac, git is a stand-in that opens an installer for Apple's developer tools.
xcode-select -p >/dev/null 2>&1 || export ORBIT_DEFAULT_EXTENSIONS=
./orbit up || stop "Orbit could not be started. The lines above say why."
# Or it was asked to stop, and then there is nothing to open.
docker ps -q -f 'name=^orbit$' | grep -q . || exit 0
open "http://127.0.0.1:$(sed -n 's/^APP_PORT=["'\'']*\([0-9]*\).*/\1/p' .env | grep . || echo 3030)"
