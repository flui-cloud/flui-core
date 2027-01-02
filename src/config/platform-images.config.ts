/**
 * Third-party images the API itself runs on a cluster, by tag and digest.
 *
 * The tag says what it is, the digest says exactly which build: two clusters
 * that run the same release run the same bytes, and the release index can list
 * them for a vulnerability check. Renovate updates tag and digest together.
 */

/** Privileged jobs that act on the host through `nsenter`. */
export const HOST_TOOLS_IMAGE =
  'alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf';

/** Copies volume contents into and out of archives. */
export const TAR_IMAGE =
  'busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';

/** A statically linked busybox: its `true` runs inside any image, with a shell or without one. */
export const STATIC_TRUE_IMAGE =
  'busybox:1.37-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478';

/** Short-lived probes that only need a shell on a node. */
export const NODE_PROBE_IMAGE =
  'rancher/mirrored-library-busybox:1.38.0@sha256:fd7dc98638c8e305f4dc34e979f1c0fdfdcaeb0fbf8fcff77ae834b6da3d7e6e';

/** Object storage transfers of backups and replicas. */
export const BACKUP_RCLONE_IMAGE =
  'rclone/rclone:1.76@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134';

/** Beside a MariaDB of the catalog, for its continuous backup. One for each version it runs. */
export const MARIADB_SHIPPER_11_IMAGE =
  'ghcr.io/flui-cloud/mariadb-shipper:11@sha256:7e1bdb73c47d31034dc1a3a6d299a620abe0bffdfdf43c38127237da4e7c7f38';

export const MARIADB_SHIPPER_12_IMAGE =
  'ghcr.io/flui-cloud/mariadb-shipper:12.3@sha256:f506f9e39ad68f28fe0585a49c31682664b8e2516555a4d421bcd0269ff80ca7';

/** Volume exports and restores from a rebuilt cluster. */
export const VOLUME_RCLONE_IMAGE =
  'rclone/rclone:1.76@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134';

/** Consistent copy of a SQLite database inside a volume. */
export const SQLITE_SNAPSHOT_IMAGE =
  'python:3.12-alpine@sha256:bc21b0346f531d55bcf3759f1f03df668fa0f0ba6bb1f5fa50f395f9dd680ea7';

/** Runs what reads a broker or a secrets store for a copy, whose own images have nothing to do it with. */
export const DATA_COPY_IMAGE =
  'python:3.12-alpine@sha256:bc21b0346f531d55bcf3759f1f03df668fa0f0ba6bb1f5fa50f395f9dd680ea7';

export const ETCDCTL_IMAGE =
  'quay.io/coreos/etcd:v3.6.17@sha256:316f5d367455f75a327f9dc72f669cbf645651859fa2e272f692a1f2dee6f5c9';

export const NATS_IMAGE =
  'docker.io/library/nats:2.15-alpine@sha256:558394a23dd3c36f2d3a64b51865fd09908010e80a542cea5e75c2af543ed62a';

export const REGISTRY_IMAGE =
  'ghcr.io/project-zot/zot:v2.1.23@sha256:9d3de83ac2099e6f4843045b4c9b65b7e8baf40f92d28f54906dee9d4d390fd7';

export const REGISTRY_CACHE_IMAGE =
  'docker.io/library/redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';

export const BUILDKIT_IMAGE =
  'moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c';

export const BUILDKIT_ROOTLESS_IMAGE =
  'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be';

/** Copies the wildcard certificate Secret into the namespaces that serve it. */
export const REFLECTOR_IMAGE =
  'docker.io/emberstack/kubernetes-reflector:10.0.81@sha256:818d7d62218b0cee62a7eed3e05b23af4ce3b55d8de36a34cb2a40c3871de5d8';
