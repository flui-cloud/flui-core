jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ConflictException } from '@nestjs/common';
import { ApplicationsController } from './applications.controller';

function patch(release: () => Promise<unknown>) {
  const app = { id: 'a1', name: 'shop', status: 'running', imageRef: 'shop:1' };
  const controller = Object.assign(
    Object.create(ApplicationsController.prototype),
    {
      logger: { warn: () => undefined },
      applicationService: {
        update: async () => app,
        toResponseDto: () => ({ id: 'a1' }),
      },
      applicationDeployService: { triggerDeployWithImage: release },
    },
  ) as ApplicationsController;
  return controller.update({ user: { userId: 'u1' } } as never, 'a1', {
    env: [{ name: 'A', value: '1' }],
  } as never);
}

describe('changing the settings of an application', () => {
  it('says nothing more when they are being applied', async () => {
    await expect(patch(async () => undefined)).resolves.toEqual({ id: 'a1' });
  });

  it('says they were saved and not applied when the release is refused', async () => {
    const answer = await patch(async () => {
      throw new ConflictException({
        code: 'NEWER_RELEASE',
        message: 'A newer release of this application was started meanwhile.',
      });
    });
    expect(answer).toMatchObject({
      id: 'a1',
      notApplied: expect.stringMatching(/saved[^]*newer release/i),
    });
  });
});
