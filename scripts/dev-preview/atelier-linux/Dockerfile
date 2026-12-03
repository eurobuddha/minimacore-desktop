FROM debian:bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip xvfb xauth libgtk-3-0 libasound2 libgbm1 libnss3 libxss1 libdrm2 libxshmfence1 libxkbcommon0 libx11-xcb1 libxtst6 libatspi2.0-0 libvulkan1 mesa-vulkan-drivers && rm -rf /var/lib/apt/lists/*
ARG ELECTRON_VERSION=33.4.11
RUN set -eu; arch="$(dpkg --print-architecture)"; case "$arch" in amd64) arch=x64;; arm64) arch=arm64;; *) exit 2;; esac; url="https://github.com/electron/electron/releases/download/v$ELECTRON_VERSION"; name="electron-v$ELECTRON_VERSION-linux-$arch.zip"; cd /tmp; curl -fLsS "$url/$name" -o "$name"; curl -fLsS "$url/SHASUMS256.txt" -o checksums; grep "$name$" checksums | sha256sum -c; mkdir /opt/electron; unzip -q "$name" -d /opt/electron; rm "$name" checksums
