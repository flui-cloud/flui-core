import { Logger } from '@nestjs/common';
import {
  backupFailureFrom,
  ProgramFailedError,
} from '../../backups/services/backup-failure.util';
import { KopiaVolumeEngineService } from './kopia-volume-engine.service';

jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../common/leadership/advisory-lock', () => ({
  withAdvisoryLockWaiting: (_db: unknown, _key: string, task: () => unknown) =>
    task(),
}));

const owner = { uid: 200_001, priorityClassName: 'low' };
const location = { bucket: 'b', endpoint: 'https://s3.example.test' } as never;
const credentials = {
  password: 'p',
  accessKeyId: 'a',
  secretAccessKey: 's',
};

const restore = (namespace: string, personal: boolean) => ({
  kubeconfig: 'kc',
  repositoryKey: `r-${namespace}`,
  credentials,
  job: {
    jobName: `job-${namespace}`,
    namespace,
    repositoryAppId: 'x',
    location,
    targetPvcName: 'files',
    primarySnapshotId: 'aaaa0000bbbb1111',
    labels: {},
    ...(personal && { owner }),
  },
});

describe('KopiaVolumeEngineService', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const bench = (job: (namespace: string) => unknown) => {
    const applied: string[] = [];
    const engine = new KopiaVolumeEngineService(
      {
        applyManifest: async (_kc: string, text: string) => {
          const { kind, metadata } = JSON.parse(text);
          if (kind === 'Job') applied.push(metadata.namespace);
        },
        getResource: async (
          _kc: string,
          _kind: string,
          _n: string,
          ns: string,
        ) => job(ns),
        listResourcesByLabel: async () => [],
        deleteResource: async () => undefined,
      } as never,
      {} as never,
    );
    return { engine, applied };
  };

  it('gives up its place when the Job is removed, instead of waiting for hours', async () => {
    const { engine } = bench(() => null);
    const ended = engine.restore(restore('gone', true)).catch((e: Error) => e);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(String(await ended)).toContain('was removed');
  });

  it('keeps an application’s copy going while the volumes of people wait', async () => {
    const { engine, applied } = bench(() => ({ status: {} }));
    for (const ns of ['ws-1', 'ws-2', 'ws-3']) {
      void engine.restore(restore(ns, true)).catch(() => undefined);
    }
    void engine.restore(restore('app', false)).catch(() => undefined);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(applied.sort((a, b) => a.localeCompare(b))).toEqual([
      'app',
      'ws-1',
      'ws-2',
    ]);
  });
});

it('keeps the end of the log whole when a Job fails, for the reason may be past what the error quotes', async () => {
  const log = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
  const last = `unable to complete PutBlob(${'a'.repeat(600)}): 503 Service Unavailable`;
  const k8s = {
    applyManifest: async () => undefined,
    deleteResource: async () => undefined,
    getResource: async () => ({
      status: { conditions: [{ type: 'Failed', status: 'True' }] },
    }),
    listResourcesByLabel: async () => [{ metadata: { name: 'pod' } }],
    getPodLogs: async () => `FLUI_KOPIA_CREATED=1\nstarting\n${last}\n`,
  };
  const engine = new KopiaVolumeEngineService(k8s as never, {} as never);
  const failure = await (
    engine as never as { runJob: (args: object) => Promise<string> }
  )
    .runJob({
      kubeconfig: 'kc',
      namespace: 'shop',
      jobName: 'kopia-snap-1',
      labels: {},
      credentials: {},
      manifest: {},
      deadlineSeconds: 1,
    })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProgramFailedError);
  expect((failure as Error).message.length).toBeLessThan(500);
  expect(backupFailureFrom(failure)).toBe(
    'The backup storage did not answer, so this backup was not finished.',
  );
  expect(log).toHaveBeenCalledWith(expect.stringContaining(last));
  log.mockRestore();
});
