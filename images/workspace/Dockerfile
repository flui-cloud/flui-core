# syntax=docker/dockerfile:1.10
# The environment of a personal Workspace. It runs with a read-only root and a
# user id of its own per Workspace, so everything a person adds goes to their
# two volumes: /work for files, /home/dev for tools and credentials.
ARG BASE_IMAGE=docker.io/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
FROM ${BASE_IMAGE}

# A base pinned to one architecture builds for the other too, and starts nowhere.
ARG TARGETARCH
RUN test "$(dpkg --print-architecture)" = "${TARGETARCH:?}"

ARG FLUI_CLI_VERSION
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
      bash-completion build-essential ca-certificates curl git jq less nano \
      openssh-client procps python3 python3-venv ripgrep tini tmux unzip vim-tiny \
      locales \
 && sed -i 's/^# *\(en_US.UTF-8\)/\1/' /etc/locale.gen && locale-gen \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-fund --no-audit "@flui-cloud/cli@${FLUI_CLI_VERSION:?}" \
 && npm cache clean --force

COPY bin/ /opt/workspace/bin/
COPY etc/ /opt/workspace/etc/
RUN chmod 0755 /opt/workspace/bin/*

ENV LANG=en_US.UTF-8 \
    HOME=/home/dev \
    SHELL=/bin/bash \
    NPM_CONFIG_PREFIX=/home/dev/.local \
    NPM_CONFIG_CACHE=/home/dev/.cache/npm \
    PATH=/home/dev/.local/bin:/opt/workspace/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /work
USER 20000:20000
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/workspace/bin/workspace-main"]
