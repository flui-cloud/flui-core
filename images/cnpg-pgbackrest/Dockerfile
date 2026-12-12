# syntax=docker/dockerfile:1.10
# Dalibo's pgBackRest plugin for CloudNativePG, release 0.0.3, rebuilt from its
# containers/*.container files: same binaries and users, on current Go and
# patched bases, and without curl, which only fetched the signing key.
ARG GO_IMAGE=docker.io/library/golang:1.26.12-alpine@sha256:d8fb4fff81351d1107e8cf6e1e542e556dcb78bb55e70631c65813e4a4e685dd
ARG ALPINE_IMAGE=docker.io/library/alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
ARG DEBIAN_IMAGE=docker.io/library/debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
ARG PLUGIN_VERSION=0.0.3
ARG PLUGIN_COMMIT=f0c7bc34a3fd591aebce7f517dc822da20a2e59e
ARG EXPORTER_VERSION=0.23.0
ARG EXPORTER_COMMIT=6dcf556dab95ba4d0956a11a98e81935b0af9c7c
ARG TARGETOS
ARG TARGETARCH
ENV GOTOOLCHAIN=local CGO_ENABLED=0
RUN apk add --no-cache git
WORKDIR /src/plugin
RUN git clone --depth 1 --branch "v${PLUGIN_VERSION}" https://github.com/dalibo/cnpg-plugin-pgbackrest.git . \
 && test "$(git rev-parse HEAD)" = "${PLUGIN_COMMIT}"
RUN go get golang.org/x/net@v0.64.0 google.golang.org/grpc@v1.83.2 \
      go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/trace@v1.47.0 \
      go.opentelemetry.io/otel/metric@v1.47.0 go.opentelemetry.io/otel/sdk@v1.47.0 \
      go.opentelemetry.io/otel/exporters/otlp/otlptrace@v1.47.0 \
      go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc@v1.47.0 \
 && go mod tidy
RUN GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -o /out/cnpg-i-pgbackrest ./cmd/
WORKDIR /src/exporter
RUN git clone --depth 1 --branch "v${EXPORTER_VERSION}" https://github.com/woblerr/pgbackrest_exporter.git . \
 && test "$(git rev-parse HEAD)" = "${EXPORTER_COMMIT}"
RUN go get golang.org/x/net@v0.64.0 golang.org/x/crypto@v0.60.0 && go mod tidy && go mod vendor
RUN GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -o /out/pgbackrest_exporter \
    -ldflags "-X github.com/prometheus/common/version.Version=${EXPORTER_VERSION} \
      -X github.com/prometheus/common/version.Revision=${EXPORTER_COMMIT} \
      -X github.com/prometheus/common/version.Branch=HEAD" .

FROM ${ALPINE_IMAGE} AS controller
RUN apk upgrade --no-cache
COPY --from=build /out/cnpg-i-pgbackrest /app/bin/cnpg-i-pgbackrest
USER 10001:10001
ENTRYPOINT ["/app/bin/cnpg-i-pgbackrest"]

FROM ${DEBIAN_IMAGE} AS pgbackrest
ADD --checksum=sha256:0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76 \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc /etc/apt/trusted.gpg.d/pgdg.asc
RUN useradd --uid 26 --gid 26 -m postgres \
 && chmod 0644 /etc/apt/trusted.gpg.d/pgdg.asc \
 && echo "deb http://apt.postgresql.org/pub/repos/apt trixie-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get -qq update \
 && apt-get -y upgrade \
 && apt-get -y install --no-install-recommends tini ca-certificates pgbackrest \
 && rm -rf /var/lib/apt/lists/* \
 && chmod 0744 /etc/pgbackrest.conf
COPY --from=build /out/cnpg-i-pgbackrest /app/bin/cnpg-i-pgbackrest

FROM pgbackrest AS sidecar
USER postgres
ENTRYPOINT ["/usr/bin/tini", "--", "/app/bin/cnpg-i-pgbackrest"]

FROM pgbackrest AS sidecar-exporter
COPY --from=build /out/pgbackrest_exporter /usr/bin/pgbackrest_exporter
USER postgres
ENTRYPOINT ["/usr/bin/tini", "--", "/app/bin/cnpg-i-pgbackrest"]
