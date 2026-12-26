# The Flui demo: the released API and dashboard, a database and a simulated
# provider in one container. Built from the images of one release, so what a
# person tries is what that release does.
ARG API_IMAGE
ARG WEB_IMAGE
ARG NODE_IMAGE=node:22.23-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

FROM ${WEB_IMAGE} AS web

FROM ${API_IMAGE} AS api
# Manifests, scripts and settings Flui reads while it runs; its sources stay out.
RUN find /app/src -name '*.ts' -type f -delete

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="Flui demo" \
      org.opencontainers.image.description="Flui with a simulated cloud provider, to try on your own computer." \
      org.opencontainers.image.source="https://github.com/flui-cloud/flui-core" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later"
RUN apk upgrade --no-cache \
 && apk add --no-cache postgresql17 postgresql17-contrib valkey tini \
 && rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /demo/data && chown -R node:node /demo
ENV PATH=/demo/bin:/usr/libexec/postgresql17:$PATH
COPY --from=api /app/dist /app/dist
COPY --from=api /app/node_modules /app/node_modules
COPY --from=api /app/package.json /app/package.json
COPY --from=api /app/src /app/src
COPY --from=web /usr/share/nginx/html /demo/web
COPY demo/start.js demo/seed.js /demo/
COPY demo/lib /demo/lib
COPY demo/bin /demo/bin
COPY demo/dist /demo/dist
USER node
RUN node /demo/seed.js || { grep '"level":"error"' /demo/data/core.log | cut -c1-600; exit 1; }
EXPOSE 4280
HEALTHCHECK --interval=10s --timeout=3s --start-period=180s CMD wget -qO- "http://127.0.0.1:${FLUI_DEMO_PORT:-4280}/healthz" || exit 1
ENTRYPOINT ["tini", "--", "node", "--max-old-space-size=96", "/demo/start.js"]
