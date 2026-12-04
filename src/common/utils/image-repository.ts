const DOCKER_HUB =
  /^(docker\.io|registry-1\.docker\.io|registry\.hub\.docker\.com)\//;

/** `docker.io/library/redis:7@sha256:…` → `redis`; other registries keep their host. */
export function repositoryOf(ref: string): string {
  const name = ref.split('@')[0];
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  const bare = colon > slash ? name.slice(0, colon) : name;
  return bare.replace(DOCKER_HUB, '').replace(/^library\//, '');
}
