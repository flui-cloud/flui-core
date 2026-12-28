jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationDeployProcessor } from './application-deploy.processor';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { RevisionRecordService } from '../services/revision-record.service';

const TAG = 'ghcr.io/acme/shop:latest';
const FIRST = `sha256:${'1'.repeat(64)}`;
const SECOND = `sha256:${'2'.repeat(64)}`;

/** A cluster that pulls whatever the tag means when it is asked to run it. */
function harness() {
  const registry = { latest: FIRST };
  const app: Record<string, any> = {
    id: 'app-1',
    name: 'shop',
    slug: 'shop',
    clusterId: 'c1',
    k8sNamespace: 'p-web',
    status: ApplicationStatus.UPDATING,
    desiredImageGeneration: 1,
    sourceType: ApplicationSourceType.DOCKER_IMAGE,
    sourceConfig: { type: 'docker_image', imageRef: TAG },
    env: [{ name: 'A', value: '1' }],
  };
  const revisions: Record<string, any>[] = [];
  const running = { image: '', imageID: '' };
  const kubernetes = {
    listPodsByLabel: async () => [
      {
        metadata: {},
        spec: { containers: [{ name: 'shop', image: running.image }] },
        status: {
          phase: 'Running',
          containerStatuses: [{ name: 'shop', imageID: running.imageID }],
        },
      },
    ],
  };
  const appRevisionsRepository = {
    createRelease: async (data: object) => {
      const saved = {
        ...data,
        id: `rev-${revisions.length + 1}`,
        revisionNumber: revisions.length + 1,
      };
      revisions.push(saved);
      return saved;
    },
    findByApplicationIdAndRevisionNumber: async (_id: string, n: number) =>
      revisions[n - 1],
  };
  const applicationsRepository = {
    findById: async () => ({ ...app }),
    findNamespaceNeighbours: async () => [],
    isBeingDeleted: async () => false,
    updateUnlessDeleting: async (_id: string, data: object) =>
      !!Object.assign(app, data),
    update: async (_id: string, data: object) => {
      Object.assign(app, data);
    },
    updateStatus: jest.fn(),
  };
  const encryptionService = {
    decrypt: (v: string) => v,
    encrypt: (v: string) => v,
  };
  const proc = Object.create(ApplicationDeployProcessor.prototype);
  Object.assign(proc, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    applicationsRepository,
    appRevisionsRepository,
    encryptionService,
    revisionRecord: new RevisionRecordService(
      {} as never,
      { findOne: async () => null } as never,
      {} as never,
      appRevisionsRepository as never,
      kubernetes as never,
      encryptionService as never,
      {} as never,
    ),
    applyManifests: jest.fn(),
    applyPooler: jest.fn(),
    refreshPooler: jest.fn(),
    removeDroppedAutoscalers: jest.fn(),
    waitForAllReady: async () => false,
    ensureInternalEndpoint: jest.fn(),
    queueClusterProtection: jest.fn(),
    assertAttachedServicesReady: jest.fn(),
    ensureDedicatedPlacement: async (a: object) => a,
    runPreDeploySnapshotHook: jest.fn(),
    buildResourceHashes: () => ({}),
    tenants: { findOne: async () => null },
    clusterRepository: {
      findOne: async () => ({ id: 'c1', kubeconfigEncrypted: 'kc' }),
    },
    workloadNamespace: { ensure: jest.fn() },
    manifestGenerator: {
      generateForDockerImage: (
        a: { sourceConfig: { imageRef: string } },
        _secret: unknown,
        override?: string,
      ) => {
        const image = override ?? a.sourceConfig.imageRef;
        running.image = image;
        running.imageID = `ghcr.io/acme/shop@${image.split('@')[1] ?? registry.latest}`;
        return [];
      },
    },
    appResourcesRepository: { deleteByApplicationId: jest.fn() },
    applicationSourceDeployService: { ensurePublicEndpoint: jest.fn() },
    reconciliationService: { reconcileOne: jest.fn() },
    eventsGateway: {
      emitOperationProgress: jest.fn(),
      emitOperationCompleted: jest.fn(),
      emitOperationFailed: jest.fn(),
    },
    updateOperation: jest.fn(),
  });
  const run = (data: object) =>
    proc.handleDeploy({
      attemptsMade: 0,
      data: { operationId: 'op', applicationId: 'app-1', ...data },
    });
  const backUp = proc.runPreDeploySnapshotHook as jest.Mock;
  return { run, app, revisions, registry, running, backUp };
}

describe('a version promoted from another application', () => {
  it('is remembered by the revision, and by the one a rollback to it makes', async () => {
    const t = harness();
    const promotedFrom = {
      applicationId: 'app-0',
      revisionNumber: 7,
      commitSha: 'c'.repeat(40),
      digest: FIRST,
      buildValues: 'none',
    };
    const imageRef = `${TAG}@${FIRST}`;
    await t.run({ deployType: 'update', imageRef, promotedFrom });
    t.registry.latest = SECOND;
    await t.run({ deployType: 'update', imageRef: TAG });
    await t.run({ deployType: 'rollback', rollbackRevisionNumber: 1 });
    const [promoted, own, back] = t.revisions;
    expect(promoted).toMatchObject({
      imageDigest: FIRST,
      commitSha: promotedFrom.commitSha,
      changeMetadata: { promotedFrom },
    });
    expect(promoted).not.toHaveProperty('promotedFrom');
    expect(own.changeMetadata).not.toHaveProperty('promotedFrom');
    expect(back).toMatchObject({
      imageDigest: FIRST,
      commitSha: promotedFrom.commitSha,
      changeMetadata: { promotedFrom, rollbackFromRevision: 1 },
    });
  });
});

describe('a tag that moves between two deploys', () => {
  it('leaves two revisions with two digests, and a rollback returns to the first content', async () => {
    const t = harness();
    await t.run({ deployType: 'initial', imageRef: TAG });
    t.registry.latest = SECOND;
    await t.run({ deployType: 'update', imageRef: TAG });

    expect(t.revisions.map((r) => r.imageRef)).toEqual([TAG, TAG]);
    expect(t.revisions.map((r) => r.imageDigest)).toEqual([FIRST, SECOND]);

    await t.run({ deployType: 'rollback', rollbackRevisionNumber: 1 });
    expect(t.running.image).toBe(`${TAG}@${FIRST}`);
    expect(t.revisions[2]).toMatchObject({
      imageRef: `${TAG}@${FIRST}`,
      imageDigest: FIRST,
    });
    expect(t.app.imageRef).toBe(`${TAG}@${FIRST}`);
  });

  it('is followed as before by a rollback to a version whose content is not known', async () => {
    const t = harness();
    await t.run({ deployType: 'initial', imageRef: TAG });
    t.revisions[0].imageDigest = null;
    t.registry.latest = SECOND;
    await t.run({ deployType: 'rollback', rollbackRevisionNumber: 1 });
    expect(t.running.image).toBe(TAG);
    expect(t.revisions[1].imageDigest).toBe(SECOND);
  });
});

describe('the backup before a deploy', () => {
  it('is not asked for by what makes a copy, whose data is not one to keep yet', async () => {
    const t = harness();
    const update = { deployType: 'update', imageRef: TAG };
    await t.run({ ...update, byCopy: true });
    expect(t.revisions).toHaveLength(1);
    expect(t.backUp).not.toHaveBeenCalled();
    await t.run(update);
    expect(t.backUp).toHaveBeenCalledTimes(1);
  });
});
