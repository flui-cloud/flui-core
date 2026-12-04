jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../common/leadership/advisory-lock', () =>
  jest.requireActual('../../common/leadership/testing/fake-advisory-locks'),
);

import { RELEASE } from '../../../config/release.config';
import {
  holdLock,
  resetFakeLocks,
  takenLocks,
} from '../../common/leadership/testing/fake-advisory-locks';
import { PlatformUpdateResumeService } from './platform-update-resume.service';
import {
  OperationStatus,
  PlatformUpdateOperationMetadata,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  PlatformUpgradeMetadata,
  UpgradePhaseKey,
} from '../interfaces/platform-upgrade.interface';

function operation(over: {
  targetVersion: string;
  awaitingSince?: string;
  awaitingSelfRestart?: boolean;
}) {
  const metadata: PlatformUpdateOperationMetadata = {
    fromVersion: '0.0.1',
    targetVersion: over.targetVersion,
    migrations: 1,
    awaitingSelfRestart: over.awaitingSelfRestart ?? true,
    awaitingSince: over.awaitingSince ?? new Date().toISOString(),
    components: [
      {
        key: 'fluiApi',
        name: 'Flui API',
        fromVersion: '0.0.1',
        targetVersion: over.targetVersion,
        imageRef: 'ghcr.io/flui-cloud/core:x',
        status: 'running',
      },
    ],
  };
  return {
    id: 'op-1',
    status: OperationStatus.IN_PROGRESS,
    createdAt: new Date(),
    metadata,
  } as never;
}

function build(
  rows: unknown[],
  affected = 1,
  copies?: { otherVersions: jest.Mock },
) {
  const repo = {
    manager: {},
    find: jest.fn().mockResolvedValue(rows),
    findOne: jest.fn().mockResolvedValue(null),
    update: jest.fn().mockResolvedValue({ affected }),
  };
  const queue = { add: jest.fn() };
  return {
    service: Object.assign(
      new PlatformUpdateResumeService(
        repo as never,
        queue as never,
        copies as never,
      ),
      { sleep: () => Promise.resolve() },
    ),
    repo,
    queue,
  };
}

const MIN = 60_000;

function phased(over: {
  targetVersion: string;
  awaitingSelfRestart?: boolean;
  running: UpgradePhaseKey;
  deadlineInMs: number;
}) {
  const base = operation({
    targetVersion: over.targetVersion,
    awaitingSelfRestart: over.awaitingSelfRestart ?? false,
    awaitingSince: new Date(Date.now() - 20 * MIN).toISOString(),
  }) as unknown as { metadata: PlatformUpgradeMetadata };
  const order: UpgradePhaseKey[] = [
    'backup',
    'manifests',
    'images',
    'k3s',
    'verify',
  ];
  const at = order.indexOf(over.running);
  base.metadata = {
    ...base.metadata,
    schema: 2,
    planId: 'plan-1',
    bootstrapRef: 'abc',
    k3sVersion: 'v1.36.1+k3s1',
    withoutBackup: false,
    phases: order.map((key, i) => ({
      key,
      title: key,
      status: i < at ? 'done' : i === at ? 'running' : 'pending',
      ...(key === 'backup' ? { backupJobId: 'job-7' } : {}),
      ...(i === at
        ? { deadlineAt: new Date(Date.now() + over.deadlineInMs).toISOString() }
        : {}),
    })),
  };
  return base as never;
}

beforeEach(() => resetFakeLocks());

describe('PlatformUpdateResumeService across copies of the API', () => {
  it('lets one booting copy at a time look, each reading the operation inside the lock', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = build([]);
    first.repo.find.mockImplementationOnce(async () => {
      order.push('first:read');
      await new Promise<void>((r) => (release = r));
      return [];
    });
    const second = build([]);
    second.repo.find.mockImplementationOnce(async () => {
      order.push('second:read');
      return [];
    });
    const a = first.service.onApplicationBootstrap();
    const b = second.service.onApplicationBootstrap();
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual(['first:read']);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['first:read', 'second:read']);
    expect(takenLocks).toEqual([
      'platform-update-resume',
      'platform-update-resume',
    ]);
  });

  it('does not queue the continuation when another copy already moved the operation on', async () => {
    const { service, queue } = build(
      [
        phased({
          targetVersion: RELEASE.version,
          awaitingSelfRestart: true,
          running: 'images',
          deadlineInMs: 5 * MIN,
        }),
      ],
      0,
    );
    await service.onApplicationBootstrap();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('leaves the watchdog round to the copy resuming after its restart', async () => {
    const long = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const { service, repo } = build([
      operation({ targetVersion: '99.0.0', awaitingSince: long }),
    ]);
    const release = holdLock('platform-update-resume');
    await service.failStalled();
    release();
    expect(repo.find).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe('PlatformUpdateResumeService — phased updates', () => {
  it('continues with K3s and the checks after the restart, instead of completing', async () => {
    const { service, repo, queue } = build([
      phased({
        targetVersion: RELEASE.version,
        awaitingSelfRestart: true,
        running: 'images',
        deadlineInMs: 5 * MIN,
      }),
    ]);
    await service.onApplicationBootstrap();
    await service.continuing;

    const [where, saved] = repo.update.mock.calls[0];
    expect(where).toEqual({ id: 'op-1', status: OperationStatus.IN_PROGRESS });
    expect(saved.status).toBeUndefined();
    expect(saved.metadata.awaitingSelfRestart).toBe(false);
    expect(
      saved.metadata.phases.find((p: { key: string }) => p.key === 'images')
        .status,
    ).toBe('done');
    expect(saved.metadata.components[0].status).toBe('done');
    expect(queue.add).toHaveBeenCalledWith(
      'run-platform-upgrade',
      { operationId: 'op-1' },
      expect.objectContaining({ attempts: 1 }),
    );
  });

  it('hands the rest of the update over only once no copy of the API on another version is left', async () => {
    const copies = {
      otherVersions: jest
        .fn()
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1)
        .mockResolvedValue(0),
    };
    const { service, queue } = build(
      [
        phased({
          targetVersion: RELEASE.version,
          awaitingSelfRestart: true,
          running: 'images',
          deadlineInMs: 5 * MIN,
        }),
      ],
      1,
      copies,
    );
    const added: number[] = [];
    queue.add.mockImplementation(() => {
      added.push(copies.otherVersions.mock.calls.length);
    });
    await service.onApplicationBootstrap();
    await service.continuing;

    expect(copies.otherVersions).toHaveBeenCalledTimes(3);
    expect(added).toEqual([3]);
  });

  it('hands it over anyway once the longest shutdown is surely over, when the copies cannot be read', async () => {
    const copies = { otherVersions: jest.fn().mockResolvedValue(null) };
    const { service, queue } = build(
      [
        phased({
          targetVersion: RELEASE.version,
          awaitingSelfRestart: true,
          running: 'images',
          deadlineInMs: 5 * MIN,
        }),
      ],
      1,
      copies,
    );
    let t = 0;
    service.now = () => (t += MIN);
    await service.onApplicationBootstrap();
    await service.continuing;

    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(copies.otherVersions.mock.calls.length).toBeLessThanOrEqual(12);
  });

  it('keeps the phase deadline rather than the 15-minute rule while it has time left', async () => {
    const { service, repo } = build([
      phased({
        targetVersion: '99.0.0',
        awaitingSelfRestart: true,
        running: 'images',
        deadlineInMs: 5 * MIN,
      }),
    ]);
    await service.failStalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('fails the phase that overran its deadline, keeping where it stopped and what to do', async () => {
    const { service, repo } = build([
      phased({
        targetVersion: RELEASE.version,
        running: 'k3s',
        deadlineInMs: -MIN,
      }),
    ]);
    await service.failStalled();

    const saved = repo.update.mock.calls[0][1];
    expect(saved.status).toBe(OperationStatus.FAILED);
    expect(saved.metadata.failedPhase).toBe('k3s');
    expect(saved.metadata.guidance).toMatch(/never downgrade/i);
    expect(saved.metadata.guidance).toContain('job-7');
  });

  it('says the API never came back once the images phase overran', async () => {
    const { service, repo } = build([
      phased({
        targetVersion: '99.0.0',
        awaitingSelfRestart: true,
        running: 'images',
        deadlineInMs: -MIN,
      }),
    ]);
    await service.failStalled();
    const saved = repo.update.mock.calls[0][1];
    expect(saved.status).toBe(OperationStatus.FAILED);
    expect(saved.errorMessage).toContain('never came back on 99.0.0');
    expect(saved.metadata.failedPhase).toBe('images');
  });
});

describe('PlatformUpdateResumeService — the deploy that replaces the API', () => {
  function waitingOn(deploy: Record<string, unknown>) {
    const op = phased({
      targetVersion: '99.0.0',
      awaitingSelfRestart: true,
      running: 'images',
      deadlineInMs: 30 * MIN,
    }) as unknown as { metadata: PlatformUpgradeMetadata };
    op.metadata.controlPlaneDeployId = 'deploy-1';
    const t = build([op]);
    t.repo.findOne.mockResolvedValue(deploy);
    return t;
  }

  it('stops waiting at once when that deploy rolled out another image', async () => {
    const { service, repo } = waitingOn({
      status: OperationStatus.COMPLETED,
      metadata: { rolledImageRef: 'ghcr.io/flui-cloud/core:old' },
    });
    await service.failStalled();

    const saved = repo.update.mock.calls[0][1];
    expect(saved.status).toBe(OperationStatus.FAILED);
    expect(saved.errorMessage).toContain(
      'rolled out ghcr.io/flui-cloud/core:old instead of ghcr.io/flui-cloud/core:x',
    );
    expect(saved.metadata.failedPhase).toBe('images');
    expect(saved.metadata.awaitingSelfRestart).toBe(false);
  });

  it('stops waiting at once when that deploy failed', async () => {
    const { service, repo } = waitingOn({
      status: OperationStatus.FAILED,
      errorMessage: 'image pull failed',
    });
    await service.failStalled();
    expect(repo.update.mock.calls[0][1].errorMessage).toContain(
      'did not finish: image pull failed',
    );
  });

  it('keeps waiting while that deploy runs, and once it rolled out the target', async () => {
    for (const deploy of [
      { status: OperationStatus.IN_PROGRESS, metadata: {} },
      {
        status: OperationStatus.COMPLETED,
        metadata: { rolledImageRef: 'ghcr.io/flui-cloud/core:x' },
      },
    ]) {
      const { service, repo } = waitingOn(deploy);
      await service.failStalled();
      expect(repo.update).not.toHaveBeenCalled();
    }
  });
});

describe('PlatformUpdateResumeService', () => {
  it('closes the parked operation when the new pod is the target version', async () => {
    const { service, repo } = build([
      operation({ targetVersion: RELEASE.version }),
    ]);
    await service.onApplicationBootstrap();

    const saved = repo.update.mock.calls[0][1];
    expect(saved.status).toBe(OperationStatus.COMPLETED);
    expect(saved.progress).toBe(100);
    expect(saved.metadata.awaitingSelfRestart).toBe(false);
    expect(saved.metadata.components[0].status).toBe('done');
  });

  it('leaves it alone when the old pod merely restarted', async () => {
    const { service, repo } = build([operation({ targetVersion: '99.0.0' })]);
    await service.onApplicationBootstrap();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('does not touch an operation that is not awaiting a restart', async () => {
    const { service, repo } = build([
      operation({ targetVersion: RELEASE.version, awaitingSelfRestart: false }),
    ]);
    await service.onApplicationBootstrap();
    await service.failStalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('waits before calling a rollout stalled', async () => {
    const { service, repo } = build([operation({ targetVersion: '99.0.0' })]);
    await service.failStalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('fails an update whose API never came back on the new version', async () => {
    const long = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const { service, repo } = build([
      operation({ targetVersion: '99.0.0', awaitingSince: long }),
    ]);
    await service.failStalled();

    const saved = repo.update.mock.calls[0][1];
    expect(saved.status).toBe(OperationStatus.FAILED);
    expect(saved.errorMessage).toContain('never came back on 99.0.0');
    expect(saved.metadata.components[0].status).toBe('failed');
  });

  it('completes rather than fails when the version caught up before the watchdog ran', async () => {
    const long = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const { service, repo } = build([
      operation({ targetVersion: RELEASE.version, awaitingSince: long }),
    ]);
    await service.failStalled();
    expect(repo.update.mock.calls[0][1].status).toBe(OperationStatus.COMPLETED);
  });
});
