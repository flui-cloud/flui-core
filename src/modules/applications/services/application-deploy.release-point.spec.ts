jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ConflictException } from '@nestjs/common';
import { runAsActor } from '../../auth/utils/actor-context';
import { ApplicationDeployService } from './application-deploy.service';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';

type Row = Record<string, unknown> & {
  status: ApplicationStatus;
  desiredImageGeneration: number;
};

function setup(over: Partial<Row> = {}) {
  const row: Row = {
    id: 'a1',
    name: 'shop',
    slug: 'shop',
    clusterId: 'c1',
    status: ApplicationStatus.RUNNING,
    sourceType: ApplicationSourceType.DOCKER_IMAGE,
    sourceConfig: { type: 'docker_image', imageRef: 'shop:1' },
    imageRef: 'shop:1',
    desiredImageGeneration: 4,
    labels: {},
    ...over,
  };
  const operations: Record<string, any>[] = [];
  const hooks: { beforeUpdate?: () => void; inFlight?: object } = {};
  const add = jest.fn(async (..._args: unknown[]) => undefined);
  const service = Object.assign(
    Object.create(ApplicationDeployService.prototype),
    {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      placementService: { assertFitsOrThrow: jest.fn() },
      applicationService: {
        findById: jest.fn(async () => ({ ...row })),
        updateStatus: jest.fn(async (_id: string, status) => {
          row.status = status;
        }),
      },
      applicationRepository: {
        update: jest.fn(async (criteria: any, patch: Partial<Row>) => {
          hooks.beforeUpdate?.();
          if (typeof criteria === 'object') {
            const expected = criteria.desiredImageGeneration;
            if (
              expected !== undefined &&
              expected !== row.desiredImageGeneration
            )
              return { affected: 0 };
            const excluded: string[] = criteria.status?.child?.value ?? [];
            if (excluded.includes(row.status)) return { affected: 0 };
          }
          Object.assign(row, patch);
          return { affected: 1 };
        }),
      },
      appRevisionsRepository: {
        findByApplicationIdAndRevisionNumber: jest.fn(async () => ({
          revisionNumber: 2,
          imageRef: 'shop:0',
        })),
      },
      operationRepository: {
        findOne: jest.fn(async ({ where }: any) =>
          typeof where.operationType === 'string'
            ? (hooks.inFlight ?? null)
            : null,
        ),
        create: (o: object) => o,
        save: jest.fn(async (o: object) => {
          const saved = { ...o, id: `op${operations.length + 1}` };
          operations.push(saved);
          return saved;
        }),
        update: jest.fn(async (id: string, patch: object) => {
          Object.assign(operations.find((o) => o.id === id)!, patch);
        }),
      },
      deployQueue: { add },
    },
  ) as ApplicationDeployService;
  const jobs = () => add.mock.calls.map((c) => c[1] as Record<string, any>);
  return { service, row, add, jobs, operations, hooks };
}

describe('every release goes through one point', () => {
  it('gives a rollback its own place in the order, so the newer of two releases stands', async () => {
    const { service, jobs, row } = setup();
    await service.rollback('a1', { revisionNumber: 2 }, 'u1');
    await service.triggerDeployWithImage('a1', 'shop:2', 'u1');
    const [rollback, deploy] = jobs();
    expect(rollback.generation).toBe(5);
    expect(deploy.generation).toBe(6);
    expect(row.desiredImageGeneration).toBe(6);
  });

  it('orders a redeploy without a new image too', async () => {
    const { service, jobs } = setup();
    await service.deploy('a1', {}, 'u1');
    expect(jobs()[0].generation).toBe(5);
  });

  it('records who asked for a rollback, how, and the image it returns to', async () => {
    const { service, operations, jobs } = setup();
    await runAsActor({ kind: 'agent', keyId: 'k1' }, () =>
      service.rollback('a1', { revisionNumber: 2 }, 'u1'),
    );
    expect(operations[0].userId).toBe('u1');
    expect(operations[0].metadata).toMatchObject({
      origin: 'agent',
      imageRef: 'shop:0',
      generation: 5,
    });
    expect(jobs()[0]).toMatchObject({ origin: 'agent', requestedBy: 'u1' });
  });

  it('answers a rollback with what comes back and what stays as it is', async () => {
    const digest = `sha256:${'1'.repeat(64)}`;
    const { service, operations } = setup({ startCommand: 'serve --new' });
    Object.assign(service, {
      appRevisionsRepository: {
        findByApplicationIdAndRevisionNumber: async () => ({
          id: 'r2',
          revisionNumber: 2,
          imageRef: 'shop:0',
          imageDigest: digest,
        }),
      },
      revisionRecord: {
        configurationAt: async () => ({ startCommand: 'serve' }),
        imageOf: async () => `shop:0@${digest}`,
      },
    });
    await service.rollback('a1', { revisionNumber: 2 }, 'u1');
    expect(operations[0].metadata).toMatchObject({
      imageRef: `shop:0@${digest}`,
      rollback: {
        image: 'exact',
        restores: expect.arrayContaining(['image', 'variables']),
        keeps: expect.arrayContaining(['volumes', 'start command']),
        changedSince: ['start command'],
      },
    });
  });

  it('hands the build it was asked for to the job, so the revision names it', async () => {
    const { service, jobs } = setup();
    await service.triggerDeployWithImage('a1', 'shop:2', 'u1', {
      buildId: 'b7',
    });
    expect(jobs()[0].buildId).toBe('b7');
  });

  it('releases a finished build by the content it was built with', async () => {
    const digest = `sha256:${'1'.repeat(64)}`;
    const build = {
      id: 'b7',
      applicationId: 'a1',
      status: 'COMPLETED',
      imageRef: 'shop:2',
      imageDigest: digest as string | null,
    };
    const { service, jobs } = setup();
    Object.assign(service, {
      appBuildRepository: { findOne: async () => build },
    });
    await service.deploy('a1', { buildId: 'b7' }, 'u1');
    build.imageDigest = null;
    await service.deploy('a1', { buildId: 'b7' }, 'u1');
    expect(jobs().map((job) => job.imageRef)).toEqual([
      `shop:2@${digest}`,
      'shop:2',
    ]);
  });

  it('releases what the instance’s registry says an image is, and remembers it was asked for', async () => {
    const digest = `sha256:${'1'.repeat(64)}`;
    const { service, jobs, row, operations } = setup();
    const releasable = jest.fn(
      async (_app: object, ref: string) => `${ref}@${digest}`,
    );
    Object.assign(service, { revisionRecord: { releasable } });
    await service.triggerDeployWithImage('a1', 'shop:2', 'u1');
    expect(jobs()[0].imageRef).toBe(`shop:2@${digest}`);
    expect(row.imageRef).toBe(`shop:2@${digest}`);
    expect(operations[0].metadata.builtDigest).toBe(digest);
  });

  it('does not name a person behind a release nobody asked for', async () => {
    const { service, operations, jobs } = setup();
    await service.triggerDeployWithImage('a1', 'shop:2', 'owner', {
      origin: 'push',
    });
    expect(operations[0].metadata.origin).toBe('push');
    expect(jobs()[0].requestedBy).toBeUndefined();
  });

  it.each([ApplicationStatus.DELETING, ApplicationStatus.DELETED])(
    'refuses any release of an application that is %s',
    async (status) => {
      const { service, add } = setup({ status });
      await expect(service.deploy('a1', {}, 'u1')).rejects.toThrow(
        /being deleted/,
      );
      await expect(
        service.rollback('a1', { revisionNumber: 2 }, 'u1'),
      ).rejects.toThrow(/being deleted/);
      await expect(
        service.triggerDeployWithImage('a1', 'shop:2'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(add).not.toHaveBeenCalled();
    },
  );

  it('lets a deletion that arrives in the middle win', async () => {
    const { service, row, hooks, add } = setup();
    hooks.beforeUpdate = () => {
      row.status = ApplicationStatus.DELETING;
      row.desiredImageGeneration = 9;
    };
    await expect(
      service.triggerDeployWithImage('a1', 'shop:2'),
    ).rejects.toThrow(/being deleted/);
    expect(row.status).toBe(ApplicationStatus.DELETING);
    expect(row.imageRef).toBe('shop:1');
    expect(add).not.toHaveBeenCalled();
  });

  it('takes the next place when another release got there first', async () => {
    const { service, row, hooks, jobs } = setup();
    hooks.beforeUpdate = () => {
      hooks.beforeUpdate = undefined;
      row.desiredImageGeneration = 7;
    };
    await service.triggerDeployWithImage('a1', 'shop:2');
    expect(jobs()[0].generation).toBe(8);
  });

  it('steps aside when the caller decided on an order that has since changed', async () => {
    const { service, add } = setup();
    await expect(
      service.setDesiredImage('a1', 'shop:2', { expectedGeneration: 3 }),
    ).rejects.toThrow(/newer release/);
    expect(add).not.toHaveBeenCalled();
  });

  it('leaves the application as it was when the release cannot be queued', async () => {
    const { service, add, row, operations } = setup();
    add.mockRejectedValueOnce(new Error('queue unreachable'));
    await expect(
      service.triggerDeployWithImage('a1', 'shop:2'),
    ).rejects.toThrow('queue unreachable');
    expect(operations[0].status).toBe('FAILED');
    expect(row.status).toBe(ApplicationStatus.RUNNING);
    expect(row.imageRef).toBe('shop:1');
    expect(row.desiredImageGeneration).toBe(4);
  });

  it('does not overtake a release already waiting with one that never started', async () => {
    const { service, add, row, jobs } = setup();
    await service.triggerDeployWithImage('a1', 'shop:2');
    add.mockRejectedValueOnce(new Error('queue unreachable'));
    await expect(
      service.triggerDeployWithImage('a1', 'shop:3'),
    ).rejects.toThrow('queue unreachable');
    expect(row.desiredImageGeneration).toBe(jobs()[0].generation);
    expect(row.imageRef).toBe('shop:2');
  });

  it('leaves alone a release that came while the one before it was failing', async () => {
    const { service, add, row, jobs } = setup();
    add.mockImplementationOnce(async () => {
      await service.triggerDeployWithImage('a1', 'shop:3');
      throw new Error('queue unreachable');
    });
    await expect(
      service.triggerDeployWithImage('a1', 'shop:2'),
    ).rejects.toThrow('queue unreachable');
    expect(row.imageRef).toBe('shop:3');
    expect(row.status).toBe(ApplicationStatus.UPDATING);
    expect(row.desiredImageGeneration).toBe(jobs()[1].generation);
  });

  it('refuses a deletion the database knows of and the read did not', async () => {
    const { service, row, hooks, add } = setup();
    // Same generation: only the condition on the status can catch it.
    hooks.beforeUpdate = () => {
      row.status = ApplicationStatus.DELETING;
    };
    await expect(
      service.triggerDeployWithImage('a1', 'shop:2'),
    ).rejects.toThrow(/being deleted/);
    expect(row.status).toBe(ApplicationStatus.DELETING);
    expect(add).not.toHaveBeenCalled();
  });

  it('does not take back a deletion that came while the queue refused', async () => {
    const { service, row, add } = setup();
    add.mockImplementationOnce(async () => {
      row.status = ApplicationStatus.DELETING;
      throw new Error('queue unreachable');
    });
    await expect(
      service.triggerDeployWithImage('a1', 'shop:2'),
    ).rejects.toThrow('queue unreachable');
    expect(row.status).toBe(ApplicationStatus.DELETING);
  });

  it('does not hand back a deploy that a later release already overtook', async () => {
    const inFlight = {
      id: 'old',
      createdAt: new Date(),
      metadata: { imageRef: 'shop:2', generation: 3 },
    };
    const { service, hooks, add } = setup();
    hooks.inFlight = inFlight;
    const op = await service.triggerDeployWithImage('a1', 'shop:2');
    expect(op.id).not.toBe('old');
    expect(add).toHaveBeenCalledTimes(1);

    inFlight.metadata.generation = 5;
    expect((await service.triggerDeployWithImage('a1', 'shop:2')).id).toBe(
      'old',
    );
  });
});
