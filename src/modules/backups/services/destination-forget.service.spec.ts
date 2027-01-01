import { BadRequestException, ConflictException } from '@nestjs/common';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupPolicyEntity } from '../entities/backup-policy.entity';
import { DestinationForgetService } from './destination-forget.service';

jest.mock('@kubernetes/client-node', () => ({}));

function setup(
  over: { metadata?: Record<string, unknown>; uses?: unknown[] } = {},
) {
  const removed: unknown[] = [];
  const builder: Record<string, unknown> = {
    getRawMany: async () => [
      { engineClass: 'volume_copy', mode: 'byo_passphrase', count: 2 },
    ],
  };
  const query = new Proxy(builder, {
    get: (target, key: string) => target[key] ?? (() => query),
  });
  const manager = {
    findOne: async () => ({
      id: 'd1',
      name: 'shelf',
      bucket: 'b',
      encryptionMode: 'byo_passphrase',
      metadata: over.metadata ?? {},
    }),
    find: async () => [],
    query: async () => [{ count: 0 }],
    createQueryBuilder: () => query,
    delete: async (entity: unknown) => removed.push(entity),
    update: async () => undefined,
  };
  const policyDeleted = jest.fn(async () => undefined);
  const keep = jest.fn(async () => undefined);
  const stopped = { id: 'p1', name: 'old nightly' };
  const service = new DestinationForgetService(
    {
      manager,
      transaction: (run: (db: unknown) => unknown) => run(manager),
    } as never,
    {
      of: async () => ({
        usedBy: over.uses ?? [],
        leaving: over.uses ? [] : [stopped],
      }),
    } as never,
    { policyDeleted } as never,
    { keep } as never,
    { hasUsableBackup: async () => false } as never,
  );
  return { service, removed, policyDeleted, stopped, keep };
}

describe('forgetting a backup destination', () => {
  it('says what is lost before anything is done', async () => {
    const { service, removed } = setup();
    expect(await service.plan('d1')).toMatchObject({
      refusal: null,
      backups: 2,
      encrypted: { ownPassphrase: 2, fluiKey: 0, keyFile: 0 },
      schedulesRemoved: ['old nightly'],
      ownBackupOn: false,
    });
    expect(removed).toEqual([]);
  });

  it('removes the destination with the schedules that stopped, and closes their alerts', async () => {
    const { service, removed, policyDeleted, stopped } = setup();
    expect(await service.forget('d1')).toMatchObject({
      backupsForgotten: 2,
      schedulesRemoved: 1,
    });
    expect(removed).toContain(BackupPolicyEntity);
    expect(removed.at(-1)).toBe(BackupDestinationEntity);
    expect(policyDeleted).toHaveBeenCalledWith(stopped);
  });

  it('keeps the password and the list aside, unless it is for good', async () => {
    const { service, keep } = setup();
    expect(await service.forget('d1')).toMatchObject({ kept: true });
    expect(keep).toHaveBeenCalledWith(expect.anything(), 'd1');
    keep.mockClear();
    expect(await service.forget('d1', true)).toMatchObject({ kept: false });
    expect(keep).not.toHaveBeenCalled();
  });

  it('refuses while it is in use', async () => {
    const { service, removed } = setup({
      uses: [{ kind: 'schedule', id: 'p', name: 'nightly', cluster: 'prod' }],
    });
    await expect(service.forget('d1')).rejects.toThrow(ConflictException);
    await expect(service.forget('d1')).rejects.toThrow('nightly');
    expect(removed).toEqual([]);
  });

  it('refuses storage Flui made, which is deleted instead', async () => {
    const { service, removed } = setup({ metadata: { autoProvisioned: true } });
    await expect(service.forget('d1')).rejects.toThrow(BadRequestException);
    await expect(service.forget('d1')).rejects.toThrow('--delete-data');
    expect(removed).toEqual([]);
  });
});
