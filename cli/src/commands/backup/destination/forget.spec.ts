jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
const spin = { succeed: jest.fn(), fail: jest.fn() };
jest.mock('ora', () => ({
  __esModule: true,
  default: () => {
    const spinner = { ...spin, stop: jest.fn(), start: () => spinner };
    return spinner;
  },
}));
jest.mock('../../../lib/config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'https://api.example.test/api/v1',
    getApiKeyOrThrow: () => 'key',
  })),
}));
jest.mock('../../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
jest.mock('../../../lib/prompts', () => ({
  confirmPrompt: jest.fn(),
  confirmByTypingPrompt: jest.fn(),
}));
const api = { get: jest.fn(), delete: jest.fn() };
jest.mock('../../../lib/api-client', () => ({
  ApiClient: jest.fn().mockImplementation(() => api),
}));

import { confirmByTypingPrompt, confirmPrompt } from '../../../lib/prompts';
import BackupDestinationForget from './forget';

const PLAN = {
  destinationId: 'd1',
  name: 'shelf',
  bucket: 'my-space',
  pathPrefix: 'flui',
  refusal: null as string | null,
  usedBy: [],
  backups: 3,
  platformBackups: 0,
  workspaceBackups: 1,
  encrypted: { fluiKey: 2, ownPassphrase: 1, keyFile: 0 },
  schedulesRemoved: ['old nightly'],
  ownBackupOn: false,
};
const RESULT = {
  destinationId: 'd1',
  name: 'shelf',
  bucket: 'my-space',
  pathPrefix: 'flui',
  backupsForgotten: 3,
  schedulesRemoved: 1,
  kept: true,
};

let lines: string[];
const tty = process.stdin.isTTY;
beforeEach(() => {
  jest.clearAllMocks();
  lines = [];
  jest
    .spyOn(BackupDestinationForget.prototype, 'log')
    .mockImplementation((l) => void lines.push(`${l}`));
  process.stdin.isTTY = true;
  api.get.mockResolvedValue(PLAN);
  api.delete.mockResolvedValue(RESULT);
});
afterAll(() => {
  process.stdin.isTTY = tty;
});

describe('flui backup destination forget', () => {
  it('shows what is lost, asks for the name, then removes it', async () => {
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    await BackupDestinationForget.run(['d1']);
    const shown = lines.join('\n');
    expect(shown).toContain('stay in my-space/flui, none is deleted');
    expect(shown).toContain(
      '3 backups cannot be restored until you connect this storage again',
    );
    expect(shown).toContain('old nightly removed too');
    expect(shown).toContain('Flui keeps the password aside');
    expect(shown).toContain('flui backup platform setup');
    expect(jest.mocked(confirmByTypingPrompt).mock.calls[0][1]).toBe('shelf');
    expect(api.delete).toHaveBeenCalledWith('/backup-destinations/d1/forget');
    expect(shown).toContain('files left in my-space/flui');
  });

  it('says what deleting the password means, and asks the API for it', async () => {
    api.get.mockImplementation(async (path: string) =>
      path.endsWith('/kept') ? [] : PLAN,
    );
    await BackupDestinationForget.run(['d1', '--for-good', '--yes']);
    const shown = lines.join('\n');
    expect(shown).toContain('files can never be opened again');
    expect(shown).not.toContain('keeps the password aside');
    expect(api.delete).toHaveBeenCalledWith(
      '/backup-destinations/d1/forget?forGood=true',
    );
  });

  it('deletes what is kept of a storage already removed', async () => {
    api.get.mockResolvedValue([
      {
        id: 'd1',
        name: 'shelf',
        bucket: 'my-space',
        pathPrefix: null,
        backups: 3,
        keptAt: '2027-01-01T10:00:00.000Z',
      },
    ]);
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(true);
    await BackupDestinationForget.run(['d1', '--for-good']);
    expect(lines.join('\n')).toContain('3 backups, removed on 2027-01-01');
    expect(api.delete).toHaveBeenCalledWith('/backup-destinations/kept/d1');
  });

  it('removes nothing when the answer is no', async () => {
    jest.mocked(confirmByTypingPrompt).mockResolvedValue(false);
    await BackupDestinationForget.run(['d1']);
    expect(api.delete).not.toHaveBeenCalled();
    expect(lines).toContain('Cancelled');
  });

  it('asks only yes or no when no backup is lost', async () => {
    api.get.mockResolvedValue({ ...PLAN, backups: 0 });
    jest.mocked(confirmPrompt).mockResolvedValue(true);
    await BackupDestinationForget.run(['d1']);
    expect(confirmByTypingPrompt).not.toHaveBeenCalled();
    expect(api.delete).toHaveBeenCalled();
  });

  it('says what uses it and stops, even with --yes', async () => {
    api.get.mockResolvedValue({ ...PLAN, refusal: 'shelf is still in use' });
    await expect(BackupDestinationForget.run(['d1', '--yes'])).rejects.toThrow(
      'shelf is still in use',
    );
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('wants --yes where nobody can answer', async () => {
    process.stdin.isTTY = false;
    await expect(BackupDestinationForget.run(['d1'])).rejects.toThrow('--yes');
    expect(api.delete).not.toHaveBeenCalled();
    await BackupDestinationForget.run(['d1', '--yes']);
    expect(api.delete).toHaveBeenCalled();
  });
});
