import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { entities } from '../../config/entities';
import { BackupDestinationEntity } from '../backups/entities/backup-destination.entity';
import { kopiaRepositoryLabel } from '../backups/utils/kopia-job.manifest';
import { WorkspaceCopyEntity } from './entities/workspace-copy.entity';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceCopiesService } from './workspace-copies.service';
import { workspaceNamespace } from './workspace-manifests';

jest.mock('@kubernetes/client-node', () => ({}));
jest.setTimeout(30_000);

/** One backup at a time for each Workspace is held by an index of the real schema. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;
const aWhile = () => new Promise<void>((done) => setTimeout(done, 150));

live('Backups of a Workspace on Postgres', () => {
  let db: DataSource;
  const ada = randomUUID();
  const bob = randomUUID();
  const cluster = randomUUID();
  const place = randomUUID();
  const as = (userId: string) => ({ userId }) as never;

  const copies = () => db.getRepository(WorkspaceCopyEntity);
  const workspaces = () => db.getRepository(WorkspaceEntity);

  const copyOfFlui = () => {
    const engine = {
      sourceVolume: jest.fn().mockResolvedValue({ nodeName: 'n', sizeGb: 5 }),
      snapshot: jest.fn(async () => {
        await aWhile();
        const id = randomUUID().replaceAll('-', '');
        return {
          primary: { id, rootEntry: { summ: { size: 42 } } },
          listed: [{ id }],
        };
      }),
      restore: jest.fn(aWhile),
    };
    const kopia = { deleteSnapshots: jest.fn().mockResolvedValue(undefined) };
    const kube = { deleteResource: jest.fn().mockResolvedValue(undefined) };
    const news = {
      backedUp: jest.fn().mockResolvedValue(undefined),
      notBackedUp: jest.fn().mockResolvedValue(undefined),
    };
    const service = new WorkspaceCopiesService(
      copies(),
      workspaces(),
      db.getRepository(BackupDestinationEntity),
      {
        owned: async (user: { userId: string }, id: string) =>
          workspaces().findOneByOrFail({ id, ownerUserId: user.userId }),
      } as never,
      { kubeconfigOf: () => Promise.resolve('kc') } as never,
      {
        toCredentials: () => ({ accessKey: 'a', secretKey: 's' }),
        passphraseFor: () => Promise.resolve('p'),
      } as never,
      engine as never,
      kopia as never,
      kube as never,
      news as never,
    );
    return { service, engine, kopia, kube, news };
  };

  const workspace = (over: Partial<WorkspaceEntity> = {}) => {
    const id = randomUUID();
    return workspaces().save(
      workspaces().create({
        id,
        ownerUserId: ada,
        ownerRoles: {},
        clusterId: cluster,
        name: 'Bench',
        namespace: workspaceNamespace(id),
        uid: 200_000 + Math.floor(Math.random() * 700_000),
        size: 'small',
        filesGb: 5,
        idleMinutes: 30,
        generation: 1,
        backupDestinationId: place,
        ...over,
      }),
    );
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [...entities],
      synchronize: false,
    }).initialize();
    for (const id of [ada, bob]) {
      await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
        id,
        `${id}@example.test`,
      ]);
    }
    await db.query(
      `INSERT INTO infrastructure_clusters (id, name, provider, region, "nodeSize", "k3sTokenEncrypted") VALUES ($1, $2, 'hetzner', 'fsn1', 'cpx22', 'x')`,
      [cluster, `c-${cluster}`],
    );
    await db.query(
      `INSERT INTO backup_destinations (id, "userId", name, provider, endpoint, region, bucket, "accessKeyEncrypted", "secretKeyEncrypted")
       VALUES ($1, $2, 'Shelf', (enum_range(NULL::backup_destinations_provider_enum))[1], 'https://s3.example.test', 'r', 'b', 'x', 'x')`,
      [place, ada],
    );
  });

  beforeEach(async () => {
    await db.query(
      `DELETE FROM workspace_copies WHERE "ownerUserId" = ANY($1)`,
      [[ada, bob]],
    );
    await db.query(`DELETE FROM workspaces WHERE "clusterId" = $1`, [cluster]);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM users WHERE id = ANY($1)`, [[ada, bob]]);
    await db.query(`DELETE FROM workspaces WHERE "clusterId" = $1`, [cluster]);
    await db.query(`DELETE FROM backup_destinations WHERE id = $1`, [place]);
    await db.query(`DELETE FROM infrastructure_clusters WHERE id = $1`, [
      cluster,
    ]);
    await db.destroy();
  });

  it('reads only the files, as their owner, never the volume with the sign-ins', async () => {
    const w = await workspace();
    const { service, engine, news } = copyOfFlui();
    await service.take(as(ada), w.id);
    await service.idle();
    const [[call]] = engine.snapshot.mock.calls as unknown as [
      [{ job: Record<string, unknown> }],
    ];
    expect(call.job).toMatchObject({
      volumeName: 'files',
      owner: { uid: w.uid },
    });
    expect(JSON.stringify(call.job)).not.toContain('"home"');
    const [row] = await service.list(as(ada));
    expect(row).toMatchObject({ status: 'done', sizeBytes: 42 });
    expect(
      (await workspaces().findOneByOrFail({ id: w.id })).lastBackupAt,
    ).toBeTruthy();
    expect(news.backedUp).toHaveBeenCalledTimes(1);
  });

  it('makes one at a time, even when two copies of Flui are asked together', async () => {
    const w = await workspace();
    const [one, two] = [copyOfFlui(), copyOfFlui()];
    const answers = await Promise.allSettled([
      one.service.take(as(ada), w.id),
      two.service.take(as(ada), w.id),
    ]);
    await Promise.all([one.service.idle(), two.service.idle()]);
    expect(
      answers.map((a) => a.status).sort((a, b) => a.localeCompare(b)),
    ).toEqual(['fulfilled', 'rejected']);
    expect(await copies().countBy({ sourceId: w.id })).toBe(1);
  });

  it('makes the daily one once, and leaves alone a Workspace nobody used since', async () => {
    const now = new Date();
    const hoursOn = (h: number) => new Date(now.getTime() + h * 3_600_000);
    const w = await workspace({ lastUsedAt: hoursOn(-1) });
    const { service, engine } = copyOfFlui();
    const sweep = async (at: Date) => {
      await service.sweep(at);
      await service.idle();
      return engine.snapshot.mock.calls.length;
    };
    expect(await sweep(now)).toBe(1);
    expect(await sweep(hoursOn(48))).toBe(1);
    await workspaces().update({ id: w.id }, { lastUsedAt: hoursOn(2) });
    expect(await sweep(hoursOn(3))).toBe(1);
    expect(await sweep(hoursOn(25))).toBe(2);
  });

  it('says once that one was not made, and closes the one whose copy of Flui stopped', async () => {
    const w = await workspace();
    const failing = copyOfFlui();
    failing.engine.snapshot.mockRejectedValue(new Error('secret detail'));
    await failing.service.take(as(ada), w.id);
    await failing.service.idle();
    const after = await workspaces().findOneByOrFail({ id: w.id });
    expect(after.lastBackupError).toContain('could not be made');
    expect(after.lastBackupError).not.toContain('secret detail');
    expect(failing.news.notBackedUp).toHaveBeenCalledTimes(1);

    const silent = await copies().save(
      copies().create({
        ownerUserId: ada,
        workspaceId: w.id,
        sourceId: w.id,
        sourceName: 'Bench',
        destinationId: place,
        trigger: 'daily',
        seenAt: new Date(Date.now() - 10 * 60_000),
      }),
    );
    const other = copyOfFlui();
    await other.service.sweep();
    await other.service.idle();
    expect((await copies().findOneByOrFail({ id: silent.id })).status).toBe(
      'failed',
    );
    expect(other.kube.deleteResource.mock.calls.map((c) => c[1])).toEqual([
      'Job',
      'Secret',
    ]);
  });

  it('brings one back into a new folder, also into another Workspace of the same person', async () => {
    const from = await workspace();
    const to = await workspace({ name: 'Other' });
    const { service, engine } = copyOfFlui();
    const taken = await service.take(as(ada), from.id);
    await service.idle();
    const back = await service.bringBack(as(ada), to.id, taken.id);
    await expect(
      service.bringBack(as(ada), to.id, taken.id),
    ).rejects.toMatchObject({ status: 409 });
    await service.idle();
    expect(back.broughtBackTo).toMatch(/^\/work\/from-backup-\d{8}-\d{6}$/);
    expect(engine.restore).toHaveBeenCalledTimes(1);
    expect((engine.restore.mock.calls as unknown[][])[0][0]).toMatchObject({
      repositoryKey: kopiaRepositoryLabel(place, from.id),
      job: { namespace: to.namespace, owner: { uid: to.uid } },
    });
  });

  it('shows nobody the backups of another, nor lets them use or delete one', async () => {
    const w = await workspace();
    const his = await workspace({ ownerUserId: bob, name: 'His' });
    const { service, engine, kopia } = copyOfFlui();
    const taken = await service.take(as(ada), w.id);
    await service.idle();
    expect(await service.list(as(bob))).toEqual([]);
    await expect(
      service.bringBack(as(bob), his.id, taken.id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(service.forget(as(bob), taken.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(engine.restore).not.toHaveBeenCalled();
    expect(kopia.deleteSnapshots).not.toHaveBeenCalled();
  });

  it('keeps them when the Workspace goes, and deletes one from the storage first', async () => {
    const w = await workspace();
    const { service, kopia } = copyOfFlui();
    const taken = await service.take(as(ada), w.id);
    await service.idle();
    await workspaces().delete({ id: w.id });
    const [kept] = await service.list(as(ada));
    expect(kept).toMatchObject({ id: taken.id, workspaceId: null });
    kopia.deleteSnapshots.mockRejectedValueOnce(new Error('storage away'));
    await expect(service.forget(as(ada), taken.id)).rejects.toThrow();
    expect(await service.list(as(ada))).toHaveLength(1);
    await service.forget(as(ada), taken.id);
    expect(await service.list(as(ada))).toEqual([]);
  });

  it('drops from the list what the storage no longer keeps', async () => {
    const w = await workspace();
    const { service } = copyOfFlui();
    await service.take(as(ada), w.id);
    await service.idle();
    await service.take(as(ada), w.id);
    await service.idle();
    expect(await service.list(as(ada))).toHaveLength(1);
  });
});
