import { BackupDestinationsService } from './backup-destinations.service';

describe('deleting a destination that still holds backups', () => {
  const build = (metadata: Record<string, unknown>, held = 2, files = 0) => {
    const repo = {
      findById: async () => ({ id: 'd1', name: 'shelf', metadata }),
      delete: jest.fn(async () => undefined),
    };
    const service = new BackupDestinationsService(
      repo as never,
      {} as never,
      {} as never,
      {
        count: async () => held,
        manager: { query: async () => [{ files }] },
      } as never,
      {} as never,
    );
    return { service, repo };
  };

  it('tells the owner of the storage how to leave the files where they are', async () => {
    const { service, repo } = build({});
    await expect(service.delete('d1')).rejects.toThrow(
      'flui backup destination forget d1',
    );
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('says it also when the files are of Workspaces', async () => {
    const { service } = build({}, 0, 1);
    await expect(service.delete('d1')).rejects.toThrow(
      'flui backup destination forget d1',
    );
  });

  it('points to the full deletion for storage Flui made', async () => {
    const { service } = build({ autoProvisioned: true });
    await expect(service.delete('d1')).rejects.toThrow(
      'flui backup destination delete d1 --delete-data',
    );
  });

  it('deletes an empty one', async () => {
    const { service, repo } = build({}, 0);
    await service.delete('d1');
    expect(repo.delete).toHaveBeenCalledWith('d1');
  });
});
