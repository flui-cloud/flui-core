jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({
  __esModule: true,
  default: () => ({ start: jest.fn(), stop: jest.fn(), text: '' }),
}));
jest.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
jest.mock('../../lib/config-storage', () => ({
  ConfigStorage: jest.fn().mockImplementation(() => ({
    getApiUrlOrThrow: () => 'https://api.example.test/api/v1',
    getApiKeyOrThrow: () => 'key',
  })),
}));
jest.mock('../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
const api = { get: jest.fn(), delete: jest.fn() };
jest.mock('../../lib/api-client', () => ({
  ApiClient: jest.fn().mockImplementation(() => api),
}));

import ProjectDelete from './delete';

const held = [{ id: 'i1', name: 'shop-k3x9q2', state: 'ready' }];
const refusal = Object.assign(new Error('This project is not empty.'), {
  statusCode: 409,
  details: { code: 'PROJECT_NOT_EMPTY', instances: held },
});
const PATH = '/projects/p1';
let states: string[];

async function run(...argv: string[]) {
  const lines: string[] = [];
  const command = new ProjectDelete(['web-team', '--yes', ...argv], {
    bin: 'flui',
    runHook: async () => ({ successes: [], failures: [] }),
  } as any);
  jest.spyOn(command, 'log').mockImplementation((line?: unknown) => {
    lines.push(String(line ?? ''));
  });
  const failure = await command.run().then(
    () => undefined,
    (error: Error) => error.message,
  );
  return { out: lines.join('\n'), failure };
}

beforeEach(() => {
  api.delete.mockReset().mockResolvedValue(undefined);
  states = [];
  api.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/projects')
      return [{ id: 'p1', name: 'Web team', slug: 'web-team' }];
    return { ...held[0], state: states.shift() ?? 'removed' };
  });
});

describe('flui project delete', () => {
  it('deletes an empty project as before', async () => {
    expect((await run()).out).toContain('Deleted web-team');
    expect(api.delete.mock.calls).toEqual([[PATH]]);
  });

  it('lists its temporary instances and stops there, even with --yes', async () => {
    api.delete.mockRejectedValue(refusal);
    const { out, failure } = await run();
    expect(out).toContain('shop-k3x9q2  ready');
    expect(failure).toContain('--remove-instances');
    expect(api.delete.mock.calls).toEqual([[PATH]]);
  });

  it('names them, waits until they are gone and then deletes the project', async () => {
    api.delete
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce({ deleted: false, waitingFor: held });
    states = ['removing', 'removing', 'removed'];
    const { out } = await run('--remove-instances');
    expect(api.delete.mock.calls).toEqual([
      [PATH],
      [PATH, { data: { removeInstances: ['i1'] } }],
      [PATH],
    ]);
    expect(out).toContain('Deleted web-team');
  });

  it('says that the project is still there when one does not go, or nobody waits', async () => {
    const refused = () =>
      api.delete
        .mockReset()
        .mockRejectedValueOnce(refusal)
        .mockResolvedValue({ deleted: false, waitingFor: held });
    refused();
    states = ['removal_blocked'];
    const stuck = await run('--remove-instances');
    expect(stuck.out).toContain('shop-k3x9q2 is not gone');
    expect(stuck.failure).toBeDefined();
    refused();
    const asked = await run('--remove-instances', '--no-wait');
    expect(asked.out).toContain('not deleted yet');
    expect(asked.failure).toBeUndefined();
    for (const { out } of [stuck, asked]) {
      expect(out).not.toContain('Deleted');
      expect(out).toContain('flui project delete web-team --yes');
    }
  });
});
