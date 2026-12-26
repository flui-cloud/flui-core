jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { SandboxTenantState } from '../entities/sandbox-tenant.entity';
import { SandboxTrialState } from '../entities/sandbox-trial.entity';
import { loadSandboxConfig } from '../sandbox.config';
import { MemoryRepository } from '../testing/memory-repository';
import { SandboxTrialLedger } from '../trial/sandbox-trial-ledger';
import { SandboxReserveService } from './sandbox-reserve.service';
import { SandboxSleepService } from './sandbox-sleep.service';
import { SandboxTrialAppsService } from './sandbox-trial-apps.service';

const NOW = new Date('2026-12-26T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const HOST = 'notes.try.example.com';

function world(over: Record<string, unknown> = {}, env = {}) {
  const config = loadSandboxConfig({ SANDBOX_ENABLED: 'true', ...env });
  const area: Record<string, any> = {
    id: 't-1',
    state: SandboxTenantState.CLAIMED,
    userId: 'u-1',
    namespace: 'guest-1',
    clusterId: 'c-1',
    claimedAt: hoursAgo(100),
    createdAt: hoursAgo(120),
    lastActiveAt: hoursAgo(25),
    wokenAt: null,
    asleepSince: null,
    sleepingAppIds: [],
    ...over,
  };
  const app = (id: string, scope: string, status = 'running') => ({
    id,
    status,
    persistenceScope: scope,
    clusterId: 'c-1',
    k8sNamespace: 'guest-1',
    deletedAt: null,
  });
  const apps = [
    app('db', 'dedicated'),
    app('web', 'none'),
    app('off', 'none', 'stopped'),
  ];
  const trial = {
    userId: 'u-1',
    state: SandboxTrialState.ACTIVE,
    suspendedAt: null as Date | null,
  };
  const calls: string[] = [];
  const refuses = new Set<string>();
  const act = (verb: string, status: string) => async (id: string) => {
    calls.push(`${verb} ${id}`);
    if (refuses.has(id)) throw new Error('no');
    apps.find((a) => a.id === id)!.status = status;
  };
  const tenants = new MemoryRepository([area]);
  const applications = new MemoryRepository(apps);
  const reserve = new SandboxReserveService(tenants as never, config);
  const service = new SandboxSleepService(
    tenants as never,
    applications as never,
    new MemoryRepository([{ fqdn: HOST, applicationId: 'web' }]) as never,
    new SandboxTrialAppsService(
      applications as never,
      { stop: act('stop', 'stopped'), start: act('start', 'running') } as never,
      reserve,
    ),
    config,
    new SandboxTrialLedger(new MemoryRepository([trial]) as never, config),
  );
  return { service, area, apps, trial, calls, refuses };
}

describe('a space nobody uses', () => {
  it('stops its applications, the database last, and remembers only those', async () => {
    const w = world();
    expect(await w.service.sleepIdle(NOW)).toBe(1);
    expect(w.calls).toEqual(['stop web', 'stop db']);
    expect(w.area.asleepSince).toEqual(NOW);
    expect(w.area.sleepingAppIds).toEqual(['web', 'db']);
    expect(await w.service.sleepIdle(NOW)).toBe(0);
  });

  it.each([
    ['its guest did something today', { lastActiveAt: hoursAgo(23) }, {}],
    ['somebody woke it today', { wokenAt: hoursAgo(1) }, {}],
    ['sleeping is off', {}, { SANDBOX_SLEEP_AFTER_HOURS: '0' }],
    ['idle applications are deleted instead', {}, { SANDBOX_TRIAL_DAYS: '0' }],
  ])('stays awake when %s', async (_, over, env) => {
    const w = world(over, env);
    expect(await w.service.sleepIdle(NOW)).toBe(0);
    expect(w.calls).toEqual([]);
  });

  it('adds what the guest started since, and keeps when it fell asleep', async () => {
    const w = world();
    const first = hoursAgo(60);
    Object.assign(w.area, {
      asleepSince: first,
      sleepingAppIds: ['db', 'web'],
      lastActiveAt: hoursAgo(30),
    });
    w.apps[0].status = 'stopped';
    await w.service.sleepIdle(NOW);
    expect(w.area.asleepSince).toEqual(first);
    expect(w.area.sleepingAppIds).toEqual(['db', 'web']);
  });
});

describe('waking a space', () => {
  const asleep = async (env = {}) => {
    const w = world({}, env);
    await w.service.sleepIdle(NOW);
    w.calls.length = 0;
    return w;
  };

  it('starts the database first, and never what the guest had stopped', async () => {
    const w = await asleep();
    await w.service.wakeOf('u-1', NOW);
    expect(w.calls).toEqual(['start db', 'start web']);
    expect(w.area.asleepSince).toBeNull();
    expect(w.area.wokenAt).toEqual(NOW);
    expect(await w.service.sleepIdle(NOW)).toBe(0);
  });

  it('works from the address of one of its applications, without counting as the guest’s', async () => {
    const w = await asleep();
    expect(await w.service.stateOf(`${HOST.toUpperCase()}:443`)).toBe('asleep');
    expect(await w.service.wakeAt(HOST, NOW)).toBe('awake');
    expect(w.area.lastActiveAt).toEqual(hoursAgo(25));
  });

  it('starts everything once when two people press the button', async () => {
    const w = await asleep();
    await Promise.all([
      w.service.wakeAt(HOST, NOW),
      w.service.wakeAt(HOST, NOW),
    ]);
    expect(w.calls).toEqual(['start db', 'start web']);
  });

  it('stays asleep for what did not start, so the button is still there', async () => {
    const w = await asleep();
    w.refuses.add('web');
    expect(await w.service.wakeAt(HOST, NOW)).toBe('asleep');
    expect(w.area.sleepingAppIds).toEqual(['web']);
  });

  it('is refused once the trial is over or suspended', async () => {
    const w = await asleep();
    w.trial.suspendedAt = NOW;
    await expect(w.service.wakeAt(HOST, NOW)).rejects.toThrow('suspended');
    w.trial.suspendedAt = null;
    w.trial.state = SandboxTrialState.ENDED;
    await expect(w.service.wakeOf('u-1', NOW)).rejects.toThrow('ended');
    expect(w.calls).toEqual([]);
  });

  it('says awake for an address nobody holds, and does nothing', async () => {
    const w = await asleep();
    expect(await w.service.stateOf('other.example.com')).toBe('awake');
    expect(await w.service.wakeAt('../etc', NOW)).toBe('awake');
    expect(w.calls).toEqual([]);
  });
});
