import {
  ClusterEntity,
  ClusterStatus,
} from '../infrastructure/clusters/entities/cluster.entity';
import { NameServersChoice } from '../infrastructure/clusters/utils/name-servers.core';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { ChangeState } from './name-servers-change.core';
import { NameServersChangeService } from './name-servers-change.service';

jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../common/leadership/advisory-lock', () => ({
  withAdvisoryLock: async (_: unknown, __: string, work: () => unknown) => ({
    ran: true,
    result: await work(),
  }),
}));

const addresses = (...servers: string[]): NameServersChoice => ({
  source: 'addresses',
  servers,
});

const node = (name: string, ready = true, keeps = false) => ({
  metadata: {
    name,
    labels: keeps ? { 'node-role.kubernetes.io/control-plane': 'true' } : {},
  },
  status: {
    conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
  },
});

/** A cluster of three servers that answer what the test says. */
function world(over: { nodes?: unknown[] } = {}) {
  const cluster = {
    id: 'c',
    name: 'production',
    status: ClusterStatus.READY,
    kubeconfigEncrypted: 'sealed',
    metadata: { kept: 'yes' },
  } as unknown as ClusterEntity;
  const rows: InfrastructureOperationEntity[] = [];
  const saved: string[] = [];
  const operations = {
    create: (row: object) => ({ id: 'op', ...row }),
    save: async (row: InfrastructureOperationEntity) => {
      if (!rows.includes(row)) rows.push(row);
      saved.push((row.metadata as { names: ChangeState }).names.phase);
      return row;
    },
    find: async () =>
      rows.filter((row) => row.status === OperationStatus.IN_PROGRESS),
    findOne: async () => rows[0],
  };
  const clusters = {
    findOne: async () => cluster,
    update: jest.fn(async (_: unknown, set: { metadata: never }) => {
      cluster.metadata = set.metadata;
    }),
  };
  const ran: string[] = [];
  const said = {
    ask: (server: string) => `ASKED 9.9.9.10 yes\nASKED 1.1.1.1 ${server}`,
    change: (_server: string): string => 'CHANGED',
    undo: (_server: string): string => 'UNDONE',
    rescued: (_server: string): string => '',
  };
  said.ask = () => 'ASKED 9.9.9.10 yes\nASKED 1.1.1.1 yes';
  const hosts = {
    run: jest.fn(async (_: string, server: string, script: string) => {
      const what = script.includes('echo UNDONE')
        ? 'undo'
        : script.includes('echo CHANGED')
          ? 'change'
          : script.includes('ASKED')
            ? 'ask'
            : 'rescued';
      if (what === 'rescued') return said.rescued(server);
      ran.push(`${what} ${server}`);
      return said[what](server);
    }),
  };
  const names = {
    restart: jest.fn(async () => {
      ran.push('restart');
    }),
    found: jest.fn(async () => true),
    followWithCertificates: jest.fn(async () => true),
  };
  const kube = {
    listNodes: jest.fn(
      async () =>
        over.nodes ?? [node('m-1', true, true), node('w-2'), node('w-1')],
    ),
  };
  const service = new NameServersChangeService(
    clusters as never,
    operations as never,
    {} as never,
    kube as never,
    { decrypt: () => 'kubeconfig' } as never,
    hosts as never,
    names as never,
    { of: async () => ['ghcr.io', 'app.example.com'] } as never,
  );
  const change = async (
    wanted = addresses('9.9.9.10', '1.1.1.1'),
    before = addresses('1.1.1.1', '8.8.8.8'),
  ) => {
    await service.start(cluster, before, wanted, { userId: 'u', email: 'a@b' });
    for (let i = 0; i < 200 && rows[0].completedAt === undefined; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return rows[0];
  };
  return {
    service,
    change,
    cluster,
    clusters,
    hosts,
    names,
    kube,
    ran,
    said,
    rows,
    saved,
  };
}

describe('changing the name servers of a cluster', () => {
  it('tries them everywhere, then changes one server at a time, the ones that keep the cluster last', async () => {
    const w = world();
    const ended = await w.change();

    expect(ended.status).toBe(OperationStatus.COMPLETED);
    expect(ended.userId).toBe('u');
    expect(w.ran.slice(0, 3).sort()).toEqual(['ask m-1', 'ask w-1', 'ask w-2']);
    expect(w.ran.slice(3)).toEqual([
      'change w-1',
      'change w-2',
      'change m-1',
      'restart',
    ]);
    expect(w.cluster.metadata).toEqual({
      kept: 'yes',
      nameServers: addresses('9.9.9.10', '1.1.1.1'),
    });
    expect(w.names.followWithCertificates).toHaveBeenCalledWith(
      'kubeconfig',
      addresses('9.9.9.10', '1.1.1.1'),
    );
  });

  it('touches nothing when a new one does not answer from a server', async () => {
    const w = world();
    w.said.ask = (server) =>
      `ASKED 9.9.9.10 ${server === 'w-2' ? 'no' : 'yes'}\nASKED 1.1.1.1 yes`;
    const ended = await w.change();

    expect(ended.status).toBe(OperationStatus.FAILED);
    expect(ended.errorMessage).toBe(
      '9.9.9.10 does not answer from w-2. Nothing was changed.',
    );
    expect(w.ran.some((one) => !one.startsWith('ask'))).toBe(false);
    expect(w.clusters.update).not.toHaveBeenCalled();
  });

  it('touches nothing when a new one would lose the address of Flui', async () => {
    const w = world();
    w.said.ask = () =>
      'ASKED 9.9.9.10 yes\nASKED 1.1.1.1 yes\nTODAY app.example.com all\nMISSES 9.9.9.10 app.example.com';
    const ended = await w.change();
    expect(ended.errorMessage).toContain(
      '9.9.9.10 does not find app.example.com',
    );
    expect(w.ran.some((one) => !one.startsWith('ask'))).toBe(false);
  });

  it('checks after the change the names every server found before it', async () => {
    const w = world();
    w.said.ask = () =>
      'ASKED 9.9.9.10 yes\nASKED 1.1.1.1 yes\nTODAY app.example.com all';
    await w.change();
    const scripts = w.hosts.run.mock.calls.map((one) => one[2]);
    expect(
      scripts.filter((one) =>
        one.includes('for lost in ghcr.io app.example.com'),
      ),
    ).toHaveLength(3);
    expect(w.names.found).toHaveBeenCalledWith(
      'kubeconfig',
      expect.any(String),
      ['ghcr.io', 'app.example.com'],
    );
  });

  it('does not start with a server that is away, which would be left behind', async () => {
    const w = world({ nodes: [node('m-1'), node('w-1', false)] });
    const ended = await w.change();
    expect(ended.errorMessage).toContain('w-1 does not answer');
    expect(w.ran).toEqual([]);
  });

  it('puts back the servers already changed when one goes back by itself', async () => {
    const w = world();
    w.said.change = (server) =>
      server === 'w-2' ? 'BACK names stopped being found' : 'CHANGED';
    const ended = await w.change();

    expect(ended.status).toBe(OperationStatus.FAILED);
    expect(ended.errorMessage).toContain('On w-2, names stopped being found');
    expect(ended.errorMessage).toContain('back everywhere');
    expect(w.ran.slice(3)).toEqual([
      'change w-1',
      'change w-2',
      'undo w-1',
      'restart',
    ]);
    expect(w.clusters.update).not.toHaveBeenCalled();
  });

  it('puts all back when applications stop finding names', async () => {
    const w = world();
    w.names.found.mockResolvedValue(false);
    const ended = await w.change();

    expect(ended.errorMessage).toContain('stopped finding names');
    expect(w.ran.slice(7)).toEqual([
      'undo m-1',
      'undo w-2',
      'undo w-1',
      'restart',
    ]);
    expect(w.clusters.update).not.toHaveBeenCalled();
  });

  it('takes no answer for a change that may have happened, and undoes it', async () => {
    const w = world();
    w.hosts.run.mockImplementation(async (_, server, script) => {
      if (script.includes('echo UNDONE')) {
        w.ran.push(`undo ${server}`);
        return 'UNDONE';
      }
      if (script.includes('echo CHANGED')) throw new Error('no answer');
      return 'ASKED 9.9.9.10 yes\nASKED 1.1.1.1 yes';
    });
    const ended = await w.change();
    expect(w.ran).toEqual(['undo w-1', 'restart']);
    expect(ended.errorMessage).toContain('w-1 could not be changed');
  });

  it('says which server could not be put back', async () => {
    const w = world();
    w.names.found.mockResolvedValue(false);
    w.said.undo = (server) => (server === 'w-1' ? '' : 'UNDONE');
    const ended = await w.change();
    expect(ended.errorMessage).toContain('except on w-1');
  });

  it('goes on from where it was after the API restarts', async () => {
    const w = world();
    const first = await w.change();
    const names = (first.metadata as { names: ChangeState }).names;
    w.ran.length = 0;
    first.status = OperationStatus.IN_PROGRESS;
    first.metadata = {
      names: {
        ...names,
        phase: 'servers',
        servers: [
          { name: 'w-1', progress: 'changed' },
          { name: 'w-2', progress: 'waiting' },
          { name: 'm-1', progress: 'waiting' },
        ],
      },
    } as never;
    await w.service.resume();
    expect(w.ran).toEqual(['change w-2', 'change m-1', 'restart']);
    expect(first.status).toBe(OperationStatus.COMPLETED);
  });

  it('keeps what somebody put back over SSH while the API was away', async () => {
    const half = world();
    half.said.change = (server) => (server === 'w-2' ? 'RESCUED' : 'CHANGED');
    const first = await half.change();
    expect(first.status).toBe(OperationStatus.FAILED);
    expect(first.errorMessage).toContain('put back over SSH');
    expect(half.clusters.update).not.toHaveBeenCalled();

    const late = world();
    late.said.rescued = () => 'RESCUED';
    const second = await late.change();
    expect(second.errorMessage).toContain('put back over SSH');
    expect(late.clusters.update).not.toHaveBeenCalled();
    expect(late.names.followWithCertificates).not.toHaveBeenCalled();
  });

  it('also changes a server that joined meanwhile', async () => {
    const w = world();
    const all = await w.kube.listNodes();
    w.kube.listNodes
      .mockResolvedValueOnce(all)
      .mockResolvedValue([...all, node('w-3')]);
    await w.change();
    expect(w.ran).toContain('change w-3');
    expect(w.ran.filter((one) => one === 'restart')).toHaveLength(1);
  });

  it('keeps the change when only the certificate checks could not follow, and says so', async () => {
    const w = world();
    w.names.followWithCertificates.mockRejectedValue(new Error('away'));
    const ended = await w.change();
    expect(ended.status).toBe(OperationStatus.COMPLETED);
    expect(
      (ended.metadata as { names: ChangeState }).names.notes.join(' '),
    ).toContain('Certificates still check names');
  });

  it('warns at the end when new names may be found late', async () => {
    const w = world();
    w.said.ask = () => 'ASKED 10.0.0.53 yes';
    const ended = await w.change(addresses('10.0.0.53'));
    expect(
      (ended.metadata as { names: ChangeState }).names.notes.join(' '),
    ).toContain('take longer');
  });
});
