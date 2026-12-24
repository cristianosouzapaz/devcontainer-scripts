# syntax=docker/dockerfile:1
# devkit runner: the ephemeral container the host commands (host/DevkitHost.psm1) run on the
# target daemon, with its Docker socket mounted, so the devcontainer lifecycle needs no Node.js
# on the PC or the Docker host. It holds the official devcontainer CLI, pinned by
# package-lock.json, and the Docker CLI with the buildx and compose plugins. GNU tar, coreutils
# (sha256sum, stat) and findutils come with the Debian base, so it also serves as the volume
# helper image.
FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# why: docker-ce-cli pinned: its events output dropped the status field in 29.x, and the
#   devcontainer CLI waits on that output; a client change is taken on purpose, with the CLI pin
# hadolint ignore=DL3008
RUN apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates curl findutils gnupg tar \
    && install -d -m 0755 /etc/apt/keyrings \
    && curl -fsSL --retry 3 --retry-all-errors https://download.docker.com/linux/debian/gpg \
        | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" \
        > /etc/apt/sources.list.d/docker.list \
    && apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends docker-ce-cli=5:29.10.2-1~debian.12~bookworm docker-buildx-plugin=0.39.1-1~debian.12~bookworm docker-compose-plugin=5.8.1-1~debian.12~bookworm \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/devkit-runner
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && ln -s /opt/devkit-runner/node_modules/.bin/devcontainer /usr/local/bin/devcontainer

WORKDIR /project
