jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ForbiddenException } from '@nestjs/common';
import { CatalogController } from './catalog.controller';
import { ClusterCapacityError } from '../utils/cluster-capacity.error';

/**
 * A guest learns that an install does not fit their trial before it starts, in
 * the trial's terms, and never reads the size of the machines under it.
 */
describe('a guest installing what the trial cannot hold', () => {
  const definition = { slug: 'code-server', name: 'code-server' };
  const build = (isSandbox: boolean) => {
    const installer = {
      preflight: jest.fn(async () => undefined),
      install: jest.fn(async () => ({ install: { id: 'i1' } })),
      previewCapacity: jest.fn(async () => ({ canDeploy: true })),
    };
    const trialFit = {
      assertFits: jest.fn(async () => {
        throw new ForbiddenException({
          code: 'SANDBOX_DOES_NOT_FIT',
          message: 'code-server needs a 10 GiB volume',
        });
      }),
      preview: jest.fn(async () => ({ canDeploy: false })),
    };
    const access = {
      assertCanCreate: jest.fn(async () => ({ isSandbox })),
      isSandboxGuest: jest.fn(async () => isSandbox),
    };
    const controller = new CatalogController(
      { findPublishedBySlug: jest.fn(async () => definition) } as never,
      installer as never,
      {} as never,
      {} as never,
      {} as never,
      access as never,
      {} as never,
      undefined,
      undefined,
      trialFit as never,
    );
    jest
      .spyOn(controller as never, 'assertMayReuse' as never)
      .mockImplementation((async () => undefined) as never);
    jest
      .spyOn(controller as never, 'assertMayUseIdentity' as never)
      .mockImplementation((async () => undefined) as never);
    jest
      .spyOn(controller as never, 'toResponse' as never)
      .mockImplementation((() => ({})) as never);
    return { controller, installer, trialFit };
  };
  const req = { user: { userId: 'g1', email: 'g1@example.com' } } as never;
  const body = () => ({ clusterId: 'c1' }) as never;

  it('refuses a guest before anything is created', async () => {
    const { controller, installer } = build(true);
    await expect(
      controller.install('code-server', body(), req),
    ).rejects.toMatchObject({ response: { code: 'SANDBOX_DOES_NOT_FIT' } });
    expect(installer.install).not.toHaveBeenCalled();
  });

  it('never asks the trial of somebody who is not a guest', async () => {
    const { controller, installer, trialFit } = build(false);
    await controller.install('code-server', body(), req);
    expect(trialFit.assertFits).not.toHaveBeenCalled();
    expect(installer.install).toHaveBeenCalled();
  });

  it('tells a guest the trial is full instead of how big the cluster is', async () => {
    const { controller, installer, trialFit } = build(true);
    trialFit.assertFits.mockResolvedValue(undefined as never);
    installer.install.mockRejectedValue(
      new ClusterCapacityError(
        'Not enough capacity on the cluster to install umami: only 300m CPU are free',
        'umami',
      ),
    );
    const refused = controller.install('umami', body(), req);
    await expect(refused).rejects.toMatchObject({
      status: 503,
      response: {
        code: 'SANDBOX_TRIAL_FULL',
        message: expect.not.stringContaining('CPU'),
      },
    });
  });

  it('answers the wizard of a guest from their space', async () => {
    const { controller, trialFit } = build(true);
    await expect(
      controller.capacityPreview('code-server', body(), req),
    ).resolves.toEqual({ canDeploy: false });
    expect(trialFit.preview).toHaveBeenCalled();
  });

  it('answers anybody else from the cluster, as before', async () => {
    const { controller, trialFit } = build(false);
    await expect(
      controller.capacityPreview('code-server', body(), req),
    ).resolves.toEqual({ canDeploy: true });
    expect(trialFit.preview).not.toHaveBeenCalled();
  });
});
