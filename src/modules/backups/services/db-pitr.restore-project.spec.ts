jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { DbPitrService } from './db-pitr.service';
import { RestoreJobsService } from './restore-jobs.service';

const build = (projectId: string | null) => {
  const saved: Array<{ targetSelector: unknown }> = [];
  const artifact = {
    id: 'art-1',
    engine: 'postgres',
    engineClass: 'database',
    locations: [{ role: 'primary', destinationId: 'dest-1' }],
  };
  const jobs = new (RestoreJobsService as unknown as new (
    ...args: unknown[]
  ) => RestoreJobsService)(
    {
      create: (row: { targetSelector: unknown }) => row,
      save: async (row: { targetSelector: unknown }) => {
        saved.push(row);
        return row;
      },
    },
    { findArtifact: async () => artifact },
    { create: (o: unknown) => o, save: async () => ({ id: 'op-1' }) },
    { add: jest.fn() },
    undefined,
    { forEngine: () => ({ restoreStrategy: 'pg_pitr' }) },
  );
  const pitr = new DbPitrService(
    {
      findOne: async () => ({ id: 'db', clusterId: 'c1', projectId }),
    } as never,
    { findLatestDbArtifactForApp: async () => artifact } as never,
    null as never,
    jobs,
    null as never,
    null as never,
  );
  return { pitr, jobs, saved };
};

describe('where a restored database lands', () => {
  it('is the project of the database it comes from', async () => {
    const { pitr, saved } = build('p-shop');
    await pitr.restore('u1', 'db', { name: 'copy' });
    expect(saved[0].targetSelector).toEqual({
      newInstall: { name: 'copy', clusterId: 'c1', projectId: 'p-shop' },
    });
  });

  it('names no project when the source has none', async () => {
    const { pitr, saved } = build(null);
    await pitr.restore('u1', 'db', { name: 'copy' });
    expect(saved[0].targetSelector).toEqual({
      newInstall: { name: 'copy', clusterId: 'c1' },
    });
  });

  it('keeps that whoever asked accepts a cluster short of memory', async () => {
    const { pitr, saved } = build(null);
    await pitr.restore('u1', 'db', { name: 'copy', force: true });
    expect(saved[0].targetSelector).toEqual({
      newInstall: { name: 'copy', clusterId: 'c1', force: true },
    });
  });

  it('never comes from the body of a request', async () => {
    const { jobs, saved } = build(null);
    await jobs.create('u1', {
      artifactId: 'art-1',
      sourceDestinationId: 'dest-1',
      targetClusterId: 'c1',
      targetKind: 'database',
      targetSelector: {
        newInstall: { name: 'copy', clusterId: 'c1', projectId: 'p-other' },
      },
    } as never);
    expect(saved[0].targetSelector).toEqual({
      newInstall: { name: 'copy', clusterId: 'c1' },
    });
  });
});
