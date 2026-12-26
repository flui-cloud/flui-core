import { OperationStatus } from '../../servers/entities/infrastructure-operations.entity';
import { pauseMinutes, removalHold } from './removal-hold';

const at = (time: string) => new Date(`2026-12-26T${time}Z`);

const row = (status: OperationStatus, time: string) => ({
  status,
  createdAt: at(time),
  updatedAt: at(time),
  errorMessage: 'could not be drained',
});

const repo = (rows: unknown[]) => ({ find: async () => rows }) as never;

describe('removalHold', () => {
  it('waits longer after every failure in a row, up to an hour', () => {
    expect([1, 2, 3, 4, 5, 9].map(pauseMinutes)).toEqual([
      5, 10, 20, 40, 60, 60,
    ]);
  });

  it('holds the next try, and lets it through once the pause is over', async () => {
    const rows = [
      row(OperationStatus.FAILED, '08:10:00'),
      row(OperationStatus.FAILED, '08:00:00'),
      row(OperationStatus.COMPLETED, '07:00:00'),
      row(OperationStatus.FAILED, '06:00:00'),
    ];
    expect(
      await removalHold(repo(rows), 'c1', null, at('08:15:00')),
    ).toMatchObject({ until: at('08:20:00'), error: 'could not be drained' });
    expect(
      await removalHold(repo(rows), 'c1', null, at('08:21:00')),
    ).toBeNull();
  });

  it('holds nothing after a removal that went through, or once a person asks', async () => {
    const done = [
      row(OperationStatus.COMPLETED, '08:10:00'),
      row(OperationStatus.FAILED, '08:09:00'),
    ];
    expect(
      await removalHold(repo(done), 'c1', null, at('08:11:00')),
    ).toBeNull();
    const failed = [row(OperationStatus.FAILED, '08:10:00')];
    expect(
      await removalHold(repo(failed), 'c1', at('08:11:00'), at('08:12:00')),
    ).toBeNull();
  });
});
