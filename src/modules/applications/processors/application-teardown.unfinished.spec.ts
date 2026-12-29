jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ApplicationTeardownService } from './application-teardown.service';
import { ApplicationVolumeClaimsService } from '../services/application-volume-claims.service';
import { ApplicationStatus } from '../enums/application-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

const app = {
  id: 'app-1',
  slug: 'shop',
  name: 'shop',
  clusterId: 'c1',
  k8sNamespace: 'p-web',
  status: ApplicationStatus.DELETING,
  metadata: {},
};

type Obj = {
  kind: string;
  name: string;
  labels?: Record<string, string>;
  spec?: any;
  status?: any;
};

/**
 * A cluster that holds objects, answers or does not, and can refuse a delete.
 * `listResourcesByLabel` keeps the behaviour that caused the defect: a listing
 * that failed reads as empty.
 */
function harness(opts: {
  objects?: Obj[];
  answers?: boolean;
  stuck?: string[];
  cluster?: Record<string, unknown> | null;
  tracked?: { kind: string; name: string }[];
  lastDeployedAt?: Date;
}) {
  const state = { answers: opts.answers ?? true };
  const objects = [...(opts.objects ?? [])];
  const fail = () => {
    throw new Error('connect ECONNREFUSED');
  };
  const matching = (kind: string, selector: string) =>
    objects
      .filter((o) => o.kind === kind)
      .filter((o) => {
        if (!selector) return true;
        const [key, value] = selector.split('=');
        return value ? o.labels?.[key] === value : key in (o.labels ?? {});
      })
      .map(({ name, labels = {}, spec, status }) => ({
        metadata: { name, labels },
        spec,
        status,
      }));

  const kubernetes = {
    listResourcesByLabel: jest.fn(
      async (_kc: string, kind: string, _ns: string, selector: string) =>
        state.answers ? matching(kind, selector) : [],
    ),
    listResourcesOrThrow: jest.fn(
      async (_kc: string, kind: string, selector: string) =>
        state.answers ? matching(kind, selector) : fail(),
    ),
    getResource: jest.fn(async (_kc: string, kind: string, name: string) =>
      state.answers
        ? (matching(kind, '').find((o) => o.metadata.name === name) ?? null)
        : fail(),
    ),
    deleteResource: jest.fn(async (_kc: string, kind: string, name: string) => {
      if (!state.answers) fail();
      if (opts.stuck?.includes(`${kind}/${name}`)) return;
      const isHeld = objects.some((o) => claimsOf(o).includes(name));
      if (kind === 'PersistentVolumeClaim' && isHeld) return;
      const at = objects.findIndex((o) => o.kind === kind && o.name === name);
      if (at >= 0) objects.splice(at, 1);
    }),
  };

  const tracked = (opts.tracked ?? []).map((t) => ({
    ...t,
    namespace: app.k8sNamespace,
  }));
  const row = { ...app, lastDeployedAt: opts.lastDeployedAt };
  const operation: Record<string, any> = {
    id: 'op-1',
    status: 'PENDING',
    metadata: {
      attachedServices: [
        { name: 'db', block: 'postgresql', catalogInstallId: 'i-db' },
        {
          name: 'shared',
          block: 'postgresql',
          catalogInstallId: 'i-shared',
          keptFor: ['reports'],
        },
      ],
    },
  };
  const attachedServices = {
    detachAll: jest.fn(async (..._args: unknown[]) => []),
  };
  const applicationsRepository = {
    findById: jest.fn(async () => row),
    softDelete: jest.fn(),
    updateStatus: jest.fn(),
    abandonDeletion: jest.fn(),
    isBeingDeleted: jest.fn(async () => true),
  };
  const appResourcesRepository = {
    findByApplicationId: jest.fn(async () => tracked),
    deleteByApplicationId: jest.fn(),
    create: jest.fn(async (r: any) => tracked.push(r)),
  };
  const queue = { add: jest.fn() };
  const self = Object.create(ApplicationTeardownService.prototype);
  Object.assign(self, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    kubernetesService: kubernetes,
    volumeClaims: new ApplicationVolumeClaimsService(kubernetes as never),
    encryptionService: { decrypt: (v: string) => v },
    eventsGateway: {
      emitOperationProgress: jest.fn(),
      emitOperationCompleted: jest.fn(),
      emitOperationFailed: jest.fn(),
    },
    operationRepository: {
      findOne: jest.fn(async () => operation),
      update: jest.fn(async (_where: unknown, patch: object) => {
        Object.assign(operation, patch);
      }),
    },
    applicationsRepository,
    clusterRepository: {
      findOne: jest.fn(async () =>
        opts.cluster === undefined
          ? { id: 'c1', status: 'ready', kubeconfigEncrypted: 'kc' }
          : opts.cluster,
      ),
      manager: { find: jest.fn(async () => []), remove: jest.fn() },
    },
    appResourcesRepository,
    appRevisionsRepository: { createAuditEvent: jest.fn() },
    registry: { forgetApplication: jest.fn(async () => undefined) },
    backupPolicies: {
      createQueryBuilder: () => ({
        where: () => ({ andWhere: () => ({ getMany: async () => [] }) }),
      }),
    },
    deployQueue: queue,
    attachedServices,
  });
  const run = (data: Record<string, unknown> = {}) =>
    self.handleDelete({
      id: 'job-1',
      name: 'delete-application',
      attemptsMade: 0,
      data: { operationId: 'op-1', applicationId: 'app-1', ...data },
    });
  return {
    run,
    service: self,
    kubernetes,
    state,
    objects,
    operation,
    applicationsRepository,
    appResourcesRepository,
    attachedServices,
    queue,
  };
}

const claimsOf = ({ kind, spec }: Obj): string[] =>
  kind === 'Job'
    ? spec.template.spec.volumes.map(
        (v: any) => v.persistentVolumeClaim?.claimName,
      )
    : [];

const MINUTE = 60_000;

const dataJob = (
  name: string,
  claimName: string,
  ended?: string,
  minutesAgo = 0,
): Obj => ({
  kind: 'Job',
  name,
  labels: { 'flui.cloud/instance-data': name },
  spec: {
    template: {
      spec: {
        volumes: [{ secret: {} }, { persistentVolumeClaim: { claimName } }],
      },
    },
  },
  status: ended
    ? {
        conditions: [
          {
            type: ended,
            status: 'True',
            lastTransitionTime: new Date(Date.now() - minutesAgo * MINUTE),
          },
        ],
      }
    : {},
});

/** What it reads, which stays until how it ended is written down. */
const readBy = (name: string): Obj => ({
  kind: 'Secret',
  name,
  labels: { 'flui.cloud/instance-data': name },
});

const deployment: Obj = {
  kind: 'Deployment',
  name: 'shop',
  labels: { 'flui-app-id': 'app-1' },
};

describe('the databases of a deleted application', () => {
  it('stay while the application is still there', async () => {
    const t = harness({ objects: [deployment], stuck: ['Deployment/shop'] });
    await t.run();
    expect(t.attachedServices.detachAll).not.toHaveBeenCalled();
  });

  it('go once it is gone, and only the ones that were confirmed', async () => {
    const t = harness({ objects: [deployment] });
    await t.run({ userId: 'u1' });
    expect(t.attachedServices.detachAll).toHaveBeenCalledWith(
      'app-1',
      ['i-db'],
      'u1',
    );
    expect(t.applicationsRepository.softDelete).toHaveBeenCalled();
  });

  it('stay when the application is no longer marked for deletion', async () => {
    const t = harness({ objects: [deployment] });
    t.applicationsRepository.findById.mockResolvedValue({
      ...app,
      status: ApplicationStatus.FAILED,
    } as never);
    await t.run();
    expect(t.objects).toEqual([deployment]);
    expect(t.attachedServices.detachAll).not.toHaveBeenCalled();
    expect(t.operation.status).toBe(OperationStatus.FAILED);
    expect(t.operation.errorMessage).toMatch(/Delete it again/);
  });

  it('stay when that happens while the application is being removed', async () => {
    const t = harness({ objects: [deployment] });
    t.applicationsRepository.isBeingDeleted.mockResolvedValue(false);
    await t.run();
    expect(t.attachedServices.detachAll).not.toHaveBeenCalled();
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.operation.status).toBe(OperationStatus.FAILED);
  });

  it('are untouched by a deletion somebody stopped', async () => {
    const t = harness({ objects: [deployment] });
    t.operation.cancelRequestedAt = new Date();
    await t.run();
    expect(t.attachedServices.detachAll).not.toHaveBeenCalled();
    expect(t.applicationsRepository.abandonDeletion).toHaveBeenCalled();
    expect(t.operation.errorMessage).toMatch(/databases were not touched/);
  });

  it('are named when the stop came after they had started to go', async () => {
    const t = harness({ objects: [deployment] });
    t.operation.metadata.servicesGoing = true;
    t.operation.cancelRequestedAt = new Date();
    await t.run({ pass: 3 });
    expect(t.operation.errorMessage).toMatch(/already being removed: "db"/);
  });

  it('that were left are written on the operation', async () => {
    const t = harness({});
    t.attachedServices.detachAll.mockResolvedValue([
      {
        name: 'later',
        block: 'redis',
        keptFor: [],
        unsure: ['it was not part of what was confirmed'],
      },
    ] as never);
    await t.run();
    expect(t.operation.metadata.servicesLeft).toEqual([
      expect.stringContaining('"later" (redis) stays'),
    ]);
  });
});

describe('a deletion that could not be carried out', () => {
  it('is not called finished when the cluster does not answer', async () => {
    const t = harness({
      objects: [deployment],
      tracked: [{ kind: 'Deployment', name: 'shop' }],
      answers: false,
    });
    await t.run();

    expect(
      t.appResourcesRepository.deleteByApplicationId,
    ).not.toHaveBeenCalled();
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
    expect(t.applicationsRepository.updateStatus).not.toHaveBeenCalled();
    expect(t.operation.status).toBe(OperationStatus.IN_PROGRESS);
    expect(t.operation.errorMessage).toMatch(/keeps trying/i);
  });

  it('is not called finished while something it asked to remove is still there', async () => {
    const t = harness({ objects: [deployment], stuck: ['Deployment/shop'] });
    await t.run();

    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
    expect(t.operation.status).toBe(OperationStatus.IN_PROGRESS);
    expect(t.queue.add).toHaveBeenCalledWith(
      'delete-application',
      expect.objectContaining({ operationId: 'op-1', pass: 1 }),
      expect.objectContaining({ delay: expect.any(Number) }),
    );
  });

  it('finishes on the next pass, once the cluster answers and holds nothing', async () => {
    const t = harness({
      objects: [deployment],
      tracked: [{ kind: 'Deployment', name: 'shop' }],
      answers: false,
    });
    await t.run();
    t.state.answers = true;
    await t.run({ pass: 1 });

    expect(t.objects).toEqual([]);
    expect(t.appResourcesRepository.deleteByApplicationId).toHaveBeenCalled();
    expect(t.applicationsRepository.softDelete).toHaveBeenCalledWith('app-1');
    expect(t.operation.status).toBe(OperationStatus.COMPLETED);
    expect(t.operation.errorMessage).toBeNull();
  });

  it('counts a tracked object that carries no label', async () => {
    const t = harness({
      objects: [{ kind: 'ConfigMap', name: 'shop-config' }],
      stuck: ['ConfigMap/shop-config'],
      tracked: [{ kind: 'ConfigMap', name: 'shop-config' }],
    });
    await t.run();
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
  });

  it('counts the volume a stateful workload leaves behind, also when the workload was not tracked', async () => {
    const claim = { kind: 'PersistentVolumeClaim', name: 'data-shop-0' };
    const t = harness({
      objects: [{ ...deployment, kind: 'StatefulSet' }, claim],
      stuck: ['PersistentVolumeClaim/data-shop-0'],
    });
    await t.run();
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
    await t.run({ pass: 1 });
    expect(t.objects).toEqual([claim]);
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
  });

  it('takes the jobs on its data that are over, which hold its volume until they go', async () => {
    const own = { 'flui-app-id': 'app-1' };
    const claim = { kind: 'PersistentVolumeClaim', name: 'data', labels: own };
    const ofAnother = dataJob('of-another', 'other', 'Complete');
    const t = harness({
      objects: [
        claim,
        dataJob('saved', 'data', 'Complete'),
        dataJob('restored', 'data', 'Failed'),
        ofAnother,
      ],
      tracked: [claim],
    });
    await t.run();
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
    await t.run({ pass: 1 });
    expect(t.objects).toEqual([ofAnother]);
    expect(t.applicationsRepository.softDelete).toHaveBeenCalledWith('app-1');
  });

  it('waits for one that is not over yet', async () => {
    const own = { 'flui-app-id': 'app-1' };
    const claim = { kind: 'PersistentVolumeClaim', name: 'data', labels: own };
    const going = dataJob('copied', 'data');
    const t = harness({ objects: [claim, going], tracked: [claim] });
    await t.run();
    await t.run({ pass: 1 });
    expect(t.objects).toEqual([claim, going]);
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
  });

  describe('one that is over, and whose end nobody wrote down yet', () => {
    const own = { 'flui-app-id': 'app-1' };
    const claim = { kind: 'PersistentVolumeClaim', name: 'data', labels: own };
    const upFor = (minutes: number) =>
      jest.spyOn(process, 'uptime').mockReturnValue(minutes * 60);

    afterEach(() => jest.restoreAllMocks());

    it('stays until the copy it worked for has looked, and the volume with it', async () => {
      upFor(600);
      const over = dataJob('copied', 'data', 'Complete', 25);
      const t = harness({
        objects: [claim, over, readBy('copied')],
        tracked: [claim],
      });
      await t.run();
      await t.run({ pass: 1 });
      expect(t.objects).toEqual([claim, over, readBy('copied')]);
      t.objects.pop();
      await t.run({ pass: 2 });
      await t.run({ pass: 3 });
      expect(t.objects).toEqual([]);
      expect(t.applicationsRepository.softDelete).toHaveBeenCalled();
    });

    it.each(['Complete', 'Failed'])(
      'goes after half an hour, for a copy that never looks: %s',
      async (ended) => {
        upFor(600);
        const over = dataJob('copied', 'data', ended, 31);
        const t = harness({
          objects: [claim, over, readBy('copied')],
          tracked: [claim],
        });
        await t.run();
        await t.run({ pass: 1 });
        expect(t.objects).not.toContain(over);
        expect(t.applicationsRepository.softDelete).toHaveBeenCalled();
      },
    );

    it('stays when it ended long ago but Flui has just started, which looks first', async () => {
      const uptime = upFor(1);
      const over = dataJob('copied', 'data', 'Complete', 300);
      const t = harness({
        objects: [claim, over, readBy('copied')],
        tracked: [claim],
      });
      await t.run();
      expect(t.objects).toContain(over);
      uptime.mockReturnValue(31 * 60);
      await t.run({ pass: 1 });
      expect(t.objects).not.toContain(over);
    });
  });

  it('still says what is left when those jobs cannot be read', async () => {
    const own = { 'flui-app-id': 'app-1' };
    const claim = { kind: 'PersistentVolumeClaim', name: 'data', labels: own };
    const t = harness({
      objects: [claim, dataJob('saved', 'data', 'Complete')],
      tracked: [claim],
    });
    const list = t.kubernetes.listResourcesOrThrow.getMockImplementation();
    t.kubernetes.listResourcesOrThrow.mockImplementation(
      async (kc, kind, selector) => {
        if (selector === 'flui.cloud/instance-data') throw new Error('403');
        return list(kc, kind, selector);
      },
    );
    await t.run();
    expect(t.operation.errorMessage).toMatch(/^Still on the server: 1 volume/);
    const cluster = { id: 'c1', kubeconfigEncrypted: 'kc' };
    const row = await t.applicationsRepository.findById();
    const endpoints = jest.spyOn(t.service, 'removeEndpoints');
    await t.service.clearLate(cluster, row);
    expect(endpoints).toHaveBeenCalled();
  });

  it('does not queue passes for ever against a cluster that does not answer', async () => {
    const t = harness({ objects: [deployment], answers: false });
    await t.run({ resumed: true });
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.operation.status).toBe(OperationStatus.IN_PROGRESS);
  });

  it.each([null, { id: 'c1', status: 'deleted', kubeconfigEncrypted: 'kc' }])(
    'closes the record when the cluster is no longer there (%p)',
    async (cluster) => {
      const t = harness({ objects: [deployment], answers: false, cluster });
      await t.run();
      expect(t.applicationsRepository.softDelete).toHaveBeenCalledWith('app-1');
      expect(t.operation.status).toBe(OperationStatus.COMPLETED);
    },
  );

  it('is tried again on a cluster whose own removal failed', async () => {
    const t = harness({
      objects: [deployment],
      answers: false,
      cluster: {
        id: 'c1',
        status: 'deletion_failed',
        kubeconfigEncrypted: 'kc',
      },
    });
    await t.run({ resumed: true });
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
    // One reading each time the periodic check comes round, and no pass after it.
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('asks only for what carries its label, and for what was recorded by name', async () => {
    const t = harness({
      objects: [deployment],
      tracked: [{ kind: 'ConfigMap', name: 'old' }],
    });
    await t.run();
    const kinds = t.kubernetes.listResourcesOrThrow.mock.calls.filter(
      ([, kind]) => kind !== 'PersistentVolumeClaim',
    );
    expect(kinds.every(([, , selector]) => !!selector)).toBe(true);
    expect(t.kubernetes.getResource).toHaveBeenCalledWith(
      'kc',
      'ConfigMap',
      'old',
      'p-web',
    );
  });

  it('finishes when a recorded object is of a kind the cluster does not know', async () => {
    const t = harness({ tracked: [{ kind: 'Certificate', name: 'tls' }] });
    t.kubernetes.getResource.mockRejectedValue(
      new Error('Unrecognized API version and kind: cert-manager.io/v1'),
    );
    await t.run();
    expect(t.applicationsRepository.softDelete).toHaveBeenCalled();
  });

  it('stays open when a deployed application lives on a cluster it has no key to', async () => {
    const t = harness({
      cluster: { id: 'c1', status: 'ready', kubeconfigEncrypted: null },
      lastDeployedAt: new Date(),
    });
    await t.run();
    expect(t.applicationsRepository.softDelete).not.toHaveBeenCalled();
  });
});

describe('the addresses of a deleted application', () => {
  const removing = async (more: object, refuses: Error | null) => {
    const t = harness({});
    const deleteEndpointResources = jest.fn(async () => {
      if (refuses) throw refuses;
    });
    const update = jest.fn();
    const remove = jest.fn(async () => undefined);
    Object.assign(t.service, {
      appEndpointReconciliationService: { deleteEndpointResources },
    });
    Object.assign(t.applicationsRepository, { update });
    t.service.clusterRepository.manager = {
      find: async () => [
        { id: 'e1', fqdn: 'web.shop.example' },
        { id: 'e2', fqdn: 'api.shop.example' },
      ],
      remove,
    };
    t.applicationsRepository.findById.mockResolvedValue({
      ...app,
      metadata: { kept: 'yes' },
      ...more,
    } as never);
    await t.run();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(t.applicationsRepository.softDelete).toHaveBeenCalled();
    return { deleteEndpointResources, update };
  };
  const down = new Error('provider down');

  it('are removed as before when it is not in a temporary instance', async () => {
    const t = await removing({}, down);
    expect(t.deleteEndpointResources).toHaveBeenCalledWith('e1', {
      mustClear: true,
    });
    expect(t.update).not.toHaveBeenCalled();
  });

  it('leave the DNS of others alone in a temporary instance', async () => {
    const t = await removing({ stackInstanceId: 'i1' }, null);
    expect(t.deleteEndpointResources).toHaveBeenCalledWith('e1', {
      mustClear: true,
      onlyOwnDns: true,
    });
    expect(t.update).not.toHaveBeenCalled();
  });

  it('are written down there when their DNS could not be removed', async () => {
    const t = await removing({ stackInstanceId: 'i1' }, down);
    expect(t.update).toHaveBeenLastCalledWith('app-1', {
      metadata: {
        kept: 'yes',
        dnsRecordsLeft: 'web.shop.example api.shop.example',
      },
    });
  });
});

it('closes the alerts of the backups that stop with the application', async () => {
  const policy = { id: 'p1', enabled: true, status: 'active', metadata: {} };
  const rows = {
    where: () => rows,
    andWhere: () => rows,
    getMany: async () => [policy],
  };
  const policyStopped = jest.fn(async () => undefined);
  const self = Object.assign(
    Object.create(ApplicationTeardownService.prototype),
    {
      logger: { warn: jest.fn() },
      registry: { forgetApplication: async () => undefined },
      backupPolicies: {
        createQueryBuilder: () => rows,
        save: async () => undefined,
      },
      modules: { get: () => ({ policyStopped }) },
      leaveInstall: async () => {
        throw new Error('far enough');
      },
    },
  );
  await expect(self.forget(app)).rejects.toThrow('far enough');
  expect(policyStopped).toHaveBeenCalledWith(
    policy,
    'stopped: its application was deleted',
  );
});
