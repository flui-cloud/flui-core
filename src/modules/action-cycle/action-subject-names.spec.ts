import { ActionSubjectNames, withNameOf } from './action-subject-names';
import { subjectTableOf } from './action-cycle.core';

const ID = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';

describe('a request names its subject', () => {
  it('knows which routes name an application, a key, a cluster or a scaling group', () => {
    expect(subjectTableOf('DELETE /applications/:id/install')).toBe(
      'applications',
    );
    expect(subjectTableOf('PATCH /auth/api-keys/:id/scopes')).toBe('api_keys');
    expect(subjectTableOf('POST /infrastructure/clusters/:id/workers')).toBe(
      'infrastructure_clusters',
    );
    expect(
      subjectTableOf('PATCH /infrastructure/scaling-groups/:id/floor'),
    ).toBe('infrastructure_scaling_groups');
    expect(subjectTableOf('DELETE /app-migrations/:id')).toBeUndefined();
  });

  it('puts the name where the id was', async () => {
    const query = jest.fn().mockResolvedValue([{ name: 'flui-managed' }]);
    const names = new ActionSubjectNames({ query } as never);
    await expect(
      names.label('DELETE /applications/:id/install', { id: ID }),
    ).resolves.toEqual({ id: 'flui-managed' });
    expect(query.mock.calls[0][1]).toEqual([ID]);
  });

  it('keeps the id when there is no name, no row, or no database', async () => {
    const none = new ActionSubjectNames({
      query: jest.fn().mockResolvedValue([]),
    } as never);
    const down = new ActionSubjectNames({
      query: jest.fn().mockRejectedValue(new Error('x')),
    } as never);
    await expect(
      none.label('DELETE /applications/:id/install', { id: ID }),
    ).resolves.toEqual({ id: ID });
    await expect(
      down.label('DELETE /applications/:id/install', { id: ID }),
    ).resolves.toEqual({ id: ID });
  });

  it('never queries with something that is not an id', async () => {
    const query = jest.fn();
    const names = new ActionSubjectNames({ query } as never);
    await names.label('DELETE /applications/:id/install', { id: "x'; drop" });
    await names.label('DELETE /app-migrations/:id', { id: ID });
    expect(query).not.toHaveBeenCalled();
  });

  describe('and a backup by when it was made', () => {
    const BACKUP = '1b1d3a5e-0c0f-4d0e-9a51-1c8a3f6f0a11';
    const action = 'DELETE /applications/:id/volume-backups/:backupId';
    const reading = (backup: object[]) => ({
      query: jest.fn(async (sql: string) =>
        sql.includes('backup_artifacts') ? backup : [{ name: 'shop' }],
      ),
    });

    it('with the volume it holds', async () => {
      const names = new ActionSubjectNames(
        reading([
          { createdAt: new Date('2026-12-14T03:00:12Z'), volumeName: 'data' },
        ]) as never,
      );
      await expect(
        names.label(action, { id: ID, backupId: BACKUP }),
      ).resolves.toEqual({
        id: 'shop',
        backupId: 'made on 14 December 2026 at 03:00 UTC (data)',
      });
    });

    it('and keeps the id of one that is no longer there', async () => {
      const names = new ActionSubjectNames(reading([]) as never);
      await expect(
        names.label(action, { id: ID, backupId: BACKUP }),
      ).resolves.toEqual({ id: 'shop', backupId: BACKUP });
    });
  });
});

describe('the resource of a request, under its name', () => {
  const target = { id: ID, name: 'my-api' };

  it('is named whichever parameter of the route carries it', () => {
    expect(withNameOf(target, { appId: ID, jobId: 'j-1' })).toEqual({
      appId: 'my-api',
      jobId: 'j-1',
    });
  });

  it('keeps the id when there is no name to give', () => {
    expect(withNameOf({ id: ID }, { appId: ID })).toEqual({ appId: ID });
    expect(withNameOf(undefined, { appId: ID })).toEqual({ appId: ID });
  });
});
