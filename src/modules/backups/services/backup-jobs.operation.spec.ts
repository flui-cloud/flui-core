jest.mock('@kubernetes/client-node', () => ({}));

import { BackupJobsService } from './backup-jobs.service';
import { BackupJobStatus } from '../enums/backup-job.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

describe('the operation of a backup job', () => {
  const jobs = {
    update: jest.fn(),
    findById: jest.fn(async () => ({ infrastructureOperationId: 'op-1' })),
  };
  const operations = { update: jest.fn() };
  const service = new BackupJobsService(
    jobs as never,
    {} as never,
    {} as never,
    operations as never,
    {} as never,
  );

  beforeEach(() => jest.clearAllMocks());

  it.each([
    [BackupJobStatus.COMPLETED, OperationStatus.COMPLETED],
    [BackupJobStatus.FAILED, OperationStatus.FAILED],
  ])('is closed when the job is %s', async (status, closed) => {
    await service.update('job-1', { status });
    expect(operations.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'op-1' }),
      expect.objectContaining({ status: closed }),
    );
  });

  it('stays open while the job runs', async () => {
    await service.update('job-1', { status: BackupJobStatus.RUNNING });
    expect(operations.update).not.toHaveBeenCalled();
  });
});
