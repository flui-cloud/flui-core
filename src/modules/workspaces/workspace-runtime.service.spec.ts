import { Writable } from 'node:stream';
import { WorkspaceRuntimeService } from './workspace-runtime.service';

jest.mock('@kubernetes/client-node', () => ({}));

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
