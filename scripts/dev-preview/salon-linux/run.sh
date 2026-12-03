#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
if [ "$#" -gt 0 ]; then
  mkdir -p -- "$1"
  output=$(CDPATH= cd -- "$1" && pwd)
  if [ -n "$(ls -A "$output")" ]; then echo "Use an empty screenshot output directory."; exit 1; fi
  set -- --mount "type=bind,src=$output,dst=/shots" -e SALON_SHOTS=/shots
else set --; fi
docker run --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 65534:65534 --shm-size 256m --memory 3g --cpus 3 --tmpfs /tmp:rw,exec,nosuid,mode=1777 \
  -e XDG_CONFIG_HOME=/tmp/config -e XDG_CACHE_HOME=/tmp/cache \
  --mount "type=bind,src=$root/renderer,dst=/proof/renderer,readonly" \
  --mount "type=bind,src=$root/scripts/dev-preview,dst=/proof/scripts/dev-preview,readonly" \
  --mount "type=bind,src=$root/main/preload.js,dst=/proof/main/preload.js,readonly" \
  --mount "type=bind,src=$root/main/mail-address-words.txt,dst=/proof/main/mail-address-words.txt,readonly" \
  --mount "type=bind,src=$root/scripts/salon-linux-smoke.cjs,dst=/proof/scripts/salon-linux-smoke.cjs,readonly" \
  "$@" pd-s7-electron:33.4.11 xvfb-run -a -s "-screen 0 2880x1800x24" /opt/electron/electron --no-sandbox --disable-dev-shm-usage /proof/scripts/salon-linux-smoke.cjs
