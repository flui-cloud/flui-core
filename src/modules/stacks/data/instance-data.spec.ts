/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { OperationStep } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { holesIn } from '../core/copy-remap.core';
import { StackInstanceState as S } from '../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../testing/executor-world';
import { InstanceData, newData } from './instance-data.core';

const USER = { userId: REQUESTER } as never;
const NOT_SUCCEEDED =
  'The migration did not succeed. The schema may be partly changed.';

const fluiYaml = (init: string) => `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
init:
${init}`;
const MIGRATE = `  - name: migrate
    run: npm run migrate
    on: [empty, update]
`;
const SEED = `  - name: seed
    load: {service: db, file: db/seed.sql}
    on: [empty]
`;

let w: ExecutorWorld;
/** Without the applications nobody asks about here. */
const did = () => w.cluster.happened.filter((d) => !/umami/.test(d));
/** Passes until something happened, releases left to whoever tells them to end. */
const until = async (what: () => boolean, between = () => {}) => {
  for (let i = 0; !what(); i++) {
    if (i > 60) throw new Error(`It never came: ${did().join(', ')}`);
    await w.executor.advance(INSTANCE);
    if (!what()) between();
  }
};
const since = (from: number) => did().slice(from);
const data = () =>
  (w.instance as unknown as { data: InstanceData | null }).data;
const changeSnapshot = (change: (snapshot: Record<string, any>) => void) => {
  const snapshot = w.copies.unseal(w.instance.snapshotSealed);
  change(snapshot);
  w.instance.snapshotSealed = w.copies.seal(snapshot);
};
const release = async (letter: string, more?: object) => {
  if (!w.tables.builds.some((b) => b.imageDigest === w.digest(letter))) {
    w.tables.builds.push({
      id: `build-${letter}`,
      applicationId: w.api.id,
      status: 'COMPLETED',
      commitSha: letter.repeat(40),
      imageRef: `ghcr.io/acme/shop:${letter}`,
      imageDigest: w.digest(letter),
      createdAt: new Date(),
    } as never);
  }
  return w.service.update(
    USER,
    w.instance.projectId,
    INSTANCE,
    [{ component: 'api', from: 'artifact', ref: w.digest(letter) }],
    more,
  );
};
const retry = (more?: { dataChecked?: boolean }) =>
  w.service.retry(USER, w.instance.projectId, INSTANCE, more);
const view = () => w.service.get(USER, w.instance.projectId, INSTANCE);
const world = async (init: string, files: Record<string, string> = {}) => {
  w = await executorWorld();
  Object.assign(w.cluster.files, { 'flui.yaml': fluiYaml(init), ...files });
};

describe('one that stopped before it was ever ready', () => {
  const stopped = async () => {
    await world(MIGRATE);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    w.cluster.fails.clear();
  };

  it('starts over with another version, on data made again', async () => {
    await stopped();
    const from = did().length;
    await release('e', { startsOver: true });
    expect(await w.drive()).toBe(S.READY);
    const done = since(from);
    expect(done.indexOf('step npm run migrate')).toBeGreaterThan(
      done.indexOf('release api-db'),
    );
    expect(done).toContain('release api-db');
    expect(w.instance.dataWanted).toMatchObject({ again: { from: 'empty' } });
    expect((await view()).data.steps).toMatchObject([
      { name: 'migrate', on: 'empty', state: 'done' },
    ]);
  });

  it('never does once it was ready, or once somebody vouched for its data', async () => {
    await world(MIGRATE);
    expect(await w.drive()).toBe(S.READY);
    expect(data().neverReady).toBeUndefined();
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    await expect(release('e', { startsOver: true })).rejects.toThrow(
      NOT_SUCCEEDED,
    );

    await stopped();
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await retry({ dataChecked: true });
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    await expect(release('e', { startsOver: true })).rejects.toThrow(
      NOT_SUCCEEDED,
    );
  });
});

describe('the steps of new data', () => {
  it('run in order before the first release, with the database already up', async () => {
    await world(SEED + MIGRATE, { 'db/seed.sql': 'INSERT 1;' });
    expect(await w.drive()).toBe(S.READY);
    expect(did()).toEqual([
      'release api-db',
      'step db/seed.sql',
      'step npm run migrate',
      'release api',
    ]);
    expect((await view()).data.steps).toMatchObject([
      { component: 'api', name: 'seed', on: 'empty', state: 'done' },
      { component: 'api', name: 'migrate', on: 'empty', state: 'done' },
    ]);
  });

  it('are read at the commit of a pull request, which no build of the stack has', async () => {
    await world(MIGRATE);
    const commit = 'f'.repeat(40);
    const digest = w.digest('f');
    w.instance.versions = [
      {
        component: 'api',
        from: 'pull_request',
        ref: '7',
        commit,
        image: { ref: `ghcr.io/acme/shop-previews:f@${digest}`, digest },
      },
    ];
    expect(await w.drive()).toBe(S.READY);
    expect(did()).toContain('step npm run migrate');
  });

  it('run on a database their component never names anywhere else', async () => {
    const other = SEED.replace('service: db', 'service: umami-db');
    await world(other, { 'db/seed.sql': 'INSERT 1;' });
    changeSnapshot((s) => {
      const api = s.components.find((c: { name: string }) => c.name === 'api');
      api.variables = api.variables.filter(
        (v: { name: string }) => v.name !== 'REPORTS_URL',
      );
      api.configuration.configFiles = [];
    });
    expect(await w.drive()).toBe(S.READY);
    const all = w.cluster.happened;
    expect(all.indexOf('release umami-db')).toBeLessThan(
      all.indexOf('step db/seed.sql'),
    );
  });

  it('for a copy of real data run only on one', async () => {
    const anonymize = `  - name: anonymize
    run: npm run migrate
    on: [restored]
`;
    await world(SEED + anonymize, { 'db/seed.sql': 'INSERT 1;' });
    expect(await w.drive()).toBe(S.READY);
    expect(did()).not.toContain('step npm run migrate');

    await world(SEED + anonymize, { 'db/seed.sql': 'INSERT 1;' });
    Object.assign(w.instance, { data: newData('restored') });
    expect(await w.drive()).toBe(S.READY);
    expect(did()).toEqual([
      'release api-db',
      'step npm run migrate',
      'release api',
    ]);
  });

  it('are left alone in a component that reads a real database of the stack', async () => {
    await world(MIGRATE);
    Object.assign(
      w.tables.apps.find((a) => a.name === 'mailhog'),
      {
        labels: { 'flui.cloud/db-engine': 'postgres' },
      },
    );
    expect(await w.drive()).toBe(S.READY);
    expect(did()).not.toContain('step npm run migrate');
    expect((await view()).data.notes).toEqual([
      expect.stringContaining('none of its commands was run'),
    ]);
  });

  it('are left alone in one that reads a ClickHouse of the stack', async () => {
    await world(MIGRATE);
    Object.assign(
      w.tables.apps.find((a) => a.name === 'mailhog'),
      {
        labels: { 'flui.cloud/catalog-app': 'clickhouse' },
        imageRef: 'clickhouse/clickhouse-server:26.8',
      },
    );
    expect(await w.drive()).toBe(S.READY);
    expect(did()).not.toContain('step npm run migrate');
  });

  it('leave a ClickHouse on while they work on it', async () => {
    await world(MIGRATE);
    await w.drive();
    const from = did().length;
    Object.assign(
      w.own().find((a) => a.componentName === 'api-db'),
      {
        labels: { 'flui.cloud/catalog-app': 'clickhouse' },
        imageRef: 'clickhouse/clickhouse-server:26.8',
      },
    );
    await release('d');
    expect(await w.drive()).toBe(S.READY);
    expect(since(from)).toContain('stop api');
    expect(since(from)).toContain('step npm run migrate');
    expect(since(from)).not.toContain('stop api-db');
  });

  it('are left alone when what the stack shares is a database by its address or its port', async () => {
    const reads = async (
      change: (shared: Record<string, any>) => void,
      port?: string,
    ) => {
      await world(MIGRATE);
      changeSnapshot((s) => {
        s.shared.forEach(change);
        for (const hole of s.components.flatMap(holesIn)) {
          if (port && hole.put === 'shared') hole.port = port;
        }
      });
      expect(await w.drive()).toBe(S.READY);
      return {
        ran: did().includes('step npm run migrate'),
        notes: (await view()).data.notes.join(),
      };
    };
    const at = (address: string) => (d: Record<string, any>) =>
      Object.assign(d, { application: null, address });
    for (const address of [
      'db.prod.example.com:5432',
      'mysql://db.prod.example.com/shop',
    ]) {
      const found = await reads(at(address));
      expect([address, found.ran]).toEqual([address, false]);
      expect(found.notes).toContain('none of its commands was run');
    }
    const asked = await reads(at('db.prod.example.com'), '5432');
    expect(asked.ran).toBe(false);
    expect(await reads(at('mail.prod.example.com:587'))).toEqual({
      ran: true,
      notes: '',
    });
  });

  it('say that they reach nothing but the instance when the network stopped one', async () => {
    const inside = 'only the other parts of the copy';
    await world(MIGRATE);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    w.cluster.said.log = 'Error: connect ECONNREFUSED 203.0.113.7:5432';
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain(inside);
    expect((await view()).data.steps[0].reason).toContain(inside);

    await world(MIGRATE);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    w.cluster.said.log = 'ERROR: relation "orders" already exists';
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).not.toContain(inside);
  });

  it('leave nothing in doubt when their job never had a place to run', async () => {
    for (const [place, why] of [
      ['refused', 'no room for it within the limits'],
      ['waiting', 'No server had room for it'],
      ['no image', 'could not be downloaded'],
    ] as const) {
      await world(MIGRATE);
      w.cluster.said.place = place;
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toContain(why);
      expect(w.instance.lastError).toContain('changed nothing');
      w.cluster.said.place = null;
      await retry();
      expect(await w.drive()).toBe(S.READY);
    }
  });

  it('go on when their image comes after a while', async () => {
    await world(MIGRATE);
    Object.assign(w.cluster.said, { place: 'no image', failingFor: 2 });
    for (let i = 0; i < 6; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    expect(w.instance.state).toBe(S.PREPARING);
    w.cluster.said.place = null;
    expect(await w.drive()).toBe(S.READY);
  });

  it('may have run when their pod got a server while it was given up', async () => {
    await world(MIGRATE);
    w.cluster.said.place = 'waiting';
    w.cluster.said.placedMeanwhile = true;
    expect(await w.drive()).toBe(S.READY);
    expect((await view()).data.steps).toMatchObject([{ state: 'done' }]);
  });

  it('publish no address, and start nothing, when one fails', async () => {
    await world(MIGRATE);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    let published = 0;
    w.addresses.publish = async () => {
      published++;
      return null;
    };
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain(NOT_SUCCEEDED);
    expect(w.released).not.toContain('api');
    expect(published).toBe(0);
    await expect(retry()).rejects.toThrow(NOT_SUCCEEDED);
    w.cluster.fails.clear();
    await retry({ dataChecked: true });
    expect(await w.drive()).toBe(S.READY);
    expect(published).toBe(1);
  });

  it('go on after one that is not required, and say that it failed', async () => {
    await world(`${SEED}    required: false\n${MIGRATE}`, {
      'db/seed.sql': 'INSERT 1;',
    });
    w.cluster.fails.set('INSERT 1;', { exitCode: 3 });
    expect(await w.drive()).toBe(S.READY);
    expect((await view()).data.steps).toMatchObject([
      { name: 'seed', state: 'failed', optional: true },
      { name: 'migrate', state: 'done' },
    ]);
  });

  it('are checked by the database, and a wrong answer is a failure', async () => {
    await world(
      `${MIGRATE}    verify: {service: db, sql: SELECT 42, expect: "42"}\n`,
    );
    w.cluster.fails.set('SELECT 42', { exitCode: 3 });
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain('its check did not pass');
    expect(w.released).not.toContain('api');
  });

  it('do not run at all when their image has no shell, and nothing is in doubt', async () => {
    await world(MIGRATE);
    w.cluster.fails.set('npm run migrate', {
      exitCode: 128,
      reason: 'StartError',
    });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('changed nothing');
    w.cluster.fails.clear();
    await retry();
    expect(await w.drive()).toBe(S.READY);
  });

  it('are refused before anything runs when a file or a database is not there', async () => {
    await world(SEED);
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('db/seed.sql was not found');
    await world(SEED.replace('service: db', 'service: nowhere'), {
      'db/seed.sql': 'x',
    });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('"nowhere"');
    expect(w.cluster.jobs()).toEqual([]);
  });

  it('are not taken for none when the repository does not answer', async () => {
    await world(MIGRATE);
    const read = w.cluster.octokit.repos.getContent;
    w.cluster.octokit.repos.getContent = async () => {
      throw new Error('connect ETIMEDOUT');
    };
    for (let i = 0; i < 4; i++) {
      expect((await w.executor.advance(INSTANCE)).state).toBe(S.PREPARING);
    }
    expect(w.released).toEqual([]);
    w.cluster.octokit.repos.getContent = read;
    expect(await w.drive()).toBe(S.READY);
    expect(did()).toContain('step npm run migrate');
  });

  it('keep the secrets of the instance out of what they said', async () => {
    await world(MIGRATE);
    await until(
      () => w.cluster.jobs().length > 0,
      () => w.settleReleases(),
    );
    const secret = w
      .appOf('api')
      .env.find((v) => v.secret && v.value && v.name === 'STRIPE_KEY');
    expect(secret).toBeTruthy();
    w.cluster.said.log = 'using sk_test_of_the_copy now';
    w.settleReleases();
    expect(await w.drive()).toBe(S.READY);
    const { data: told } = await view();
    expect(told.steps[0].log).toBe('using *** now');
    expect(JSON.stringify(data())).not.toContain('sk_test_of_the_copy');
  });
});

describe('the flui.yaml of a component', () => {
  const named = (name: string, init = MIGRATE) =>
    fluiYaml(init).replace('name: api', `name: ${name}`);
  const monorepo = async (files: Record<string, string>, subPath?: string) => {
    await world(MIGRATE);
    delete w.cluster.files['flui.yaml'];
    Object.assign(w.cluster.files, files);
    changeSnapshot((s) => {
      s.components.find((c: any) => c.label === 'api').title = 'api';
    });
    if (subPath) {
      const snapshot = w.copies.unseal(w.instance.snapshotSealed);
      const api = snapshot.components.find((c) => c.label === 'api');
      Object.assign((api.configuration as any).sourceConfig, { subPath });
      // A package of its own for each folder, as the build names them.
      w.instance.snapshotSealed = w.copies.seal(
        JSON.parse(
          JSON.stringify(snapshot).replaceAll(
            'ghcr.io/acme/shop',
            `ghcr.io/acme/shop/${subPath}`,
          ),
        ),
      );
    }
    return w.drive();
  };

  it('is never that of another application when its own is not valid', async () => {
    const broken = '  - name: NOT VALID\n    run: x\n    on: [empty]\n';
    expect(
      await monorepo(
        {
          'apps/web/flui.yaml': named('web'),
          'apps/api/flui.yaml': named('api', broken),
        },
        'apps/api',
      ),
    ).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('apps/api/flui.yaml is not valid');
    expect(did()).not.toContain('step npm run migrate');
  });

  it('is the one in its folder, even when another has its name', async () => {
    expect(
      await monorepo(
        {
          'apps/api/flui.yaml': named('renamed'),
          'old/flui.yaml': named(
            'api',
            '  - name: old\n    run: x\n    on: [empty]\n',
          ),
        },
        'apps/api',
      ),
    ).toBe(S.READY);
    expect(did()).toContain('step npm run migrate');
  });

  it('is found by its name when nothing says which folder it is in', async () => {
    expect(
      await monorepo({
        'flui.yaml': named(
          'web',
          '  - name: other\n    run: x\n    on: [empty]\n',
        ),
        'apps/api/flui.yaml': named('api'),
      }),
    ).toBe(S.READY);
    expect(did()).toContain('step npm run migrate');
  });

  it('is said to be missing when none of several is its own', async () => {
    expect(
      await monorepo({
        'apps/web/flui.yaml': named('web'),
        'apps/admin/flui.yaml': 'kind: Application\nnot: valid',
      }),
    ).toBe(S.READY);
    expect(did()).not.toContain('step npm run migrate');
    expect((await view()).data.notes).toEqual([
      expect.stringContaining('none of the flui.yaml'),
    ]);
  });

  it('is said to be missing when only a part of the repository was looked through', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [
        `apps/a${String(i).padStart(2, '0')}/flui.yaml`,
        named(i === 10 ? 'api' : `a${i}`),
      ]),
    );
    for (const files of [many, { 'a/b/c/d/e/flui.yaml': named('api') }]) {
      expect(await monorepo(files)).toBe(S.READY);
      expect((await view()).data.notes).toEqual([
        expect.stringContaining('looks through'),
      ]);
    }
    // Its own folder is looked in first, wherever it is.
    expect(await monorepo(many, 'apps/a10')).toBe(S.READY);
    expect(did()).toContain('step npm run migrate');
    expect(
      await monorepo({ 'a/b/c/d/e/flui.yaml': named('api') }, 'a/b/c/d/e'),
    ).toBe(S.READY);
    expect(did()).toContain('step npm run migrate');
  });
});

describe('the output of the steps', () => {
  it('is told only to who may read the logs of the application', async () => {
    await world(MIGRATE);
    expect(await w.drive()).toBe(S.READY);
    expect((await view()).data.steps[0].log).toBe('done');
    w.access.refuses.add('data:access');
    expect((await view()).data.steps).toMatchObject([
      { name: 'migrate', state: 'done', log: null },
    ]);
    w.access.refuses.clear();
    const limited = {
      userId: REQUESTER,
      scopes: ['mcp:nothing'],
    } as never;
    const seen = await w.service.get(limited, w.instance.projectId, INSTANCE);
    expect(seen.data.steps[0].log).toBeNull();
  });
});

describe('the steps of an update', () => {
  const start = async (init = MIGRATE, files = {}) => {
    await world(init, files);
    expect(await w.drive()).toBe(S.READY);
    return did().length;
  };

  it('stop what uses the database, run, and only then the new version starts', async () => {
    const from = await start();
    await release('d');
    expect(await w.drive()).toBe(S.READY);
    expect(since(from)).toEqual([
      'stop api',
      'step npm run migrate',
      'release api',
    ]);
  });

  it('hold what it needs and uses the same data until they are all over', async () => {
    await start(
      `${MIGRATE}    verify: {service: db, sql: SELECT 42, expect: "42"}\n`,
    );
    const from = w.cluster.happened.length;
    await release('d');
    expect(await w.drive()).toBe(S.READY);
    expect(w.cluster.happened.slice(from)).toEqual([
      'stop api',
      'stop umami-umami',
      'step npm run migrate',
      'verify',
      'release umami-umami',
      'release api',
    ]);
  });

  it('of two components on the same data run one after the other, before either starts', async () => {
    for (const reversed of [false, true]) {
      await start();
      const umami = w.appOf('umami-umami');
      Object.assign(umami, {
        sourceType: 'git_build',
        sourceConfig: {
          type: 'git_build',
          gitUrl: 'https://github.com/acme/umami.git',
        },
      });
      const from = w.cluster.happened.length;
      const [inTheSource] = w.tables.apps.filter(
        (a) => a.componentName === 'umami-umami' && !a.stackInstanceId,
      );
      await release('d');
      w.tables.builds.push({
        ...w.tables.builds[0],
        id: 'build-umami',
        applicationId: inTheSource.id,
        imageDigest: w.digest('f'),
        commitSha: 'f'.repeat(40),
      } as never);
      w.instance.versions = [
        ...w.instance.versions,
        {
          component: 'umami-umami',
          from: 'artifact',
          ref: w.digest('f'),
          image: {
            ref: `ghcr.io/acme/umami:f@${w.digest('f')}`,
            digest: w.digest('f'),
          },
        },
      ];
      if (reversed) w.reverseSnapshot();
      expect(await w.drive()).toBe(S.READY);
      const all = w.cluster.happened.slice(from);
      expect(all.slice(0, 2).sort()).toEqual(['stop api', 'stop umami-umami']);
      expect(all.slice(2)).toEqual([
        'step npm run migrate',
        'step npm run migrate',
        'release umami-umami',
        'release api',
      ]);
    }
  });

  it('never bring the old version back when one fails, nor run again by themselves', async () => {
    const from = await start();
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain(NOT_SUCCEEDED);
    expect(since(from)).toEqual(['stop api', 'step npm run migrate']);
    expect(w.appOf('api').replicas).toBe(0);
    // A new commit is not somebody who looked at the data.
    await expect(release('e')).rejects.toThrow(NOT_SUCCEEDED);
    w.cluster.fails.clear();
    await release('e', { dataChecked: true });
    expect(await w.drive()).toBe(S.READY);
    expect(since(from).slice(2)).toEqual([
      'step npm run migrate',
      'release api',
    ]);
    expect(w.appOf('api').replicas).toBe(2);
  });

  it('give the version before back when they could not even begin', async () => {
    const from = await start();
    w.cluster.fails.set('npm run migrate', {
      exitCode: 128,
      reason: 'StartError',
    });
    await release('d');
    expect(await w.drive()).toBe(S.FAILED);
    expect(since(from)).toEqual([
      'stop api',
      'step npm run migrate',
      'start api',
    ]);
    expect(w.appOf('api')).toMatchObject({ replicas: 2, status: 'running' });
    w.cluster.files['flui.yaml'] = fluiYaml(
      SEED.replace('empty', 'update'),
    ).replace('load:', 'sql:');
    await release('e');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('db/seed.sql was not found');
    expect(w.appOf('api')).toMatchObject({ replicas: 2, status: 'running' });
    // Once one of them changed something there is no way back.
    w.cluster.files['flui.yaml'] = fluiYaml(
      MIGRATE + SEED.replace('empty', 'update').replace('load:', 'sql:'),
    );
    w.cluster.fails.clear();
    await release('c');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain('changed the data already');
    expect(w.appOf('api').replicas).toBe(0);
  });

  it('may run again without anybody looking when declared so, and are checked every time', async () => {
    const verify = `    repeatable: true\n    verify: {service: db, sql: SELECT 42, expect: "42"}\n`;
    const from = await start(MIGRATE + verify);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    w.cluster.fails.clear();
    await release('e');
    expect(await w.drive()).toBe(S.READY);
    expect(since(from)).toEqual([
      'stop api',
      'step npm run migrate',
      'step npm run migrate',
      'verify',
      'release api',
    ]);
  });

  it('are not run again for a version whose steps no longer say they may be', async () => {
    const verify = `    repeatable: true\n    verify: {service: db, sql: SELECT 42, expect: "42"}\n`;
    await start(MIGRATE + verify);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d');
    await w.drive();
    const from = did().length;
    w.cluster.files['flui.yaml'] = fluiYaml(MIGRATE);
    await release('e');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(since(from)).toEqual([]);
  });

  it('leave the version before running when they say so', async () => {
    const from = await start(`${MIGRATE}    onFailure: keep\n`);
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(since(from)).toEqual(['step npm run migrate']);
    expect(w.appOf('api')).toMatchObject({ replicas: 2, status: 'running' });
    expect(w.instance.lastError).toContain('still runs');
  });

  it('ask for somebody to look when they went well and the application does not start', async () => {
    const from = await start();
    await release('d');
    await until(
      () => since(from).at(-1) === 'release api',
      () => w.settleReleases(),
    );
    // Before any of its containers ran: without the step this is no doubt at all.
    w.failRelease('api', 'image not found', OperationStep.APP_DEPLOY_INIT);
    expect((await w.executor.advance(INSTANCE)).state).toBe(S.NEEDS_CHECK);
    await expect(release('c')).rejects.toThrow('prepared for this version');
    expect(w.released.filter((n) => n === 'api')).toHaveLength(2);
  });

  it('wait for a release that is still going, which may be changing the data itself', async () => {
    await start();
    await release('d');
    const releases = did().length;
    await until(
      () => since(releases).at(-1) === 'release api',
      () => w.settleReleases(),
    );
    const from = did().length;
    await release('e');
    for (let i = 0; i < 3; i++) await w.executor.advance(INSTANCE);
    expect(since(from)).toEqual([]);
    expect(await w.drive()).toBe(S.READY);
    expect(since(from)).toEqual([
      'stop api',
      'step npm run migrate',
      'release api',
    ]);
  });

  it('are followed to their end when something else is asked meanwhile', async () => {
    const from = await start();
    await release('d');
    await until(() => since(from).at(-1) === 'step npm run migrate');
    await release('e');
    for (let i = 0; i < 3; i++) await w.executor.advance(INSTANCE);
    expect(since(from)).toEqual(['stop api', 'step npm run migrate']);
    expect(await w.drive()).toBe(S.READY);
    expect(since(from)).toEqual([
      'stop api',
      'step npm run migrate',
      'step npm run migrate',
      'release api',
    ]);
  });

  it('end the same wherever the worker dies, and no job is made twice', async () => {
    const from = await start();
    const before = w.life.calls;
    await release('d', { saveData: true });
    await w.drive();
    const whole = since(from);
    expect(whole.filter((d) => d.startsWith('save'))).toEqual([
      'save data-api-db-c0d3x1-0',
    ]);
    const places = w.life.calls - before;
    expect(places).toBeGreaterThan(50);
    for (let at = 1; at <= places; at++) {
      const start2 = await start();
      await release('d', { saveData: true });
      w.life.dieAt = w.life.calls + at;
      await w.drive().catch(() => undefined);
      w.revive();
      expect([at, await w.drive()]).toEqual([at, S.READY]);
      const jobs = (all: string[]) =>
        all.filter((d) => /^(save|step|release)/.test(d));
      expect([at, jobs(since(start2))]).toEqual([at, jobs(whole)]);
      expect(w.appOf('api')).toMatchObject({ replicas: 2, status: 'running' });
      expect(data()).toMatchObject({ paused: {}, copies: {} });
    }
  }, 240_000);

  it('are in doubt when their job is gone and nobody knows how it ended', async () => {
    const from = await start();
    await release('d');
    await until(() => since(from).at(-1) === 'step npm run migrate');
    for (const job of w.cluster.jobs()) {
      w.cluster.objects.delete(`Job/${job.metadata.name}`);
    }
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect(w.instance.lastError).toContain(NOT_SUCCEEDED);
    expect(w.released.filter((n) => n === 'api')).toHaveLength(1);
  });
});

describe('an update without steps', () => {
  it('starts one copy first, and the others once it runs', async () => {
    w = await executorWorld();
    await w.drive();
    const app = w.appOf('api');
    const scaling = { enabled: true, minReplicas: 2, maxReplicas: 4 };
    Object.assign(app, { replicas: 3, scaling });
    const from = did().length;
    await release('d');
    await w.executor.advance(INSTANCE);
    expect(since(from)).toEqual(['release api']);
    expect(app).toMatchObject({ replicas: 1, scaling: { enabled: false } });
    expect(await w.drive()).toBe(S.READY);
    expect(app).toMatchObject({ replicas: 3, scaling });
    expect(w.autoscaled).toEqual(['api']);
  });
});

describe('an update that never began', () => {
  it('gives back the scaling of the version before', async () => {
    await world('  - name: once\n    run: npm run once\n    on: [empty]\n');
    await w.drive();
    const app = w.appOf('api');
    const scaling = { enabled: true, minReplicas: 2, maxReplicas: 4 };
    Object.assign(app, { replicas: 3, scaling });
    const from = did().length;
    await release('d');
    await until(
      () => since(from).at(-1) === 'release api',
      () => w.settleReleases(),
    );
    w.failRelease('api', 'image not found', OperationStep.APP_DEPLOY_INIT);
    await w.executor.advance(INSTANCE);
    expect(app.scaling.enabled).toBe(false);
    w.cluster.files['flui.yaml'] = fluiYaml(
      '  - name: m\n    sql: {service: db, file: nope.sql}\n    on: [update]\n',
    );
    await release('e');
    expect(await w.drive()).toBe(S.FAILED);
    expect(app).toMatchObject({ replicas: 3, scaling });
    expect(w.autoscaled).toEqual(['api']);
    expect(data().copies).toEqual({});
  });
});

describe('data that is saved', () => {
  const start = async () => {
    await world(MIGRATE);
    await w.drive();
    return did().length;
  };

  it('is put back in new databases, with the versions that ran on it', async () => {
    const first = await start();
    const { projectId } = w.instance;
    await expect(
      w.service.restoreSavedData(USER, projectId, INSTANCE),
    ).rejects.toThrow('Nothing was saved');
    const old = w.appOf('api').imageRef;
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d', { saveData: true });
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    expect((await view()).data.savedAt).toBeTruthy();
    const told = since(first).map((d) => d.replace(/ .*/, ''));
    // Measured while it runs, then all of it stops, only then it is saved, and what was saved is read again.
    expect(told.indexOf('look')).toBeLessThan(told.indexOf('stop'));
    expect(told.lastIndexOf('stop')).toBeLessThan(told.indexOf('save'));
    expect(told.lastIndexOf('look')).toBeGreaterThan(told.lastIndexOf('save'));
    const from = did().length;
    await w.service.restoreSavedData(USER, projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    const after = since(from).filter((d) => !/^(look|drop flui)/.test(d));
    expect(after).toEqual([
      'stop api-db',
      expect.stringMatching(/^drop .*api-db/),
      'restore flui-saved-2-v1',
      'restore flui-saved-2-v2',
      'release api-db',
      'release api',
    ]);
    // The migration that failed is not run on it.
    expect(w.appOf('api').imageRef).toBe(old);
    expect(w.instance.versions).toEqual([]);
  });

  it('is not asked for again once the data was made again after it failed', async () => {
    await start();
    w.cluster.fails.set('a save', { exitCode: 1 });
    await release('d', { saveData: true });
    expect(await w.drive()).toBe(S.FAILED);
    w.cluster.fails.clear();
    const from = did().length;
    await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(since(from).filter((d) => d.startsWith('save'))).toEqual([]);
  });

  it('is put back after a later one failed, which is not asked for again', async () => {
    await start();
    await release('d', { saveData: true });
    expect(await w.drive()).toBe(S.READY);
    w.cluster.fails.set('a save', { exitCode: 1 });
    await release('e', { saveData: true });
    expect(await w.drive()).toBe(S.FAILED);
    w.cluster.fails.clear();
    await w.service.restoreSavedData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(did()).toContainEqual(expect.stringMatching(/^restore /));
  });

  it('changes nothing when it cannot be saved', async () => {
    const from = await start();
    w.cluster.fails.set('a save', { exitCode: 1 });
    await release('d', { saveData: true });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('nothing was changed');
    expect(since(from)).not.toContain('step npm run migrate');
    expect(w.appOf('api')).toMatchObject({ replicas: 2, status: 'running' });
    w.cluster.fails.clear();
    await retry();
    expect(await w.drive()).toBe(S.READY);
    expect(since(from)).toContain('step npm run migrate');
  });
});

describe('an instance one of whose applications was deleted', () => {
  const DELETED =
    '"api" was deleted from this temporary instance. Make a new one to have it back.';
  const UNTOUCHED =
    ' None of its data was touched, and it is not going to be: what was asked for it is over. Ask for it once more if it is still wanted.';
  const without = async (change: Record<string, unknown>, all = false) => {
    await world(MIGRATE);
    expect(await w.drive()).toBe(S.READY);
    const gone = all ? w.own() : [w.appOf('api')];
    for (const app of gone) Object.assign(app, change);
    return w.cluster.happened.length;
  };
  const deleted = { deletedAt: new Date(), status: 'deleted' };

  it.each([
    ['an update', () => release('d')],
    ['an update that saves first', () => release('d', { saveData: true })],
    [
      'data made again',
      () => w.service.recreateData(USER, w.instance.projectId, INSTANCE),
    ],
  ])('stops at %s, and leaves all the rest as it is', async (what, ask) => {
    for (const change of [deleted, { status: 'deleting' }]) {
      const from = await without(change);
      await ask();
      expect(await w.drive()).toBe(S.FAILED);
      const over = what === 'data made again' ? UNTOUCHED : '';
      expect(w.instance.lastError).toBe(DELETED + over);
      await retry();
      expect(await w.drive()).toBe(S.FAILED);
      expect(w.instance.lastError).toBe(DELETED);
      expect(w.cluster.happened.slice(from)).toEqual([]);
      const others = w.own().filter((a) => a.componentName !== 'api');
      expect(others.map((a) => a.status)).toEqual(others.map(() => 'running'));
    }
  });

  it('is not made again from nothing when all of them were', async () => {
    const from = await without(deleted, true);
    const rows = w.own().length;
    await release('d');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('were deleted');
    expect(w.own()).toHaveLength(rows);
    expect(w.cluster.happened.slice(from)).toEqual([]);
  });

  it('can still be removed, and still ends when its time is up', async () => {
    await without(deleted);
    await w.service.remove(USER, w.instance.projectId, INSTANCE);
    await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.REMOVED);

    await without(deleted);
    await release('d');
    expect(await w.drive()).toBe(S.FAILED);
    w.instance.expiresAt = new Date(0);
    await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.REMOVED);
  });
});

describe('data made again', () => {
  it('gets out of a failed migration without anybody vouching for it', async () => {
    await world(SEED + MIGRATE, { 'db/seed.sql': 'INSERT 1;' });
    await w.drive();
    w.cluster.fails.set('npm run migrate', { exitCode: 1 });
    await release('d');
    expect(await w.drive()).toBe(S.NEEDS_CHECK);
    w.cluster.fails.clear();
    const from = did().length;
    await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    const after = since(from);
    expect(after.filter((d) => d.startsWith('drop'))).toHaveLength(1);
    expect(after.slice(-4)).toEqual([
      'release api-db',
      'step db/seed.sql',
      'step npm run migrate',
      'release api',
    ]);
    // What the catalog does after an install is done on the new data too.
    expect(w.finished.length).toBeGreaterThan(2);
  });

  it('ends the same wherever the worker dies', async () => {
    const ready = async () => {
      await world(MIGRATE);
      await w.drive();
      await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
      return did().length;
    };
    const steps = (from: number) =>
      since(from).filter((d) => /^(step|release)/.test(d));
    let from = await ready();
    const before = w.life.calls;
    await w.drive();
    const whole = steps(from);
    const places = w.life.calls - before;
    for (let at = 1; at <= places; at++) {
      from = await ready();
      w.life.dieAt = w.life.calls + at;
      await w.drive().catch(() => undefined);
      w.revive();
      expect([at, await w.drive()]).toEqual([at, S.READY]);
      expect([at, steps(from)]).toEqual([at, whole]);
    }
  }, 240_000);

  it('waits for one that is being prepared', async () => {
    await world(MIGRATE);
    await expect(
      w.service.recreateData(USER, w.instance.projectId, INSTANCE),
    ).rejects.toThrow('being prepared');
  });
});
