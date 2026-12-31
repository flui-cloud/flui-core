jest.mock('@kubernetes/client-node', () => ({}));

import { EMPTY, of } from 'rxjs';
import { SpeedRunService } from './speed-run.service';

const place = (id: string, node: string | null) =>
  ({
    id,
    name: id,
    address: '88.0.0.1',
    port: 443,
    node,
    kubeconfig: id,
    servers: [
      { serverName: 'other', ipAddress: '88.0.0.2' },
      { serverName: 'door', ipAddress: '88.0.0.1' },
    ],
  }) as any;

function setup(
  output: any = of({ bytes: 100_000_000, seconds: 1, done: true }),
) {
  const did: [string, string, any][] = [];
  const kubernetes = {
    listIngressNodeStates: async () => [
      { name: 'other', ready: true, servesIngress: true, externalIps: [] },
      { name: 'door', ready: true, servesIngress: true, externalIps: [] },
    ],
    ensureNamespaceExists: async (where: string, name: string) =>
      did.push([where, 'opened', name]),
    deleteNamespace: async (where: string, name: string) => {
      did.push([where, 'closed', name]);
    },
    getKubeClient: (where: string) => ({
      batchApi: {
        createNamespacedJob: async ({ body }: any) => {
          did.push([where, 'job', body]);
          return { ...body, metadata: { ...body.metadata, uid: 'uid-1' } };
        },
        deleteNamespacedJob: async ({ name }: any) => {
          did.push([where, 'removed', name]);
        },
      },
      coreApi: {
        createNamespacedService: async ({ body }: any) =>
          did.push([where, 'service', body]),
        listNamespacedPod: async () => ({
          items: [{ status: { podIP: '10.42.0.9' } }],
        }),
      },
      networkingApi: {
        createNamespacedIngress: async ({ body }: any) =>
          did.push([where, 'ingress', body]),
      },
    }),
  };
  const runs = new SpeedRunService(
    kubernetes as never,
    { follow: () => output } as never,
  );
  const of_ = (kind: string) => did.filter(([, k]) => k === kind);
  const env = (job: any) =>
    Object.fromEntries(
      job.spec.template.spec.containers[0].env.map((e: any) => [
        e.name,
        e.value,
      ]),
    );
  return { runs, did, of: of_, env };
}

describe('one way of a speed test', () => {
  it('between clusters goes through the web address, open to one name and one path that go with the program', async () => {
    const { runs, of: all, env } = setup();
    expect(
      await runs.measure(place('a', null), place('b', null), () => undefined),
    ).toBe(800);
    const [[, , send], [where, , receive]] = all('job');
    const [[, , ingress]] = all('ingress');
    expect(where).toBe('b');
    expect(send.spec.template.spec.nodeName).toBe('door');
    expect(receive.spec.template.spec.nodeName).toBe('door');
    const [rule] = ingress.spec.rules;
    expect(rule.host).toMatch(/^speed-[0-9a-f]{12}\.flui\.invalid$/);
    expect(rule.http.paths).toHaveLength(1);
    expect(rule.http.paths[0]).toMatchObject({
      path: `/${env(send).TOKEN}`,
      pathType: 'Exact',
    });
    expect(ingress.metadata.ownerReferences[0].uid).toBe('uid-1');
    expect(all('service')[0][2].metadata.ownerReferences[0].uid).toBe('uid-1');
    expect(env(receive)).toMatchObject({
      HOST: rule.host,
      ADDRESS: '88.0.0.1',
      PORT: '443',
      SECURE: 'yes',
    });
  });

  it('goes where new work goes when no server answers at the address', async () => {
    const { runs, of: all } = setup();
    const moved = { ...place('a', null), address: '88.0.0.9' };
    await runs.measure(moved, place('b', null), () => undefined);
    expect(all('job')[0][2].spec.template.spec).not.toHaveProperty(
      'tolerations',
    );
  });

  it('between servers goes straight from one to the other, and opens nothing', async () => {
    const { runs, of: all, env } = setup();
    await runs.measure(place('a', 'one'), place('a', 'two'), () => undefined);
    expect(all('ingress')).toEqual([]);
    expect(all('service')).toEqual([]);
    const [[, , send], [, , receive]] = all('job');
    expect(send.spec.template.spec.nodeName).toBe('one');
    expect(receive.spec.template.spec.nodeName).toBe('two');
    expect(env(receive)).toMatchObject({ ADDRESS: '10.42.0.9', SECURE: 'no' });
  });

  it('has a place of its own in each cluster, and gives it back', async () => {
    const { runs, did } = setup();
    const both = [place('a', null), place('b', null)];
    await runs.open(both);
    await runs.close(both);
    await runs.open([place('a', 'one'), place('a', 'two')]);
    expect(did.map(([where, what]) => `${what} ${where}`)).toEqual([
      'opened a',
      'opened b',
      'closed a',
      'closed b',
      'opened a',
    ]);
  });

  it('removes both programs even when nothing arrived', async () => {
    const { runs, of: all } = setup(EMPTY);
    expect(
      await runs.measure(place('a', null), place('b', null), () => undefined),
    ).toBeNull();
    expect(all('removed').map(([where]) => where)).toEqual(['a', 'b']);
  });
});
