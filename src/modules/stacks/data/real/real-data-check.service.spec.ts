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
import type { StackSnapshot } from '../../core/stack-snapshot.core';
import type { InstanceData } from '../instance-data.core';
import { RealCopyService } from './real-copy.service';
import type { RealDataAsk } from './real-data-check.service';
import { copiedIn } from './engines/engines.core';
import { AskedKey, DataChoice } from './real-data.core';
import { noteOf } from '../../core/copy-notes.core';
import { codedWords } from '../../testing/copy-note-words';
import { newData } from '../instance-data.core';

const USER = { userId: REQUESTER };
const SESSION = { component: 'api', variable: 'SESSION_SECRET' };
const TWO_FACTOR = {
  component: 'umami-umami',
  variable: 'TWO_FACTOR_ENCRYPTION_KEY',
};
const SURE: RealDataAsk = { confirm: 'Shop', withoutAnonymization: true };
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

let w: ExecutorWorld;
beforeEach(async () => {
  w = await executorWorld();
  Object.assign(w.cluster.files, {
    'flui.yaml': fluiYaml(ANONYMIZE),
    'db/anonymize.sql': 'UPDATE users SET email = id;',
  });
});

const place = () => ({
  projectId: w.instance.projectId,
  stackId: w.instance.stackId,
  clusterId: 'c1',
  origin: { via: 'api' as const },
});
const make = (ask: RealDataAsk, more: object = {}, user: object = USER) =>
  w.service.create(
    user as never,
    {
      ...place(),
      answers: {
        api: { STRIPE_KEY: { use: 'nothing' }, PARTNER_URL: { use: 'source' } },
      },
      realData: ask,
      ...more,
    } as never,
  );
const again = (ask: RealDataAsk, user: object = USER) =>
  w.service.recreateFromOriginal(
    user as never,
    w.instance.projectId,
    INSTANCE,
    ask,
  );
const key = (of: object, use: AskedKey['use']) => ({ ...of, use }) as AskedKey;
const reasons = async (asked: Promise<unknown>): Promise<string> => {
  const error = await asked.then(
    () => null,
    (e) => e,
  );
  return JSON.stringify(error?.response ?? error?.message ?? error);
};

const foreseen = async (dataKeys: AskedKey[] = []) =>
  (
    await w.service.foreseeFromOriginal(
      USER as never,
      w.instance.projectId,
      INSTANCE,
      { dataKeys },
    )
  ).foreseen;

describe('asking for the data of the original', () => {
  it('is recorded with who asked, what they typed and what they accepted', async () => {
    await make({ ...SURE, keyId: 'k1' });
    const [asked] = w.admission.asked;
    expect(asked.realData).toEqual({
      by: REQUESTER,
      keyId: 'k1',
      confirmation: 'Shop',
      at: expect.any(String),
      withoutAnonymization: true,
      databases: [
        { component: 'postgres', use: 'copy' },
        { component: 'umami-db', use: 'copy' },
      ],
    });
    expect(w.access.copied.length).toBeGreaterThan(0);
  });

  it.each([
    ['nothing typed', {}],
    ['another name', { confirm: 'shop' }],
  ])('is refused with %s', async (_what, typed) => {
    const asked = make({ withoutAnonymization: true, ...typed });
    expect(await reasons(asked)).toContain('Type the name of the stack');
    expect(w.admission.asked).toEqual([]);
  });

  it('is refused to who may not copy it, before anything is said of the data', async () => {
    w.access.refuses.add('data:copy');
    w.cluster.original.down.add(w.tables.apps[0].id);
    expect(await reasons(make({}))).toContain('may not copy its data');
    expect(await reasons(again({}))).toContain('may not copy its data');
  });

  it.each([
    ['a service', { userId: null }, 'only given to a person'],
    [
      'a key limited to temporary instances',
      { ...USER, temporaryInstancesOnly: true },
      'limited to temporary instances',
    ],
  ])('is refused to %s', async (_who, user, why) => {
    expect(await reasons(again(SURE, user))).toContain(why);
  });

  describe('into one that is there already', () => {
    const replaced = async () =>
      (await foreseen()).noted.filter((n) => n.code === 'data_replaced');

    it('says that what is in it now goes, whatever is chosen for each', async () => {
      expect(await replaced()).toEqual([
        noteOf(
          'data_replaced',
          'What is in "postgres", "umami-db" of this copy now is removed first, and does not come back.',
        ),
      ]);
    });

    it('says nothing of it once what was copied is gone', async () => {
      const real = { state: 'cleared', databases: [], checked: {} };
      w.instance.data = { ...newData('restored'), real } as never;
      expect(await replaced()).toEqual([]);
    });
  });

  it('says which databases of the same server are not copied', async () => {
    w.cluster.original.says += '\nFLUI_COPY_LEFT_OUT=old, test';
    expect(codedWords((await foreseen()).noted).join('\n')).toContain(
      'only the database "shop" is copied. These of the same server are not: old, test.',
    );
  });

  it('says what of a database will not be copied', async () => {
    const look = RealCopyService.prototype.look;
    const spied = jest
      .spyOn(RealCopyService.prototype, 'look')
      .mockImplementation(async function (...asked) {
        return {
          ...(await look.apply(this, asked)),
          noted: [noteOf('left_out', 'these buckets are not copied')],
        };
      });
    try {
      const { noted } = await foreseen();
      expect(noted).toContainEqual(
        noteOf('left_out', '"umami-db": these buckets are not copied'),
      );
    } finally {
      spied.mockRestore();
    }
  });

  it('needs its own yes for each database nobody makes anonymous', async () => {
    const said = await reasons(make({ confirm: 'Shop' }));
    expect(said).toContain('umami-db');
    expect(said).not.toContain('postgres:');
    expect(said).toContain('declared as anonymizing');
  });

  it('takes no step for an anonymization that does not say it is one', async () => {
    w.cluster.files['flui.yaml'] = fluiYaml(
      ANONYMIZE.replace('    anonymizes: true\n', ''),
    );
    const said = await reasons(make({ confirm: 'Shop' }));
    expect(said).toContain('postgres: No step');
  });

  it('is refused where the instance would not be closed off', async () => {
    w.space.isolated = false;
    expect(await reasons(make(SURE))).toContain('not confirmed to keep');
  });

  it('is refused when it does not fit, does not run or cannot be read', async () => {
    w.cluster.original.says = w.cluster.original.says.replace(
      /BYTES=\d+/,
      `BYTES=${40 * 1024 ** 3}`,
    );
    expect(await reasons(make(SURE))).toContain('needs a volume of at least');
    for (const app of w.tables.apps) w.cluster.original.down.add(app.id);
    expect(await reasons(make(SURE))).toContain('postgres');
    expect(w.admission.asked).toEqual([]);
  });

  it('is not tried on a database whose live copy Flui does not know how to make', () => {
    const snapshot = w.copies.unseal(w.instance.snapshotSealed);
    const names = () => copiedIn(snapshot).map((c) => c.name);
    expect(names().sort()).toEqual(['api-db', 'umami-db']);
    const { configuration } = snapshot.components.find(
      (c) => c.name === 'api-db',
    );
    Object.assign(configuration, {
      labels: { 'flui.cloud/db-engine': 'rabbitmq' },
    });
    expect(names()).toEqual(['umami-db']);
  });

  it('gives back the one there is for the same key only when it has data of the original', async () => {
    w.instance.originKey = 'ci-7';
    expect(await reasons(make(SURE, { originKey: 'ci-7' }))).toContain(
      'made without the data of the original',
    );
    w.instance.realData = { by: REQUESTER } as never;
    expect(await make(SURE, { originKey: 'ci-7' })).toMatchObject({
      created: false,
    });
  });
});

describe('asking for it in an instance that is there', () => {
  it('is one request, however many ask, and it is the last one that counts', async () => {
    await w.drive();
    const both = await Promise.allSettled([again(SURE), again(SURE)]);
    expect(both.map((b) => b.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(w.instance).toMatchObject({
      state: S.PREPARING,
      generation: 2,
      realData: { generation: 2, confirmation: 'Shop' },
      dataWanted: { again: { generation: 2, from: 'real' } },
    });
    expect(await w.drive()).toBe(S.READY);
    const { real } = (w.instance as unknown as { data: InstanceData }).data;
    expect(real).toMatchObject({ state: 'ready', generation: 2 });
    const attempt = w.attemptsOf().at(-1);
    expect(attempt.metadata.realData).toMatchObject({
      by: REQUESTER,
      confirmation: 'Shop',
      withoutAnonymization: true,
    });
  });

  it('does not change which keys it was made with', async () => {
    await w.drive();
    expect(
      await reasons(
        again({ ...SURE, dataKeys: [key(TWO_FACTOR, 'original')] }),
      ),
    ).toContain('made with a key of its own');
  });
});

describe('the keys some of the data can only be read with', () => {
  it('are in the plan, new unless something else is chosen', async () => {
    const { keys, noted } = await foreseen();
    expect(keys).toEqual([
      expect.objectContaining({ ...TWO_FACTOR, use: 'new' }),
    ]);
    expect(codedWords(noted).join(' ')).toContain(
      'can no longer be read there',
    );
  });

  it('are not all Flui can tell, so the other new secrets are named', async () => {
    const { noted } = await foreseen();
    const others = codedWords(noted).filter((n) =>
      n.includes('new in the copy too'),
    );
    expect(others).toEqual([
      expect.stringContaining('SESSION_SECRET of "api"'),
    ]);
    expect(others[0]).not.toContain('TWO_FACTOR_ENCRYPTION_KEY');
  });

  it('come with a word on later commits when it runs a pull request', async () => {
    const about = async () =>
      codedWords((await foreseen()).noted).filter((n) =>
        n.includes('pull request'),
      );
    expect(await about()).toEqual([]);
    w.instance.versions = [
      {
        component: 'api',
        from: 'pull_request',
        ref: '7',
        commit: 'c'.repeat(40),
        image: { ref: 'ghcr.io/acme/api:pr', digest: 'sha256:1' },
      },
    ];
    expect(await about()).toEqual([expect.stringContaining('a person asks')]);
  });

  it('go into the copy only when each one is asked for', async () => {
    await make({ ...SURE, dataKeys: [key(TWO_FACTOR, 'original')] });
    const [{ answersSealed }] = w.admission.asked;
    expect(answersSealed).toBeTruthy();
    expect(w.admission.asked[0].realData).toMatchObject({ carriesKeys: true });
    expect(JSON.stringify(w.admission.asked)).not.toContain(
      SECRETS.umamiTwoFactor,
    );
  });

  it('are not a way to take any other secret along', async () => {
    const stripe = { component: 'api', variable: 'STRIPE_KEY' };
    expect(
      await reasons(
        make({ ...SURE, dataKeys: [key(stripe, 'original')] }, { answers: {} }),
      ),
    ).toContain('not a variable that holds a key of the data');
  });

  it('are written again only where a command of copied data can do it', async () => {
    const asked = { ...SURE, dataKeys: [key(TWO_FACTOR, 'reencrypt')] };
    expect(await reasons(make(asked))).toContain(
      'nothing would write its data',
    );
    expect(
      await reasons(make({ ...SURE, dataKeys: [key(SESSION, 'reencrypt')] })),
    ).toContain('not a variable that holds a key of the data');
  });

  it('are asked about again right before the copy is given them', async () => {
    await make({ ...SURE, dataKeys: [key(TWO_FACTOR, 'original')] });
    const [{ realData, answersSealed }] = w.admission.asked;
    Object.assign(w.instance, {
      realData: { ...realData, generation: 1 },
      answersSealed,
      dataWanted: { again: { generation: 1, from: 'real' } },
    });
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.own()).toEqual([]);
    expect(w.instance.lastError).toContain('may not copy its data');
  });
});

describe('choosing which data is copied', () => {
  /** The database of umami, as if it had been a Redis. */
  const withRedis = (snapshot: StackSnapshot) => {
    const cache = snapshot.components.find((c) => c.name === 'umami-db');
    cache.image.ref = 'docker.io/library/redis:8-alpine';
    (cache.configuration as { labels: object }).labels = {
      'flui.cloud/db-engine': 'redis',
    };
    return snapshot;
  };
  const sealWithRedis = () => {
    const snapshot = w.copies.unseal(w.instance.snapshotSealed);
    w.instance.snapshotSealed = w.copies.seal(withRedis(snapshot));
    const [row] = w.tables.apps.filter((a) => a.name === 'umami-db');
    Object.assign(row, {
      imageRef: 'docker.io/library/redis:8-alpine',
      labels: { ...row.labels, 'flui.cloud/db-engine': 'redis' },
    });
  };
  const foresee = (databases?: DataChoice[], dataKeys: AskedKey[] = []) =>
    w.service
      .foreseeFromOriginal(USER as never, w.instance.projectId, INSTANCE, {
        databases,
        dataKeys,
      })
      .then((r) => r.foreseen);
  const empty = (component: string): DataChoice => ({
    component,
    use: 'empty',
  });
  const copy = (component: string): DataChoice => ({ component, use: 'copy' });

  it('copies all of it unless something else is chosen', async () => {
    const { choices, databases } = await foresee();
    expect(choices).toMatchObject([
      { ...copy('postgres'), engine: 'postgres', confirm: null },
      { ...copy('umami-db'), engine: 'postgres', confirm: null },
    ]);
    expect(databases).toHaveLength(2);
  });

  it('counts nothing of what starts empty: no room, no consent, no key, no permission', async () => {
    w.tables.apps
      .filter((a) => a.name === 'umami-db')
      .forEach((a) => w.cluster.original.down.add(a.id));
    expect((await foresee()).refused).not.toEqual([]);
    const [db] = w.tables.apps.filter((a) => a.name === 'umami-db');
    w.access.refuses.add(`data:copy ${db.componentName}`);
    await expect(foresee()).rejects.toThrow();
    const chosen = await foresee([empty('umami-db')]);
    expect(chosen).toMatchObject({
      refused: [],
      notAnonymized: [],
      keys: [],
      startsEmpty: expect.arrayContaining(['umami-db']),
    });
    expect(chosen.databases.map((d) => d.name)).toEqual(['postgres']);
    await make({
      confirm: 'Shop',
      databases: [copy('postgres'), empty('umami-db')],
    });
    expect(w.admission.asked[0].realData).toMatchObject({
      databases: [copy('postgres'), empty('umami-db')],
    });
    expect(w.admission.asked[0].realData).not.toHaveProperty(
      'withoutAnonymization',
    );
  });

  it.each(['made', 'there already'])(
    'is not taken by halves for one that is %s: what was left out may never have been shown',
    async (which) => {
      if (which !== 'made') await w.drive();
      const ask = (databases: DataChoice[]) =>
        (which === 'made' ? make : again)({ ...SURE, databases });
      const said = await reasons(ask([copy('postgres')]));
      expect(said).toContain('Nothing is said of \\"umami-db\\"');
      await ask([copy('postgres'), empty('umami-db')]);
      await w.drive();
      await ask([]);
    },
  );

  it('starts Redis empty and says why, and what changes when it is copied', async () => {
    sealWithRedis();
    const left = await foresee();
    expect(left.choices[1]).toMatchObject({
      ...empty('umami-db'),
      engine: 'redis',
      confirm: null,
      origins: ['live'],
    });
    expect(left.notAnonymized).toEqual([]);
    expect(codedWords(left.noted).join('\n')).toMatch(
      /"umami-db" starts empty unless you choose to copy it: it may hold work that waits/,
    );
    w.cluster.original.says +=
      '\nFLUI_COPY_NAME=redis\nFLUI_COPY_VERSION=8.12.0';
    const taken = await foresee([copy('umami-db')]);
    expect(taken.notAnonymized).toEqual(['umami-db']);
    expect(codedWords(taken.noted).join('\n')).toContain(
      'may do it a second time',
    );
    expect(codedWords(taken.noted).join('\n')).not.toContain(
      'starts empty unless',
    );
  });

  it('never says that a step makes Redis anonymous', async () => {
    sealWithRedis();
    w.cluster.files['flui.yaml'] = fluiYaml(
      ANONYMIZE.replace('service: db', 'service: umami-db'),
    );
    w.cluster.original.says +=
      '\nFLUI_COPY_NAME=redis\nFLUI_COPY_VERSION=8.12.0';
    const { databases, notAnonymized } = await foresee([copy('umami-db')]);
    expect(databases.find((d) => d.name === 'umami-db').anonymizedBy).toEqual(
      [],
    );
    expect(notAnonymized).toContain('umami-db');
  });

  it('asks, before what was saved is put back, about what the saved copy was made of and no more', async () => {
    sealWithRedis();
    expect(await w.drive()).toBe(S.READY);
    const snapshot = w.copies.unseal(w.instance.snapshotSealed);
    const { projectId, clusterId } = w.instance;
    const askedFor = async (...names: string[]) => {
      w.access.copied.length = 0;
      const place = { id: INSTANCE, projectId, clusterId };
      const copied = names.map((n) => w.appOf(n)?.id ?? n);
      await w.realData.assertMayPutBack(USER as never, snapshot, place, copied);
      return w.access.copied
        .flat()
        .map(
          (id) => snapshot.components.find((c) => c.applicationId === id).label,
        );
    };
    expect(await askedFor('api-db')).toEqual(['postgres']);
    // With the key umami keeps in it.
    const all = ['postgres', 'umami-db', 'umami-umami'];
    expect((await askedFor('api-db', 'umami-db')).sort()).toEqual(all);
    expect((await askedFor('api-db', 'nobody knows it')).sort()).toEqual(all);
    // Filled once, and not among what Flui copies now.
    expect((await askedFor('api-db', 'api')).sort()).toEqual(all);
  });

  const reads = (component: string, ...more: string[]) => {
    w.recordOtherwise(({ components }) => {
      const api = components.find((c) => c.name === component);
      const sample = api.variables.find((v) => v.linked);
      for (const name of more) {
        const { applicationId: app } = components.find((c) => c.name === name);
        const linked = { app, key: 'POSTGRES_USER', after: '' };
        api.variables.push({ ...sample, name: 'OTHER_USER', linked });
      }
    });
  };
  const skipped = async (databases?: DataChoice[]) =>
    codedWords((await foresee(databases)).noted).filter((n) =>
      n.includes('will not run'),
    );

  it('says which steps will not run because one database is copied and another is not, and why', async () => {
    reads('api', 'umami-db');
    w.cluster.files['flui.yaml'] = fluiYaml(`${ANONYMIZE}  - name: seed
    run: npm run seed
    on: [empty]
  - name: schema
    run: npm run schema
    on: [empty]
    verify: {service: db, sql: select 1, expect: "1"}
`);
    expect(await skipped()).toEqual([]);
    const notes = await skipped([empty('postgres')]);
    expect(notes).toEqual([
      expect.stringMatching(
        /"anonymize" of "api".*only for copied data, and "postgres" starts empty/,
      ),
      expect.stringMatching(
        /"seed" of "api".*only for new data.*reads "umami-db", which is copied. "postgres" starts without/,
      ),
    ]);
  });

  it('is refused before anything is stopped when a command would run on a volume of its own', async () => {
    const own = { workloadKind: 'StatefulSet', volumes: [{ name: 'files' }] };
    Object.assign(w.api, own);
    const migrate = (on: string) => {
      w.cluster.files['flui.yaml'] = fluiYaml(
        `${ANONYMIZE}  - name: migrate\n    run: npm run migrate\n    on: [${on}]\n`,
      );
    };
    const why = /migrate.{1,2} is a command.*on the volume of this component/;
    migrate('restored');
    expect((await foresee()).refused).toEqual([
      { component: 'api', field: null, reason: expect.stringMatching(why) },
    ]);
    for (const asked of [make(SURE), again(SURE)]) {
      expect(await reasons(asked)).toMatch(why);
    }
    migrate('update');
    expect((await foresee()).refused).toEqual([]);
    migrate('restored');
    Object.assign(w.api, { workloadKind: 'Deployment' });
    expect((await foresee()).refused).toEqual([]);
  });

  it('counts no command that would not run as one that writes the data again', async () => {
    const [umami] = w.tables.apps.filter((a) => a.name === 'umami-umami');
    expect(umami).toBeDefined();
    const plans = w.plans;
    const planOf = plans.planOf.bind(plans);
    plans.planOf = (async (...asked: Parameters<typeof planOf>) =>
      (asked[1] as { name: string }).name === 'umami-umami'
        ? {
            digest: 'd',
            steps: [
              {
                name: 'again',
                run: 'npm run again',
                on: ['restored'],
                verify: { service: 'postgres', sql: 'select 1', expect: '1' },
              },
            ],
          }
        : planOf(...asked)) as never;
    const ask = [key(TWO_FACTOR, 'reencrypt')];
    const why = async (databases: DataChoice[]) =>
      (await foresee(databases, ask)).refused.map((r) => r.reason).join();
    expect(await why([])).toBe('');
    expect(await why([empty('postgres')])).toContain('no command that would');
  });

  it('says that a server may be added while it waits for room, where Flui does that', async () => {
    const adds = async () =>
      codedWords((await foresee()).noted)
        .join()
        .includes('adds servers by itself');
    expect(await adds()).toBe(false);
    w.tables.clusters[0].autoscalingEnabled = true;
    expect(await adds()).toBe(true);
  });

  it('is refused when nothing would be copied, with where to go instead', async () => {
    const none = [empty('postgres'), empty('umami-db')];
    const { refused, choices } = await foresee(none);
    expect(choices).toHaveLength(2);
    expect(refused).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('without the data of the original'),
      }),
    ]);
    expect(await reasons(make({ ...SURE, databases: none }))).toContain(
      'nothing would be copied',
    );
    expect(w.admission.asked).toEqual([]);
  });

  it.each([
    ['is not there', [empty('nobody')], 'There is no \\"nobody\\"'],
    ['holds nothing Flui copies', [copy('api')], 'The data of \\"api\\"'],
    ['is there twice', [copy('postgres'), empty('postgres')], 'twice'],
  ])('names a component that %s', async (_what, databases, why) => {
    for (const asked of [
      foresee(databases),
      make({ ...SURE, databases }),
      again({ ...SURE, databases }),
    ]) {
      const error = await asked.then(
        () => null,
        (e) => e,
      );
      expect(error?.getStatus()).toBe(400);
      expect(JSON.stringify(error.message)).toContain(why);
    }
  });

  it('takes no key of the original for what starts empty', async () => {
    const databases = [empty('umami-db')];
    const { refused } = await foresee(databases, [key(TWO_FACTOR, 'original')]);
    expect(refused).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('starts empty in the copy'),
      }),
    ]);
    const left = await foresee(databases, [key(TWO_FACTOR, 'new')]);
    expect(left.refused).toEqual([]);
  });

  it('is said in the plan that the copy may have to wait for room', async () => {
    expect(codedWords((await foresee()).noted).join('\n')).toContain(
      'waits for up to 30 minutes',
    );
  });
});
