jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ApplicationDeployService } from './application-deploy.service';
import { ApplicationStatus } from '../enums/application-status.enum';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';

const longAgo = new Date(Date.now() - 30 * 60_000);

const database = {
  id: 'svc-1',
  name: 'db',
  block: 'postgresql',
  catalogInstallId: 'i1',
  bbApplicationId: 'pg-1',
  keptFor: [],
  unsure: [],
};

function harness(opts: {
  status?: ApplicationStatus;
  operation?: Record<string, unknown>;
  claimed?: boolean;
  cluster?: Record<string, unknown> | null;
  systemProtected?: boolean;
}) {
  const operations: Record<string, any>[] = opts.operation
    ? [{ createdAt: longAgo, updatedAt: longAgo, ...opts.operation }]
    : [];
  const app = {
    id: 'app-1',
    name: 'shop',
    clusterId: 'c1',
    status: opts.status ?? ApplicationStatus.RUNNING,
    systemProtected: opts.systemProtected ?? false,
  };
  const order: string[] = [];
  const deleted: string[] = [];
  const applicationService = {
    findById: jest.fn(async () => app),
    beginDeletion: jest.fn(async () => {
      order.push('mark');
      return opts.claimed ?? true;
    }),
    softDelete: jest.fn(async () => order.push('forget')),
    abandonDeletion: jest.fn(),
  };
  const attachedServices = {
    servicesRemovedWith: jest.fn(async () => [database]),
    detachAll: jest.fn(async () => {
      order.push('detach');
      return [database];
    }),
  };
  const queue = { add: jest.fn(async (..._args: any[]) => ({ id: 1 })) };
  const operationRepository = {
    create: (row: object) => ({ ...row }),
    save: jest.fn(async (row: any) => {
      if (!row.id) {
        row.id = `op-new-${operations.length}`;
        row.createdAt = row.updatedAt = new Date();
        operations.push(row);
        order.push('record');
      }
      return row;
    }),
    find: jest.fn(async ({ take, order: by }: any) => {
      const rows =
        by?.createdAt === 'ASC' ? [...operations] : [...operations].reverse();
      return take ? rows.slice(0, take) : rows;
    }),
    update: jest.fn(async (id: string, patch: object) => {
      Object.assign(operations.find((o) => o.id === id) ?? {}, patch);
    }),
    delete: jest.fn(async (id: string) => {
      deleted.push(id);
      operations.splice(
        operations.findIndex((o) => o.id === id),
        1,
      );
    }),
  };
  let lock: Promise<unknown> = Promise.resolve();
  const manager = {
    findOne: async () => app,
    getRepository: () => operationRepository,
  };
  const self = Object.create(ApplicationDeployService.prototype);
  Object.assign(self, {
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    applicationService,
    moduleRef: { get: () => attachedServices },
    deployQueue: queue,
    cleanBuildQueueForApp: jest.fn(async () => undefined),
    clusterRepository: {
      findOne: jest.fn(async () =>
        opts.cluster === undefined
          ? { id: 'c1', status: 'ready' }
          : opts.cluster,
      ),
    },
    applicationRepository: {
      manager: {
        transaction: (work: (m: object) => Promise<unknown>) => {
          const next = lock.then(() => work(manager));
          lock = next.catch(() => undefined);
          return next;
        },
      },
    },
    operationRepository,
  });
  return {
    app,
    operations,
    order,
    deleted,
    queue,
    attachedServices,
    applicationService,
    service: self as ApplicationDeployService,
  };
}

describe('asking for a deletion', () => {
  it('marks the application and records it in one go, and names the services that go', async () => {
    const t = harness({});
    const op = await t.service.deleteApplication('app-1', 'u1');
    expect(t.order).toEqual(['mark', 'record']);
    expect(op.metadata.attachedServices).toEqual([database]);
    expect(op.metadata.resumes).toBe(true);
    expect(t.queue.add).toHaveBeenCalledWith(
      'delete-application',
      expect.objectContaining({ operationId: op.id, userId: 'u1' }),
      expect.anything(),
    );
  });

  it('answers a second request with the deletion in progress', async () => {
    const t = harness({
      status: ApplicationStatus.DELETING,
      operation: {
        id: 'op-1',
        status: OperationStatus.IN_PROGRESS,
        updatedAt: new Date(),
      },
    });
    expect((await t.service.deleteApplication('app-1')).id).toBe('op-1');
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('answers the one of two simultaneous requests that came second with the first one', async () => {
    const t = harness({
      claimed: false,
      operation: {
        id: 'op-1',
        status: OperationStatus.PENDING,
        updatedAt: new Date(),
      },
    });
    expect((await t.service.deleteApplication('app-1')).id).toBe('op-1');
    expect(t.operations.map((o) => o.id)).toEqual(['op-1']);
    expect(t.queue.add).not.toHaveBeenCalled();
  });

  it('puts a deletion nobody carries back to work under the same operation', async () => {
    const t = harness({
      status: ApplicationStatus.DELETING,
      operation: {
        id: 'op-1',
        status: OperationStatus.IN_PROGRESS,
        metadata: { resumes: true },
      },
    });
    expect((await t.service.deleteApplication('app-1')).id).toBe('op-1');
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });

  it('refuses a protected application before touching anything', async () => {
    const t = harness({ systemProtected: true });
    await expect(t.service.deleteApplication('app-1')).rejects.toThrow();
    expect(t.order).toEqual([]);
    expect(t.attachedServices.servicesRemovedWith).not.toHaveBeenCalled();
  });

  it.each([null, { id: 'c1', status: 'lost' }])(
    'removes the record and its services when the cluster is gone (%p)',
    async (cluster) => {
      const t = harness({ cluster });
      const op = await t.service.deleteApplication('app-1');
      expect(op.status).toBe(OperationStatus.COMPLETED);
      expect(t.order.slice(0, 3)).toEqual(['mark', 'detach', 'forget']);
      expect(t.queue.add).not.toHaveBeenCalled();
    },
  );
});

describe('a deletion an earlier version was asked for and never finished', () => {
  const stopped = {
    status: ApplicationStatus.DELETING,
    operation: {
      id: 'op-old',
      status: OperationStatus.IN_PROGRESS,
      metadata: {},
    },
  };

  it('is not started again by the periodic check', async () => {
    const t = harness(stopped);
    await t.service.resumeDeletion(t.app as never, undefined, {
      periodic: true,
    });
    expect(t.queue.add).not.toHaveBeenCalled();
    expect(t.operations.map((o) => o.id)).toEqual(['op-old']);
  });

  it('starts over as a new deletion when a person asks again, naming the databases', async () => {
    const t = harness(stopped);
    const op = await t.service.deleteApplication('app-1', 'u1');
    expect(op.id).not.toBe('op-old');
    expect(op.metadata).toMatchObject({
      resumes: true,
      attachedServices: [database],
    });
    expect(t.operations[0].status).toBe(OperationStatus.FAILED);
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });

  it('gives two people asking again at once the same deletion', async () => {
    const t = harness(stopped);
    const [a, b] = await Promise.all([
      t.service.deleteApplication('app-1', 'u1'),
      t.service.deleteApplication('app-1', 'u2'),
    ]);
    expect(a.id).toBe(b.id);
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });
});

describe('the periodic check on open deletions', () => {
  const open = (over: object) => ({
    status: ApplicationStatus.DELETING,
    operation: {
      id: 'op-1',
      status: OperationStatus.IN_PROGRESS,
      metadata: { resumes: true, attachedServices: [database] },
      ...over,
    },
  });

  it('goes on with one this version started', async () => {
    const t = harness(open({}));
    await t.service.resumeDeletion(t.app as never, undefined, {
      periodic: true,
    });
    expect(t.queue.add).toHaveBeenCalledWith(
      'delete-application',
      expect.objectContaining({ operationId: 'op-1', resumed: true }),
      expect.objectContaining({ jobId: 'resume-op-1' }),
    );
  });

  it('never widens what was confirmed', async () => {
    const t = harness(open({ status: OperationStatus.FAILED }));
    t.attachedServices.servicesRemovedWith.mockResolvedValue([
      database,
      { ...database, catalogInstallId: 'i-later' },
    ]);
    const op = await t.service.resumeDeletion(t.app as never, undefined, {
      periodic: true,
    });
    expect(op.metadata.attachedServices).toEqual([database]);
  });

  it('gives back an application whose deletion somebody stopped', async () => {
    const t = harness(open({ status: OperationStatus.CANCELLED }));
    await t.service.resumeDeletion(t.app as never, undefined, {
      periodic: true,
    });
    expect(t.applicationService.abandonDeletion).toHaveBeenCalledWith('app-1');
    expect(t.queue.add).not.toHaveBeenCalled();
  });
});

describe('the id of a deletion', () => {
  it('is never one that is taken back, whoever asks meanwhile', async () => {
    const t = harness({
      status: ApplicationStatus.DELETING,
      operation: { id: 'op-old', status: OperationStatus.FAILED, metadata: {} },
    });
    const answers = await Promise.all(
      ['u1', 'u2', 'u3'].map((u) => t.service.deleteApplication('app-1', u)),
    );
    const kept = t.operations.map((o) => o.id);
    expect(new Set(answers.map((o) => o.id)).size).toBe(1);
    expect(kept).toContain(answers[0].id);
    expect(t.deleted).toEqual([]);
  });

  it('is not written at all by the request that came second', async () => {
    const t = harness({
      claimed: false,
      operation: {
        id: 'op-1',
        status: OperationStatus.PENDING,
        updatedAt: new Date(),
        metadata: { resumes: true },
      },
    });
    expect((await t.service.deleteApplication('app-1')).id).toBe('op-1');
    expect(t.order).not.toContain('record');
    expect(t.deleted).toEqual([]);
  });
});

describe('the queued deletion', () => {
  it('is not run twice by the queue: the periodic check takes it up again', async () => {
    const t = harness({});
    await t.service.deleteApplication('app-1');
    expect(t.queue.add.mock.calls[0][2]).toMatchObject({ attempts: 1 });
  });
});

describe('what the person was shown', () => {
  it('leaves a database that was not in it, and says so', async () => {
    const t = harness({});
    t.attachedServices.servicesRemovedWith.mockResolvedValue([
      database,
      { ...database, name: 'later', catalogInstallId: 'i-later' },
    ]);
    const op = await t.service.deleteApplication('app-1', 'u1', {
      services: ['i1'],
    });
    const [first, later] = op.metadata.attachedServices as any[];
    expect(first.heldBack).toBeUndefined();
    expect(later.heldBack).toBe(true);
  });
});
