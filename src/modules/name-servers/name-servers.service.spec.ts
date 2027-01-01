import { ClusterStatus } from '../infrastructure/clusters/entities/cluster.entity';
import {
  OperationStatus,
  OperationType,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { NameServersService } from './name-servers.service';

jest.mock('@kubernetes/client-node', () => ({}));

const sample = (metric: object, value: number) => ({
  metric,
  value: [0, String(value)],
});

function world(
  over: {
    metadata?: object;
    status?: ClusterStatus;
    provider?: string;
    going?: OperationType;
    answers?: unknown[];
    own?: unknown[];
  } = {},
) {
  const cluster = {
    id: 'c',
    name: 'production',
    provider: over.provider ?? 'hetzner',
    status: over.status ?? ClusterStatus.READY,
    kubeconfigEncrypted: 'sealed',
    metadata: over.metadata ?? {},
    nodes: [
      { serverName: 'm-1', nodeType: 'master' },
      { serverName: 'w-1', nodeType: 'worker' },
    ],
  };
  const clusters = {
    findOne: async () => cluster,
    find: async () => [cluster],
    update: jest.fn(),
  };
  const operations = {
    findOne: async ({ where }: { where: { status?: unknown } }) =>
      where.status && over.going
        ? { operationType: over.going, status: OperationStatus.IN_PROGRESS }
        : null,
  };
  const answers = over.answers ?? [
    sample({ node: 'm-1', address: '8.8.8.8', position: '2' }, 1),
    sample({ node: 'm-1', address: '1.1.1.1', position: '1' }, 1),
    sample({ node: 'w-1', address: '1.1.1.1', position: '1' }, 0),
    sample({ node: 'w-1', address: '8.8.8.8', position: '2' }, 1),
    sample({ node: 'w-1', address: '2606:4700:4700::1111', position: '0' }, 1),
  ];
  const own = over.own ?? [
    sample({ node: 'm-1' }, 0),
    sample({ node: 'w-1' }, 0),
  ];
  const metrics = {
    queryInstant: async (query: string) => ({
      data: { result: query.includes('_own') ? own : answers },
    }),
  };
  const changes = { start: jest.fn() };
  const service = new NameServersService(
    clusters as never,
    operations as never,
    metrics as never,
    changes as never,
  );
  return { service, clusters, changes, cluster };
}

describe('the name servers of a cluster, as people see them', () => {
  it('shows what each server of an older cluster uses and whether it answers', async () => {
    const view = await world().service.view('c');
    expect(view.choice).toEqual({
      source: 'addresses',
      servers: ['1.1.1.1', '8.8.8.8'],
    });
    expect(view.ready).toBe('cloudflare-google');
    expect(view.canChange).toBe(true);
    expect(view.warning).toBeNull();
    expect(view.servers[1]).toMatchObject({
      server: 'w-1',
      follows: true,
      nameServers: [
        { address: '1.1.1.1', name: 'Cloudflare', answers: false },
        { address: '8.8.8.8', name: 'Google', answers: true },
      ],
      alsoOverIpv6: [{ address: '2606:4700:4700::1111', name: 'Cloudflare' }],
    });
  });

  it('says when a server uses others than the cluster is set to', async () => {
    const view = await world({
      metadata: {
        nameServers: { source: 'addresses', servers: ['9.9.9.10'] },
      },
    }).service.view('c');
    expect(view.servers.map((one) => one.follows)).toEqual([false, false]);
  });

  it('invents nothing for a server that has not reported', async () => {
    const view = await world({ answers: [], own: [] }).service.view('c');
    expect(view.choice).toBeNull();
    expect(view.says).toBe('Not reported yet');
    expect(view.servers[0]).toMatchObject({ reported: false, follows: null });
  });

  it('keeps what an older cluster uses, for the servers added later', async () => {
    const w = world({ metadata: { other: 1 } });
    await w.service.keepWhatIsFound();
    expect(w.clusters.update).toHaveBeenCalledWith(
      { id: 'c' },
      {
        metadata: {
          other: 1,
          nameServers: {
            source: 'addresses',
            servers: ['1.1.1.1', '8.8.8.8'],
          },
        },
      },
    );
  });

  it('never writes over a choice', async () => {
    const w = world({ metadata: { nameServers: { source: 'provider' } } });
    await w.service.keepWhatIsFound();
    expect(w.clusters.update).not.toHaveBeenCalled();
  });

  it('starts a change from what is in use', async () => {
    const w = world();
    await w.service.change(
      'c',
      { source: 'addresses', servers: ['9.9.9.10', '1.1.1.1'] },
      { userId: 'u' },
    );
    expect(w.changes.start).toHaveBeenCalledWith(
      w.cluster,
      { source: 'addresses', servers: ['1.1.1.1', '8.8.8.8'] },
      { source: 'addresses', servers: ['9.9.9.10', '1.1.1.1'] },
      { userId: 'u' },
    );
  });

  it.each([
    [{}, [], 'At least one'],
    [{}, ['1.1.1.1', '8.8.8.8'], 'already uses'],
    [{ going: OperationType.UPGRADE_K3S }, ['9.9.9.10'], 'is being updated'],
    [
      { going: OperationType.CHANGE_NAME_SERVERS },
      ['9.9.9.10'],
      'already being changed',
    ],
    [{ status: ClusterStatus.CREATING }, ['9.9.9.10'], 'not ready'],
  ])('refuses with %j %j', async (over, servers, said) => {
    const w = world(over);
    await expect(
      w.service.change('c', { source: 'addresses', servers }),
    ).rejects.toThrow(said);
    expect(w.changes.start).not.toHaveBeenCalled();
  });

  it('may set the same ones again when a server strayed', async () => {
    const w = world({
      own: [sample({ node: 'm-1' }, 0), sample({ node: 'w-1' }, 1)],
    });
    await w.service.change('c', {
      source: 'addresses',
      servers: ['1.1.1.1', '8.8.8.8'],
    });
    expect(w.changes.start).toHaveBeenCalled();
  });
});
