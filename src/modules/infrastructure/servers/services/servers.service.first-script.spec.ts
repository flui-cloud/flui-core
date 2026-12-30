jest.mock('@kubernetes/client-node', () => ({}));

import { ServersService } from './servers.service';

const config = {
  name: 'shop-master',
  provider: 'north',
  user_data: '#!/bin/bash',
  labels: [{ key: 'flui-cluster-id', value: 'c1' }],
};

function setup(over: { overSsh?: boolean; there?: boolean; wired?: boolean }) {
  const { overSsh = true, there = false, wired = true } = over;
  const server = {
    id: 's1',
    name: config.name,
    private_ip: '192.168.1.50',
    status: 'running',
    labels: { 'flui-cluster-id': 'c1' },
  };
  const provider = {
    firstScriptOverSsh: overSsh ? { user: 'ubuntu' } : undefined,
    listServersAsDto: async () => (there ? [server] : []),
    getServerDetailsAsDto: async () => server,
    getServerStatus: async () => 'running',
    createServer: jest.fn(async () => ({ serverId: 's1' })),
  };
  const start = jest.fn();
  const service = new ServersService(
    { update: jest.fn(), findOne: async () => null, save: jest.fn() } as never,
    {} as never,
    { getProvider: () => provider } as never,
    {} as never,
    {
      getSSHKeysAsProviderInfo: async () => ({ infos: [], entities: [] }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    wired ? ({ start } as never) : undefined,
  );
  Object.assign(service, {
    updateOperationStatus: jest.fn(),
    invalidateInstancesCache: jest.fn(),
    assertServerIsOurs: jest.fn(),
    applyFirewallsToExistingServer: jest.fn(),
  });
  const run = () =>
    service.processCreateServer({
      operationId: 'o1',
      config: { ...config, ssh_keys: ['key-1'] },
    } as never);
  return { run, start, provider };
}

describe('a provider that gives a new server no script', () => {
  it.each([
    ['made now', false],
    ['found by a second try', true],
  ])('has it sent to a server %s', async (_, there) => {
    const t = setup({ there });
    await t.run();
    expect(t.provider.createServer).toHaveBeenCalledTimes(there ? 0 : 1);
    expect(t.start).toHaveBeenCalledWith({
      name: 'shop-master',
      host: '192.168.1.50',
      user: 'ubuntu',
      keyId: 'key-1',
      script: '#!/bin/bash',
    });
  });

  it('fails when nobody can send it', async () => {
    await expect(setup({ wired: false }).run()).rejects.toThrow(
      'cannot be given its first script',
    );
  });

  it('is the only one it is sent for', async () => {
    const t = setup({ overSsh: false });
    await t.run();
    expect(t.start).not.toHaveBeenCalled();
  });
});
