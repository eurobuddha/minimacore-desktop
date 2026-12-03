#!/bin/sh
# Vendors Android's own org.json (AOSP libcore, Apache-2.0) into nft-helper/org/json/, so the desktop mint engine
# serialises JSON exactly as the phones do: keys in insertion order, "/" written as "\/". The only change to the
# AOSP sources is removing Android-only annotations and their imports (no code line is altered).
# Usage: scripts/vendor-android-json.sh <Android SDK>/sources/android-36.1/org/json
set -eu
src=${1:?path to the AOSP org/json sources}
dest="$(dirname "$0")/../nft-helper/org/json"
mkdir -p "$dest"
for f in JSON JSONArray JSONException JSONObject JSONStringer JSONTokener; do
  sed -E -e '/^import (static )?(android|libcore)\./d' \
         -e '/^[[:space:]]*@(UnsupportedAppUsage|SystemApi)(\(.*\))?[[:space:]]*$/d' \
         -e 's/@(NonNull|Nullable) //g' "$src/$f.java" > "$dest/$f.java"
done
