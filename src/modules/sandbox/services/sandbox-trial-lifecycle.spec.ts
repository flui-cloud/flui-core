jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { NotFoundException } from '@nestjs/common';
import { SandboxTenantEntity } from '../entities/sandbox-tenant.entity';
import { SandboxTrialEntity } from '../entities/sandbox-trial.entity';
import { SandboxGuestEnrolmentService } from '../gate/sandbox-guest-enrolment';
import { loadSandboxConfig } from '../sandbox.config';
import { MemoryRepository } from '../testing/memory-repository';
import { SandboxTrialLedger } from '../trial/sandbox-trial-ledger';
import { SandboxGuestAccountsService } from './sandbox-guest-accounts.service';
import { SandboxReserveService } from './sandbox-reserve.service';
import { SandboxTrialAppsService } from './sandbox-trial-apps.service';
import { SandboxTrialClosingService } from './sandbox-trial-closing.service';
import { SandboxTrialRequestsService } from './sandbox-trial-requests.service';
import { SandboxTrialService } from './sandbox-trial.service';

const DAY = 86_400_000;
const START = new Date('2026-12-25T10:00:00Z').getTime();

/** The real services of a trial over arrays; only the cluster, the mail and the identity provider are stand-ins. */
function world(env: Record<string, string> = {}) {
  let clock = START;
  const now = () => new Date(clock);
  const config = loadSandboxConfig({
    SANDBOX_ENABLED: 'true',
    SANDBOX_ACCEPTING_CLAIMS: 'false',
    SANDBOX_MAX_SLOTS: '2',
    SANDBOX_TRIAL_GRACE_DAYS: '0',
    ...env,
  });
  const repo = <T extends object>(rows: T[] = []) =>
    new MemoryRepository<T>(rows, now);
  const trials = repo<SandboxTrialEntity>();
  const tenants = repo<SandboxTenantEntity>();
  const waitlist = repo<{ id: string }>();
  const changes = repo<{ trialId: string }>();
  const users = repo<Record<string, unknown>>();
  const bindings = repo<Record<string, unknown>>();
  const apiKeys = repo<Record<string, unknown>>();
  const removed = repo<{ idpUserHash: string }>();
  const mail = { works: true, sent: [] as string[] };
  const idp = { works: true, deleted: [] as string[] };
  const erased: string[] = [];

  const reserve = new SandboxReserveService(tenants as never, config);
  const ledger = new SandboxTrialLedger(trials as never, config);
  const post = (kind: string) => async (i: { to: string }) => {
    if (mail.works) mail.sent.push(`${kind}:${i.to}`);
    return mail.works;
  };
  const notices = {
    trialInvitation: post('invitation'),
    trialWaiting: post('waiting'),
    trialReminder: post('reminder'),
    trialEnded: post('ended'),
  };
  const accounts = new SandboxGuestAccountsService(
    reserve,
    { removePersonal: async () => undefined } as never,
    {
      detachRoleBindings: async ({ id }: { id: string }) =>
        bindings.delete({ principalRef: id }),
    } as never,
    { forget: async () => 0 } as never,
    {
      erasePerson: async ({ id }: { id: string }) => {
        erased.push(id);
        return 1;
      },
    } as never,
    ledger,
    {
      deleteUser: async (id: string) => {
        if (!idp.works) throw new Error('identity provider unreachable');
        if (idp.deleted.includes(id)) throw new NotFoundException();
        idp.deleted.push(id);
      },
    } as never,
    config,
    users as never,
    apiKeys as never,
    bindings as never,
    removed as never,
  );
  const service = new SandboxTrialService(
    trials as never,
    changes as never,
    tenants as never,
    users as never,
    new SandboxTrialAppsService(
      { find: async () => [] } as never,
      {} as never,
      reserve,
    ),
    accounts,
    reserve,
    ledger,
    notices as never,
    { origin: 'https://demo.example.com' } as never,
    config,
  );
  const requests = new SandboxTrialRequestsService(
    trials as never,
    tenants as never,
    waitlist as never,
    service,
    notices as never,
    config,
  );
  const closing = new SandboxTrialClosingService(
    trials as never,
    changes as never,
    reserve,
    accounts,
    config,
  );
  const enrolment = new SandboxGuestEnrolmentService(
    bindings as never,
    config,
    repo() as never,
    repo() as never,
    ledger,
    removed as never,
  );

  const trialOf = (email: string) =>
    trials.rows.find((t) => t.emailKey === email);

  return {
    config,
    trials,
    tenants,
    users,
    apiKeys,
    bindings,
    changes,
    mail,
    idp,
    erased,
    service,
    requests,
    enrolment,
    trialOf,
    now,
    after: (days: number) => {
      clock += days * DAY;
    },
    ask: (email: string) => requests.request({ email, note: 'an API' }, now()),
    /** Sign in and deploy: what the gate does at a first deploy. */
    async deploy(email: string) {
      const id = `user-${email}`;
      await users.save({
        id,
        email,
        oidcSub: `sub-${id}`,
        isAdmin: false,
        kind: 'person',
        createdAt: now(),
        lastSeenAt: now(),
      });
      await bindings.save({
        principalType: 'user',
        principalRef: id,
        role: 'sandbox',
      });
      await apiKeys.save({ id: `key-${id}`, userId: id });
      const trial = await ledger.ensureFor(id, email);
      await ledger.start(trial!, now());
      await tenants.save({
        id: `area-${id}`,
        userId: id,
        state: 'claimed',
        claimedAt: now(),
        namespace: `p-${email}`,
        expiresAt: ledger.areaDeadlineFor(trial!, now()),
      } as never);
      return { id, area: `area-${id}` };
    },
    async pass() {
      await service.runPass(now());
      const closed = await closing.runPass(now());
      return { ...closed, invited: await requests.inviteWaiting(now()) };
    },
  };
}

describe('a trial from the request to nothing left', () => {
  it('invites while a space is free, then keeps the queue in the order people asked', async () => {
    const w = world();
    expect(await w.ask('a@example.com')).toMatchObject({ state: 'invited' });
    expect(await w.requests.spacesFree(w.now())).toBe(1);
    expect(await w.ask('b@example.com')).toMatchObject({ state: 'invited' });
    w.after(0.01);
    expect(await w.ask('c@example.com')).toMatchObject({
      state: 'waitlisted',
      position: 1,
    });
    w.after(0.01);
    expect(await w.ask('d@example.com')).toMatchObject({ position: 2 });
    expect(await w.ask('c@example.com')).toMatchObject({ position: 1 });
    expect(await w.requests.spacesFree(w.now())).toBe(0);
    expect(w.mail.sent).toEqual([
      'invitation:a@example.com',
      'invitation:b@example.com',
      'waiting:c@example.com',
      'waiting:d@example.com',
    ]);
  });

  it('never gives the last space to two people asking at once', async () => {
    const w = world({ SANDBOX_MAX_SLOTS: '1' });
    const answers = await Promise.all(
      ['a', 'b', 'c'].map((n) => w.ask(`${n}@example.com`)),
    );
    expect(answers.map((a) => a.state)).toEqual([
      'invited',
      'waitlisted',
      'waitlisted',
    ]);
  });

  it('gives the space of an unused invitation to the next person', async () => {
    const w = world({ SANDBOX_MAX_SLOTS: '1' });
    await w.ask('a@example.com');
    w.after(1);
    await w.ask('b@example.com');
    w.after(12.9);
    expect((await w.pass()).invited).toBe(0);
    w.after(0.2);
    expect((await w.pass()).invited).toBe(1);
    expect(w.trialOf('b@example.com')?.state).toBe('invited');
  });

  it('does not let somebody keep a space by asking again and again', async () => {
    const w = world({ SANDBOX_MAX_SLOTS: '1' });
    await w.ask('a@example.com');
    w.after(10);
    await w.ask('a@example.com');
    await w.ask('b@example.com');
    w.after(5);
    expect((await w.pass()).invited).toBe(1);
  });

  it('shuts the ways in at the end though no mail leaves, and frees the space only once it is confirmed gone', async () => {
    const w = world({ SANDBOX_MAX_SLOTS: '1' });
    await w.ask('a@example.com');
    const guest = await w.deploy('a@example.com');
    await w.ask('b@example.com');
    w.mail.works = false;

    w.after(29.9);
    await w.pass();
    expect(w.trialOf('a@example.com')?.state).toBe('active');
    expect(w.apiKeys.rows).toHaveLength(1);

    w.after(0.2);
    expect(await w.pass()).toEqual({ closed: 0, forgotten: 0, invited: 0 });
    expect(w.trialOf('a@example.com')?.state).toBe('ended');
    expect(w.apiKeys.rows).toEqual([]);

    const area = w.tenants.rows.find((t) => t.id === guest.area)!;
    expect(area.expiresAt!.getTime()).toBeLessThanOrEqual(w.now().getTime());
    for (const state of ['cleaning', 'failed', 'needs_attention']) {
      Object.assign(area, { state });
      expect(await w.pass()).toMatchObject({ closed: 0, invited: 0 });
    }
    expect(w.users.rows).toHaveLength(1);

    Object.assign(area, { state: 'expired' });
    w.mail.works = true;
    expect(await w.pass()).toMatchObject({ closed: 1, invited: 1 });
    expect(w.users.rows).toEqual([]);
    expect(w.bindings.rows).toEqual([]);
    expect(w.erased).toEqual([guest.id]);
    expect(w.idp.deleted).toEqual([`sub-${guest.id}`]);
    expect(w.trialOf('a@example.com')).toMatchObject({
      userId: null,
      note: null,
    });
  });

  it('takes up again an account deletion the identity provider interrupted', async () => {
    const w = world();
    await w.ask('a@example.com');
    const guest = await w.deploy('a@example.com');
    w.after(31);
    w.idp.works = false;
    Object.assign(w.tenants.rows[0], { state: 'expired' });
    expect(await w.pass()).toMatchObject({ closed: 0 });
    expect(w.users.rows[0]).toMatchObject({ blockedReason: 'Trial over' });
    expect(w.bindings.rows).toHaveLength(1);

    w.idp.works = true;
    expect(await w.pass()).toMatchObject({ closed: 1 });
    expect(w.users.rows).toEqual([]);
    expect(await w.enrolment.isRemovedGuest(`sub-${guest.id}`)).toBe(true);
    expect(await w.enrolment.isRemovedGuest('sub-somebody')).toBe(false);
  });

  it('never deletes an administrator, or somebody the operator gave another role', async () => {
    const w = world();
    for (const email of ['boss@example.com', 'colleague@example.com']) {
      await w.ask(email);
      await w.deploy(email);
    }
    w.users.rows[0].isAdmin = true;
    w.bindings.rows[1].role = 'operator';
    w.after(31);
    for (const area of w.tenants.rows)
      Object.assign(area, { state: 'expired' });
    expect(await w.pass()).toMatchObject({ closed: 2 });
    expect(w.users.rows).toHaveLength(2);
  });

  it('keeps the space and the account through the grace period, when there is one', async () => {
    const w = world({ SANDBOX_TRIAL_GRACE_DAYS: '7' });
    await w.ask('a@example.com');
    await w.deploy('a@example.com');
    w.after(31);
    await w.pass();
    Object.assign(w.tenants.rows[0], { state: 'expired' });
    expect(await w.pass()).toMatchObject({ closed: 0 });
    w.after(7);
    expect(await w.pass()).toMatchObject({ closed: 1 });
  });

  it('empties what the person wrote and why the operator acted, once the trial is closed', async () => {
    const w = world();
    await w.ask('a@example.com');
    await w.deploy('a@example.com');
    const id = w.trialOf('a@example.com')?.id as string;
    w.changes.rows.push({ trialId: id, note: 'Wants to run: a shop' } as never);
    w.after(31);
    await w.pass();
    Object.assign(w.tenants.rows[0], { state: 'expired' });
    expect(await w.pass()).toMatchObject({ closed: 1 });
    expect(
      w.changes.rows.map(
        (change) => (change as { note?: string }).note ?? null,
      ),
    ).not.toContain('Wants to run: a shop');
    expect(w.trialOf('a@example.com')?.note ?? null).toBeNull();
  });

  it('forgets the record of a trial, an unused invitation and an old request', async () => {
    const w = world({ SANDBOX_MAX_SLOTS: '2' });
    await w.ask('ended@example.com');
    await w.deploy('ended@example.com');
    await w.ask('unused@example.com');
    w.config.maxSlots = 0;
    await w.ask('queued@example.com');
    w.after(31);
    Object.assign(w.tenants.rows[0], { state: 'expired' });
    await w.pass();
    expect(w.trials.rows).toHaveLength(3);
    w.after(14);
    expect(await w.pass()).toMatchObject({ forgotten: 1 });
    expect(w.trialOf('unused@example.com')).toBeUndefined();
    w.after(16);
    expect(await w.pass()).toMatchObject({ forgotten: 1 });
    w.after(30);
    expect(await w.pass()).toMatchObject({ forgotten: 1 });
    expect(w.trials.rows).toEqual([]);
    expect(w.changes.rows).toEqual([]);
  });

  it('refuses a second trial to an address that already had one, until its record is gone', async () => {
    const w = world();
    await w.ask('a@example.com');
    await w.deploy('a@example.com');
    w.after(31);
    Object.assign(w.tenants.rows[0], { state: 'expired' });
    await w.pass();
    await expect(w.ask('A+again@example.com')).rejects.toMatchObject({
      response: { code: 'TRIAL_EXISTS' },
    });
    w.after(31);
    await w.pass();
    expect(await w.ask('a@example.com')).toMatchObject({ state: 'invited' });
  });
});
