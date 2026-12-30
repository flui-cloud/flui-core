jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { LoadNotSeenError } from './continuous-backup-engine.interface';
import { PostgresDumpService } from './logical-dump.service';
import { DumpFamily } from './logical-dump.util';

const POD = {
  status: { phase: 'Running', podIP: '10.0.0.1' },
  metadata: { name: 'pod-1' },
  spec: { containers: [{ name: 'pg', image: 'postgres:16' }] },
};

function make(fail?: (kind: string, nth: number) => void) {
  const done: string[] = [];
  const applied: string[] = [];
  const k8s = {
    listResourcesByLabel: async (_kc: string, kind: string) =>
      kind === 'Pod' ? [POD] : [{ metadata: { name: 'flui-load-old' } }],
    applyManifest: async (_kc: string, manifest: string) => {
      const { kind } = JSON.parse(manifest);
      applied.push(kind);
      fail?.(kind, applied.filter((k) => k === kind).length);
      done.push(`apply ${kind}`);
    },
    getResource: async () => ({
      metadata: { uid: 'u' },
      status: { succeeded: 1 },
    }),
    execInPod: async () => '16.4',
    getPodLogs: async () => 'FLUI_DUMP_BYTES=42\nFLUI_LOAD_TABLES=3',
    deleteResource: async (_kc: string, kind: string, name: string) => {
      done.push(`delete ${kind} ${name === 'flui-load-old' ? 'old' : 'own'}`);
    },
  };
  const app = {
    id: 'app-1',
    clusterId: 'c',
    k8sNamespace: 'ns',
    slug: 'pg',
  };
  const dest = {
    id: 'dest-1',
    name: 'd',
    bucket: 'b',
    provider: 'generic_s3',
    endpoint: 'https://s3',
  };
  const service = Object.assign(Object.create(PostgresDumpService.prototype), {
    logger: { log: jest.fn(), warn: jest.fn() },
    engine: 'postgres-dump',
    family: DumpFamily.POSTGRES,
    sizes: new Map(),
    lastBackup: new Map(),
    encryption: { decrypt: (v: string) => v },
    appRepo: { findOne: async () => app },
    clusterRepo: { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) },
    k8s,
    policyRepo: {
      findDbPolicyForApp: async () => ({
        destinations: [{ role: 'primary', destinationId: 'dest-1' }],
      }),
    },
    destRepo: { findById: async () => dest },
    destinations: {
      passphraseFor: async () => 'passphrase',
      decryptPassphrase: () => 'passphrase',
      toCredentials: () => ({}),
    },
    storage: {
      forProvider: () => ({
        listObjects: async () => ({
          keys: ['dumps/src/20261220-100000/dump.pgdump'],
          hasMore: false,
        }),
      }),
    },
  }) as PostgresDumpService;
  const load = (assertCurrent?: () => Promise<void>, leaveSign = false) =>
    service.loadIntoRestored(
      'app-1',
      {
        sourceAppId: 'src',
        engineRef: '20261220-100000',
        destination: dest as never,
        leaveSign,
      },
      assertCurrent,
    );
  return { service, done, load };
}

describe('a dump that goes on through what happens around it', () => {
  it('is not given up because its keys could not be tied to it at once', async () => {
    const { service, done } = make((kind, nth) => {
      if (kind === 'Secret' && nth === 2) throw new Error('no answer');
    });
    expect(await service.baseBackup('app-1')).toBeTruthy();
    expect(done).toContain('delete Secret own');
  });

  it('is not started without its keys', async () => {
    const { service, done } = make((kind, nth) => {
      if (kind === 'Secret' && nth === 1) throw new Error('no answer');
    });
    await expect(service.baseBackup('app-1')).rejects.toThrow('no answer');
    expect(done).not.toContain('apply Job');
  });

  it('is loaded, and what another worker left at it stopped, only by whoever has its turn', async () => {
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    const overtakenAt = async (nth: number) => {
      const { load, done } = make();
      let asked = 0;
      await load(async () => {
        if (++asked >= nth) throw new Error('overtaken');
      }).catch((e: Error) => done.push(e.message));
      return done;
    };
    expect(await overtakenAt(1)).toEqual(['overtaken']);
    expect(await overtakenAt(2)).toEqual([
      'delete Job old',
      'delete Secret old',
      'overtaken',
    ]);
    expect(await overtakenAt(9)).toContain('apply Job');
    jest.restoreAllMocks();
  });
});

describe('a load one half of which died', () => {
  const ended = (exitCode: number, reason = 'Error') => ({
    terminated: { exitCode, reason },
  });
  const load = async (
    fetch: object,
    dump: object,
    events: object[] = [],
    image = 'postgres:16',
  ) => {
    let now = 0;
    let looks = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    const made = make();
    const database = {
      ...POD,
      spec: { containers: [{ name: 'pg', image }] },
    };
    const pod = {
      ...POD,
      status: {
        ...POD.status,
        containerStatuses: [
          { name: 'dump', image, state: dump },
          { name: 'fetch', state: fetch },
        ],
      },
    };
    Object.assign((made.service as any).k8s, {
      getResource: async () => {
        looks++;
        return { metadata: { uid: 'u' }, status: { active: 1 } };
      },
      listResourcesByLabel: async (
        _kc: string,
        kind: string,
        _ns: string,
        label: string,
      ) =>
        kind !== 'Pod' ? [] : [label.startsWith('job-name=') ? pod : database],
      getPodLogs: async () => '',
      listEventsFor: async () => events,
    });
    const said = await made.load().then(
      () => '',
      (e: Error) => e.message,
    );
    jest.restoreAllMocks();
    return { said, looks, done: made.done };
  };

  it.each([
    [ended(137, 'OOMKilled'), { running: {} }, /Reading.*all the memory/],
    [ended(137), { running: {} }, /What reads.* was stopped before its end/],
    [{ running: {} }, ended(137, 'OOMKilled'), /Loading.*all the memory/],
    [{ running: {} }, ended(143), /What loads.* was stopped before its end/],
    [
      { running: {} },
      ended(128, 'StartError'),
      /image of one of the two that load the backup could not run/,
    ],
    [
      { running: {} },
      { waiting: { reason: 'InvalidImageName' } },
      /image postgres:16 could not be downloaded/,
    ],
  ])('fails at once and says why (%#)', async (fetch, dump, why) => {
    const { said, looks, done } = await load(fetch, dump);
    expect(said).toMatch(why);
    expect(looks).toBeLessThan(4);
    expect(done).toContain('delete Job own');
  });

  it('says what becomes of what is written meanwhile, only of FerretDB', async () => {
    const said = async (image: string) =>
      (await load({ running: {} }, ended(143), [], image)).said;
    const removed =
      /restore it again\. What is written in this database before the next restore may be removed$/;
    expect(await said('ghcr.io/x/postgres-documentdb:17')).toMatch(removed);
    expect(await said('postgres:16')).not.toMatch(removed);
  });

  it.each([
    [{ running: {} }, { running: {} }],
    [ended(0, 'Completed'), { running: {} }],
    [ended(1), ended(1)],
    // It tells the other by itself, which ends with a reason of its own.
    [ended(1), { running: {} }],
    [ended(137), ended(1)],
    [{ running: {} }, { waiting: { reason: 'ImagePullBackOff' } }],
  ])('waits for the job otherwise (%#)', async (fetch, dump) => {
    const { said, looks } = await load(fetch, dump);
    expect(said).toBe('The database load failed');
    expect(looks).toBeGreaterThan(100);
  });
});

it('asks whoever read the storage why a load was not read whole', async () => {
  const { service, load } = make();
  Object.assign((service as any).k8s, {
    getResource: async () => ({ status: { failed: 1 } }),
    getPodLogs: async (_kc: string, _pod: string, _ns: string, of: string) =>
      of === 'fetch' ? 'object not found' : 'FLUI_LOAD_UNREAD',
  });
  await expect(load()).rejects.toThrow(/no longer in its storage/);
});

describe('a dump that was loaded just before Flui stopped', () => {
  const left = (
    job: object,
    logs: () => Promise<string> = async () => 'FLUI_LOAD_TABLES=3',
  ) => {
    const { service } = make();
    Object.assign((service as any).k8s, {
      listResourcesByLabel: async (_kc: string, kind: string) =>
        kind === 'Pod'
          ? [POD]
          : [
              {
                metadata: {
                  name: 'flui-load-1',
                  labels: { 'flui.cloud/dump-ref': 'ref-1' },
                },
                status: { succeeded: 1 },
                ...job,
              },
            ],
      getPodLogs: logs,
    });
    return service.loadedAlready('app-1', 'ref-1');
  };

  it('is known by the job that loaded it, with its tables', async () => {
    expect(await left({})).toEqual({ tables: 3, left: null });
    expect(
      await left({}, async () => {
        throw new Error('gone');
      }),
    ).toEqual({ tables: null, left: null });
  });

  it.each([
    ['it was still at it', { status: { active: 1 } }],
    ['it failed', { status: { failed: 1 } }],
    [
      'it loaded another one',
      {
        metadata: {
          name: 'flui-load-1',
          labels: { 'flui.cloud/dump-ref': 'ref-2' },
        },
      },
    ],
  ])('is not when %s', async (_what, job) => {
    expect(await left(job)).toBeNull();
  });

  it('is not said to have failed when the cluster did not answer to the end', async () => {
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 600_000));
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    const { service, load } = make();
    (service as any).k8s.getResource = async () => {
      throw new Error('no answer');
    };
    await expect(load()).rejects.toBeInstanceOf(LoadNotSeenError);
    (service as any).k8s.getResource = async () => ({ status: { active: 1 } });
    await expect(load()).rejects.toThrow(/load failed/);
    jest.restoreAllMocks();
  });

  it('leaves its job for a while when asked to, without the keys, until it is written down', async () => {
    const { service, load, done } = make();
    await load();
    expect(done).toContain('delete Job own');
    done.length = 0;
    await load(undefined, true);
    expect(done).toContain('delete Secret own');
    expect(done).not.toContain('delete Job own');
    done.length = 0;
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    await service.forgetLoad('app-1');
    expect(done).toContain('delete Job old');
    jest.restoreAllMocks();
  });
});
