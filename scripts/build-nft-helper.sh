#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
classes=$(mktemp -d)
trap 'rm -rf "$classes"' EXIT
# org.json is Android's own (nft-helper/org/json, scripts/vendor-android-json.sh): the phones' JSON, byte for byte
javac --release 11 -encoding UTF-8 -d "$classes" nft-helper/*.java nft-helper/org/json/*.java
jar --create --file resources/nftwallet.jar --date=2026-01-01T00:00:00Z -C "$classes" .
