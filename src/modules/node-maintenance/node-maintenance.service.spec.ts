jest.mock('@kubernetes/client-node', () => ({}));

import { NodeMaintenanceService } from './node-maintenance.service';
import {
  BASELINE_PLAN,
  MEMORY_PROTECTION_PLAN,
  REBOOT_AGENT_PLAN,
  REBOOT_LABEL,
  REBOOT_SERVER_PLAN,
  WAS_SCHEDULABLE_ANNOTATION,
} from './node-maintenance.core';
import { ClusterStatus } from '../infrastructure/clusters/entities/cluster.entity';
import { MEMORY_PROTECTION_LABEL } from './memory-protection.core';

const OPEN_NOW = {
  timezone: 'UTC',
  slots: [
    {
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      start: '00:00',
      durationMinutes: 1439,
    },
  ],
};

const PROTECTED = { [MEMORY_PROTECTION_LABEL]: 'on' };

function setup(options: {
  window?: unknown;
  waiting?: string[];
  k3sRestart?: string[];
  pods?: unknown[];
  nodes?: Array<{
    name: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    unschedulable?: boolean;
    memory?: string;
  }>;
  crd?: boolean;
  k3sUpgradeActive?: boolean;
  operations?: unknown;
}) {
  const applied: string[] = [];
  const patched: Array<{ node: string; metadata: unknown }> = [];
  const deleted: string[] = [];
  const uncordoned: string[] = [];
  const nodes = options.nodes ?? [{ name: 'master-0', labels: PROTECTED }];
  const kube = {
    readObject: jest.fn(async () =>
      options.crd === false ? null : { kind: 'CustomResourceDefinition' },
    ),
    applyManifest: jest.fn(async (_k: string, manifest: string) => {
      applied.push(manifest);
      return [];
    }),
    listNodes: jest.fn(async () =>
      nodes.map((n) => ({
        metadata: {
          name: n.name,
          labels: n.labels ?? {},
          annotations: n.annotations ?? {},
        },
        spec: { unschedulable: n.unschedulable ?? false },
        status: { capacity: { memory: n.memory ?? '12247540Ki' } },
      })),
    ),
    getKubeClient: () => ({
      coreApi: {
        listPodForAllNamespaces: async () => ({ items: options.pods ?? [] }),
      },
      batchApi: {
        listNamespacedJob: async () => ({
          items: options.k3sUpgradeActive ? [{ status: { active: 1 } }] : [],
        }),
      },
    }),
    mergePatchObject: jest.fn(
      async (
        _k: string,
        patch: {
          metadata: { name: string; labels: unknown; annotations: unknown };
        },
      ) => {
        const { name, ...metadata } = patch.metadata;
        patched.push({ node: name, metadata });
      },
    ),
    uncordonNode: jest.fn(async (_k: string, node: string) => {
      uncordoned.push(node);
    }),
    deleteObject: jest.fn(
      async (_k: string, _v: string, kind: string, name: string) => {
        deleted.push(`${kind}/${name}`);
      },
    ),
  };
  const metrics = {
    queryInstant: jest.fn(async (query: string) => ({
      status: 'success',
      data: {
        resultType: 'vector',
        result: (query.includes('flui_node_k3s_restart_required')
          ? (options.k3sRestart ?? [])
          : (options.waiting ?? [])
        ).map((id) => ({
          metric: { node: id },
          value: [0, '1'],
        })),
      },
    })),
  };
  const cluster = {
    id: 'c1',
    name: 'wc',
    status: ClusterStatus.READY,
    provider: 'hetzner',
    kubeconfigEncrypted: 'enc',
    maintenanceWindow: options.window ?? null,
    nodes: nodes.map((n) => ({ id: `id-${n.name}`, serverName: n.name })),
  };
  const saved: unknown[] = [];
  const service = new NodeMaintenanceService(
    {
      find: async () => [cluster],
      findOne: async () => cluster,
      save: async (c: unknown) => {
        saved.push(c);
        return c;
      },
    } as never,
    kube as never,
    { decrypt: () => 'kubeconfig' } as never,
    metrics as never,
    options.operations as never,
  );
  return {
    service,
    cluster,
    applied,
    patched,
    deleted,
    uncordoned,
    kube,
    saved,
  };
}

describe('node maintenance on a cluster', () => {
  const now = new Date('2026-12-02T10:00:00Z');

  it('does nothing on a cluster without the upgrade controller', async () => {
    const { service, cluster, applied } = setup({ crd: false });
    await service.reconcile(cluster as never, now);
    expect(applied).toEqual([]);
  });

  it('starts on a new cluster within a minute, once', async () => {
    const { service, applied } = setup({});
    await service.startNew();
    const after = applied.length;
    expect(after).toBeGreaterThan(0);
    await service.startNew();
    expect(applied).toHaveLength(after);
  });

  it('never costs the hourly pass its turn', async () => {
    const { service, kube } = setup({});
    await Promise.all([service.startNew(), service.tick()]);
    expect(kube.readObject).toHaveBeenCalledTimes(2);
  });

  it('tries a new cluster again while it lacks the upgrade controller', async () => {
    const { service, kube } = setup({ crd: false });
    await service.startNew();
    await service.startNew();
    expect(kube.readObject).toHaveBeenCalledTimes(2);
  });

  it('applies the baseline to every cluster it reaches', async () => {
    const { service, cluster, applied } = setup({});
    await service.reconcile(cluster as never, now);
    expect(applied[0]).toContain(`name: ${BASELINE_PLAN}`);
  });

  it('never reboots a cluster that has no maintenance window', async () => {
    const { service, cluster, applied, patched } = setup({
      waiting: ['master-0'],
    });
    await service.reconcile(cluster as never, now);
    expect(applied).toHaveLength(2);
    expect(patched).toEqual([]);
  });

  it('marks the waiting node and runs the reboot plans inside the window', async () => {
    const { service, cluster, applied, patched } = setup({
      window: OPEN_NOW,
      waiting: ['master-0'],
    });
    await service.reconcile(cluster as never, now);
    expect(patched).toEqual([
      {
        node: 'master-0',
        metadata: {
          labels: { [REBOOT_LABEL]: 'true' },
          annotations: { [WAS_SCHEDULABLE_ANNOTATION]: 'true' },
        },
      },
    ]);
    expect(applied[2]).toContain(`name: ${REBOOT_SERVER_PLAN}`);
    expect(applied[2]).toContain(`name: ${REBOOT_AGENT_PLAN}`);
  });

  it('removes the plans and puts the node back when the window is closed', async () => {
    const { service, cluster, deleted, uncordoned } = setup({
      window: { timezone: 'UTC', slots: [] },
      waiting: ['master-0'],
      nodes: [
        {
          name: 'master-0',
          labels: { ...PROTECTED, [REBOOT_LABEL]: 'true' },
          annotations: { [WAS_SCHEDULABLE_ANNOTATION]: 'true' },
          unschedulable: true,
        },
      ],
    });
    await service.reconcile(cluster as never, now);
    expect(uncordoned).toEqual(['master-0']);
    expect(deleted).toEqual([
      `Plan/${REBOOT_SERVER_PLAN}`,
      `Plan/${REBOOT_AGENT_PLAN}`,
      'Secret/flui-node-reboot',
    ]);
  });

  it('stands aside while K3s is being upgraded', async () => {
    const { service, cluster, applied } = setup({
      window: OPEN_NOW,
      waiting: ['master-0'],
      k3sUpgradeActive: true,
    });
    await service.reconcile(cluster as never, now);
    expect(applied).toHaveLength(2);
  });

  it('keeps servers the customer brings at the baseline Flui installed them with', async () => {
    const { service, cluster, kube } = setup({});
    cluster.provider = 'byos';
    await service.tick();
    expect(kube.applyManifest).toHaveBeenCalled();
  });

  it('skips a cluster whose kubeconfig Flui does not hold', async () => {
    const { service, cluster, kube } = setup({});
    cluster.provider = 'byos';
    (cluster as { kubeconfigEncrypted?: string | null }).kubeconfigEncrypted =
      null;
    await service.tick();
    expect(kube.readObject).not.toHaveBeenCalled();
  });

  it('can be turned off', async () => {
    process.env.FLUI_NODE_MAINTENANCE = 'off';
    try {
      const { service, kube } = setup({});
      await service.tick();
      expect(kube.readObject).not.toHaveBeenCalled();
    } finally {
      delete process.env.FLUI_NODE_MAINTENANCE;
    }
  });
});

describe('the updates switch and the view of each node', () => {
  it('turns the updates off on every node now, and says so', async () => {
    const { service, applied, saved } = setup({
      nodes: [{ name: 'master-0' }],
    });
    const view = await service.setSecurityUpdates('c1', false);
    expect(
      (saved[0] as { metadata: Record<string, string> }).metadata
        .securityUpdates,
    ).toBe('off');
    expect(applied[0]).toContain('Unattended-Upgrade "0"');
    expect(view.securityUpdates).toBe('off');
  });

  it('never keeps the pods of a server apart where nobody asked, and says so', async () => {
    const { service, applied, saved } = setup({
      nodes: [{ name: 'master-0' }],
    });
    await service.tick();
    expect(applied.join('')).not.toContain('flui-server-isolation');
    expect(saved).toEqual([]);
    const view = await service.view('c1', new Date('2026-12-02T10:00:00Z'));
    expect(view.serverIsolation).toEqual({
      choice: 'undecided',
      confirmed: false,
    });
  });

  it('keeps them apart once a person asks, and takes it back', async () => {
    const { service, applied, saved } = setup({
      nodes: [{ name: 'master-0' }],
    });
    const on = await service.setServerIsolation('c1', true);
    expect(applied[0]).toContain('-I PREROUTING 1 -i cni0 -j DROP');
    // Chosen is not confirmed: no server has said so yet.
    expect(on.serverIsolation).toEqual({ choice: 'on', confirmed: false });

    applied.length = 0;
    const off = await service.setServerIsolation('c1', false);
    expect(applied[0]).toContain(
      'systemctl disable --now flui-server-isolation',
    );
    expect(applied[0]).not.toContain('-I PREROUTING 1 -i cni0');
    expect(off.serverIsolation.choice).toBe('off');
    expect(saved).toHaveLength(2);
  });

  it('shows each node with what it reports and whether it is marked', async () => {
    const { service } = setup({
      nodes: [
        {
          name: 'master-0',
          labels: { [REBOOT_LABEL]: 'true' },
          unschedulable: true,
        },
      ],
      waiting: ['master-0'],
    });
    const view = await service.view('c1', new Date('2026-12-02T10:00:00Z'));
    expect(view.nodes).toEqual([
      expect.objectContaining({
        name: 'master-0',
        rebootRequired: true,
        marked: true,
        schedulable: false,
      }),
    ]);
    expect(view.nextWindow).toBeNull();
  });
});

describe('each round of reboots on the Operations page', () => {
  it('opens a record when the window marks a node, with the node waiting', async () => {
    const saved: Array<Record<string, any>> = [];
    const operations = {
      findOne: jest.fn(async () => null),
      create: (r: Record<string, unknown>) => r,
      save: jest.fn(async (r: Record<string, any>) => {
        saved.push(r);
        return r;
      }),
    };
    const { service, cluster } = setup({
      window: OPEN_NOW,
      waiting: ['master-0'],
      nodes: [
        { name: 'master-0', labels: { ...PROTECTED, [REBOOT_LABEL]: 'true' } },
      ],
      operations,
    });
    await service.reconcile(cluster as never, new Date('2026-12-02T10:00:00Z'));
    expect(saved[0]).toMatchObject({
      operationType: 'node_reboot_round',
      resourceId: 'c1',
      status: 'IN_PROGRESS',
      metadata: { round: { nodes: { 'master-0': 'waiting' } } },
    });
  });
});

describe('memory protection on each node', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  const pod = (node: string, memory: string) => ({
    spec: {
      nodeName: node,
      containers: [{ name: 'c', resources: { requests: { memory } } }],
    },
    status: { phase: 'Running' },
  });

  it('marks a node where it fits what the pods reserve, and writes it there', async () => {
    const { service, cluster, applied, patched } = setup({
      nodes: [{ name: 'worker-0' }],
      pods: [pod('worker-0', '2Gi')],
    });
    await service.reconcile(cluster as never, now);
    expect(patched).toEqual([
      { node: 'worker-0', metadata: { labels: PROTECTED } },
    ]);
    expect(applied[1]).toContain(`name: ${MEMORY_PROTECTION_PLAN}`);
    expect(applied[1]).toContain(`key: ${MEMORY_PROTECTION_LABEL}`);
  });

  it('leaves a node alone while its pods reserve more than the protection would leave them', async () => {
    const { service, cluster, applied, patched } = setup({
      window: OPEN_NOW,
      k3sRestart: ['small-0'],
      nodes: [{ name: 'small-0', memory: '3910656Ki' }],
      pods: [pod('small-0', '2624Mi')],
    });
    await service.reconcile(cluster as never, now);
    expect(patched).toEqual([]);
    expect(applied).toHaveLength(2);
  });

  it('restarts K3s inside the window on a node that runs without what was written', async () => {
    const { service, cluster, applied, patched } = setup({
      window: OPEN_NOW,
      k3sRestart: ['master-0'],
    });
    await service.reconcile(cluster as never, now);
    expect(patched).toEqual([
      {
        node: 'master-0',
        metadata: {
          labels: { [REBOOT_LABEL]: 'true' },
          annotations: { [WAS_SCHEDULABLE_ANNOTATION]: 'true' },
        },
      },
    ]);
    expect(applied[2]).toContain(`name: ${REBOOT_SERVER_PLAN}`);
  });

  it('can be turned off', async () => {
    process.env.FLUI_MEMORY_PROTECTION = 'off';
    try {
      const { service, cluster, applied, patched } = setup({
        nodes: [{ name: 'worker-0' }],
      });
      await service.reconcile(cluster as never, now);
      expect(patched).toEqual([]);
      expect(applied.join('\n')).not.toContain(MEMORY_PROTECTION_PLAN);
    } finally {
      delete process.env.FLUI_MEMORY_PROTECTION;
    }
  });
});

describe('what the next window restarts', () => {
  it('names the nodes waiting for a reboot and, apart, those waiting only for K3s', async () => {
    const { service, cluster } = setup({
      window: OPEN_NOW,
      waiting: ['master-0'],
      k3sRestart: ['master-0', 'worker-0'],
    });
    await expect(service.plannedRestarts(cluster as never)).resolves.toEqual({
      reboots: ['master-0'],
      softwareRestarts: ['worker-0'],
    });
  });

  it('plans nothing on a cluster without a window, or with reboots turned off', async () => {
    const without = setup({ waiting: ['master-0'] });
    await expect(
      without.service.plannedRestarts(without.cluster as never),
    ).resolves.toEqual({ reboots: [], softwareRestarts: [] });

    process.env.FLUI_NODE_REBOOTS = 'off';
    try {
      const off = setup({ window: OPEN_NOW, waiting: ['master-0'] });
      await expect(
        off.service.plannedRestarts(off.cluster as never),
      ).resolves.toEqual({ reboots: [], softwareRestarts: [] });
    } finally {
      delete process.env.FLUI_NODE_REBOOTS;
    }
  });
});
