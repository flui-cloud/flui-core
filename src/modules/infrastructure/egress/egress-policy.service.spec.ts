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

  it('leaves out of what a project may reach the pods that prepare the data of a permanent copy', async () => {
    const { service, applied } = build({
      ports: [{ port: 443, protocol: 'TCP' }],
    });
    await service.reconcile('c1');
    const of = (space: string) =>
      applied.find((y) => y.includes(`namespace: ${space}`))!;
    expect(of('p-team')).toContain(
      '{"key":"flui.cloud/clone-data","operator":"DoesNotExist"}',
    );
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

  it("keeps a temporary instance from the servers of every cluster when the cluster's rule changes", async () => {
    const applied: Record<string, string> = {};
    const labels: Record<string, Record<string, string>> = {
      'i-shop-1': { 'flui.cloud/instance': 'a' },
      'i-shop-2': {
        'flui.cloud/instance': 'b',
        'flui.cloud/untrusted': 'true',
      },
    };
    const service = new EgressPolicyService(
      {
        findOne: async () => ({
          id: 'c1',
          kubeconfigEncrypted: 'enc',
          egressPolicy: { ports: [{ port: 443, protocol: 'TCP' }] },
        }),
      } as never,
      {
        find: async () =>
          Object.keys(labels).map((k8sNamespace) => ({ k8sNamespace })),
      } as never,
      {
        applyManifest: async (_kc: string, yaml: string) => {
          applied[/namespace: (\S+)/.exec(yaml)![1]] = yaml;
        },
        listNodeAddresses: async () => ['203.0.113.10'],
        listNamespaces: async () => [],
        getResource: async (_kc: string, _kind: string, name: string) => ({
          metadata: { name, labels: labels[name] },
        }),
      } as never,
      { decrypt: () => 'kc' } as never,
      {
        read: async () => ({
          addresses: ['203.0.113.10', '198.51.100.9'],
          unknown: [],
        }),
        networks: async () => [],
      } as never,
      { findOne: async () => ({ settings: null, origin: {} }) } as never,
    );
    await service.reconcile('c1');
    expect(applied['i-shop-1']).toContain('198.51.100.9/32');
    expect(applied['i-shop-1']).toContain('port: 443');
    expect(applied['i-shop-2']).toContain('egress: []');
  });

  it('closes a Workspace and a temporary instance each by its own rule, over IPv6 too', async () => {
    const labels: Record<string, Record<string, string>> = {
      'i-closed': { 'flui.cloud/instance': 'closed' },
      'i-open': { 'flui.cloud/instance': 'open' },
      'flui-ws-1': { 'flui.cloud/workspace': 'w1' },
      'p-team': { 'flui.cloud/tier': 'user' },
    };
    const applied: Record<string, string> = {};
    const service = new EgressPolicyService(
      {
        find: async () => [{ id: 'c1' }, { id: 'c2' }],
        findOne: async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          kubeconfigEncrypted: 'enc',
          egressPolicy: null,
          ...(where.id === 'c2' && { masterIpAddress: '198.51.100.9' }),
        }),
      } as never,
      {
        find: async () =>
          ['i-closed', 'i-open', 'p-team'].map((k8sNamespace) => ({
            k8sNamespace,
          })),
      } as never,
      {
        applyManifest: async (_kc: string, yaml: string) => {
          applied[/namespace: (\S+)/.exec(yaml)![1]] = yaml;
        },
        deleteResource: async () => undefined,
        listNodeAddresses: async () => ['203.0.113.10', '2001:db8::10'],
        listNamespaces: async (_kc: string, selector: string) =>
          selector === 'flui.cloud/workspace'
            ? [{ metadata: { name: 'flui-ws-1' } }]
            : [],
        getResource: async (_kc: string, _kind: string, name: string) => ({
          metadata: { name, labels: labels[name] },
        }),
      } as never,
      { decrypt: () => 'kc' } as never,
      {
        read: async () => ({
          addresses: ['203.0.113.10', '198.51.100.9'],
          unknown: [],
        }),
        networks: async () => [],
      } as never,
      {
        findOne: async ({ where }: { where: { id: string } }) => ({
          settings: { network: { mode: where.id } },
          origin: {},
          versions: [],
        }),
      } as never,
    );
    await service.reconcile('c1');

    // An application has no rule while the cluster has none; these two always do.
    expect(Object.keys(applied).sort((a, b) => a.localeCompare(b))).toEqual([
      'flui-ws-1',
      'i-closed',
      'i-open',
    ]);
    expect(applied['i-closed']).toContain('egress: []');
    for (const space of ['flui-ws-1', 'i-open']) {
      const rule = applied[space];
      expect(rule).toMatch(/policyTypes:\n\s+- Egress/);
      expect(rule).toContain('198.51.100.9/32');
      expect(rule).toContain('10.0.0.0/8');
      expect(rule).not.toContain('::/0');
    }
    expect(applied['flui-ws-1']).toContain('podSelector: {}');
    // Jobs on the data of an instance have only the fence of its space.
    expect(applied['i-open']).toContain('"operator":"DoesNotExist"');
  });

  describe('with a network chosen for the instance', () => {
    const world = (settings: object | null, more: object = {}) => {
      const state = {
        servers: ['203.0.113.10'],
        policy: null as { ports: object[] } | null,
        rule: '',
        labels: { 'flui.cloud/instance': 'a' } as Record<string, string>,
        networks: [] as string[],
        instance: {
          id: 'a',
          settings,
          realData: null,
          origin: {},
          versions: [],
          ...more,
        } as Record<string, unknown> | null,
      };
      const start = (
        held: { nodes?: () => Promise<void>; write?: () => Promise<void> } = {},
      ) =>
        new EgressPolicyService(
          {
            findOne: async () => ({
              id: 'c1',
              kubeconfigEncrypted: 'enc',
              egressPolicy: state.policy,
            }),
          } as never,
          {
            find: async () => [{ k8sNamespace: 'i-shop' }],
            findOne: async () => ({
              id: 'app-1',
              clusterId: 'c1',
              stackInstanceId: 'a',
            }),
          } as never,
          {
            applyManifest: async (_kc: string, yaml: string) => {
              await held.write?.();
              state.rule = yaml;
            },
            listNodeAddresses: async () => {
              await held.nodes?.();
              return ['203.0.113.10'];
            },
            listNamespaces: async () => [],
            getResource: async () => ({
              metadata: { name: 'i-shop', labels: { ...state.labels } },
            }),
          } as never,
          { decrypt: () => 'kc' } as never,
          {
            read: async () => ({ addresses: state.servers, unknown: [] }),
            networks: async () => state.networks,
          } as never,
          {
            findOne: async ({ where }: { where: { id: string } }) =>
              where.id === state.instance?.id ? state.instance : null,
          } as never,
        );
      const service = start();
      const written = async () => {
        await service.reconcile('c1');
        return state.rule;
      };
      return { state, service, start, written };
    };
    const listed = {
      network: {
        mode: 'listed',
        addresses: [
          {
            address: '198.51.100.0/24',
            ports: [{ port: 5432, protocol: 'TCP' }],
          },
          {
            address: '192.0.2.10/32',
            ports: [{ port: 443, protocol: 'TCP' }],
          },
        ],
      },
    };
    const INTERNET = 'cidr: 0.0.0.0/0';

    it('opens the addresses listed and not the internet', async () => {
      const rule = await world(listed).written();
      expect(rule).toContain('cidr: 198.51.100.0/24');
      expect(rule).toContain('port: 5432');
      expect(rule).toContain('cidr: 192.0.2.10/32');
      expect(rule).not.toContain(INTERNET);
    });

    it('closes itself to one that becomes a server later', async () => {
      const { state, written } = world(listed);
      await written();
      state.servers.push('192.0.2.10', '198.51.100.40');
      const rule = await written();
      expect(rule).not.toContain('cidr: 192.0.2.10/32');
      expect(rule).toContain('- 198.51.100.40/32');
    });

    it('keeps under the rule of the cluster, also when that changes later', async () => {
      const { state, written } = world(listed);
      state.policy = { ports: [{ port: 443, protocol: 'TCP' }] };
      const rule = await written();
      expect(rule).not.toContain('198.51.100.0/24');
      expect(rule).toContain('cidr: 192.0.2.10/32');
      state.policy = { ports: [] };
      expect(await written()).toContain('egress: []');
    });

    it('opens nothing when it was made closed, whatever the cluster lets out', async () => {
      const { state, written } = world({ network: { mode: 'closed' } });
      expect(await written()).toContain('egress: []');
      state.policy = { ports: [{ port: 443, protocol: 'TCP' }] };
      expect(await written()).toContain('egress: []');
    });

    it('opens the internet to code of a pull request only when that was chosen', async () => {
      const chosen = world({ network: { mode: 'open' } });
      chosen.state.labels['flui.cloud/untrusted'] = 'true';
      expect(await chosen.written()).toContain(INTERNET);
      const silent = world(null);
      expect(await silent.written()).toContain(INTERNET);
      silent.state.labels['flui.cloud/untrusted'] = 'true';
      expect(await silent.written()).toContain('egress: []');
    });

    it.each([
      ['data of the original', { realData: { by: 'u1' } }],
      [
        'code of another repository',
        { origin: { pullRequest: { fork: true } } },
      ],
    ])('closes one that holds %s, whatever its row says', async (_n, more) => {
      for (const settings of [listed, { network: { mode: 'open' } }]) {
        expect(await world(settings, more).written()).toContain('egress: []');
      }
    });

    /** Lets whoever comes here first wait until it is let go. */
    const gate = () => {
      let open: () => void;
      let came: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      const arrived = new Promise<void>((resolve) => (came = resolve));
      let first = true;
      const hold = async () => {
        if (!first) return;
        first = false;
        came();
        await opened;
      };
      return { hold, arrived, open: () => open() };
    };

    describe.each(['nodes', 'write'] as const)(
      'closed while another process is at its %s',
      (at) => {
        it.each([
          ['chosen open', { network: { mode: 'open' } }],
          ['chosen as a list', listed],
          ['with nothing chosen', null],
        ])('stays closed, %s', async (_n, settings) => {
          const { state, start } = world(settings);
          const { hold, arrived, open } = gate();
          const round = start({ [at]: hold }).reconcile('c1');
          await arrived;
          state.instance = { ...state.instance, realData: { by: 'u1' } };
          state.labels['flui.cloud/untrusted'] = 'true';
          await start().applyByLabels('kc', 'c1', 'i-shop', state.labels, []);
          expect(state.rule).toContain('egress: []');
          open();
          await round;
          expect(state.rule).toContain('egress: []');
        });
      },
    );

    it('takes the rule of the cluster as it is when the round gets to write', async () => {
      const { state, start } = world({ network: { mode: 'open' } });
      const { hold, arrived, open } = gate();
      const round = start({ write: hold }).reconcile('c1');
      await arrived;
      state.policy = { ports: [] };
      open();
      await round;
      expect(state.rule).toContain('egress: []');
    });

    it('keeps away from a server added while the round was writing', async () => {
      const { state, start } = world({ network: { mode: 'open' } });
      const { hold, arrived, open } = gate();
      const round = start({ write: hold }).reconcile('c1');
      await arrived;
      state.servers = [...state.servers, '203.0.113.77'];
      open();
      await round;
      expect(state.rule).toContain('203.0.113.77/32');
    });

    it('closes one whose row is not there', async () => {
      const { state, written } = world({ network: { mode: 'open' } });
      state.instance = null;
      expect(await written()).toContain('egress: []');
    });

    it('keeps away from the private networks of every cluster', async () => {
      const { state, service, written } = world({
        network: {
          mode: 'listed',
          addresses: [
            {
              address: '10.20.0.0/16',
              ports: [{ port: 5432, protocol: 'TCP' }],
            },
            {
              address: '10.30.0.9/32',
              ports: [{ port: 5432, protocol: 'TCP' }],
            },
          ],
        },
      });
      state.networks = ['10.20.4.0/24', '10.30.0.0/24'];
      const rule = await written();
      expect(rule).toContain('- 10.20.4.0/24');
      expect(rule).not.toContain('10.30.0.9');
      await expect(service.closedOn('c1')).resolves.toMatchObject({
        own: expect.arrayContaining(['10.20.4.0/24', '10.30.0.0/24']),
      });
    });

    describe('tells whoever reads about one of its applications', () => {
      const told = (settings: object | null, more?: object) =>
        world(settings, more).service.viewForApplication('app-1');

      it('that it is closed', async () => {
        for (const view of [
          await told({ network: { mode: 'closed' } }),
          await told({ network: { mode: 'open' } }, { realData: { by: 'u1' } }),
          await told(null, { origin: { keptClosed: true } }),
          await told(null, { versions: [{ from: 'pull_request' }] }),
        ]) {
          expect(view).toEqual({
            open: false,
            ports: [],
            summary: expect.stringContaining('reaches nothing outside'),
          });
        }
      });

      it('that only what is listed is open, without saying where that is', async () => {
        const view = await told(listed);
        expect(view).toMatchObject({
          open: false,
          ports: [
            { port: 443, protocol: 'TCP' },
            { port: 5432, protocol: 'TCP' },
          ],
        });
        expect(view.summary).toContain('only the addresses listed for it');
        expect(view.summary).toContain('443, 5432');
        expect(view.summary).not.toContain('198.51.100');
      });

      it('that nothing is open once the cluster closed the ports listed', async () => {
        const { state, service } = world(listed);
        state.policy = { ports: [{ port: 80, protocol: 'TCP' }] };
        await expect(
          service.viewForApplication('app-1'),
        ).resolves.toMatchObject({
          open: false,
          ports: [],
          summary: expect.stringContaining('none of them is open'),
        });
      });

      it('the rule of the cluster when it is open', async () => {
        await expect(told({ network: { mode: 'open' } })).resolves.toEqual({
          open: true,
          ports: [],
          summary: expect.stringContaining('every port but 25'),
        });
      });
    });
  });
});
