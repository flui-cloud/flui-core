jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationDeployProcessor } from './application-deploy.processor';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

type Moment = 'before' | 'applying' | 'waiting' | 'address' | 'never';

/** A deploy during which somebody deletes the application at the given moment. */
function harness(deletedAt: Moment) {
  const app: Record<string, any> = {
    id: 'app-1',
    name: 'shop',
    slug: 'shop',
    clusterId: 'c1',
    k8sNamespace: 'p-web',
    status:
      deletedAt === 'before'
        ? ApplicationStatus.DELETING
        : ApplicationStatus.UPDATING,
    desiredImageGeneration: deletedAt === 'before' ? 2 : 1,
    sourceType: ApplicationSourceType.DOCKER_IMAGE,
    sourceConfig: { type: 'docker_image', imageRef: 'nginx:1' },
    env: [],
  };
  const reaches = (moment: Moment) => async () => {
    if (moment === deletedAt) app.status = ApplicationStatus.DELETING;
  };
  const operation: Record<string, any> = {};
  const deleting = () => app.status === ApplicationStatus.DELETING;
  const applicationsRepository = {
    findById: jest.fn(async () => ({ ...app })),
    findNamespaceNeighbours: jest.fn(async () => []),
    isBeingDeleted: jest.fn(async () => deleting()),
    updateUnlessDeleting: jest.fn(async (_id: string, data: object) => {
      if (deleting()) return false;
      Object.assign(app, data);
      return true;
    }),
    update: jest.fn(async (_id: string, data: object) => {
      Object.assign(app, data);
    }),
    updateStatus: jest.fn(async (_id: string, status: ApplicationStatus) => {
      if (!deleting()) app.status = status;
    }),
  };
  const applyManifests = jest.fn(reaches('applying'));
  const ensurePublicEndpoint = jest.fn(reaches('address'));
  const teardown = { clearLate: jest.fn() };
  const ensureInternalEndpoint = jest.fn();
  const proc = Object.create(ApplicationDeployProcessor.prototype);
  Object.assign(proc, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    applicationsRepository,
    teardown,
    applyManifests,
    applyPooler: jest.fn(),
    refreshPooler: jest.fn(),
    removeDroppedAutoscalers: jest.fn(),
    waitForAllReady: jest.fn(async () => {
      await reaches('waiting')();
      return false;
    }),
    ensureInternalEndpoint,
    queueClusterProtection: jest.fn(),
    assertAttachedServicesReady: jest.fn(),
    ensureDedicatedPlacement: jest.fn(async (a: object) => a),
    buildResourceHashes: () => ({}),
    tenants: { findOne: jest.fn(async () => null) },
    clusterRepository: {
      findOne: jest.fn(async () => ({ id: 'c1', kubeconfigEncrypted: 'kc' })),
    },
    encryptionService: { decrypt: (v: string) => v },
    workloadNamespace: { ensure: jest.fn() },
    manifestGenerator: { generateForDockerImage: () => [] },
    appResourcesRepository: { deleteByApplicationId: jest.fn() },
    appRevisionsRepository: {
      createRelease: async () => ({ id: 'rev-1', revisionNumber: 1 }),
    },
    applicationSourceDeployService: { ensurePublicEndpoint },
    reconciliationService: { reconcileOne: jest.fn() },
    eventsGateway: {
      emitOperationProgress: jest.fn(),
      emitOperationCompleted: jest.fn(),
      emitOperationFailed: jest.fn(),
    },
    updateOperation: jest.fn(
      async (_id: string, status: string, _p, _s, error?: string) => {
        operation.status = status;
        operation.error = error;
      },
    ),
  });
  const run = () =>
    proc.handleDeploy({
      attemptsMade: 0,
      data: {
        operationId: 'op-1',
        applicationId: 'app-1',
        deployType: 'initial',
        imageRef: 'nginx:1',
        generation: 1,
      },
    });
  return {
    run,
    app,
    operation,
    teardown,
    applyManifests,
    ensurePublicEndpoint,
    ensureInternalEndpoint,
  };
}

describe('an application deleted while a deploy of it is under way', () => {
  it('is not deployed when the deletion came first', async () => {
    const t = harness('before');
    await t.run();
    expect(t.applyManifests).not.toHaveBeenCalled();
    expect(t.operation.status).toBe(OperationStatus.FAILED);
    expect(t.operation.error).toMatch(/deleted/);
    expect(t.app.status).toBe(ApplicationStatus.DELETING);
    expect(t.teardown.clearLate).not.toHaveBeenCalled();
  });

  it.each(['applying', 'waiting', 'address'] as const)(
    'stays deleted, with nothing left running, when it comes while %s',
    async (moment) => {
      const t = harness(moment);
      await t.run();
      expect(t.app.status).toBe(ApplicationStatus.DELETING);
      expect(t.operation.status).toBe(OperationStatus.FAILED);
      expect(t.operation.error).toMatch(/deleted/);
      expect(t.teardown.clearLate).toHaveBeenCalledTimes(1);
      expect(t.ensureInternalEndpoint).not.toHaveBeenCalled();
      if (moment !== 'address') {
        expect(t.ensurePublicEndpoint).not.toHaveBeenCalled();
      }
    },
  );

  it('changes nothing for a deploy nobody interrupts', async () => {
    const t = harness('never');
    await t.run();
    expect(t.app.status).toBe(ApplicationStatus.RUNNING);
    expect(t.operation.status).toBe(OperationStatus.COMPLETED);
    expect(t.teardown.clearLate).not.toHaveBeenCalled();
  });
});
