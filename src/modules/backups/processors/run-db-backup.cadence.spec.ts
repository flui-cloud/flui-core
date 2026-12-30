jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  CoreV1Api: class {},
  Exec: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { Logger } from '@nestjs/common';
import { RunDbBackupProcessor } from './run-db-backup.processor';
import { NOT_FINISHED } from '../services/backup-failure.util';
import { BackupEngineClass } from '../enums/backup-engine-class.enum';
import {
  BackupJobStatus,
  BackupJobTriggerType,
} from '../enums/backup-job.enum';

function engine(name: string, extra: Record<string, any> = {}): any {
  return {
    engine: name,
    catalogSlug: name,
    enable: jest.fn(async () => undefined),
    baseBackup: jest.fn(async () => `${name}-label`),
    info: jest.fn(async () => ({
      latestLabel: `${name}-label`,
      oldestRecoverable: '2026-01-01T00:00:00Z',
      newestRecoverable: '2026-01-02T00:00:00Z',
      backupCount: 1,
    })),
    describeForArtifact: jest.fn(async () => ({
      engine: name,
      tool: `${name}-tool`,
      catalogSlug: name,
      identities: { user: 'u', database: 'd' },
      compression: { type: 'zstd', level: 3, logs: 'zstd' },
    })),
    artifactObjectPrefix: jest.fn((appId: string) => `${name}/${appId}/`),
    ...extra,
  };
}

function make(
  chosen: any,
  opts: {
    triggerType?: BackupJobTriggerType;
    metadata?: Record<string, unknown>;
  } = {},
) {
  const saved: any[] = [];
  const jobUpdates: any[] = [];
  const opUpdates: any[] = [];
  const processor = new RunDbBackupProcessor(
    {
      update: jest.fn(async (_id: string, patch: any) => {
        opUpdates.push(patch);
      }),
    } as any,
    {
      findById: jest.fn(async () => ({
        id: 'job-1',
        policyId: 'pol-1',
        clusterId: 'cl-1',
        triggerType: opts.triggerType ?? BackupJobTriggerType.SCHEDULED,
      })),
      update: jest.fn(async (_id: string, patch: any) => {
        jobUpdates.push(patch);
        return {};
      }),
    } as any,
    {
      findById: jest.fn(async () => ({
        id: 'pol-1',
        engine: chosen.engine,
        engineClass: BackupEngineClass.DATABASE,
        scopeSelector: { applicationIds: ['app-1'] },
        retentionMaxCopies: 2,
        metadata: { fullEveryDays: 7, ...opts.metadata },
      })),
      primaryDestinationOf: jest.fn(() => ({ destinationId: 'dest-1' })),
    } as any,
    { findById: jest.fn(async () => ({ id: 'dest-1' })) } as any,
    {
      createArtifact: jest.fn((a: any) => a),
      saveArtifact: jest.fn(async (a: any) => {
        saved.push(a);
        return { ...a, id: 'art-1' };
      }),
      saveLocation: jest.fn(async (l: any) => l),
    } as any,
    { forEngine: jest.fn(() => chosen) } as any,
  );
  const run = () =>
    processor.handle({
      data: { backupJobId: 'job-1', operationId: 'op-1' },
    } as any);
  return { run, saved, jobUpdates, opUpdates };
}

describe('RunDbBackupProcessor base cadence', () => {
  const notDue = {
    lastBaseAt: '2026-09-28T02:00:00.000Z',
    dueAt: '2026-10-05T02:00:00.000Z',
  };

  it('keeps the base it took when what is in storage cannot be read afterwards', async () => {
    const { run, saved, jobUpdates } = make(
      engine('mariadb', {
        info: jest.fn(async () => {
          throw new Error('could not be read');
        }),
      }),
    );
    await run();
    expect(saved).toHaveLength(1);
    expect(saved[0].manifestSummary.newestRecoverable).toBeNull();
    expect(jobUpdates.at(-1).status).toBe(BackupJobStatus.COMPLETED);
  });

  it('completes a scheduled run without a base while the last one is recent', async () => {
    const mariadb = engine('mariadb', {
      baseNotDue: jest.fn(async () => notDue),
    });
    const { run, saved, jobUpdates } = make(mariadb);

    await run();

    expect(mariadb.baseNotDue).toHaveBeenCalledWith('app-1', 7);
    expect(mariadb.enable).toHaveBeenCalled();
    expect(mariadb.baseBackup).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
    expect(jobUpdates.at(-1)).toMatchObject({
      status: BackupJobStatus.COMPLETED,
      metadata: {
        baseSkipped: true,
        lastBaseAt: notDue.lastBaseAt,
        nextBaseDueAt: notDue.dueAt,
      },
    });
  });

  it('takes the base when the engine says it is due', async () => {
    const mariadb = engine('mariadb', {
      baseNotDue: jest.fn(async () => null),
    });
    const { run, saved } = make(mariadb);

    await run();

    expect(mariadb.baseBackup).toHaveBeenCalledWith('app-1', 'full');
    expect(saved).toHaveLength(1);
  });

  describe('when changes after the copy are not reaching storage', () => {
    const why = 'The companion is too old to follow this database.';
    const stuck = () =>
      engine('mariadb', {
        baseNotDue: jest.fn(async () => notDue),
        logShippingProblem: jest.fn(async () => why),
      });

    it('takes the copy anyway, and does not call the run a success', async () => {
      const mariadb = stuck();
      const { run, saved, jobUpdates } = make(mariadb);

      await run();

      expect(mariadb.baseBackup).toHaveBeenCalled();
      expect(saved[0].manifestSummary.changesNotSaved).toBe(true);
      expect(jobUpdates.at(-1)).toMatchObject({
        status: BackupJobStatus.PARTIALLY_COMPLETED,
        errorMessage: why,
        metadata: { changesNotSaved: true },
      });
    });

    it('leaves nothing on the backup of a database whose changes do arrive', async () => {
      const { run, saved, jobUpdates } = make(
        engine('mariadb', { logShippingProblem: jest.fn(async () => null) }),
      );

      await run();

      expect(saved[0].manifestSummary).not.toHaveProperty('changesNotSaved');
      expect(jobUpdates.at(-1).status).toBe(BackupJobStatus.COMPLETED);
    });
  });

  describe('when the disk of the database is filling, and its changes do arrive', () => {
    const notice = 'The storage of this database is 90% full.';
    const filling = (more: object = {}) =>
      engine('mariadb', {
        logShippingProblem: jest.fn(async () => null),
        storageNotice: jest.fn(async () => notice),
        ...more,
      });

    it('is a run that succeeded, with something to look at', async () => {
      const { run, saved, jobUpdates } = make(filling());
      await run();
      expect(saved[0].manifestSummary).not.toHaveProperty('changesNotSaved');
      expect(jobUpdates.at(-1)).toMatchObject({
        status: BackupJobStatus.COMPLETED,
        metadata: { notice },
      });
      expect(jobUpdates.at(-1).metadata).not.toHaveProperty('changesNotSaved');
    });

    it('takes a full copy only when one is due', async () => {
      const mariadb = filling({ baseNotDue: jest.fn(async () => notDue) });
      const { run, jobUpdates } = make(mariadb);
      await run();
      expect(mariadb.baseBackup).not.toHaveBeenCalled();
      expect(jobUpdates.at(-1).metadata).toMatchObject({
        baseSkipped: true,
        notice,
      });
    });

    it('never stops a run because nobody could say', async () => {
      const { run, jobUpdates } = make(
        filling({
          storageNotice: jest.fn(async () => {
            throw new Error('no answer');
          }),
        }),
      );
      await run();
      expect(jobUpdates.at(-1).status).toBe(BackupJobStatus.COMPLETED);
      expect(jobUpdates.at(-1).metadata).not.toHaveProperty('notice');
    });

    it('is said to have room when it was looked at', async () => {
      const { run, jobUpdates } = make(
        filling({ storageNotice: jest.fn(async () => null) }),
      );
      await run();
      expect(jobUpdates.at(-1).metadata).toMatchObject({ notice: null });
    });

    it.each(['enable', 'baseBackup'])(
      'is said also when the run fails, as storage that does not answer fills it: %s',
      async (step) => {
        const { run, jobUpdates } = make(
          filling({
            [step]: jest.fn(async () => {
              throw new Error('503');
            }),
          }),
        );
        await expect(run()).rejects.toThrow('503');
        expect(jobUpdates.at(-1)).toMatchObject({
          status: BackupJobStatus.FAILED,
          errorMessage: NOT_FINISHED,
          metadata: { notice },
        });
      },
    );
  });

  describe('when a run fails on what a program printed', () => {
    const printed =
      'exec failed: command terminated with non-zero exit code: command terminated with exit code 1 — 2026/01/02 12:31:32 NOTICE: Config file "/root/.config/rclone/rclone.conf" not found - using defaults\n' +
      '2026/01/02 12:41:08 CRITICAL: Failed to create file system for "flui_crypt:backups/flui/mariadb/app-1/g20260102122728/base/base-2026-01-02T1231/": is a file not a directory';

    it.each(['postgres', 'postgres-ha', 'postgres-dump', 'mariadb'])(
      'says why in words for people, and keeps the rest for the log: %s',
      async (name) => {
        const log = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
        const { run, jobUpdates, opUpdates } = make(
          engine(name, {
            baseBackup: jest.fn(async () => {
              throw new Error(printed);
            }),
          }),
        );
        await expect(run()).rejects.toThrow();
        const said =
          'The backup storage did not answer, so this backup was not finished.';
        expect(jobUpdates.at(-1).errorMessage).toBe(said);
        expect(opUpdates.at(-1).errorMessage).toBe(said);
        expect(log).toHaveBeenCalledWith(expect.stringContaining(printed));
        log.mockRestore();
      },
    );
  });

  it('always takes a base someone asked for', async () => {
    const mariadb = engine('mariadb', {
      baseNotDue: jest.fn(async () => notDue),
    });
    const { run, saved } = make(mariadb, {
      triggerType: BackupJobTriggerType.ON_DEMAND,
    });

    await run();

    expect(mariadb.baseNotDue).not.toHaveBeenCalled();
    expect(mariadb.baseBackup).toHaveBeenCalled();
    expect(saved).toHaveLength(1);
  });

  it('records the compression the engine read back on the artifact', async () => {
    const { run, saved } = make(engine('mariadb'));

    await run();

    expect(saved[0].manifestSummary.compression).toEqual({
      type: 'zstd',
      level: 3,
      logs: 'zstd',
    });
  });

  it('passes a policy’s archive interval to the engine, and nothing when it has none', async () => {
    const pg = engine('postgres');
    await make(pg, { metadata: { archiveTimeoutSeconds: 120 } }).run();
    expect(pg.enable.mock.calls[0][2]).toMatchObject({
      archiveTimeoutSeconds: 120,
    });

    const plain = engine('postgres');
    await make(plain).run();
    expect(plain.enable.mock.calls[0][2]).not.toHaveProperty(
      'archiveTimeoutSeconds',
    );
  });
});
