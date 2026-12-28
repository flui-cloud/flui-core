jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationDeployProcessor } from './application-deploy.processor';

describe('a rollback a newer release overtakes while it prepares', () => {
  it('does not put the older configuration over the newer one', async () => {
    const generations = [5, 6];
    const update = jest.fn();
    const updateStatus = jest.fn();
    const updateOperation = jest.fn();
    const proc = Object.create(ApplicationDeployProcessor.prototype);
    Object.assign(proc, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      eventsGateway: {
        emitOperationProgress: jest.fn(),
        emitOperationFailed: jest.fn(),
      },
      applicationsRepository: {
        findById: jest.fn(async () => ({
          id: 'a1',
          name: 'shop',
          clusterId: 'c1',
          desiredImageGeneration: generations.shift() ?? 6,
        })),
        update,
        updateStatus,
      },
      appRevisionsRepository: {
        findByApplicationIdAndRevisionNumber: jest.fn(async () => ({
          revisionNumber: 2,
          imageRef: 'shop:0',
        })),
      },
      clusterRepository: {
        findOne: jest.fn(async () => ({ kubeconfigEncrypted: 'x' })),
      },
      encryptionService: { decrypt: () => 'kc' },
      assertAttachedServicesReady: jest.fn(),
      ensureDedicatedPlacement: jest.fn(async (a: unknown) => a),
      updateOperation,
    });

    await proc.handleDeploy({
      data: {
        operationId: 'op1',
        applicationId: 'a1',
        deployType: 'rollback',
        rollbackRevisionNumber: 2,
        generation: 5,
      },
    });

    expect(update).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    expect(updateOperation).toHaveBeenLastCalledWith(
      'op1',
      'COMPLETED',
      100,
      expect.anything(),
    );
  });
});
