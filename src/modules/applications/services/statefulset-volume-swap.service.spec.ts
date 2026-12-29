jest.mock('@kubernetes/client-node', () => ({}));

import { spareKindOf } from './spare-volumes.service';
import {
  StatefulSetVolumeSwapService,
  templateNameOf,
} from './statefulset-volume-swap.service';
import { PAUSED_LABEL } from '../../infrastructure/shared/utils/volume-pause-marks';

/**
 * A cluster that behaves like one for claims and volumes: a deleted claim
 * leaves its volume Released with the old claimRef, a claim naming a volume
 * binds only when that volume is Available, and a pod exists while the set
 * has a replica.
 */
class FakeCluster {
  objects = new Map<string, any>();
  key = (kind: string, name: string, ns?: string) =>
    `${kind}|${ns ?? ''}|${name}`;

  constructor(set = 'pg') {
    this.put('StatefulSet', set, 'db', {
      spec: {
        replicas: 1,
        volumeClaimTemplates: [{ metadata: { name: 'data' } }],
      },
    });
    this.put('Pod', `${set}-0`, 'db', {});
    this.pv('pv-live', `data-${set}-0`);
    this.pv('pv-copy', 'data-pg-0-restored-1');
    this.pvc(`data-${set}-0`, 'pv-live', { app: 'pg' });
    this.pvc('data-pg-0-restored-1', 'pv-copy', {});
  }

  put(kind: string, name: string, ns: string | undefined, body: any) {
    this.objects.set(this.key(kind, name, ns), {
      ...body,
      kind,
      metadata: {
        ...(body.metadata ?? {}),
        name,
        ...(ns ? { namespace: ns } : {}),
      },
    });
  }
  pv(name: string, claim: string) {
    this.put('PersistentVolume', name, undefined, {
      spec: {
        persistentVolumeReclaimPolicy: 'Delete',
        claimRef: { name: claim, namespace: 'db' },
        capacity: { storage: '5Gi' },
      },
      status: { phase: 'Bound' },
    });
  }
  pvc(name: string, pv: string, labels: Record<string, string>) {
    this.put('PersistentVolumeClaim', name, 'db', {
      metadata: { labels },
      spec: {
        volumeName: pv,
        accessModes: ['ReadWriteOnce'],
        resources: { requests: { storage: '5Gi' } },
      },
      status: { phase: 'Bound' },
    });
  }
  get(kind: string, name: string, ns?: string) {
    return this.objects.get(this.key(kind, name, ns)) ?? null;
  }

  readObject = jest.fn(
    async (_kc: string, _v: string, kind: string, name: string, ns?: string) =>
      this.get(kind, name, ns),
  );
  mergePatchObject = jest.fn(async (_kc: string, patch: any) => {
    const obj = this.get(
      patch.kind,
      patch.metadata.name,
      patch.metadata.namespace,
    );
    for (const [k, v] of Object.entries(patch.spec ?? {})) {
      if (v === null) delete obj.spec[k];
      else obj.spec[k] = v;
    }
    if (
      patch.kind === 'PersistentVolume' &&
      patch.spec &&
      'claimRef' in patch.spec &&
      !patch.spec.claimRef?.uid
    ) {
      obj.status.phase = 'Available';
    }
  });
  getResource = jest.fn(
    async (_kc: string, kind: string, name: string, ns?: string) =>
      this.get(kind, name, ns),
  );
  listResourcesOrThrow = jest.fn(async (_kc: string, kind: string) =>
    [...this.objects.values()].filter((o) => o.kind === kind),
  );
  deleteResource = jest.fn(
    async (_kc: string, kind: string, name: string, ns: string) => {
      const claim = this.get(kind, name, ns);
      this.objects.delete(this.key(kind, name, ns));
      if (kind === 'Job') return;
      const pv = this.get('PersistentVolume', claim.spec.volumeName);
      if (pv.spec.persistentVolumeReclaimPolicy === 'Delete') {
        this.objects.delete(this.key('PersistentVolume', pv.metadata.name));
      } else {
        pv.status.phase = 'Released';
      }
    },
  );
  createObject = jest.fn(async (_kc: string, obj: any) => {
    const pv = this.get('PersistentVolume', obj.spec.volumeName);
    if (pv?.status.phase !== 'Available')
      throw new Error(`${obj.spec.volumeName} is not available`);
    const reserved = pv.spec.claimRef;
    if (
      reserved?.name &&
      (reserved.name !== obj.metadata.name ||
        reserved.namespace !== obj.metadata.namespace)
    )
      throw new Error(`${obj.spec.volumeName} is reserved for another claim`);
    pv.spec.claimRef = {
      name: obj.metadata.name,
      namespace: obj.metadata.namespace,
    };
    pv.status.phase = 'Bound';
    this.put(
      'PersistentVolumeClaim',
      obj.metadata.name,
      obj.metadata.namespace,
      {
        ...obj,
        status: { phase: 'Bound' },
      },
    );
  });
  scaleWorkload = jest.fn(
    async (_kc: string, _k: string, ns: string, name: string, n: number) => {
      this.get('StatefulSet', name, ns).spec.replicas = n;
      if (n === 0) this.objects.delete(this.key('Pod', `${name}-0`, ns));
      else this.put('Pod', `${name}-0`, ns, {});
    },
  );
}

describe('StatefulSetVolumeSwapService', () => {
  const input = {
    kubeconfig: 'kc',
    namespace: 'db',
    statefulSet: 'pg',
    volumeName: 'data',
    restoredClaim: 'data-pg-0-restored-1',
    appId: 'app-1',
    now: new Date('2026-09-27T10:00:00Z'),
  };

  it('never opens a released volume to any claim, only to the one it is meant for (F-112)', async () => {
    const cluster = new FakeCluster();
    await new StatefulSetVolumeSwapService(cluster as never).swap(input);
    const releases = cluster.mergePatchObject.mock.calls
      .map(([, patch]) => patch)
      .filter(
        (patch: any) =>
          patch.kind === 'PersistentVolume' && 'claimRef' in (patch.spec ?? {}),
      );
    expect(releases.length).toBeGreaterThan(0);
    for (const patch of releases) {
      expect(patch.spec.claimRef).toMatchObject({
        namespace: 'db',
        name: expect.any(String),
      });
    }
  });

  it('puts the restored data under the claim the database uses and keeps the old data', async () => {
    const cluster = new FakeCluster();
    const result = await new StatefulSetVolumeSwapService(
      cluster as never,
    ).swap(input);

    expect(
      cluster.get('PersistentVolumeClaim', 'data-pg-0', 'db').spec.volumeName,
    ).toBe('pv-copy');
    expect(
      cluster.get('PersistentVolumeClaim', result.previousClaim, 'db').spec
        .volumeName,
    ).toBe('pv-live');
    expect(
      cluster.get('PersistentVolumeClaim', result.previousClaim, 'db').metadata
        .labels,
    ).toMatchObject({
      'flui.cloud/previous-volume': 'true',
      'flui-app-id': 'app-1',
    });
    expect(
      cluster.get('PersistentVolumeClaim', 'data-pg-0-restored-1', 'db'),
    ).toBeNull();
    expect(cluster.get('StatefulSet', 'pg', 'db').spec.replicas).toBe(1);
    expect(
      cluster.get('PersistentVolume', 'pv-copy').spec
        .persistentVolumeReclaimPolicy,
    ).toBe('Delete');
  });

  it('keeps the data from before each of two swaps of a database with the longest name', async () => {
    const statefulSet = 'a'.repeat(52);
    const cluster = new FakeCluster(statefulSet);
    const service = new StatefulSetVolumeSwapService(cluster as never);
    const { previousClaim: first } = await service.swap({
      ...input,
      statefulSet,
    });
    cluster.pv('pv-copy-2', 'restored-2');
    cluster.pvc('restored-2', 'pv-copy-2', {});
    const { previousClaim: second } = await service.swap({
      ...input,
      statefulSet,
      restoredClaim: 'restored-2',
      now: new Date('2026-09-27T10:00:01Z'),
    });

    const kept = [first, second].map((name) =>
      cluster.get('PersistentVolumeClaim', name, 'db'),
    );
    expect(kept.map((c) => c.spec.volumeName)).toEqual(['pv-live', 'pv-copy']);
    expect(kept.map((c) => spareKindOf(c.metadata.labels))).toEqual([
      'previous',
      'previous',
    ]);
    expect([first, second].map((name) => name.slice(-24))).toEqual([
      '-previous-20260927100000',
      '-previous-20260927100001',
    ]);
    expect(Math.max(first.length, second.length)).toBeLessThanOrEqual(63);
  });

  it('is refused while a copy of the database has it stopped', async () => {
    const cluster = new FakeCluster();
    const set = cluster.get('StatefulSet', 'pg', 'db');
    set.metadata.labels = { [PAUSED_LABEL]: 'true' };
    set.spec.replicas = 0;
    await expect(
      new StatefulSetVolumeSwapService(cluster as never).swap(input),
    ).rejects.toThrow(/stopped while a copy/);
    expect(cluster.scaleWorkload).not.toHaveBeenCalled();
    expect(set.metadata.labels).toEqual({ [PAUSED_LABEL]: 'true' });
  });

  describe('when something worked on its volume', () => {
    const jobOn = (cluster: FakeCluster, ended?: string) =>
      cluster.put('Job', 'flui-save-r1', 'db', {
        spec: {
          template: {
            spec: {
              volumes: [{ persistentVolumeClaim: { claimName: 'data-pg-0' } }],
            },
          },
        },
        status: ended ? { conditions: [{ type: ended, status: 'True' }] } : {},
      });

    it('takes away what is over, which would keep the volume from going', async () => {
      const cluster = new FakeCluster();
      jobOn(cluster, 'Complete');
      await new StatefulSetVolumeSwapService(cluster as never).swap(input);
      expect(cluster.get('Job', 'flui-save-r1', 'db')).toBeNull();
      expect(
        cluster.get('PersistentVolumeClaim', 'data-pg-0', 'db').spec.volumeName,
      ).toBe('pv-copy');
    });

    it.each(['goes on', 'is over and nobody read how'])(
      'is refused before anything stops while it %s',
      async (what) => {
        const cluster = new FakeCluster();
        jobOn(cluster, what === 'goes on' ? undefined : 'Complete');
        cluster.put('Secret', 'flui-save-r1', 'db', {});
        await expect(
          new StatefulSetVolumeSwapService(cluster as never).swap(input),
        ).rejects.toThrow(/copy of its data still has the volume.*ended\. Try/);
        expect(cluster.scaleWorkload).not.toHaveBeenCalled();
        expect(cluster.mergePatchObject).not.toHaveBeenCalled();
        expect(cluster.get('Job', 'flui-save-r1', 'db')).not.toBeNull();
      },
    );
  });

  it.each(['goes on', 'is over and nobody read how'])(
    'gives the database back with its data when a copy that %s took the volume while it stopped',
    async (what) => {
      const cluster = new FakeCluster();
      const before = structuredClone(cluster.objects);
      const stop = cluster.scaleWorkload.getMockImplementation();
      cluster.scaleWorkload.mockImplementationOnce(async (...asked) => {
        await stop(...asked);
        const isOver = what !== 'goes on';
        cluster.put('Secret', 'flui-copy-r1', 'db', {});
        cluster.put('Job', 'flui-copy-r1', 'db', {
          spec: {
            template: {
              spec: {
                volumes: [
                  { persistentVolumeClaim: { claimName: 'data-pg-0' } },
                ],
              },
            },
          },
          status: isOver
            ? { conditions: [{ type: 'Complete', status: 'True' }] }
            : {},
        });
      });
      await expect(
        new StatefulSetVolumeSwapService(cluster as never).swap(input),
      ).rejects.toThrow(
        /copy of its data still has the volume.* The database was stopped for it and is started again/,
      );
      expect(cluster.deleteResource).not.toHaveBeenCalled();
      cluster.objects.delete('Job|db|flui-copy-r1');
      cluster.objects.delete('Secret|db|flui-copy-r1');
      // The same claims on the same volumes, the pod, and what becomes of a volume later.
      expect([...cluster.objects].sort()).toEqual([...before].sort());
    },
  );

  it('names the volumes it has when asked for one it does not', async () => {
    const cluster = new FakeCluster();
    await expect(
      new StatefulSetVolumeSwapService(cluster as never).swap({
        ...input,
        volumeName: 'pgdata',
      }),
    ).rejects.toThrow('"data"');
    expect(cluster.scaleWorkload).not.toHaveBeenCalled();
  });

  describe('when its own claim does not go at once', () => {
    const MINUTE = 60_000;
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** Whether the claim was there to be started on, each time the database was. */
    const swapped = async (cluster: FakeCluster) => {
      const started: any[] = [];
      const scale = cluster.scaleWorkload.getMockImplementation();
      cluster.scaleWorkload.mockImplementation(async (...asked) => {
        if (asked[4] > 0) {
          const on = cluster.get('PersistentVolumeClaim', 'data-pg-0', 'db');
          started.push(
            on && !on.metadata.deletionTimestamp ? on.spec.volumeName : 'empty',
          );
        }
        return scale(...asked);
      });
      const failed = new StatefulSetVolumeSwapService(cluster as never)
        .swap(input)
        .then(
          () => null,
          (err: Error) => err.message,
        );
      await jest.advanceTimersByTimeAsync(20 * MINUTE);
      return { failure: await failed, started };
    };
    const goesAfter = (cluster: FakeCluster, minutes: number | null) => {
      const drop = cluster.deleteResource.getMockImplementation();
      cluster.deleteResource.mockImplementation(async (...asked) => {
        const [, kind, name, ns] = asked;
        if (name !== 'data-pg-0') return drop(...asked);
        cluster.get(kind, name, ns).metadata.deletionTimestamp = 'now';
        if (minutes) setTimeout(() => void drop(...asked), minutes * MINUTE);
      });
    };

    it('waits for it to go, and starts on its own volume again', async () => {
      const cluster = new FakeCluster();
      goesAfter(cluster, 4);
      const { failure, started } = await swapped(cluster);
      expect(failure).toContain('data-pg-0 is still there');
      expect(failure).not.toContain('left stopped');
      expect(started).toEqual(['pv-live']);
    });

    it('is left stopped when it never goes, and says where its data is', async () => {
      const cluster = new FakeCluster();
      goesAfter(cluster, null);
      const { failure, started } = await swapped(cluster);
      expect(failure).toMatch(/left stopped.*kept in the volume pv-live/);
      expect(started).toEqual([]);
      expect(cluster.get('StatefulSet', 'pg', 'db').spec.replicas).toBe(0);
      expect(cluster.get('PersistentVolume', 'pv-live')).not.toBeNull();
    });

    it('is left stopped when it cannot be made again, and not when that is for a moment', async () => {
      const refuse = async () => {
        throw new Error('admission refused');
      };
      const never = new FakeCluster();
      never.createObject.mockImplementation(refuse);
      const { failure, started } = await swapped(never);
      expect(failure).toMatch(
        /^admission refused\. The database is left stopped.*pv-live/,
      );
      expect(started).toEqual([]);

      const later = new FakeCluster();
      later.createObject
        .mockImplementationOnce(refuse)
        .mockImplementationOnce(refuse);
      expect(await swapped(later)).toEqual({
        failure:
          'admission refused. The restored data is kept in the volume pv-copy, which is not among the volumes of the application.',
        started: ['pv-live'],
      });
    });
  });

  describe('when it does not go as asked', () => {
    let cluster: FakeCluster;
    beforeEach(() => {
      jest.useFakeTimers();
      cluster = new FakeCluster();
    });
    afterEach(() => jest.useRealTimers());

    const NO_ANSWER = new Error('no answer');
    const PREVIOUS = 'data-pg-0-previous-20260927100000';
    const ended = async () => {
      const over = new StatefulSetVolumeSwapService(cluster as never)
        .swap(input)
        .catch((err: any) => err);
      await jest.advanceTimersByTimeAsync(30 * 60_000);
      const end = await over;
      return {
        end,
        code: end.getResponse?.().code,
        said: String(end.message),
        replicas: cluster.get('StatefulSet', 'pg', 'db').spec.replicas,
      };
    };
    const claim = () => cluster.get('PersistentVolumeClaim', 'data-pg-0', 'db');
    const policyOf = (pv: string) =>
      cluster.get('PersistentVolume', pv).spec.persistentVolumeReclaimPolicy;
    type Call =
      | 'createObject'
      | 'deleteResource'
      | 'mergePatchObject'
      | 'readObject'
      | 'scaleWorkload';
    /** Does something in place of a call, or before it when it says nothing. */
    const instead = (
      call: Call,
      does: (go: () => Promise<any>, ...asked: any[]) => Promise<any>,
    ) => {
      const real = cluster[call].getMockImplementation() as any;
      (cluster[call] as jest.Mock).mockImplementation((...asked: any[]) =>
        does(() => real(...asked), ...asked),
      );
    };
    const isPrevious = (obj: any) => obj.metadata.name === PREVIOUS;
    /** The claim of the data from before cannot be made. */
    const noPrevious = (times = Infinity) =>
      instead('createObject', async (go, _kc, obj) => {
        if (isPrevious(obj) && times-- > 0) throw new Error('quota exceeded');
        return go();
      });
    const neverStarts = (times = Infinity) =>
      instead('scaleWorkload', async (go, _kc, _k, _ns, _n, to) => {
        if (to > 0 && times-- > 0) throw NO_ANSWER;
        return go();
      });

    it('says that the restored data is in use and where the data from before is, which nothing removes', async () => {
      noPrevious();
      const { said, code, replicas } = await ended();
      // Only the one that has a claim goes with it again.
      expect([policyOf('pv-live'), policyOf('pv-copy')]).toEqual([
        'Retain',
        'Delete',
      ]);
      expect(code).toBe('RESTORED_DATA_IN_USE');
      expect(said).toBe(
        'quota exceeded. The restored data is in use all the same: the database is started again on it. The data it had before is kept in the volume pv-live, which is not among the volumes of the application.',
      );
      expect(replicas).toBe(1);
      expect(claim().spec.volumeName).toBe('pv-copy');
      expect(cluster.deleteResource).toHaveBeenCalledTimes(2);
    });

    it('names the volume of the application that has the data from before, when there is one', async () => {
      instead('readObject', async (go, _kc, _v, _kind, name) => {
        const found = await go();
        return name === PREVIOUS && found
          ? { ...found, status: { phase: 'Pending' } }
          : found;
      });
      const { said } = await ended();
      expect(said).toContain(`kept in the volume pv-live, as ${PREVIOUS}.`);
      expect(policyOf('pv-live')).toBe('Retain');
    });

    it('does not say that the restored data is in use while its volume is not ready', async () => {
      instead('readObject', async (go, _kc, _v, kind, name) => {
        const found = await go();
        return kind === 'PersistentVolumeClaim' &&
          name === 'data-pg-0' &&
          found?.spec.volumeName === 'pv-copy'
          ? { ...found, status: { phase: 'Pending' } }
          : found;
      });
      const { said, replicas } = await ended();
      expect(said).not.toContain('in use');
      expect(said).toContain('does not know whether it can start');
      expect(replicas).toBe(1);
      expect(policyOf('pv-copy')).toBe('Retain');
    });

    it.each([
      ['is on another volume', {}],
      ['is being deleted', { deletionTimestamp: 'now' }],
    ])(
      'does not take a volume with that name for the data from before when it %s',
      async (what, metadata) => {
        cluster.pv('pv-other', PREVIOUS);
        cluster.pvc(
          PREVIOUS,
          what === 'is being deleted' ? 'pv-live' : 'pv-other',
          {},
        );
        Object.assign(
          cluster.get('PersistentVolumeClaim', PREVIOUS, 'db').metadata,
          metadata,
        );
        const { said, code } = await ended();
        expect(code).toBe('RESTORED_DATA_IN_USE');
        expect(said).toContain(
          'kept in the volume pv-live, which is not among the volumes of the application.',
        );
        expect(policyOf('pv-live')).toBe('Retain');
      },
    );

    it('makes the volume of the data from before again when it could not at once', async () => {
      noPrevious(3);
      expect((await ended()).end).toEqual({
        claim: 'data-pg-0',
        previousClaim: PREVIOUS,
      });
    });

    it('frees again only the volume that is back on its claim', async () => {
      cluster.createObject.mockImplementationOnce(async () => {
        throw new Error('admission refused');
      });
      const { said, code } = await ended();
      expect(claim().spec.volumeName).toBe('pv-live');
      expect([policyOf('pv-live'), policyOf('pv-copy')]).toEqual([
        'Delete',
        'Retain',
      ]);
      expect(said).toContain('restored data is kept in the volume pv-copy');
      expect(code).toBeUndefined();
    });

    /** Somebody starts it while it has no claim: it is given a new one. */
    const startedMeanwhile = (volumeName?: string) =>
      cluster.createObject.mockImplementation(async () => {
        if (!claim()) {
          await cluster.scaleWorkload('kc', 'StatefulSet', 'db', 'pg', 1);
          cluster.pvc('data-pg-0', volumeName, {});
        }
        throw new Error('already exists');
      });

    it.each(['pv-new', undefined])(
      'stops a database that was started on a claim of neither: %s',
      async (volumeName) => {
        startedMeanwhile(volumeName);
        const { said, code, replicas } = await ended();
        expect(replicas).toBe(0);
        expect(code).toBe('VOLUME_SWAP_UNFINISHED');
        expect(said).toMatch(/left stopped.*kept in the volume pv-live/);
        expect(policyOf('pv-live')).toBe('Retain');
      },
    );

    it('does not say that it is stopped when it could not be', async () => {
      startedMeanwhile('pv-new');
      instead('scaleWorkload', async (go, _kc, _k, _ns, _n, to) => {
        if (to === 0 && claim().spec.volumeName === 'pv-new') throw NO_ANSWER;
        return go();
      });
      const { said, replicas } = await ended();
      expect(replicas).toBe(1);
      expect(said).not.toContain('left stopped');
      expect(said).toContain('may run on an empty one');
    });

    it('starts it again when the cluster stopped answering before its claim went', async () => {
      let silent = 0;
      cluster.deleteResource.mockImplementationOnce(async () => {
        silent = 20;
        throw NO_ANSWER;
      });
      instead('readObject', async (go) => {
        if (silent-- > 0) throw NO_ANSWER;
        return go();
      });
      const { said, replicas } = await ended();
      expect(replicas).toBe(1);
      expect(said).toBe(
        'no answer. The volume it was to use is not removed: it is among the volumes of the application.',
      );
    });

    it('does not take a cluster that never answers for a claim that is gone', async () => {
      let isSilent = false;
      cluster.deleteResource.mockImplementationOnce(async () => {
        isSilent = true;
        throw NO_ANSWER;
      });
      instead('readObject', async (go) => {
        if (isSilent) throw NO_ANSWER;
        return go();
      });
      const { said, code, replicas } = await ended();
      expect(replicas).toBe(0);
      expect(code).toBe('VOLUME_SWAP_UNFINISHED');
      expect(said).toContain('did not start it again');
      expect(said).toContain('kept in the volume pv-live');
      expect(said).not.toMatch(/start empty|left stopped/);
    });

    it('is not over until the database is told to start again, which it is more than once', async () => {
      neverStarts(3);
      expect(await ended()).toMatchObject({
        end: { previousClaim: PREVIOUS },
        replicas: 1,
      });
    });

    it('fails when the database cannot be started again, and says that its data is in place', async () => {
      neverStarts();
      const { said, code, replicas } = await ended();
      expect(replicas).toBe(0);
      expect(code).toBe('RESTORED_DATA_IN_USE');
      expect(said).toBe(
        `The database has the restored data, but is stopped: Flui could not start it again. Start it once the cluster answers. The data it had before is kept in the volume pv-live, as ${PREVIOUS}.`,
      );
    });

    const noReadsOnceStarting = () => {
      let isStarting = false;
      instead('scaleWorkload', async (go, _kc, _k, _ns, _n, to) => {
        isStarting ||= to > 0;
        return go();
      });
      instead('readObject', async (go) => {
        if (isStarting) throw NO_ANSWER;
        return go();
      });
    };

    it('says that it is stopped and can be started when neither the start nor a read is answered', async () => {
      neverStarts();
      noReadsOnceStarting();
      const { said, code, replicas } = await ended();
      expect(replicas).toBe(0);
      expect(code).toBe('RESTORED_DATA_IN_USE');
      expect(said).toBe(
        'The database has the restored data, but is stopped: Flui could not start it again. Start it once the cluster answers. The data it had before is kept in the volume pv-live.',
      );
    });

    it('does not say that its volume is not ready when it could not be read', async () => {
      noPrevious();
      noReadsOnceStarting();
      const { said, replicas } = await ended();
      expect(replicas).toBe(1);
      expect(said).not.toMatch(/not ready|in use/);
      expect(said).toContain(
        'is started again on the restored data, but Flui could not read whether its volume is ready',
      );
    });

    it('says that it is stopped also when its volume is not ready', async () => {
      neverStarts();
      instead('readObject', async (go, _kc, _v, _kind, name) => {
        const found = await go();
        return name === 'data-pg-0' && found?.spec.volumeName === 'pv-copy'
          ? { ...found, status: { phase: 'Pending' } }
          : found;
      });
      const { said, replicas } = await ended();
      expect(replicas).toBe(0);
      expect(said).toContain(
        'is stopped: Flui could not start it again. Start it once the cluster answers. Its volume is not ready yet',
      );
    });

    it('does not count a restored volume that is being deleted among those of the application', async () => {
      cluster.deleteResource.mockImplementationOnce(async () => {
        cluster.get(
          'PersistentVolumeClaim',
          input.restoredClaim,
          'db',
        ).metadata.deletionTimestamp = 'now';
        throw NO_ANSWER;
      });
      const { said, replicas } = await ended();
      expect(replicas).toBe(1);
      expect(said).toBe(
        'no answer. The restored data is kept in the volume pv-copy, which is not among the volumes of the application.',
      );
      expect(policyOf('pv-copy')).toBe('Retain');
    });

    it.each([
      [
        'what the cluster said when it refused',
        Object.assign(new Error('HTTP-Code: 422\nHeaders: {"audit-id":"a"}'), {
          code: 422,
          body: '{"kind":"Status","message":"exceeded quota: claims"}',
        }),
        'The cluster refused it: exceeded quota: claims. The restored',
      ],
      [
        'that the cluster did not answer, and not where it is',
        Object.assign(
          new Error('request to https://10.0.0.1:6443/api failed, reason: x'),
          { name: 'FetchError', code: 'ECONNRESET' },
        ),
        'The cluster did not answer. The restored',
      ],
    ])('says %s', async (_what, error, says) => {
      cluster.createObject.mockRejectedValueOnce(error);
      const { said } = await ended();
      expect(said.startsWith(says)).toBe(true);
      expect(said).not.toMatch(/HTTP-Code|audit-id|https:/);
    });

    it('starts it again when it stopped and the answer was lost', async () => {
      let isLost = false;
      instead('scaleWorkload', async (go) => {
        await go();
        if (isLost) return;
        isLost = true;
        throw NO_ANSWER;
      });
      const { said, replicas } = await ended();
      expect(replicas).toBe(1);
      expect(said).toBe(
        'no answer. The volume it was to use is not removed: it is among the volumes of the application.',
      );
      expect(cluster.deleteResource).not.toHaveBeenCalled();
    });

    describe('and a copy took the volume while the database stopped', () => {
      beforeEach(() => {
        instead('scaleWorkload', async (go, _kc, _k, _ns, _n, to) => {
          await go();
          if (to > 0) return;
          cluster.put('Secret', 'flui-copy-r1', 'db', {});
          const claimName = 'data-pg-0';
          const volumes = [{ persistentVolumeClaim: { claimName } }];
          cluster.put('Job', 'flui-copy-r1', 'db', {
            spec: { template: { spec: { volumes } } },
            status: {},
          });
        });
      });

      it('says that it is started again only when it is', async () => {
        neverStarts();
        const { end, said } = await ended();
        expect(end.getStatus()).toBe(409);
        expect(said).not.toContain('is started again');
        expect(said).toContain('Its data is as it was, but it is stopped');
      });

      it('says nothing of a start when it did not run before', async () => {
        cluster.get('StatefulSet', 'pg', 'db').spec.replicas = 0;
        const { said, replicas } = await ended();
        expect(replicas).toBe(0);
        expect(said).toMatch(/how it ended\. Try again later\.$/);
      });
    });

    it('leaves one that was stopped before as it was, with the restored data', async () => {
      cluster.get('StatefulSet', 'pg', 'db').spec.replicas = 0;
      noPrevious();
      const { said, replicas } = await ended();
      expect(replicas).toBe(0);
      expect(said).toContain('and is stopped as it was');
      expect(said).not.toContain('started again');
    });
  });

  it('leaves the database on its own data when binding the copy fails', async () => {
    const cluster = new FakeCluster();
    const create = cluster.createObject.getMockImplementation()!;
    cluster.createObject.mockImplementationOnce(async () => {
      throw new Error('admission refused');
    });
    cluster.createObject.mockImplementation(create);
    await expect(
      new StatefulSetVolumeSwapService(cluster as never).swap(input),
    ).rejects.toThrow('admission refused');

    expect(
      cluster.get('PersistentVolumeClaim', 'data-pg-0', 'db').spec.volumeName,
    ).toBe('pv-live');
    expect(cluster.get('StatefulSet', 'pg', 'db').spec.replicas).toBe(1);
  });
});

describe('templateNameOf', () => {
  it('accepts the template name or the claim a listing shows', () => {
    expect(templateNameOf('data', 'pg', ['data'])).toBe('data');
    expect(templateNameOf('data-pg-0', 'pg', ['data'])).toBe('data');
    expect(templateNameOf('other-pg-0', 'pg', ['data'])).toBe('other-pg-0');
  });
});
