FROM node:22-trixie-slim AS node

FROM debian:trixie-slim AS rootfs
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends \
      linux-image-cloud-${TARGETARCH} busybox-static kmod iproute2 util-linux tini ca-certificates \
      bash coreutils findutils grep sed gawk less procps file xz-utils unzip zip bzip2 \
      git openssh-client openssh-sftp-server rsync curl wget jq ripgrep patch diffutils \
      build-essential pkg-config python3 python3-pip python3-venv \
      podman podman-docker docker-compose crun conmon passt netavark aardvark-dns nftables uidmap e2fsprogs \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=node /usr/local/include/node /usr/local/include/node
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && useradd --create-home --uid 1000 --shell /bin/bash agent \
    && mkdir -p /workspace /cache /uploads /mnt/staging /mnt/scratch /mnt/services /var/lib/hortus-containers /opt/hortus \
    && echo agent:100000:65536 > /etc/subuid && echo agent:100000:65536 > /etc/subgid \
    && touch /etc/containers/nodocker && rm -f /etc/profile.d/podman-docker.* \
    && echo '{ "type": "module" }' > /opt/hortus/package.json
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/hortus/browsers
COPY package.json /tmp/host-package.json
RUN cd /opt/hortus \
    && npm_config_nodedir=/usr/local npm install --no-save --no-audit --no-fund \
         "playwright-core@$(node -p "require('/tmp/host-package.json').dependencies['playwright-core']")" \
         "node-pty@$(node -p "require('/tmp/host-package.json').dependencies['node-pty']")" \
    && node node_modules/playwright-core/cli.js install --with-deps --no-shell chromium \
    && apt-get install -y --no-install-recommends x11vnc \
    && dpkg --purge --force-depends libllvm19 libz3-4 mesa-libgallium \
    && find /opt/hortus/browsers/chromium-*/chrome-linux64/locales -type f ! -name en-US.pak -delete \
    && rm -rf /var/lib/apt/lists/* /opt/hortus/browsers/ffmpeg-* /opt/hortus/browsers/chromium-*/chrome-linux64/WidevineCdm /root/.npm /tmp/host-package.json
COPY image/hortus-init /sbin/hortus-init
COPY image/containers /etc/containers/hortus
COPY src/exec /opt/hortus/src/exec
COPY src/shared /opt/hortus/src/shared
RUN chmod 755 /sbin/hortus-init

FROM debian:trixie-slim AS pack
RUN apt-get update && apt-get install -y --no-install-recommends e2fsprogs cpio xz-utils busybox-static && rm -rf /var/lib/apt/lists/*
COPY --from=rootfs / /rootfs
COPY image/initramfs-init /initramfs/init
RUN set -eu; \
    kernel=$(ls /rootfs/lib/modules); \
    mkdir -p /out /initramfs/bin /initramfs/lib/modules /initramfs/dev /initramfs/proc /initramfs/sys; \
    cp /bin/busybox /initramfs/bin/busybox; chmod 755 /initramfs/init; \
    order=0; \
    for module in virtio_mmio virtio_blk overlay; do \
      file=$(find "/rootfs/lib/modules/$kernel" -name "$module.ko*" | head -n1); \
      [ -n "$file" ] || continue; \
      order=$((order + 1)); \
      case "$file" in *.xz) xz -dc "$file" > "/initramfs/lib/modules/$order-$module.ko" ;; *) cp "$file" "/initramfs/lib/modules/$order-$module.ko" ;; esac; \
    done; \
    (cd /initramfs && find . | cpio -o -H newc | gzip -6 > /out/initramfs.img); \
    cp /rootfs/boot/vmlinuz-* /out/vmlinuz; \
    rm -rf /rootfs/boot/* /rootfs/rootfs /rootfs/out /rootfs/initramfs; \
    megabytes=$(( $(du -sm /rootfs | cut -f1) * 13 / 10 + 64 )); \
    mke2fs -q -t ext4 -O ^has_journal -m 0 -d /rootfs /out/agent.ext4 "${megabytes}M"

FROM scratch
COPY --from=pack /out/ /
