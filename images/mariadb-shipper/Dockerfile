# The companion that ships a MariaDB's binary logs off the cluster.
#
# Built FROM the server's own image, so `mariadb-backup` and `mariadb-binlog`
# are the ones released with the server they read.
#
# Rebuild this for every MariaDB the catalog offers. A shipper older than its
# server starts, takes base backups that restore, and ships no binary log:
# `mariadb-binlog` refuses a server version it does not know. Measured: 11.3
# reads 11.3 and 11.8 but not 12.3; 12.3 reads both 11.8 and 12.3. Flui asks
# before turning continuous backup on, and falls back to scheduled dumps.
ARG MARIADB_MAJOR=11
ARG BASE_IMAGE=docker.io/library/mariadb:${MARIADB_MAJOR}-jammy

# rclone's own release still links a golang.org/x/net with a published flaw, so
# the same release is built here with it raised. Drop this once upstream does.
FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS rclone
ARG RCLONE_VERSION=1.76.1
ARG RCLONE_COMMIT=90b51bb9bccc1df9ab0edb9524b30345315ab00b
ARG TARGETOS
ARG TARGETARCH
ENV GOTOOLCHAIN=local CGO_ENABLED=0
RUN apk add --no-cache git
WORKDIR /src
RUN git clone --depth 1 --branch "v${RCLONE_VERSION}" https://github.com/rclone/rclone.git . \
 && test "$(git rev-parse HEAD)" = "${RCLONE_COMMIT}"
RUN go get golang.org/x/net@v0.64.0 && go mod tidy
RUN GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -o /out/rclone \
    -ldflags "-s -w -X github.com/rclone/rclone/fs.Version=v${RCLONE_VERSION}"

FROM ${BASE_IMAGE}

COPY --from=rclone /out/rclone /usr/local/bin/rclone

# `mariadb`, `mariadb-backup` and `mariadb-binlog` are already in the
# base, and so is the CA bundle TLS to object storage needs, at
# /etc/ssl/certs/ca-certificates.crt. `zstd` compresses base backups and closed
# binary logs before they are uploaded, and decompresses them on restore.
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y --no-install-recommends; \
    apt-get install -y --no-install-recommends zstd; \
    rm -rf /var/lib/apt/lists/*; \
    rm /usr/local/bin/gosu
COPY ship.sh /usr/local/bin/ship.sh
COPY server-tls.sh /usr/local/bin/flui-server-tls
# The restore half: run as an init container before a fresh server starts, so
# the volume already holds the recovered state by the time MariaDB boots.
COPY restore.sh /usr/local/bin/restore.sh

# The control plane reads this before handing the shipper an encrypted
# repository or asking it to compress: an image without a feature keeps
# shipping the way it always did.
RUN set -eux; \
    mkdir -p /usr/local/share/flui; \
    printf 'rclone-crypt\nzstd\n' > /usr/local/share/flui/shipper-features; \
    chmod 0755 /usr/local/bin/ship.sh /usr/local/bin/flui-server-tls /usr/local/bin/restore.sh /usr/local/bin/rclone; \
    rclone version; \
    mariadb-backup --version; \
    mariadb-binlog --version; \
    mbstream --version 2>/dev/null || true; \
    zstd --version; \
    test -f /etc/ssl/certs/ca-certificates.crt

ENTRYPOINT ["/usr/local/bin/ship.sh"]
