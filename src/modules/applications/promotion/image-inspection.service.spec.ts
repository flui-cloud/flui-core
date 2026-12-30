jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jose', () => ({}));

import { ImageInspectionService } from './image-inspection.service';

const D = `sha256:${'a'.repeat(64)}`;
const app = { id: 'a1' } as never;

function setup(answers: Record<string, { status?: number; body?: object }>) {
  const asked: { url: string; authorization?: string }[] = [];
  jest.spyOn(global, 'fetch').mockImplementation((async (
    url: string,
    init: { headers: Record<string, string> },
  ) => {
    asked.push({ url, authorization: init.headers.Authorization });
    const key = Object.keys(answers).find((part) => url.includes(part));
    if (!key) throw new Error('no route to host');
    const { status = 200, body = {} } = answers[key];
    return { status, ok: status < 300, json: async () => body };
  }) as never);
  const service = new ImageInspectionService(
    {
      url: (path: string) => `http://registry/v2/${path}`,
      authorize: async () => ({ Authorization: 'Bearer own' }),
    } as never,
    { basicCredentialsFor: async () => 'dXNlcjp0b2tlbg==' } as never,
  );
  return { service, asked };
}

afterEach(() => jest.restoreAllMocks());

const token = { 'ghcr.io/token': { body: { token: 't' } } };

describe('asking a registry about one exact image', () => {
  it('asks GitHub with what the receiving application would download it with', async () => {
    const { service, asked } = setup({
      ...token,
      '/blobs/': { body: { architecture: 'amd64' } },
      '/manifests/': { body: { config: { digest: 'sha256:c' } } },
    });
    await expect(
      service.asPulledBy(app, 'ghcr.io/acme/shop/api:v1', D),
    ).resolves.toEqual({ state: 'found', architectures: ['x86'] });
    expect(asked).toEqual([
      {
        url: 'https://ghcr.io/token?service=ghcr.io&scope=repository:acme/shop/api:pull',
        authorization: 'Basic dXNlcjp0b2tlbg==',
      },
      {
        url: `https://ghcr.io/v2/acme/shop/api/manifests/${D}`,
        authorization: 'Bearer t',
      },
      {
        url: 'https://ghcr.io/v2/acme/shop/api/blobs/sha256:c',
        authorization: 'Bearer t',
      },
    ]);
  });

  it('reads every kind of server an image is made for', async () => {
    const { service } = setup({
      '/manifests/': {
        body: {
          manifests: [
            { platform: { architecture: 'amd64' } },
            { platform: { architecture: 'arm64' } },
            { platform: { architecture: 'unknown' } },
          ],
        },
      },
    });
    await expect(service.onFluiRegistry('A1', D)).resolves.toEqual({
      state: 'found',
      architectures: ['x86', 'arm'],
    });
  });

  it.each([
    ['gone', { '/manifests/': { status: 404 } }],
    ['denied', { '/manifests/': { status: 403 } }],
    ['no-answer', { '/manifests/': { status: 502 } }],
  ])('says %s', async (state, manifests) => {
    const { service } = setup({ ...token, ...manifests });
    await expect(
      service.asPulledBy(app, 'ghcr.io/acme/shop:v1', D),
    ).resolves.toEqual({ state });
  });

  it('is denied when no token is given for the package', async () => {
    const { service } = setup({ 'ghcr.io/token': { status: 403 } });
    await expect(
      service.asPulledBy(app, 'ghcr.io/acme/shop:v1', D),
    ).resolves.toEqual({ state: 'denied' });
  });

  it('asks Docker Hub without an account', async () => {
    const { service, asked } = setup({
      'auth.docker.io': { body: { token: 't' } },
      '/manifests/': { body: { manifests: [] } },
    });
    await service.asPulledBy(app, 'nginx:1.27', D);
    expect(asked[0]).toEqual({
      url: 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/nginx:pull',
      authorization: undefined,
    });
  });

  it.each(['10.0.0.5:5000/x/y:1', 'localhost/x:1', 'metadata.internal/x:1'])(
    'never calls an address that comes from an image: %s',
    async (imageRef) => {
      const { service, asked } = setup({});
      await expect(service.asPulledBy(app, imageRef, D)).resolves.toMatchObject(
        { state: 'not-asked' },
      );
      expect(asked).toEqual([]);
    },
  );
});
