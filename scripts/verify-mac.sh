#!/usr/bin/env bash
# verify-mac.sh — prove the mac build will install cleanly on any Mac: Developer ID signature that passes a
# strict deep verify, hardened runtime, Gatekeeper's own assessment, notarization tickets stapled to the app
# AND to the DMG (so it verifies offline). Exits non-zero on the first failure.
# Run after `npm run dist:mac` + scripts/notarize-dmg.sh (what `npm run dist:mac:signed` does), or in CI.
# NOTE: codesign output is captured into variables first — `codesign | grep -q` under pipefail fails on a
# PASSING check (grep closes the pipe early, codesign dies with SIGPIPE).
set -euo pipefail
cd "$(dirname "$0")/.."

# Both artifacts are keyed to package.json's version. Picking the .app with `head -1` while picking the DMG
# with `sort -V | tail -1` meant a leftover dist/mac/ from an older build could be the one verified while a
# NEWLY built DMG got shipped — a release gate signing off on a bundle that is not in the thing you upload.
VER="$(node -p "require('./package.json').version")"
DMG="${1:-dist/minimaCore-$VER-arm64.dmg}"   # a flavour names its own DMG and .app: verify-mac.sh <dmg> <app> (npm run dist:pandamonium:signed)
[ -f "$DMG" ] || { echo "no $DMG — build first (npm run dist:mac:signed)"; exit 1; }
APP="${2:-$(ls -d dist/mac*/*.app 2>/dev/null | head -1)}"
[ -n "$APP" ] || { echo "no .app under dist/ — build first"; exit 1; }
# For Pandamonium, check the signed installer contents. A same-version bundle left in dist/ is insufficient.
if [ "$(basename "$APP")" = "Pandamonium Desktop.app" ]; then
  mount_dir="$(mktemp -d)"
  attached=0
  cleanup_mount() {
    if [ "$attached" = 1 ]; then hdiutil detach "$mount_dir"; fi
    rmdir "$mount_dir" 2>/dev/null || true
  }
  trap cleanup_mount EXIT
  hdiutil attach "$DMG" -mountpoint "$mount_dir" -readonly -nobrowse -noautoopen >/dev/null
  attached=1
  APP="$mount_dir/Pandamonium Desktop.app"
  node scripts/verify-pandamonium-package.cjs "$APP/Contents/Resources"
fi
APPVER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist" 2>/dev/null || echo '?')"
[ "$APPVER" = "$VER" ] || {
  echo "FAIL: $APP is version $APPVER but package.json is $VER — a stale bundle from an earlier build."
  echo "      Remove the old dist/mac*/ directories and rebuild, or you will verify one app and ship another."
  exit 1; }

echo "== app: $APP"
INFO=$(codesign -dv --verbose=2 "$APP" 2>&1 || true)
echo "$INFO" | grep -E 'Authority=Developer ID Application|TeamIdentifier|Timestamp|flags=' || true
echo "$INFO" | grep -q 'Authority=Developer ID Application' || { echo "FAIL: not signed with a Developer ID Application certificate"; exit 1; }
echo "$INFO" | grep -q 'flags=.*runtime' || { echo "FAIL: hardened runtime not enabled"; exit 1; }
codesign --verify --deep --strict --verbose=1 "$APP"
echo "ok: codesign strict deep verify"
xcrun stapler validate "$APP" > /dev/null
echo "ok: notarization ticket stapled to the app"
ASSESS=$(spctl --assess --type execute --verbose=2 "$APP" 2>&1 || true)
echo "$ASSESS" | grep -q 'accepted' || { echo "FAIL: Gatekeeper rejects the app: $ASSESS"; exit 1; }
echo "$ASSESS" | grep -q 'Notarized Developer ID' || { echo "FAIL: Gatekeeper does not see a notarized Developer ID app: $ASSESS"; exit 1; }
echo "ok: spctl accepts the app (Notarized Developer ID)"

echo "== dmg: $DMG"
DINFO=$(codesign -dv --verbose=2 "$DMG" 2>&1 || true)
echo "$DINFO" | grep -q 'Authority=Developer ID Application' || { echo "FAIL: dmg container not signed with Developer ID Application"; exit 1; }
codesign --verify --strict "$DMG"
echo "ok: dmg container signature verified"
xcrun stapler validate "$DMG" > /dev/null && echo "ok: notarization ticket stapled to the dmg" \
  || { echo "FAIL: no ticket stapled to the dmg — run scripts/notarize-dmg.sh"; exit 1; }
DASSESS=$(spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG" 2>&1 || true)
echo "$DASSESS" | grep -q 'accepted' || { echo "FAIL: Gatekeeper rejects the dmg: $DASSESS"; exit 1; }
echo "ok: spctl accepts the dmg"

echo "ALL OK — $DMG installs cleanly on any Mac"
