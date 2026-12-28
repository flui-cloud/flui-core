jest.mock('@kubernetes/client-node', () => ({}));

import { EgressPolicyService } from './egress-policy.service';
import { EGRESS_POLICY_NAME } from './egress-policy.core';

describe('EgressPolicyService', () => {
  const build = (
    policy: { ports: Array<{ port: number; protocol: 'TCP' | 'UDP' }> } | null,
    recorded: Record<string, unknown> = {},
    reported: string[] = ['203.0.113.10', '10.0.0.2'],
    workspaceAreas: string[] = [],
  ) => {
    const state = { policy };
    const applied: string[] = [];
    const deleted: string[] = [];
    const nsLabels: Record<string, Record<string, string>> = {
      'p-team': { 'flui.cloud/tier': 'user' },
      'p-guest': { 'flui.cloud/sandbox': 'true' },
      'flui-system': { 'flui.cloud/scope': 'system' },
      'flui-ws-1': { 'flui.cloud/workspace': 'w1' },
    };
    const clusters = {
      find: jest.fn(async () => [{ id: 'c1' }, { id: 'c2' }]),
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        ...(where.id === 'c2' && { masterIpAddress: '198.51.100.9' }),
        kubeconfigEncrypted: 'enc',
        egressPolicy: state.policy,
        ...recorded,
      })),
      update: jest.fn(
        async (_id: string, patch: { egressPolicy: typeof policy }) => {
          state.policy = patch.egressPolicy;
        },
      ),
    };
    const service = new EgressPolicyService(
      clusters as never,
      {
        findOne: jest.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'app-1' ? { id: 'app-1', clusterId: 'c1' } : null,
        ),
        find: jest.fn(async () => [
          { id: 'a1', k8sNamespace: 'p-team' },
          { id: 'a2', k8sNamespace: 'flui-system' },
        ]),
      } as never,
      {
        applyManifest: jest.fn(async (_kc: string, yaml: string) => {
          applied.push(yaml);
        }),
        deleteResource: jest.fn(
          async (_kc: string, kind: string, name: string, ns: string) => {
            deleted.push(`${kind}/${name}@${ns}`);
          },
        ),
        listNodeAddresses: jest.fn(async () => reported),
        listNamespaces: jest.fn(async (_kc: string, selector: string) =>
          selector === 'flui.cloud/workspace'
            ? workspaceAreas.map((name) => ({ metadata: { name } }))
            : [{ metadata: { name: 'p-guest' } }],
        ),
        getResource: jest.fn(
          async (_kc: string, _kind: string, name: string) => ({
            metadata: { name, labels: nsLabels[name] },
          }),
        ),
      } as never,
      { decrypt: () => 'kc' } as never,
    );
    return { service, applied, deleted, state };
  };

  describe('on its schedule', () => {
    const before = process.env.SANDBOX_CLUSTER_ID;
    beforeEach(() => (process.env.SANDBOX_CLUSTER_ID = 'c1'));
    afterEach(() => {
      if (before === undefined) delete process.env.SANDBOX_CLUSTER_ID;
      else process.env.SANDBOX_CLUSTER_ID = before;
    });

    it.each([
      ['ready', 1],
      ['deleted', 0],
    ])('looks at a cluster that is %s %i time(s)', async (status, times) => {
      const { service } = build(null, { status });
      const reconcile = jest
        .spyOn(service, 'reconcile')
        .mockResolvedValue({ applied: [], failed: [] });
      await service.keepGuestFenceCurrent();
      expect(reconcile).toHaveBeenCalledTimes(times);
    });
  });

  it('writes the new rule into every application namespace and guest area, never the platform', async () => {
    const { service, applied, state } = build(null);
    const result = await service.setPolicy('c1', [
      { port: 443, protocol: 'TCP' },
      { port: 80, protocol: 'TCP' },
    ]);

    expect(state.policy).toEqual({
      ports: [
        { port: 80, protocol: 'TCP' },
        { port: 443, protocol: 'TCP' },
      ],
    });
    expect(result.applied).toEqual(['p-guest', 'p-team']);
    expect(result.failed).toEqual([]);
    expect(applied).toHaveLength(2);
    expect(applied.join('\n')).not.toContain('flui-system');
  });

  it('fences a Workspace like a guest area, also when applications may go anywhere', async () => {
    const { service, applied } = build(null, {}, undefined, ['flui-ws-1']);
    const result = await service.reconcile('c1');
    expect(result.applied).toContain('flui-ws-1');
    const rule = applied.find((yaml) => yaml.includes('flui-ws-1'))!;
    expect(rule).toContain('203.0.113.10/32');
    expect(rule).toContain('10.0.0.0/8');
    // The servers of the other clusters too: between them some doors are open.
    expect(rule).toContain('198.51.100.9/32');
    expect(applied.find((yaml) => yaml.includes('p-guest'))).not.toContain(
      '198.51.100.9',
    );
  });

  it('removes the fence from application namespaces when the rule opens again', async () => {
    const { service, applied, deleted } = build({
      ports: [{ port: 443, protocol: 'TCP' }],
    });
    await service.setPolicy('c1', null);

    expect(deleted).toEqual([`NetworkPolicy/${EGRESS_POLICY_NAME}@p-team`]);
    // A guest area keeps its way out to the internet, private ranges excepted.
    expect(applied).toHaveLength(1);
    expect(applied[0]).toContain('namespace: p-guest');
  });

  it('tells an application, and whoever reads about it, what it may reach and whom to ask', async () => {
    const { service } = build({
      ports: [
        { port: 443, protocol: 'TCP' },
        { port: 80, protocol: 'TCP' },
      ],
    });
    await expect(service.viewForApplication('app-1')).resolves.toEqual({
      open: false,
      ports: [
        { port: 443, protocol: 'TCP' },
        { port: 80, protocol: 'TCP' },
      ],
      summary:
        'Outbound traffic leaving the cluster is allowed on ports 443, 80; for any other port ask your administrator.',
    });
    await expect(service.viewForApplication('missing')).rejects.toThrow(
      'not found',
    );
  });

  it('answers a change with how many spaces carry it and where it failed', async () => {
    const { service } = build(null);
    const change = await service.change('c1', [{ port: 443, protocol: 'TCP' }]);
    expect(change).toMatchObject({ open: false, applied: 2, failed: [] });
  });

  it('keeps a guest area away from the cluster’s own nodes and carrier-grade ranges (F-101, F-113)', async () => {
    const { service, applied } = build(null);
    await service.setPolicy('c1', [{ port: 443, protocol: 'TCP' }]);
    const guest = applied.find((y) => y.includes('namespace: p-guest'))!;
    expect(guest).toContain('- 203.0.113.10/32');
    expect(guest).toContain('- 100.64.0.0/10');
    const team = applied.find((y) => y.includes('namespace: p-team'))!;
    expect(team).not.toContain('203.0.113.10/32');
  });

  it('keeps a guest area away from a node’s public address even when the node reports only another one', async () => {
    const { service, applied } = build(
      null,
      {
        masterIpAddress: '198.51.100.7',
        metadata: { byos: { host: '198.51.100.7' } },
        nodes: [
          { ipAddress: '198.51.100.8', metadata: null },
          { ipAddress: null, metadata: { byos: { host: '198.51.100.9' } } },
        ],
      },
      ['192.0.2.4'],
    );
    await service.setPolicy('c1', [{ port: 443, protocol: 'TCP' }]);
    const guest = applied.find((y) => y.includes('namespace: p-guest'))!;
    expect(guest).toContain('- 198.51.100.7/32');
    expect(guest).toContain('- 198.51.100.8/32');
    expect(guest).toContain('- 198.51.100.9/32');
    expect(guest.match(/198\.51\.100\.7\/32/g)).toHaveLength(1);
    const team = applied.find((y) => y.includes('namespace: p-team'))!;
    expect(team).not.toContain('198.51.100.8/32');
  });
});
