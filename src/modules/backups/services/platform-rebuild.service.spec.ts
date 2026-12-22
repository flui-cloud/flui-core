import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { PlatformRebuildService } from './platform-rebuild.service';

function setup(row: Record<string, any> | null) {
  const repo = {
    findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      if (!row) return null;
      if (where.status && where.status !== row.status) return null;
      return row;
    }),
    save: jest.fn(async (r: unknown) => r),
  };
  return { repo, service: new PlatformRebuildService(repo as never) };
}

const rebuildRow = () => ({
  id: 'op-1',
  operationType: OperationType.REBUILD_INSTALLATION,
  status: OperationStatus.IN_PROGRESS,
  startedAt: new Date('2026-12-21T09:00:00Z'),
  metadata: {
    rebuild: {
      id: 'rb-1',
      lostClusterId: 'lost',
      takenAt: null,
      done: {
        apply: 't',
        login: 't',
        'ssh-ca': 't',
        zones: 't',
        plan: 't',
        rebuild: 't',
        verify: 't',
      },
    },
  },
});

describe('PlatformRebuildService', () => {
  it('has nothing to show on an installation never rebuilt', async () => {
    await expect(setup(null).service.current()).resolves.toBeNull();
  });

  it('completes the operation when close is recorded', async () => {
    const { service, repo } = setup(rebuildRow());
    const view = await service.report('op-1', 'close');
    expect(view.completed).toBe(true);
    expect(view.next).toBeNull();
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: OperationStatus.COMPLETED,
        progress: 100,
      }),
    );
  });

  it('keeps the error of a failed step on the operation', async () => {
    const { service, repo } = setup(rebuildRow());
    const view = await service.report('op-1', 'close', 'files still open');
    expect(view.error).toMatchObject({
      step: 'close',
      message: 'files still open',
    });
    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: OperationStatus.IN_PROGRESS,
        errorMessage: 'files still open',
      }),
    );
  });

  it('refuses a step the installation does not record, and an unknown rebuild', async () => {
    await expect(
      setup(rebuildRow()).service.report('op-1', 'open'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      setup(null).service.report('op-1', 'login'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
