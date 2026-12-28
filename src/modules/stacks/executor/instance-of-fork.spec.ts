jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import type { NewStackInstance } from '../repositories/stack-instances.repository';
import { REQUESTER, executorWorld } from '../testing/executor-world';
import { SECRETS, STACK_ID, unseal } from '../testing/stack-copy-world';

const USER = { userId: REQUESTER } as never;
const COMMIT = 'd'.repeat(40);
const IMAGE = {
  ref: `registry.example.test/apps/x-previews:fork-9-${COMMIT}@sha256:${'e'.repeat(64)}`,
  digest: `sha256:${'e'.repeat(64)}`,
};
const VERSION = {
  component: 'api',
  from: 'pull_request' as const,
  ref: '9',
  commit: COMMIT,
  image: IMAGE,
};
const ORIGIN = {
  via: 'pull_request' as const,
  pullRequest: { repository: 'acme/shop', number: 9, fork: true as const },
};

async function world() {
  const w = await executorWorld();
  let asked: NewStackInstance;
  Object.assign(w.admission, {
    request: async (input: NewStackInstance) => {
      asked = input;
      return { instance: w.instance, created: true };
    },
  });
  const create = async (over: object = {}) => {
    await w.service.create(USER, {
      projectId: w.instance.projectId,
      stackId: STACK_ID,
      clusterId: 'c1',
      origin: ORIGIN,
      versions: [VERSION],
      fork: { declared: { api: {} } },
      ...over,
    });
    return {
      sealed: unseal(asked.snapshotSealed),
      snapshot: w.copies.unseal(asked.snapshotSealed),
      answers: JSON.parse(
        asked.answersSealed ? unseal(asked.answersSealed) : '{}',
      ),
    };
  };
  return { ...w, create };
}

describe('an instance that runs code of another repository', () => {
  it('is recorded without a single value the stack was given', async () => {
    const w = await world();
    const { sealed, snapshot, answers } = await w.create();

    for (const value of [
      ...Object.values(SECRETS),
      'https://partner.example.net',
      'stats: http',
      'curl http',
    ]) {
      expect(sealed).not.toContain(value);
    }
    const api = snapshot.components.find((c) => c.label === 'api');
    const held = api.variables.filter((v) => v.original?.why === 'fork');
    expect(held.map((v) => v.name).sort()).toEqual([
      'LOG_LEVEL',
      'MAIL_HOST',
      'PARTNER_URL',
    ]);
    expect(held.every((v) => v.text === undefined && !v.asIs)).toBe(true);
    expect(api).toMatchObject({ jobs: [], outside: [] });
    expect(snapshot.shared).toEqual([]);
    expect(
      snapshot.components.some((c) => c.variables.some((v) => v.asIs)),
    ).toBe(false);
    expect(answers).toEqual({});
  });

  it('is started and looked after as its own flui.yaml says, or not at all', async () => {
    const w = await world();
    Object.assign(w.api, {
      startCommand: 'node server.js --license 12345',
      healthProbe: { type: 'http', httpPath: '/health?key=12345' },
      labels: { team: '12345', 'flui.cloud/db-engine': 'none' },
    });
    const own = async (fork: object) =>
      (await w.create({ fork })).snapshot.components.find(
        (c) => c.label === 'api',
      ).configuration;
    expect(await own({ declared: { api: {} } })).toMatchObject({
      startCommand: null,
      command: null,
      healthProbe: { type: 'none' },
      labels: { 'flui.cloud/db-engine': 'none' },
    });
    expect((await w.create()).sealed).not.toContain('12345');
    const theirs = {
      startCommand: 'node theirs.js',
      healthProbe: { type: 'http', httpPath: '/ok' },
    };
    expect(
      await own({ declared: { api: {} }, runs: { api: theirs } }),
    ).toMatchObject(theirs);
  });

  it('is told apart in the plan, which says what it goes without', async () => {
    const w = await world();
    const { remap, left } = await w.copies.foresee(USER, 'p', STACK_ID, {
      destination: {
        kind: 'instance',
        code: '000000',
        namespace: 'i-shop-000000',
        clusterId: 'c1',
        projectId: w.instance.projectId,
      },
      versions: [VERSION],
      fork: { declared: { api: {} } },
    });
    expect(remap.refused).toEqual([]);
    expect(remap.copiedAsIs).toEqual([]);
    expect(remap.shared).toEqual([]);
    expect(remap.needed).toContainEqual({
      component: 'api',
      variable: 'LOG_LEVEL',
      why: 'fork',
    });
    expect(left).toEqual([
      'scheduled job nightly of "api"',
      'configuration file /etc/shop/routes.yaml of "api"',
      'start command of "api"',
    ]);
  });

  it('takes what the pull request itself declares, only where nothing else gives a value', async () => {
    const w = await world();
    const { answers } = await w.create({
      fork: {
        declared: {
          api: {
            LOG_LEVEL: 'debug',
            FEATURE: 'on',
            PARTNER_URL: 'from-the-file',
            SESSION_SECRET: 'theirs',
            DATABASE_URL: 'postgres://theirs',
            TEMPLATE: '{{ service.url }}',
          },
        },
      },
      answers: {
        api: {
          PARTNER_URL: { use: 'value', value: 'for-previews', adds: true },
          STRIPE_KEY: { use: 'source' },
        },
      },
    });
    const value = (v: string) => ({ use: 'value', value: v, adds: true });
    expect(answers).toEqual({
      api: {
        LOG_LEVEL: value('debug'),
        FEATURE: value('on'),
        PARTNER_URL: value('for-previews'),
      },
    });
  });

  it('is refused when a part of it would run what the stack runs', async () => {
    const w = await world();
    await expect(
      w.create({ fork: { declared: {} }, versions: [] }),
    ).rejects.toMatchObject({
      response: { code: 'STACK_COPY_REFUSED' },
    });
  });

  it('is refused when something in it needs what the stack shares', async () => {
    const w = await world();
    w.tables.apps.find((a) => a.componentName === 'umami-umami').startCommand =
      'node server.js --mail mailhog-m1n2b3-svc:1025';
    await expect(w.create()).rejects.toThrow(/mail/);
  });

  it('only ever takes commits of its own pull request', async () => {
    const w = await world();
    w.instance.origin = ORIGIN;
    const ask = (over: object) =>
      w.service.update(USER, w.instance.projectId, w.instance.id, [
        { ...VERSION, ...over } as never,
      ]);
    for (const over of [
      { from: 'branch', ref: 'main' },
      { from: 'commit', ref: COMMIT },
      { from: 'artifact', ref: IMAGE.digest },
      { ref: '10' },
      { image: undefined },
    ]) {
      await expect(ask(over)).rejects.toMatchObject({
        response: { code: 'STACK_INSTANCE_OF_FORK' },
      });
    }
    await expect(ask({})).resolves.toBeDefined();
  });
});
