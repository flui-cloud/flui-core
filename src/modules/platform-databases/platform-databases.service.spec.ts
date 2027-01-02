import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { NodeType } from '../infrastructure/clusters/entities/cluster-node.entity';
import { PlatformDatabasesService } from './platform-databases.service';

jest.mock('@kubernetes/client-node', () => ({}));

const volume = (name: string, claim: string, path: string, left = false) => ({
  metadata: { name },
  spec: {
    claimRef: { namespace: 'flui-system', name: claim },
    local: { path: `/var/lib/flui/${path}/${name}` },
    persistentVolumeReclaimPolicy: left ? 'Retain' : 'Delete',
  },
  status: { phase: left ? 'Released' : 'Bound' },
});

const on = (path: string) => [
  volume('pg', 'postgres-data', path),
  volume('rd', 'redis-data', path),
];

function service(with_: {
  volumes: object[];
  said?: string;
  operations?: number;
  nodes?: object[];
}) {
  const run = jest.fn().mockResolvedValue(with_.said ?? 'STARTED');
  const count = (n: number) => ({ count: jest.fn().mockResolvedValue(n) });
  const operations = count(with_.operations ?? 0);
  const jobs = [count(0), count(0)];
  const made = new PlatformDatabasesService(
    {
      findOne: jest.fn().mockResolvedValue({
        kubeconfigEncrypted: 'sealed',
        nodes: with_.nodes ?? [
          { nodeType: NodeType.WORKER, serverName: 'worker-1' },
          { nodeType: NodeType.MASTER, serverName: 'control-1' },
        ],
      }),
    } as never,
    operations as never,
    { find: jest.fn().mockResolvedValue([]) } as never,
    jobs[0] as never,
    jobs[1] as never,
    {
      getKubeClient: () => ({
        coreApi: {
          listPersistentVolume: async () => ({ items: with_.volumes }),
        },
      }),
      readObject: jest.fn().mockResolvedValue(null),
    } as never,
    { decrypt: () => 'kubeconfig' } as never,
    { run } as never,
  );
  return { made, run, operations, jobs };
}

describe('moving the databases of Flui', () => {
  it('starts on the server Flui runs on', async () => {
    const { made, run } = service({ volumes: on('storage') });
    const view = await made.move('ada');
    expect(run.mock.calls[0][1]).toBe('control-1');
    expect(view.move?.state).toBe('checking');
    expect(view.canMove).toBe(false);
  });

  it('does nothing when they are there already', async () => {
    const { made, run } = service({ volumes: on('local') });
    expect((await made.move('ada')).place).toBe('server');
    expect(run).not.toHaveBeenCalled();
  });

  it('waits for what is under way', async () => {
    const { made, run } = service({ volumes: on('storage'), operations: 2 });
    await expect(made.move('ada')).rejects.toThrow(ConflictException);
    expect(run).not.toHaveBeenCalled();
  });

  it('does not wait for a record nothing has touched for hours', async () => {
    const { made, operations, jobs } = service({ volumes: on('storage') });
    await made.view();
    for (const counted of [operations, ...jobs]) {
      const since = counted.count.mock.calls[0][0].where.updatedAt.value;
      expect(Date.now() - since.getTime()).toBeGreaterThanOrEqual(
        6 * 3_600_000,
      );
    }
  });

  it('says when one is under way on the server, or when none started', async () => {
    const busy = service({ volumes: on('storage'), said: 'BUSY' });
    await expect(busy.made.move(null)).rejects.toThrow('already moving');
    const silent = service({ volumes: on('storage'), said: '' });
    await expect(silent.made.move(null)).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('refuses without a server to reach', async () => {
    const { made } = service({ volumes: on('storage'), nodes: [] });
    await expect(made.view()).rejects.toThrow(ServiceUnavailableException);
  });
});

describe('removing the files a move left', () => {
  const old = 'pvc-1f0e6a52-7c1b-4b0e-9a55-3d2f8c1e7b90';
  const left = volume(old, 'postgres-data', 'storage', true);

  it('never while the databases run from the shared volume', async () => {
    const { made, run } = service({ volumes: [...on('storage'), left] });
    await expect(made.dropEarlierCopies()).rejects.toThrow(ConflictException);
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps saying they are there until the server says they are gone', async () => {
    const volumes = [...on('local'), left];
    const gone = service({ volumes, said: `DROPPED ${old}` });
    expect((await gone.made.dropEarlierCopies()).earlierCopies).toBe(false);
    const kept = service({ volumes, said: `KEPT ${old}` });
    expect((await kept.made.dropEarlierCopies()).earlierCopies).toBe(true);
  });
});
