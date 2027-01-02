# syntax=docker/dockerfile:1.10
# Airflow's own releases still ship a pyarrow whose bundled Brotli decoder has
# an exploited flaw. This is the release with that one library raised, until
# upstream publishes a fixed one.
ARG UPSTREAM_IMAGE=docker.io/apache/airflow:3.4.1@sha256:027275fd9c9e4a646b4a91e1b2a0cf4cf3bf04b3c6a7f22e7894f1d04ede55f7

FROM ${UPSTREAM_IMAGE}
RUN pip install --no-cache-dir pyarrow==26.0.1 \
 && python -c "import pyarrow, pyarrow.parquet; assert pyarrow.__version__ == '26.0.1'"
