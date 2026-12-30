jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('../lib/utils/tcp-port', () => ({
  checkTcpPort: jest.fn(async () => true),
}));

import { CliClusterCreatorService } from './cli-cluster-creator.service';

const SERVER = { k3sToken: 'server', k3sAgentToken: 'agent' };
const WORKER = { k3sToken: 'agent' };

/** Every way this computer installs a node, stopped once its script is asked for. */
function build(over: Record<string, unknown> = {}) {
  const stop = async () => {
    throw new Error('stop');
  };
  const generateMasterScript = jest.fn(stop) as jest.Mock;
  const generateWorkerScript = jest.fn(stop) as jest.Mock;
  const repository = {
    save: jest.fn(async (row: unknown) => row),
    create: (row: object) => ({ id: 'n1', ...row }),
    findOne: async () => ({ id: 'n1', serverName: 'lab-master' }),
  };
  const service = Object.create(CliClusterCreatorService.prototype) as any;
  Object.assign(service, {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    cliLoggerService: { writeLog: jest.fn() },
    clusterRepository: repository,
    nodeRepository: repository,
    operationRepository: repository,
    encryptionService: {
      decrypt: (v: string) => v.replace('sealed:', ''),
      encrypt: (v: string) => `sealed:${v}`,
    },
    k3sScriptService: { generateMasterScript, generateWorkerScript },
    caService: {
      getCaPublicKey: async () => 'pub',
      getCaPrivateKey: async () => 'priv',
    },
    sshService: {
      sshExecWithKey: async () => '10.0.0.3',
      runScriptWithCert: async () => undefined,
    },
    purgeService: { buildScript: () => '' },
    providerFactory: {
      getProvider: () => ({
        createServer: async () => ({ serverId: 's1', ipAddress: '10.0.0.2' }),
      }),
    },
    generateBootstrapKey: async () => ({ keyId: 'k1', privateKeyPath: '/k' }),
    decryptClusterSecrets: () => ({}),
    publishDomainRecords: async () => undefined,
    waitForObservabilityStackReady: async () => undefined,
    fetchKubeconfig: async () => 'kubeconfig',
    createApiCredentialsSecret: async () => undefined,
    revokeBootstrapKeys: async () => undefined,
    buildAdminApiClient: () => null,
    ...over,
  });
  return { service, generateMasterScript, generateWorkerScript, repository };
}

const cluster = (provider: string, metadata: object = {}) => ({
  id: 'c1',
  name: 'lab',
  provider,
  clusterType: 'control',
  masterIpAddress: '10.0.0.2',
  k3sTokenEncrypted: 'sealed:server',
  k3sAgentTokenEncrypted: 'sealed:agent' as string | null,
  sharedStorageEnabled: false,
  metadata,
});
const operation = (workerCount = 0) => ({
  id: 'op-1',
  metadata: { workerCount },
});
const tokensOf = (script: jest.Mock) => {
  const { k3sToken, k3sAgentToken } = script.mock.calls[0][0];
  return JSON.parse(JSON.stringify({ k3sToken, k3sAgentToken }));
};
const BYOS = { byos: { host: '10.0.0.2', keyPath: '/k' } };

describe('the token each node is given by this computer', () => {
  let release: jest.SpyInstance;
  beforeEach(() => {
    release = jest
      .spyOn(global, 'fetch')
      .mockImplementation(
        async () =>
          new Response('K3S_AGENT_TOKEN flui-system/a/K3S_AGENT_TOKEN'),
      );
  });
  afterEach(() => release.mockRestore());

  it('is both for a first server it buys', async () => {
    const t = build();
    await expect(
      t.service.createClusterSync(cluster('hetzner'), operation()),
    ).rejects.toThrow('stop');
    expect(tokensOf(t.generateMasterScript)).toEqual(SERVER);
  });

  it('is only the workers’ one for a worker it buys', async () => {
    const t = build();
    t.generateMasterScript.mockResolvedValue('#!/bin/bash');
    await expect(
      t.service.createClusterSync(cluster('hetzner'), operation(1)),
    ).rejects.toThrow('stop');
    expect(tokensOf(t.generateWorkerScript)).toEqual(WORKER);
  });

  it('is both for a first server of the person’s own', async () => {
    const t = build();
    await expect(
      t.service.createClusterSync(cluster('byos', BYOS), operation()),
    ).rejects.toThrow('stop');
    expect(tokensOf(t.generateMasterScript)).toEqual(SERVER);
  });

  it('is only the workers’ one for a worker of the person’s own', async () => {
    const t = build();
    await expect(
      t.service.joinWorkerByos({
        cluster: cluster('byos', BYOS),
        host: '10.0.0.3',
        port: 22,
        user: 'root',
        keyPath: '/k',
        masterIp: '10.0.0.2',
      }),
    ).rejects.toThrow('stop');
    expect(tokensOf(t.generateWorkerScript)).toEqual(WORKER);
  });

  it('is both again when the first server is installed again', async () => {
    const t = build();
    await expect(
      t.service.reinstallControlCluster(cluster('hetzner'), operation()),
    ).rejects.toThrow('stop');
    expect(tokensOf(t.generateMasterScript)).toEqual(SERVER);
  });

  it('goes back to one when what is installed again does not know the workers’', async () => {
    release.mockImplementation(async () => new Response('K3S_TOKEN a/b/c'));
    const t = build();
    const target = cluster('hetzner');
    await expect(
      t.service.reinstallControlCluster(target, operation()),
    ).rejects.toThrow('stop');
    expect(tokensOf(t.generateMasterScript)).toEqual({ k3sToken: 'server' });
    expect(target.k3sAgentTokenEncrypted).toBeNull();
    expect(t.repository.save).toHaveBeenCalledWith(target);
  });
});
