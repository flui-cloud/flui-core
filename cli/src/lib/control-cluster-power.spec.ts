jest.mock('chalk', () => ({
  __esModule: true,
  default: { dim: (text: string) => text },
}));
jest.mock('ora', () => ({
  __esModule: true,
  default: () => ({
    start: () => ({ succeed: jest.fn(), fail: jest.fn() }),
  }),
}));

import {
  isOff,
  isRunning,
} from 'src/modules/infrastructure/clusters/utils/server-power.util';
import {
  everyServer,
  readServerStates,
  switchServers,
} from './control-cluster-power';

const cluster = {
  nodes: [
    { serverName: 'main-1', providerResourceId: 'a' },
    { serverName: 'main-2', providerResourceId: 'b' },
  ],
} as never;

const provider = (states: Record<string, string | Error | null>) => ({
  getServerDetailsAsDto: jest.fn(async (id: string) => {
    const said = states[id];
    if (said instanceof Error) throw said;
    return said ? ({ status: said } as never) : null;
  }),
});

describe('control cluster power', () => {
  it.each(['off', 'stopped', 'Stopped'])('reads %s as off', async (word) => {
    const states = await readServerStates(
      provider({ a: word, b: 'off' }),
      cluster,
    );
    expect(everyServer(states, isOff)).toBe(true);
  });

  it('is not all off while one runs', async () => {
    const states = await readServerStates(
      provider({ a: 'off', b: 'running' }),
      cluster,
    );
    expect(everyServer(states, isOff)).toBe(false);
    expect(everyServer(states, isRunning)).toBe(false);
  });

  it.each([new Error('refused'), null])(
    'never takes a server it could not read for one that is off',
    async (silence) => {
      const none = await readServerStates(
        provider({ a: silence, b: silence }),
        cluster,
      );
      expect(everyServer(none, isOff)).toBe(false);
      const one = await readServerStates(
        provider({ a: 'off', b: silence }),
        cluster,
      );
      expect(everyServer(one, isOff)).toBe(false);
      expect(one.unread).toEqual(['main-2']);
    },
  );

  it('counts the servers it could not switch', async () => {
    jest.spyOn(console, 'log').mockImplementation();
    const run = jest.fn(async (id: string) => {
      if (id === 'b') throw new Error('refused');
    });
    const servers = ['a', 'b', 'c'].map((id) => ({
      id,
      name: id,
      status: id === 'c' ? 'stopped' : 'running',
    }));
    expect(
      await switchServers(servers, {
        doing: 'Powering off',
        done: 'powered off',
        failed: 'Failed to power off',
        already: 'already stopped',
        skip: (server) => isOff(server.status),
        run,
      }),
    ).toEqual({ changed: 1, failed: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    jest.restoreAllMocks();
  });
});
