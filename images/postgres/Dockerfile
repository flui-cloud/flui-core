# Flui-managed Postgres: postgres + pgBackRest, born migratable.
# pgBackRest comes from the PGDG apt repo (already configured in the official
# postgres images) so it is new enough to support PG17 (>= 2.53). The build
# refuses anything older than 2.46, the first release with block incremental
# (`repo1-block`), and a build without zstd, which Flui's config names.
# pgvector comes along so that a vector database can be backed up continuously
# too; it does nothing until a database asks for it with CREATE EXTENSION.
# PG_MAJOR selects the server major; 17 is the catalog's own.
# Debian's current packages go in on every build, since the official image is
# rebuilt only now and then; the PostgreSQL repository stays out of that
# upgrade so the server remains the build the base image was released with.
ARG PG_MAJOR=17
ARG BASE_IMAGE=docker.io/library/postgres:${PG_MAJOR}
FROM ${BASE_IMAGE}

RUN set -eux; \
    mv /etc/apt/sources.list.d/pgdg.list /tmp/pgdg.list; \
    apt-get update; \
    apt-get -y upgrade; \
    mv /tmp/pgdg.list /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends pgbackrest ca-certificates "postgresql-${PG_MAJOR}-pgvector"; \
    update-ca-certificates; \
    rm -rf /var/lib/apt/lists/*; \
    pgbackrest version; \
    pgbackrest version | awk '{ split($2, v, "."); exit !(v[1] > 2 || (v[1] == 2 && v[2] >= 46)) }'; \
    ldd "$(command -v pgbackrest)" | grep -q libzstd; \
    test -f /etc/ssl/certs/ca-certificates.crt; \
    test -f "/usr/share/postgresql/${PG_MAJOR}/extension/vector.control"

# Born-migratable defaults, included from postgresql.conf; overridable by ALTER SYSTEM.
COPY postgresql.flui.conf /etc/flui/postgresql.flui.conf
# First-init hook: make the generated postgresql.conf include the flui base config.
COPY 00-flui-conf.sh /docker-entrypoint-initdb.d/00-flui-conf.sh
# Wrapper entrypoint: adds standby- and restore-bootstrap modes, then delegates to the stock entrypoint.
COPY flui-entrypoint.sh /usr/local/bin/flui-entrypoint.sh

RUN chmod 0644 /etc/flui/postgresql.flui.conf \
    && chmod 0755 /docker-entrypoint-initdb.d/00-flui-conf.sh /usr/local/bin/flui-entrypoint.sh

ENTRYPOINT ["flui-entrypoint.sh"]
CMD ["postgres"]
