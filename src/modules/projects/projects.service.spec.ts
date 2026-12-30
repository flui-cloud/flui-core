jest.mock('@kubernetes/client-node', () => ({}));

import { ConflictException, NotFoundException } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import {
  PROJECT_MOVE_REFUSED_CODE,
  PROJECT_NOT_EMPTY_CODE,
  ProjectsService,
} from './projects.service';
import { ProjectEntity } from './entities/project.entity';
import { MemoryRepository } from '../sandbox/testing/memory-repository';
import { NAMESPACE_OWNER_UNKNOWN_ERROR_CODE } from '../applications/utils/k8s-namespace.util';

type Row = Partial<ProjectEntity> & { id: string };

const build = (
  seed: Row[] = [],
  apps: Array<{
    id: string;
    projectId: string | null;
    deletedAt?: Date;
    stackInstanceId?: string;
  }> = [],
  unreachable: string[] = [],
  instances: object[] = [],
  instanceSettings: object[] = [],
) => {
  const rows: Row[] = [...seed];
  const spaces = {
    removeAll: jest.fn(async () => ({
      removed: [],
      failed: unreachable.map((cluster) => ({ cluster, error: 'timeout' })),
    })),
  };
  let next = 1;
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([k, v]) => (row as Record<string, unknown>)[k] === v,
    );
  const projects = {
    findOne: async ({ where }: { where: Record<string, unknown> }) =>
      rows.find((r) => matches(r, where)) ?? null,
    count: async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter((r) => matches(r, where)).length,
    create: (data: Partial<ProjectEntity>) => data,
    save: async (data: Partial<ProjectEntity>) => {
      if (
        data.ownerUserId &&
        rows.some((r) => r.ownerUserId === data.ownerUserId && r.id !== data.id)
      ) {
        throw new Error('duplicate key value violates unique constraint');
      }
      const row = { ...data, id: data.id ?? `p${next++}` } as Row;
      rows.push(row);
      return row;
    },
    delete: async (id: string) => {
      const at = rows.findIndex((r) => r.id === id);
      if (at >= 0) rows.splice(at, 1);
      return { affected: at >= 0 ? 1 : 0 };
    },
  };
  const appRepo = {
    count: async ({
      where,
    }: {
      where: {
        projectId: string;
        deletedAt?: unknown;
        stackInstanceId?: unknown;
      };
    }) =>
      apps.filter(
        (a) =>
          a.projectId === where.projectId &&
          !('deletedAt' in where && a.deletedAt) &&
          !('stackInstanceId' in where && a.stackInstanceId),
      ).length,
    findOne: async ({ where }: { where: { id: string } }) =>
      apps.find((a) => a.id === where.id) ?? null,
  };
  const instanceRows = new MemoryRepository(instances);
  return {
    projects,
    instances: instanceRows,
    service: new ProjectsService(
      projects as never,
      appRepo as never,
      spaces as never,
      instanceRows as never,
      new MemoryRepository(instanceSettings) as never,
    ),
    rows,
    spaces,
  };
};

describe('ProjectsService placement', () => {
  it('lands an application in the project asked for, in that project namespace', async () => {
    const { service } = build([
      { id: 'team', slug: 'web-team', name: 'Web team' },
    ]);

    const placement = await service.placementFor({
      projectId: 'team',
      userId: 'u1',
    });

    expect(placement.project.id).toBe('team');
    expect(placement.namespace).toBe('p-web-team');
  });

  it('makes a personal project the first time a person needs one, and reuses it after', async () => {
    const { service, rows } = build();

    const id = '6f1c2a9e-0000-4000-8000-000000000001';
    const first = await service.placementFor({ userId: id });
    const second = await service.placementFor({ userId: id });

    expect(rows).toHaveLength(1);
    expect(first.project.id).toBe(second.project.id);
    expect(first.project.ownerUserId).toBe(id);
    expect(first.namespace).toBe('p-personal-6f1c2a9e');
  });

  it('never puts an email into the name of a personal project', async () => {
    const { service } = build();

    const { project } = await service.placementFor({
      userId: '11111111-2222-4333-8444-555555555555',
    });

    expect(project.name).toBe('Personal');
    expect(project.slug).not.toContain('@');
  });

  it('gives two people two projects even when their ids share a prefix', async () => {
    const { service } = build();

    const a = await service.placementFor({
      userId: 'abcdef12-0000-4000-8000-000000000001',
    });
    const b = await service.placementFor({
      userId: 'abcdef12-0000-4000-8000-000000000002',
    });

    expect(a.namespace).not.toBe(b.namespace);
  });

  it('reads the project the other request made when two first deploys race', async () => {
    const { service, rows } = build();
    const u1 = '99999999-0000-4000-8000-000000000001';
    rows.push({
      id: 'theirs',
      slug: 'personal-99999999',
      ownerUserId: u1,
      name: 'Personal',
    });
    const findOne = jest
      .spyOn(
        (
          service as unknown as {
            projects: { findOne: () => Promise<unknown> };
          }
        ).projects,
        'findOne',
      )
      .mockResolvedValueOnce(null);

    const { project } = await service.placementFor({ userId: u1 });

    expect(project.id).toBe('theirs');
    findOne.mockRestore();
  });

  it('gives a service credential a project of its own, since it owns no personal one', async () => {
    const { service, rows } = build();

    const first = await service.placementFor({ userId: 'cli-bootstrap' });
    const again = await service.placementFor({ userId: 'cli-bootstrap' });

    expect(first.namespace).toBe('p-service-cli-bootstrap');
    expect(first.project.ownerUserId).toBeNull();
    expect(again.project.id).toBe(first.project.id);
    expect(rows).toHaveLength(1);
  });

  it('refuses to place an application for nobody, rather than in "default"', async () => {
    const { service } = build();

    await expect(
      service.placementFor({ userId: undefined }),
    ).rejects.toMatchObject({
      response: { code: NAMESPACE_OWNER_UNKNOWN_ERROR_CODE },
    });
  });

  it('refuses a project that does not exist', async () => {
    const { service } = build();

    await expect(
      service.placementFor({ projectId: 'missing', userId: 'u1' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ProjectsService keeps an application in its project', () => {
  it('refuses to move an application to another project', async () => {
    const { service } = build(
      [
        { id: 'a', slug: 'a', name: 'A' },
        { id: 'b', slug: 'b', name: 'B' },
      ],
      [{ id: 'app', projectId: 'a' }],
    );

    await expect(service.assignApp('b', 'app')).rejects.toMatchObject({
      response: { code: PROJECT_MOVE_REFUSED_CODE },
    });
  });

  it('accepts assigning an application to the project it is already in', async () => {
    const { service } = build(
      [{ id: 'a', slug: 'a', name: 'A' }],
      [{ id: 'app', projectId: 'a' }],
    );

    await expect(service.assignApp('a', 'app')).resolves.toBeUndefined();
  });

  it('refuses to take an application out of its project', async () => {
    const { service } = build(
      [{ id: 'a', slug: 'a', name: 'A' }],
      [{ id: 'app', projectId: 'a' }],
    );

    await expect(service.unassignApp('app')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('refuses to delete a project that still holds applications', async () => {
    const { service, rows } = build(
      [{ id: 'a', slug: 'a', name: 'A' }],
      [{ id: 'app', projectId: 'a' }],
    );

    await expect(service.remove('a')).rejects.toMatchObject({
      response: { code: PROJECT_NOT_EMPTY_CODE },
    });
    expect(rows).toHaveLength(1);
  });

  it('deletes an empty project and its spaces on the clusters', async () => {
    const { service, rows, spaces } = build([
      { id: 'a', slug: 'a', name: 'A' },
    ]);

    await service.remove('a');

    expect(spaces.removeAll).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a', slug: 'a' }),
    );
    expect(rows).toHaveLength(0);
  });

  it('does not count applications that were deleted', async () => {
    const { service, rows } = build(
      [{ id: 'a', slug: 'a', name: 'A' }],
      [{ id: 'gone', projectId: 'a', deletedAt: new Date() }],
    );

    await service.remove('a');

    expect(rows).toHaveLength(0);
  });

  it('keeps the project, and its name taken, while a space could not be removed', async () => {
    const { service, rows } = build(
      [{ id: 'a', slug: 'a', name: 'A' }],
      [],
      ['production'],
    );

    await expect(service.remove('a')).rejects.toMatchObject({
      response: { code: 'PROJECT_SPACE_NOT_REMOVED' },
    });
    expect(rows).toHaveLength(1);
  });
});

describe('ProjectsService and temporary instances', () => {
  const PROJECT = { id: 'a', slug: 'shop', name: 'Shop' };
  const instance = (more: object = {}) => ({
    id: 'i1',
    code: 'k3x9q2',
    projectId: 'a',
    clusterId: 'c1',
    namespace: 'i-shop-k3x9q2',
    state: 'preparing',
    remains: [],
    ...more,
  });
  const world = (more: object = {}) => {
    const row = instance(more);
    return { row, ...build([PROJECT], [], [], [row]) };
  };
  const asked = { stackInstanceId: 'i1', clusterId: 'c1' };

  it('places what is made for one in its own space, under the project it came from', async () => {
    const { service, row } = world();

    await expect(service.placementFor(asked)).resolves.toEqual({
      project: PROJECT,
      namespace: 'i-shop-k3x9q2',
      instance: row,
    });
  });

  it('leaves everything else of the project where it was', async () => {
    const { service } = world();

    await expect(service.placementFor({ projectId: 'a' })).resolves.toEqual({
      project: PROJECT,
      namespace: 'p-shop',
    });
  });

  it.each([
    ['another project', {}, { projectId: 'b' }, 'STACK_INSTANCE_ELSEWHERE'],
    ['another cluster', {}, { clusterId: 'c2' }, 'STACK_INSTANCE_ELSEWHERE'],
    ['one on its way out', { state: 'removing' }, {}, 'STACK_INSTANCE_LEAVING'],
    ['one that is gone', { state: 'removed' }, {}, 'STACK_INSTANCE_LEAVING'],
  ])('refuses %s', async (_what, row, more, code) => {
    const { service } = world(row);

    await expect(
      service.placementFor({ ...asked, ...more }),
    ).rejects.toMatchObject({ response: { code } });
  });

  it('refuses one that does not exist rather than using the project', async () => {
    const { service } = world();

    await expect(
      service.placementFor({ projectId: 'a', stackInstanceId: 'i2' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each(['ready', 'removing', 'abandoned'])(
    'keeps the project while one is %s',
    async (state) => {
      const { service, rows, spaces } = world({ state });

      await expect(service.remove('a')).rejects.toMatchObject({
        response: { code: PROJECT_NOT_EMPTY_CODE },
      });
      expect(rows).toHaveLength(1);
      expect(spaces.removeAll).not.toHaveBeenCalled();
    },
  );

  it('names them when it refuses', async () => {
    const { service } = world({ stack: { name: 'Shop' } });

    await expect(service.remove('a')).rejects.toMatchObject({
      response: {
        code: PROJECT_NOT_EMPTY_CODE,
        message: expect.stringContaining('Shop (k3x9q2)'),
        instances: [{ id: 'i1', name: 'Shop (k3x9q2)', state: 'preparing' }],
      },
    });
  });

  it('counts their applications as theirs, not as applications to delete first', async () => {
    const { service } = build(
      [PROJECT],
      [{ id: 'web', projectId: 'a', stackInstanceId: 'i1' }],
      [],
      [instance()],
    );

    await expect(service.remove('a')).rejects.toMatchObject({
      response: { message: expect.stringContaining('k3x9q2') },
    });
  });

  it('says what one that was given up has left and who can deal with it, and asks nothing of the others', async () => {
    const other = instance({ id: 'i2', code: 'p7w4d8', state: 'ready' });
    const { service } = build(
      [PROJECT],
      [],
      [],
      [
        instance({
          state: 'abandoned',
          remains: [
            { kind: 'volume', name: 'data', where: 'prod' },
            { kind: 'images', name: 'ghcr.io/x', outside: true },
          ],
        }),
        other,
      ],
    );
    await expect(service.remove('a', ['i1', 'i2'])).rejects.toMatchObject({
      response: {
        code: PROJECT_NOT_EMPTY_CODE,
        message: expect.stringMatching(
          /k3x9q2 left volume "data" \(prod\)\. An administrator/,
        ),
        instances: [
          { id: 'i1', state: 'abandoned', remains: [{ name: 'data' }] },
        ],
      },
    });
    expect(other.state).toBe('ready');
  });

  it('asks the ones named to go, and deletes nothing until they have', async () => {
    const { service, rows, row, spaces } = world({ generation: 1 });

    await expect(service.remove('a', ['i1'])).resolves.toEqual([
      expect.objectContaining({ id: 'i1' }),
    ]);
    expect(row).toMatchObject({
      state: 'removing',
      cleaningSince: expect.any(Date),
    });
    expect(rows).toHaveLength(1);
    expect(spaces.removeAll).not.toHaveBeenCalled();
  });

  it('asks none to go when one was not named, or an application is still there', async () => {
    const first = instance();
    const second = instance({ id: 'i2', code: 'zz9zz9' });
    const two = build([PROJECT], [], [], [first, second]);
    await expect(two.service.remove('a', ['i1'])).rejects.toMatchObject({
      response: { instances: [{ id: 'i2' }] },
    });
    const full = build([PROJECT], [{ id: 'web', projectId: 'a' }], [], [first]);
    await expect(full.service.remove('a', ['i1'])).rejects.toMatchObject({
      response: { code: PROJECT_NOT_EMPTY_CODE },
    });
    expect([first.state, second.state]).toEqual(['preparing', 'preparing']);
  });

  it('says so when one was made while the project was being deleted', async () => {
    const { service, projects, instances } = build([PROJECT]);
    projects.delete = async () => {
      instances.rows.push(instance());
      throw Object.assign(new QueryFailedError('', [], new Error()), {
        driverError: { constraint: 'CHK_stack_instances_project' },
      });
    };

    await expect(service.remove('a')).rejects.toMatchObject({
      response: { instances: [{ id: 'i1' }] },
    });
  });

  it('keeps a personal project while one stands, and touches the instance in no way', async () => {
    const row = instance();
    const { service, rows } = build(
      [{ ...PROJECT, ownerUserId: 'u1' }],
      [],
      [],
      [row],
    );

    await service.removePersonal('u1');

    expect(rows).toHaveLength(1);
    expect(row.state).toBe('preparing');
  });

  it('lets the project go once they are all removed', async () => {
    const { service, rows } = world({ state: 'removed' });

    await service.remove('a');

    expect(rows).toHaveLength(0);
  });
});

describe('the limits a project sets on its temporary instances', () => {
  const settings = [{ id: 1, limits: { perProject: 4 } }];
  const shop = { id: 'p', slug: 'shop', name: 'Shop' };

  it('are kept when they are within those of the installation, and cleared by null', async () => {
    const { service } = build([shop], [], [], [], settings);
    const instanceLimits = { perProject: 4 };
    const project = await service.update('p', { instanceLimits });
    expect(project.instanceLimits).toEqual(instanceLimits);
    expect((await service.update('p', { name: 'S' })).instanceLimits).toEqual(
      instanceLimits,
    );
    const cleared = await service.update('p', { instanceLimits: null });
    expect(cleared.instanceLimits).toBeNull();
  });

  it('are refused above them, naming the limit', async () => {
    const { service } = build([shop], [], [], [], settings);
    await expect(
      service.update('p', { instanceLimits: { perProject: 5 } }),
    ).rejects.toThrow('perProject cannot be above 4');
  });

  it('cannot open addresses the installation keeps closed, only close them', async () => {
    const { service } = build([shop], [], [], [], settings);
    const set = (openAddresses: boolean) =>
      service.update('p', { instanceLimits: { openAddresses } });
    await expect(set(true)).rejects.toThrow('A project can only turn it off');
    expect((await set(false)).instanceLimits).toEqual({ openAddresses: false });
    const allowed = build(
      [shop],
      [],
      [],
      [],
      [{ id: 1, limits: { openAddresses: true } }],
    );
    const project = await allowed.service.update('p', {
      instanceLimits: { openAddresses: true },
    });
    expect(project.instanceLimits).toEqual({ openAddresses: true });
  });

  it('keep what was set before the installation lowered them, and refuse only more', async () => {
    const before = { openAddresses: true, perProject: 9 };
    const { service } = build(
      [{ ...shop, instanceLimits: before }],
      [],
      [],
      [],
      settings,
    );
    const set = (instanceLimits: object) =>
      service.update('p', { instanceLimits });
    expect((await set({ ...before, perStack: 1 })).instanceLimits).toEqual({
      ...before,
      perStack: 1,
    });
    await expect(set({ ...before, perProject: 10 })).rejects.toThrow(
      'perProject cannot be above 4',
    );
    expect((await set({ perProject: 8 })).instanceLimits).toEqual({
      perProject: 8,
    });
    await expect(set({ openAddresses: true })).rejects.toThrow(
      'A project can only turn it off',
    );
  });

  it('are only those a project can have', async () => {
    const { service } = build([shop], [], [], [], settings);
    const asked = { perStack: 2, perInstallation: 'abc', extra: 1 };
    const project = await service.update('p', {
      instanceLimits: asked as never,
    });
    expect(project.instanceLimits).toEqual({ perStack: 2 });
  });
});
