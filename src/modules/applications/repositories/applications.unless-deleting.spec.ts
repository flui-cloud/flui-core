import { IsNull } from 'typeorm';
import { ApplicationStatus } from '../enums/application-status.enum';
import { ApplicationsRepository } from './applications.repository';

describe('a write that must not touch an application being deleted', () => {
  it('leaves out, in the write itself, those on their way out', async () => {
    const update = jest.fn(async (..._args: unknown[]) => ({ affected: 1 }));
    const repository = new ApplicationsRepository({ update } as never);

    await expect(
      repository.updateUnlessDeleting('a1', {
        status: ApplicationStatus.FAILED,
      }),
    ).resolves.toBe(true);

    const [criteria] = update.mock.calls[0] as [Record<string, any>];
    expect(criteria).toMatchObject({ id: 'a1', deletedAt: IsNull() });
    expect(criteria.status.type).toBe('not');
    expect(criteria.status.child.value).toEqual(
      expect.arrayContaining([
        ApplicationStatus.DELETING,
        ApplicationStatus.DELETED,
      ]),
    );
  });

  it('says so when nothing was written', async () => {
    const repository = new ApplicationsRepository({
      update: async () => ({ affected: 0 }),
    } as never);
    await expect(repository.updateUnlessDeleting('a1', {})).resolves.toBe(
      false,
    );
  });
});
