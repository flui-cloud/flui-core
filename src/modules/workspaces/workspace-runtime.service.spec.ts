import { Writable } from 'node:stream';
import { WorkspaceRuntimeService } from './workspace-runtime.service';

jest.mock('@kubernetes/client-node', () => ({
  Metrics: class {
    getPodMetrics = async () => ({ items: [] });
    getNodeMetrics = async () => ({
      items: [
        { metadata: { name: 'small' }, usage: { memory: '1710Mi' } },
        { metadata: { name: 'big' }, usage: { memory: '2600Mi' } },
      ],
    });
  },
}));
jest.mock('../../config/workspace-image.config', () => ({
  workspaceImage: () => 'image',
}));

const row = { id: 'w', clusterId: 'c', namespace: 'n' } as never;

type Exec = (stdout: Writable, signal: AbortSignal) => Promise<void>;

function answering(exec: Exec) {
  const none = {} as never;
  return new WorkspaceRuntimeService(
    { findOne: async () => ({ kubeconfigEncrypted: 'x' }) } as never,
    {
      execStream: (
        _kc: string,
        _ns: string,
        _selector: string,
        _command: string[],
        streams: { stdout: Writable },
        _container: string,
        signal: AbortSignal,
      ) => exec(streams.stdout, signal),
    } as never,
    { decrypt: () => 'kc' } as never,
    none,
    none,
    none,
  );
}

const never = () => new Promise<void>(() => undefined);

describe('What a Workspace is asked', () => {
  it('is cut off when it answers without end, instead of filling the memory of Flui', async () => {
    let signal: AbortSignal | undefined;
    const runtime = answering((stdout, s) => {
      signal = s;
      for (let i = 0; i < 10; i++) stdout.write(Buffer.alloc(64 * 1_024, 'y'));
      return never();
    });
    await expect(runtime.run(row, ['workspace-state'])).rejects.toThrow(
      'too much',
    );
    expect(signal?.aborted).toBe(true);
  });

  it('is let go of when it does not answer', async () => {
    let signal: AbortSignal | undefined;
    const runtime = answering((_, s) => {
      signal = s;
      return never();
    });
    await expect(
      runtime.run(row, ['workspace-state'], undefined, 20),
    ).rejects.toThrow('in time');
    expect(signal?.aborted).toBe(true);
  });

  it('says nothing of what it does when the answer makes no sense', async () => {
    const runtime = answering(async (stdout) => {
      stdout.write('{"busy":"everything"}');
    });
    expect(await runtime.activity(row)).toBeNull();
  });
});

describe('Where a Workspace is placed', () => {
  const node = (name: string, memory: string, unschedulable = false) => ({
    metadata: { name },
    spec: { unschedulable },
    status: { capacity: { memory } },
  });
  const cluster = (home: string | null, applied: string[] = []) =>
    new WorkspaceRuntimeService(
      { findOne: async () => ({ kubeconfigEncrypted: 'x' }) } as never,
      {
        getResource: async () =>
          home && {
            metadata: {
              annotations: { 'volume.kubernetes.io/selected-node': home },
            },
          },
        listNodes: async () => [
          node('small', '3814Mi'),
          node('big', '7745Mi'),
          node('closed', '7745Mi', true),
        ],
        listPodsEverywhere: async () => [],
        listDeploymentsEverywhere: async () => [],
        getNodeCapacityByName: async (_kc: string, name: string) => ({
          allocatable: { memory: name === 'small' ? 1_958 : 4_993, cpu: 2_000 },
          requested: { memory: 600, cpu: 500 },
        }),
        applyManifest: async (_kc: string, text: string) => applied.push(text),
        makeKubeConfig: () => ({}),
        parseMemory: (text: string) => Number.parseInt(text, 10),
      } as never,
      { decrypt: () => 'kc' } as never,
      {} as never,
      {} as never,
      {} as never,
    );
  const medium = {
    ...(row as object),
    size: 'medium',
    generation: 1,
    uid: 200_001,
  } as never;

  it('is a server that can take all it may use, and takes new work', async () => {
    expect(await cluster(null).roomFor('c', 'medium', 'n')).toEqual({
      fits: true,
      servers: ['big'],
    });
  });

  it('goes by what each server says it has in use', async () => {
    expect(await cluster(null).roomFor('c', 'small', 'n')).toEqual({
      fits: true,
      servers: ['small', 'big'],
    });
  });

  it('is the server of its files, even when another has more room', async () => {
    expect(await cluster('small').roomFor('c', 'medium', 'n')).toEqual({
      fits: false,
      reason: 'too_big',
    });
  });

  it('is told to the cluster when it is known', async () => {
    const applied: string[] = [];
    await cluster(null, applied).setMachine(medium, true, ['big']);
    await cluster(null, applied).setMachine(medium, true);
    expect(applied[0]).toContain('- big');
    expect(applied[1]).not.toContain('nodeAffinity');
  });
});
