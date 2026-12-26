import { DEFAULT_SANDBOX_QUOTA } from '../../sandbox/constants/sandbox-quota.manifest';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import { parseCpuMillis } from '../../infrastructure/clusters/utils/rebuild-scope.util';
import {
  Footprint,
  StackMember,
  areaInUse,
  fitStackToArea,
} from './guest-area-fit';

const MI = 1024 * 1024;
const quota = DEFAULT_SANDBOX_QUOTA;

const member = (
  id: string,
  cpu: { request?: string; limit?: string },
  memory: { request?: string; limit?: string },
  more: Partial<StackMember> = {},
): StackMember => ({
  id,
  replicas: 1,
  resources: { cpu, memory },
  ...more,
});

const demo = [
  member(
    'postgres',
    { request: '100m', limit: '1' },
    { request: '128Mi', limit: '512Mi' },
  ),
  member(
    'redis',
    { request: '50m', limit: '500m' },
    { request: '32Mi', limit: '128Mi' },
  ),
  member(
    'nats',
    { request: '25m', limit: '500m' },
    { request: '32Mi', limit: '256Mi' },
  ),
  member(
    'app',
    { request: '50m', limit: '1' },
    { request: '128Mi', limit: '256Mi' },
  ),
];

const footprintOf = (app: StackMember): Footprint => ({
  cpuRequest: parseCpuMillis(app.resources.cpu?.request),
  cpuLimit: parseCpuMillis(app.resources.cpu?.limit),
  memoryRequest: parseStorageQuantityToBytes(app.resources.memory?.request),
  memoryLimit: parseStorageQuantityToBytes(app.resources.memory?.limit),
});

const total = (apps: StackMember[]): Footprint =>
  apps.map(footprintOf).reduce(
    (a, b) => ({
      cpuRequest: a.cpuRequest + b.cpuRequest,
      cpuLimit: a.cpuLimit + b.cpuLimit,
      memoryRequest: a.memoryRequest + b.memoryRequest,
      memoryLimit: a.memoryLimit + b.memoryLimit,
    }),
    { cpuRequest: 0, cpuLimit: 0, memoryRequest: 0, memoryLimit: 0 },
  );

describe('an application fitted to a guest area', () => {
  it('shares the area among the components of a stack, so the last one is not refused', () => {
    const fitted = demo.map((app) => fitStackToArea(app, demo, quota));

    const sum = total(fitted);
    expect(sum.cpuRequest).toBeLessThanOrEqual(100);
    expect(sum.cpuLimit).toBeLessThanOrEqual(1500);
    expect(sum.memoryRequest).toBeLessThanOrEqual(256 * MI);
    expect(sum.memoryLimit).toBeLessThanOrEqual(1024 * MI);
    expect(fitted[0].resources).toEqual({
      cpu: { request: '44m', limit: '500m' },
      memory: { request: '102Mi', limit: '455Mi' },
    });
  });

  it('gives every component the same share whichever deploys first', () => {
    const reversed = [...demo].reverse();
    expect(fitStackToArea(demo[0], reversed, quota)).toEqual(
      fitStackToArea(demo[0], demo, quota),
    );
  });

  it('keeps what a stack declares when the area holds it, written out', () => {
    const app = member(
      'web',
      { request: '100m', limit: '0.5' },
      { request: '128Mi', limit: '0.25Gi' },
    );
    expect(fitStackToArea(app, [app], quota).resources).toEqual({
      cpu: { request: '100m', limit: '500m' },
      memory: { request: '128Mi', limit: '256Mi' },
    });
  });

  it('gives a container that declares nothing the area default', () => {
    const app = member('bare', {}, {});
    expect(fitStackToArea(app, [], quota).resources).toEqual({
      cpu: { request: '10m', limit: '250m' },
      memory: { request: '32Mi', limit: '256Mi' },
    });
  });

  it('brings a catalogue entry written for a whole machine down to the per-container maximum', () => {
    const app = member(
      'code',
      { request: '100m', limit: '2' },
      { request: '64Mi', limit: '2G' },
    );
    expect(fitStackToArea(app, [], quota).resources).toEqual({
      cpu: { request: '100m', limit: '1000m' },
      memory: { request: '64Mi', limit: '512Mi' },
    });
  });

  it('never leaves a guarantee above its ceiling', () => {
    const app = member(
      'greedy',
      { request: '4', limit: '4' },
      { request: '4Gi', limit: '4Gi' },
    );
    const { cpu, memory } = fitStackToArea(app, [], quota).resources;
    expect(parseCpuMillis(cpu!.request)).toBeLessThanOrEqual(
      parseCpuMillis(cpu!.limit),
    );
    expect(parseStorageQuantityToBytes(memory!.request)).toBeLessThanOrEqual(
      parseStorageQuantityToBytes(memory!.limit),
    );
  });

  it('starts an application added later with the room the others leave', () => {
    const app = member('late', {}, { request: '32Mi', limit: '256Mi' });
    const othersInUse: Footprint = {
      cpuRequest: 50,
      cpuLimit: 1000,
      memoryRequest: 128 * MI,
      memoryLimit: 900 * MI,
    };
    expect(
      fitStackToArea(app, [app], quota, othersInUse).resources.memory,
    ).toEqual({ request: '32Mi', limit: '124Mi' });
  });

  it('counts every copy an application may run', () => {
    const app = member(
      'api',
      { request: '10m', limit: '1' },
      { request: '32Mi', limit: '512Mi' },
      { replicas: 1, scaling: { enabled: true, maxReplicas: 4 } },
    );
    expect(fitStackToArea(app, [], quota).resources.memory?.limit).toBe(
      '256Mi',
    );
  });

  it('fits the companions of a component and writes them out too', () => {
    const app = member(
      'db',
      { request: '50m', limit: '1' },
      { request: '128Mi', limit: '512Mi' },
      {
        companions: {
          sidecars: [
            {
              name: 'shipper',
              image: 'shipper:1',
              memoryRequest: '64Mi',
              memoryLimit: '512Mi',
            },
          ],
          initContainers: [{ name: 'restore', image: 'restore:1' }],
        },
      },
    );
    const fitted = fitStackToArea(app, [], quota);
    expect(fitted.resources.memory?.limit).toBe('512Mi');
    expect(fitted.companions?.sidecars?.[0]).toEqual({
      name: 'shipper',
      image: 'shipper:1',
      cpuRequest: '10m',
      cpuLimit: '250m',
      memoryRequest: '64Mi',
      memoryLimit: '512Mi',
    });
    expect(fitted.companions?.initContainers?.[0].memoryLimit).toBe('256Mi');
  });

  it('takes a connection pooler off the top, since its size is fixed', () => {
    const app = member(
      'pg',
      { request: '10m', limit: '1' },
      { request: '32Mi', limit: '512Mi' },
    );
    const crowd = [
      app,
      member('other', { request: '10m', limit: '1' }, { limit: '512Mi' }),
    ];
    const pooled = {
      ...app,
      pooler: { enabled: true, replicas: 2 },
    } as unknown as StackMember;
    expect(fitStackToArea(app, crowd, quota).resources.memory?.limit).toBe(
      '512Mi',
    );
    expect(fitStackToArea(pooled, crowd, quota).resources.memory?.limit).toBe(
      '384Mi',
    );
  });

  it('leaves room for its own pooler beside an application already running at full size', () => {
    const shop = member(
      'shop',
      { request: '20m', limit: '200m' },
      { request: '32Mi', limit: '128Mi' },
    );
    const database = {
      ...member(
        'pg',
        { request: '100m', limit: '1' },
        { request: '256Mi', limit: '512Mi' },
      ),
      pooler: { enabled: true, replicas: 1 },
    } as unknown as StackMember;
    const pooler: Footprint = {
      cpuRequest: 25,
      cpuLimit: 500,
      memoryRequest: 32 * MI,
      memoryLimit: 128 * MI,
    };

    const fitted = fitStackToArea(
      database,
      [database, shop],
      quota,
      footprintOf(shop),
    );
    const all = total([shop, fitted]);

    expect(all.cpuLimit + pooler.cpuLimit).toBeLessThanOrEqual(
      parseCpuMillis(quota.cpuLimit),
    );
    expect(all.cpuRequest + pooler.cpuRequest).toBeLessThanOrEqual(
      parseCpuMillis(quota.cpuRequest),
    );
    expect(all.memoryRequest + pooler.memoryRequest).toBeLessThanOrEqual(
      parseStorageQuantityToBytes(quota.memoryRequest),
    );
  });
});

describe('what the pods of an area hold', () => {
  const pod = (
    containers: Array<Record<string, string>>,
    init: Array<Record<string, string>> = [],
    phase = 'Running',
  ) => {
    const of = (r: Record<string, string>) => ({
      resources: {
        requests: { cpu: r.cpu, memory: r.memory },
        limits: { cpu: r.cpuLimit, memory: r.memoryLimit },
      },
    });
    return {
      spec: { containers: containers.map(of), initContainers: init.map(of) },
      status: { phase },
    };
  };

  it('adds up running containers, takes a larger init container instead, and skips finished pods', () => {
    const inUse = areaInUse([
      pod([
        { cpu: '10m', memory: '32Mi', cpuLimit: '250m', memoryLimit: '256Mi' },
        { cpu: '10m', memory: '32Mi', cpuLimit: '250m', memoryLimit: '256Mi' },
      ]),
      pod(
        [{ cpu: '10m', memory: '32Mi', cpuLimit: '100m', memoryLimit: '64Mi' }],
        [{ cpu: '50m', memory: '16Mi', cpuLimit: '1', memoryLimit: '128Mi' }],
      ),
      pod(
        [{ cpu: '1', memory: '1Gi', cpuLimit: '1', memoryLimit: '1Gi' }],
        [],
        'Succeeded',
      ),
    ]);
    expect(inUse).toEqual({
      cpuRequest: 70,
      cpuLimit: 1500,
      memoryRequest: 96 * MI,
      memoryLimit: 640 * MI,
    });
  });
});
