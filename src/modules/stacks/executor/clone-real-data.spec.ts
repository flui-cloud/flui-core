/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import type { RealDataAsk } from '../data/real/real-data-check.service';
import type { CloneStackDto } from '../dto/stack-clone.dto';
import {
  ALICE,
  ANSWERED,
  CloneWorld,
  OTHER_PROJECT,
  cloneWorld,
} from '../testing/clone-world';
import { SECRETS, STACK_ID } from '../testing/stack-copy-world';

const ANONYMIZE = `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
init:
  - name: anonymize
    sql: {service: db, file: db/anonymize.sql}
    on: [restored]
    anonymizes: true
    verify: {sql: "select count(*) from users where email like '%@acme.com'", expect: "0"}
  - name: migrate
    run: npm run migrate
    on: [empty, update, restored]
`;
const LEAK = 'DETAIL: Key (email)=(ada@example.org) already exists.';
const ASK: RealDataAsk = { confirm: 'Shop', withoutAnonymization: true };
const CODE = /^release (api|umami-umami)$/;

let w: CloneWorld;
const world = () => {
  w = cloneWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': ANONYMIZE,
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
  for (const app of w.tables.apps) w.cluster.volumeOf(app);
  w.cluster.happened.length = 0;
  w.cluster.made.length = 0;
};
const ask = (more: Partial<CloneStackDto> = {}, said = ASK) =>
  w.service.create(
    ALICE,
    w.projectId,
    STACK_ID,
    { name: 'Shop two', ...ANSWERED, ...more },
    said,
  );
const again = (said: RealDataAsk = ASK) =>
  w.service.copyDataAgain(ALICE, w.projectId, w.cloneRow().id, said);
const now = () =>
  w.service.progress(ALICE, w.cloneRow().projectId, w.cloneRow().id);
const did = () => w.cluster.happened;
const cloning = () => w.cloneRow().cloning;
const until = async (seen: () => boolean) => {
  for (let i = 0; !seen(); i++) {
    if (i > 60) throw new Error(`It never came: ${did().join(', ')}`);
    await w.executor.advance(w.cloneRow().id);
    if (!seen()) w.settleReleases();
  }
};
const originals = () =>
  [...w.cluster.objects.values()].filter((o) => {
    const app = o.metadata.labels?.['flui-app-id'];
    return w.tables.apps.some((a) => a.id === app && a.stackId === STACK_ID);
  });
/** What was made on the cluster for the copy, and is there. */
const left = () => {
  const was = new Set(originals());
  return [...w.cluster.objects.values()]
    .filter((o) => !was.has(o))
    .map((o) => `${o.kind}/${o.metadata.name}`);
};
const policies = () => left().filter((o) => o.startsWith('NetworkPolicy/'));
const rowsOfOriginal = () =>
  JSON.stringify([
    w.tables.apps.filter((a) => a.stackId === STACK_ID),
    w.tables.installs.filter((i) => i.stackId === STACK_ID),
  ]);

beforeEach(world);

describe('a permanent copy with the data of the original', () => {
  it('starts no code before the data is copied, prepared and checked', async () => {
    const before = rowsOfOriginal();
    await ask();
    await w.drive();
    const at = (what: string) => did().indexOf(what);
    expect(did().filter((d) => d.startsWith('copy'))).toHaveLength(2);
    expect(did()[0]).toBe('fence');
    expect(at('step db/anonymize.sql')).toBeGreaterThan(
      did().lastIndexOf('no way in'),
    );
    expect(at('step npm run migrate')).toBeGreaterThan(
      at('step db/anonymize.sql'),
    );
    const code = did().filter((d) => CODE.test(d));
    expect(code).toHaveLength(2);
    for (const release of code) {
      expect(at(release)).toBeGreaterThan(at('step npm run migrate'));
      expect(at(release)).toBeGreaterThan(at('no fence'));
    }
    expect(
      did()
        .slice(at('no fence'))
        .filter((d) => d === 'fence'),
    ).toEqual([]);
    expect(cloning()).toBeNull();
    expect(policies()).toEqual([]);
    expect(w.cloneOps().map((o) => o.status)).toEqual(['COMPLETED']);
    expect(rowsOfOriginal()).toBe(before);
    expect(originals()).toHaveLength(2);
    expect(did().filter((d) => d.startsWith('drop'))).toEqual([]);
  });

  it('still says who has to be given a password once it is done, and only to whoever may read its data', async () => {
    w.cluster.said.log = 'FLUI_COPY_NO_PASSWORD="app"';
    await ask();
    await w.drive();
    expect(cloning()).toBeNull();
    const told = async () => (await now()).steps.map((s) => s.log ?? '').join();
    expect(await told()).toContain('set one for "app" before');
    w.refuses.add('data:access');
    expect(await told()).not.toContain('app');
  });

  it('says what it holds for as long as it exists, and keeps what was written before closed', async () => {
    await ask();
    await w.drive();
    expect(w.cloneRow().copiedData).toEqual({
      from: 'Shop',
      at: expect.any(String),
      notAnonymized: true,
      reachesOriginal: true,
      setUp: ['postgres', 'umami-db'].map((label) =>
        expect.objectContaining({ kind: 'copy', state: 'done', label }),
      ),
    });
    for (const app of w.own()) expect(app.linesFrom).toBeInstanceOf(Date);
    const original = w.tables.apps.filter((a) => a.stackId === STACK_ID);
    expect(original.some((a) => a.linesFrom)).toBe(false);
  });

  it('closes its databases and its steps to the rest of the project meanwhile', async () => {
    await ask();
    await until(() => did().some((d) => d.startsWith('step')));
    const own = w.own().map((a) => a.id);
    const stores = ['postgres', 'umami-db'].map((name) => w.appOf(name).id);
    const rules = w.cluster.made.filter((o) => o.kind === 'NetworkPolicy');
    const rule = (name: string) =>
      rules.find((r) => r.metadata.name.startsWith(name)).spec;
    const steps = { 'flui.cloud/clone-data': w.cloneRow().id };
    const of = (key: string, values: string[]) => ({
      key,
      operator: 'In',
      values,
    });
    const poolers = {
      podSelector: { matchExpressions: [of('flui.cloud/pooler-of', stores)] },
    };
    const parts = {
      podSelector: { matchExpressions: [of('flui-app-id', own)] },
    };
    // No code of the copy among them, and not what a schedule of a database runs.
    const into = {
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [
            {
              podSelector: {
                matchExpressions: [
                  of('flui-app-id', stores),
                  { key: 'flui.cloud/resource', operator: 'DoesNotExist' },
                ],
              },
            },
            poolers,
            { podSelector: { matchLabels: steps } },
          ],
        },
      ],
    };
    expect(rule('flui-copied-data')).toEqual({ ...parts, ...into });
    expect(rule('flui-copy-poolers')).toEqual({ ...poolers, ...into });
    const { egress } = rule('flui-copy-steps');
    expect(egress.at(-1)).toEqual({ to: [parts, poolers] });
    expect(JSON.stringify(egress)).not.toContain('ipBlock');
    // Written again as for a release, with the rule of the project that leaves them out.
    expect(w.spaces).toContainEqual([
      'p-shop',
      { 'flui.cloud/tier': 'user', 'flui.cloud/project': w.projectId },
    ]);
    const job = (kind: string) =>
      w.cluster.made.find(
        (o) => o.kind === 'Job' && o.metadata.name.startsWith(`flui-${kind}-`),
      ).spec.template.metadata.labels;
    expect(job('step')).toMatchObject(steps);
    // Its rules reach a new pod about a second late.
    for (const { metadata, spec } of w.cluster.made) {
      if (!/^flui-(step|verify)-/.test(metadata.name) || !spec) continue;
      expect(spec.template.spec.initContainers).toMatchObject([
        { name: 'flui-wait-for-isolation' },
      ]);
    }
    // It reads the original, which its steps may not reach.
    expect(job('copy')).not.toHaveProperty(['flui.cloud/clone-data']);
  });

  it('leaves the jobs of others in the same space alone', async () => {
    const other = (kind: string) => ({
      kind,
      metadata: {
        name: 'flui-step-0ther',
        namespace: 'p-shop',
        labels: { [DATA_JOB_LABEL]: '0ther' },
      },
      status: { conditions: [{ type: 'Complete', status: 'True' }] },
    });
    for (const kind of ['Job', 'Secret']) {
      w.cluster.objects.set(`${kind}/flui-step-0ther`, other(kind));
    }
    await ask();
    await w.drive();
    expect(cloning()).toBeNull();
    expect(left().filter((o) => /^(Job|Secret)\/flui-/.test(o))).toEqual([
      'Job/flui-step-0ther',
      'Secret/flui-step-0ther',
    ]);
  });

  it('takes no password of the original along, and writes only to its own database', async () => {
    await ask();
    await w.drive();
    const steps = w.cluster.made.filter((o) =>
      /^flui-(step|verify)-/.test(o.metadata.name),
    );
    for (const secret of [SECRETS.dbPassword, SECRETS.umamiDb]) {
      const inside = JSON.stringify([steps, w.own(), w.cloneRow()]);
      expect(inside).not.toContain(secret);
      expect(inside).not.toContain(Buffer.from(secret).toString('base64'));
    }
    const targets = w.cluster.made
      .filter((o) => o.kind === 'Job' && o.metadata.name.includes('-copy-'))
      .map((o) => JSON.stringify(o.spec.template.spec.containers[0].env));
    const files = w.cluster.made
      .filter((o) => o.kind === 'Secret' && o.metadata.name.includes('-copy-'))
      .flatMap((o) => Object.values(o.data as Record<string, string>))
      .map((v) => Buffer.from(v, 'base64').toString());
    const told = [...targets, ...files].join('\n');
    for (const app of w.own().filter((a) => a.volumes?.length)) {
      expect(told).toContain(`${app.slug}-svc.p-shop.svc.cluster.local`);
    }
    for (const app of w.tables.apps.filter((a) => a.stackId === STACK_ID)) {
      expect(told).not.toContain(`${app.slug}-svc.p-shop`);
    }
  });

  it('goes to another project of the cluster, in which nothing was released yet', async () => {
    await ask({ projectId: OTHER_PROJECT });
    // As for an application that stays, not for a temporary one.
    expect(w.dataAccess.into).toEqual({
      projectId: OTHER_PROJECT,
      clusterId: 'c1',
    });
    await w.drive();
    expect(cloning()).toBeNull();
    expect(w.asking.to).toEqual({ projectId: OTHER_PROJECT, clusterId: 'c1' });
    const steps = w.cluster.made.filter((o) =>
      /^flui-(step|verify)-/.test(o.metadata.name),
    );
    expect(new Set(steps.map((o) => o.metadata.namespace))).toEqual(
      new Set(['p-staging']),
    );
  });

  it('goes on once the original is deleted', async () => {
    await ask();
    await until(() => did().includes('no fence'));
    const gone = w.tables.apps.filter((a) => a.stackId === STACK_ID);
    for (const app of gone) app.deletedAt = new Date();
    await w.drive();
    expect(cloning()).toBeNull();
    expect(w.own().every((a) => (a.status as string) === 'running')).toBe(true);
  });

  it('can be cut short at any point and ends the same', async () => {
    for (let dieAt = 1; ; dieAt++) {
      world();
      const { stackId } = await ask();
      w.life.dieAt = w.life.calls + dieAt;
      for (let i = 0; i < 80 && !w.life.dead; i++) {
        const next = await w.executor.advance(stackId).catch(() => 0);
        if (next === null && !w.life.dead) break;
        w.settleReleases();
      }
      const died = w.life.dead;
      w.revive();
      if (cloning()) await w.drive(80);
      await w.queue.round();
      expect([dieAt, cloning()]).toEqual([dieAt, null]);
      expect([dieAt, policies()]).toEqual([dieAt, []]);
      const first = did().findIndex((d) => CODE.test(d));
      expect([dieAt, first > did().indexOf('step npm run migrate')]).toEqual([
        dieAt,
        true,
      ]);
      expect([dieAt, [...w.released].sort()]).toEqual([
        dieAt,
        ['api', 'postgres', 'umami-db', 'umami-umami'],
      ]);
      expect(originals()).toHaveLength(2);
      if (!died) {
        expect(dieAt).toBeGreaterThan(50);
        break;
      }
    }
  }, 120_000);
});

describe('data of the original that cannot be made ready in a permanent copy', () => {
  const nothingLeft = () => {
    expect(left()).toEqual([]);
    expect(did().filter((d) => CODE.test(d))).toEqual([]);
    expect(originals()).toHaveLength(2);
    expect(did().filter((d) => /^stop /.test(d)).length).toBeGreaterThan(0);
  };

  it.each([
    ['the step', 'UPDATE users', /anonymize.*did not succeed/],
    ['its check', "like '%@acme.com'", /anonymize.*check did not pass/],
    ['the copy', 'pg_restore', /data of the original was not copied/],
  ])('goes when %s fails, and is asked for again', async (_w, fails, says) => {
    w.cluster.said.log = LEAK;
    w.cluster.fails.set(fails, { exitCode: 1 });
    const { stackId } = await ask();
    await w.drive();
    const { state, error } = cloning();
    expect(state).toBe('failed');
    expect(error).toMatch(says);
    expect(error).toContain('Try again to copy the data once more');
    expect(error).not.toContain('temporary instance');
    expect(
      JSON.stringify([w.cloneRow(), w.cloneOps(), await now()]),
    ).not.toContain('ada@');
    nothingLeft();
    expect(await now()).toMatchObject({
      state: 'failed',
      copiesDataAgain: true,
      reachesOriginal: true,
      realData: { state: 'cleared', databases: [] },
    });
    const next = await w.service.planDataAgain(ALICE, w.projectId, stackId, {});
    // Nothing is in it any more.
    expect(next.noted.map((n) => n.code)).not.toContain('data_replaced');

    await expect(
      w.service.retry(ALICE, w.projectId, stackId),
    ).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_REAL_DATA_REMOVED' },
    });
    await expect(again({ withoutAnonymization: true })).rejects.toThrow(
      'Type the name of the stack it comes from, Shop',
    );
    await expect(again({ confirm: 'Shop' })).rejects.toThrow();
    expect(cloning().state).toBe('failed');

    w.cluster.fails.clear();
    w.cluster.happened.length = 0;
    expect(
      await w.service.planDataAgain(ALICE, w.projectId, stackId, {}),
    ).toMatchObject({
      confirm: 'Shop',
      refused: [],
      notAnonymized: ['umami-db'],
      databases: [{ tables: expect.any(Number) }, {}],
    });
    expect(did()).toEqual([]);
    await again();
    await w.drive();
    expect(cloning()).toBeNull();
    expect(did()[0]).toBe('fence');
    expect(did().filter((d) => d.startsWith('copy'))).toHaveLength(2);
    expect(did().indexOf('step npm run migrate')).toBeLessThan(
      did().findIndex((d) => CODE.test(d)),
    );
  });

  it('goes when whoever asked loses the right between one database and the next', async () => {
    await ask();
    await until(() => did().some((d) => d.startsWith('copy')));
    w.settleReleases();
    w.dataAccess.refuses.add('data:copy');
    await w.drive();
    expect(cloning()).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('You may not copy its data'),
    });
    nothingLeft();
    await expect(again()).rejects.toThrow('You may not copy its data');
  });

  it('is not copied at all from an original that was stopped or deleted meanwhile', async () => {
    await ask();
    for (const app of w.tables.apps) {
      if (app.stackId === STACK_ID) w.cluster.original.down.add(app.id);
    }
    await w.drive();
    expect(cloning()).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('is not running'),
    });
    expect(did().filter((d) => CODE.test(d))).toEqual([]);
    expect(policies()).toEqual([]);

    for (const app of w.tables.apps) {
      if (app.stackId === STACK_ID) app.deletedAt = new Date();
    }
    await expect(again()).rejects.toMatchObject({
      response: { code: expect.any(String) },
    });
  });

  it('is given up with the copy, wherever it was', async () => {
    for (const at of ['fence', 'release postgres', 'copy', 'step']) {
      world();
      const { stackId } = await ask();
      await until(() => did().some((d) => d.startsWith(at)));
      await w.service.abandon(ALICE, w.projectId, stackId);
      w.revive();
      for (let i = 0; w.cloneRow().cloning; i++) {
        if (i > 20) throw new Error(`Still there after ${at}`);
        await w.executor.advance(stackId);
        w.settleReleases();
      }
      expect([at, w.cloneRow().deletedAt]).toEqual([at, expect.any(Date)]);
      expect([at, w.own()]).toEqual([at, []]);
      expect([at, left().filter((o) => !/^Persistent/.test(o))]).toEqual([
        at,
        [],
      ]);
      expect(originals()).toHaveLength(2);
    }
  });

  it('is given up once its cluster was deleted, and waits for one that only does not answer', async () => {
    const failed = async () => {
      world();
      const { stackId } = await ask();
      await until(() => did().some((d) => d.startsWith('step')));
      w.cluster.fails.set('npm run migrate', { exitCode: 1 });
      await w.drive();
      expect(cloning()).toMatchObject({ state: 'failed' });
      const [cluster] = w.tables.clusters as unknown as Record<
        string,
        unknown
      >[];
      cluster.kubeconfigEncrypted = null;
      await w.service.abandon(ALICE, w.projectId, stackId);
      return { stackId, cluster };
    };
    const { stackId, cluster } = await failed();
    for (const status of ['stopped', 'error', 'deleting', 'deletion_failed']) {
      cluster.status = status;
      await w.executor.advance(stackId);
      expect([status, cloning()]).toEqual([
        status,
        expect.objectContaining({ state: 'leaving' }),
      ]);
    }
    for (const status of ['deleted', 'lost']) {
      const { stackId: id, cluster: row } = await failed();
      row.status = status;
      for (let i = 0; i < 4 && cloning(); i++) await w.executor.advance(id);
      expect([status, w.cloneRow().deletedAt]).toEqual([
        status,
        expect.any(Date),
      ]);
      expect(w.own()).toEqual([]);
    }
  });

  it('opens to its project with the next try when that failed as it stopped', async () => {
    await ask();
    await until(() => did().some((d) => d.startsWith('step')));
    const { fence } = w.executor as unknown as {
      fence: { open: () => Promise<void> };
    };
    const open = fence.open.bind(fence);
    fence.open = async () => {
      throw new Error('connect ETIMEDOUT');
    };
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await w.drive();
    const rules = () => left().filter((o) => o.startsWith('NetworkPolicy/'));
    expect(cloning()).toMatchObject({ state: 'failed' });
    expect(rules()).toHaveLength(3);

    fence.open = open;
    w.cluster.fails.clear();
    await again();
    await w.drive();
    expect(cloning()).toBeNull();
    expect(rules()).toEqual([]);
  });

  it('does not stay in applications whose stack is taken apart', async () => {
    const { stackId } = await ask();
    await until(() => did().some((d) => d.startsWith('step')));
    const row = w.cloneRow();
    Object.assign(row.cloning, { state: 'failed' });
    Object.assign(row.cloning.data.real, { state: 'clearing' });
    await expect(w.membership.dissolve(stackId, w.projectId)).rejects.toThrow(
      'may still hold data of the original',
    );
  });
});

describe('asking for a permanent copy with data', () => {
  const nothingMade = () => {
    expect(w.cloneRow()).toBeUndefined();
    expect(w.jobs).toEqual([]);
    expect(did()).toEqual([]);
  };

  it.each([
    ['without the name of the original', { withoutAnonymization: true }],
    ['with another name', { ...ASK, confirm: 'Shop two' }],
    ['without a word about what is not anonymized', { confirm: 'Shop' }],
  ])('is refused %s', async (_what, said) => {
    await expect(ask({}, said)).rejects.toThrow();
    nothingMade();
  });

  it('is refused to who may not copy the data, and to a key limited to temporary instances', async () => {
    w.dataAccess.refuses.add('data:copy');
    await expect(ask()).rejects.toThrow('You may not copy its data');
    w.dataAccess.refuses.clear();
    w.connections.push({ ...w.connections[0], userId: 'service:ci' });
    for (const [who, says] of [
      [{ ...ALICE, temporaryInstancesOnly: true }, 'limited to temporary'],
      [{ ...ALICE, userId: 'service:ci' }, 'only given to a person'],
    ] as const) {
      const input = { name: 'Shop two', ...ANSWERED };
      await expect(
        w.service.create(who, w.projectId, STACK_ID, input, ASK),
      ).rejects.toThrow(says);
      await expect(
        w.service.planWithData(who, w.projectId, STACK_ID, input),
      ).rejects.toThrow(says);
    }
    nothingMade();
  });

  it('says in the plan that nothing keeps the copy apart, and what it may do with the data', async () => {
    const plan = await w.service.planWithData(ALICE, w.projectId, STACK_ID, {
      name: 'Shop two',
      ...ANSWERED,
    });
    expect(plan).toMatchObject({
      possible: true,
      closedNetwork: false,
      reachesOriginal: true,
      realData: { confirm: 'Shop', notAnonymized: ['umami-db'], refused: [] },
    });
    expect(
      [...plan.noted, ...plan.realData.noted].map((n) => n.code),
    ).not.toContain('data_replaced');
    const notes = [...plan.notes, ...plan.realData.notes].join('\n');
    expect(notes).toContain('nothing separates their networks');
    expect(notes).toContain('it can send email, take payments');
    expect(notes).toContain(
      'are for such services: STRIPE_KEY of "api" (payments).',
    );
    expect(notes).toContain('Nobody can release, start or open anything in it');
    expect(notes).not.toContain('apart over IPv6');
    expect(notes).toContain('are copied switched off');
    expect(notes).toContain(
      'those on `empty`, sample data included, where the data they work on starts empty, and those on `restored` everywhere else',
    );
    expect(notes).not.toMatch(/temporary instance|neither the internet/);
    nothingMade();
  });

  it('is made on servers that may not keep applications apart, and the plan says it', async () => {
    w.servers.apart = false;
    const plan = await w.service.planWithData(ALICE, w.projectId, STACK_ID, {
      name: 'Shop two',
      ...ANSWERED,
    });
    expect(plan.possible).toBe(true);
    expect(plan.realData.notes).toContainEqual(
      expect.stringMatching(/not confirmed .* apart over IPv6/),
    );
    await ask();
    await w.drive();
    expect(cloning()).toBeNull();
  });

  it('is refused on another cluster when there is no backup of it', async () => {
    const plan = await w.service.planWithData(ALICE, w.projectId, STACK_ID, {
      name: 'Shop two',
      ...ANSWERED,
      clusterId: 'c2',
    });
    expect(plan.possible).toBe(false);
    expect(plan.realData.refused[0].reason).toContain('There is no backup');
    await expect(ask({ clusterId: 'c2' })).rejects.toThrow();
    nothingMade();
  });

  it('leaves a copy without data as it was', async () => {
    await w.clone();
    await w.drive();
    expect(did().every((d) => d.startsWith('release'))).toBe(true);
    expect(w.cloneRow().copiedData).toBeNull();
    expect(w.own().some((a) => a.linesFrom)).toBe(false);
  });
});

describe('one whose database does not stop when its data has to go', () => {
  afterEach(() => jest.useRealTimers());

  it('says that it may still be there, and goes on from there when asked again', async () => {
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    const drive = async () => {
      const from = Date.now();
      for (let i = 0; i < 600; i++) {
        const wait = await w.executor.advance(w.cloneRow().id);
        if (wait === null) return (Date.now() - from) / 60_000;
        jest.setSystemTime(Date.now() + wait);
        w.settleReleases();
      }
      throw new Error('It never ended');
    };
    const mine = () =>
      w.tables.apps.filter((a) =>
        (cloning()?.applicationIds ?? []).includes(a.id),
      );
    w.cluster.fails.set('UPDATE users', { exitCode: 1 });
    await ask();
    await until(() => did().includes('step db/anonymize.sql'));
    const db = mine().find((a) => a.componentName === 'postgres');
    const pod = {
      metadata: { name: 'lost-1', deletionTimestamp: '2026-01-01' },
      spec: { nodeName: 'worker-2' },
      status: { phase: 'Running' },
    };
    w.cluster.staying.set(db.id, [pod]);
    const took = await drive();
    expect(took).toBeGreaterThanOrEqual(20);
    expect(took).toBeLessThan(23);
    expect(cloning().data.real.state).toBe('clearing');
    expect((await now()).error).toMatch(
      /"lost-1" is still closing on the server "worker-2".*may still be in this copy/,
    );
    expect(did().filter((d) => d.startsWith('drop'))).toEqual([]);

    w.cluster.staying.clear();
    w.pods.clear();
    w.cluster.fails.clear();
    await again();
    await drive();
    expect(cloning()).toBeNull();
  });
});
