jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { ApplicationsController } from './applications.controller';

describe('reading one application with refresh', () => {
  const build = (over: Record<string, unknown> = {}) => {
    const controller = Object.create(
      ApplicationsController.prototype,
    ) as ApplicationsController;
    Object.assign(controller, {
      logger: { warn: jest.fn() },
      applicationService: {
        findById: jest.fn().mockResolvedValue({ id: 'a', status: 'running' }),
        toResponseDtoWithOperation: jest
          .fn()
          .mockResolvedValue({ id: 'a', status: 'running' }),
      },
      reconciliationService: {
        reconcileOne: jest.fn().mockRejectedValue(new Error('unreachable')),
      },
      applicationAccess: { summarise: jest.fn().mockResolvedValue(new Map()) },
      ...over,
    });
    return controller;
  };
  const req = { user: { userId: 'u1' } } as never;

  it('returns what was last known when its cluster cannot be read', async () => {
    await expect(build().findById('a', req, 'true')).resolves.toMatchObject({
      id: 'a',
      status: 'running',
    });
  });

  it('says it is not there, instead of failing, when it was removed', async () => {
    const applicationService = {
      findById: jest.fn().mockRejectedValue(new NotFoundException()),
    };
    await expect(
      build({ applicationService }).findById('a', req, 'true'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
