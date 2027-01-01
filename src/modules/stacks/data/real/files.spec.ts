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
import {
  asKnown,
  connectsByFile,
  LINKED,
  originalRuns,
  passwordsKnown,
  saysItsAddress,
  withFiles,
  withUnknownFiles,
} from '../../testing/files-world';
import { originalLives } from '../../testing/stop-world';
import { sentWith } from '../../testing/data-world';
import {
  SECRETS,
  STACK_ID,
  seal,
  unseal,
} from '../../testing/stack-copy-world';
import {
  chosenDataClause,
  dataClause,
  realDataAskOf,
  takesItAsItIs,
} from '../../dto/stack-real-data.dto';
import type { InstanceData } from '../instance-data.core';
import type { DataChoice } from './real-data.core';
import { codedWords } from '../../testing/copy-note-words';

const USER = { userId: REQUESTER } as never;
const APP = 'umami-umami';
const FILES: DataChoice = { component: APP, use: 'copy' };
const REST: DataChoice[] = [
  { component: 'postgres', use: 'copy' },
  { component: 'umami-db', use: 'copy' },
];

let w: ExecutorWorld;
const did = () => w.cluster.happened;
const data = () => (w.instance as unknown as { data: InstanceData }).data;
const world = async (
  databases: DataChoice[] = [...REST, FILES],
  original = withFiles,
) => {
  w = await executorWorld({ original });
  originalRuns(
    w.cluster,
    w.tables.apps.filter((a) => a.stackId === STACK_ID && !a.stackInstanceId),
  );
  did().length = 0;
  w.cluster.made.length = 0;
  Object.assign(w.instance, {
    realData: {
      by: REQUESTER,
      confirmation: 'Shop',
      at: new Date().toISOString(),
      generation: 1,
      withoutAnonymization: true,
      databases,
    },
    dataWanted: { again: { generation: 1, from: 'real' } },
  });
};
const files = (name: string, place?: string) =>
  w.cluster.made
    .filter(
      (o) => o.kind === 'Secret' && (!place || o.metadata.namespace === place),
    )
    .flatMap((o) =>
      o.data?.[name] ? [Buffer.from(o.data[name], 'base64').toString()] : [],
    );
const jobs = () => w.cluster.made.filter((o) => o.kind === 'Job');
const mounts = (job: any) => {
  const { containers, volumes } = job.spec.template.spec;
  return containers[0].volumeMounts
    .filter((m: any) => /^\/(from|to)\//.test(m.mountPath))
    .map((m: any) => ({
      at: m.mountPath,
      readOnly: !!m.readOnly,
      claim: volumes.find((v: any) => v.name === m.name).persistentVolumeClaim
        .claimName,
    }));
};
const sender = () =>
  jobs().find((j) => mounts(j).some((m: any) => m.at === '/from/0'));
const receiver = () =>
  jobs().find((j) => mounts(j).some((m: any) => m.at === '/to/0'));
const driven = async () => {
  let state: S | null = null;
  for (let i = 0; i < 80 && state === null; i++) {
    try {
      state = await w.drive();
    } catch {
      w.revive();
    }
  }
  return state;
};
const nothingLeft = () => {
  const own = [...w.cluster.objects.values()].filter((o) => {
    if (o.kind === 'PersistentVolumeClaim') {
      return w.own().some((a) => a.id === o.metadata.labels?.['flui-app-id']);
    }
    return ['Job', 'Secret', 'Service', 'NetworkPolicy'].includes(o.kind);
  });
  expect(own.map((o) => `${o.kind}/${o.metadata.name}`)).toEqual([]);
};

afterEach(asKnown);

describe('the files of an application of the original', () => {
  it('start empty unless somebody asks for them', async () => {
    await world(REST);
    expect(await w.drive()).toBe(S.READY);
    expect(sender()).toBeUndefined();
    expect(data().real.databases).toHaveLength(2);
  });

  it('are there before anything of the copy starts', async () => {
    await world();
    expect(await w.drive()).toBe(S.READY);
    expect(did().filter((d) => d.startsWith('copy'))).toHaveLength(4);
    const first = did().findIndex((d) => d.startsWith('release'));
    expect(did().indexOf('no way in')).toBeLessThan(first);
    expect(data().real.copied).toHaveLength(3);
  });

  it('are read where they are and never written there', async () => {
    await world();
    await w.drive();
    const job = sender();
    expect(job.metadata.namespace).toBe('p-shop');
    expect(mounts(job)).toEqual([
      { at: '/from/0', readOnly: true, claim: 'umami-a7b8c9-umami-files' },
      { at: '/from/1', readOnly: true, claim: 'umami-a7b8c9-umami-more' },
    ]);
    const { affinity, containers } = job.spec.template.spec;
    expect(JSON.stringify(affinity)).toContain('"n7"');
    expect(containers[0].envFrom).toEqual([]);
    const app = w.appOf(APP);
    expect(receiver().metadata.namespace).toBe('i-shop-c0d3x1');
    expect(mounts(receiver())).toEqual([
      { at: '/to/0', readOnly: false, claim: `${app.slug}-files` },
      { at: '/to/1', readOnly: false, claim: `${app.slug}-more` },
    ]);
  });

  it('leave none of the words of the original behind, also when Flui never comes back', async () => {
    await world();
    await w.drive();
    const secrets = w.cluster.made.filter((o) =>
      /^flui-copy-/.test(o.kind === 'Secret' ? o.metadata.name : ''),
    );
    expect(secrets).toHaveLength(4);
    for (const { metadata } of secrets) {
      const job = jobs().find((j) => j.metadata.name === metadata.name);
      expect(metadata.ownerReferences).toEqual([
        expect.objectContaining({ kind: 'Job', uid: job.metadata.uid }),
      ]);
      expect(job.spec.ttlSecondsAfterFinished).toBe(24 * 3600);
      expect(job.spec.activeDeadlineSeconds).toBeGreaterThan(0);
    }
  });

  it('are written on the volumes a stateful application will find, whatever makes them', async () => {
    await world([...REST, FILES], (made) => {
      withFiles(made);
      const app = made.tables.apps.find((a) => a.componentName === APP);
      app.workloadKind = 'StatefulSet';
    });
    expect(await w.drive()).toBe(S.READY);
    const { id, slug } = w.appOf(APP);
    expect(mounts(receiver()).map((m: any) => m.claim)).toEqual([
      `files-${slug}-0`,
      `more-${slug}-0`,
    ]);
    const made = w.cluster.made.filter(
      (o) =>
        o.kind === 'PersistentVolumeClaim' &&
        o.metadata.labels?.['flui-app-id'] === id,
    );
    expect(
      made.map((o) => [o.metadata.name, o.spec.resources.requests.storage]),
    ).toEqual([
      [`files-${slug}-0`, '10Gi'],
      [`more-${slug}-0`, '1Gi'],
    ]);
  });

  it.each([
    ['2', '4Gi', { cpu: '2', memory: '4Gi' }],
    ['100m', '128Mi', { cpu: '500m', memory: '512Mi' }],
  ])(
    'are taken in by what asks for as much as the application, %s and %s',
    async (cpu, memory, limits) => {
      await world([...REST, FILES], (made) => {
        withFiles(made);
        const app = made.tables.apps.find((a) => a.componentName === APP);
        app.resources = {
          cpu: { request: cpu, limit: cpu },
          memory: { request: memory, limit: memory },
        };
      });
      expect(await w.drive()).toBe(S.READY);
      const [{ resources }] = receiver().spec.template.spec.containers;
      expect(resources).toEqual({
        requests: expect.objectContaining({ cpu, memory }),
        limits,
      });
    },
  );

  it('reach the copy through one way in, open to that one job', async () => {
    await world();
    await w.drive();
    const run = data().runs.find((r) => r.receives);
    const rule = w.cluster.made.find(
      (o) =>
        o.kind === 'NetworkPolicy' && o.metadata.name === `flui-copy-${run.id}`,
    );
    expect(rule.spec).toMatchObject({
      podSelector: {
        matchLabels: { 'flui.cloud/instance-data': `${run.id}-to` },
      },
      ingress: [
        {
          from: [
            {
              podSelector: {
                matchLabels: { 'flui.cloud/instance-data': run.id },
              },
            },
          ],
          ports: [{ port: 7070 }],
        },
      ],
    });
    const [here, there] = [
      files('token', 'p-shop'),
      files('token', 'i-shop-c0d3x1'),
    ];
    expect(here).toHaveLength(1);
    expect(here).toEqual(there);
    expect(JSON.stringify(jobs())).not.toContain(here[0]);
  });

  it('are searched beside the original, and no password of it gets in the copy', async () => {
    await world();
    await w.drive();
    const [needles] = files('needles', 'p-shop').map((n) => JSON.parse(n));
    const read = (all: string[]) =>
      all.map((n) => Buffer.from(n, 'base64').toString());
    expect(read(needles.ADDRESSES)).toEqual(
      expect.arrayContaining([
        'umami-a7b8c9-db-svc',
        'postgres-q1w2e3-r4t5y6-svc',
      ]),
    );
    expect(read(needles.ADDRESSES)).toContain('umami-a7b8c9-db-pooler');
    expect(read(needles.PASSWORDS)).toContain(SECRETS.umamiDb);
    expect(files('needles', 'i-shop-c0d3x1')).toEqual([]);
    const inside = w.cluster.made.filter(
      (o) => o.metadata.namespace !== 'p-shop',
    );
    for (const secret of [SECRETS.umamiDb, SECRETS.dbPassword]) {
      const said = JSON.stringify([inside, jobs()]);
      expect(said).not.toContain(secret);
      expect(said).not.toContain(Buffer.from(secret).toString('base64'));
    }
  });

  it('are searched for every password of it, marked as secret or not, wherever it is kept', async () => {
    await world();
    const apps = w.tables.apps.filter(
      (a) => a.stackId === STACK_ID && !a.stackInstanceId,
    );
    const api = apps.find((a) => a.componentName === 'api');
    api.env = [
      ...api.env,
      { name: 'REDIS_PASSWORD', value: 'plain-redis-pw', secret: false },
      { name: 'LOG_LEVEL', value: 'not-a-password', secret: false },
      ...Object.entries({
        OTHER_KEY: 'of-no-volume',
        DATABASE: 'host=db password=in-a-line dbname=shop',
        ORDERS_DB: 'shop:in-an-address@tcp(db:3306)/shop',
        ENCRYPTION_KEY_DB: 'k3y-of-the-db',
        API_TOKEN_USER: 't0ken-of-a-user',
        DB_USER: 'only-a-user-1',
        MONGO_URL: 'mongodb://app:pw-of-m%40ny@m1:27017,m2:27017/x',
        PG_URL: 'postgres://app:pw#of/pg-1@db/x',
        REDIS_NET: 'cache:6379,password=pw-of-net,ssl=True',
        MSSQL: 'Server=db;Password="pw-of mssql";Encrypt=no',
        ORACLE: 'shop/pw-of-ora@db:1521/x',
        AS_JSON: '{"user":"a","password":"pw-in-json"}',
        AS_LINK: 'https://api.test/?user=a&password=pw-in-link',
        BUS: 'Endpoint=sb://x/;SharedAccessKey=pw-of-bus=;Path=y',
        QUOTED: "host=db password='it''s-quoted'",
        TWO_AT: 'mongodb://app:pw-before@m1,m2/x?appName=@acct@',
        TWO_IN_JSON:
          '{"a":{"password":"pw-the-first"},"b":{"pass":"pw-the-second"}}',
        OAUTH: '{"client_secret":"pw-of-\\u0040client"}',
        SETTINGS: 'PORT=80\nDATABASE_URL=postgres://u:pw-in-lines@h/x\nA=b',
        TWO_PLACES: 'nats://a:pw-of-one@n1:4222, nats://b:pw-of-two@n2:4222',
      }).map(([name, value]) => ({ name, value: seal(value), secret: true })),
    ];
    passwordsKnown(w.cluster, apps);
    expect(await w.drive()).toBe(S.READY);
    const [needles] = files('needles', 'p-shop').map((n) => JSON.parse(n));
    const words = needles.PASSWORDS.map((n: string) =>
      Buffer.from(n, 'base64').toString(),
    );
    expect(words).toEqual(
      expect.arrayContaining([
        'plain-redis-pw',
        'of-no-volume',
        'in-a-line',
        'pw-of-m@ny',
        'pw#of/pg-1',
        'pw-of-net',
        'pw-of mssql',
        'pw-of-ora',
        'pw-in-json',
        'pw-in-link',
        'pw-of-bus=',
        "it's-quoted",
        'pw-before',
        'pw-the-first',
        'pw-the-second',
        'pw-of-@client',
        'pw-of-one',
        'pw-in-lines',
        'pw-of-two',
        'in-an-address',
        'k3y-of-the-db',
        't0ken-of-a-user',
        LINKED,
        'l1nked/passw0rd',
      ]),
    );
    expect(words).not.toContain('not-a-password');
    expect(words).not.toContain('only-a-user-1');
  });

  it('are thrown away when what they hold was never said', async () => {
    await world();
    w.cluster.said.noPod = true;
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('it is not known what it holds');
    expect(did().filter((d) => d.startsWith('release'))).toEqual([]);
    nothingLeft();
  });

  it('say how many lead back to the original, never which', async () => {
    await world();
    w.cluster.said.sent = sentWith({ ADDRESSES: 2, CHANGED: 1 });
    expect(await w.drive()).toBe(S.READY);
    const { log } = data().runs.find((r) => r.receives);
    expect(log).toContain('3 files, 2 MB.');
    expect(log).toContain('2 files have the address of a part of the original');
    expect(log).toContain('1 file never stopped changing');
  });

  it('make an application that goes by them use the database of the copy', async () => {
    connectsByFile();
    await world();
    expect(await w.drive()).toBe(S.READY);
    const { env } = w.appOf(APP);
    const value = (name: string) => env.find((v) => v.name === name)?.value;
    expect(value('NC_url')).toBeTruthy();
    expect(value('NC_url')).toBe(value('DATABASE_URL'));
    expect(env.filter((v) => v.name === 'NC_url')).toHaveLength(1);
  });

  describe('of an application whose database says where it answers', () => {
    const URL = 'https://stats-c0d3x1.preview.example.org';
    const SET = `HOME=${URL}; SITE=${URL};`;
    const extra = async (own?: object, path = '/') => {
      saysItsAddress();
      await world(REST, (original) => {
        withFiles(original);
        const app = original.tables.apps.find((a) => a.componentName === APP);
        if (own) app.env = [...app.env, { name: 'EXTRA', ...own }] as never;
        original.tables.endpoints.find(
          (e) => e.fqdn === 'stats.example.com',
        ).routePath = path;
      });
      expect(await w.drive()).toBe(S.READY);
      return w.appOf(APP).env.filter((v) => v.name === 'EXTRA');
    };

    it('is told the address of the copy before it starts', async () => {
      expect(await extra()).toEqual([{ name: 'EXTRA', value: SET }]);
    });

    it('keeps what was there, and has it when nobody gave a secret again', async () => {
      const [plain] = await extra({ value: 'DEBUG=1;' });
      expect(plain.value).toBe(`${SET}\nDEBUG=1;`);
      const [sealed] = await extra({ value: seal('DEBUG=1;'), secret: true });
      expect(sealed.pending).toBeUndefined();
      expect(unseal(sealed.value)).toBe(SET);
    });

    it('is left as it is when it already says one', async () => {
      const [said] = await extra({ value: 'HOME=its-own; SITE=too;' });
      expect(said.value).toBe('HOME=its-own; SITE=too;');
      const [half] = await extra({ value: 'SITE=its-own;' });
      expect(half.value).toBe(`HOME=${URL};\nSITE=its-own;`);
    });

    it('goes into code only as an address', async () => {
      const [within] = await extra(undefined, '/shop');
      expect(within.value).toBe(`HOME=${URL}/shop; SITE=${URL}/shop;`);
      const [bad] = await extra(undefined, "/x'); system('id'); //");
      expect(bad.value).toBe(SET);
    });
  });

  it('are named to whoever approves it', () => {
    const asked = { ...FILES, confirm: 'approximate' };
    expect(chosenDataClause({ databases: [...REST, asked] })).toContain(
      `the files of "${APP}" included, taken while it goes on using them and so not of one moment`,
    );
    expect(chosenDataClause({ databases: REST })).not.toContain('the files');
    expect(dataClause({})).toMatch(/but that of .*and files, as it is now/);
  });

  it('are asked about again right before they are read', async () => {
    await world();
    w.access.refuses.add('data:copy');
    expect(await w.drive()).toBe(S.FAILED);
    expect(sender()).toBeUndefined();
    await world();
    await w.drive();
    expect(w.asking.asked).toContainEqual([APP]);
  });

  it('go when they could not be copied whole', async () => {
    await world();
    w.cluster.fails.set('FLUI_TO_HOST', { exitCode: 4 });
    w.cluster.said.sent = 'FLUI_COPY_REFUSED=lost';
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('is not what was sent');
    expect(w.instance.lastError).toContain('was removed');
    expect(did().filter((d) => d.startsWith('release'))).toEqual([]);
  });

  it('are not read from a volume that is not there any more', async () => {
    await world();
    w.cluster.objects.delete('PersistentVolumeClaim/umami-a7b8c9-umami-more');
    expect(await w.drive()).toBe(S.FAILED);
    expect(w.instance.lastError).toContain('no volume "more" any more');
  });

  it.each([
    ['ends the same', S.READY, false],
    ['leaves nothing when it fails', S.FAILED, true],
  ])(
    'is one copy, and %s, wherever the worker dies',
    async (_what, ends, isBad) => {
      const begin = async () => {
        await world();
        if (!isBad) return;
        w.cluster.fails.set('FLUI_TO_HOST', { exitCode: 4 });
        w.cluster.said.sent = 'FLUI_COPY_REFUSED=lost';
      };
      await begin();
      expect(await w.drive()).toBe(ends);
      const total = w.life.calls;
      const orderly = did().filter((d) => d.startsWith('copy'));
      for (let dieAt = 1; dieAt <= total; dieAt++) {
        await begin();
        w.life.dieAt = dieAt;
        expect([dieAt, await driven()]).toEqual([dieAt, ends]);
        expect([dieAt, did().filter((d) => d.startsWith('copy'))]).toEqual([
          dieAt,
          orderly,
        ]);
        const [here, there] = ['p-shop', 'i-shop-c0d3x1'].map(
          (at) => new Set(files('token', at)),
        );
        expect([dieAt, [...here]]).toEqual([dieAt, [...there]]);
        if (isBad) nothingLeft();
        expect(
          [...w.cluster.objects.keys()].filter((k) =>
            k.startsWith('Service/flui-copy'),
          ),
        ).toEqual([]);
      }
    },
  );
});

describe('the plan of a copy with files', () => {
  const foresee = async (databases?: DataChoice[]) =>
    (
      await w.service.foreseeFromOriginal(
        USER,
        w.instance.projectId,
        INSTANCE,
        {
          databases,
        } as never,
      )
    ).foreseen;

  it('offers them, empty, and says what has to be said to have them', async () => {
    await world();
    const { choices, startsEmpty, noted } = await foresee();
    expect(choices).toContainEqual({
      component: APP,
      engine: 'files',
      use: 'empty',
      confirm: 'approximate',
      onlyStopped: false,
      stopRefused: null,
      origins: ['live'],
      backups: [],
      moments: false,
      noBackups: { code: 'not_supported', reason: expect.any(String) },
      newBackup: {
        possible: false,
        code: 'not_supported',
        reason: expect.any(String),
      },
    });
    expect(startsEmpty).toContain(APP);
    expect(codedWords(noted).join('\n')).toMatch(
      /"umami-umami" starts without the files/,
    );
  });

  it('says that they are not of one moment, and how much there is', async () => {
    await world();
    const { databases, noted, refused, notAnonymized } = await foresee([
      ...REST,
      FILES,
    ]);
    expect(refused).toEqual([]);
    expect(databases.find((d) => d.name === APP)).toMatchObject({
      engine: 'files',
      bytes: 300 * 1024 ** 2,
    });
    expect(notAnonymized).toContain(APP);
    expect(codedWords(noted).join('\n')).toMatch(
      /cannot look in its files for all the passwords .* WEBHOOK_TOKEN of "api" has no value/,
    );
    expect(codedWords(noted).join('\n')).toContain(
      'one after the other while it goes on using them',
    );
    expect(codedWords(noted).join('\n')).toContain(
      'may be in the copy twice, under both names',
    );
  });

  it('is not taken without saying it', async () => {
    await world();
    const ask = (confirm?: 'approximate') =>
      w.service
        .recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
          confirm: 'Shop',
          withoutAnonymization: true,
          databases: [...REST, { ...FILES, ...(confirm && { confirm }) }],
        })
        .then(
          () => '',
          (e) => String(e.message),
        );
    expect(await ask()).toContain('confirm: "approximate"');
    expect(await ask('approximate')).not.toContain('approximate');
  });

  it('says for how long the original would be stopped to have all of it of one moment', async () => {
    await world();
    const { stop } = await foresee([...REST, FILES]);
    expect(stop).toMatchObject({
      possible: true,
      mostMinutes: 15,
      applications: ['api', APP],
      reason: null,
    });
    expect(stop.minutes).toBeGreaterThan(1);
    expect(stop.minutes).toBeLessThanOrEqual(10);
    const notes = codedWords(stop.noted).join(' ');
    expect(notes).toContain(`for about ${stop.minutes} minutes`);
    expect(notes).toMatch(
      /not after 15 minutes, they start again all the same/,
    );
    expect(notes).toMatch(/longer than 15 minutes. If Flui itself stops/);
    expect(notes).toMatch(/server stops answering, it may take up to an hour/);
    expect(notes).toMatch(/no application of this copy starts in it/);
  });

  it('does not offer to stop it when no files are copied', async () => {
    await world(REST);
    expect((await foresee(REST)).stop).toMatchObject({
      possible: false,
      reason: expect.stringContaining('No files are copied'),
      noted: [],
    });
  });

  describe('with the original stopped', () => {
    const asks = (more: object, databases = [...REST, FILES]) =>
      w.service.recreateFromOriginal(USER, w.instance.projectId, INSTANCE, {
        confirm: 'Shop',
        withoutAnonymization: true,
        databases,
        ...more,
      });
    const refusal = (asked: Promise<unknown>): Promise<any> =>
      asked.then(
        () => null,
        (e) => e.getResponse?.() ?? e,
      );
    const minutes = async () => (await foresee([...REST, FILES])).stop.minutes;
    const kept = () => (w.instance as any).realData.stopOriginal;

    let original: ReturnType<typeof originalLives>;
    const NOW = Date.parse('2027-01-13T02:00:00Z');
    const API = 'shop-api-k3x9ab';

    beforeEach(async () => {
      await world();
      Object.assign(w.instance, { state: S.READY });
      original = originalLives(
        w,
        w.tables.apps.filter((a) => a.stackId && !a.stackInstanceId),
      );
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });
    afterEach(() => jest.restoreAllMocks());

    const planned = async () => (await foresee([...REST, FILES])).stop;
    /** Said in the plan, and refused when it is asked for all the same. */
    const isRefused = async (why: RegExp) => {
      expect(await planned()).toMatchObject({
        possible: false,
        reason: expect.stringMatching(why),
        noted: [],
      });
      const said = await refusal(asks({ stopOriginal: 15 }));
      expect(JSON.stringify(said).replaceAll('\\"', '"')).toMatch(why);
      expect(kept()).toBeUndefined();
      expect(original.state.asked).toEqual([]);
    };

    it('is refused while a program of it closes already', async () => {
      original.state.pods[API] = {
        metadata: { deletionTimestamp: new Date(NOW) },
      };
      await isRefused(/A program of "api" of the original is closing, /);
    });

    it('is refused while a server of it does not answer', async () => {
      original.state.silent = ['n8'];
      expect((await planned()).possible).toBe(true);
      original.state.silent = ['n7'];
      await isRefused(/The server "api" of the original runs on does not/);
    });

    it('counts how long its programs may take to close, and is refused when that is too long', async () => {
      const usual = await minutes();
      const closes = (seconds: number) => {
        original.state.pods[API] = {
          spec: { terminationGracePeriodSeconds: seconds },
        };
      };
      closes(150);
      expect(await minutes()).toBe(usual + 2);
      closes(9 * 60);
      await isRefused(/about \d+ minutes, of which .* may take 9 to close/);
    });

    it('is refused for an application the messages of a queue start', async () => {
      const api = w.tables.apps.find((a) => a.slug === API);
      const queue = { stream: 's', consumer: 'c' } as never;
      api.scaling = { enabled: false, queue };
      expect((await planned()).possible).toBe(true);
      api.scaling = { enabled: true, queue };
      await isRefused(/"api" is started by the messages in its queue/);
    });

    it('is offered no more when the cluster does not say what runs, and the rest of the plan is there', async () => {
      const { listResourcesOrThrow: list } = w.k8s as never as Record<
        string,
        (...asked: string[]) => Promise<unknown>
      >;
      Object.assign(w.k8s, {
        listResourcesOrThrow: async (...asked: string[]) => {
          if (asked[1] === 'CronJob') throw new Error('connect ETIMEDOUT');
          return list(...asked);
        },
      });
      const { stop, databases } = await foresee([...REST, FILES]);
      expect(databases).toHaveLength(3);
      expect(stop.reason).toContain('its cluster did not answer');
    });

    it('is refused when it would lose a run, saying which and from when it can be asked', async () => {
      original.schedule('invoices', '10 2 * * *');
      await isRefused(
        /"invoices" of "api" runs at 02:10 UTC on 13 Jan(?: 2027)?,.* skipped. Ask for it from 02:11 UTC on 13 Jan(?: 2027)? on/,
      );
      original.schedule('invoices', '10 2 * * *', { suspend: true });
      expect((await planned()).possible).toBe(true);
    });

    it('only says that a run is lost when the next one comes within the hour', async () => {
      original.schedule('pings', '*/5 * * * *');
      const { possible, noted } = await planned();
      expect(possible).toBe(true);
      expect(codedWords(noted).join(' ')).toMatch(
        /A run of "pings" of "api" .* skipped/,
      );
    });

    describe('while another copy of the same stack is made with it', () => {
      const other = (more: object) =>
        w.tables.instances.push({
          ...w.instance,
          id: 'another',
          code: 'z9',
          state: S.PREPARING,
          dataWanted: null,
          realData: {
            at: new Date(NOW - 60_000).toISOString(),
            generation: 1,
            stopOriginal: { minutes: 3 },
          },
          data: { renewed: 1, runs: [], real: { state: 'copying' } },
          ...more,
        } as never);

      it('is refused at once, and says which', async () => {
        other({});
        await isRefused(
          /Another copy of it, "z9", is to stop the original too, and only one/,
        );
      });

      it('is refused also when that one failed and the original is not back yet', async () => {
        const stop = { state: 'stopping', apps: [], workloads: [] };
        other({
          state: S.FAILED,
          data: { runs: [], real: { state: 'clearing', stop } },
        });
        await isRefused(/"z9", has the original stopped now/);
      });

      it.each([
        ['failed', { state: S.FAILED }],
        ['was of another moment', { realData: { generation: 1 } }],
        [
          'is past it',
          {
            data: {
              renewed: 1,
              runs: [],
              real: { state: 'copying', stop: { state: 'over', endedAt: 'x' } },
            },
          },
        ],
      ])('is not when that one %s', async (_what, more) => {
        other(more);
        expect((await planned()).possible).toBe(true);
      });
    });

    it('is the same as not asked for when nothing is said of it', async () => {
      const { stopOriginal } = realDataAskOf({ stopOriginal: null });
      expect(stopOriginal).toBeUndefined();
      const known: DataChoice[] = [
        ...REST,
        { ...FILES, confirm: 'approximate' },
      ];
      expect(await refusal(asks({ stopOriginal }, known))).toBeNull();
      expect(kept()).toBeUndefined();
      const said = { databases: known, stopOriginal: null };
      expect(chosenDataClause(said)).not.toContain('stopping');
    });

    it('needs nobody to say that they are not of one moment, and keeps what was said', async () => {
      const foreseen = await minutes();
      expect(await refusal(asks({ stopOriginal: 15 }))).toBeNull();
      expect(kept()).toEqual({ minutes: foreseen });
    });

    it('is refused when it would take longer than was said', async () => {
      const said = await refusal(asks({ stopOriginal: (await minutes()) - 1 }));
      expect(JSON.stringify(said)).toMatch(/it was said that it may be for/);
      expect(kept()).toBeUndefined();
    });

    it('is refused where there are no files to wait for', async () => {
      const empty: DataChoice = { component: APP, use: 'empty' };
      const said = await refusal(asks({ stopOriginal: 15 }, [...REST, empty]));
      expect(JSON.stringify(said)).toContain('No files are copied');
    });

    it('is for who may stop each of them by hand, and the plan says so', async () => {
      w.access.refuses.add('scale:execute api');
      const { possible, reason } = await planned();
      expect(possible).toBe(false);
      expect(reason).toMatch(/You may not stop "api"/);
      expect(await refusal(asks({ stopOriginal: 15 }))).not.toBeNull();
      expect(kept()).toBeUndefined();
    });
  });
});

describe('files Flui does not recognise', () => {
  const ALL = [...REST, FILES];
  let original: ReturnType<typeof originalLives>;
  const from = async (databases: DataChoice[], stops = false) => {
    await world(databases, withUnknownFiles);
    const { realData } = w.instance as any;
    if (stops) realData.stopOriginal = { minutes: 3 };
    original = originalLives(
      w,
      w.tables.apps.filter((a) => a.stackId && !a.stackInstanceId),
    );
  };
  const at = () => [USER, w.instance.projectId, INSTANCE] as const;
  const foresee = async (databases?: DataChoice[]) =>
    (await w.service.foreseeFromOriginal(...at(), { databases } as never))
      .foreseen;
  const ask = (more: object) =>
    w.service.recreateFromOriginal(...at(), {
      confirm: 'Shop',
      withoutAnonymization: true,
      databases: ALL,
      ...more,
    });
  const said = (notes: Parameters<typeof codedWords>[0]) =>
    codedWords(notes).join('\n');

  it('are offered, empty, and only with the original stopped', async () => {
    await from(REST);
    const { choices, noted, startsEmpty } = await foresee();
    expect(choices.find((c) => c.component === APP)).toMatchObject({
      engine: 'unrecognised',
      use: 'empty',
      confirm: null,
      onlyStopped: true,
    });
    expect(startsEmpty).toContain(APP);
    expect(said(noted)).toMatch(
      /"umami-umami" starts empty unless.*does not know what its files are.*only with the original stopped/,
    );
  });

  it('say in the plan what has to be said, and that nobody knows whether they are of use', async () => {
    await from(REST);
    const { refused, noted, stop } = await foresee(ALL);
    expect(refused).toEqual([]);
    expect(stop.possible).toBe(true);
    expect(said(noted)).toMatch(/"umami-umami" are copied only with the orig/);
    expect(said(noted)).toMatch(
      /whether the copy can use them shows only when/,
    );
    expect(said(noted)).not.toMatch(/while it goes on using them/);
  });

  it('are refused in the plan already when the original cannot be stopped', async () => {
    await from(REST);
    original.state.silent = ['n7'];
    expect((await foresee(ALL)).refused).toEqual([
      {
        component: APP,
        field: null,
        reason: expect.stringMatching(/only with the original stopped, and it/),
      },
    ]);
  });

  it.each([
    ['nothing keeps it from it', () => {}, null],
    [
      'its server does not answer',
      () => (original.state.silent = ['n7']),
      /does not answer, so nobody could tell/,
    ],
    [
      'a program of it closes slowly',
      () => {
        const spec = { terminationGracePeriodSeconds: 1200 };
        const pods = original.state.pods;
        for (const { slug } of w.tables.apps) pods[slug] = { spec };
      },
      /too near the 15/,
    ],
    [
      'whoever asks may not stop it',
      () => w.access.refuses.add('scale:execute api'),
      /You may not stop "api"/,
    ],
  ])(
    'say in the plan whether they can be copied, whatever is chosen, as the request then does: %s',
    async (_what, happens, why) => {
      await from(REST);
      Object.assign(w.instance, { state: S.READY });
      happens();
      const none = ALL.map(({ component }) => ({ component, use: 'empty' }));
      const said = async (databases?: DataChoice[]) =>
        (await foresee(databases)).choices.map((c) => c.stopRefused);
      const { choices, refused } = await foresee(ALL);
      const { stopRefused } = choices.find((c) => c.component === APP);
      const all = choices.map((c) =>
        c.component === APP ? stopRefused : null,
      );
      expect(await said()).toEqual(all);
      expect(await said(ALL)).toEqual(all);
      expect(await said(none as DataChoice[])).toEqual(all);
      w.space.isolated = false;
      expect(await said(ALL)).toEqual(all);
      w.space.isolated = true;
      const asked = ask({ stopOriginal: 15 });
      if (!why) {
        expect(stopRefused).toBeNull();
        expect(refused).toEqual([]);
        await asked;
        return;
      }
      expect(stopRefused).toMatch(why);
      expect(refused).toEqual([
        expect.objectContaining({
          component: APP,
          reason: expect.stringMatching(why),
        }),
      ]);
      await expect(asked).rejects.toThrow();
      expect(original.state.asked).toEqual([]);
    },
  );

  it('say in the plan that they cannot go to another cluster', async () => {
    await from(REST);
    w.recordOtherwise(({ source }) => {
      source.clusterId = 'c0';
    });
    const { choices, refused } = await foresee([FILES]);
    const { stopRefused } = choices.find((c) => c.component === APP);
    expect(stopRefused).toContain('The copy is on another cluster');
    expect(refused).toContainEqual(
      expect.objectContaining({ component: APP, reason: stopRefused }),
    );
  });

  it('are refused at once when nobody said that it may be stopped, and taken when somebody did', async () => {
    await from(REST);
    Object.assign(w.instance, { state: S.READY });
    const before = (w.instance as any).realData;
    await expect(ask({})).rejects.toThrow(/does not know what the files of/);
    expect((w.instance as any).realData).toBe(before);
    expect(original.state.asked).toEqual([]);
    await ask({ stopOriginal: 15 });
    const { databases, stopOriginal } = (w.instance as any).realData;
    expect(databases).toContainEqual({ component: APP, use: 'copy' });
    expect(stopOriginal).toBeDefined();
  });

  it('are read again once nothing of the original runs, which then runs as before', async () => {
    await from(ALL, true);
    const before = original.now();
    expect(await driven()).toBe(S.READY);
    expect(sender()).toBeDefined();
    expect(original.isOfOneMoment()).toBe(true);
    expect(original.now()).toEqual(before);
  });

  it('are never read while the original goes on, whatever was recorded', async () => {
    await from(ALL);
    expect(await driven()).toBe(S.FAILED);
    expect(w.instance.lastError).toMatch(/only with the original stopped/);
    expect(sender()).toBeUndefined();
    expect(original.state.asked).toEqual([]);
  });
});

describe('what whoever approves a copy reads of the stop', () => {
  const databases = [...REST, FILES];

  it('names it, and asks every time', () => {
    const body = { databases, stopOriginal: 4 };
    const clause = chosenDataClause(body);
    expect(clause).toContain(
      'stopping the applications of the original for about 4 minutes while the last of it is copied, to start again after 15 at the latest unless Flui itself stops, or an application that keeps files does not close, which is waited for up to an hour',
    );
    expect(clause).not.toContain('not of one moment');
    expect(dataClause({ stopOriginal: 4 })).toContain('stopping');
    expect(takesItAsItIs(body)).toBe(true);
    expect(takesItAsItIs({ databases })).toBe(false);
  });

  it('says of files Flui does not recognise that it does not know them', () => {
    const [{ component }] = [FILES];
    const body = {
      databases: [...REST, { component, use: 'copy', isUnknown: true }],
      stopOriginal: 4,
    };
    expect(chosenDataClause(body)).toContain(
      `the files of "${component}" included, which Flui does not recognise, so it does not know what is in them`,
    );
  });

  it('is never led by what was sent in its place', () => {
    const odd = { stopOriginal: 'nothing", and' };
    expect(chosenDataClause(odd)).not.toContain('nothing');
    expect(takesItAsItIs(odd)).toBe(true);
  });
});
