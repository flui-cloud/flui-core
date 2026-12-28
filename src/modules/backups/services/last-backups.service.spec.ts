jest.mock('@kubernetes/client-node', () => ({}));

import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { ArtifactLocationState as L } from '../enums/artifact-location-state.enum';
import { BackupJobStatus } from '../enums/backup-job.enum';
import { RestoreJobStatus } from '../enums/restore-job.enum';
import { isUnfinishedLastBackup } from '../utils/last-backup.util';
import { LastBackup, LastBackupsService } from './last-backups.service';

const DAY = 86_400_000;
const NOW = new Date('2026-12-28T10:00:00Z');
const KEY = 'root/flui/app-1/ref.dump.bin';

const BACKUP: LastBackup = {
  id: 'art-1',
  jobId: 'job-1',
  userId: 'ann',
  clusterId: 'c1',
  applicationId: 'app-1',
  destinationId: 'dest-1',
  engine: 'postgres-dump',
  engineRef: 'ref',
  identities: { user: 'shop', database: 'shop' },
  source: { catalogApp: 'postgresql', image: 'postgres:17' },
  origin: {
    instanceId: 'i1',
    code: 'k3x9q2',
    stack: 'Shop',
    component: 'db',
    pullRequest: { repository: 'acme/shop', number: 7 },
  },
};

function world() {
  const artifacts = new MemoryRepository<any>();
  const locations = new MemoryRepository<any>();
  const jobs = new MemoryRepository<any>();
  const restores = new MemoryRepository<any>();
  const places = new MemoryRepository<any>([
    { id: 'dest-1', provider: 's3', pathPrefix: '/root/' },
  ]);
  const { findOne } = artifacts;
  artifacts.findOne = async (query: any) => {
    const row = await findOne(query);
    return (
      row && {
        ...row,
        locations: locations.rows.filter((l) => l.artifactId === row.id),
      }
    );
  };
  const stored = new Set<string>();
  const storage = { away: false, keeps: false };
  const answers = () => {
    if (storage.away) throw new Error('storage away');
  };
  const service = new LastBackupsService(
    artifacts as never,
    locations as never,
    jobs as never,
    restores as never,
    places as never,
    { toCredentials: () => ({}) } as never,
    {
      forProvider: () => ({
        deleteObjects: async (_: unknown, keys: string[]) => {
          answers();
          if (!storage.keeps) keys.forEach((k) => stored.delete(k));
        },
        listObjects: async (_: unknown, prefix: string) => {
          answers();
          return {
            keys: [...stored].filter((k) => k.startsWith(`root/${prefix}`)),
          };
        },
      }),
    } as never,
    {
      forEngine: () => ({
        catalogSlug: 'postgresql',
        artifactObjectPrefix: (app: string) => `flui/${app}`,
        artifactObjectKeys: (app: string, ref: string) => [
          `flui/${app}/${ref}.dump.bin`,
          `flui/${app}/${ref}.dump`,
        ],
      }),
    } as never,
  );
  const made = async () => {
    await service.open(BACKUP);
    stored.add(KEY);
    await service.close(BACKUP, 1234);
  };
  const artifact = () => artifacts.findOne({ where: { id: 'art-1' } });
  return {
    artifacts,
    locations,
    jobs,
    restores,
    places,
    stored,
    storage,
    service,
    made,
    artifact,
  };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
});
afterEach(() => jest.useRealTimers());

describe('the last backup of a temporary instance', () => {
  it('is written down before it is stored, and is one however often it is asked for', async () => {
    const w = world();
    await w.service.open(BACKUP);
    expect(isUnfinishedLastBackup(await w.artifact())).toBe(true);
    await w.service.fail(BACKUP, 'too big');
    expect(w.jobs.rows[0]).toMatchObject({
      status: BackupJobStatus.FAILED,
      errorMessage: 'too big',
    });
    expect(isUnfinishedLastBackup(await w.artifact())).toBe(true);
    await w.service.open(BACKUP);
    await w.service.close(BACKUP, 1234);
    await w.service.close(BACKUP, 1234);
    expect(
      [w.artifacts, w.locations, w.jobs].map((r) => r.rows.length),
    ).toEqual([1, 1, 1]);
    expect(await w.artifact()).toMatchObject({
      applicationId: 'app-1',
      sizeBytes: '1234',
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
      manifestSummary: {
        kind: 'last-backup',
        identities: { user: 'shop', database: 'shop' },
        lastBackup: { code: 'k3x9q2', pullRequest: { number: 7 } },
        repository: {
          objectKeyPrefix: 'flui/app-1',
          cipher: 'rclone-crypt-v1',
        },
      },
      locations: [expect.objectContaining({ state: L.AVAILABLE })],
    });
    expect(w.jobs.rows[0].status).toBe(BackupJobStatus.COMPLETED);
    expect(isUnfinishedLastBackup(await w.artifact())).toBe(false);
  });

  it('that is stored is neither begun again, nor failed, nor over sooner', async () => {
    const w = world();
    expect(await w.service.storedOf('art-1')).toBeNull();
    await w.service.open(BACKUP);
    expect(await w.service.storedOf('art-1')).toBeNull();
    const contents = { database: 'shop', tables: 3 };
    await w.service.close(BACKUP, 1234, contents);
    expect(await w.service.storedOf('art-1')).toEqual({
      bytes: 1234,
      contents,
    });
    const before = structuredClone([await w.artifact(), w.jobs.rows]);
    jest.setSystemTime(NOW.getTime() + DAY);
    await w.service.fail(BACKUP, 'It was asked for again.');
    await expect(w.service.open(BACKUP)).rejects.toThrow('already');
    await w.service.drop(BACKUP);
    expect([await w.artifact(), w.jobs.rows]).toEqual(before);
    expect(w.locations.rows).toHaveLength(1);
  });

  it('is there only when the storage lists its file under the name it was given', async () => {
    const w = world();
    await w.service.open(BACKUP);
    expect(await w.service.isStored(BACKUP)).toBe(false);
    w.stored.add(`${KEY}.part`);
    expect(await w.service.isStored(BACKUP)).toBe(false);
    w.stored.add(KEY);
    expect(await w.service.isStored(BACKUP)).toBe(true);
    w.storage.away = true;
    await expect(w.service.isStored(BACKUP)).rejects.toThrow('away');
  });

  it('is counted from when it was made, and is over then and not before', async () => {
    const w = world();
    await w.made();
    const after = (days: number) => new Date(NOW.getTime() + days * DAY);
    expect(await w.service.over(after(29.9))).toEqual([]);
    expect(await w.service.over(after(30))).toHaveLength(1);
    w.artifacts.rows.push({ id: 'x', manifestSummary: {}, expiresAt: NOW });
    expect(await w.service.over(after(29.9))).toEqual([]);
  });

  it('keeps its record for as long as its file may be there', async () => {
    const w = world();
    await w.made();
    w.storage.away = true;
    await expect(w.service.erase(w.artifacts.rows[0])).rejects.toThrow('away');
    expect([w.artifacts.rows.length, w.locations.rows.length]).toEqual([1, 1]);
    Object.assign(w.storage, { away: false, keeps: true });
    await expect(w.service.erase(w.artifacts.rows[0])).rejects.toThrow('kept');
    expect(w.artifacts.rows).toHaveLength(1);
    w.storage.keeps = false;
    await w.service.erase(w.artifacts.rows[0]);
    expect([w.stored.size, w.artifacts.rows.length]).toEqual([0, 0]);
  });

  it('keeps it too when nobody knows its storage any more', async () => {
    const w = world();
    await w.made();
    w.places.rows.length = 0;
    await expect(w.service.erase(w.artifacts.rows[0])).rejects.toThrow('gone');
    expect(w.artifacts.rows).toHaveLength(1);
  });

  it('that nobody wants any more goes at the next round, with its run', async () => {
    const w = world();
    await w.service.open(BACKUP);
    w.stored.add(KEY);
    await w.service.drop(BACKUP);
    expect(w.jobs.rows).toEqual([]);
    const [over] = await w.service.over(new Date());
    await w.service.erase(over);
    expect(w.stored.size).toBe(0);
  });
});

describe('deleting one before its time', () => {
  it('takes the file and the record', async () => {
    const w = world();
    await w.made();
    expect(await w.service.remove('art-1')).toEqual({
      deleted: true,
      reason: null,
    });
    expect([w.stored.size, w.artifacts.rows.length]).toEqual([0, 0]);
    await expect(w.service.remove('art-1')).rejects.toThrow(NotFoundException);
  });

  it('is refused for any other backup', async () => {
    const w = world();
    await w.made();
    w.artifacts.rows[0].manifestSummary = { kind: 'something-else' };
    await expect(w.service.remove('art-1')).rejects.toThrow(
      BadRequestException,
    );
    await expect(w.service.erase(w.artifacts.rows[0])).rejects.toThrow(
      'Only the last backup',
    );
    expect(w.stored.size).toBe(1);
  });

  it('is refused while it is being made, and while a restore reads it', async () => {
    const w = world();
    await w.service.open(BACKUP);
    await expect(w.service.remove('art-1')).rejects.toThrow('without it');
    await w.made();
    const before = { ...(await w.artifact()) };
    w.restores.rows.push({
      artifactId: 'art-1',
      status: RestoreJobStatus.RESTORING,
    });
    await expect(w.service.remove('art-1')).rejects.toThrow(ConflictException);
    expect(await w.artifact()).toMatchObject({
      metadata: before.metadata,
      expiresAt: before.expiresAt,
    });
    expect(w.stored.size).toBe(1);
    w.restores.rows[0].status = RestoreJobStatus.COMPLETED;
    expect((await w.service.remove('art-1')).deleted).toBe(true);
  });

  it('is said not to be over while the storage does not answer, and is tried again', async () => {
    const w = world();
    await w.made();
    w.storage.away = true;
    const answer = await w.service.remove('art-1');
    expect(answer).toMatchObject({
      deleted: false,
      reason: expect.stringContaining('every hour'),
    });
    expect((await w.artifact()).metadata.deletionAskedAt).toBeTruthy();
    expect(await w.service.over(new Date())).toHaveLength(1);
    w.storage.away = false;
    expect((await w.service.remove('art-1')).deleted).toBe(true);
  });
});
