ARG PROVIDER_MODULES=ghcr.io/flui-cloud/provider-modules:0.5.0@sha256:942908838197af11c6e7f8cc0f0b4ec885649840880cc8e905a31dd7fb4dd9e6

FROM ghcr.io/flui-cloud/kopia:0.23.1@sha256:92505b03a2a85d2df9c4be42648d845568de6e7afc47e8535cf2e70385cd3738 AS kopia

FROM ${PROVIDER_MODULES} AS provider-modules

FROM node:22.24-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml .npmrc* ./
RUN pnpm install --frozen-lockfile --shamefully-hoist
COPY . .
RUN pnpm run build
# It travels as an asset, so the compiler does not notice a file left out of it.
RUN node dist/modules/workspaces/agent-chat/agent-chat list

FROM node:22.24-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml .npmrc* ./
RUN pnpm install --frozen-lockfile --shamefully-hoist --prod --ignore-scripts

FROM node:22.24-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runner
LABEL org.opencontainers.image.title="Flui API" \
      org.opencontainers.image.description="Flui API: open source PaaS for European cloud providers and your own servers." \
      org.opencontainers.image.source="https://github.com/flui-cloud/flui-core" \
      org.opencontainers.image.url="https://flui.cloud" \
      org.opencontainers.image.documentation="https://docs.flui.cloud" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"
# The API runs node, kopia and ssh only: npm, npx, corepack and yarn would ship
# their own dependencies, and their vulnerabilities, without ever being called.
RUN apk upgrade --no-cache \
 && apk add --no-cache openssh-client \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=kopia /bin/kopia /usr/local/bin/kopia
# The programs that talk to cloud providers run as a user of their own, which
# cannot read the environment of the API nor anything it keeps on disk.
RUN adduser -S -D -H -u 10010 -h /nonexistent -s /sbin/nologin flui-modules
COPY --from=provider-modules /modules /app/provider-modules
ENV FLUI_PROVIDER_MODULES_UID=10010
WORKDIR /app
COPY --from=builder /app/dist ./dist
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
COPY --from=builder /app/src ./src
EXPOSE 3000
CMD ["node", "dist/main"]
