import { k3sImageRefs, resolveDigest } from '../../../scripts/registry-digest';

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('the digest a registry serves for a tag', () => {
  it('reads the digest a tag points at, as the index of every platform, with the token the registry asks for', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.startsWith('https://ghcr.io/token'))
        return new Response(JSON.stringify({ token: 't' }));
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (!auth)
        return new Response(null, {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:flui-cloud/core:pull"',
          },
        });
      return new Response(null, {
        headers: { 'docker-content-digest': DIGEST },
      });
    }) as unknown as typeof fetch;

    expect(await resolveDigest('ghcr.io/flui-cloud/core:0.16.0', fake)).toBe(
      DIGEST,
    );
    expect(calls.map((c) => c.url)).toEqual([
      'https://ghcr.io/v2/flui-cloud/core/manifests/0.16.0',
      'https://ghcr.io/token?scope=repository%3Aflui-cloud%2Fcore%3Apull&service=ghcr.io',
      'https://ghcr.io/v2/flui-cloud/core/manifests/0.16.0',
    ]);
    const head = calls[2].init?.headers as Record<string, string>;
    expect(head.Authorization).toBe('Bearer t');
    expect(head.Accept).toContain('application/vnd.oci.image.index.v1+json');
  });

  it('reaches Docker Hub for a reference that names no registry', async () => {
    const urls: string[] = [];
    const open = (async (url: string) => {
      urls.push(url);
      return new Response(null, {
        headers: { 'docker-content-digest': DIGEST },
      });
    }) as unknown as typeof fetch;
    expect(await resolveDigest('redis:8', open)).toBe(DIGEST);
    expect(await resolveDigest('rancher/klipper-lb:v0.4.13', open)).toBe(
      DIGEST,
    );
    expect(urls).toEqual([
      'https://registry-1.docker.io/v2/library/redis/manifests/8',
      'https://registry-1.docker.io/v2/rancher/klipper-lb/manifests/v0.4.13',
    ]);
    expect(await resolveDigest('redis', open)).toBeNull();
  });

  it('gives up on a tag the registry does not answer for', async () => {
    const missing = (async () =>
      new Response(null, { status: 404 })) as unknown as typeof fetch;
    expect(
      await resolveDigest('ghcr.io/flui-cloud/core:nope', missing),
    ).toBeNull();
  });

  it('reads the images a K3s release lists', () => {
    expect(
      k3sImageRefs(
        'docker.io/rancher/mirrored-coredns-coredns:1.13.1\n\ndocker.io/rancher/mirrored-library-traefik:3.6.2\n',
      ),
    ).toEqual([
      'docker.io/rancher/mirrored-coredns-coredns:1.13.1',
      'docker.io/rancher/mirrored-library-traefik:3.6.2',
    ]);
  });
});
