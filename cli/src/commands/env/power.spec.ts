jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => {
  const spinner: any = {};
  for (const word of ['start', 'succeed', 'fail', 'warn']) {
    spinner[word] = () => spinner;
  }
  return { __esModule: true, default: () => spinner };
});
jest.mock('../../lib/context-banner', () => ({
  printContextBanner: jest.fn(),
}));
jest.mock('../../lib/nest-app', () => ({
  getNestApp: jest.fn(),
  closeNestApp: jest.fn(),
}));

import { ProviderFactory } from 'src/modules/providers/core/factories/provider.factory';
import { getNestApp } from '../../lib/nest-app';
import { CliClusterRepository } from '../../lib/repositories/cli-cluster.repository';
import { CliControlClusterService } from '../../services/cli-control-cluster.service';
import EnvRestart from './restart';
import EnvStop from './stop';

function installation(status: string, servers: Record<string, string | null>) {
  const cluster = {
    id: 'c',
    name: 'control',
    provider: 'scaleway',
    status,
    nodes: Object.keys(servers).map((id) => ({
      serverName: id,
      providerResourceId: id,
    })),
  };
  const provider = {
    getServerDetailsAsDto: async (id: string) =>
      servers[id] && { status: servers[id] },
    powerOffServer: jest.fn(async (_id: string) => undefined),
    powerOnServer: jest.fn(async (_id: string) => undefined),
  };
  const getProvider = jest.fn(() => provider);
  const healthy = {
    prometheus: 'healthy',
    grafana: 'healthy',
    loki: 'healthy',
  };
  const services = new Map<unknown, unknown>([
    [
      CliControlClusterService,
      {
        getControlCluster: async () => cluster,
        checkObservabilityServices: async () => healthy,
      },
    ],
    [CliClusterRepository, { save: jest.fn() }],
    [ProviderFactory, { getProvider }],
  ]);
  jest
    .mocked(getNestApp)
    .mockResolvedValue({
      get: (token: unknown) => services.get(token),
    } as never);
  return { cluster, provider, getProvider };
}

const run = (command: typeof EnvStop | typeof EnvRestart) =>
  new command([], {} as never).run();

describe('stopping and restarting the control cluster', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation();
    jest
      .spyOn(EnvRestart.prototype as any, 'sleep')
      .mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('stops what runs, on the provider of the cluster', async () => {
    const { cluster, provider, getProvider } = installation('ready', {
      a: 'running',
      b: 'stopped',
    });
    await run(EnvStop);
    expect(getProvider).toHaveBeenCalledWith('scaleway');
    expect(provider.powerOffServer.mock.calls).toEqual([['a']]);
    expect(cluster.status).toBe('stopped');
  });

  it('does not record a stop when a server could not be read', async () => {
    const { cluster, provider } = installation('ready', {
      a: 'running',
      b: null,
    });
    await expect(run(EnvStop)).rejects.toThrow();
    expect(provider.powerOffServer).toHaveBeenCalledTimes(1);
    expect(cluster.status).toBe('ready');
  });

  it('does not record a stop the provider refused', async () => {
    const { cluster, provider } = installation('ready', { a: 'running' });
    provider.powerOffServer.mockRejectedValue(new Error('refused'));
    await expect(run(EnvStop)).rejects.toThrow();
    expect(cluster.status).toBe('ready');
  });

  it('starts what is off and records it', async () => {
    const { cluster, provider } = installation('stopped', {
      a: 'stopped',
      b: 'running',
    });
    await run(EnvRestart);
    expect(provider.powerOnServer.mock.calls).toEqual([['a']]);
    expect(cluster.status).toBe('ready');
  });

  it('does not record a start when no server could be read', async () => {
    const { cluster, provider } = installation('stopped', { a: null });
    await expect(run(EnvRestart)).rejects.toThrow();
    expect(provider.powerOnServer).not.toHaveBeenCalled();
    expect(cluster.status).toBe('stopped');
  });
});
