import { randomUUID } from 'node:crypto';
import { DataSource, EntityTarget, ObjectLiteral } from 'typeorm';
import { entities } from '../../../config/entities';
import { AppMigrationEntity } from '../../app-migration/entities/app-migration.entity';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { UserEntity } from '../../auth/entities/user.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { WorkspaceCopyEntity } from '../../workspaces/entities/workspace-copy.entity';
import { WorkspaceEntity } from '../../workspaces/entities/workspace.entity';
import { BackupArtifactLocationEntity } from '../entities/backup-artifact-location.entity';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { BackupClusterProtectionEntity } from '../entities/backup-cluster-protection.entity';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupKeptDestinationEntity } from '../entities/backup-kept-destination.entity';
import { BackupJobEntity } from '../entities/backup-job.entity';
import { BackupPolicyDestinationEntity } from '../entities/backup-policy-destination.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { RestoreJobEntity } from '../entities/restore-job.entity';
import { DestinationForgetService } from './destination-forget.service';
import { DestinationUsesService } from './destination-uses.service';
import { KeptDestinationsService } from './kept-destinations.service';

jest.mock('@kubernetes/client-node', () => ({}));
jest.setTimeout(30_000);

/** What may go and what must stay is held by the references of the real schema. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('Forgetting a backup destination on Postgres', () => {
  let db: DataSource;
  let owner: string;
  let here: string;
  let gone: string;
  const made: Array<[EntityTarget<ObjectLiteral>, string]> = [];
  const policyDeleted = jest.fn(async () => undefined);

  const testConnection = jest.fn();
  const kept = () =>
    new KeptDestinationsService(
      db,
      { decrypt: (v: string) => v.replace('sealed:', '') } as never,
      { forProvider: () => ({ testConnection }) } as never,
    );
  const service = () =>
    new DestinationForgetService(
      db,
      new DestinationUsesService({
        supports: () => true,
        forEngine: (engine: string) => ({ pointInTime: engine !== 'mariadb' }),
      } as never),
      { policyDeleted } as never,
      kept(),
      { hasUsableBackup: async () => true } as never,
    );

  const filler = (type: unknown) => {
    const name = typeof type === 'function' ? type.name : String(type);
    if (/uuid/i.test(name)) return randomUUID();
    if (/int|num/i.test(name)) return 1;
    if (/json/i.test(name)) return {};
    if (/bool/i.test(name)) return false;
    if (/time|date/i.test(name)) return new Date();
    return randomUUID().slice(0, 8);
  };

  /** A row with every column it cannot do without. */
  const put = async (
    entity: EntityTarget<ObjectLiteral>,
    values: ObjectLiteral,
  ) => {
    const row: ObjectLiteral = { id: randomUUID() };
    for (const c of db.getMetadata(entity).columns) {
      const given = c.isNullable || c.default !== undefined || c.isGenerated;
      if (given || c.isCreateDate || c.isUpdateDate) continue;
      row[c.propertyName] = c.enum?.[0] ?? filler(c.type);
    }
    Object.assign(row, values);
    await db.manager.insert(entity, row);
    made.push([entity, row.id]);
    return row.id as string;
  };
  const exists = (entity: EntityTarget<ObjectLiteral>, id: string) =>
    db.manager.existsBy(entity, { id });

  const place = (name: string) => put(BackupDestinationEntity, { name });
  const schedule = async (
    name: string,
    destinationId: string,
    values: ObjectLiteral = {},
    role = 'primary',
  ) => {
    const id = await put(BackupPolicyEntity, {
      name,
      clusterId: here,
      engineClass: 'volume_copy',
      ...values,
    });
    await put(BackupPolicyDestinationEntity, {
      policyId: id,
      destinationId,
      role,
    });
    return id;
  };
  const backup = async (
    places: string[],
    values: ObjectLiteral = {},
    state = 'available',
  ) => {
    const id = await put(BackupArtifactEntity, {
      engineClass: 'volume_copy',
      ...values,
    });
    for (const destinationId of places) {
      await put(BackupArtifactLocationEntity, {
        artifactId: id,
        destinationId,
        state,
      });
    }
    return id;
  };

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [...entities],
      synchronize: false,
    }).initialize();
    owner = await put(UserEntity, { email: `${randomUUID()}@example.test` });
    here = await put(ClusterEntity, { name: 'here', status: 'ready' });
    gone = await put(ClusterEntity, { name: 'gone', status: 'deleted' });
  });

  afterAll(async () => {
    for (const [entity, id] of [...made].reverse()) {
      await db.manager.delete(entity, { id });
    }
    await db.destroy();
  });

  it('refuses while something uses it, names it, and changes nothing', async () => {
    const mine = await place('mine');
    const other = await place('other');
    const app = await put(ApplicationEntity, { name: 'shop', clusterId: here });
    await schedule('nightly', mine, {
      scopeSelector: { applicationIds: [app] },
    });
    await schedule('second copy', mine, {}, 'replica');
    const database = { enabled: false, engineClass: 'database' };
    await schedule('paused pg', mine, { ...database, engine: 'postgresql' });
    await schedule('paused maria', mine, { ...database, engine: 'mariadb' });
    await schedule('left behind', mine, { clusterId: gone });
    await put(BackupClusterProtectionEntity, {
      clusterId: here,
      destinationId: other,
      replicaDestinationId: mine,
    });
    const workspaceId = await put(WorkspaceEntity, {
      name: 'bench',
      clusterId: here,
      backupDestinationId: mine,
      status: 'running',
    });
    await put(WorkspaceCopyEntity, {
      ownerUserId: owner,
      workspaceId,
      destinationId: mine,
      status: 'running',
    });
    const last = await put(BackupJobEntity, {
      clusterId: here,
      applicationId: app,
      status: 'running',
    });
    await backup([mine], { backupJobId: last }, 'pending');
    await put(RestoreJobEntity, {
      sourceDestinationId: mine,
      targetClusterId: here,
      status: 'restoring',
    });
    await put(AppMigrationEntity, {
      srcClusterId: here,
      srcAppId: app,
      status: 'pending',
      provisionOverrides: { volumeDestinationId: mine },
    });

    const plan = await service().plan(mine);
    expect(plan.usedBy.map((u) => [u.kind, u.name])).toEqual([
      ['schedule', 'nightly'],
      ['schedule', 'second copy'],
      ['schedule', 'paused pg'],
      ['cluster-protection', 'here'],
      ['workspace', 'bench'],
      ['backup-running', 'shop'],
      ['backup-running', 'bench'],
      ['restore-running', expect.any(String)],
      ['application-moving', 'shop'],
    ]);
    await expect(service().forget(mine)).rejects.toThrow(
      'mine is still in use by the backup schedule nightly (cluster here)',
    );
    expect(await exists(BackupDestinationEntity, mine)).toBe(true);
  });

  describe('connected again', () => {
    const at = (bucket: string) => ({
      name: 'new name',
      provider: 'generic_s3',
      endpoint: 'https://S3.example.test/',
      region: 'r',
      bucket,
      accessKey: 'new',
      secretKey: 'new',
    });
    const fresh = (bucket: string) =>
      ({
        ...at(bucket),
        userId: owner,
        accessKeyEncrypted: 'sealed:new',
        secretKeyEncrypted: 'sealed:new',
        encryptionMode: 'flui_managed',
        encryptionPassphraseEncrypted: 'sealed:fresh',
        metadata: { layout: 'new' },
      }) as never;
    const forgotten = async (bucket: string) => {
      const id = await put(BackupDestinationEntity, {
        name: bucket,
        endpoint: 'https://s3.example.test',
        bucket,
        encryptionMode: 'flui_managed',
        encryptionPassphraseEncrypted: 'sealed:old',
        metadata: { layout: 'old' },
      });
      const artifact = await backup([id], {
        expiresAt: new Date(Date.now() + 1000),
        manifestSummary: { files: [1, 2] },
        createdAt: new Date('2026-01-02T03:04:05Z'),
      });
      const copy = await put(WorkspaceCopyEntity, {
        ownerUserId: owner,
        destinationId: id,
        status: 'done',
      });
      await service().forget(id);
      await db.manager.update(
        BackupKeptDestinationEntity,
        { id },
        { keptAt: new Date(Date.now() - 86_400_000) },
      );
      return { id, artifact, copy };
    };

    it('has its id, its password and its backups back', async () => {
      const { id, artifact, copy } = await forgotten('shelf-1');
      const found = await kept().forPlace(at('shelf-1') as never);
      expect(found?.id).toBe(id);

      testConnection.mockResolvedValue({ healthy: false, error: 'denied' });
      const reconnect = () =>
        kept().reconnect(found!, fresh('shelf-1'), at('shelf-1') as never);
      await expect(reconnect()).rejects.toThrow('denied');
      expect(await exists(BackupDestinationEntity, id)).toBe(false);

      testConnection.mockResolvedValue({ healthy: true });
      await reconnect();
      expect(
        await db.manager.findOneBy(BackupDestinationEntity, { id }),
      ).toMatchObject({
        name: 'new name',
        accessKeyEncrypted: 'sealed:new',
        encryptionPassphraseEncrypted: 'sealed:old',
        metadata: { layout: 'old' },
      });
      const back = await db.manager.findOne(BackupArtifactEntity, {
        where: { id: artifact },
        relations: { locations: true },
      });
      expect(back?.locations.map((l) => l.destinationId)).toEqual([id]);
      expect(back?.manifestSummary).toEqual({ files: [1, 2] });
      expect(back?.createdAt).toEqual(new Date('2026-01-02T03:04:05Z'));
      expect(back!.expiresAt!.getTime()).toBeGreaterThan(
        Date.now() + 80_000_000,
      );
      expect(await exists(WorkspaceCopyEntity, copy)).toBe(true);
      expect(await kept().forPlace(at('shelf-1') as never)).toBeNull();
    });

    it('refuses another passphrase, and has nothing to give once deleted', async () => {
      const { id, artifact } = await forgotten('shelf-2');
      const found = await kept().forPlace(at('shelf-2') as never);
      await expect(
        kept().reconnect(found!, fresh('shelf-2'), {
          ...at('shelf-2'),
          encryptionPassphrase: 'mine',
        } as never),
      ).rejects.toThrow('another password');

      expect((await kept().list(found!.userId)).map((k) => k.id)).toEqual([id]);
      await kept().delete(id);
      await expect(kept().delete(id)).rejects.toThrow('keeps nothing');
      expect(await kept().forPlace(at('shelf-2') as never)).toBeNull();
      expect(await exists(BackupArtifactEntity, artifact)).toBe(false);
    });
  });

  it('forgets it with its backups, and keeps the history and what is also elsewhere', async () => {
    const lost = await place('lost');
    const other = await place('elsewhere');
    const stopped = await schedule('old nightly', lost, { clusterId: gone });
    const paused = await schedule(
      'paused',
      lost,
      { enabled: false },
      'replica',
    );
    await put(BackupPolicyDestinationEntity, {
      policyId: paused,
      destinationId: other,
      role: 'primary',
    });
    const protection = await put(BackupClusterProtectionEntity, {
      clusterId: gone,
      destinationId: other,
      replicaDestinationId: lost,
    });
    const onlyHere = await backup([lost]);
    await backup([lost], {
      engineClass: 'platform',
      encryptionMode: 'operator',
    });
    await backup([lost], {}, 'failed');
    const inBoth = await backup([lost, other]);
    const run = await put(BackupJobEntity, {
      policyId: stopped,
      clusterId: gone,
      status: 'running',
    });
    const copy = await put(WorkspaceCopyEntity, {
      ownerUserId: owner,
      destinationId: lost,
      status: 'done',
    });
    const workspace = await put(WorkspaceEntity, {
      name: 'old',
      clusterId: gone,
      backupDestinationId: lost,
      status: 'stopped',
    });

    expect(await service().plan(lost)).toMatchObject({
      refusal: null,
      usedBy: [],
      backups: 3,
      platformBackups: 1,
      workspaceBackups: 1,
      encrypted: { fluiKey: 2, ownPassphrase: 0, keyFile: 1 },
      schedulesRemoved: ['old nightly'],
    });
    expect(await service().forget(lost)).toMatchObject({
      backupsForgotten: 3,
      schedulesRemoved: 1,
    });

    expect(await exists(BackupDestinationEntity, lost)).toBe(false);
    expect(await exists(BackupPolicyEntity, stopped)).toBe(false);
    expect(await exists(BackupArtifactEntity, onlyHere)).toBe(false);
    expect(await exists(WorkspaceCopyEntity, copy)).toBe(false);
    expect(await exists(BackupPolicyEntity, paused)).toBe(true);
    expect(await exists(BackupArtifactEntity, inBoth)).toBe(true);
    expect(await exists(BackupJobEntity, run)).toBe(true);
    expect(await exists(BackupClusterProtectionEntity, protection)).toBe(true);
    const kept = await db.manager.findOneBy(WorkspaceEntity, { id: workspace });
    expect(kept?.backupDestinationId).toBeNull();
    expect(policyDeleted).toHaveBeenCalledTimes(1);
    await expect(service().plan(lost)).rejects.toThrow('not found');
  });
});
