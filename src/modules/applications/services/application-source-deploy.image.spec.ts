jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ApplicationSourceDeployService } from './application-source-deploy.service';

it.each([
  ['--image', { imageRef: 'shop:2' }],
  ['--no-build', { skipBuild: true }],
])('a deploy with %s names the person who ran it', async (_flag, dto) => {
  const deploy = jest.fn(async (..._args: unknown[]) => ({ id: 'op1' }));
  const service = Object.assign(
    Object.create(ApplicationSourceDeployService.prototype),
    {
      logger: { log: () => undefined },
      prepareApplicationFromYaml: async () => ({
        app: { id: 'a1', slug: 'shop', name: 'shop' },
        skipBuild: true,
        resolvedImageRef: 'shop:2',
        warnings: [],
      }),
      architectureWarnings: async () => [],
      applicationDeployService: { deploy },
    },
  ) as ApplicationSourceDeployService;
  await service.deployFromYaml('u1', dto as never, 'u1@x.test');
  expect(deploy.mock.calls[0][2]).toBe('u1');
});
