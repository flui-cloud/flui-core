jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ApplicationSourceDeployService } from './application-source-deploy.service';
import { DeployFromYamlDto } from '../dto/deploy-from-yaml.dto';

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

const PROJECT_NAMES: Record<string, string> = {
  'p-shop': 'Shop',
  'p-blog': 'Blog',
};

const REPOSITORY = {
  id: 'repo-1',
  userId: 'u1',
  repositoryFullName: 'acme/api',
  cloneUrl: 'https://github.com/acme/api.git',
};

const row = (id: string, projectId: string | null) => ({
  id,
  slug: id,
  name: 'api',
  clusterId: 'cluster-1',
  userId: 'u1',
  projectId,
  metadata: {},
  env: [],
  stackInstanceId: null as string | null,
  componentName: null as string | null,
  sourceConfig: { type: 'git_build', repositoryId: 'repo-1', branch: 'main' },
});

/** The project is part of what a manifest deploy means by "the same application". */
describe('deploying the same repository, branch and name into projects', () => {
  const build = (rows: Array<ReturnType<typeof row>>) => {
    const created: Array<{ projectId?: string }> = [];
    const updated: string[] = [];
    const places: unknown[] = [];
    const applicationsRepository = {
      findByClusterId: async () => rows,
      findById: async (id: string) => rows.find((r) => r.id === id) ?? null,
      findWithProject: async (ids: string[]) =>
        rows
          .filter((r) => ids.includes(r.id))
          .map((r) => ({
            ...r,
            project: r.projectId
              ? { name: PROJECT_NAMES[r.projectId] }
              : undefined,
          })),
      update: async (id: string) => void updated.push(id),
    };
    const service = new (ApplicationSourceDeployService as unknown as new (
      ...args: unknown[]
    ) => ApplicationSourceDeployService)(
      applicationsRepository,
      {
        findByUserIdAndFullName: async () => REPOSITORY,
        findById: async () => REPOSITORY,
      },
      { getStatus: async () => ({ connected: true }) },
      { isEnabled: async () => false },
      { getGhcrPatStatus: async () => ({ configured: true, status: 'VALID' }) },
      undefined,
      undefined,
      {
        create: async (
          _cluster: string,
          dto: { projectId?: string },
          _user: string,
          place?: unknown,
        ) => {
          created.push(dto);
          places.push(place);
          return { ...row('api-new', dto.projectId ?? 'p-personal') };
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { getZoneAssignment: async () => null },
      {
        getClusterEntity: async () => ({ name: 'c', status: 'ready' }),
        liveNodeFacts: async () => new Map(),
        listClusters: async () => [],
      },
      { factsFor: async () => ({ read: false, reason: 'not-found' }) },
    );
    const check = (
      over: Partial<DeployFromYamlDto> = {},
      opts?: Parameters<ApplicationSourceDeployService['deployFromYaml']>[3],
    ) =>
      service.deployFromYaml(
        'u1',
        {
          clusterId: 'cluster-1',
          repoFullName: 'acme/api',
          branch: 'main',
          yaml: YAML,
          validateOnly: true,
          ...over,
        } as DeployFromYamlDto,
        'u1@example.com',
        opts,
      );
    const deploy = (
      over: Partial<DeployFromYamlDto> = {},
      opts?: Parameters<
        ApplicationSourceDeployService['prepareApplicationFromYaml']
      >[3],
    ) =>
      service.prepareApplicationFromYaml(
        'u1',
        {
          clusterId: 'cluster-1',
          repoFullName: 'acme/api',
          branch: 'main',
          yaml: YAML,
          ...over,
        } as DeployFromYamlDto,
        'u1@example.com',
        opts,
      );
    return { deploy, check, created, updated, places };
  };

  it('creates a second application when the project named does not hold it yet', async () => {
    const { deploy, created, updated } = build([row('api-shop', 'p-shop')]);
    await deploy({ projectId: 'p-blog' });
    expect(updated).toEqual([]);
    expect(created.map((c) => c.projectId)).toEqual(['p-blog']);
  });

  it('updates the one in the project named, not the newest', async () => {
    const { deploy, created, updated } = build([
      row('api-blog', 'p-blog'),
      row('api-shop', 'p-shop'),
    ]);
    await deploy({ projectId: 'p-shop' });
    expect(updated).toEqual(['api-shop']);
    expect(created).toEqual([]);
  });

  it.each([['p-shop'], [null]])(
    'keeps updating the only one there is when no project is named (project %p)',
    async (projectId) => {
      const { deploy, created, updated } = build([row('api-1', projectId)]);
      await deploy();
      expect(updated).toEqual(['api-1']);
      expect(created).toEqual([]);
    },
  );

  it('refuses to choose between two when no project is named, and says which', async () => {
    const { deploy, created, updated } = build([
      row('api-blog', 'p-blog'),
      row('api-shop', 'p-shop'),
    ]);
    const error = await deploy({}, { readable: async (apps) => apps }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toContain('api-blog in project "Blog"');
    expect(error.message).toContain('api-shop in project "Shop"');
    expect([...created, ...updated]).toEqual([]);
  });

  it('refuses to choose between two of the same project, and does what the refusal says', async () => {
    const { deploy, check, created, updated } = build([
      row('api-copy', 'p-shop'),
      row('api-1', 'p-shop'),
    ]);
    const gate = { readable: async (apps: never[]) => apps };
    for (const attempt of [
      deploy({}, gate),
      deploy({ projectId: 'p-shop' }, gate),
      check({}, gate),
    ]) {
      const error = await attempt.catch((e) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('flui deploy --name api-copy');
    }
    expect([...created, ...updated]).toEqual([]);
    await deploy({ overrides: { name: 'api-1' } }, gate);
    expect(updated).toEqual(['api-1']);
    expect(created).toEqual([]);
  });

  describe('and into a temporary instance', () => {
    const place = { stackInstanceId: 'i1', componentName: 'api' };
    const copy = { ...row('api-copy', 'p-shop'), ...place };

    it('makes its own application beside the one of the project', async () => {
      const { deploy, places, updated } = build([row('api-1', 'p-shop')]);
      await deploy({}, { place });
      expect(updated).toEqual([]);
      expect(places).toEqual([place]);
    });

    it('updates its own, whatever the order they are listed in', async () => {
      const { deploy, created, updated } = build([
        row('api-1', 'p-shop'),
        copy,
      ]);
      await deploy({}, { place });
      expect(updated).toEqual(['api-copy']);
      expect(created).toEqual([]);
    });

    it.each([[undefined], ['p-shop']])(
      'is never touched by a normal deploy (project %p)',
      async (projectId) => {
        const alone = build([copy]);
        await alone.deploy({ projectId });
        expect(alone.updated).toEqual([]);
        expect(alone.places).toEqual([undefined]);

        const beside = build([copy, row('api-1', 'p-shop')]);
        await beside.deploy({ projectId });
        expect(beside.updated).toEqual(['api-1']);
        expect(beside.created).toEqual([]);
      },
    );

    it('is never reused by an attempt outside it, nor the other way round', async () => {
      const normal = build([copy]);
      await normal.deploy(
        { branch: 'flui/deploy-1' },
        { adoptApplicationId: 'api-copy' },
      );
      expect(normal.updated).toEqual([]);

      const forInstance = build([row('api-left', 'p-shop')]);
      await forInstance.deploy({}, { adoptApplicationId: 'api-left', place });
      expect(forInstance.updated).toEqual([]);
      expect(forInstance.places).toEqual([place]);
    });
  });

  it('says so when the manifest is only being checked', async () => {
    const { check } = build([
      row('api-blog', 'p-blog'),
      row('api-shop', 'p-shop'),
    ]);
    await expect(check()).rejects.toBeInstanceOf(ConflictException);
    await expect(check({ projectId: 'p-shop' })).resolves.toMatchObject({
      checks: expect.any(Array),
    });
  });

  it('does not duplicate an application that belongs to no project', async () => {
    const { deploy, created } = build([row('api-old', null)]);
    const error = await deploy(
      { projectId: 'p-shop' },
      { readable: async (apps) => apps },
    ).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toContain('api-old');
    expect(created).toEqual([]);
  });

  it('does not take over an application left behind in another project', async () => {
    const { deploy, updated } = build([row('api-left', 'p-shop')]);
    await deploy(
      { projectId: 'p-blog', branch: 'flui/deploy-1' },
      { adoptApplicationId: 'api-left' },
    );
    expect(updated).toEqual([]);
  });

  it.each([
    ['the one it found', [row('api-shop', 'p-shop')], 'api-shop'],
    ['nothing when there is none', [], undefined],
  ])(
    'is authorized on %s, before anything is written',
    async (_w, rows, id) => {
      const { deploy, created, updated } = build(rows);
      const authorize = jest.fn().mockRejectedValue(new Error('refused'));
      await expect(deploy({}, { authorize })).rejects.toThrow('refused');
      expect(authorize.mock.calls[0][0]?.id).toBe(id);
      expect([...created, ...updated]).toEqual([]);
    },
  );

  describe('what it says about the same application in another project', () => {
    const shopOnly = async (apps: Array<{ projectId?: string | null }>) =>
      apps.filter((a) => a.projectId === 'p-shop') as never;

    it('names it, in the answer and in the check, to whoever may read it', async () => {
      const rows = [row('api-shop', 'p-shop')];
      const { deploy, check } = build(rows);
      for (const { warnings } of [
        await deploy({ projectId: 'p-blog' }, { readable: shopOnly }),
        await check({ projectId: 'p-blog' }, { readable: shopOnly }),
      ]) {
        expect(warnings).toEqual([
          expect.stringContaining('api-shop in project "Shop"'),
        ]);
      }
    });

    it.each([[undefined], [async () => [] as never]])(
      'says there is one, and not which, to whoever may not (%p)',
      async (readable) => {
        const { deploy } = build([row('api-blog', 'p-blog')]);
        const { warnings } = await deploy(
          { projectId: 'p-shop' },
          { readable },
        );
        expect(warnings).toEqual([expect.stringContaining('may not see')]);
        expect(warnings.join()).not.toMatch(/api-blog|Blog/);
      },
    );

    it('says nothing when the project named already holds it, or none does', async () => {
      const both = build([
        row('api-blog', 'p-blog'),
        row('api-shop', 'p-shop'),
      ]);
      const none = build([]);
      expect((await both.deploy({ projectId: 'p-shop' })).warnings).toEqual([]);
      expect((await none.deploy({ projectId: 'p-shop' })).warnings).toEqual([]);
    });

    it('hides in the refusal what the caller may not read', async () => {
      const { deploy } = build([
        row('api-blog', 'p-blog'),
        row('api-shop', 'p-shop'),
      ]);
      const error = await deploy({}, { readable: shopOnly }).catch((e) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('api-shop');
      expect(error.message).not.toMatch(/api-blog|Blog/);
    });
  });

  it('refuses a caller with no right to any of them before saying there are two', async () => {
    const rows = [row('api-blog', 'p-blog'), row('api-shop', 'p-shop')];
    const { deploy } = build(rows);
    const refuse = jest
      .fn()
      .mockRejectedValue(new ForbiddenException('not yours'));
    await expect(deploy({}, { authorize: refuse })).rejects.toThrow(
      'not yours',
    );
    const oneIsTheirs = jest.fn(async (app: { id: string } | null) => {
      if (app?.id !== 'api-shop') throw new ForbiddenException('not yours');
    });
    await expect(deploy({}, { authorize: oneIsTheirs })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
