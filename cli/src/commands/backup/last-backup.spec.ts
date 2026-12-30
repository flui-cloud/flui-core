jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
const spin = { succeed: jest.fn(), fail: jest.fn(), warn: jest.fn() };
jest.mock('ora', () => ({
  __esModule: true,
  default: () => {
    const spinner = { ...spin, stop: jest.fn(), start: () => spinner };
    return spinner;
  },
}));
jest.mock('../../lib/config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'https://api.example.test/api/v1',
    getApiKeyOrThrow: () => 'key',
  })),
}));
jest.mock('../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
jest.mock('../../lib/prompts', () => ({ confirmPrompt: jest.fn() }));
jest.mock('../../lib/cluster-listing', () => ({
  listClusters: async () => ({ clusters: [{ id: 'c1' }] }),
}));
const api = { get: jest.fn(), post: jest.fn(), delete: jest.fn() };
jest.mock('../../lib/api-client', () => ({
  ApiClient: jest.fn().mockImplementation(() => api),
}));

import { confirmPrompt } from '../../lib/prompts';
import PitrRestore from '../db/pitr-restore';
import BackupDelete from './delete';
import BackupList from './list';

const LAST = {
  id: 'art-1',
  engineClass: 'database',
  sizeBytes: '2048',
  createdAt: '2026-12-28T10:00:00.000Z',
  expiresAt: '2027-01-27T10:00:00.000Z',
  manifestSummary: {
    kind: 'last-backup',
    lastBackup: {
      code: 'k3x9q2',
      stack: 'Shop',
      component: 'db',
      pullRequest: { repository: 'acme/shop', number: 7 },
    },
  },
};
const FROM =
  'last backup of "db" in temporary instance k3x9q2 of "Shop", pull request #7 of acme/shop; deleted by itself 2027-01-27 10:00 UTC';

let lines: string[];
beforeEach(() => {
  jest.clearAllMocks();
  lines = [];
  jest.spyOn(console, 'log').mockImplementation((l) => void lines.push(`${l}`));
  for (const Cmd of [PitrRestore, BackupDelete, BackupList]) {
    jest
      .spyOn(Cmd.prototype, 'log')
      .mockImplementation((l) => void lines.push(`${l}`));
  }
  api.get.mockResolvedValue([LAST]);
});
const asks = (...answers: boolean[]) =>
  answers.forEach((a) => jest.mocked(confirmPrompt).mockResolvedValueOnce(a));

it('lists where one comes from and when it goes', async () => {
  await BackupList.run(['--cluster', 'c1']);
  expect(lines.join('\n')).toContain(FROM);
});

describe('flui backup delete', () => {
  it('names the instance in the question, and deletes nothing without a yes', async () => {
    asks(false);
    await BackupDelete.run(['art-1']);
    expect(jest.mocked(confirmPrompt).mock.calls[0][0]).toContain(FROM);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('says when it is not deleted yet', async () => {
    api.delete.mockResolvedValueOnce({ deleted: true, reason: null });
    await BackupDelete.run(['art-1', '--yes']);
    expect(api.delete.mock.calls[0][0]).toBe('/backup-artifacts/art-1');
    expect(spin.succeed).toHaveBeenCalled();
    const reason = 'Its storage did not answer.';
    api.delete.mockResolvedValueOnce({ deleted: false, reason });
    await expect(BackupDelete.run(['art-1', '--yes'])).rejects.toMatchObject({
      oclif: { exit: 1 },
    });
    expect(spin.warn).toHaveBeenCalledWith(reason);
  });
});

describe('flui db pitr-restore --artifact', () => {
  const refusal = Object.assign(new Error('It comes from k3x9q2.'), {
    details: { code: 'BACKUP_FROM_TEMPORARY_INSTANCE' },
  });
  const ASKED = ['--artifact', 'art-1', '--name', 'back'];
  const sent = () => api.post.mock.calls.map(([, body]) => body);

  it('shows where it comes from, and goes on only with a second yes', async () => {
    api.post.mockRejectedValueOnce(refusal);
    asks(true, false);
    await PitrRestore.run(ASKED);
    expect(lines.join('\n')).toContain('It comes from k3x9q2.');
    expect(sent()).toEqual([{ name: 'back' }]);

    api.post.mockRejectedValueOnce(refusal);
    api.post.mockResolvedValueOnce({ id: 'r1', status: 'pending' });
    asks(true, true);
    await PitrRestore.run(ASKED);
    expect(sent().at(-1)).toEqual({
      name: 'back',
      fromTemporaryInstance: true,
    });
  });

  it('is not answered by --yes, which says how to go on', async () => {
    api.post.mockRejectedValueOnce(refusal);
    await expect(PitrRestore.run([...ASKED, '--yes'])).rejects.toThrow(
      /--from-temporary-instance/,
    );
    api.post.mockResolvedValueOnce({ id: 'r1', status: 'pending' });
    await PitrRestore.run([...ASKED, '--yes', '--from-temporary-instance']);
    expect(sent().at(-1)).toEqual({
      name: 'back',
      fromTemporaryInstance: true,
    });
  });
});
