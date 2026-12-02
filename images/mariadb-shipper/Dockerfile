# The companion that ships a MariaDB's binary logs off the cluster.
#
# Built FROM the server's own image, and pinned to the same major, because
# `mariadb-backup` must match the server it reads: a base backup taken with one
# major does not open under another, and that mismatch surfaces during a
# recovery. Taking the tools from the same image the database runs makes the
# match a property of the tag rather than something to keep in step by hand.
# The same holds for `mariadb-binlog`, which has to understand the log format
# it is reading.
#
# Rebuild this per MariaDB major the catalog offers: `mariadb-shipper:11`
# follows `mariadb:11-jammy`. Forgetting to is a shipper that will not start —
# loud — rather than a backup that quietly stops being taken.
ARG MARIADB_MAJOR=11
ARG BASE_IMAGE=docker.io/library/mariadb:${MARIADB_MAJOR}-jammy
FROM ${BASE_IMAGE}

# Copied from the image already pinned for the copy pod rather than downloaded:
# one rclone version across the whole product and a reproducible build. The
# official MariaDB image ships no curl or wget to download it with anyway.
COPY --from=docker.io/rclone/rclone:1.76@sha256:7cbeec24a44f206067597c0368be4de90ae19a64d5113c7d1938bd737a81e466 /usr/local/bin/rclone /usr/local/bin/rclone

# `mariadb`, `mariadb-backup`, `mariadb-binlog` and `gosu` are already in the
# base, and so is the CA bundle TLS to object storage needs, at
# /etc/ssl/certs/ca-certificates.crt. `zstd` compresses base backups and closed
# binary logs before they are uploaded, and decompresses them on restore.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends zstd; \
    rm -rf /var/lib/apt/lists/*
COPY ship.sh /usr/local/bin/ship.sh
# The restore half: run as an init container before a fresh server starts, so
# the volume already holds the recovered state by the time MariaDB boots.
COPY restore.sh /usr/local/bin/restore.sh

# The control plane reads this before handing the shipper an encrypted
# repository or asking it to compress: an image without a feature keeps
# shipping the way it always did.
RUN set -eux; \
    mkdir -p /usr/local/share/flui; \
    printf 'rclone-crypt\nzstd\n' > /usr/local/share/flui/shipper-features; \
    chmod 0755 /usr/local/bin/ship.sh /usr/local/bin/restore.sh /usr/local/bin/rclone; \
    rclone version; \
    mariadb-backup --version; \
    mariadb-binlog --version; \
    mbstream --version 2>/dev/null || true; \
    zstd --version; \
    test -f /etc/ssl/certs/ca-certificates.crt

ENTRYPOINT ["/usr/local/bin/ship.sh"]
