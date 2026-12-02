#!/usr/bin/env bash
# Pandamonium Desktop's OWN update feed (0.20.34), the one main/updater.js reads for this flavour:
#   https://eurobuddha.com/pandaapps/pandamonium-desktop.json
# Same shape as minimaCore's feed (scripts/publish-desktop.sh). Run it AFTER `gh release create pandamonium-v<ver>`
# with all three installers attached: every row's file is downloaded from that release and hashed here, so a row
# is only written for bytes that are really there. All three platforms or nothing (exit 1).
# Usage: scripts/publish-pandamonium-feed.sh <ver> "<release notes>"
set -euo pipefail
cd "$(dirname "$0")/.."
VER="${1:?version, e.g. 0.20.34}"; NOTES="${2:-Pandamonium Desktop $VER}"
HOST="${STORE_HOST:-root@eurobuddha.com}"
REMOTE_DIR="/var/www/html/pandaapps"
FEED="pandaapps/pandamonium-desktop.json"
BASE="https://github.com/eurobuddha/minimacore-desktop/releases/download/pandamonium-v$VER"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p pandaapps
ROWS=""
for pair in "mac-arm64:PandamoniumDesktop-$VER-arm64.dmg" "win-x64:PandamoniumDesktop-$VER-x64.exe" "linux-x64:PandamoniumDesktop-$VER-x64.AppImage"; do
  key="${pair%%:*}"; name="${pair#*:}"; url="$BASE/$name"
  curl -fsSL -o "$TMP/$name" "$url" || { echo "$name is not on release pandamonium-v$VER - refusing to write a partial feed"; exit 1; }
  if [ "$key" = "mac-arm64" ]; then
    # house rule: a release DMG is signed, notarized, stapled and accepted by Gatekeeper, or it is not offered
    xcrun stapler validate "$TMP/$name" > /dev/null 2>&1 || { echo "$name is not notarized and stapled - refusing"; exit 1; }
    spctl -a -t open --context context:primary-signature "$TMP/$name" > /dev/null 2>&1 || { echo "Gatekeeper refuses $name - refusing"; exit 1; }
    M="$(mktemp -d)"; hdiutil attach "$TMP/$name" -mountpoint "$M" -readonly -nobrowse -quiet
    ok=1; codesign --verify --deep --strict "$M/Pandamonium Desktop.app" > /dev/null 2>&1 || ok=0
    hdiutil detach "$M" -quiet || true
    [ "$ok" = 1 ] || { echo "the app inside $name fails codesign --verify --deep --strict - refusing"; exit 1; }
  fi
  sha="$(shasum -a 256 "$TMP/$name" | cut -d' ' -f1)"; size="$(wc -c < "$TMP/$name" | tr -d ' ')"
  echo "$key: $name sha256 $sha ($size bytes)"
  ROWS="$ROWS$key $url $sha $size\n"
done
printf '%b' "$ROWS" | python3 -c '
import json, sys, datetime
ver, notes, out = sys.argv[1], sys.argv[2], sys.argv[3]
plat = {}
for line in sys.stdin.read().split("\n"):
    if not line.strip(): continue
    key, url, sha, size = line.split(" ")
    plat[key] = {"file": url, "sha256": sha, "size": int(size)}
assert sorted(plat) == ["linux-x64", "mac-arm64", "win-x64"], plat
json.dump({"app": "Pandamonium Desktop", "version": ver, "date": datetime.date.today().isoformat(), "notes": notes, "platforms": plat},
          open(out, "w"), indent=2)
' "$VER" "$NOTES" "$FEED"
ssh "$HOST" "mkdir -p $REMOTE_DIR"
scp -q "$FEED" "$HOST:$REMOTE_DIR/pandamonium-desktop.json.tmp"
ssh "$HOST" "mv -f $REMOTE_DIR/pandamonium-desktop.json.tmp $REMOTE_DIR/pandamonium-desktop.json"   # atomic: no client reads a half-written feed
curl -fsSL https://eurobuddha.com/pandaapps/pandamonium-desktop.json | python3 -c "
import sys, json
live = json.load(sys.stdin); local = json.load(open('$FEED'))
print('live feed:', live.get('version'), sorted(live.get('platforms', {})))
if live != local: print('LIVE FEED DIFFERS FROM WHAT WAS WRITTEN (version, files or sha256)'); sys.exit(1)
print('ALL THREE PLATFORMS IN THE FEED, sha256 rows match')"
