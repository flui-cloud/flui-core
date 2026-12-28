jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { originalStopped } from '../../stacks/stack-errors';
import { ApplicationBuildWatcherService } from './application-build-watcher.service';

const APP_ID = '11111111-1111-4111-8111-111111111111';
const NEWEST = `api.example.test/apps/${APP_ID}:bbbbbbb`;
const MANIFEST = { metadata: { name: 'shop' } };
const OLDER = `api.example.test/apps/${APP_ID}:aaaaaaa`;

function setup(timesNewestWasDeployed: number, userId: string | null = 'u1') {
  const triggerDeployWithImage = jest.fn().mockResolvedValue(undefined);
  const readManifestAtCommit = jest.fn().mockResolvedValue(MANIFEST);
  const applyManifest = jest.fn().mockResolvedValue(undefined);
  const images = {
    recordImage: jest.fn().mockResolvedValue(undefined),
    digestOfTag: jest.fn().mockResolvedValue(null),
  };
  const getLatestWorkflowRun = jest.fn().mockResolvedValue({
    runId: 'run-2',
    status: 'completed',
    conclusion: 'success',
    headSha: 'b'.repeat(40),
  });
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue({
      externalRunId: 'run-2',
      commitSha: 'b'.repeat(40),
    }),
    getCount: jest.fn().mockResolvedValue(timesNewestWasDeployed),
  };
  const app = {
    id: APP_ID,
    name: 'shop',
    slug: 'shop',
    userId: userId as string | null,
    status: 'running',
    deployOnPush: true,
    lastDeployedAt: new Date(),
    imageRef: OLDER,
    imageRegistryHost: 'api.example.test',
    sourceConfig: { type: 'git_build', repositoryId: 'r1', branch: 'main' },
  };
  const watcher = new (ApplicationBuildWatcherService as unknown as new (
    ...args: unknown[]
  ) => ApplicationBuildWatcherService)(
    {
      findById: async () => ({ ...app }),
      withAppTurn: (_id: string, work: () => unknown) => work(),
    },
    {
      findOwnedById: jest.fn().mockResolvedValue({
        owner: 'acme',
        userId: 'cli-bootstrap',
        repositoryName: 'shop',
        defaultBranch: 'main',
      }),
    },
    {
      getLatestWorkflowRun,
    },
    { triggerDeployWithImage },
    { emitBuildCompleted: jest.fn() },
    images,
    { createQueryBuilder: () => qb },
    {
      createQueryBuilder: () => qb,
      findOne: jest.fn().mockResolvedValue(null),
      create: (row: object) => row,
      save: jest.fn().mockResolvedValue({ id: 'b2' }),
      update: jest.fn().mockResolvedValue(undefined),
    },
    { readManifestAtCommit, applyManifest },
  );
  const discover = () =>
    (
      watcher as unknown as {
        discoverAndReconcileLiveBuild: (a: object) => Promise<void>;
      }
    ).discoverAndReconcileLiveBuild(app);
  return {
    discover,
    triggerDeployWithImage,
    readManifestAtCommit,
    applyManifest,
    getLatestWorkflowRun,
  };
}

describe('following the branch', () => {
  it('rolls out a build of the branch that was never rolled out', async () => {
    const { discover, triggerDeployWithImage } = setup(0);
    await discover();
    expect(triggerDeployWithImage).toHaveBeenCalledWith(
      APP_ID,
      NEWEST,
      'u1',
      expect.anything(),
    );
  });

  it('rolls it out once the application is back, when it was stopped for a copy of its data', async () => {
    const { discover, triggerDeployWithImage } = setup(0);
    const held = originalStopped(new Date().toISOString());
    triggerDeployWithImage.mockRejectedValueOnce(held);
    await expect(discover()).rejects.toBe(held);
    await discover();
    expect(triggerDeployWithImage).toHaveBeenCalledTimes(2);
    expect(triggerDeployWithImage.mock.calls[1][1]).toBe(NEWEST);
  });

  it('reads flui.yaml at the built commit before rolling it out, as a push notification does', async () => {
    const {
      discover,
      triggerDeployWithImage,
      readManifestAtCommit,
      applyManifest,
    } = setup(0);
    await discover();
    expect(readManifestAtCommit).toHaveBeenCalledWith(
      APP_ID,
      'b'.repeat(40),
      'main',
    );
    expect(applyManifest).toHaveBeenCalledWith(
      APP_ID,
      'b'.repeat(40),
      MANIFEST,
    );
    expect(applyManifest.mock.invocationCallOrder[0]).toBeLessThan(
      triggerDeployWithImage.mock.invocationCallOrder[0],
    );
  });

  it('follows it for an application nobody owns, as whoever connected the repository', async () => {
    const { discover, triggerDeployWithImage, getLatestWorkflowRun } = setup(
      0,
      null,
    );
    await discover();
    expect(getLatestWorkflowRun.mock.calls[0][0]).toBe('cli-bootstrap');
    expect(triggerDeployWithImage).toHaveBeenCalledTimes(1);
  });

  it('leaves a version deployed by hand alone once the newest build has been rolled out', async () => {
    const { discover, triggerDeployWithImage } = setup(1);
    await discover();
    expect(triggerDeployWithImage).not.toHaveBeenCalled();
  });
});
