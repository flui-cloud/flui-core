jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ApplicationBuildWatcherService } from './application-build-watcher.service';

const APP_ID = '11111111-1111-4111-8111-111111111111';
const NEWEST = `api.example.test/apps/${APP_ID}:bbbbbbb`;
const OLDER = `api.example.test/apps/${APP_ID}:aaaaaaa`;

function setup(timesNewestWasDeployed: number) {
  const triggerDeployWithImage = jest.fn().mockResolvedValue(undefined);
  const reapplyManifestAtCommit = jest.fn().mockResolvedValue(undefined);
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue({
      externalRunId: 'run-2',
      commitSha: 'b'.repeat(40),
    }),
    getCount: jest.fn().mockResolvedValue(timesNewestWasDeployed),
  };
  const watcher = new (ApplicationBuildWatcherService as unknown as new (
    ...args: unknown[]
  ) => ApplicationBuildWatcherService)(
    {},
    {
      findOwnedById: jest.fn().mockResolvedValue({
        owner: 'acme',
        repositoryName: 'shop',
        defaultBranch: 'main',
      }),
    },
    {
      getLatestWorkflowRun: jest.fn().mockResolvedValue({
        runId: 'run-2',
        status: 'completed',
        conclusion: 'success',
        headSha: 'b'.repeat(40),
      }),
    },
    { triggerDeployWithImage },
    { emitBuildCompleted: jest.fn() },
    { recordImage: jest.fn().mockResolvedValue(undefined) },
    { createQueryBuilder: () => qb },
    {
      createQueryBuilder: () => qb,
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
    },
    { reapplyManifestAtCommit },
  );
  const app = {
    id: APP_ID,
    name: 'shop',
    slug: 'shop',
    userId: 'u1',
    imageRef: OLDER,
    imageRegistryHost: 'api.example.test',
    sourceConfig: { type: 'git_build', repositoryId: 'r1', branch: 'main' },
  };
  const discover = () =>
    (
      watcher as unknown as {
        discoverAndReconcileLiveBuild: (a: object) => Promise<void>;
      }
    ).discoverAndReconcileLiveBuild(app);
  return { discover, triggerDeployWithImage, reapplyManifestAtCommit };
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

  it('reads flui.yaml at the built commit before rolling it out, as a push notification does', async () => {
    const { discover, triggerDeployWithImage, reapplyManifestAtCommit } =
      setup(0);
    await discover();
    expect(reapplyManifestAtCommit).toHaveBeenCalledWith(
      APP_ID,
      'b'.repeat(40),
      'main',
    );
    expect(reapplyManifestAtCommit.mock.invocationCallOrder[0]).toBeLessThan(
      triggerDeployWithImage.mock.invocationCallOrder[0],
    );
  });

  it('leaves a version deployed by hand alone once the newest build has been rolled out', async () => {
    const { discover, triggerDeployWithImage } = setup(1);
    await discover();
    expect(triggerDeployWithImage).not.toHaveBeenCalled();
  });
});
