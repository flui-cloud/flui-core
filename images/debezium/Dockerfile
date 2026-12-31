# syntax=docker/dockerfile:1.10
# Debezium re-pushes its release tags every night and quay.io drops the previous
# digests, so a digest pinned in the catalog stops existing within a day. This
# is the same release with Fedora's current packages and, in jars.txt, the
# patched versions of the libraries it ships; the catalog pins it by digest and
# the build's provenance records the base it started from.
ARG DEBEZIUM_IMAGE=quay.io/debezium/connect:3.8.0.Final

FROM ${DEBEZIUM_IMAGE}
USER root
RUN dnf -y upgrade --refresh \
 && dnf clean all \
 && rm -rf /var/cache/dnf /var/cache/libdnf5
RUN --mount=type=bind,target=/patch bash /patch/replace-jars.sh /patch/jars.txt
USER kafka
