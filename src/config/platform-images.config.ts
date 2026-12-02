/**
 * Third-party images the API itself runs on a cluster, by tag and digest.
 *
 * The tag says what it is, the digest says exactly which build: two clusters
 * that run the same release run the same bytes, and the release index can list
 * them for a vulnerability check. Renovate updates tag and digest together.
 */

/** Privileged jobs that act on the host through `nsenter`. */
export const HOST_TOOLS_IMAGE =
  'alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';

/** Copies volume contents into and out of archives. */
export const TAR_IMAGE =
  'busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';

/** Short-lived probes that only need a shell on a node. */
export const NODE_PROBE_IMAGE =
  'rancher/mirrored-library-busybox:1.36.1@sha256:8a45424ddf949bbe9bb3231b05f9032a45da5cd036eb4867b511b00734756d6f';

/** Object storage transfers of backups and replicas. */
export const BACKUP_RCLONE_IMAGE =
  'rclone/rclone:1.68@sha256:74c51b8817e5431bd6d7ed27cb2a50d8ee78d77f6807b72a41ef6f898845942b';

/** Volume exports and restores from a rebuilt cluster. */
export const VOLUME_RCLONE_IMAGE =
  'rclone/rclone:1.67@sha256:ec0f519fefc0d157b95ef30e230c0e945715e0235e4a868432622527f1d578f9';

/** Consistent copy of a SQLite database inside a volume. */
export const SQLITE_SNAPSHOT_IMAGE =
  'python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89';

export const ETCDCTL_IMAGE =
  'quay.io/coreos/etcd:v3.6.16@sha256:a9c7cc12156f4b26ca41f0b57ba5b76c45037ff6c1e47ea3d68cb7908d48a965';

export const NATS_IMAGE =
  'docker.io/library/nats:2.15-alpine@sha256:558394a23dd3c36f2d3a64b51865fd09908010e80a542cea5e75c2af543ed62a';

export const REGISTRY_IMAGE =
  'ghcr.io/project-zot/zot:v2.1.22@sha256:96cda11459ce6f8c60da3b03f03e9f67fd11b3ae2d82c4c04c92b3c608996080';

export const REGISTRY_CACHE_IMAGE =
  'docker.io/library/redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';

export const BUILDKIT_IMAGE =
  'moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c';

export const BUILDKIT_ROOTLESS_IMAGE =
  'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be';

/** Copies the wildcard certificate Secret into the namespaces that serve it. */
export const REFLECTOR_IMAGE =
  'docker.io/emberstack/kubernetes-reflector:9.1.36@sha256:0d29195198474f6b16f0e0476da84e025ba218554b579d5580ee41de80217d1f';
