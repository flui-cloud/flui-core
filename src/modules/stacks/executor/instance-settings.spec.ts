jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { networkNow } from '../core/instance-settings.core';
import type { InstanceSettings } from '../core/instance-settings.core';
import type { InstanceData } from '../data/instance-data.core';
import { INSTANCE, REQUESTER, executorWorld } from '../testing/executor-world';
import type { CreateInstance } from './stack-instances.service';

const USER = { userId: REQUESTER } as never;
const listed = (address: string) => ({
  mode: 'listed' as const,
  addresses: [{ address, ports: [{ port: 443, protocol: 'TCP' as const }] }],
});
const FORK = {
  via: 'pull_request' as const,
  pullRequest: { repository: 'acme/shop', number: 9, fork: true as const },
};

async function world() {
  const w = await executorWorld();
  const { projectId } = w.instance;
  const create = (more: Partial<CreateInstance> = {}, user: object = {}) =>
    w.service.create({ ...(USER as object), ...user } as never, {
      projectId,
      stackId: w.instance.stackId,
      clusterId: 'c1',
      origin: { via: 'api' },
      ...more,
    });
  const starts = (defaults: object) =>
    Object.assign(w.view, { instanceDefaults: defaults });
  return { ...w, projectId, create, starts };
}

describe('what a new instance is made with', () => {
  it('is recorded only when something was chosen', async () => {
    const { create, admission } = await world();
    await create();
    expect('settings' in admission.asked[0]).toBe(false);
    await create({ network: listed('192.0.2.10'), signIn: false });
    expect(admission.asked[1].settings).toEqual({
      network: listed('192.0.2.10/32'),
      signIn: false,
      through: ['"mail" of the original'],
    });
  });

  it('is what its stack says for what nobody said', async () => {
    const { create, starts, admission } = await world();
    starts({ network: { mode: 'closed' }, signIn: false });
    await create({ signIn: true });
    expect(admission.asked[0].settings).toEqual({
      network: { mode: 'closed' },
    });
  });

  it('is refused with nothing recorded', async () => {
    const { create, admission, access } = await world();
    const network = { mode: 'open' as const };
    for (const more of [
      { origin: FORK, network },
      { origin: FORK, signIn: false },
      { realData: {}, network },
      { realData: {}, signIn: false },
      { network: listed('198.51.100.200') },
    ]) {
      await expect(create(more as never)).rejects.toMatchObject({
        status: 409,
      });
    }
    await expect(
      create({ signIn: false }, { temporaryInstancesOnly: true }),
    ).rejects.toMatchObject({ status: 403 });
    expect(admission.asked).toEqual([]);
    access.refuses.add('create');
    await expect(create({ network })).rejects.toThrow('Not allowed');
  });

  it('is told when its stack says another thing than a fork gets', async () => {
    const { create, starts, admission } = await world();
    starts({ network: { mode: 'open' }, signIn: false });
    const { notes } = await create({ origin: FORK });
    expect(notes).toHaveLength(2);
    expect(admission.asked[0].settings?.signIn).toBeUndefined();
    expect(admission.asked[0].settings?.network?.mode).not.toBe('open');
  });

  it('is not changed by asking again with its key', async () => {
    const { create, instance, admission } = await world();
    instance.originKey = 'ci-7';
    expect((await create({ originKey: 'ci-7' })).created).toBe(false);
    for (const more of [
      { network: { mode: 'closed' as const } },
      { signIn: false },
    ]) {
      await expect(create({ originKey: 'ci-7', ...more })).rejects.toThrow(
        'There is an instance for this key already',
      );
    }
    // The one that came between the question and the record.
    instance.originKey = 'other';
    Object.assign(admission, {
      request: async () => ({ instance, created: false }),
    });
    await expect(create({ originKey: 'ci-7', signIn: false })).rejects.toThrow(
      'ask for a sign-in',
    );
    expect(instance.settings).toBeUndefined();
  });
});

describe('one open to anybody', () => {
  const open: InstanceSettings = { signIn: false };

  it('is never given data of the original, and is told so before', async () => {
    const w = await world();
    await w.drive();
    w.instance.settings = open;
    const at = [USER, w.projectId, INSTANCE] as const;
    for (const ask of [
      () => w.service.recreateFromOriginal(...at, {} as never),
      () => w.service.foreseeFromOriginal(...at, {} as never),
    ]) {
      await expect(ask()).rejects.toMatchObject({
        response: { code: 'STACK_INSTANCE_OPEN' },
      });
    }
    expect(w.instance).toMatchObject({ state: S.READY, generation: 1 });
    expect(w.instance.realData ?? null).toBeNull();
  });

  it.each([
    ['open addresses', open],
    ['the internet', { network: { mode: 'open' as const } }],
    ['a list', { network: listed('192.0.2.10/32') }],
  ])('or %s never go with a key of the original', async (_name, settings) => {
    const w = await executorWorld({
      answers: { api: { STRIPE_KEY: { use: 'source' } } },
    });
    w.instance.settings = settings as InstanceSettings;
    await w.executor.advance(INSTANCE);
    expect(w.instance.lastError).toContain('a key of the original');
    expect(w.spaces).toEqual([]);
    expect(w.released).toEqual([]);
  });

  it('with the network closed goes on with one', async () => {
    const w = await executorWorld({
      answers: { api: { STRIPE_KEY: { use: 'source' } } },
    });
    w.instance.settings = { network: { mode: 'closed' } };
    await w.executor.advance(INSTANCE);
    expect(w.spaces).toMatchObject([{ untrusted: true }]);
  });
});

describe('one that ran code nobody vouched for', () => {
  const made = async (settings: InstanceSettings | null) => {
    const w = await executorWorld({
      answers: { api: { STRIPE_KEY: { use: 'source' } } },
    });
    w.instance.settings = settings;
    await w.executor.advance(INSTANCE);
    return w;
  };

  it('has it on record that its space stays closed', async () => {
    const w = await made(null);
    expect(w.instance.origin).toEqual({
      via: 'dashboard',
      keptClosed: true,
      carriesKeys: true,
    });
    expect(networkNow(w.instance)).toEqual({ mode: 'closed' });
  });

  it('has only its key on record when its network was chosen, and nothing when nothing closes it', async () => {
    const chosen = await made({ network: { mode: 'closed' } });
    expect(chosen.instance.origin).toEqual({
      via: 'dashboard',
      carriesKeys: true,
    });
    const plain = await executorWorld();
    await plain.executor.advance(INSTANCE);
    expect(plain.instance.origin).toEqual({ via: 'dashboard' });
  });
});

describe('new commits that throw the data away', () => {
  const versions = (w: Awaited<ReturnType<typeof world>>) => [
    { component: 'api', from: 'artifact' as const, ref: w.digest('d') },
  ];
  const wantedOf = (w: Awaited<ReturnType<typeof world>>) =>
    (w.instance as unknown as { dataWanted: InstanceData }).dataWanted;

  it('go on over data in doubt, which nothing else does', async () => {
    const w = await world();
    await w.drive();
    w.instance.state = S.NEEDS_CHECK;
    const update = (more: object) =>
      w.service.update(USER, w.projectId, INSTANCE, versions(w), more);
    for (const more of [{}, { startsOver: false }]) {
      await expect(update(more)).rejects.toMatchObject({
        response: { code: 'STACK_INSTANCE_DATA_UNCERTAIN' },
      });
    }
    await update({ throwsAway: true });
    expect(w.instance).toMatchObject({ state: S.PREPARING, generation: 2 });
    expect(wantedOf(w)).toMatchObject({
      again: { generation: 2, from: 'empty' },
    });
    expect(await w.drive()).toBe(S.READY);
  });

  it('ask for new data of one that is ready too, and for room only of one that stopped', async () => {
    const w = await world();
    await w.drive();
    w.admission.room = false;
    await w.service.update(USER, w.projectId, INSTANCE, versions(w), {
      throwsAway: true,
    });
    expect(wantedOf(w)).toMatchObject({ again: { from: 'empty' } });
    w.instance.state = S.FAILED;
    await expect(
      w.service.update(USER, w.projectId, INSTANCE, versions(w), {
        throwsAway: true,
      }),
    ).rejects.toThrow('no room');
  });

  it('are not forgotten when another commit comes before they are done', async () => {
    const w = await world();
    await w.drive();
    const update = (more: object) =>
      w.service.update(USER, w.projectId, INSTANCE, versions(w), more);
    await update({ throwsAway: true });
    await update({});
    expect(await w.drive()).toBe(S.READY);
    const { data } = w.instance as unknown as { data: InstanceData };
    expect(data.renewed).toBeGreaterThanOrEqual(2);
  });

  it('never do with data of the original', async () => {
    const w = await world();
    await w.drive();
    w.instance.realData = { by: REQUESTER, generation: 1 } as never;
    await expect(
      w.service.update(USER, w.projectId, INSTANCE, versions(w), {
        throwsAway: true,
      }),
    ).rejects.toThrow('never throw it away');
    expect(w.instance.generation).toBe(1);
  });
});
