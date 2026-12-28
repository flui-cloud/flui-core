import { ApplicationsRepository } from './applications.repository';
import { ApplicationStatus } from '../enums/application-status.enum';

/** One row, and an update that matches it the way the conditions say. */
function harness(status: ApplicationStatus) {
  const row: Record<string, any> = {
    id: 'app-1',
    status,
    deletedAt: null,
    desiredImageGeneration: 4,
  };
  const update = jest.fn(async (where: any, data: any) => {
    const excluded: string[] = where?.status?.value ?? [];
    if (typeof where === 'object' && excluded.includes(row.status)) {
      return { affected: 0 };
    }
    for (const [key, value] of Object.entries(data)) {
      row[key] =
        typeof value === 'function' ? row[key] + 1 : (value as unknown);
    }
    return { affected: 1 };
  });
  const repository = new ApplicationsRepository({
    update,
    findOne: jest.fn(async () => row),
  } as never);
  return { row, repository };
}

describe('writing the status of an application', () => {
  it('never takes one being deleted back to life', async () => {
    const t = harness(ApplicationStatus.DELETING);
    await t.repository.updateStatus('app-1', ApplicationStatus.RUNNING);
    await t.repository.update('app-1', { status: ApplicationStatus.FAILED });
    expect(
      await t.repository.updateUnlessDeleting('app-1', {
        status: ApplicationStatus.RUNNING,
      }),
    ).toBe(false);
    expect(t.row.status).toBe(ApplicationStatus.DELETING);
  });

  it('goes through for any other application', async () => {
    const t = harness(ApplicationStatus.UPDATING);
    await t.repository.updateStatus('app-1', ApplicationStatus.RUNNING);
    expect(t.row.status).toBe(ApplicationStatus.RUNNING);
  });

  it('still lets a retired row be taken over', async () => {
    const t = harness(ApplicationStatus.DELETED);
    await t.repository.update('app-1', {
      status: ApplicationStatus.RUNNING,
      deletedAt: null,
    });
    expect(t.row.status).toBe(ApplicationStatus.RUNNING);
  });

  it('raises the generation when a deletion begins, once', async () => {
    const t = harness(ApplicationStatus.RUNNING);
    expect(await t.repository.beginDeletion('app-1')).toBe(true);
    expect(await t.repository.beginDeletion('app-1')).toBe(false);
    expect(t.row.desiredImageGeneration).toBe(5);
  });
});
