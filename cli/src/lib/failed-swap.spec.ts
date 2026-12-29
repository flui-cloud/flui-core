jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({
  __esModule: true,
  default: () => {
    const spinner: any = { stop: jest.fn(), fail: jest.fn() };
    spinner.succeed = jest.fn();
    spinner.start = () => spinner;
    return spinner;
  },
}));
jest.mock('./resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c1' }),
}));

import AppBackupRestore from '../commands/app/backup/restore';
import AppSnapshotRestore from '../commands/app/snapshot/restore';
import { ApiError } from './api-client';
import { CliAppService } from './services/cli-app.service';
import { VolumeBackupClient } from './volume-backup-client';

const APP = { id: 'a1', name: 'shop-db' };
const CLAIM = 'data-shop-db-0-restored-1';
const IN_USE = 'quota exceeded. The restored data is in use all the same.';
const BACKUP = '3f2a91c0-0000-4000-8000-000000000001';

afterEach(() => jest.restoreAllMocks());

describe.each([
  ['snapshot restore', AppSnapshotRestore, ['shop-db', 'snap-1', '--swap']],
  [
    'backup restore',
    AppBackupRestore,
    ['shop-db', BACKUP, '--swap', '--volume', 'data'],
  ],
])('flui app %s, when the swap fails', (_name, Restore, argv) => {
  const failing = async (error: Error, kept?: Error) => {
    const deleteSpareVolume = jest.fn(async () => {
      if (kept) throw kept;
    });
    jest.spyOn(CliAppService, 'create').mockResolvedValue({
      getAppByName: async () => APP,
      restoreAppSnapshot: async () => ({ newPvcName: CLAIM }),
      swapAppVolume: jest.fn().mockRejectedValue(error),
      deleteSpareVolume,
    } as never);
    jest.spyOn(VolumeBackupClient, 'create').mockReturnValue({
      list: async () => [{ id: BACKUP, restorable: true }],
      restore: async () => ({ newPvcName: CLAIM, replaces: 'data' }),
    } as never);
    const printed: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((line) => {
      printed.push(String(line));
    });
    const command = new (Restore as typeof AppSnapshotRestore)(argv, {
      runHook: async () => ({ successes: [], failures: [] }),
    } as never);
    await expect(command.run()).rejects.toThrow();
    return { deleteSpareVolume, said: printed.join('\n') };
  };

  it('removes the restored volume when it was refused and is not used', async () => {
    const { deleteSpareVolume, said } = await failing(
      new ApiError('It has no volume of that name.', 400),
    );
    expect(deleteSpareVolume).toHaveBeenCalledWith(APP.id, CLAIM);
    expect(said).toContain(`Removed the restored volume ${CLAIM}`);
  });

  it.each(['RESTORED_DATA_IN_USE', 'VOLUME_SWAP_UNFINISHED'])(
    'removes nothing when the application is not as it was, and says only that: %s',
    async (code) => {
      const { deleteSpareVolume, said } = await failing(
        new ApiError(IN_USE, 400, { code }),
      );
      expect(deleteSpareVolume).not.toHaveBeenCalled();
      expect(said).toContain(`Error: ${IN_USE}`);
      expect(said).not.toMatch(/still there|Removed|Later/);
    },
  );

  it.each([
    [404, false],
    [500, true],
  ])(
    'says that it is still there only when it can be: %s',
    async (status, isThere) => {
      const { said } = await failing(
        new ApiError('admission refused.', 400),
        new ApiError('It could not be removed.', status),
      );
      expect(said.includes('is still there')).toBe(isThere);
    },
  );

  it('keeps it for later when it cannot be used yet', async () => {
    const { deleteSpareVolume, said } = await failing(
      new ApiError('A copy still has the volume.', 409),
    );
    expect(deleteSpareVolume).not.toHaveBeenCalled();
    expect(said).toContain(
      `flui app snapshot swap shop-db ${CLAIM} --volume data`,
    );
  });

  it.each([
    ['nobody answered', new ApiError('No answer.')],
    ['something in between gave up', new ApiError('Gateway timeout', 504)],
  ])('removes nothing when %s', async (_what, error) => {
    const { deleteSpareVolume, said } = await failing(error);
    expect(deleteSpareVolume).not.toHaveBeenCalled();
    expect(said).toContain('is not known, so nothing was removed');
  });
});
