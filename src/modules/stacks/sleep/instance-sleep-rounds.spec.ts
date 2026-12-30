jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import {
  OperationStatus,
  OperationType,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { DEFAULT_INSTANCE_LIMITS } from '../core/instance-limits.core';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { INSTANCE, REQUESTER, executorWorld } from '../testing/executor-world';
import { InstanceSleepRoundsService } from './instance-sleep-rounds.service';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

/** Ready, with an address, and last used nine hours ago. */
async function world(sleepAfterHours: number | null = 8) {
  const w = await executorWorld();
  await w.drive();
  for (const app of w.own()) app.replicas ||= 1;
  Object.assign(w.instance, {
    addresses: { web: { fqdn: 'web.example.test' } },
    activeAt: ago(9),
    updatedAt: ago(20),
  });
  w.jobs.length = 0;
  const pods: object[] = [];
  const meanwhile = { run: () => undefined as void };
  let cluster: object | null = { id: 'c1', kubeconfigEncrypted: 'x' };
  const rounds = new InstanceSleepRoundsService(
    w.sleeps,
    w.sleep,
    { findById: async () => ({ ...w.instance }) } as never,
    {
      limitsOf: async () => ({ ...DEFAULT_INSTANCE_LIMITS, sleepAfterHours }),
    } as never,
    { in: async (id: string) => void w.jobs.push(id as never) } as never,
    {
      listPodsByLabel: async () => {
        if (!cluster) throw new Error('timeout');
        meanwhile.run();
        return pods;
      },
    } as never,
    { decrypt: () => 'kubeconfig' } as never,
    {
      manager: {},
      findOne: async () => cluster ?? { kubeconfigEncrypted: 'x' },
    } as never,
  );
  return { ...w, rounds, pods, meanwhile, silent: () => (cluster = null) };
}

const run = (phase: string) => ({
  metadata: { name: 'nightly-1', ownerReferences: [{ kind: 'Job' }] },
  status: { phase },
});

describe('a temporary instance nobody visits', () => {
  it('stays as it is unless an owner asked for it to sleep', async () => {
    const w = await world(null);
    w.instance.activeAt = ago(300);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('falls asleep after the hours that were asked, and not before', async () => {
    const w = await world(10);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    w.instance.activeAt = ago(10.1);
    await w.rounds.run();
    expect(w.instance).toMatchObject({
      state: S.ASLEEP,
      asleep: { by: 'idle' },
    });
  });

  it('counts from the last visit, which leaves the rest of the row as it was', async () => {
    const w = await world();
    const changed = w.instance.updatedAt;
    expect(
      await w.visits.visited({ stackInstanceId: INSTANCE }, { wakes: false }),
    ).toBe('open');
    expect(w.instance.activeAt.getTime()).toBeGreaterThan(ago(0.1).getTime());
    expect(w.instance.updatedAt).toBe(changed);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('counts from the last time it changed when that is later', async () => {
    const w = await world();
    w.instance.updatedAt = ago(1);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('never does without an address, where no visit could be seen', async () => {
    const w = await world();
    w.instance.addresses = {};
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('never does when anybody may open it, because nobody is seen doing it', async () => {
    const w = await world();
    w.instance.settings = { signIn: false };
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('stays up when somebody opens it while the round looks at it', async () => {
    const w = await world();
    w.meanwhile.run = () => {
      w.instance.activeAt = new Date();
    };
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
  });

  it('waits for a scheduled job that runs now', async () => {
    const w = await world();
    w.pods.push(run('Running'));
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    w.pods[0] = run('Succeeded');
    await w.rounds.run();
    expect(w.instance.state).toBe(S.ASLEEP);
  });

  it('waits for a release, and for a cluster that does not answer', async () => {
    const w = await world();
    const release = w.ops.create({
      operationType: OperationType.DEPLOY_APPLICATION,
      status: OperationStatus.IN_PROGRESS,
      resourceId: w.appOf('api').id,
    } as never) as unknown as { status: OperationStatus };
    await w.ops.save(release as never);
    await w.rounds.run();
    expect(w.instance.state).toBe(S.READY);
    const silent = await world();
    silent.silent();
    await silent.rounds.run();
    expect(silent.instance.state).toBe(S.READY);
  });

  it.each([S.PREPARING, S.FAILED, S.REMOVING])(
    'is left alone while %s',
    async (state) => {
      const w = await world();
      w.instance.state = state;
      await w.rounds.run();
      expect(w.instance.state).toBe(state);
    },
  );

  it('is taken up again when it was never all stopped', async () => {
    const w = await world();
    await w.sleep.sleep(
      { userId: REQUESTER } as never,
      w.instance.projectId,
      INSTANCE,
    );
    w.jobs.length = 0;
    await w.rounds.run();
    expect(w.jobs).toEqual([INSTANCE]);
    await w.drive();
    w.jobs.length = 0;
    await w.rounds.run();
    expect(w.jobs).toEqual([]);
  });
});
