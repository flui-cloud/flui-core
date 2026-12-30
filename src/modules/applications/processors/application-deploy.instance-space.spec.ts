jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { InstanceRuntime } from '../utils/runtime-rules';
import { ApplicationDeployProcessor } from './application-deploy.processor';

const operationStatus: { error?: string } = {};

function harness(ensure: () => Promise<InstanceRuntime | null>) {
  const app = {
    id: 'app-1',
    name: 'web',
    slug: 'web-abc123',
    clusterId: 'c1',
    stackInstanceId: 'inst-a',
    k8sNamespace: 'i-shop-abc123',
    status: ApplicationStatus.UPDATING,
    desiredImageGeneration: 1,
    sourceType: ApplicationSourceType.DOCKER_IMAGE,
    sourceConfig: { type: 'docker_image', imageRef: 'nginx:1' },
    env: [],
  };
  const generateForDockerImage = jest.fn((_app: object) => []);
  const applyManifests = jest.fn();
  const ensureSpace = jest.fn(ensure);
  const proc = Object.create(ApplicationDeployProcessor.prototype);
  Object.assign(proc, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    applicationsRepository: {
      findById: async () => ({ ...app }),
      findNamespaceNeighbours: async () => [],
      isBeingDeleted: async () => false,
      updateUnlessDeleting: async () => true,
      update: jest.fn(),
      updateStatus: jest.fn(),
    },
    teardown: { clearLate: jest.fn() },
    applyManifests,
    applyPooler: jest.fn(),
    refreshPooler: jest.fn(),
    removeDroppedAutoscalers: jest.fn(),
    waitForAllReady: async () => false,
    ensureInternalEndpoint: jest.fn(),
    queueClusterProtection: jest.fn(),
    assertAttachedServicesReady: jest.fn(),
    ensureDedicatedPlacement: async (a: object) => a,
    buildResourceHashes: () => ({}),
    tenants: { findOne: async () => null },
    clusterRepository: {
      manager: { findOne: async () => null },
      findOne: async () => ({ id: 'c1', kubeconfigEncrypted: 'kc' }),
    },
    encryptionService: { decrypt: (v: string) => v },
    workloadNamespace: { ensure: ensureSpace },
    manifestGenerator: { generateForDockerImage },
    appResourcesRepository: { deleteByApplicationId: jest.fn() },
    appRevisionsRepository: {
      getNextRevisionNumber: async () => 1,
      createAuditEvent: async () => ({ id: 'rev-1' }),
    },
    applicationSourceDeployService: { ensurePublicEndpoint: jest.fn() },
    reconciliationService: { reconcileOne: jest.fn() },
    eventsGateway: {
      emitOperationProgress: jest.fn(),
      emitOperationCompleted: jest.fn(),
      emitOperationFailed: jest.fn(),
    },
    updateOperation: async (
      _id: string,
      _s: string,
      _p,
      _st,
      error?: string,
    ) => {
      operationStatus.error = error;
    },
  });
  const run = () =>
    proc.handleDeploy({
      attemptsMade: 0,
      opts: { attempts: 1 },
      data: {
        operationId: 'op-1',
        applicationId: 'app-1',
        deployType: 'initial',
        generation: 1,
      },
    });
  return { run, ensureSpace, generateForDockerImage, applyManifests };
}

describe('a deploy into a temporary instance', () => {
  it('is rendered with what the space says about how it runs', async () => {
    const runtime = { untrusted: false };
    const t = harness(async () => runtime);
    await t.run();
    expect((t.ensureSpace.mock.calls[0] as unknown[]).at(-1)).toBe('inst-a');
    expect(t.generateForDockerImage.mock.calls[0][0]).toMatchObject({
      securityContext: { instance: runtime },
    });
  });

  it('starts nothing when the space is not closed', async () => {
    const t = harness(async () => {
      throw new Error('the space is not ready');
    });
    await t.run().catch(() => undefined);
    expect(t.generateForDockerImage).not.toHaveBeenCalled();
    expect(t.applyManifests).not.toHaveBeenCalled();
    expect(operationStatus.error).toContain('not ready');
  });
});
