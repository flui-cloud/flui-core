jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ownsRepository } from '../../repositories/repositories/repositories.repository';
import { codeOf } from '../../stacks/testing/stack-world';
import { ApplicationSourceDeployService } from './application-source-deploy.service';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const PLACE = { stackInstanceId: 'i1', componentName: 'api' };
const YAML = `
apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
build:
  strategy: dockerfile
deploy:
  port: 3000
`;

const link = (id: string, userId: string, name = 'acme/api') => ({
  id,
  userId,
  repositoryFullName: name,
  cloneUrl: `https://github.com/${name}.git`,
});

/** Alice's component of an instance, built from the connection `alice-1`. */
function world(links: Array<ReturnType<typeof link>>, app: object = {}) {
  const row = {
    id: 'app-1',
    slug: 'api-k3x9q2',
    name: 'api',
    clusterId: 'c1',
    projectId: 'p1',
    userId: ALICE,
    metadata: {},
    env: [],
    ...PLACE,
    sourceConfig: {
      type: 'git_build',
      repositoryId: 'alice-1',
      branch: 'main',
      gitUrl: 'https://github.com/acme/api.git',
    },
    ...app,
  };
  const patches: Array<{ sourceConfig: { repositoryId: string } }> = [];
  const create = jest.fn();
  const by = (id: string) => links.find((l) => l.id === id) ?? null;
  const service = new (ApplicationSourceDeployService as unknown as new (
    ...args: unknown[]
  ) => ApplicationSourceDeployService)(
    {
      findByClusterId: async () => [row],
      findById: async () => row,
      update: async (_id: string, patch: (typeof patches)[0]) =>
        void patches.push(patch),
    },
    {
      findById: async (id: string) => by(id),
      findOwnedById: async (id: string, userId: string) => {
        const found = by(id);
        return found && ownsRepository(found, userId) ? found : null;
      },
      findByUserIdAndFullName: async (userId: string, name: string) =>
        links.find(
          (l) => l.userId === userId && l.repositoryFullName === name,
        ) ?? null,
    },
    { getStatus: async () => ({ connected: true }) },
    { isEnabled: async () => false },
    { getGhcrPatStatus: async () => ({ configured: true, status: 'VALID' }) },
    undefined,
    undefined,
    { create },
  );
  const deploy = async (
    userId: string,
    repoFullName = 'acme/api',
    opts: object = {},
  ) => {
    const { app: found, repositoryId } =
      await service.prepareApplicationFromYaml(
        userId,
        { clusterId: 'c1', repoFullName, branch: 'main', yaml: YAML } as never,
        'x@acme.com',
        { place: PLACE, ...opts },
      );
    expect(create).not.toHaveBeenCalled();
    expect(patches[0].sourceConfig.repositoryId).toBe(repositoryId);
    return [found.id, repositoryId];
  };
  return { deploy, patches, create };
}

describe('updating a component of a temporary instance', () => {
  it('works for somebody else with the same repository, through the connection it has', async () => {
    const { deploy } = world([link('alice-1', ALICE), link('bob-1', BOB)]);
    await expect(deploy(BOB)).resolves.toEqual(['app-1', 'alice-1']);
  });

  it('follows its owner to the connection made again', async () => {
    const links = [link('alice-2', ALICE), link('bob-1', BOB)];
    await expect(world(links).deploy(ALICE)).resolves.toEqual([
      'app-1',
      'alice-2',
    ]);
    await expect(world(links).deploy(BOB)).resolves.toEqual([
      'app-1',
      'alice-2',
    ]);
  });

  it('refuses a connection its builds could not use, before writing anything', async () => {
    const { deploy, patches } = world([link('bob-1', BOB)]);
    expect(await codeOf(deploy(BOB))).toBe(
      'STACK_INSTANCE_REPOSITORY_DISCONNECTED',
    );
    expect(patches).toEqual([]);
  });

  it.each([
    ['still connected', [link('alice-1', ALICE)]],
    ['connected no more', []],
  ])(
    'refuses another repository, the first one %s',
    async (_what, connected) => {
      const { deploy, patches } = world([
        ...connected,
        link('other', ALICE, 'acme/other'),
      ]);
      expect(await codeOf(deploy(ALICE, 'acme/other'))).toBe(
        'STACK_INSTANCE_OTHER_REPOSITORY',
      );
      expect(patches).toEqual([]);
    },
  );

  it('refuses a component that is not built from a repository', async () => {
    const { deploy } = world([link('alice-1', ALICE)], {
      sourceConfig: { type: 'docker_image', imageRef: 'nginx' },
    });
    expect(await codeOf(deploy(ALICE))).toBe('STACK_INSTANCE_OTHER_REPOSITORY');
  });

  it('asks whether the caller may touch the component before saying anything of it', async () => {
    const { deploy } = world([link('other', BOB, 'acme/other')]);
    await expect(
      deploy(BOB, 'acme/other', {
        authorize: async (app: { id: string }) => {
          throw new Error(`refused on ${app.id}`);
        },
      }),
    ).rejects.toThrow('refused on app-1');
  });
});
