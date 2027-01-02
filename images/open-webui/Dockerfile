# syntax=docker/dockerfile:1.10
# Open WebUI's own releases still ship a pyarrow and a Node (inside Playwright)
# whose bundled Brotli decoder has an exploited flaw. This is the release with
# those two raised, until upstream publishes a fixed one.
ARG UPSTREAM_IMAGE=ghcr.io/open-webui/open-webui:v0.14.3@sha256:49abb55aed2a250949a39c37078a997b8ab3df6a4dee1affc3e52f706349d076
ARG NODE_IMAGE=docker.io/library/node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS node

FROM ${UPSTREAM_IMAGE}
COPY --from=node /usr/local/bin/node /usr/local/lib/python3.12/site-packages/playwright/driver/node
RUN pip install --no-cache-dir pyarrow==26.0.1 \
 && python -c "import pyarrow, pyarrow.parquet; assert pyarrow.__version__ == '26.0.1'" \
 && /usr/local/lib/python3.12/site-packages/playwright/driver/node --version \
 && python -m playwright --version
