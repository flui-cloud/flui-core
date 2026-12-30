/* eslint-disable sonarjs/misplaced-loop-counter --
   Each round looks again at what the rest of the test changes, and `i` only
   bounds how long. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import { SECRETS } from '../../testing/stack-copy-world';
import { INSTANCE_KEY_ROUTES } from '../../../iam/constants/instance-key-routes';
import { instanceNotIsolated } from '../../stack-errors';
import type { InstanceData } from '../instance-data.core';
import { SAVED_LABEL } from '../volume-copies.core';
import { RealDataRequest, realDataView } from './real-data.core';

const USER = { userId: REQUESTER } as never;
const fluiYaml = (init: string) => `apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: api
deploy:
  port: 3000
init:
${init}`;
const ANONYMIZE = `  - name: anonymize
    sql: {service: db, file: db/anonymize.sql}
    on: [restored]
    anonymizes: true
    verify: {sql: "select count(*) from users where email like '%@acme.com'", expect: "0"}
`;
const MIGRATE = `  - name: migrate
    run: npm run migrate
    on: [empty, update, restored]
`;
const VERIFY = "like '%@acme.com'";

let w: ExecutorWorld;
const did = () => w.cluster.happened;
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const world = async (
  init = ANONYMIZE,
  request: Partial<RealDataRequest> = { withoutAnonymization: true },
) => {
  w = await executorWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': fluiYaml(init),
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
  Object.assign(w.instance, {
    realData: {
      by: REQUESTER,
      confirmation: 'Shop',
      at: new Date().toISOString(),
      generation: 1,
      ...request,
    },
    dataWanted: { again: { generation: 1, from: 'real' } },
  });
};
const claims = () =>
  [...w.cluster.objects.values()].filter(
    (o) => o.kind === 'PersistentVolumeClaim',
  );
const view = () =>
  realDataView(
    w.instance.realData,
    data(),
    (id) => w.own().find((a) => a.id === id)?.componentName,
  );
/** Nothing of the stack that is not a database, as its image came. */
const codeReleased = () =>
  did().filter((d) => /^release (api|umami-umami)( |$)/.test(d));
const copies = () => did().filter((d) => d.startsWith('copy'));
const nothingLeft = () => {
  expect(claims()).toEqual([]);
  expect(w.cluster.jobs()).toEqual([]);
  expect(
    [...w.cluster.objects.values()].filter((o) =>
      ['Secret', 'NetworkPolicy'].includes(o.kind),
    ),
  ).toEqual([]);
  expect(w.own().filter((a) => a.replicas && a.imageRef && isUp(a))).toEqual(
    [],
  );
  expect(did()).not.toContain('publish');
};
const isUp = ({ status }: { status: string }) => status === 'running';

describe('data of the original in a new instance', () => {
  it('is there and prepared before any code or address of it is', async () => {
    await world(ANONYMIZE + MIGRATE);
    expect(await w.drive()).toBe(S.READY);
    const at = (what: string) => did().indexOf(what);
    expect(copies()).toHaveLength(2);
    expect(did().lastIndexOf('no way in')).toBeLessThan(
      at('step db/anonymize.sql'),
    );
    expect(at('step db/anonymize.sql')).toBeLessThan(
      at('step npm run migrate'),
    );
    expect(codeReleased()).toHaveLength(2);
    for (const release of codeReleased()) {
      expect(at(release)).toBeGreaterThan(at('step npm run migrate'));
    }
    expect(did().at(-1)).toBe('publish');
    expect(view()).toMatchObject({
      state: 'ready',
      notAnonymized: true,
      databases: [
        { checkedBy: [{ component: 'api', step: 'anonymize' }] },
        { checkedBy: [] },
      ],
    });
  });

  it('never reaches the internet nor what the stack shares', async () => {
    await world();
    await w.drive();
    expect(w.spaces.length).toBeGreaterThan(0);
    for (const asked of w.spaces) {
      expect(asked).toEqual({ shared: [], untrusted: true });
    }
  });

  it('is brought by a job next to the original, and nothing of the original gets in the instance', async () => {
    await world();
    await w.drive();
    const { made } = w.cluster;
    expect(made.some((o) => o.metadata.namespace === 'p-shop')).toBe(true);
    const inside = JSON.stringify(
      made.filter((o) => o.metadata.namespace !== 'p-shop'),
    );
    for (const secret of [SECRETS.dbPassword, SECRETS.umamiDb]) {
      expect(inside).not.toContain(secret);
      expect(inside).not.toContain(Buffer.from(secret).toString('base64'));
    }
    expect(data().runs.filter((r) => r.kind === 'copy')).toMatchObject([
      { place: 'p-shop', state: 'done', closed: true },
      { place: 'p-shop', state: 'done', closed: true },
    ]);
  });

  it('has what the original sets for its roles only after the last step ran', async () => {
    await world(ANONYMIZE + MIGRATE);
    w.cluster.said.log = 'FLUI_COPY_LATER=yes';
    expect(await w.drive()).toBe(S.READY);
    const sets = did().filter((d) => d.startsWith('settings'));
    expect(sets).toHaveLength(2);
    const first = did().indexOf(sets[0]);
    expect(first).toBeGreaterThan(did().indexOf('step npm run migrate'));
    for (const release of codeReleased()) {
      expect(did().indexOf(release)).toBeGreaterThan(first);
    }
    expect(data().real?.later).toEqual([]);
  });

  it('is not ready when what the original sets for its roles could not be set', async () => {
    await world();
    w.cluster.said.log = 'FLUI_COPY_LATER=yes';
    w.cluster.fails.set('kept_later()', { exitCode: 1 });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('could not be set on the copy');
    expect(codeReleased()).toEqual([]);
    nothingLeft();
  });

  it('is given up within a minute when the server of the original is gone without a word', async () => {
    await world();
    await w.drive();
    const jobs = w.cluster.made.filter(
      (o) => o.kind === 'Job' && o.metadata.namespace === 'p-shop',
    );
    expect(jobs).toHaveLength(2);
    for (const { spec } of jobs) {
      const { sysctls } = spec.template.spec.securityContext ?? {};
      const [idle, every, times] = ['time', 'intvl', 'probes'].map((what) =>
        Number(
          sysctls?.find(
            (s: { name: string }) =>
              s.name === `net.ipv4.tcp_keepalive_${what}`,
          )?.value,
        ),
      );
      expect(idle + every * times).toBeLessThanOrEqual(60);
    }
  });

  it('leaves the sign-in of the original in what came from the catalog', async () => {
    await world();
    await w.drive();
    expect(w.finished).toEqual([]);
  });

  it('is asked about again when the copy begins, and nothing is copied for who may not any more', async () => {
    await world();
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('You may not copy its data');
    expect(did()).toEqual([]);

    await world();
    w.asking.gone = true;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('no longer has access');
  });

  it('goes when whoever asked loses the right between one database and the next', async () => {
    await world();
    for (let i = 0; !copies().length; i++) {
      if (i > 30) throw new Error('Nothing was copied');
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('was removed');
    nothingLeft();
  });

  it('is not copied without a step that makes it anonymous unless a person said so', async () => {
    await world(ANONYMIZE, {});
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/"umami-db".*Nothing was copied/);
    expect(did()).toEqual([]);
  });

  it.each([
    ['the step', 'UPDATE users', /anonymize.*did not succeed/],
    ['its check', VERIFY, /anonymize.*check did not pass/],
    ['the copy', 'FLUI', /data of the original was not copied/],
  ])('goes when %s fails', async (_what, fails, says) => {
    await world();
    w.cluster.fails.set(fails === 'FLUI' ? 'pg_restore' : fails, {
      exitCode: 1,
    });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(says);
    expect(w.instance.lastError).toContain('was removed');
    expect(w.instance.lastError).not.toMatch(/look at the data|try again/i);
    expect(codeReleased()).toEqual([]);
    nothingLeft();
    expect(view()).toMatchObject({ state: 'cleared', databases: [] });
  });

  const LEAK = 'DETAIL: Key (email)=(ada@example.org) already exists.';
  const steps = async (user: never = USER as never) =>
    (await w.service.get(user, w.instance.projectId, INSTANCE)).data.steps;

  it('says who has to be given a password again', async () => {
    await world();
    w.cluster.said.log = 'FLUI_COPY_NO_PASSWORD="app"';
    expect(await w.drive()).toBe(S.READY);
    const told = (await steps()).map((s) => s.log).join('\n');
    expect(told).toMatch(
      /^Database ".*MB\. Passwords are not copied: set one for "app" before/m,
    );
  });

  it.each([
    ['the step', 'UPDATE users', 'The step "anonymize" failed.'],
    ['its check', VERIFY, 'The check of the step "anonymize" failed.'],
  ])(
    'is not shown in what %s printed when it fails, nor kept there',
    async (_what, fails, says) => {
      await world();
      w.cluster.said.log = LEAK;
      w.cluster.fails.set(fails, { exitCode: 1 });
      for (let i = 0; w.instance.state !== S.FAILED; i++) {
        if (i > 60) throw new Error('It never ended');
        await w.executor.advance(INSTANCE);
        w.settleReleases();
        const told = [w.instance.lastError, w.attemptsOf(), await steps()];
        expect(JSON.stringify(told)).not.toContain('ada@');
      }
      expect(w.instance.lastError).toContain('What it printed is not shown');
      expect((await steps()).at(-1).log).toContain(says);
      expect((await steps()).at(-1).log).toContain('was removed');
      expect(JSON.stringify(data())).not.toContain('ada@');
    },
  );

  it('is shown in what a step printed only once it is ready, and never to a limited key', async () => {
    await world(`${ANONYMIZE}  - name: tidy
    run: npm run tidy
    on: [restored]
    required: false
`);
    w.cluster.said.log = LEAK;
    w.cluster.fails.set('npm run tidy', { exitCode: 1 });
    expect(await w.drive()).toBe(S.READY);
    const by = async (name: string, user?: never) =>
      (await steps(user)).filter((s) => s.name === name).map((s) => s.log);
    expect(await by('anonymize')).toEqual([LEAK, LEAK]);
    expect((await by('tidy'))[0]).toContain('The step "tidy" failed.');
    for (const id of data().real.databases) {
      data().real.checked[id] = [{ component: 'api', step: 'anonymize' }];
    }
    const key = { ...(USER as object), temporaryInstancesOnly: true } as never;
    expect(JSON.stringify(await steps(key))).not.toContain('ada@');
  });

  it('is not shown in what a step of an update printed, while another database is still prepared', async () => {
    await world(`${ANONYMIZE}  - name: later
    run: npm run later
    on: [update]
`);
    w.cluster.said.log = LEAK;
    const api = () => w.own().find((a) => a.componentName === 'api')?.id;
    for (let i = 0; !data()?.applied[api()]; i++) {
      if (i > 60) throw new Error('It was never prepared');
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    data().real.state = 'preparing';
    data().runs.push({
      ...data().runs.find((r) => r.kind === 'step'),
      component: api(),
      step: 'later',
      on: 'update',
      state: 'failed',
      optional: true,
      log: LEAK,
    });
    const later = async () =>
      (await steps()).find((s) => s.name === 'later').log;
    expect(await later()).not.toContain('ada@');
    expect(data().runs.filter((r) => r.kind !== 'copy')).not.toHaveLength(0);
    expect(data().runs.every((r) => r.raw)).toBe(true);
  });

  it('is said to be there while it cannot be removed, and goes at the next try', async () => {
    await world();
    w.cluster.fails.set(VERIFY, { exitCode: 1 });
    for (let i = 0; data()?.real?.state !== 'clearing'; i++) {
      if (i > 60) throw new Error('It never failed');
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    w.life.silent = true;
    await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.PREPARING);
    w.attemptsOf()[0].metadata.troubleSince = new Date(0).toISOString();
    await w.executor.advance(INSTANCE);
    expect(w.instance.state).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('may still be in');
    expect(view()).toMatchObject({ state: 'clearing', notAnonymized: true });

    w.life.silent = false;
    await w.service.retry(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('was removed');
    expect(codeReleased()).toEqual([]);
    nothingLeft();
  });

  it('is not thrown away because nobody could tell for a moment whether the servers keep applications apart', async () => {
    await world();
    const confirm = w.space.confirm;
    let unsaid = 2;
    w.space.confirm = async () => {
      if (unsaid-- > 0) throw instanceNotIsolated();
      return confirm();
    };
    expect(await w.drive()).toBe(S.READY);
    expect(copies()).toHaveLength(2);
  });

  it('is not copied from an original that is gone or does not run', async () => {
    await world();
    w.cluster.original.down.add(
      w.tables.apps.find((a) => a.componentName === 'postgres').id,
    );
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('is not running');

    await world();
    const { id } = w.tables.apps.find((a) => a.componentName === 'postgres');
    w.tables.apps.splice(
      w.tables.apps.findIndex((a) => a.id === id),
      1,
    );
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('no longer exists');
    expect(codeReleased()).toEqual([]);
  });

  it('waits while another copy reads the same original', async () => {
    await world();
    w.busy.sources = true;
    for (let i = 0; i < 20; i++) {
      await w.executor.advance(INSTANCE);
      w.settleReleases();
    }
    expect(copies()).toEqual([]);
    w.busy.sources = false;
    expect(await w.drive()).toBe(S.READY);
    expect(copies()).toHaveLength(2);
  });

  it('is one copy, and ends the same, wherever the worker dies', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    const total = w.life.calls;
    const orderly = did();
    for (let dieAt = 1; dieAt <= total; dieAt++) {
      await world();
      w.life.dieAt = dieAt;
      let state: S | null = null;
      for (let i = 0; i < 80 && state === null; i++) {
        try {
          state = await w.drive();
        } catch {
          w.revive();
        }
      }
      expect([dieAt, state]).toEqual([dieAt, S.READY]);
      expect([dieAt, copies()]).toEqual([
        dieAt,
        orderly.filter((d) => d.startsWith('copy')),
      ]);
      const first = did().findIndex((d) =>
        /^release (api|umami-umami)( |$)/.test(d),
      );
      expect(did().lastIndexOf('step db/anonymize.sql')).toBeLessThan(first);
      expect(did().slice(first)).not.toContain('way in');
    }
  });

  it('leaves nothing after a failure, wherever the worker dies', async () => {
    const failing = async () => {
      await world();
      w.cluster.fails.set(VERIFY, { exitCode: 1 });
    };
    await failing();
    expect(await w.drive()).toBe(S.FAILED);
    const total = w.life.calls;
    for (let dieAt = 1; dieAt <= total; dieAt++) {
      await failing();
      w.life.dieAt = dieAt;
      let state: S | null = null;
      for (let i = 0; i < 80 && state === null; i++) {
        try {
          state = await w.drive();
        } catch {
          w.revive();
        }
      }
      expect([dieAt, state]).toEqual([dieAt, S.FAILED]);
      expect(codeReleased()).toEqual([]);
      nothingLeft();
    }
  });
});

describe('data of the original asked for later', () => {
  const again = async (request: Partial<RealDataRequest> = {}) => {
    w.cluster.happened.length = 0;
    Object.assign(w.instance, {
      state: S.PREPARING,
      generation: w.instance.generation + 1,
      realData: {
        by: REQUESTER,
        confirmation: 'Shop',
        at: new Date().toISOString(),
        generation: w.instance.generation + 1,
        withoutAnonymization: true,
        ...request,
      },
      dataWanted: {
        again: { generation: w.instance.generation + 1, from: 'real' },
      },
    });
  };

  it('closes the addresses and stops everything before anything is copied', async () => {
    await world(ANONYMIZE + MIGRATE);
    Object.assign(w.instance, { realData: null, dataWanted: null });
    expect(await w.drive()).toBe(S.READY);
    await again();
    expect(await w.drive()).toBe(S.READY);
    const at = (what: RegExp) => did().findIndex((d) => what.test(d));
    expect(at(/^close addresses/)).toBe(0);
    for (const one of ['api', 'umami-umami', 'api-db', 'umami-db']) {
      const stopped = did().indexOf(`stop ${one}`);
      expect(stopped).toBeGreaterThan(-1);
      expect(stopped).toBeLessThan(at(/^drop/));
    }
    expect(at(/^drop/)).toBeLessThan(at(/^copy/));
    expect(at(/^copy/)).toBeLessThan(at(/^release api$|^release api x/));
    expect(did().at(-1)).toBe('publish');
    expect(data().started).toBe('restored');
  });

  it('starts over with what is asked after a failure, and not by trying again', async () => {
    await world();
    w.cluster.fails.set(VERIFY, { exitCode: 1 });
    expect(await w.drive()).toBe(S.FAILED);
    await expect(
      w.service.retry(USER, w.instance.projectId, INSTANCE, {
        dataChecked: true,
      }),
    ).rejects.toMatchObject({
      response: { code: 'STACK_INSTANCE_REAL_DATA_REMOVED' },
    });
    w.cluster.fails.clear();
    await again();
    expect(await w.drive()).toBe(S.READY);
    expect(view().state).toBe('ready');
  });

  it('is gone once the data is made again empty, and the network stays closed', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(view()).toMatchObject({ state: 'gone', databases: [] });
    expect(w.spaces.at(-1)).toEqual({ shared: [], untrusted: true });
  });
});

describe('steps, with one database copied and one that starts empty', () => {
  const REDIS = 'docker.io/library/redis:8-alpine';
  /** The PostgreSQL of the application starts empty, the Redis it also reads is copied. */
  const mixed = async (init: string, databases = MIXED) => {
    await world(init, { withoutAnonymization: true, databases });
    const labels = { 'flui.cloud/db-engine': 'redis' };
    w.recordOtherwise(({ components }) => {
      const cache = components.find((c) => c.name === 'umami-db');
      cache.image.ref = REDIS;
      Object.assign(cache.configuration, { labels });
      const api = components.find((c) => c.name === 'api');
      const linked = {
        app: cache.applicationId,
        key: 'POSTGRES_USER',
        after: '',
      };
      const sample = api.variables.find((v) => v.linked);
      api.variables.push({ ...sample, name: 'CACHE_USER', linked });
    });
    const row = w.tables.apps.find((a) => a.name === 'umami-db');
    Object.assign(row, {
      imageRef: REDIS,
      labels: { ...row.labels, ...labels },
    });
    w.cluster.original.says +=
      '\nFLUI_COPY_NAME=redis\nFLUI_COPY_VERSION=8.12.0';
  };
  const MIXED: RealDataRequest['databases'] = [
    { component: 'postgres', use: 'empty' },
    { component: 'umami-db', use: 'copy' },
  ];
  const migrate = (on: string, more = '') => `  - name: migrate
    run: npm run migrate
    on: [${on}]
${more}`;
  const ran = () => did().filter((d) => d === 'step npm run migrate').length;

  it.each([
    ['empty', 1],
    ['restored', 0],
  ])(
    'runs a command on `%s` by the database its check names',
    async (on, times) => {
      await mixed(
        migrate(on, '    verify: {service: db, sql: select 1, expect: "1"}\n'),
      );
      expect(await w.drive()).toBe(S.READY);
      expect(ran()).toBe(times);
    },
  );

  it('takes a command that names none for one of copied data', async () => {
    await mixed(migrate('empty'));
    expect(await w.drive()).toBe(S.READY);
    expect(ran()).toBe(0);
    await mixed(migrate('restored'));
    expect(await w.drive()).toBe(S.READY);
    expect(ran()).toBe(1);
  });

  it('does not count a step as anonymizing one database when it works on another and did not run', async () => {
    const init = `  - name: scrub
    sql: {service: umami-db, file: db/anonymize.sql}
    on: [restored]
    anonymizes: true
    verify: {service: db, sql: "select 0", expect: "0"}
`;
    const other: RealDataRequest['databases'] = [
      { component: 'postgres', use: 'copy' },
      { component: 'umami-db', use: 'empty' },
    ];
    await mixed(init, other);
    expect(await w.drive()).toBe(S.READY);
    expect(did()).not.toContain('step db/anonymize.sql');
    expect(view()).toMatchObject({
      choices: other,
      databases: [{ name: 'api-db', checkedBy: [] }],
      notAnonymized: true,
    });

    await mixed(init, other);
    delete w.instance.realData.withoutAnonymization;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/"postgres".*Nothing was copied/);
  });
});

describe('data of the original that was saved', () => {
  const saved = async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    const { projectId, versions } = w.instance;
    await w.service.update(USER, projectId, INSTANCE, versions, {
      saveData: true,
    });
    expect(await w.drive()).toBe(S.READY);
    await w.service.recreateData(USER, projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
  };

  it('is said to be there after the data is made again empty', async () => {
    await saved();
    expect(view()).toMatchObject({
      state: 'saved',
      saved: true,
      notAnonymized: true,
      copiedAt: expect.any(String),
    });
  });

  it('is put back only for who may copy it', async () => {
    await saved();
    w.access.refuses.add('data:copy');
    await expect(
      w.service.restoreSavedData(USER, w.instance.projectId, INSTANCE),
    ).rejects.toThrow('may not copy its data');
    w.access.refuses.clear();
    await w.service.restoreSavedData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(view()).toMatchObject({ state: 'ready', saved: true });
  });

  it('is put back even when the original is gone, for who could copy it', async () => {
    await saved();
    const back = (user: never = USER as never) =>
      w.service.restoreSavedData(user, w.instance.projectId, INSTANCE);
    const [first, ...others] = w.tables.apps.filter((a) => !a.stackInstanceId);
    first.deletedAt = new Date();
    w.access.refuses.add('data:copy');
    await expect(back()).rejects.toThrow('may not copy its data');
    w.access.refuses.clear();
    await back();
    expect(await w.drive()).toBe(S.READY);

    for (const app of [first, ...others]) {
      w.tables.apps.splice(w.tables.apps.indexOf(app), 1);
    }
    w.access.refuses.add('data:copy');
    await expect(back()).rejects.toThrow('data:copy');
    w.access.refuses.clear();
    await expect(
      back({ ...(USER as object), userId: 'service:ci' } as never),
    ).rejects.toThrow('only given to a person');
    await back();
    expect(await w.drive()).toBe(S.READY);
  });

  const saveFails = async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    w.cluster.fails.set('a save', { exitCode: 1 });
    const { projectId, versions } = w.instance;
    await w.service.update(USER, projectId, INSTANCE, versions, {
      saveData: true,
    });
  };
  const savedVolumes = () =>
    claims().filter((c) => SAVED_LABEL in c.metadata.labels);
  /** The first of its volumes is being saved. */
  const halfSaved = async () => {
    await saveFails();
    w.cluster.fails.clear();
    while (!did().some((d) => d.startsWith('save'))) {
      await w.executor.advance(INSTANCE);
      if (!did().some((d) => d.startsWith('save'))) w.settleReleases();
    }
    expect(savedVolumes().length).toBeGreaterThan(0);
    expect(data()).toMatchObject({ saving: { real: { state: 'ready' } } });
    expect(data().saved).toBeUndefined();
  };

  it('is said to be there from before a save begins, wherever the worker dies', async () => {
    await saveFails();
    const before = w.life.calls;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('could not be saved');
    const total = w.life.calls;
    let met = 0;
    for (let dieAt = before + 1; dieAt <= total; dieAt++) {
      await saveFails();
      w.life.dieAt = dieAt;
      await w.drive().catch(() => null);
      const isThere = savedVolumes().length > 0;
      if (isThere) met++;
      expect([dieAt, isThere && !view().saved]).toEqual([dieAt, false]);
      w.revive();
      w.cluster.fails.clear();
      await w.drive();
      expect([dieAt, savedVolumes().length > 0]).toEqual([
        dieAt,
        !!data().saved,
      ]);
    }
    expect(met).toBeGreaterThan(20);
    await halfSaved();
    data().real = undefined;
    expect(view()).toMatchObject({
      state: 'saved',
      saved: true,
      notAnonymized: true,
    });
  }, 120_000);

  it('leaves nothing of a save that did not come about', async () => {
    await saveFails();
    expect(await w.drive()).toBe(S.FAILED);
    expect(savedVolumes()).toEqual([]);
    expect(data().saving).toBeUndefined();
    expect(view()).toMatchObject({ state: 'ready', saved: false });
  });

  it('goes with the data when a save was only half done', async () => {
    await halfSaved();
    const generation = w.instance.generation + 1;
    Object.assign(w.instance, {
      generation,
      dataWanted: { again: { generation, from: 'empty' } },
    });
    expect(await w.drive()).toBe(S.READY);
    expect(savedVolumes()).toEqual([]);
    expect(data().saving).toBeUndefined();
    expect(view()).toMatchObject({ state: 'gone', saved: false });
  });

  it('goes with a copy that failed when a save was only half done', async () => {
    await halfSaved();
    const generation = w.instance.generation + 1;
    Object.assign(data(), {
      renewed: generation,
      real: { ...data().real, state: 'clearing', failure: 'It failed.' },
    });
    Object.assign(w.instance, { state: S.PREPARING, generation });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('was removed');
    expect(claims()).toEqual([]);
    expect(data().saving).toBeUndefined();
  });

  it('is what was saved once a save is whole', async () => {
    await halfSaved();
    expect(await w.drive()).toBe(S.READY);
    expect(data().saved.real).toMatchObject({ state: 'ready' });
    expect(data().saving).toBeUndefined();
  });

  it('is not said to be removed with a later copy that failed', async () => {
    await saved();
    const generation = w.instance.generation + 1;
    Object.assign(w.instance, {
      state: S.PREPARING,
      generation,
      realData: { ...w.instance.realData, generation },
      dataWanted: { again: { generation, from: 'real' } },
    });
    w.cluster.fails.set(VERIFY, { exitCode: 1 });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('What was saved of an earlier copy');
  });
});

describe('what its databases wrote down', () => {
  const since = () => Date.parse(data().linesFrom);

  it('is shown only from when the data was prepared and checked', async () => {
    await world();
    const before = Date.now();
    expect(await w.drive()).toBe(S.READY);
    expect(since()).toBeGreaterThanOrEqual(before);
  });

  it('is not shown from the time of a copy that was taken away, whichever way', async () => {
    await world();
    w.cluster.fails.set(VERIFY, { exitCode: 1 });
    expect(await w.drive()).toBe(S.FAILED);
    expect(since()).toBeGreaterThan(0);

    await world();
    expect(await w.drive()).toBe(S.READY);
    const ready = since();
    await new Promise((done) => setTimeout(done, 5));
    await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    expect(since()).toBeGreaterThan(ready);
  });
});

describe('a key limited to temporary instances', () => {
  const KEY = { userId: REQUESTER, temporaryInstancesOnly: true } as never;
  const bring = (user = KEY) => {
    const { projectId, versions } = w.instance;
    return w.service.update(user, projectId, INSTANCE, versions);
  };

  it('brings no other code to data that is as it is in the original', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    const { generation } = w.instance;
    await expect(bring()).rejects.toThrow('A person has to ask');
    expect(w.instance.generation).toBe(generation);
    await expect(bring(USER)).resolves.toBeDefined();
  });

  const id = () => w.instance.projectId;
  const path = '/projects/:projectId/stack-instances/:instanceId';
  const ACTS: Record<string, (user: never) => Promise<unknown>> = {
    [`PATCH ${path}`]: (user) => bring(user),
    [`POST ${path}/retry`]: (user) => w.service.retry(user, id(), INSTANCE),
    [`POST ${path}/data/recreate`]: (user) =>
      w.service.recreateData(user, id(), INSTANCE),
    [`POST ${path}/data/restore`]: (user) =>
      w.service.restoreSavedData(user, id(), INSTANCE),
    [`POST ${path}/sleep`]: (user) => w.sleep.sleep(user, id(), INSTANCE),
    [`POST ${path}/wake`]: (user) => w.sleep.wake(user, id(), INSTANCE),
    [`DELETE ${path}`]: (user) => w.service.remove(user, id(), INSTANCE),
  };

  it('is tried on every route it may use on an instance', () => {
    expect(Object.keys(ACTS).sort()).toEqual(
      Object.keys(INSTANCE_KEY_ROUTES)
        .filter((r) => r.includes('/stack-instances/:instanceId'))
        // Asked for each address, by what decides who enters there.
        .filter((r) => !r.endsWith('/address-keys'))
        .sort(),
    );
  });

  it.each(Object.keys(ACTS).filter((r) => !r.startsWith('DELETE')))(
    'does nothing with %s where that data is, or a key of the original',
    async (route) => {
      await world();
      expect(await w.drive()).toBe(S.READY);
      const { generation, realData } = w.instance;
      await expect(ACTS[route](KEY)).rejects.toThrow('A person has to ask');
      for (const databases of [data().real.databases]) {
        for (const of of databases) {
          data().real.checked[of] = [{ component: 'api', step: 'anonymize' }];
        }
      }
      w.instance.realData = { ...realData, carriesKeys: true };
      await expect(ACTS[route](KEY)).rejects.toThrow('A person has to ask');
      data().real.state = 'cleared';
      await expect(ACTS[route](KEY)).rejects.toThrow('A person has to ask');
      expect(w.instance.generation).toBe(generation);
    },
  );

  it('still reads how it is, gives it more time and removes it', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    const { data: seen } = await w.service.get(KEY, id(), INSTANCE);
    expect(seen.steps.length).toBeGreaterThan(0);
    const later = new Date(Date.now() + 3600e3);
    await expect(
      w.service.extend(KEY, id(), INSTANCE, later),
    ).resolves.toBeDefined();
    await expect(ACTS[`DELETE ${path}`](KEY)).resolves.toBeDefined();
  });

  it('brings none where that data is still to come', async () => {
    await world();
    await expect(bring()).rejects.toThrow('A person has to ask');
  });

  it('may once the data was made again empty', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    await w.service.recreateData(USER, w.instance.projectId, INSTANCE);
    expect(await w.drive()).toBe(S.READY);
    await expect(bring()).resolves.toBeDefined();
  });

  it('may where a step declared as anonymizing passed on every database', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    const { real } = data();
    for (const id of real.databases) {
      real.checked[id] = [{ component: 'api', step: 'anonymize' }];
    }
    await expect(bring()).resolves.toBeDefined();
  });
});

describe('the keys of the original', () => {
  it('are said to be still there when the data they came with is not', async () => {
    await world();
    w.sealAnswers({
      'umami-umami': {
        UMAMI_ADMIN_PASSWORD: { use: 'value', value: 'a new one' },
        TWO_FACTOR_ENCRYPTION_KEY: { use: 'source' },
      },
    });
    w.cluster.fails.set(VERIFY, { exitCode: 1 });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(
      /keeps.*: TWO_FACTOR_ENCRYPTION_KEY of "umami-umami"\./,
    );
  });

  const REENCRYPT = `  - name: reencrypt
    run: npm run migrate
    on: [restored]
`;

  it('are given once to the steps of copied data, and are gone before its code runs', async () => {
    await world(ANONYMIZE + REENCRYPT, {
      withoutAnonymization: true,
      reencrypt: [{ component: 'api', variable: 'SESSION_SECRET' }],
    });
    w.cluster.said.log = `using ${SECRETS.session}`;
    let given = false;
    let left = true;
    for (let i = 0; i < 60; i++) {
      const { againInMs } = await w.executor.advance(INSTANCE);
      const text = [...w.cluster.objects.values()]
        .filter(
          (o) => o.kind === 'Secret' && o.data?.['original.SESSION_SECRET'],
        )
        .map((o) => Buffer.from(o.data.main, 'base64').toString());
      if (text.length) {
        given = true;
        expect(text[0]).toContain('FLUI_ORIGINAL_SESSION_SECRET');
        expect(codeReleased()).toEqual([]);
      }
      if (codeReleased().length) left = left && text.length === 0;
      if (againInMs === null) break;
      w.settleReleases();
    }
    expect(w.instance.state).toBe(S.READY);
    expect(given).toBe(true);
    expect(left).toBe(true);
    expect(JSON.stringify(data())).not.toContain(SECRETS.session);
  });
});

describe('a database left empty beside copied ones', () => {
  const SEED = `  - name: seed
    sql: {service: db, file: db/seed.sql}
    on: [empty]
`;
  const CHOICE: Partial<RealDataRequest> = {
    withoutAnonymization: true,
    databases: [
      { component: 'postgres', use: 'empty' },
      { component: 'umami-db', use: 'copy' },
    ],
  };
  const start = async () => {
    await world(SEED + ANONYMIZE, CHOICE);
    w.cluster.files['db/seed.sql'] = 'INSERT INTO plans VALUES (1);';
  };
  const once = () => {
    expect(copies()).toHaveLength(1);
    expect(did().filter((d) => d === 'step db/seed.sql')).toHaveLength(1);
    expect(did()).not.toContain('step db/anonymize.sql');
    expect(data().real.databases).toHaveLength(1);
    expect(view().databases.map((d) => d.name)).toEqual(['umami-db']);
  };

  it('is prepared as a new one is, before any code runs', async () => {
    await start();
    expect(await w.drive()).toBe(S.READY);
    once();
    for (const release of codeReleased()) {
      expect(did().indexOf(release)).toBeGreaterThan(
        did().indexOf('step db/seed.sql'),
      );
    }
  });

  it('stays the choice, wherever the worker dies', async () => {
    await start();
    expect(await w.drive()).toBe(S.READY);
    const total = w.life.calls;
    for (let dieAt = 1; dieAt <= total; dieAt++) {
      await start();
      w.life.dieAt = dieAt;
      let state: S | null = null;
      for (let i = 0; i < 80 && state === null; i++) {
        try {
          state = await w.drive();
        } catch {
          w.revive();
        }
      }
      expect([dieAt, state]).toEqual([dieAt, S.READY]);
      once();
    }
  });

  it('needs no yes for data that is not copied', async () => {
    await world(SEED, {
      databases: [
        { component: 'postgres', use: 'copy' },
        { component: 'umami-db', use: 'empty' },
      ],
    });
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('"postgres"');
    expect(w.instance.lastError).not.toContain('umami');
  });
});
