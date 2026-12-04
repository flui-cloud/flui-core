jest.mock('@kubernetes/client-node', () => ({}));

import * as yaml from 'js-yaml';
import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { BOOTSTRAP_REVOKE_PLAN } from './bootstrap-revoke.core';
import { BootstrapRevokeService } from './bootstrap-revoke.service';

const BOOT = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOOTKEY flui-bootstrap-a';

function setup(options: {
  clusters: Array<Record<string, unknown>>;
  crd?: boolean;
  failOn?: string;
}) {
  const applied: Array<{ kubeconfig: string; manifest: string }> = [];
  const where: unknown[] = [];
  const kube = {
    readObject: jest.fn(async (kubeconfig: string) => {
      if (kubeconfig === `kc:${options.failOn}`) throw new Error('unreachable');
      return options.crd === false
        ? null
        : { kind: 'CustomResourceDefinition' };
    }),
    applyManifest: jest.fn(async (kubeconfig: string, manifest: string) => {
      applied.push({ kubeconfig, manifest });
      return [];
    }),
  };
  const query = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn((_sql: string, params: unknown) => {
      where.push(params);
      return query;
    }),
    getMany: jest.fn(async () => [{ id: 'k1', publicKey: BOOT }]),
  };
  const clusters = { find: jest.fn(async () => options.clusters) };
  const keys = { createQueryBuilder: jest.fn(() => query) };
  const encryption = { decrypt: (value: string) => `kc:${value}` };
  const service = new BootstrapRevokeService(
    clusters as never,
    keys as never,
    kube as never,
    encryption as never,
  );
  return { service, applied, where, clusters };
}

const ready = (name: string, extra: Record<string, unknown> = {}) => ({
  id: `id-${name}`,
  name,
  status: ClusterStatus.READY,
  provider: 'hetzner',
  kubeconfigEncrypted: name,
  bootstrapKeyId: `key-${name}`,
  ...extra,
});

describe('BootstrapRevokeService', () => {
  it('puts the revoke plan on every ready cluster, with every bootstrap key the installation made', async () => {
    const { service, applied, where, clusters } = setup({
      clusters: [ready('a'), ready('b', { bootstrapKeyId: null })],
    });

    await service.tick();

    expect(clusters.find).toHaveBeenCalledWith({
      where: { status: ClusterStatus.READY },
    });
    expect(applied.map((a) => a.kubeconfig)).toEqual(['kc:a', 'kc:b']);
    expect(where).toEqual([{ named: 'flui-bootstrap-%' }]);
    expect(applied[0].manifest).toBe(applied[1].manifest);
    const docs = yaml.loadAll(applied[0].manifest) as Array<{
      kind: string;
      metadata: { name: string };
      stringData?: Record<string, string>;
    }>;
    expect(docs.map((d) => d.kind)).toEqual(['Secret', 'Plan']);
    expect(docs[1].metadata.name).toBe(BOOTSTRAP_REVOKE_PLAN);
    expect(docs[0].stringData?.bootstrap_keys).toBe(
      'AAAAC3NzaC1lZDI1NTE5AAAAIBOOTKEY\n',
    );
  });

  it('leaves out the clusters of servers the customer brings and those it cannot reach', async () => {
    const { service, applied } = setup({
      clusters: [
        ready('byos', { provider: 'byos' }),
        ready('nokube', { kubeconfigEncrypted: null }),
        ready('down'),
        ready('up'),
      ],
      failOn: 'down',
    });

    await service.tick();

    expect(applied.map((a) => a.kubeconfig)).toEqual(['kc:up']);
  });

  it('waits for a cluster that has no plan controller yet', async () => {
    const { service, applied } = setup({ clusters: [ready('a')], crd: false });
    await service.tick();
    expect(applied).toEqual([]);
  });
});
