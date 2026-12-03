/** What a registry serves for a tag: the index of every platform first. */
const INDEX_MEDIA_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

/** Registry, repository and tag of a reference; Docker Hub when it names no registry. */
export function splitRef(
  ref: string,
): { registry: string; repository: string; tag: string } | null {
  const match =
    /^(?:([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)\/)?([^:@]+):([^@]+)$/.exec(ref);
  if (!match) return null;
  const registry = match[1] ?? 'docker.io';
  const repository =
    registry === 'docker.io' && !match[2].includes('/')
      ? `library/${match[2]}`
      : match[2];
  return { registry, repository, tag: match[3] };
}

const REGISTRY_HOSTS: Record<string, string> = {
  'docker.io': 'registry-1.docker.io',
};

/**
 * The digest a tag points at, as an installation records it when it pulls the
 * tag: the index of a multi-platform image, not one platform's manifest. An
 * anonymous pull token is asked for when the registry challenges.
 */
export async function resolveDigest(
  ref: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const parts = splitRef(ref);
  if (!parts) return null;
  const host = REGISTRY_HOSTS[parts.registry] ?? parts.registry;
  const url = `https://${host}/v2/${parts.repository}/manifests/${parts.tag}`;
  const head = (token?: string) =>
    fetchImpl(url, {
      method: 'HEAD',
      headers: {
        Accept: INDEX_MEDIA_TYPES.join(', '),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  let response = await head();
  if (response.status === 401) {
    const challenge = response.headers.get('www-authenticate') ?? '';
    const realm = /realm="([^"]+)"/.exec(challenge)?.[1];
    if (!realm) return null;
    const service = /service="([^"]+)"/.exec(challenge)?.[1];
    const query = new URLSearchParams({
      scope: `repository:${parts.repository}:pull`,
      ...(service ? { service } : {}),
    });
    const auth = await fetchImpl(`${realm}?${query.toString()}`);
    if (!auth.ok) return null;
    const body = (await auth.json()) as {
      token?: string;
      access_token?: string;
    };
    response = await head(body.token ?? body.access_token);
  }
  return response.ok ? response.headers.get('docker-content-digest') : null;
}

/** The images a K3s release brings, one per line of its `k3s-images.txt`. */
export function k3sImageRefs(list: string): string[] {
  return list
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}
