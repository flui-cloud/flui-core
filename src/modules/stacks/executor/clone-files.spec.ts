jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import {
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
} from '../../infrastructure/egress/egress-policy.core';
import {
  ALICE,
  ANSWERED,
  CloneWorld,
  OTHER_PROJECT,
  cloneWorld,
} from '../testing/clone-world';
import {
  asKnown,
  connectsByFile,
  saysItsAddress,
  originalRuns,
  passwordsKnown,
  withFiles,
} from '../testing/files-world';
import { sentWith } from '../testing/data-world';
import { STACK_ID, seal } from '../testing/stack-copy-world';
import { codedWords } from '../testing/copy-note-words';

const APP = 'umami-umami';

let w: CloneWorld;
const did = () => w.cluster.happened;
const world = () => {
  w = cloneWorld(withFiles);
  const apps = w.tables.apps.filter((a) => a.stackId === STACK_ID);
  originalRuns(w.cluster, apps);
  passwordsKnown(w.cluster, apps);
  did().length = 0;
  w.cluster.made.length = 0;
};
const ask = (more: object = {}) =>
  w.service.create(
    ALICE,
    w.projectId,
    STACK_ID,
    { name: 'Shop two', ...ANSWERED, ...more } as never,
    {
      confirm: 'Shop',
      withoutAnonymization: true,
      databases: [
        { component: 'postgres', use: 'copy' },
        { component: 'umami-db', use: 'copy' },
        { component: APP, use: 'copy', confirm: 'approximate' },
      ],
    },
  );
const plan = () =>
  w.service.planWithData(ALICE, w.projectId, STACK_ID, {
    name: 'Shop two',
    ...ANSWERED,
    databases: [{ component: APP, use: 'copy' }],
  } as never);
const receiver = () =>
  w.cluster.made.find(
    (o) =>
      o.kind === 'Job' && o.metadata.labels[DATA_JOB_LABEL].endsWith('-to'),
  );

const sender = () =>
  w.cluster.made.find(
    (o) =>
      o.kind === 'Job' &&
      o.spec.template.spec.containers[0].env.some(
        (e: { name: string }) => e.name === 'FLUI_TO_HOST',
      ),
  );

beforeEach(world);
afterEach(asKnown);

describe('the files of the original in a permanent copy', () => {
  it.each([
    ['its own project', {}],
    ['another project', { projectId: OTHER_PROJECT }],
  ])('are taken in behind the fence of the copy, in %s', async (_w, more) => {
    await ask(more);
    await w.drive();
    expect(w.cloneRow().cloning?.error ?? null).toBeNull();
    expect(receiver().metadata.labels[CLONE_DATA_LABEL]).toBe(w.cloneRow().id);
    const { env } = sender().spec.template.spec.containers[0];
    expect(env).toContainEqual({ name: 'FLUI_STAYS', value: 'yes' });
    expect(did()[0]).toBe('fence');
    expect(did().filter((d) => d.startsWith('copy'))).toHaveLength(4);
    expect(
      [...w.cluster.objects.values()].filter(
        (o) => o.kind === 'Job' || o.metadata.name.startsWith('flui-copy-'),
      ),
    ).toEqual([]);
  });

  it.each([
    ['its output is gone', () => (w.cluster.said.noPod = true)],
    [
      'it ended without its last word',
      () =>
        (w.cluster.said.sent = sentWith({}).replace('FLUI_COPY_DONE=yes', '')),
    ],
    [
      'it did not say what it found',
      () =>
        (w.cluster.said.sent = sentWith({}).replace(
          'FLUI_COPY_PASSWORDS=0',
          '',
        )),
    ],
  ])('are not kept when %s', async (_w, happens) => {
    happens();
    await ask();
    await w.drive();
    const { error } = w.cloneRow().cloning;
    expect(error).toContain('it is not known what it holds');
    expect(did().filter((d) => /^release/.test(d))).toEqual([]);
  });

  it('are not kept, nor is a database, when what copied the databases said nothing', async () => {
    w.cluster.said.saysNothing = 'copy';
    await ask();
    await w.drive();
    expect(w.cloneRow().cloning.error).toContain(
      'it is not known what it holds',
    );
    expect(did()).not.toContain('release api');
    expect(did()).not.toContain(`release ${APP}`);
  });

  it('are not kept while their output does not answer', async () => {
    w.cluster.said.noLogs = true;
    await ask();
    await w.drive().catch(() => undefined);
    expect(did().filter((d) => /^release/.test(d))).toEqual([]);
  });

  it.each(['PASS', 'COPY', 'PASSWORDS'])(
    'are judged by what was said, whatever the secret "%s" would hide of it',
    async (secret) => {
      w.cluster.said.sent = sentWith({ PASSWORDS: 2 });
      await ask();
      const copy = w.tables.apps.find(
        (a) => a.componentName === APP && a.stackId === w.cloneRow().id,
      );
      copy.env = [
        ...copy.env,
        { name: 'WORD', value: seal(secret), secret: true },
      ] as never;
      await w.drive();
      expect(w.cloneRow().cloning.error).toContain(
        'a password or another secret of the original',
      );
    },
  );

  it.each([
    [
      'has no value Flui can read',
      { externalSecretRef: { secretName: 'x', key: 'y' } },
    ],
    ['has no value Flui can read', { pending: true }],
    ...[
      'short',
      'postgres://u:short@db/x',
      'postgres://u:short@h1:1,h2:2/x',
      'mongodb://long-enough-1:long-enough-2@m1/x,mongodb://u:short@m2/x',
      'shop:short@tcp(db:3306)/shop',
      'Server=db;Password=short;Encrypt=no',
      '{"password":"short"}',
      '{"url":"postgres://u:short@db/x"}',
      '{"a":{"password":"long-enough-1"},"b":{"password":"short"}}',
    ].map((value): [string, { value: string }] => [
      'has fewer than 8 characters',
      { value },
    ]),
  ])(
    'are refused in the plan when a password they are searched for %s',
    async (why, has) => {
      const api = w.tables.apps.find((a) => a.componentName === 'api');
      api.env = [
        ...api.env,
        {
          name: 'SMTP_PASSWORD',
          secret: true,
          ...has,
          ...('value' in has ? { value: seal(has.value) } : {}),
        },
      ] as never;
      const refused = await ask().then(
        () => '',
        (e) => JSON.stringify(e.response),
      );
      expect(refused).toContain('STACK_COPY_REFUSED');
      expect(refused).toContain(`SMTP_PASSWORD of \\"api\\" ${why}`);
      expect(refused).not.toMatch(/\bshort\b/);
      expect(did()).toEqual([]);
    },
  );

  it.each([
    '{"user":"shop-of-all","password":null}',
    'requirePassword: yes, or nobody comes in',
    '{"minPassword":8,"of":"the-sign-in"}',
    'host=db.shop.test password=${DB_WORD_OF_SHOP}',
    'redis://cache-of-shop:6379/x@y',
    'https://api.shop.test:80/a@b',
  ])('are not refused for what is no password in %s', async (value) => {
    const api = w.tables.apps.find((a) => a.componentName === 'api');
    api.env = [
      ...api.env,
      { name: 'SETTINGS', secret: true, value: seal(value) },
    ] as never;
    await expect(ask()).resolves.toBeDefined();
  });

  it.each([
    ['the address', { ADDRESSES: 1 }, 'the address of a part of the original'],
    [
      'a password',
      { PASSWORDS: 2 },
      'a password or another secret of the original',
    ],
    [
      'something nobody could search',
      { UNSEARCHED: 1 },
      'could not be searched whole',
    ],
  ])(
    'are not kept when they have %s of the original',
    async (_w, found, says) => {
      w.cluster.said.sent = sentWith(found as never);
      await ask();
      await w.drive();
      const { error } = w.cloneRow().cloning;
      expect(error).toContain(says);
      expect(error).toContain('were not kept');
      expect(did().filter((d) => /^release/.test(d))).toEqual([]);
    },
  );

  it.each([
    [
      'the name of a user',
      { name: 'DB_USER', value: 'bob_1' },
      /takes them for the name of a user .* DB_USER of "api"/,
    ],
    [
      'an ordinary word',
      { name: 'STAGE', value: 'production' },
      /ordinary word .* STAGE of "api"/,
    ],
    [
      'an address with a password that is too short',
      { name: 'JOBS_DATABASE', value: 'postgres://u:short@db/x' },
      /JOBS_DATABASE of "api" has fewer than 8/,
    ],
  ])('are planned with %s marked as secret', async (_w, has, says) => {
    const api = w.tables.apps.find((a) => a.componentName === 'api');
    api.env = [
      ...api.env,
      { ...has, value: seal(has.value), secret: true },
    ] as never;
    const { notes, refused } = (await plan()).realData;
    const said = [...notes, ...refused.map((r) => r.reason)].join(' ');
    expect(said).toMatch(says);
    expect(said).not.toContain(has.value);
  });

  it('are planned with names of places marked as secret, and nothing is taken for a password there', async () => {
    const api = w.tables.apps.find((a) => a.componentName === 'api');
    const places = {
      KEYCLOAK_USER: 'admin',
      KEYDB_PORT: '6379',
      DB_HOST: 'db:5432',
      SMTP_HOST: '::1',
      PGUSER: 'shop',
      MAIL_USER: 'a@b.io',
    };
    api.env = [
      ...api.env,
      ...Object.entries({
        ...places,
        VAPID_SUBJECT: 'mailto:admin@example.com',
        SESSION_SECRET: 'aB3/xY@9kLmQw77',
        JWT_SECRET: 'p:Qx7@kk92LmzTT',
        WHO: '{"user":"a@b.io","note":"nothing"}',
      }).map(([name, value]) => ({ name, value: seal(value), secret: true })),
    ] as never;
    const { notes, refused } = (await plan()).realData;
    expect(refused).toEqual([]);
    for (const name of Object.keys(places)) {
      expect(notes.join()).toContain(`${name} of "api"`);
    }
    expect(notes.join()).not.toContain('VAPID_SUBJECT');
  });

  it('are planned with a word on what they may be refused for', async () => {
    const { noted } = (await plan()).realData;
    const said = noted.filter((n) => n.code === 'files_may_lead_back');
    expect(codedWords(said)).toEqual([
      expect.stringMatching(
        /"umami-umami": a permanent copy is refused if an address or a password/,
      ),
    ]);
  });

  it('are planned at once, however long what is marked as secret there', async () => {
    const api = w.tables.apps.find((a) => a.componentName === 'api');
    api.env = [
      ...api.env,
      ...[`${':'.repeat(100_000)}!`, `a:${'@'.repeat(100_000)}`].map(
        (value, i) => ({
          name: `X${i}_HOST`,
          value: seal(value),
          secret: true,
        }),
      ),
    ] as never;
    const from = Date.now();
    await plan();
    expect(Date.now() - from).toBeLessThan(3000);
  });

  it('are refused in the plan when they say where the database is', async () => {
    connectsByFile();
    await expect(ask()).rejects.toMatchObject({
      response: {
        code: 'STACK_COPY_REFUSED',
        message: expect.stringContaining('say where the database'),
      },
    });
    expect(did()).toEqual([]);
  });

  it('come with what to set, when their database says where the original answers', async () => {
    saysItsAddress();
    const { realData } = await plan();
    expect(realData.notes.join('\n')).toContain(
      'signs in to the original. As soon as the copy has an address, and before anybody uses it, put this in EXTRA, ahead of anything it holds already: HOME=https://<its address>; SITE=https://<its address>;',
    );
    expect(realData.noted).toContainEqual({
      code: 'links_to_original',
      message: expect.stringContaining('still lead to the original'),
    });
  });
});
