import { DrainPod, DrainSubject, checkDrain, drainSummary } from './drain.core';

const pod = (over: Partial<DrainPod> = {}): DrainPod => ({
  name: 'checkout-7d8f',
  namespace: 'flui-apps',
  ownerKind: 'ReplicaSet',
  mirror: false,
  boundVolumes: [],
  labels: { app: 'checkout' },
  ...over,
});

const subject = (over: Partial<DrainSubject> = {}): DrainSubject => ({
  nodeName: 'prod-eu-worker-2',
  isMaster: false,
  dedicatedApps: [],
  pods: [pod()],
  budgets: [],
  ...over,
});

describe('whether a node can be emptied', () => {
  it('clears a node whose pods all have somewhere else to go', () => {
    const check = checkDrain(subject());
    expect(check.ok).toBe(true);
    expect(check.blockers).toHaveLength(0);
  });

  it('lists what passed, so a yes is something a person can check', () => {
    const check = checkDrain(subject());
    expect(check.cleared.length).toBeGreaterThan(0);
  });

  it('refuses the master by what it is, without counting a single pod', () => {
    const check = checkDrain(subject({ isMaster: true, pods: [] }));
    expect(check.ok).toBe(false);
    expect(check.blockers[0]).toMatchObject({ kind: 'is-master' });
  });

  it('refuses a machine an application keeps its data on, and names it', () => {
    const check = checkDrain(
      subject({ dedicatedApps: [{ id: 'a1', slug: 'postgres-main' }] }),
    );
    expect(check.ok).toBe(false);
    expect(check.blockers[0]).toMatchObject({
      kind: 'dedicated-app',
      what: 'postgres-main',
    });
  });

  it('refuses a bare pod: nothing would put it back anywhere', () => {
    const check = checkDrain(subject({ pods: [pod({ ownerKind: null })] }));
    expect(check.blockers[0].kind).toBe('no-controller');
  });

  it('refuses the machine a sleeping temporary instance keeps its data on, though nothing of it runs', () => {
    const check = checkDrain(
      subject({ pods: [], asleepVolumes: ['i-shop-1/data'] }),
    );
    expect(check.ok).toBe(false);
    expect(check.blockers).toEqual([
      expect.objectContaining({ kind: 'bound-volume', what: 'i-shop-1/data' }),
    ]);
    expect(check.cleared.join()).not.toContain('holds a volume');
  });

  it('refuses a pod holding a volume that lives on this machine', () => {
    const check = checkDrain(
      subject({ pods: [pod({ boundVolumes: ['data-checkout-0'] })] }),
    );
    expect(check.blockers[0]).toMatchObject({ kind: 'bound-volume' });
    expect(check.blockers[0].what).toContain('data-checkout-0');
  });

  it('refuses where a disruption budget permits nothing', () => {
    const check = checkDrain(
      subject({
        budgets: [
          {
            namespace: 'flui-apps',
            name: 'checkout-pdb',
            selector: { app: 'checkout' },
            disruptionsAllowed: 0,
          },
        ],
      }),
    );
    expect(check.blockers[0]).toMatchObject({ kind: 'disruption-budget' });
  });

  it('reads an empty selector as covering the namespace, not as covering nothing', () => {
    const check = checkDrain(
      subject({
        budgets: [
          {
            namespace: 'flui-apps',
            name: 'freeze',
            selector: {},
            disruptionsAllowed: 0,
          },
        ],
      }),
    );
    expect(check.ok).toBe(false);
  });

  it('leaves a budget that has not been evaluated out of the way', () => {
    const check = checkDrain(
      subject({
        budgets: [
          {
            namespace: 'flui-apps',
            name: 'checkout-pdb',
            selector: { app: 'checkout' },
            disruptionsAllowed: null,
          },
        ],
      }),
    );
    expect(check.ok).toBe(true);
  });

  it('does not let a budget in another namespace block a pod it cannot cover', () => {
    const check = checkDrain(
      subject({
        budgets: [
          {
            namespace: 'kube-system',
            name: 'coredns',
            selector: { app: 'checkout' },
            disruptionsAllowed: 0,
          },
        ],
      }),
    );
    expect(check.ok).toBe(true);
  });

  it('neither evicts a DaemonSet pod nor counts it against the drain', () => {
    const check = checkDrain(
      subject({
        pods: [pod({ ownerKind: 'DaemonSet', boundVolumes: ['/var/log'] })],
      }),
    );
    expect(check.ok).toBe(true);
    expect(check.cleared.join(' ')).toContain('run on every machine');
  });

  it('refuses a static pod, which is placed by the machine and cannot be evicted', () => {
    const check = checkDrain(
      subject({ pods: [pod({ mirror: true, ownerKind: null })] }),
    );
    expect(check.blockers).toHaveLength(1);
    expect(check.blockers[0].kind).toBe('not-evictable');
  });

  it('summarises into what stands in the way and what would clear it', () => {
    const check = checkDrain(
      subject({ dedicatedApps: [{ id: 'a1', slug: 'postgres-main' }] }),
    );
    const line = drainSummary(check);
    expect(line).toContain('postgres-main');
    expect(line).toContain('redeploy');
  });
});

describe('naming each application once', () => {
  it('does not name the volume of an application already named for keeping its data here', () => {
    const app = { id: 'a1', slug: 'postgres-main' };
    const check = checkDrain(
      subject({
        dedicatedApps: [app],
        pods: [
          pod({
            name: 'postgres-main-0',
            ownerKind: 'StatefulSet',
            boundVolumes: ['data-postgres-main-0'],
            application: app,
          }),
        ],
      }),
    );

    expect(check.blockers.map((b) => b.kind)).toEqual(['dedicated-app']);
    expect(check.cleared).not.toContain(
      'Nothing on this node holds a volume that cannot move with it.',
    );
  });

  it('carries the node and the application each blocker belongs to', () => {
    const app = { id: 'a2', slug: 'linkding' };
    const check = checkDrain(
      subject({
        pods: [pod({ boundVolumes: ['data'], application: app })],
      }),
    );

    expect(check.node).toBe('prod-eu-worker-2');
    expect(check.blockers[0].application).toEqual(app);
  });
});

describe('the machine the Flui API runs on', () => {
  const api = pod({
    name: 'flui-api-5f597b7d65-gcrhj',
    namespace: 'flui-system',
    labels: { app: 'flui-api' },
  });

  it('is refused, because the API is what carries out the removal', () => {
    const check = checkDrain(subject({ pods: [api, pod()] }));

    expect(check.ok).toBe(false);
    expect(check.blockers.map((b) => b.kind)).toEqual(['runs-flui-api']);
    expect(drainSummary(check)).toContain('Nothing is changed');
  });

  it('lets the node go when another copy of the API runs elsewhere', () => {
    const check = checkDrain(
      subject({ pods: [api, pod()], apiCopiesElsewhere: 1 }),
    );

    expect(check.ok).toBe(true);
    expect(check.moves?.map((m) => m.what)).toContain('flui-api');
  });

  it('is not confused with an app that happens to be called flui-api elsewhere', () => {
    const lookalike = pod({
      namespace: 'flui-apps',
      labels: { app: 'flui-api' },
    });
    expect(checkDrain(subject({ pods: [lookalike] })).ok).toBe(true);
  });
});

describe('what emptying the node would move', () => {
  it('lists each application once and tells the platform apart', () => {
    const app = { id: 'a3', slug: 'storefront' };
    const check = checkDrain(
      subject({
        pods: [
          pod({ name: 'storefront-1', application: app }),
          pod({ name: 'storefront-2', application: app }),
          pod({
            name: 'flui-web-676dbf7c95-fb65k',
            namespace: 'flui-system',
            labels: { app: 'flui-web' },
          }),
          pod({ name: 'node-exporter-x', ownerKind: 'DaemonSet' }),
        ],
      }),
    );

    expect(check.moves).toEqual([
      { what: 'storefront', system: false, application: app },
      { what: 'flui-web', system: true, application: null },
    ]);
  });

  it('refuses a server of the control plane by what it is, whatever runs on it', () => {
    const check = checkDrain(subject({ isServer: true }));
    expect(check.ok).toBe(false);
    expect(check.blockers.map((b) => b.kind)).toEqual(['is-server']);
  });

  it('refuses a node holding copies of replicated volumes, with the reason', () => {
    const check = checkDrain(subject({ holdsCopies: true }));
    expect(check.ok).toBe(false);
    expect(check.blockers[0]).toMatchObject({
      kind: 'holds-copies',
      what: 'prod-eu-worker-2',
    });
  });
});
