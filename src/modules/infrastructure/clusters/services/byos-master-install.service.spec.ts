import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { ByosMasterInstallService } from './byos-master-install.service';
import { ClusterStatus, ClusterType } from '../entities/cluster.entity';
import { NodeType } from '../entities/cluster-node.entity';

describe('ByosMasterInstallService', () => {
  const ENV = process.env.API_BASE_URL;
  afterEach(() => {
    process.env.API_BASE_URL = ENV;
  });

  function setup(cluster: Record<string, any> = {}) {
    process.env.API_BASE_URL = 'https://api.example.com/api/v1';
    const row: Record<string, any> = {
      id: 'c1',
      name: 'edge',
      provider: 'byos',
      clusterType: ClusterType.WORKLOAD,
      status: ClusterStatus.CREATING,
      metadata: { byos: { host: '203.0.113.10' } },
      ...cluster,
    };
    const node: Record<string, any> = {
      id: 'n1',
      serverName: 'edge-master',
      nodeType: NodeType.MASTER,
      metadata: {},
    };
    const clusters = {
      findOne: jest.fn(async () => row),
      update: jest.fn(async (_id: string, patch: Record<string, any>) => {
        Object.assign(row, patch);
      }),
    };
    const nodes = {
      findOne: jest.fn(async () => node),
      update: jest.fn(async (_id: string, patch: Record<string, any>) => {
        Object.assign(node, patch);
      }),
    };
    const store = new Map<string, unknown>();
    const cache = {
      get: jest.fn(async (k: string) => store.get(k)),
      set: jest.fn(async (k: string, v: unknown) => {
        store.set(k, v);
      }),
      delete: jest.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const encryption = {
      encrypt: (s: string) => `enc(${s})`,
      decrypt: (s: string) => s.slice(4, -1),
    };
    const service = new ByosMasterInstallService(
      clusters as never,
      nodes as never,
      encryption as never,
      cache as never,
    );
    return { service, row, node, store, cache };
  }

  const tokenOf = (command: string) =>
    /byos-master\/([A-Za-z0-9_-]+)"/.exec(command)![1];

  it("issues a one-liner against this installation's API, keeping only a hash", async () => {
    const { service, row } = setup();
    const issued = await service.issue('c1');
    expect(issued.command).toContain(
      'https://api.example.com/api/v1/infrastructure/clusters/c1/byos-master/',
    );
    expect(issued.host).toBe('203.0.113.10');
    expect(issued.remoteCommand).toBe(
      `ssh root@203.0.113.10 '${issued.command.replace('| sudo bash', '| bash')}'`,
    );
    const raw = tokenOf(issued.command);
    expect(JSON.stringify(row.metadata)).not.toContain(raw);
    expect(row.metadata.byosMasterTokens).toHaveLength(1);
  });

  it('logs in as the user the cluster was created with, and offers no remote form without a server', async () => {
    const asUbuntu = await setup({
      metadata: { byos: { host: '203.0.113.10', user: 'ubuntu' } },
    }).service.issue('c1');
    expect(asUbuntu.remoteCommand).toMatch(/^ssh ubuntu@203\.0\.113\.10 '/);

    const nowhere = await setup({ metadata: { byos: {} } }).service.issue('c1');
    expect(nowhere.remoteCommand).toBeNull();
  });

  it.each([
    ['a cluster a provider builds', { provider: 'hetzner' }],
    ['a control cluster', { clusterType: ClusterType.CONTROL }],
    ['a cluster already installed', { status: ClusterStatus.READY }],
  ])('refuses %s', async (_label, cluster) => {
    const { service } = setup(cluster);
    await expect(service.issue('c1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('answers 409 and keeps the token while the bootstrap is not prepared', async () => {
    const { service, row } = setup();
    const raw = tokenOf((await service.issue('c1')).command);
    await expect(service.script('c1', raw)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(row.metadata.byosMasterTokens[0].usedAt).toBeUndefined();
  });

  it('serves the prepared bootstrap once, and records that the machine fetched it', async () => {
    const { service, node } = setup();
    await service.prepare(node as never, '#!/bin/bash\necho master\n');
    expect(JSON.stringify(node.metadata)).not.toContain('echo master');
    const raw = tokenOf((await service.issue('c1')).command);

    const script = await service.script('c1', raw);
    expect(script).toContain('systemd-run --unit=flui-bootstrap');
    expect(script).toContain(
      Buffer.from('#!/bin/bash\necho master\n').toString('base64'),
    );
    expect(await service.fetched('n1')).toBe(true);
    await expect(service.script('c1', raw)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('refuses a token it never issued and one past its hour', async () => {
    const { service, node, row } = setup();
    await service.prepare(node as never, 'x');
    await expect(service.script('c1', 'nope')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const raw = tokenOf((await service.issue('c1')).command);
    row.metadata.byosMasterTokens[0].expiresAt = Date.now() - 1;
    await expect(service.script('c1', raw)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('drops the bootstrap once the master is installed', async () => {
    const { service, node, store } = setup();
    await service.prepare(node as never, 'x');
    expect(store.size).toBe(1);
    await service.forget(node as never);
    expect(store.size).toBe(0);
  });
});
