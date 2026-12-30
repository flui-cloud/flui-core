/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container, or of the test alone. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ByosNodeJoinService } from './byos-node-join.service';
import { ClusterType } from '../entities/cluster.entity';

describe('ByosNodeJoinService', () => {
  const ENV = process.env.API_BASE_URL;
  afterEach(() => {
    process.env.API_BASE_URL = ENV;
  });

  function setup({
    clusterType = ClusterType.WORKLOAD,
    fluiNetwork = '10.250.0.0/16' as string | null,
  } = {}) {
    process.env.API_BASE_URL = 'https://api.example.com/api/v1';
    const cluster: Record<string, any> = {
      id: 'c1',
      name: 'edge',
      provider: 'byos',
      clusterType,
      masterIpAddress: '203.0.113.10',
      masterPrivateIp: '10.250.0.5',
      k3sTokenEncrypted: 'enc',
      nipHostnameToken: 'warm-finch',
      nodes: [],
      metadata: fluiNetwork ? { vnetConfig: { subnetId: 'sub-flui' } } : {},
    };
    const clusters = {
      findOne: jest.fn(async () => cluster),
      save: jest.fn(async (c: Record<string, any>) =>
        Object.assign(cluster, c),
      ),
    };
    const subnets = {
      findOne: jest.fn(async () =>
        fluiNetwork
          ? { ipRange: fluiNetwork, vnet: { implementation: 'wireguard' } }
          : null,
      ),
    };
    const registerByosNode = jest.fn(
      async (_id: string, input: { serverName: string }) => ({
        id: 'n2',
        serverName: input.serverName,
      }),
    );
    const prepareByosWorker = jest.fn(async () => ({
      node: { id: 'n2', privateIp: '10.250.0.6' },
      script: '#!/bin/bash\necho worker\n',
    }));
    const service = new ByosNodeJoinService(
      clusters as never,
      {
        decrypt: (sealed: string) =>
          sealed === 'enc-agent' ? 'agent-token' : 'k3s-token',
      } as never,
      { nodeTrustKeys: async () => 'ca-pub' } as never,
      { registerByosNode } as never,
      {
        ensureClusterFirewall: jest.fn().mockResolvedValue(undefined),
      } as never,
      undefined,
      subnets as never,
      { prepareByosWorker } as never,
    );
    return { service, cluster, registerByosNode, prepareByosWorker };
  }

  const tokenOf = (command: string) =>
    /\/join\/([A-Za-z0-9_-]+)"/.exec(command)![1];

  it("sends the machine to this installation's API, not to the cluster's own master", async () => {
    const { service } = setup();
    const issued = await service.issueToken('c1', {});
    expect(issued.command).toContain(
      '"https://api.example.com/api/v1/infrastructure/clusters/c1/join/',
    );
    expect(issued.command).not.toContain('--resolve');
  });

  it('trusts the network Flui built, never the /24 around a public master', async () => {
    const { service } = setup();
    expect((await service.issueToken('c1', {})).nodeNetwork).toBe(
      '10.250.0.0/16',
    );
    const bare = setup({ fluiNetwork: null }).service;
    expect((await bare.issueToken('c1', {})).nodeNetwork).toBeUndefined();
  });

  it('joins a workload on the Flui network the way a bought worker does, in the background', async () => {
    const { service, prepareByosWorker, registerByosNode } = setup();
    const issued = await service.issueToken('c1', { host: '198.51.100.7' });

    const script = await service.buildJoinScript('c1', tokenOf(issued.command));

    expect(prepareByosWorker).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1' }),
      'edge-worker-1',
    );
    expect(registerByosNode).not.toHaveBeenCalled();
    expect(script).toContain('systemd-run --unit=flui-join');
    expect(script).toContain('"privateIp":"10.250.0.6"');
    expect(script).toContain(
      Buffer.from('#!/bin/bash\necho worker\n').toString('base64'),
    );
  });

  it('keeps the plain join for a control cluster on its own server', async () => {
    const { service, prepareByosWorker } = setup({
      clusterType: ClusterType.CONTROL,
    });
    const issued = await service.issueToken('c1', {});
    const script = await service.buildJoinScript('c1', tokenOf(issued.command));
    expect(prepareByosWorker).not.toHaveBeenCalled();
    expect(script).toContain('k3s-worker-init.sh');
    expect(script.indexOf('flui-trusted.local')).toBeGreaterThan(-1);
    expect(script.indexOf('flui-trusted.local')).toBeLessThan(
      script.indexOf('Downloading k3s-worker-init.sh'),
    );
  });

  it('hands that machine the token workers join with, when the cluster has one', async () => {
    const { service, cluster } = setup({ clusterType: ClusterType.CONTROL });
    const scriptNow = async () => {
      const issued = await service.issueToken('c1', {});
      return service.buildJoinScript('c1', tokenOf(issued.command));
    };
    expect(await scriptNow()).toContain("export K3S_TOKEN='k3s-token'");
    cluster.k3sAgentTokenEncrypted = 'enc-agent';
    const script = await scriptNow();
    expect(script).toContain("export K3S_TOKEN='agent-token'");
    expect(script).not.toContain('k3s-token');
    const leftBehind =
      'rm -f /etc/rancher/k3s/config.yaml.d/20-flui-agent-token.yaml';
    expect(script.indexOf(leftBehind)).toBeGreaterThan(-1);
    expect(script.indexOf(leftBehind)).toBeLessThan(
      script.indexOf('/tmp/k3s-worker-init.sh'),
    );
  });

  it('records the joined machine at the address the operator gave', async () => {
    const { service, registerByosNode } = setup();
    const issued = await service.issueToken('c1', { host: '198.51.100.7' });
    await service.completeJoin('c1', tokenOf(issued.command), {
      serverName: 'edge-worker-1',
      privateIp: '10.250.0.6',
    });
    expect(registerByosNode).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({
        privateIp: '10.250.0.6',
        ipAddress: '198.51.100.7',
        byos: { host: '198.51.100.7', port: 22, user: 'root' },
      }),
    );
  });
});
