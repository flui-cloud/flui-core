jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DbPitrService } from './db-pitr.service';

interface Given {
  clusterExists?: boolean;
  summary?: Record<string, unknown>;
  app?: unknown;
  projectExists?: boolean;
}

function build(opts: Given = {}) {
  const artifact = {
    id: 'art-1',
    backupJobId: 'job-1',
    clusterId: 'c-old',
    engineClass: 'database',
    manifestSummary: opts.summary,
    locations: [{ role: 'primary', destinationId: 'dest-1' }],
  };
  const restoreJobs = { create: jest.fn().mockResolvedValue({ id: 'rj-1' }) };
  const appRepo = {
    findOne: jest.fn().mockResolvedValue(opts.app ?? null),
    manager: {
      getRepository: () => ({
        exists: jest.fn().mockResolvedValue(opts.projectExists ?? true),
      }),
    },
  };
  const service = new DbPitrService(
    appRepo as never,
    { findArtifact: jest.fn().mockResolvedValue(artifact) } as never,
    null as never,
    restoreJobs as never,
    null as never,
    {
      exists: jest.fn().mockResolvedValue(opts.clusterExists ?? true),
    } as never,
  );
  return { service, restoreJobs, appRepo };
}

describe('DbPitrService.restoreArtifact — a database that no longer exists', () => {
  it('restores from the backup without looking for the deleted application', async () => {
    const { service, restoreJobs, appRepo } = build();
    await service.restoreArtifact('u1', 'art-1', { name: 'pg-back' });
    expect(appRepo.findOne).not.toHaveBeenCalled();
    expect(restoreJobs.create).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({
        artifactId: 'art-1',
        targetKind: 'database',
        targetClusterId: 'c-old',
        targetSelector: { newInstall: { name: 'pg-back', clusterId: 'c-old' } },
      }),
      { projectId: undefined },
    );
  });

  it.each<[string, Given, string | undefined]>([
    [
      'the project of the database while it is there',
      {
        summary: { applicationId: 'db' },
        app: { id: 'db', projectId: 'p-shop' },
      },
      'p-shop',
    ],
    [
      'the project written on the backup once the database is gone',
      { summary: { applicationId: 'db', source: { projectId: 'p-shop' } } },
      'p-shop',
    ],
    [
      'no project when that one is gone too',
      {
        summary: { applicationId: 'db', source: { projectId: 'p-shop' } },
        projectExists: false,
      },
      undefined,
    ],
  ])('lands in %s, and asks leave for it', async (_what, given, projectId) => {
    const { service, restoreJobs } = build(given);
    const authorize = jest.fn();
    await service.restoreArtifact(
      'u1',
      'art-1',
      { name: 'pg-back' },
      authorize,
    );
    expect(authorize).toHaveBeenCalledWith({ clusterId: 'c-old', projectId });
    expect(restoreJobs.create.mock.calls[0][2]).toEqual({ projectId });
  });

  it('lands in the personal project of whoever may not add to that of the database', async () => {
    const { service, restoreJobs } = build({
      summary: { applicationId: 'db' },
      app: { id: 'db', projectId: 'p-shop' },
    });
    const only = (refused: unknown) =>
      jest.fn(async ({ projectId }: { projectId?: string }) => {
        if (projectId === refused) throw new ForbiddenException('no');
      });
    const ask = (authorize: ReturnType<typeof only>) =>
      service.restoreArtifact('u1', 'art-1', { name: 'x' }, authorize);
    await ask(only('p-shop'));
    expect(restoreJobs.create.mock.calls[0][2]).toEqual({
      projectId: undefined,
    });
    const nowhere = jest.fn().mockRejectedValue(new ForbiddenException('no'));
    await expect(ask(nowhere)).rejects.toThrow(ForbiddenException);
    expect(restoreJobs.create).toHaveBeenCalledTimes(1);
  });

  it('asks for a cluster when the source cluster is gone', async () => {
    const { service } = build({ clusterExists: false });
    await expect(
      service.restoreArtifact('u1', 'art-1', { name: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
