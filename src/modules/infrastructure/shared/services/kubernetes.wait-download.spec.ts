// Pulled in transitively and ship ESM that jest won't parse; unused on this path.
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { KubernetesService } from './kubernetes.service';

const IMAGE = 'ghcr.io/acme/web:1';
const TIMEOUT = 300_000;
const GRACE = 600_000;

describe('waiting for a workload whose image is still downloading', () => {
  let clock: number;

  beforeEach(() => {
    clock = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });

  afterEach(() => jest.restoreAllMocks());

  const serviceWhere = (opts: {
    readyAfterMs?: number;
    lastPull: 'Pulling' | 'Pulled';
  }) => {
    const start = clock;
    const service = new KubernetesService();
    jest.spyOn(service as never, 'sleep').mockImplementation((async (
      ms: number,
    ) => {
      clock += ms;
    }) as never);
    jest.spyOn(service, 'getResource').mockImplementation(async () => {
      const ready =
        opts.readyAfterMs !== undefined && clock - start >= opts.readyAfterMs
          ? 1
          : 0;
      return {
        metadata: { generation: 1 },
        spec: { replicas: 1 },
        status: {
          observedGeneration: 1,
          replicas: 1,
          updatedReplicas: 1,
          readyReplicas: ready,
          availableReplicas: ready,
        },
      } as never;
    });
    jest.spyOn(service, 'listPodsByLabel').mockResolvedValue([
      {
        metadata: { name: 'web-1' },
        status: {
          containerStatuses: [
            {
              name: 'web',
              image: IMAGE,
              imageID: '',
              ready: false,
              restartCount: 0,
              state: { waiting: { reason: 'ContainerCreating' } },
            },
          ],
        },
      },
    ] as never);
    jest
      .spyOn(service, 'listEventsFor')
      .mockResolvedValue([
        { reason: opts.lastPull, lastTimestamp: new Date(start) },
      ] as never);
    return { service, start };
  };

  it('keeps waiting past the timeout while the image arrives, and says so', async () => {
    const { service, start } = serviceWhere({
      readyAfterMs: TIMEOUT + 240_000,
      lastPull: 'Pulling',
    });
    const onDownloading = jest.fn();

    await expect(
      service.waitForReady(
        'kc',
        'Deployment',
        'web',
        'ns',
        TIMEOUT,
        'app=web',
        {
          graceMs: GRACE,
          onDownloading,
        },
      ),
    ).resolves.toBe(true);

    expect(clock - start).toBeGreaterThanOrEqual(TIMEOUT + 240_000);
    expect(onDownloading).toHaveBeenCalledWith([IMAGE]);
  });

  it('gives up when the grace ends, naming the image that never arrived', async () => {
    const { service, start } = serviceWhere({ lastPull: 'Pulling' });

    await expect(
      service.waitForReady(
        'kc',
        'Deployment',
        'web',
        'ns',
        TIMEOUT,
        'app=web',
        {
          graceMs: GRACE,
        },
      ),
    ).rejects.toThrow(
      /^Timeout waiting for Deployment\/web to be ready after 15 minutes: ghcr\.io\/acme\/web:1 was still downloading/,
    );
    expect(clock - start).toBeLessThan(TIMEOUT + GRACE + 10_000);
  });

  it('times out as before when the image is there and the app does not start', async () => {
    const { service, start } = serviceWhere({ lastPull: 'Pulled' });
    const onDownloading = jest.fn();

    await expect(
      service.waitForReady(
        'kc',
        'Deployment',
        'web',
        'ns',
        TIMEOUT,
        'app=web',
        {
          graceMs: GRACE,
          onDownloading,
        },
      ),
    ).rejects.toThrow(`after ${TIMEOUT}ms`);
    expect(clock - start).toBeLessThan(TIMEOUT + 10_000);
    expect(onDownloading).not.toHaveBeenCalled();
  });

  it('allows no grace to a caller that did not ask for one', async () => {
    const { service, start } = serviceWhere({ lastPull: 'Pulling' });

    await expect(
      service.waitForReady('kc', 'Deployment', 'web', 'ns', TIMEOUT, 'app=web'),
    ).rejects.toThrow(`after ${TIMEOUT}ms`);
    expect(clock - start).toBeLessThan(TIMEOUT + 10_000);
  });
});
