jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { REQUIRED_PERMISSION_KEY } from '../../iam/decorators/require-permission.decorator';
import { DbPitrService } from '../services/db-pitr.service';
import { RestoreJobsService } from '../services/restore-jobs.service';
import { BackupArtifactsController } from './backup-artifacts.controller';
import { BackupJobsController } from './backup-jobs.controller';
import { RestoreJobsController } from './restore-jobs.controller';

const ADA = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const user = { userId: ADA, email: 'ada@example.com' };
const req = { user } as never;
const reached = { assertReaches: async () => undefined } as never;

const refuseOutside = (cluster: string) =>
  jest.fn(async (_u: unknown, target: { clusterId?: string }) => {
    if (target.clusterId !== cluster) throw new ForbiddenException('refused');
    return {};
  });

describe('restoring a database backup creates an application', () => {
  const dto = (clusterId: string) =>
    ({
      artifactId: 'art-1',
      targetClusterId: 'c-allowed',
      targetSelector: { newInstall: { name: 'pg', clusterId } },
    }) as never;

  it('declares the permission a key must carry', () => {
    expect(
      Reflect.getMetadata(
        REQUIRED_PERMISSION_KEY,
        RestoreJobsController.prototype.create,
      ),
    ).toBe('app:create');
  });

  it('asks about the cluster the database lands on, not the one also named', async () => {
    const create = jest.fn(async () => ({ id: 'rj-1' }));
    const assertCanCreate = refuseOutside('c-allowed');
    const controller = new RestoreJobsController(
      { create } as never,
      { assertCanCreate } as never,
      reached,
    );
    await expect(controller.create(req, dto('c-other'))).rejects.toThrow(
      'refused',
    );
    expect(create).not.toHaveBeenCalled();
    await expect(controller.create(req, dto('c-allowed'))).resolves.toEqual({
      id: 'rj-1',
    });
    expect(assertCanCreate).toHaveBeenLastCalledWith(user, {
      clusterId: 'c-allowed',
    });
  });

  it('shows a restore only to whoever started it', async () => {
    const service = new (RestoreJobsService as unknown as new (
      ...args: unknown[]
    ) => RestoreJobsService)({
      findById: async () => ({ id: 'rj-1', userId: BOB }),
    });
    const controller = new RestoreJobsController(service, {} as never, reached);
    await expect(controller.get(req, 'rj-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      controller.get({ user: { userId: BOB } } as never, 'rj-1'),
    ).resolves.toMatchObject({ id: 'rj-1' });
  });

  it('asks about the source cluster when a backup is restored without naming one', async () => {
    const create = jest.fn(async () => ({ id: 'rj-1' }));
    const assertCanCreate = refuseOutside('c-allowed');
    const pitr = new DbPitrService(
      { findOne: jest.fn() } as never,
      {
        findArtifact: async () => ({
          id: 'art-1',
          backupJobId: 'job-1',
          clusterId: 'c-source',
          engineClass: 'database',
          locations: [{ role: 'primary', destinationId: 'dest-1' }],
        }),
      } as never,
      null as never,
      { create } as never,
      null as never,
      { exists: async () => true } as never,
    );
    const controller = new BackupArtifactsController(
      null as never,
      pitr,
      null as never,
      { assertCanCreate } as never,
      reached,
      null as never,
    );
    await expect(
      controller.restoreDatabase(req, 'art-1', { name: 'pg' }),
    ).rejects.toThrow('refused');
    expect(assertCanCreate).toHaveBeenCalledWith(user, {
      clusterId: 'c-source',
    });
    expect(create).not.toHaveBeenCalled();
    await controller.restoreDatabase(req, 'art-1', {
      name: 'pg',
      clusterId: 'c-allowed',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });
});

/** Every route that starts from the id of a backup, or lists them. */
describe('a backup is out of reach unless its data is', () => {
  const out = () => ({
    assertReaches: jest.fn(async (_u: unknown, id: string) => {
      throw new NotFoundException(`Backup ${id} not found`);
    }),
    reachable: jest.fn(async (_u: unknown, rows: { id: string }[]) =>
      rows.filter((r) => r.id === 'mine'),
    ),
  });
  const allow = { assertCanCreate: jest.fn(async () => ({})) } as never;

  it('not deleted either', async () => {
    const remove = jest.fn(async () => ({ deleted: true, reason: null }));
    const [refused, reached] = [out(), out()];
    reached.assertReaches.mockResolvedValue(undefined);
    const deleting = (access: object) =>
      new BackupArtifactsController(
        null as never,
        null as never,
        null as never,
        allow,
        access as never,
        { remove } as never,
      ).deleteLastBackup(req, 'art-1');
    await expect(deleting(refused)).rejects.toBeInstanceOf(NotFoundException);
    expect(remove).not.toHaveBeenCalled();
    await expect(deleting(reached)).resolves.toEqual({
      deleted: true,
      reason: null,
    });
    expect(remove).toHaveBeenCalledWith('art-1');
  });

  it('neither previewed nor restored', async () => {
    const service = { create: jest.fn(), preview: jest.fn() };
    const controller = new RestoreJobsController(
      service as never,
      allow,
      out() as never,
    );
    const dto = {
      artifactId: 'art-1',
      targetSelector: { newInstall: { name: 'pg', clusterId: 'c1' } },
    } as never;
    await expect(controller.preview(req, dto)).rejects.toThrow('art-1');
    await expect(controller.create(req, dto)).rejects.toThrow('art-1');
    expect(service.preview).not.toHaveBeenCalled();
    expect(service.create).not.toHaveBeenCalled();
  });

  it('not restored by its id, not listed', async () => {
    const pitr = { restoreArtifact: jest.fn() };
    const rows = [{ id: 'mine' }, { id: 'theirs' }];
    const controller = new BackupArtifactsController(
      {
        listForApplication: async () => rows,
        listForCluster: async () => rows,
      } as never,
      pitr as never,
      null as never,
      allow,
      out() as never,
      null as never,
    );
    await expect(
      controller.restoreDatabase(req, 'art-1', { name: 'pg' }),
    ).rejects.toThrow('art-1');
    expect(pitr.restoreArtifact).not.toHaveBeenCalled();
    await expect(controller.list(req, 'app-1')).resolves.toEqual([rows[0]]);
    await expect(controller.list(req, undefined, 'c1')).resolves.toEqual([
      rows[0],
    ]);
  });

  it('not shown inside the run that took it', async () => {
    const controller = new BackupJobsController(
      {
        findById: async () => ({ id: 'job-1', artifact: { id: 'theirs' } }),
      } as never,
      out() as never,
    );
    await expect(controller.get(req, 'job-1')).resolves.toEqual({
      id: 'job-1',
      artifact: null,
    });
  });

  it('not fetched as a platform backup by a key limited to some projects', async () => {
    const links = jest.fn(async () => ({ files: [] }));
    const controller = new BackupArtifactsController(
      null as never,
      null as never,
      { links } as never,
      allow,
      out() as never,
      null as never,
    );
    const key = { user: { ...user, isAdmin: true, projectIds: ['p'] } };
    expect(() => controller.platformBackupLinks(key as never)).toThrow(
      ForbiddenException,
    );
    expect(links).not.toHaveBeenCalled();
    await controller.platformBackupLinks({
      user: { ...user, isAdmin: true },
    } as never);
    expect(links).toHaveBeenCalledTimes(1);
  });
});

it('a restore reads only a destination that holds the backup', async () => {
  const save = jest.fn();
  const service = new (RestoreJobsService as unknown as new (
    ...args: unknown[]
  ) => RestoreJobsService)(
    { create: (r: unknown) => r, save },
    {
      findArtifact: async () => ({
        id: 'art-1',
        engineClass: 'database',
        locations: [{ destinationId: 'dest-1' }],
      }),
    },
    { create: (r: unknown) => r, save: async () => ({ id: 'op' }) },
    { add: jest.fn() },
    {
      findById: async (id: string) => ({
        endpoint: 'https://s3.example.com',
        bucket: `of-${id}`,
      }),
    },
    { forEngine: () => ({ restoreStrategy: 'pg_pitr' }) },
  );
  await expect(
    service.create(ADA, {
      artifactId: 'art-1',
      sourceDestinationId: 'dest-of-someone-else',
      targetClusterId: 'c1',
      targetKind: 'database',
      targetSelector: { newInstall: { name: 'pg', clusterId: 'c1' } },
    } as never),
  ).rejects.toBeInstanceOf(NotFoundException);
  expect(save).not.toHaveBeenCalled();
});
