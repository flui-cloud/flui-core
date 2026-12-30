jest.mock('@kubernetes/client-node', () => ({}));

import { loadAll } from 'js-yaml';
import { EgressPolicyService } from '../../infrastructure/egress/egress-policy.service';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { InstanceSpaceService } from './instance-space.service';

const NS = 'i-shop-abc123';
const ceiling = {
  cpuMillicores: 2000,
  memoryMi: 4096,
  storageMi: 10240,
  diskMustHold: false,
};
const PROJECT = 'proj';

interface K8sObject {
  kind: string;
  metadata: { name: string; namespace?: string; labels?: any };
  spec?: any;
  [key: string]: any;
}

function world() {
  const objects = new Map<string, K8sObject>();
  const key = (kind: string, name: string, ns?: string) =>
    `${kind}/${ns ?? ''}/${name}`;
  const written: string[] = [];
  const state = {
    closed: '',
    refuse: null as string | null,
    refuseIn: null as string | null,
    servers: ['198.51.100.9'],
    unknown: [] as string[],
    clusterDown: false,
    isolated: true,
    ranges: ['10.42.0.0/24'],
    /** Runs right after the space is made, before anybody looks again. */
    afterCreate: null as (() => void) | null,
    instance: {
      id: 'inst-a',
      namespace: NS,
      clusterId: 'c1',
      projectId: PROJECT,
      state: StackInstanceState.PREPARING,
      ceiling: ceiling as typeof ceiling | null,
    },
    others: [] as Array<{ id: string; namespace: string; clusterId: string }>,
    egressPolicy: null as { ports: unknown[] } | null,
  };
  const k8s = {
    listNodes: async () => [{ spec: { podCIDRs: state.ranges } }],
    ensureNamespaceExists: async (_kc: string, name: string, labels: any) => {
      if (objects.has(key('Namespace', name))) return;
      objects.set(key('Namespace', name), {
        kind: 'Namespace',
        metadata: { name, labels },
      });
      written.push(`Namespace/${name}`);
      state.afterCreate?.();
    },
    deleteNamespace: async (_kc: string, name: string) =>
      void objects.delete(key('Namespace', name)),
    mergePatchObject: async (_kc: string, patch: K8sObject) => {
      const found = objects.get(
        key(patch.kind, patch.metadata.name, patch.metadata.namespace),
      )!;
      if (patch.metadata.labels) {
        Object.assign(found.metadata.labels, patch.metadata.labels);
      }
      if (patch.spec) Object.assign(found.spec, patch.spec);
      written.push(`patch ${patch.kind}`);
    },
    applyManifest: async (_kc: string, yaml: string) => {
      if (state.clusterDown) throw new Error('no answer');
      for (const doc of loadAll(yaml) as K8sObject[]) {
        const id = `${doc.kind}/${doc.metadata.name}`;
        if (state.refuse === id) throw new Error(`${id} refused`);
        if (doc.metadata.namespace === state.refuseIn) {
          throw new Error('refused there');
        }
        objects.set(
          key(doc.kind, doc.metadata.name, doc.metadata.namespace),
          doc,
        );
        written.push(id);
      }
    },
    deleteResource: async (
      _kc: string,
      kind: string,
      name: string,
      ns: string,
    ) => void objects.delete(key(kind, name, ns)),
    getResource: async (
      _kc: string,
      kind: string,
      name: string,
      ns?: string,
    ) => {
      if (state.clusterDown) throw new Error('no answer');
      return (
        objects.get(key(kind, name, kind === 'Namespace' ? undefined : ns)) ??
        null
      );
    },
    listNodeAddresses: async () => ['203.0.113.10'],
  };
  const clusters = {
    findOne: async () => ({
      id: 'c1',
      kubeconfigEncrypted: 'enc',
      egressPolicy: state.egressPolicy,
    }),
  };
  // As the database does: a condition that is not there leaves nothing out.
  const applications = {
    exists: async ({ where }: any) =>
      where.id == null || where.id === 'app-in-instance',
    findOne: async ({ where }: any) => ({
      id: where.id,
      stackInstanceId: where.id === 'app-in-instance' ? 'inst-a' : null,
    }),
    manager: {
      exists: async (_entity: unknown, { where }: any) =>
        where.id === state.closed,
    },
  };
  const installation = {
    read: async () => ({
      addresses: ['203.0.113.10', ...state.servers],
      unknown: state.unknown,
    }),
  };
  const encryption = { decrypt: () => 'kc' };
  const instances = {
    findOne: async ({ where }: any) => {
      const row = [...state.others, state.instance].find(
        (i) => i.id === where.id,
      );
      return row ? { ...row } : null;
    },
    find: async () => [...state.others, state.instance],
  };
  const egress = new EgressPolicyService(
    clusters as never,
    applications as never,
    k8s as never,
    encryption as never,
    installation as never,
    instances as never,
  );
  const service = new InstanceSpaceService(
    instances as never,
    clusters as never,
    applications as never,
    k8s as never,
    egress,
    encryption as never,
    installation as never,
    { confirmedOn: async () => state.isolated } as never,
  );
  const get = (kind: string, name: string, ns = NS) =>
    objects.get(key(kind, name, kind === 'Namespace' ? undefined : ns));
  const put = (object: K8sObject) =>
    objects.set(
      key(object.kind, object.metadata.name, object.metadata.namespace),
      object,
    );
  const exceptions = () =>
    get('NetworkPolicy', 'flui-egress')!.spec.egress[0].to[0].ipBlock.except;
  const all = (kind: string) =>
    [...objects.values()].filter((o) => o.kind === kind);
  return { service, state, written, get, put, all, exceptions };
}

describe('the space of a temporary instance', () => {
  afterEach(() => jest.useRealTimers());

  it('is labelled, closed and limited before anything can run in it, and again when asked again', async () => {
    const { service, written, get, exceptions } = world();
    await service.prepare('inst-a');
    const once = [...written];
    expect(once).toEqual([
      `Namespace/${NS}`,
      'NetworkPolicy/flui-instance',
      'NetworkPolicy/flui-instance-certificates',
      'NetworkPolicy/flui-egress',
      'ServiceAccount/default',
      'ResourceQuota/flui-instance-quota',
      'LimitRange/flui-instance-limits',
    ]);
    expect(get('Namespace', NS)!.metadata.labels).toMatchObject({
      'flui.cloud/instance': 'inst-a',
      'flui.cloud/project': 'proj',
    });
    expect(get('ServiceAccount', 'default')!.automountServiceAccountToken).toBe(
      false,
    );
    // What it was given, and what Flui itself may start beside it.
    expect(
      get('ResourceQuota', 'flui-instance-quota')!.spec.hard,
    ).toMatchObject({
      'limits.cpu': '4000m',
      'limits.memory': '5632Mi',
      'requests.storage': '10240Mi',
      'services.nodeports': '0',
      'services.loadbalancers': '0',
    });
    // Its own cluster's servers and those of every other one.
    expect(exceptions()).toEqual(
      expect.arrayContaining([
        '203.0.113.10/32',
        '198.51.100.9/32',
        '169.254.0.0/16',
        '10.0.0.0/8',
      ]),
    );

    await service.prepare('inst-a');
    expect(written.slice(once.length)).toEqual(once.slice(1));
  });

  it('lets nothing in but its own pods, and nothing out but them and name resolution', async () => {
    const { service, get } = world();
    await service.prepare('inst-a');
    const { spec } = get('NetworkPolicy', 'flui-instance')!;
    expect(spec.podSelector).toEqual({});
    expect(spec.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(spec.ingress).toEqual([{ from: [{ podSelector: {} }] }]);
    expect(spec.egress).toHaveLength(2);
    expect(spec.egress[0].to[0].podSelector.matchLabels).toEqual({
      'k8s-app': 'kube-dns',
    });
    expect(spec.egress[1]).toEqual({ to: [{ podSelector: {} }] });
  });

  it('keeps its jobs on data to its own pods, whatever is open to the others', async () => {
    const { service, put, get } = world();
    const JOBS_LEFT_OUT = {
      matchExpressions: [
        { key: 'flui.cloud/instance-data', operator: 'DoesNotExist' },
      ],
    };
    put({
      kind: 'Namespace',
      metadata: { name: 'p-shop', labels: { 'flui.cloud/project': PROJECT } },
    });
    put({
      kind: 'Service',
      metadata: { name: 'db-svc', namespace: 'p-shop' },
      spec: { selector: { app: 'db' }, ports: [{ port: 5432 }] },
    });
    await service.prepare('inst-a', {
      shared: [{ namespace: 'p-shop', service: 'db-svc' }],
    });
    const wide = ['flui-egress', 'flui-instance-shared'];
    for (const name of wide) {
      expect(get('NetworkPolicy', name)!.spec.podSelector).toEqual(
        JOBS_LEFT_OUT,
      );
    }
    // The base keeps them in: without it they would have no rule at all.
    expect(get('NetworkPolicy', 'flui-instance')!.spec.podSelector).toEqual({});

    // One made before its jobs were left out is brought to it before the next one starts.
    for (const name of wide) {
      get('NetworkPolicy', name)!.spec.podSelector = {};
    }
    const { egress } = get('NetworkPolicy', 'flui-instance-shared')!.spec;
    await service.confirm('kc', NS, 'inst-a');
    for (const name of wide) {
      expect(get('NetworkPolicy', name)!.spec.podSelector).toEqual(
        JOBS_LEFT_OUT,
      );
    }
    expect(get('NetworkPolicy', 'flui-instance-shared')!.spec.egress).toEqual(
      egress,
    );
  });

  it.each([
    'NetworkPolicy/flui-instance',
    'NetworkPolicy/flui-egress',
    'ResourceQuota/flui-instance-quota',
  ])(
    'fails, and refuses every deploy, when %s cannot be written',
    async (what) => {
      const { service, state } = world();
      state.refuse = what;
      await expect(service.prepare('inst-a')).rejects.toThrow(what);
      await expect(service.confirm('kc', NS, 'inst-a')).rejects.toThrow();
    },
  );

  it('never takes over a space that is not this instance’s, or is on its way out', async () => {
    const { service, put, get, state } = world();
    put({ kind: 'Namespace', metadata: { name: NS, labels: {} } });
    await expect(service.prepare('inst-a')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_SPACE_NOT_READY' },
    });
    expect(get('NetworkPolicy', 'flui-instance')).toBeUndefined();
    put({
      kind: 'Namespace',
      metadata: {
        name: NS,
        labels: { 'flui.cloud/instance': 'inst-a' },
        deletionTimestamp: 'now',
      } as never,
    });
    await expect(service.prepare('inst-a')).rejects.toThrow();
    state.instance.state = StackInstanceState.REMOVING;
    await expect(service.prepare('inst-a')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_LEAVING' },
    });
  });

  it('opens a shared dependency on the ports and pods of its service, and closes it again', async () => {
    const { service, put, get } = world();
    put({
      kind: 'Namespace',
      metadata: {
        name: 'p-shop',
        labels: { 'flui.cloud/project': PROJECT },
      },
    });
    put({
      kind: 'Service',
      metadata: { name: 'db-svc', namespace: 'p-shop' },
      spec: {
        selector: { app: 'db' },
        ports: [{ port: 5432, targetPort: 'pg' }],
      },
    });
    const shared = [{ namespace: 'p-shop', service: 'db-svc' }];
    await service.prepare('inst-a', { shared });
    expect(get('NetworkPolicy', 'flui-instance-shared')!.spec.egress).toEqual([
      {
        to: [
          {
            namespaceSelector: {
              matchLabels: { 'kubernetes.io/metadata.name': 'p-shop' },
            },
            podSelector: { matchLabels: { app: 'db' } },
          },
        ],
        ports: [{ protocol: 'TCP', port: 'pg' }],
      },
    ]);
    await service.prepare('inst-a');
    expect(get('NetworkPolicy', 'flui-instance-shared')).toBeUndefined();
  });

  it.each([
    ['a platform space', 'kube-system', { app: 'x' }, {}],
    ['another instance', 'i-other-1', { app: 'x' }, {}],
    ['a guest area', 'p-guest', { app: 'x' }, { 'flui.cloud/sandbox': 'true' }],
    [
      'a service that names no pods',
      'p-shop',
      undefined,
      { 'flui.cloud/project': PROJECT },
    ],
    [
      'another project nobody allowed',
      'p-other',
      { app: 'x' },
      { 'flui.cloud/project': 'other' },
    ],
  ])('shares nothing of %s', async (_what, namespace, selector, labels) => {
    const { service, put } = world();
    put({ kind: 'Namespace', metadata: { name: namespace, labels } });
    put({
      kind: 'Service',
      metadata: { name: 'x', namespace },
      spec: { selector, ports: [{ port: 80 }] },
    });
    await expect(
      service.prepare('inst-a', { shared: [{ namespace, service: 'x' }] }),
    ).rejects.toMatchObject({ response: { code: 'STACK_INSTANCE_SHARED' } });
  });

  it('gives code that is not trusted no way out, and does not forget it', async () => {
    const { service, get } = world();
    await service.prepare('inst-a', { untrusted: true });
    await expect(service.prepare('inst-a')).resolves.toMatchObject({
      untrusted: true,
    });
    expect(get('NetworkPolicy', 'flui-egress')!.spec.egress).toEqual([]);
    expect(get('Namespace', NS)!.metadata.labels).toMatchObject({
      'flui.cloud/untrusted': 'true',
      'pod-security.kubernetes.io/enforce': 'baseline',
    });
    const { runtime } = await service.confirm('kc', NS, 'inst-a');
    expect(runtime.untrusted).toBe(true);
  });

  it('shares nothing through a service without ports, which would open them all', async () => {
    const { service, put, get } = world();
    put({
      kind: 'Namespace',
      metadata: { name: 'p-shop', labels: { 'flui.cloud/project': PROJECT } },
    });
    put({
      kind: 'Service',
      metadata: { name: 'x', namespace: 'p-shop' },
      spec: { selector: { app: 'x' } },
    });
    await expect(
      service.prepare('inst-a', {
        shared: [{ namespace: 'p-shop', service: 'x' }],
      }),
    ).rejects.toMatchObject({ response: { code: 'STACK_INSTANCE_SHARED' } });
    expect(get('NetworkPolicy', 'flui-instance-shared')).toBeUndefined();
  });

  it('reaches another project only when the caller says it may', async () => {
    const { service, put, get } = world();
    put({
      kind: 'Namespace',
      metadata: { name: 'p-other', labels: { 'flui.cloud/project': 'other' } },
    });
    put({
      kind: 'Service',
      metadata: { name: 'x', namespace: 'p-other' },
      spec: { selector: { app: 'x' }, ports: [{ port: 80 }] },
    });
    await service.prepare('inst-a', {
      shared: [
        { namespace: 'p-other', service: 'x', fromAnotherProject: true },
      ],
    });
    expect(
      get('NetworkPolicy', 'flui-instance-shared')!.spec.egress,
    ).toHaveLength(1);
  });

  it('runs code that is not trusted only on servers that are confirmed isolated, then and later', async () => {
    const { service, state, get } = world();
    state.isolated = false;
    const refused = { response: { code: 'STACK_INSTANCE_NOT_ISOLATED' } };
    await expect(
      service.prepare('inst-a', { untrusted: true }),
    ).rejects.toMatchObject(refused);
    expect(get('Namespace', NS)).toBeUndefined();

    state.isolated = true;
    await service.prepare('inst-a', { untrusted: true });
    state.isolated = false;
    await expect(service.confirm('kc', NS, 'inst-a')).rejects.toMatchObject(
      refused,
    );
    await expect(service.prepare('inst-a')).rejects.toMatchObject(refused);
  });

  it('makes nothing where applications have IPv6 addresses the fence does not hold', async () => {
    const { service, state, get } = world();
    state.ranges = ['10.42.0.0/24', 'fd00:42::/64'];
    await expect(service.prepare('inst-a')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_CLUSTER' },
    });
    expect(get('Namespace', NS)).toBeUndefined();
  });

  it('warns, and goes on, for code that is trusted', async () => {
    const { service, state } = world();
    await expect(service.prepare('inst-a')).resolves.toEqual({
      warnings: [],
      untrusted: false,
    });
    state.isolated = false;
    const { warnings } = await service.prepare('inst-a');
    expect(warnings).toHaveLength(1);
    await expect(service.confirm('kc', NS, 'inst-a')).resolves.toBeDefined();
  });

  it('writes a missing rule and its one quota again at each deploy', async () => {
    const { service, state, get, put, all } = world();
    await service.prepare('inst-a');
    put({
      ...get('NetworkPolicy', 'flui-instance')!,
      spec: { podSelector: {}, policyTypes: [] },
    });
    state.instance.ceiling = { ...ceiling, cpuMillicores: 1000 };
    await expect(service.confirm('kc', NS, 'inst-a')).resolves.toMatchObject({
      runtime: { untrusted: false },
    });
    expect(
      get('NetworkPolicy', 'flui-instance')!.spec.policyTypes,
    ).toHaveLength(2);
    expect(all('LimitRange')).toHaveLength(1);
    const quotas = all('ResourceQuota');
    expect(quotas).toHaveLength(1);
    expect(quotas[0].spec.hard['limits.cpu']).toBe('3000m');
    await expect(service.confirm('kc', 'p-shop', 'inst-a')).rejects.toThrow();
    await expect(service.confirm('kc', NS, 'inst-b')).rejects.toThrow();
  });

  it('starts nothing in an instance that has no ceiling on record', async () => {
    const { service, state } = world();
    state.instance.ceiling = null;
    await expect(service.prepare('inst-a')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_SPACE_NOT_READY' },
    });
  });

  it.each([
    StackInstanceState.REMOVING,
    StackInstanceState.REMOVAL_BLOCKED,
    StackInstanceState.ABANDONED,
    StackInstanceState.REMOVED,
  ])('takes no deploy once it is %s', async (leaving) => {
    const { service, state } = world();
    await service.prepare('inst-a');
    state.instance.state = leaving;
    await expect(service.confirm('kc', NS, 'inst-a')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_LEAVING' },
    });
  });

  it('leaves no space behind when its removal is asked for while the space is made', async () => {
    const { service, state, get, written } = world();
    state.afterCreate = () => {
      state.instance.state = StackInstanceState.REMOVING;
    };
    await expect(service.prepare('inst-a')).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_LEAVING' },
    });
    expect(get('Namespace', NS)).toBeUndefined();
    expect(written).toEqual([`Namespace/${NS}`]);
  });

  it('is not made, nor deployed to, while the address of a server is not known', async () => {
    const { service, state } = world();
    state.unknown = ['server.example.org'];
    await expect(service.prepare('inst-a')).rejects.toThrow(
      'server.example.org',
    );
    state.unknown = [];
    await service.prepare('inst-a');
    state.unknown = ['server.example.org'];
    await expect(service.confirm('kc', NS, 'inst-a')).rejects.toThrow(
      'server.example.org',
    );
  });

  it('opens a published port to the proxy alone, and only in an instance', async () => {
    const { service, get, state } = world();
    const endpoint = {
      id: 'e1',
      applicationId: 'app-in-instance',
      fqdn: 'shop.lab.example.com',
      k8sNamespace: NS,
      k8sServicePort: 8080,
      gatewayConfig: { auth: { sso: true, minRole: 'viewer' as const } },
    };
    for (const gatewayConfig of [null, {}, { auth: { sso: false } }]) {
      await expect(
        service.openPublished('kc', { ...endpoint, gatewayConfig }),
      ).rejects.toThrow('does not ask for a sign-in');
    }
    state.closed = 'e1';
    await expect(service.openPublished('kc', endpoint)).rejects.toThrow(
      'stays closed until',
    );
    expect(get('NetworkPolicy', 'flui-published-e1')).toBeUndefined();
    state.closed = '';
    await service.openPublished('kc', endpoint);
    const { spec } = get('NetworkPolicy', 'flui-published-e1')!;
    expect(spec.podSelector.matchLabels).toEqual({
      'flui-app-id': 'app-in-instance',
    });
    expect(spec.ingress[0].ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
    expect(spec.ingress[0].from[0]).toEqual({
      ipBlock: { cidr: '10.42.0.0/31' },
    });
    await service.closePublished('kc', endpoint);
    expect(get('NetworkPolicy', 'flui-published-e1')).toBeUndefined();
    for (const applicationId of ['other', null as unknown as string]) {
      await service.openPublished('kc', { ...endpoint, applicationId });
      expect(get('NetworkPolicy', 'flui-published-e1')).toBeUndefined();
    }
  });

  it('opens a port without a sign-in only in an instance made to be open to anybody', async () => {
    const { service, get, state } = world();
    const endpoint = {
      id: 'e1',
      applicationId: 'app-in-instance',
      fqdn: 'shop.lab.example.com',
      k8sNamespace: NS,
      k8sServicePort: 8080,
      gatewayConfig: {},
    };
    const FORK = { origin: { pullRequest: { fork: true } } };
    for (const made of [
      { settings: null },
      { settings: { network: { mode: 'open' } } },
      { settings: { signIn: true } },
      { settings: { signIn: false }, realData: { by: 'u1' } },
      { settings: { signIn: false }, ...FORK },
    ]) {
      Object.assign(state.instance, { realData: null, origin: {} }, made);
      await expect(service.openPublished('kc', endpoint)).rejects.toThrow(
        'does not ask for a sign-in',
      );
    }
    Object.assign(state.instance, { origin: {} });
    await service.openPublished('kc', endpoint);
    expect(get('NetworkPolicy', 'flui-published-e1')).toBeDefined();
    state.closed = 'e1';
    await expect(service.openPublished('kc', endpoint)).rejects.toThrow(
      'stays closed until',
    );
  });

  it('closes itself to a server that joins any cluster within a minute, and otherwise every ten', async () => {
    jest.useFakeTimers({ now: 0 });
    const { service, state, written, exceptions } = world();
    await service.prepare('inst-a');
    await service.keepFencesCurrent();
    written.length = 0;
    jest.setSystemTime(60_000);
    await service.keepFencesCurrent();
    expect(written).toEqual([]);

    state.servers.push('198.51.100.77');
    state.clusterDown = true;
    jest.setSystemTime(120_000);
    await service.keepFencesCurrent();
    state.clusterDown = false;
    jest.setSystemTime(180_000);
    await service.keepFencesCurrent();
    expect(exceptions()).toContain('198.51.100.77/32');

    state.servers.pop();
    jest.setSystemTime(240_000);
    await service.keepFencesCurrent();
    expect(exceptions()).not.toContain('198.51.100.77/32');

    written.length = 0;
    jest.setSystemTime(240_000 + 10 * 60_000);
    await service.keepFencesCurrent();
    expect(written).toContain('NetworkPolicy/flui-egress');
  });

  it('closes the others when one instance cannot be, and keeps to the servers it knows', async () => {
    const { service, state, put, get } = world();
    await service.prepare('inst-a');
    state.others = [{ id: 'inst-0', namespace: 'i-broken-1', clusterId: 'c1' }];
    put({
      kind: 'Namespace',
      metadata: {
        name: 'i-broken-1',
        labels: { 'flui.cloud/instance': 'inst-0' },
      },
    });
    state.refuseIn = 'i-broken-1';
    state.servers.push('198.51.100.77');
    state.unknown = ['server.example.org'];
    await service.keepFencesCurrent();
    const { except } = get('NetworkPolicy', 'flui-egress')!.spec.egress[0].to[0]
      .ipBlock;
    expect(except).toEqual(
      expect.arrayContaining(['198.51.100.77/32', '198.51.100.9/32']),
    );
  });
});
