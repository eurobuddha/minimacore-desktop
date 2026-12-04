#!/bin/sh
# From the dedicated Desktop worktree. Optional argument is an empty screenshot output directory.
# Build the pinned Electron/dependencies first; the verification container itself has no network or host display.
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)
image=pd-s7-electron:33.4.11
docker build -t "$image" "$script_dir"
if [ "$#" -gt 0 ]; then
  mkdir -p -- "$1"
  output=$(CDPATH= cd -- "$1" && pwd)
  if [ -n "$(ls -A "$output")" ]; then echo "Use an empty screenshot output directory." >&2; exit 1; fi
  set -- --mount "type=bind,src=$output,dst=/shots" -e ATELIER_SHOTS=/shots
else
  set --
fi
docker run --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 65534:65534 --shm-size 256m --memory 3g --cpus 3 --tmpfs /tmp:rw,exec,nosuid,mode=1777 \
  -e XDG_CONFIG_HOME=/tmp/config -e XDG_CACHE_HOME=/tmp/cache \
  --mount "type=bind,src=$root/main/atelier-room.js,dst=/proof/main/atelier-room.js,readonly" \
  --mount "type=bind,src=$root/renderer/atelier-host.js,dst=/proof/renderer/atelier-host.js,readonly" \
  --mount "type=bind,src=$root/renderer/atelier,dst=/proof/renderer/atelier,readonly" \
  --mount "type=bind,src=$root/renderer/dexicon/ui,dst=/proof/renderer/dexicon/ui,readonly" \
  --mount "type=bind,src=$root/renderer/salon/fonts,dst=/proof/renderer/salon/fonts,readonly" \
  --mount "type=bind,src=$root/renderer/fonts/Android-hosting-art-symbols.ttf,dst=/proof/renderer/fonts/Android-hosting-art-symbols.ttf,readonly" \
  --mount "type=bind,src=$root/scripts/atelier-art-linux-smoke.cjs,dst=/proof/scripts/atelier-art-linux-smoke.cjs,readonly" \
  "$@" "$image" xvfb-run -a /opt/electron/electron --no-sandbox --disable-dev-shm-usage /proof/scripts/atelier-art-linux-smoke.cjs
