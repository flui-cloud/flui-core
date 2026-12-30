/**
 * The lease exists so that a backup can never leave an application down. These
 * tests are about the ways that promise breaks, not the happy path.
 */
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { ConflictException } from '@nestjs/common';
import {
  PAUSE_LEASE_TTL_MS,
  VolumePauseLeaseService,
} from './volume-pause-lease.service';
import {
  NOT_PAUSED,
  PAUSED_AT_ANNOTATION,
  PAUSED_BY_ANNOTATION,
  PAUSED_LABEL,
  PAUSED_REPLICAS_ANNOTATION,
} from '../../infrastructure/shared/utils/volume-pause-marks';
import { API_INSTANCE_ID } from '../../../common/instance/api-instance';

describe('VolumePauseLeaseService', () => {
  function make(overrides: Partial<Record<string, any>> = {}) {
    const k8s: any = {
      findPodsMountingPvcDetailed: jest.fn(async () => []),
      findPodsMountingPvc: jest.fn(async () => []),
      findWorkloadsMountingPvc: jest.fn(async () => []),
      mergePatchObject: jest.fn(async () => {}),
      listPodsByLabel: jest.fn(async () => []),
      listResourcesByLabelEverywhere: jest.fn(async () => []),
      getResource: jest.fn(async () => null),
      ...overrides,
    };
    return { service: new VolumePauseLeaseService(k8s), k8s };
  }

  describe('acquire', () => {
    it('refuses when a holder is on a node that cannot be reached', async () => {
      const { service, k8s } = make({
        findPodsMountingPvcDetailed: async () => [
          { name: 'pg-0', phase: 'Unknown', ownerRootName: 'pg' },
        ],
      });

      // Scaling to zero cannot stop a process the kubelet cannot reach, so the
      // copy would be taken live while the ledger claimed `writers-stopped`.
      await expect(service.acquire('kc', 'ns', 'data-pg-0')).rejects.toThrow(
        /cannot be reached/,
      );
      expect(k8s.mergePatchObject).not.toHaveBeenCalled();
    });

    it('refuses when a holder belongs to something it cannot scale', async () => {
      const { service, k8s } = make({
        findPodsMountingPvcDetailed: async () => [
          { name: 'pg-0', phase: 'Running', ownerRootName: 'pg' },
          {
            name: 'importer',
            phase: 'Running',
            ownerRootKind: 'Job',
            ownerRootName: 'importer',
          },
        ],
        findWorkloadsMountingPvc: async () => [
          { kind: 'StatefulSet', name: 'pg', replicas: 1 },
        ],
      });

      // Pausing the StatefulSet alone would report a quiet volume while the Job
      // kept writing to it.
      await expect(service.acquire('kc', 'ns', 'data-pg-0')).rejects.toThrow(
        /not something Flui can scale down/,
      );
      expect(k8s.mergePatchObject).not.toHaveBeenCalled();
    });

    it('writes how many ran in the same change that stops them, on what it read', async () => {
      const { service, k8s } = make({
        findPodsMountingPvcDetailed: async () => [
          { name: 'pg-0', phase: 'Running', ownerRootName: 'pg' },
        ],
        findWorkloadsMountingPvc: async () => [
          { kind: 'StatefulSet', name: 'pg', replicas: 3 },
        ],
        getResource: async () => ({
          metadata: { name: 'pg', resourceVersion: '7' },
          spec: { replicas: 3 },
        }),
      });

      const paused = await service.acquire('kc', 'ns', 'data-pg-0');

      expect(k8s.mergePatchObject).toHaveBeenCalledTimes(1);
      expect(k8s.mergePatchObject).toHaveBeenCalledWith('kc', {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: {
          name: 'pg',
          namespace: 'ns',
          resourceVersion: '7',
          labels: { [PAUSED_LABEL]: 'true' },
          annotations: {
            [PAUSED_REPLICAS_ANNOTATION]: '3',
            [PAUSED_AT_ANNOTATION]: expect.any(String),
            [PAUSED_BY_ANNOTATION]: API_INSTANCE_ID,
          },
        },
        spec: { replicas: 0 },
      });
      expect(paused).toEqual([
        {
          kind: 'StatefulSet',
          name: 'pg',
          replicas: 3,
          namespace: 'ns',
          pausedAt: expect.any(String),
        },
      ]);
    });
  });

  describe('an application it stopped', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** What the cluster holds, as `k8s` changes it. */
    function cluster(names = ['web', 'worker'], kind = 'Deployment') {
      let version = 0;
      const live = new Map<string, any>(
        names.map((name) => [
          name,
          {
            metadata: {
              name,
              namespace: 'ns',
              resourceVersion: '0',
              generation: 1,
            },
            spec: {
              replicas: 2,
              // Its scheduled jobs carry this label too.
              selector: { matchLabels: { app: name } },
              template: {
                spec: {
                  volumes: [{ persistentVolumeClaim: { claimName: 'data' } }],
                },
              },
            },
          },
        ]),
      );
      /** The pods of each that have not ended yet. */
      const stopping = new Map<string, number>();
      /** Pods of its scheduled jobs that go on, with the volumes they use. */
      const scheduled: string[][] = [];
      const fails: Record<string, number> = {};
      const maybe = (what: string) => {
        if (!fails[what]) return;
        fails[what] -= 1;
        throw new Error(`${what} timed out`);
      };
      const change = (name: string, { metadata, spec }: any) => {
        const w = live.get(name);
        for (const field of ['labels', 'annotations']) {
          w.metadata[field] = Object.fromEntries(
            Object.entries({
              ...w.metadata[field],
              ...metadata?.[field],
            }).filter(([, value]) => value !== null),
          );
        }
        if (spec && spec.replicas !== w.spec.replicas) {
          w.metadata.generation += 1;
        }
        Object.assign(w.spec, spec);
        w.metadata.resourceVersion = String(++version);
      };
      const made = make({
        findPodsMountingPvcDetailed: async () =>
          names.map((n) => ({
            name: `${n}-1`,
            phase: 'Running',
            ownerRootName: n,
          })),
        findWorkloadsMountingPvc: async () =>
          [...live].map(([name, w]) => ({
            kind,
            name,
            replicas: w.spec.replicas,
          })),
        mergePatchObject: async (_kc: string, patch: any) => {
          const { name, resourceVersion } = patch.metadata;
          const what = patch.spec?.replicas === 0 ? 'stop' : 'start';
          maybe(`${what} ${name}`);
          if (resourceVersion !== live.get(name).metadata.resourceVersion) {
            throw Object.assign(new Error('changed since'), { code: 409 });
          }
          change(name, patch);
          maybe(`answer of ${what} ${name}`);
        },
        listPodsByLabel: async (...[, , label]: any[]) => [
          ...Array.from(
            { length: stopping.get(label.split('=')[1]) ?? 0 },
            () => ({
              metadata: { ownerReferences: [{ kind: 'ReplicaSet' }] },
              status: { phase: 'Running' },
            }),
          ),
          ...scheduled.map((claims) => ({
            metadata: { ownerReferences: [{ kind: 'Job' }] },
            spec: {
              volumes: claims.map((claimName) => ({
                persistentVolumeClaim: { claimName },
              })),
            },
            status: { phase: 'Running' },
          })),
        ],
        getResource: async (...[, , name]: any[]) =>
          structuredClone(live.get(name)),
        listResourcesByLabelEverywhere: async (_kc: string, asked: string) =>
          asked === kind
            ? [...live.values()].filter(
                (w) => w.metadata.labels?.[PAUSED_LABEL],
              )
            : [],
      });
      const runs = (name: string) => live.get(name).spec.replicas;
      const asItWas = () => {
        for (const w of live.values()) {
          expect(w.spec.replicas).toBe(2);
          expect(w.metadata.labels ?? {}).not.toHaveProperty([PAUSED_LABEL]);
        }
      };
      return {
        ...made,
        live,
        fails,
        asItWas,
        change,
        runs,
        stopping,
        scheduled,
      };
    }
    const alive = new Set([API_INSTANCE_ID]);

    describe('for a copy that lasts longer than one call', () => {
      const both = ['web', 'worker'].map((name) => ({
        kind: 'Deployment' as const,
        name,
        namespace: 'ns',
        replicas: 2,
      }));
      const lasting = () => ({
        at: new Date().toISOString(),
        until: new Date(Date.now() + 15 * 60_000).toISOString(),
      });
      const stopped = (at: string) =>
        both.map((w) => ({ ...w, pausedAt: at, generation: 2 }));

      it('runs again by itself at the last moment said, and no sooner', async () => {
        const { service, runs, asItWas } = cluster();
        const times = lasting();
        await service.hold('kc', both, times);
        expect([runs('web'), runs('worker')]).toEqual([0, 0]);
        expect(await service.arePaused('kc', stopped(times.at))).toBe(true);
        await jest.advanceTimersByTimeAsync(14 * 60_000);
        await service.sweep('kc', { mode: 'orphaned', alive });
        expect(runs('web')).toBe(0);
        await jest.advanceTimersByTimeAsync(60_000);
        asItWas();
      });

      it('is started by any sweep after that moment, whoever stopped it', async () => {
        const { service, k8s, asItWas } = cluster();
        await service.hold('kc', both, lasting());
        jest.clearAllTimers();
        jest.setSystemTime(Date.now() + 15 * 60_000);
        const another = new VolumePauseLeaseService(k8s as never);
        await another.sweep('kc', { mode: 'expired' });
        asItWas();
      });

      it('runs again at that moment beside a last pod that never closes, when it has no files', async () => {
        const { service, live, runs, stopping, asItWas } = cluster();
        for (const w of live.values()) w.spec.template.spec.volumes = [];
        const times = lasting();
        await service.hold('kc', both, times);
        stopping.set('web', 1);
        expect(await service.letGo('kc', stopped(times.at))).toBe(false);
        await jest.advanceTimersByTimeAsync(14 * 60_000);
        expect(runs('web')).toBe(0);
        await jest.advanceTimersByTimeAsync(60_000);
        asItWas();
      });

      it('waits past that moment for a last pod that has files, until it closes or 45 minutes went by', async () => {
        const { service, runs, stopping, asItWas } = cluster();
        await service.hold('kc', both, lasting());
        stopping.set('web', 1);
        await jest.advanceTimersByTimeAsync(30 * 60_000);
        await service.sweep('kc', { mode: 'orphaned', alive });
        expect([runs('web'), runs('worker')]).toEqual([0, 2]);
        jest.setSystemTime(Date.now() + 16 * 60_000);
        await service.sweep('kc', { mode: 'expired' });
        asItWas();
      });

      it('is given back once, whenever it is asked for', async () => {
        const { service, runs, change, asItWas } = cluster();
        const times = lasting();
        await service.hold('kc', both, times);
        expect(await service.letGo('kc', stopped(times.at))).toBe(true);
        asItWas();
        change('web', { spec: { replicas: 5 } });
        expect(await service.letGo('kc', stopped(times.at))).toBe(true);
        await jest.advanceTimersByTimeAsync(16 * 60_000);
        expect(runs('web')).toBe(5);
      });

      it('is not left half stopped when one of them cannot be', async () => {
        const { service, fails, asItWas } = cluster();
        fails['stop worker'] = 1;
        await expect(service.hold('kc', both, lasting())).rejects.toThrow(
          'stop worker timed out',
        );
        asItWas();
      });

      it('is said to be left when what was stopped cannot be started, and starts later', async () => {
        const { service, fails, runs, asItWas } = cluster();
        Object.assign(fails, { 'stop worker': 1, 'start web': 1 });
        await expect(service.hold('kc', both, lasting())).rejects.toThrow(
          /^Part of it is still stopped/,
        );
        expect(runs('web')).toBe(0);
        await service.sweep('kc', { mode: 'orphaned', alive });
        asItWas();
      });

      it('leaves what another copy has stopped to that one, and gives back its own', async () => {
        const { service, runs } = cluster();
        const other = lasting();
        await service.hold('kc', [both[1]], other);
        jest.setSystemTime(Date.now() + 1000);
        await expect(
          service.hold('kc', both, lasting()),
        ).rejects.toBeInstanceOf(ConflictException);
        expect([runs('web'), runs('worker')]).toEqual([2, 0]);
        expect(await service.arePaused('kc', [stopped(other.at)[1]])).toBe(
          true,
        );
      });

      it.each([
        ['is started', [{ spec: { replicas: 2 } }]],
        [
          'is started and stopped again, with the marks still on it',
          [{ spec: { replicas: 2 } }, { spec: { replicas: 0 } }],
        ],
        ['is taken over by a person', [{ metadata: NOT_PAUSED }]],
      ])('is not taken as still stopped when it %s', async (_what, changes) => {
        const { service, change } = cluster();
        const times = lasting();
        await service.hold('kc', both, times);
        for (const one of changes) change('web', one);
        expect(await service.arePaused('kc', stopped(times.at))).toBe(false);
      });

      it.each([undefined, false])(
        'starts nothing more of a schedule meanwhile: suspend was %s',
        async (suspend) => {
          const nightly = {
            kind: 'CronJob',
            metadata: { name: 'nightly', namespace: 'ns', generation: 3 },
            spec: { schedule: '0 3 * * *', suspend },
          } as any;
          const { service } = make({
            getResource: async () => structuredClone(nightly),
            mergePatchObject: async (_kc: string, patch: any) => {
              expect(patch.apiVersion).toBe('batch/v1');
              const { labels, annotations } = patch.metadata;
              Object.assign(nightly.metadata, { labels, annotations });
              Object.assign(nightly.spec, patch.spec);
            },
          });
          const times = lasting();
          const kept = {
            kind: 'CronJob' as const,
            name: 'nightly',
            namespace: 'ns',
            replicas: 1,
          };
          await service.hold('kc', [kept], times);
          expect(nightly.spec).toEqual({
            schedule: '0 3 * * *',
            suspend: true,
          });
          await service.letGo('kc', [{ ...kept, pausedAt: times.at }]);
          expect(nightly.spec.suspend).toBe(false);
        },
      );

      it('leaves a schedule that was off as it is', async () => {
        const { service, k8s } = make({
          getResource: async () => ({
            kind: 'CronJob',
            metadata: { name: 'nightly', namespace: 'ns' },
            spec: { schedule: '0 3 * * *', suspend: true },
          }),
        });
        const off = {
          kind: 'CronJob' as const,
          name: 'nightly',
          namespace: 'ns',
          replicas: 0,
        };
        await service.hold('kc', [off], lasting());
        expect(k8s.mergePatchObject).not.toHaveBeenCalled();
      });
    });

    it('runs again when its pods do not stop in time', async () => {
      const { service, k8s, asItWas } = cluster();
      k8s.findPodsMountingPvc.mockResolvedValue(['web-1']);
      const acquired = service.acquire('kc', 'ns', 'data');
      const refused = expect(acquired).rejects.toThrow(
        /did not stop in time.*Within an hour/,
      );
      await jest.advanceTimersByTimeAsync(6 * 60_000);
      await refused;
      asItWas();
    });

    it.each(['stop worker', 'answer of stop worker'])(
      'runs again when another could not be stopped: %s',
      async (what) => {
        const { service, fails, asItWas } = cluster();
        fails[what] = 1;
        await expect(service.acquire('kc', 'ns', 'data')).rejects.toThrow(what);
        asItWas();
      },
    );

    it('is not taken as stopped because the cluster did not answer', async () => {
      const { service, k8s } = cluster();
      k8s.findPodsMountingPvc
        .mockRejectedValueOnce(new Error('no answer'))
        .mockResolvedValueOnce(['web-1']);
      const acquired = service.acquire('kc', 'ns', 'data');
      await jest.advanceTimersByTimeAsync(10_000);
      await acquired;
      expect(k8s.findPodsMountingPvc).toHaveBeenCalledTimes(3);
    });

    it.each(['start web', 'answer of start web'])(
      'is started again after the cluster did not take it once: %s',
      async (what) => {
        const { service, fails, asItWas } = cluster();
        const paused = await service.acquire('kc', 'ns', 'data');
        fails[what] = 1;
        const released = service.release('kc', paused);
        await jest.advanceTimersByTimeAsync(60_000);
        await released;
        asItWas();
      },
    );

    it.each([
      ['Deployment', 0],
      ['StatefulSet', 2],
    ])(
      'does not run beside its last pods when they do not stop in time: %s',
      async (kind, atOnce) => {
        const { service, k8s, runs, stopping, asItWas } = cluster(
          ['web'],
          kind,
        );
        stopping.set('web', 1);
        k8s.findPodsMountingPvc.mockResolvedValue(['web-1']);
        const refused = expect(
          service.acquire('kc', 'ns', 'data'),
        ).rejects.toThrow(/did not stop in time.*Within an hour/);
        await jest.advanceTimersByTimeAsync(8 * 60_000);
        await refused;
        expect(runs('web')).toBe(atOnce);
        await service.sweep('kc', { mode: 'orphaned', alive });
        expect(runs('web')).toBe(atOnce);
        stopping.delete('web');
        await service.sweep('kc', { mode: 'orphaned', alive });
        asItWas();
      },
    );

    it('runs again at once while a scheduled job of it goes on', async () => {
      const { service, scheduled, asItWas } = cluster(['web']);
      scheduled.push([], ['other']);
      const paused = await service.acquire('kc', 'ns', 'data');
      const released = service.release('kc', paused);
      await jest.advanceTimersByTimeAsync(0);
      asItWas();
      expect(await released).toBe('stayed');
    });

    it('does not run beside a scheduled job that has its volume', async () => {
      const { service, scheduled, runs, asItWas } = cluster(['web']);
      const paused = await service.acquire('kc', 'ns', 'data');
      scheduled.push(['data']);
      const released = service.release('kc', paused);
      await jest.advanceTimersByTimeAsync(5_000);
      expect(runs('web')).toBe(0);
      scheduled.length = 0;
      await jest.advanceTimersByTimeAsync(60_000);
      await released;
      asItWas();
    });

    it('says how long it stays stopped when its pods do not stop', async () => {
      const { service, k8s } = cluster(['web']);
      k8s.findPodsMountingPvc.mockResolvedValue(['web-1']);
      const refused = expect(
        service.acquire('kc', 'ns', 'data'),
      ).rejects.toThrow(/stays stopped until they are gone.*Within an hour/);
      await jest.advanceTimersByTimeAsync(8 * 60_000);
      await refused;
    });

    it.each([
      ['a person stopped it for good', 'stayed'],
      ['a person started it, then stopped it again', 'unknown'],
      ['it was removed', 'stayed'],
      ['somebody started it', 'restarted'],
      ['the cluster does not answer', 'unknown'],
      ['the cluster answers late', 'stayed'],
    ])('is told apart once the copy is over: %s', async (what, outcome) => {
      const { service, k8s, change } = cluster(['web']);
      const paused = await service.acquire('kc', 'ns', 'data');
      const noAnswer = new Error('no answer');
      if (what.startsWith('a person')) change('web', { metadata: NOT_PAUSED });
      if (what.endsWith('again')) {
        change('web', { spec: { replicas: 2 } });
        change('web', { spec: { replicas: 0 } });
      }
      if (what.startsWith('it was')) k8s.getResource = async () => null;
      if (what.startsWith('somebody')) change('web', { spec: { replicas: 2 } });
      if (what.endsWith('not answer')) {
        k8s.getResource = jest.fn().mockRejectedValue(noAnswer);
      }
      if (what.endsWith('late')) {
        const read = k8s.getResource;
        k8s.getResource = jest
          .fn<Promise<any>, any[]>(read)
          .mockRejectedValueOnce(noAnswer);
      }
      const released = service.release('kc', paused);
      await jest.advanceTimersByTimeAsync(2 * 60_000);
      expect(await released).toBe(outcome);
    });

    it.each([
      [
        'stopped',
        async (c: ReturnType<typeof cluster>) =>
          c.change('web', { metadata: NOT_PAUSED }),
      ],
      [
        'removed',
        async (c: ReturnType<typeof cluster>) => {
          c.k8s.getResource = async () => null;
        },
      ],
    ])('is never said to answer again when it was %s', async (_how, make) => {
      const world = cluster(['web']);
      const paused = await world.service.acquire('kc', 'ns', 'data');
      await make(world);
      expect(await world.service.waitUntilReady('kc', paused)).toBe(false);
    });

    it('is waited for by the next volume of the same copy, not for ever', async () => {
      const { service, change } = cluster(['web']);
      await service.acquire('kc', 'ns', 'data');
      const waits = service.waitUntilNotPaused('kc', 'ns', 'data');
      await jest.advanceTimersByTimeAsync(9 * 60_000);
      change('web', { metadata: NOT_PAUSED, spec: { replicas: 2 } });
      await jest.advanceTimersByTimeAsync(20_000);
      await waits;
      await service.acquire('kc', 'ns', 'data');
      const inVain = expect(
        service.waitUntilNotPaused('kc', 'ns', 'data'),
      ).rejects.toThrow(/another copy/);
      await jest.advanceTimersByTimeAsync(13 * 60_000);
      await inVain;
    });

    it.each(['stop worker', 'answer of stop web'])(
      'does not run beside its last pods when another could not be stopped: %s',
      async (what) => {
        const { service, fails, runs, stopping, asItWas } = cluster();
        stopping.set('web', 1);
        fails[what] = 1;
        const refused = expect(
          service.acquire('kc', 'ns', 'data'),
        ).rejects.toThrow(what);
        await jest.advanceTimersByTimeAsync(5_000);
        expect(runs('web')).toBe(0);
        stopping.delete('web');
        await jest.advanceTimersByTimeAsync(60_000);
        await refused;
        asItWas();
      },
    );

    it('runs again after 45 minutes whatever its last pods do', async () => {
      const { service, stopping, asItWas } = cluster(['web']);
      await service.acquire('kc', 'ns', 'data');
      stopping.set('web', 1);
      jest.setSystemTime(Date.now() + PAUSE_LEASE_TTL_MS + 1000);
      expect(await service.sweep('kc', { mode: 'expired' })).toBe(1);
      asItWas();
    });

    it('is not started by a pause that is over while another copy has it stopped', async () => {
      const { service, k8s, runs, change } = cluster(['web']);
      const first = await service.acquire('kc', 'ns', 'data');
      const read = k8s.getResource;
      k8s.getResource = jest.fn().mockRejectedValue(new Error('no answer'));
      const late = service.release('kc', first);
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      await late;
      k8s.getResource = read;
      // Somebody else gave it back, and another copy stopped it since.
      change('web', { metadata: NOT_PAUSED, spec: { replicas: 2 } });
      await new VolumePauseLeaseService(k8s).acquire('kc', 'ns', 'data');
      expect(await service.release('kc', first)).toBe('restarted');
      expect(runs('web')).toBe(0);
      expect(await service.sweep('kc', { mode: 'orphaned', alive })).toBe(0);
      expect(runs('web')).toBe(0);
    });

    it('is refused to a second copy, which starts nothing when it fails', async () => {
      const { service, k8s, runs, asItWas } = cluster(['web']);
      const paused = await service.acquire('kc', 'ns', 'data');
      const second = new VolumePauseLeaseService(k8s);
      await expect(second.acquire('kc', 'ns', 'data')).rejects.toThrow(
        /Try again once that one is over/,
      );
      await expect(second.assertNotPaused('kc', 'ns', 'data')).rejects.toThrow(
        /Try again once that one is over/,
      );
      expect(runs('web')).toBe(0);
      expect(await service.release('kc', paused)).toBe('stayed');
      asItWas();
      await second.assertNotPaused('kc', 'ns', 'data');
    });

    it('is stopped by one of two copies that ask at the same moment', async () => {
      const { service, k8s, asItWas } = cluster(['web']);
      const second = new VolumePauseLeaseService(k8s);
      const both = await Promise.allSettled([
        service.acquire('kc', 'ns', 'data'),
        second.acquire('kc', 'ns', 'data'),
      ]);
      expect(both.map((b) => b.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const [won] = both.flatMap((b) =>
        b.status === 'fulfilled' ? [b.value] : [],
      );
      expect(await service.release('kc', won)).toBe('stayed');
      asItWas();
    });

    it('is stopped on what it is now when something changed it in between', async () => {
      const { service, k8s, change, asItWas } = cluster(['web']);
      const read = k8s.getResource;
      k8s.getResource = async (...asked: any[]) => {
        const live = await read(...asked);
        k8s.getResource = read;
        change('web', { spec: { replicas: 2 } });
        return live;
      };
      const paused = await service.acquire('kc', 'ns', 'data');
      expect(paused).toHaveLength(1);
      await service.release('kc', paused);
      asItWas();
    });

    it('is left stopped when nobody has it paused, whatever is still written on it', async () => {
      const { service, k8s, change, runs } = cluster(['web']);
      const annotations = { [PAUSED_REPLICAS_ANNOTATION]: '2' };
      change('web', { metadata: { annotations }, spec: { replicas: 0 } });
      k8s.findPodsMountingPvcDetailed = async () => [];
      expect(await service.acquire('kc', 'ns', 'data')).toEqual([]);
      expect(runs('web')).toBe(0);
    });

    it('gets back what it had when the pause before was never given back', async () => {
      const { service, k8s, runs } = cluster(['web']);
      await service.acquire('kc', 'ns', 'data');
      jest.setSystemTime(Date.now() + PAUSE_LEASE_TTL_MS + 1000);
      const second = new VolumePauseLeaseService(k8s);
      const paused = await second.acquire('kc', 'ns', 'data');
      expect(paused).toMatchObject([{ name: 'web', replicas: 2 }]);
      await second.release('kc', paused);
      expect(runs('web')).toBe(2);
    });

    it.each([
      ['stopped by a person', 0, 'stayed'],
      ['started by a person', 3, 'restarted'],
    ])(
      'stays as it is when it is %s meanwhile',
      async (_who, replicas, how) => {
        const { service, change, runs } = cluster(['web']);
        const paused = await service.acquire('kc', 'ns', 'data');
        change('web', { metadata: NOT_PAUSED, spec: { replicas } });
        expect(await service.release('kc', paused)).toBe(how);
        expect(runs('web')).toBe(replicas);
        expect(await service.sweep('kc', { mode: 'mine' })).toBe(0);
        expect(runs('web')).toBe(replicas);
      },
    );

    it('is not back while it is still paused, however few of it are asked for', async () => {
      const { service } = cluster(['web']);
      const paused = await service.acquire('kc', 'ns', 'data');
      const back = service.waitUntilReady('kc', paused);
      await jest.advanceTimersByTimeAsync(4 * 60_000);
      expect(await back).toBe(false);
    });

    it('is started by the next sweep when it could not be then, and only once its copy is over', async () => {
      const { service, k8s, live, asItWas } = cluster();
      const paused = await service.acquire('kc', 'ns', 'data');
      expect(await service.sweep('kc', { mode: 'orphaned', alive })).toBe(0);
      const read = k8s.getResource;
      k8s.getResource = jest.fn().mockRejectedValue(new Error('no answer'));
      const released = service.release('kc', paused);
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      await released;
      expect(live.get('web').spec.replicas).toBe(0);
      k8s.getResource = read;
      expect(await service.sweep('kc', { mode: 'orphaned', alive })).toBe(2);
      asItWas();
      await service.acquire('kc', 'ns', 'data');
      expect(await service.sweep('kc', { mode: 'orphaned', alive })).toBe(0);
    });
  });

  describe('release', () => {
    it('restores the recorded count and clears the lease', async () => {
      const { service, k8s } = make({
        getResource: async () => ({
          metadata: { annotations: { [PAUSED_REPLICAS_ANNOTATION]: '3' } },
          spec: { replicas: 0 },
        }),
      });

      await service.release('kc', [
        { kind: 'StatefulSet', name: 'pg', namespace: 'ns', replicas: 0 },
      ]);

      expect(k8s.mergePatchObject).toHaveBeenCalledTimes(1);
      expect(k8s.mergePatchObject).toHaveBeenCalledWith('kc', {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: { name: 'pg', namespace: 'ns', ...NOT_PAUSED },
        spec: { replicas: 3 },
      });
    });

    it('leaves alone a workload nothing paused', async () => {
      const { service, k8s } = make({
        getResource: async () => ({ metadata: {}, spec: { replicas: 0 } }),
      });

      await service.release('kc', [
        { kind: 'Deployment', name: 'web', namespace: 'ns', replicas: 0 },
      ]);

      expect(k8s.mergePatchObject).not.toHaveBeenCalled();
    });

    it('does not re-scale a workload someone already started', async () => {
      const { service, k8s } = make({
        getResource: async () => ({
          metadata: { annotations: { [PAUSED_REPLICAS_ANNOTATION]: '3' } },
          spec: { replicas: 5 },
        }),
      });

      await service.release('kc', [
        { kind: 'StatefulSet', name: 'pg', namespace: 'ns', replicas: 0 },
      ]);

      // The stale lease is still cleared, or every sweep would keep finding it.
      expect(k8s.mergePatchObject).toHaveBeenCalledWith('kc', {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata: { name: 'pg', namespace: 'ns', ...NOT_PAUSED },
      });
    });

    it('keeps going when one workload cannot be restored', async () => {
      const { service, k8s } = make({
        getResource: jest
          .fn()
          .mockRejectedValueOnce(new Error('gone'))
          .mockResolvedValue({
            metadata: { annotations: { [PAUSED_REPLICAS_ANNOTATION]: '2' } },
            spec: { replicas: 0 },
          }),
      });

      await service.release('kc', [
        { kind: 'StatefulSet', name: 'broken', namespace: 'ns', replicas: 0 },
        { kind: 'Deployment', name: 'web', namespace: 'ns', replicas: 0 },
      ]);

      expect(k8s.mergePatchObject).toHaveBeenCalledWith(
        'kc',
        expect.objectContaining({
          kind: 'Deployment',
          spec: { replicas: 2 },
        }),
      );
    });
  });

  describe('sweep', () => {
    const leased = (agoMs: number) => ({
      metadata: {
        name: 'pg',
        namespace: 'ns',
        annotations: {
          [PAUSED_AT_ANNOTATION]: new Date(Date.now() - agoMs).toISOString(),
          [PAUSED_REPLICAS_ANNOTATION]: '1',
        },
      },
      spec: { replicas: 0 },
    });

    it('leaves a fresh lease alone — a copy may still be running', async () => {
      const { service, k8s } = make({
        listResourcesByLabelEverywhere: async (_kc: string, kind: string) =>
          kind === 'StatefulSet' ? [leased(60_000)] : [],
      });

      expect(await service.sweep('kc', { mode: 'expired' })).toBe(0);
      expect(k8s.mergePatchObject).not.toHaveBeenCalled();
    });

    it('releases a lease past its TTL whatever the copy believes', async () => {
      const { service } = make({
        listResourcesByLabelEverywhere: async (_kc: string, kind: string) =>
          kind === 'StatefulSet' ? [leased(PAUSE_LEASE_TTL_MS + 1000)] : [],
        getResource: async () => leased(PAUSE_LEASE_TTL_MS + 1000),
      });

      expect(await service.sweep('kc', { mode: 'expired' })).toBe(1);
    });

    const leasedBy = (owner: string | undefined, agoMs = 1000) => {
      const w = leased(agoMs);
      if (owner) {
        (w.metadata.annotations as Record<string, string>)[
          PAUSED_BY_ANNOTATION
        ] = owner;
      }
      return w;
    };
    const sweepOf = (workload: ReturnType<typeof leased>) =>
      make({
        listResourcesByLabelEverywhere: async (_kc: string, kind: string) =>
          kind === 'Deployment' ? [workload] : [],
        getResource: async () => workload,
      }).service;

    it('never releases a fresh pause another live copy of the API took', async () => {
      const service = sweepOf(leasedBy('flui-api-b:1'));
      expect(
        await service.sweep('kc', {
          mode: 'orphaned',
          alive: new Set(['flui-api-a:1', 'flui-api-b:1']),
        }),
      ).toBe(0);
    });

    it('releases a fresh pause whose copy is gone, or that names no copy', async () => {
      const alive = new Set(['flui-api-a:1']);
      expect(
        await sweepOf(leasedBy('flui-api-dead:1')).sweep('kc', {
          mode: 'orphaned',
          alive,
        }),
      ).toBe(1);
      expect(
        await sweepOf(leasedBy(undefined)).sweep('kc', {
          mode: 'orphaned',
          alive,
        }),
      ).toBe(1);
    });

    it('releases at shutdown only the pauses this copy took', async () => {
      expect(
        await sweepOf(leasedBy(API_INSTANCE_ID)).sweep('kc', { mode: 'mine' }),
      ).toBe(1);
      expect(
        await sweepOf(leasedBy('flui-api-other:1')).sweep('kc', {
          mode: 'mine',
        }),
      ).toBe(0);
    });

    it('treats an unparseable timestamp as expired', async () => {
      const broken = {
        metadata: {
          name: 'pg',
          namespace: 'ns',
          annotations: {
            [PAUSED_AT_ANNOTATION]: 'not-a-date',
            [PAUSED_REPLICAS_ANNOTATION]: '1',
          },
        },
        spec: { replicas: 0 },
      };
      const { service } = make({
        listResourcesByLabelEverywhere: async (_kc: string, kind: string) =>
          kind === 'StatefulSet' ? [broken] : [],
        getResource: async () => broken,
      });

      // Erring towards releasing: the cost is an application started early,
      // against an application that stays down forever.
      expect(await service.sweep('kc', { mode: 'expired' })).toBe(1);
    });
  });
});

describe('VolumePauseLeaseService.waitUntilReady', () => {
  it('waits for the released database to report ready, not just scaled', async () => {
    const states = [
      { spec: { replicas: 1 }, status: { readyReplicas: 0 } },
      { spec: { replicas: 1 }, status: { readyReplicas: 0 } },
      { spec: { replicas: 1 }, status: { readyReplicas: 1 } },
    ];
    const k8s = { getResource: jest.fn(async () => states.shift()) };
    const service = new VolumePauseLeaseService(k8s as never);
    await expect(
      service.waitUntilReady(
        'kc',
        [{ kind: 'StatefulSet', name: 'pg', namespace: 'db', replicas: 1 }],
        1_000,
        1,
      ),
    ).resolves.toBe(true);
    expect(k8s.getResource).toHaveBeenCalledTimes(3);
  });
});
