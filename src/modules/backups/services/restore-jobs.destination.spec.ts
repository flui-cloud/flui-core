jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { NotFoundException } from '@nestjs/common';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import { RestoreJobsService } from './restore-jobs.service';

const PLACE = {
  endpoint: 'https://s3.example.com',
  bucket: 'backups',
  pathPrefix: 'flui',
};

function restoring(asked: Partial<typeof PLACE> | null, artifact: object = {}) {
  const queue = { add: jest.fn() };
  const destinations: Record<string, object> = {
    stored: PLACE,
    ...(asked ? { asked: { ...PLACE, ...asked } } : {}),
  };
  const row = {
    create: (r: object) => r,
    save: async (r: object) => ({ ...r, id: 'r1' }),
  };
  const service = new RestoreJobsService(
    row as never,
    {
      findArtifact: async () => ({
        id: 'a1',
        engineClass: BackupEngineClass.DATABASE,
        engine: 'postgres',
        locations: [{ destinationId: 'stored', state: 'available' }],
        ...artifact,
      }),
    } as never,
    row as never,
    queue as never,
    {
      findById: async (id: string) => {
        if (!destinations[id]) throw new NotFoundException(id);
        return destinations[id];
      },
    } as never,
    { forEngine: () => ({ restoreStrategy: 'pg_pitr' }) } as never,
    {} as never,
  );
  const from = (sourceDestinationId: string, more: object = {}) =>
    service.create('u1', {
      artifactId: 'a1',
      sourceDestinationId,
      targetClusterId: 'c1',
      targetKind: 'database',
      targetSelector: { newInstall: { name: 'db', clusterId: 'c1' } },
      ...more,
    } as never);
  return { from, queue };
}

describe('the destination a backup is restored from', () => {
  it('is the one it is stored on', async () => {
    const { from, queue } = restoring(null);
    await from('stored');
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the same place', {}],
    ['the same place, written otherwise', { endpoint: 'S3.example.com/' }],
    ['the same folder, written otherwise', { pathPrefix: '/flui/' }],
  ])('may be another one for %s', async (_, asked) => {
    const { from, queue } = restoring(asked);
    await expect(from('asked')).resolves.toMatchObject({
      sourceDestinationId: 'asked',
    });
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['endpoint', { endpoint: 'https://s3.elsewhere.com' }],
    ['bucket', { bucket: 'others' }],
    ['folder', { pathPrefix: 'flui2' }],
  ])('is not one with another %s', async (_, asked) => {
    const { from, queue } = restoring(asked);
    await expect(from('asked')).rejects.toThrow('is not stored on destination');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('is not one that does not exist', async () => {
    const { from, queue } = restoring(null);
    await expect(from('asked')).rejects.toBeInstanceOf(NotFoundException);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('the last backup of a temporary instance', () => {
  const LAST = {
    manifestSummary: {
      kind: 'last-backup',
      lastBackup: {
        code: 'k3x9q2',
        stack: 'Shop',
        component: 'db',
        pullRequest: { repository: 'acme/shop', number: 7 },
      },
    },
  };

  it('is loaded only by whoever says they know where it is from, which the refusal tells', async () => {
    const { from, queue } = restoring(null, LAST);
    await expect(from('stored')).rejects.toMatchObject({
      response: {
        code: 'BACKUP_FROM_TEMPORARY_INSTANCE',
        message: expect.stringMatching(
          /temporary instance k3x9q2 of "Shop", made for pull request #7 of acme\/shop.*with full rights/s,
        ),
      },
    });
    expect(queue.add).not.toHaveBeenCalled();
    await from('stored', { fromTemporaryInstance: true });
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'it is not complete',
      { locations: [{ destinationId: 'stored', state: 'failed' }] },
      /not complete/,
    ],
    [
      'it is being deleted',
      { metadata: { deletionAskedAt: '2026-12-28T10:00:00Z' } },
      /being deleted/,
    ],
  ])('is not loaded while %s', async (_, more, why) => {
    const { from, queue } = restoring(null, { ...LAST, ...more });
    await expect(
      from('stored', { fromTemporaryInstance: true }),
    ).rejects.toThrow(why);
    expect(queue.add).not.toHaveBeenCalled();
  });
});
