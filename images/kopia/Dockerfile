# syntax=docker/dockerfile:1.10
# Kopia's own image has no release newer than 0.23.1 and ships it on an
# unpatched Ubuntu with a 2024 rclone. Flui reaches repositories over S3 only,
# so this is the same release, rebuilt with current Go and modules, without
# rclone, fuse or sshfs.
ARG GO_IMAGE=docker.io/library/golang:1.26.12-alpine@sha256:d8fb4fff81351d1107e8cf6e1e542e556dcb78bb55e70631c65813e4a4e685dd
ARG BASE_IMAGE=docker.io/library/alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
ARG KOPIA_VERSION=0.23.1
ARG KOPIA_COMMIT=72ec08fd8edb86c67ed27099bf1b955e1f308ffa
ARG TARGETOS
ARG TARGETARCH
ENV GOTOOLCHAIN=local CGO_ENABLED=0
RUN apk add --no-cache git
WORKDIR /src
RUN git clone --depth 1 --branch "v${KOPIA_VERSION}" https://github.com/kopia/kopia.git . \
 && test "$(git rev-parse HEAD)" = "${KOPIA_COMMIT}"
RUN go get golang.org/x/net@v0.64.0 golang.org/x/crypto@v0.60.0 google.golang.org/grpc@v1.83.2 \
      github.com/go-jose/go-jose/v4@v4.1.6 github.com/klauspost/compress@v1.20.2 \
      go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/trace@v1.47.0 \
      go.opentelemetry.io/otel/metric@v1.47.0 go.opentelemetry.io/otel/sdk@v1.47.0 \
      go.opentelemetry.io/otel/sdk/metric@v1.47.0 \
      go.opentelemetry.io/otel/exporters/otlp/otlptrace@v1.47.0 \
      go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc@v1.47.0 \
 && go mod tidy
RUN GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -o /out/kopia \
    -ldflags "-s -w \
      -X github.com/kopia/kopia/repo.BuildVersion=${KOPIA_VERSION} \
      -X github.com/kopia/kopia/repo.BuildInfo=${KOPIA_COMMIT} \
      -X github.com/kopia/kopia/repo.BuildGitHubRepo=kopia/kopia" .

FROM ${BASE_IMAGE}
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates tzdata
ENV KOPIA_CONFIG_PATH=/app/config/repository.config \
    KOPIA_LOG_DIR=/app/logs \
    KOPIA_CACHE_DIRECTORY=/app/cache \
    KOPIA_PERSIST_CREDENTIALS_ON_CONNECT=false \
    KOPIA_CHECK_FOR_UPDATES=false
WORKDIR /app
COPY --from=build /out/kopia /bin/kopia
ENTRYPOINT ["/bin/kopia"]
