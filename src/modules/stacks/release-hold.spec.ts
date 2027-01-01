jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationDeployProcessor } from '../applications/processors/application-deploy.processor';
import { AppManagementService } from '../applications/services/app-management.service';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import {
  ApplicationDeployService,
  NEVER_QUEUED_MESSAGE,
} from '../applications/services/application-deploy.service';
import { ScheduledJobsService } from '../applications/services/scheduled-jobs.service';
import { CatalogController } from '../catalog/controllers/catalog.controller';
import { AppAutoscalingService } from '../applications/services/app-autoscaling.service';
import { assertMayStart, assertNotStoppedForCopy } from './release-hold';

const REFUSED = {
  response: { statusCode: 409, code: 'STACK_INSTANCE_REAL_DATA_NOT_READY' },
};
const PERSON = { userId: 'u1' } as never;
const IN_CLONE = {
  id: 'a1',
  name: 'api',
  slug: 'api',
  clusterId: 'c1',
  k8sNamespace: 'p-shop',
  status: 'running',
  replicas: 1,
  sourceType: 'docker_image',
  sourceConfig: { type: 'docker_image', imageRef: 'api:1' },
  imageRef: 'api:1',
  desiredImageGeneration: 0,
  env: [],
  labels: {},
  stackId: 's1',
  stackInstanceId: null,
};
const realData = { generation: 1 };
const inState = (state: string) => ({
  realData,
  data: { real: { state }, runs: [] },
});

/** What is recorded of the copy the application is part of. */
const recorded = (row: object | null) => ({
  findOne: jest.fn(async (): Promise<never> => row as never),
  find: jest.fn(async (): Promise<never[]> => []),
});
const cloning = (of: object | null) =>
  recorded(of && { id: 's1', cloning: of });

/** Every way to start `api`, each on the real service with only its ends replaced. */
function starts(manager: object, app: object = IN_CLONE) {
  const happened: string[] = [];
  const act = (what: string) => async () => void happened.push(what);
  const repository = (more: object = {}) => ({ manager, ...more });
  const deploys = Object.assign(
    Object.create(ApplicationDeployService.prototype),
    {
      logger: { log: () => {}, warn: () => {} },
      placementService: { assertFitsOrThrow: async () => undefined },
      applicationService: { findById: async () => ({ ...app }) },
      applicationRepository: repository({
        update: async () => ({ affected: 1 }),
      }),
      appBuildRepository: {
        findOne: async () => ({
          id: 'b1',
          applicationId: 'a1',
          status: 'COMPLETED',
          imageRef: 'api:2',
        }),
      },
      appRevisionsRepository: {
        findByApplicationIdAndRevisionNumber: async () => ({
          revisionNumber: 1,
          imageRef: 'api:0',
        }),
      },
      operationRepository: {
        findOne: async () => null,
        create: (o: object) => o,
        save: async (o: object) => ({ ...o, id: 'op1' }),
        update: async () => ({ affected: 1 }),
      },
      deployQueue: {
        add: async (_name: string, job: object) =>
          void happened.push(JSON.stringify(job)),
      },
    },
  ) as ApplicationDeployService;
  const management = Object.assign(
    Object.create(AppManagementService.prototype),
    {
      logger: { log: () => {} },
      clusterRepository: repository(),
      applicationsRepository: {
        findById: async () => ({ ...app }),
        update: async () => undefined,
        updateStatus: async () => undefined,
      },
      appRevisionsRepository: { createAuditEvent: async () => undefined },
      kubernetesService: {
        scaleWorkload: act('scale'),
        restartWorkload: act('restart'),
        getResource: async () => null,
      },
      resolveAppAndKubeconfig: async () => ({ app, kubeconfig: 'kc' }),
      getWorkloadOrThrow: async () => ({ kind: 'Deployment', name: 'api' }),
      buildRuntimeResponse: async () => ({}),
      watchRollout: () => undefined,
    },
  ) as AppManagementService;
  Object.assign(management, {
    runner: {
      run: async () => {
        happened.push('swap');
        throw new Error('Done');
      },
    },
  });
  const autoscaling = Object.assign(
    Object.create(AppAutoscalingService.prototype),
    {
      clusters: repository(),
      applications: {
        findById: async () => ({ ...app }),
        update: act('autoscale'),
      },
      revisions: { createAuditEvent: async () => undefined },
      reconcile: async () => undefined,
      running: async () => 1,
      view: () => ({}),
    },
  ) as AppAutoscalingService;
  const schedules = Object.assign(
    Object.create(ScheduledJobsService.prototype),
    {
      records: repository({
        findOne: async () => null,
        create: (r: object) => r,
        merge: (a: object, b: object) => ({ ...a, ...b }),
        save: async (r: object) => ({ createdAt: new Date(), ...r }),
      }),
      resolveAppAndKubeconfig: async () => ({ app, kubeconfig: 'kc' }),
      recordOf: async () => ({ name: 'nightly', origin: 'user' }),
      applyRecord: act('schedule'),
      cronOf: async () => null,
      kubernetesService: {
        getResource: async () => null,
        createJobFromCronJob: act('run'),
      },
    },
  ) as ScheduledJobsService;
  const worker = Object.assign(
    Object.create(ApplicationDeployProcessor.prototype),
    {
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      applicationsRepository: {
        findById: async () => ({ ...app }),
        isBeingDeleted: async () => false,
        updateStatus: async () => undefined,
      },
      clusterRepository: repository({ findOne: act('worked') }),
      eventsGateway: {
        emitOperationProgress: () => undefined,
        emitOperationFailed: () => undefined,
      },
      updateOperation: async (
        _id: string,
        _status: string,
        _p: unknown,
        _s: unknown,
        reason?: string,
      ) => void (reason && happened.push(reason)),
    },
  );
  const access = new ApplicationAccessService(
    {} as never,
    { manager } as never,
    {} as never,
    {} as never,
  );
  access.assertCan = async () => undefined;
  const installer = { connect: act('connect'), disconnect: act('disconnect') };
  const catalog = new CatalogController(
    { resolveConnectedTarget: async () => null } as never,
    {
      connect: async () => installer.connect().then(() => ({})),
      disconnect: async () => installer.disconnect().then(() => ({})),
    } as never,
    {} as never,
    { findById: async () => ({ id: 'i1', applicationIds: ['a1'] }) } as never,
    {} as never,
    access as never,
    { findById: async () => app } as never,
  );
  const work = (more: object = {}) =>
    worker
      .handleDeploy({
        attemptsMade: 0,
        opts: { attempts: 1 },
        data: {
          operationId: 'op1',
          applicationId: 'a1',
          generation: 0,
          ...more,
        },
      })
      .catch(() => undefined);
  const req = { user: PERSON } as never;
  const ways: Record<string, () => Promise<unknown>> = {
    'a deploy': () => deploys.deploy('a1', {}, 'u1'),
    'a deploy of an image': () => deploys.deploy('a1', { imageRef: 'api:2' }),
    'a promotion': () =>
      deploys.deploy('a1', { imageRef: 'api:2' }, 'u1', {
        promotedFrom: {} as never,
        expectedGeneration: 0,
      }),
    'a deploy of a build': () => deploys.deploy('a1', { buildId: 'b1' }),
    'a build that just ended': () =>
      deploys.triggerDeployWithImage('a1', 'api:2', 'u1', { origin: 'push' }),
    'an update of its image': () => deploys.setDesiredImage('a1', 'api:2'),
    'a rollback': () => deploys.rollback('a1', { revisionNumber: 1 }),
    'more copies of it': () => management.updateReplicas('a1', { replicas: 2 }),
    'starting it': () => management.start('a1'),
    'scaling it from nothing': () => management.applyReplicas('a1', 1),
    'a restart': () => management.restartDeployment('a1'),
    'letting it scale by itself': () =>
      autoscaling.set('a1', { enabled: true, min: 1, max: 3 } as never),
    'another volume for it': () =>
      management
        .swapVolumeClaim('a1', 'files', 'files-2')
        .catch((error: Error) => {
          if (error.message !== 'Done') throw error;
        }),
    'a new schedule': () =>
      schedules.create('a1', {
        name: 'nightly',
        schedule: '* * * * *',
        command: 'x',
      } as never),
    'turning a schedule on': () =>
      schedules.update('a1', 'nightly', { enabled: true }),
    'running a schedule now': () => schedules.trigger('a1', 'nightly'),
    'a manifest sent for it': () =>
      access.assertCanRedeploy(PERSON, app as never),
    'connecting it': () =>
      catalog.connect('i1', { targetInstallId: 'i1' }, req),
    'disconnecting it': () => catalog.disconnect('i1', req),
  };
  return { ways, happened, deploys, management, work, schedules };
}

const WAYS = Object.keys(starts(cloning(null)).ways);

describe('an application of a permanent copy whose data is not ready', () => {
  it.each(WAYS)('is not started by %s', async (way) => {
    for (const state of ['copying', 'preparing', 'clearing', 'cleared']) {
      const { ways, happened } = starts(cloning(inState(state)));
      await expect(ways[way]()).rejects.toMatchObject(REFUSED);
      expect(happened).toEqual([]);
    }
    const before = starts(cloning({ realData, data: null }));
    await expect(before.ways[way]()).rejects.toMatchObject(REFUSED);
    expect(before.happened).toEqual([]);
  });

  it.each(WAYS)('is started again by %s once it is', async (way) => {
    for (const manager of [
      cloning(inState('ready')),
      cloning({ data: null }),
      cloning(null),
    ]) {
      await expect(starts(manager).ways[way]()).resolves.not.toThrow();
    }
  });

  it('is not started by a release that was waiting already', async () => {
    const { work, happened } = starts(cloning(inState('preparing')));
    await work();
    // Nothing was attempted by it, and whoever reads the last release must see the one before.
    expect(happened).toEqual([NEVER_QUEUED_MESSAGE]);
    const ready = starts(cloning(inState('ready')));
    await ready.work();
    expect(ready.happened[0]).toBe('worked');
  });

  it('is started by what makes the copy, and by nothing that only says so', async () => {
    const { deploys, management, work, happened } = starts(
      cloning(inState('copying')),
    );
    await deploys.setDesiredImage('a1', 'api:2', { byCopy: true });
    expect(JSON.parse(happened[0])).toMatchObject({ byCopy: true });
    await work({ byCopy: true });
    await management.start('a1', true);
    expect(happened.slice(1)).toEqual(
      expect.arrayContaining(['worked', 'scale']),
    );
    const { deploys: open, happened: queued } = starts(cloning(null));
    await open.setDesiredImage('a1', 'api:2', { origin: 'system' });
    expect(JSON.parse(queued[0])).not.toHaveProperty('byCopy');
  });

  it('can still be stopped', async () => {
    const { management, happened } = starts(cloning(inState('copying')));
    await management.stop('a1');
    expect(happened).toEqual(['scale']);
  });
});

describe('an application stopped for a copy of its data', () => {
  const inAMinute = (minutes: number) =>
    new Date(Date.now() + minutes * 60_000).toISOString();
  const holding = (stop: object) => ({
    real: {
      state: 'copying',
      stop: { state: 'stopped', apps: ['a1'], until: inAMinute(5), ...stop },
    },
    runs: [],
  });
  /** `a1` is of the original, and one of the two kinds of copy may hold it. */
  const originalOf = (temporary: object | null, permanent: object | null) => {
    const cloning = (from: string, data: object) => ({
      cloning: { from: { stackId: from }, data },
    });
    const find = jest.fn(async (entity: { name: string }) =>
      entity.name === 'StackEntity'
        ? [
            cloning('s1', permanent),
            cloning('s9', holding({})),
            cloning('s1', null),
          ]
        : [{ data: temporary }, { data: null }],
    );
    return { findOne: async (): Promise<never> => null as never, find };
  };
  const BUSY = {
    response: { statusCode: 409, code: 'STACK_INSTANCE_BUSY' },
  };
  const RELEASES = [
    'a deploy',
    'a deploy of a build',
    'a build that just ended',
    'a rollback',
    'a new schedule',
    'turning a schedule on',
    'running a schedule now',
  ];

  it.each(RELEASES)('is not touched by %s', async (way) => {
    for (const manager of [
      originalOf(holding({}), null),
      originalOf(null, holding({ state: 'asked' })),
    ]) {
      const { ways, happened } = starts(manager);
      await expect(ways[way]()).rejects.toMatchObject(BUSY);
      expect(happened).toEqual([]);
    }
  });

  it.each(['starting it', 'more copies of it'])(
    'still answers a person: %s',
    async (way) => {
      const { ways, happened } = starts(originalOf(holding({}), null));
      await ways[way]();
      expect(happened).toEqual(['scale']);
    },
  );

  it.each([
    ['is over', { endedAt: inAMinute(0) }],
    ['should have been over', { until: inAMinute(-1) }],
    ['is of others', { apps: ['a2'] }],
  ])('is as any other once that %s', async (_what, stop) => {
    const manager = originalOf(holding(stop), holding(stop));
    for (const way of RELEASES) {
      await expect(starts(manager).ways[way]()).resolves.not.toThrow();
    }
  });

  it('is seen by a release that began just before it was said', async () => {
    const manager = originalOf(null, null);
    const { find } = manager;
    let looks = 0;
    manager.find = jest.fn(async (entity: { name: string }) =>
      ++looks <= 2 ? find(entity) : originalOf(holding({}), null).find(entity),
    );
    const { ways, happened } = starts(manager);
    await expect(ways['a deploy']()).rejects.toMatchObject(BUSY);
    expect(happened).toEqual([]);
  });

  it('is not looked for when it is in no stack', async () => {
    const manager = originalOf(holding({}), null);
    await assertNotStoppedForCopy(manager as never, {
      id: 'a1',
      stackId: null,
    });
    expect(manager.find).not.toHaveBeenCalled();
  });
});

describe('any other application', () => {
  it('of a temporary instance is held for as long as only Flui touches its data', async () => {
    const app = { id: 'a1', stackId: null, stackInstanceId: 'i1' };
    const data = (state: string) => recorded({ id: 'i1', ...inState(state) });
    for (const state of ['copying', 'preparing', 'clearing']) {
      await expect(assertMayStart(data(state), app)).rejects.toMatchObject({
        response: {
          message: expect.stringMatching(/^This temporary instance/),
        },
      });
    }
    await expect(assertMayStart(data('ready'), app)).resolves.toBeUndefined();
    await expect(assertMayStart(recorded(null), app)).resolves.toBeUndefined();
  });

  it('is not even looked up when it is in no stack', async () => {
    const manager = recorded(null);
    await assertMayStart(manager, {
      id: 'a1',
      stackId: null,
      stackInstanceId: null,
    });
    expect(manager.findOne).not.toHaveBeenCalled();
  });
});

describe('an application while Flui works on the data it may write to', () => {
  const RUN = { kind: 'save', state: 'running', component: 'other' };
  const AT_WORK: Array<[string, object]> = [
    ['is held back', { suspended: ['a1'] }],
    ['has its application stopped for it', { paused: { a1: 'op1' } }],
    ['waits for what was saved', { restoring: ['db-data'] }],
    ['is beside a job that goes on', { runs: [RUN] }],
    ['is to be saved', { saving: { generation: 3, volumes: [] } }],
    ['lost some of its old data', { begun: 3 }],
  ];
  const BUSY = {
    response: {
      statusCode: 409,
      code: 'STACK_INSTANCE_BUSY',
      message: expect.stringMatching(/working on the data.*held back/),
    },
  };
  const both = (data: object) => {
    const all = { runs: [], paused: {}, ...data };
    const inInstance = { ...IN_CLONE, stackId: null, stackInstanceId: 'i1' };
    return [
      starts(recorded({ id: 'i1', data: all }), inInstance),
      starts(cloning({ data: all })),
    ];
  };

  it.each(AT_WORK)(
    'is not started, nor a scheduled job of it, when it %s',
    async (_, data) => {
      for (const { ways, happened } of both(data)) {
        for (const way of WAYS) {
          await expect(ways[way]()).rejects.toMatchObject(BUSY);
        }
        expect(happened).toEqual([]);
      }
    },
  );

  it('is again once that is over, whatever happened before', async () => {
    const over = [
      { ...RUN, state: 'done' },
      { ...RUN, closed: true },
    ];
    const leftovers = [
      { runs: over, suspended: ['another'] },
      { saving: { generation: 0, volumes: [] } },
      { saving: { generation: 3, volumes: [], failed: 'No room' } },
    ];
    for (const { ways } of leftovers.flatMap((data) => both(data))) {
      for (const way of WAYS) {
        await expect(ways[way]()).resolves.not.toThrow();
      }
    }
  });

  it('is not started by a release that was waiting already, and is by what works on it', async () => {
    for (const { work, happened, management } of both({ begun: 3 })) {
      await work();
      expect(happened).toEqual([NEVER_QUEUED_MESSAGE]);
      await work({ byCopy: true });
      expect(happened).toContain('worked');
      await management.start('a1', true);
      await management.stop('a1');
      expect(happened.filter((h) => h === 'scale')).toHaveLength(2);
    }
  });

  it('has its scheduled jobs held back when a release writes it again', async () => {
    for (const [data, suspend] of [
      [{ suspended: ['a1'] }, true],
      [{}, false],
    ] as const) {
      for (const { schedules } of both(data)) {
        const written: Array<{ suspend: boolean }> = [];
        Object.assign(schedules, {
          applyRecord: (ScheduledJobsService.prototype as any).applyRecord,
          applyCronJob: async (_a: unknown, _k: unknown, spec: never) =>
            void written.push(spec),
          listCronJobs: async () => [],
          adoptUnrecorded: async () => undefined,
          logger: { log: () => undefined },
        });
        Object.assign((schedules as any).records, {
          find: async () => [{ name: 'nightly', enabled: true }],
        });
        await schedules.realignImage('a1', 'api:2');
        expect(written).toMatchObject([{ suspend }]);
      }
    }
  });
});
