# syntax=docker/dockerfile:1.10
# FerretDB's Postgres with DocumentDB has had no release since 2.7.0 and runs on
# unpatched Debian 12 packages. This is the same image with Debian's current
# packages. The PostgreSQL repository stays out of the upgrade so Postgres and
# its extensions remain the builds DocumentDB was released against.
ARG BASE_IMAGE=ghcr.io/ferretdb/postgres-documentdb:17@sha256:2386795ec2aa7ae559304361979f1dc5708d383ee9020ae63dadc2940dfe58f7

FROM ${BASE_IMAGE}
RUN mv /etc/apt/sources.list.d/pgdg.list /tmp/pgdg.list \
 && apt-get -qq update \
 && apt-get -y upgrade \
 && rm -rf /var/lib/apt/lists/* \
 && mv /tmp/pgdg.list /etc/apt/sources.list.d/pgdg.list
