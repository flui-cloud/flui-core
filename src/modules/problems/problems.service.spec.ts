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
