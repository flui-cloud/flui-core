import { IsNull, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';
import { ApplicationStatus } from '../applications/enums/application-status.enum';
import { CrashCategory } from '../scaling/enums/crash-category.enum';
import { NO_ENDPOINT_PATTERN_KEY } from '../scaling/services/recovery.core';
import { ProblemsService } from './problems.service';

const noAddress = {
  id: 'd1',
  applicationId: 'a1',
  category: CrashCategory.UNKNOWN,
  patternMatchedKey: NO_ENDPOINT_PATTERN_KEY,
  severity: 'critical',
  createdAt: new Date('2026-12-29T10:00:00Z'),
  resolvedAt: null,
};

const service = (status: ApplicationStatus | null) =>
  new ProblemsService(
    { find: jest.fn().mockResolvedValue([noAddress]) } as never,
    { find: jest.fn().mockResolvedValue([]) } as never,
    {
      findOne: jest
        .fn()
        .mockResolvedValue(status && { id: 'a1', name: 'web', status }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
  );

describe('the problems of an application', () => {
  it('misses its address while it runs, and not while it is stopped', async () => {
    const running = await service(ApplicationStatus.RUNNING).ofApplication(
      'a1',
      {},
    );
    expect(running.problems.map((p) => p.cause)).toEqual(['unreachable']);
    const stopped = await service(ApplicationStatus.STOPPED).ofApplication(
      'a1',
      {},
    );
    expect(stopped).toMatchObject({ problems: [], open: 0 });
  });

  it('says that it does not know an application that is not there', async () => {
    await expect(service(null).ofApplication('a1', {})).rejects.toThrow(
      'not found',
    );
  });
});

it('asks only for what was going on in the time it is given', async () => {
  const diagnoses = { find: jest.fn().mockResolvedValue([]) };
  const alerts = { find: jest.fn().mockResolvedValue([]) };
  const apps = [{ id: 'a1', name: 'web', clusterId: 'c1' }];
  const problems = new ProblemsService(
    diagnoses as never,
    alerts as never,
    { find: async () => apps } as never,
    { find: async () => [] } as never,
    { filterReadable: async () => apps } as never,
    { mayHear: async () => true } as never,
  );
  const [from, to] = [1_000, 2_000];
  await problems.list(
    { userId: 'u1' } as never,
    { status: 'all' },
    { from, to },
  );
  const began = LessThanOrEqual(new Date(to));
  const over = [IsNull(), MoreThanOrEqual(new Date(from))];
  expect(diagnoses.find.mock.calls[0][0].where).toEqual(
    over.map((resolvedAt) =>
      expect.objectContaining({ createdAt: began, resolvedAt }),
    ),
  );
  const [ofApps, ofServers] = alerts.find.mock.calls.map(([q]) => q.where);
  expect(ofApps).toHaveLength(2);
  expect(ofServers).toHaveLength(4);
  for (const where of [...ofApps, ...ofServers]) {
    expect(where.startsAt).toEqual(began);
  }
});
