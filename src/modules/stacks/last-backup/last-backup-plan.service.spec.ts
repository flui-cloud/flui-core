jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ForbiddenException } from '@nestjs/common';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import { InstanceData, newData } from '../data/instance-data.core';
import { CannotGoOnError } from '../executor/executor-errors';
import { LastBackupPlanService } from './last-backup-plan.service';

const DAY = 86_400_000;
const env = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }));
const app = (id: string, more: object = {}) => ({
  id,
  name: id,
  componentName: id.replace('original-', ''),
  slug: id,
  kind: 'APPLICATION',
  stackInstanceId: id.startsWith('original-') ? null : 'i1',
  stackId: id.startsWith('original-') ? 'shop' : null,
  deletedAt: null as Date | null,
  createdAt: new Date(),
  labels: {},
  env: [] as object[],
  volumes: [] as object[],
  ...more,
});
const POSTGRES = {
  kind: 'DATABASE',
  imageRef: 'postgres:17',
  labels: { 'flui.cloud/db-engine': 'postgres' },
  env: env({ POSTGRES_PASSWORD: 'secret' }),
  volumes: [{ name: 'data', size: '1Gi' }],
};

function world() {
  const has = {
    noStorage: null as string | null,
    runs: true,
    away: false,
    reached: true,
    /** Who may not back the original up: by their sign-in, or as Flui finds them. */
    refuses: new Set<string>(),
    data: newData('empty') as InstanceData | null,
    snapshot: {
      version: 1,
      source: { name: 'Shop' },
      components: [
        { name: 'db', applicationId: 'original-db' },
        { name: 'web', applicationId: 'original-web' },
        { name: 'cache', applicationId: 'original-cache' },
      ],
    },
  };
  const applications = new MemoryRepository<any>([
    app('db', POSTGRES),
    app('web', { volumes: [{ name: 'files', size: '1Gi' }] }),
    app('cache', {
      kind: 'DATABASE',
      labels: { 'flui.cloud/db-engine': 'redis' },
    }),
    app('original-db', POSTGRES),
  ]);
  const cluster = {
    id: 'c1',
    status: 'ready',
    kubeconfigEncrypted: 'k',
    deletedAt: null as Date | null,
  };
  const instance = {
    id: 'i1',
    clusterId: 'c1',
    namespace: 'i-shop-x',
    state: S.READY,
    origin: { via: 'dashboard', carriesKeys: false } as object,
    settings: null as object | null,
    realData: null as object | null,
    asleep: null as object | null,
    dataWanted: null as object | null,
  };
  const service = new LastBackupPlanService(
    {
      dataOf: async () => has.data,
      sealedOf: async () => ({ snapshotSealed: JSON.stringify(has.snapshot) }),
    } as never,
    applications as never,
    new MemoryRepository([cluster]) as never,
    { can: async () => !has.refuses.has('user') } as never,
    {
      assertMayBackUp: async () => {
        if (has.refuses.has('later')) throw new ForbiddenException('no');
      },
    } as never,
    {
      whyNot: async () => has.noStorage && { reason: has.noStorage },
      planOf: async () => ({ destinationId: 'dest-1' }),
    } as never,
    { findById: async (id: string) => ({ id, name: 'Backups' }) } as never,
    {
      find: async () => {
        if (!has.reached) throw new CannotGoOnError('inside');
        return { host: 's3.example.test', port: 443 };
      },
    } as never,
    {
      listResourcesByLabel: async (_k: string, kind: string) => {
        if (has.away) throw new Error('ETIMEDOUT');
        if (!has.runs || kind !== 'Pod') return [];
        const containers = [{ name: 'db', image: 'postgres:17' }];
        return [{ status: { phase: 'Running' }, spec: { containers } }];
      },
    } as never,
    { decrypt: (sealed: string) => sealed } as never,
  );
  const plan = (whose: object = { by: 'ann', user: { userId: 'ann' } }) =>
    service.plan(instance as never, whose as never);
  return { has, applications, cluster, instance, service, plan };
}
type World = ReturnType<typeof world>;

it('says what it holds, where it goes, what is not kept and until when', async () => {
  const w = world();
  const plan = await w.plan();
  expect(plan).toMatchObject({
    whyNot: null,
    stack: 'Shop',
    of: [
      {
        applicationId: 'db',
        name: 'db',
        engine: 'postgres-dump',
        sourceId: 'original-db',
        destinationId: 'dest-1',
        destination: 'Backups',
      },
    ],
  });
  const lost = plan.notKept.join('\n');
  expect(lost).toMatch(/"web"/);
  expect(lost).toMatch(/"cache"/);
  expect(lost).toMatch(/30 days/);
  expect(plan.keptUntil.getTime()).toBeGreaterThan(Date.now() + 29.9 * DAY);
});

it.each<[string, string, (w: World) => void, RegExp]>([
  [
    'unwanted',
    'code of a fork',
    (w) => (w.instance.origin = { pullRequest: { number: 1, fork: true } }),
    /another repository/,
  ],
  [
    'unwanted',
    'data of people',
    (w) => (w.instance.realData = { generation: 1 }),
    /not anonymized/,
  ],
  [
    'unwanted',
    'a key of the original, though its data is gone',
    (w) => (w.instance.realData = { generation: 0, carriesKeys: true }),
    /key of the original/,
  ],
  [
    'unwanted',
    'a key of the original, and never any data',
    (w) => (w.instance.origin = { via: 'cli', carriesKeys: true }),
    /key of the original/,
  ],
  [
    'other',
    'that Flui cannot tell whether it has a key, as its space was closed',
    (w) => (w.instance.origin = { via: 'cli', keptClosed: true }),
    /cannot tell/,
  ],
  [
    'other',
    'the same, as its network was chosen',
    (w) => {
      w.instance.origin = { via: 'cli' };
      w.instance.settings = { network: { mode: 'closed' } };
    },
    /cannot tell/,
  ],
  [
    'unwanted',
    'no database it could keep',
    (w) => w.applications.rows.splice(0, 1),
    /no PostgreSQL or MariaDB/,
  ],
  [
    'unwanted',
    'that it never became ready',
    (w) => (w.has.data = { ...newData('empty'), neverReady: true } as never),
    /never became ready/,
  ],
  [
    'asleep',
    'that it sleeps',
    (w) => {
      w.instance.state = S.ASLEEP;
      w.instance.asleep = { since: '' };
    },
    /is asleep.*Wake it first/s,
  ],
  [
    'other',
    'that its data was being replaced',
    (w) => {
      w.instance.state = S.FAILED;
      w.has.data = {
        ...newData('empty'),
        neverReady: false,
        begun: true,
      } as never;
    },
    /was being replaced/,
  ],
  [
    'busy',
    'that it is being made',
    (w) => (w.instance.state = S.PREPARING),
    /ready or has stopped/,
  ],
  [
    'busy',
    'that its cluster does not answer',
    (w) => (w.has.away = true),
    /does not answer now/,
  ],
  [
    'busy',
    'a storage out of reach',
    (w) => (w.has.reached = false),
    /answers only inside the cluster/,
  ],
  [
    'other',
    'that it is being removed already',
    (w) => (w.instance.state = S.REMOVING),
    /being removed already/,
  ],
  [
    'other',
    'a database that does not run',
    (w) => (w.has.runs = false),
    /not running/,
  ],
  [
    'other',
    'no storage',
    (w) => (w.has.noStorage = 'Turn its backups on.'),
    /"db" has none\. Turn its backups on/,
  ],
  [
    'other',
    'that the original is gone',
    (w) => (w.applications.rows.at(-1).deletedAt = new Date()),
    /made after no database/,
  ],
  [
    'other',
    'that who asks may not',
    (w) => w.has.refuses.add('user'),
    /You are not allowed to back up/,
  ],
  [
    'other',
    'that they may not any more when it is made',
    (w) => w.has.refuses.add('later'),
    /not allowed to back up/,
  ],
  [
    'other',
    'that its cluster is gone',
    (w) => (w.cluster.deletedAt = new Date()),
    /no longer exists/,
  ],
])('is %s: says %s', async (kind, _, change, why) => {
  const w = world();
  change(w);
  expect((await w.plan()).whyNot).toEqual({
    kind,
    reason: expect.stringMatching(why),
  });
});

it.each<[string, (w: World) => void, RegExp]>([
  [
    'Flui cannot tell whether it has a key',
    (w) => (w.instance.origin = { via: 'cli', keptClosed: true }),
    /cannot tell/,
  ],
  [
    'its data was being replaced',
    (w) =>
      (w.has.data = {
        ...newData('empty'),
        neverReady: false,
        begun: true,
      } as never),
    /was being replaced/,
  ],
])(
  'does not say to wake one that would be refused awake too, as %s',
  async (_, change, why) => {
    for (const state of [S.ASLEEP, S.PREPARING]) {
      const w = world();
      Object.assign(w.instance, { state, asleep: { since: '' } });
      change(w);
      expect((await w.plan()).whyNot).toEqual({
        kind: 'other',
        reason: expect.stringMatching(why),
      });
    }
  },
);

it('names whoever set the previews up when Flui asks in their name', async () => {
  const w = world();
  w.has.refuses.add('later');
  expect((await w.plan({ by: 'ann' })).whyNot.reason).toMatch(
    /^Whoever saved the settings of the previews is not allowed/,
  );
});

it('says of a stack what would keep its instances from being backed up', async () => {
  const w = world();
  const whyNot = () => w.service.whyNotOf('shop', { by: 'ann' });
  expect(await whyNot()).toBeNull();
  w.has.noStorage = 'Turn its backups on.';
  expect(await whyNot()).toMatch(/Turn its backups on/);
  w.applications.rows.pop();
  expect(await whyNot()).toMatch(/no PostgreSQL or MariaDB/);
});
