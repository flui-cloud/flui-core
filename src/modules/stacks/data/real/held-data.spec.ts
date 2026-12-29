jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackInstanceState as S } from '../../core/stack-instance-state.core';
import {
  chosenDataClause,
  realDataPlanDto,
} from '../../dto/stack-real-data.dto';
import {
  ExecutorWorld,
  INSTANCE,
  REQUESTER,
  executorWorld,
} from '../../testing/executor-world';
import type { InstanceData } from '../instance-data.core';
import type { EngineCopy } from './engines/engine-copy';
import { NATS_COPY } from './engines/nats.core';
import { OPENBAO_COPY } from './engines/openbao.core';
import type { RealDataAsk } from './real-data-check.service';
import type { DataChoice } from './real-data.core';
import { codedWords } from '../../testing/copy-note-words';

const USER = { userId: REQUESTER };
const PART = 'umami-db';
const DIGEST = `sha256:${'c'.repeat(64)}`;
const STORES = {
  nats: { image: `docker.io/library/nats:2.15-alpine@${DIGEST}`, port: 4222 },
  openbao: { image: `docker.io/openbao/openbao:2.7@${DIGEST}`, port: 8200 },
  rabbitmq: {
    image: `docker.io/library/rabbitmq:4.4-management@${DIGEST}`,
    port: 5672,
  },
};
const STREAM = { config: { name: 'ORDERS' }, consumers: [] };
const FACTS: Awaited<ReturnType<EngineCopy['look']>> = {
  database: '1 stream',
  own: false,
  tables: 0,
  bytes: 1000,
  major: null,
  leftOut: [],
  noted: [{ code: 'what_is_copied', message: 'it has 5 messages' }],
  tells: {},
  memory: { requests: 1, limits: 1 },
  disk: { requests: 1, limits: 1 },
};
const POSTGRES: DataChoice = { component: 'postgres', use: 'copy' };
const chosen = (confirm?: DataChoice['confirm']): DataChoice[] => [
  POSTGRES,
  { component: PART, use: 'copy', ...(confirm ? { confirm } : {}) },
];

let w: ExecutorWorld;
/** A stack whose second database is a broker or a secrets store instead. */
const world = async (engine: keyof typeof STORES) => {
  w = await executorWorld();
  const { image, port } = STORES[engine];
  w.recordOtherwise(({ components }) => {
    const component = components.find((c) => c.name.endsWith(PART));
    const labels = { 'flui.cloud/db-engine': engine };
    component.image.ref = image;
    Object.assign(component.configuration, { labels });
    Object.assign(
      w.tables.apps.find((a) => a.id === component.applicationId),
      { imageRef: image, labels, port, status: 'running' },
    );
  });
  w.brokers.setup.readStreams = {
    kept: [STREAM],
    secret: 0,
    outside: 0,
    heard: [],
  };
};
afterEach(() => jest.restoreAllMocks());
const looked = (engine: EngineCopy) =>
  jest.spyOn(engine, 'look').mockResolvedValue(FACTS);

const sure = (databases?: DataChoice[]): RealDataAsk => ({
  confirm: 'Shop',
  withoutAnonymization: true,
  databases,
});
const again = (ask: RealDataAsk, user: object = USER) =>
  w.service.recreateFromOriginal(
    user as never,
    w.instance.projectId,
    INSTANCE,
    ask,
  );
const foreseen = async (databases?: DataChoice[]) =>
  realDataPlanDto(
    (
      await w.service.foreseeFromOriginal(
        USER as never,
        w.instance.projectId,
        INSTANCE,
        { databases },
      )
    ).foreseen,
    'Shop',
  );
const dataOf = () => (w.instance as unknown as { data: InstanceData }).data;
const runsOf = (kind: string) =>
  dataOf().runs.filter(
    (r) => r.kind === kind && r.component === w.appOf(PART).id,
  );

describe.each([
  ['nats', NATS_COPY, 'messages', /work.*send email, charge people/],
  ['openbao', OPENBAO_COPY, 'secrets', /every secret kept in it/],
] as const)('the data of %s', (engine, copy, held, why) => {
  beforeEach(() => world(engine));

  it('stays behind unless it is asked for, and the plan says how to', async () => {
    const look = looked(copy);
    const { choices, databases, noted } = await foreseen();
    expect(choices).toContainEqual({
      component: PART,
      engine,
      use: 'empty',
      uses: ['copy', 'empty'],
      confirm: held,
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
    expect(databases.map((d) => d.name)).toEqual(['postgres']);
    expect(codedWords(noted).join('\n')).toMatch(
      new RegExp(`"${PART}" has no ${held}.* unless you choose to copy them`),
    );
    expect(look).not.toHaveBeenCalled();
  });

  it('is copied only when it is said that it is known what it is', async () => {
    looked(copy);
    await w.drive();
    const other = held === 'messages' ? 'secrets' : 'messages';
    for (const wrong of [undefined, other] as const) {
      const asked = again(sure(chosen(wrong)));
      await expect(asked).rejects.toMatchObject({ status: 400 });
      await expect(asked).rejects.toThrow(why);
      await expect(asked).rejects.toThrow(`confirm: "${held}"`);
    }
    await expect(again(sure([POSTGRES]))).rejects.toMatchObject({
      status: 400,
    });
    await again(sure(chosen(held)));
    // It is said again every time, so nothing says it for somebody else.
    expect(w.instance.realData.databases).toEqual(chosen());
  });

  it.each([
    ['from a backup', { from: 'backup' }, 'Flui cannot fill'],
    ['when it starts empty', { use: 'empty' }, 'nothing to confirm'],
  ])('is not confirmed %s', async (_when, more, reason) => {
    const [data] = chosen(held).filter((c) => c.component === PART);
    const asked = [POSTGRES, { ...data, ...more }] as DataChoice[];
    await expect(foreseen(asked)).rejects.toThrow(reason);
  });

  it('is never given to a key limited to temporary instances', async () => {
    const limited = { ...USER, temporaryInstancesOnly: true };
    await expect(again(sure(chosen(held)), limited)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('counts as it is in the original, whatever step says it changes it', async () => {
    looked(copy);
    expect((await foreseen(chosen())).notAnonymized).toContain(PART);
    await expect(
      again({ confirm: 'Shop', databases: chosen(held) }),
    ).rejects.toThrow();
  });

  it('is named to whoever approves it', () => {
    expect(chosenDataClause({ databases: chosen(held) })).toContain(
      held === 'messages'
        ? `the messages of "${PART}" included, whose work the copy may do again`
        : `every secret in "${PART}" included, which whoever may use the copy can read`,
    );
    expect(chosenDataClause({ databases: chosen() })).not.toContain(held);
  });

  it('goes in after the copy is set up, asked for by whoever wants it now', async () => {
    looked(copy);
    await w.drive();
    if (engine === 'openbao') {
      for (const { slug } of w.tables.apps) {
        const name = `${slug}-secret`;
        w.cluster.objects.set(`Secret/${name}`, {
          kind: 'Secret',
          metadata: { name },
          data: {
            OPENBAO_TOKEN: Buffer.from(`token of ${slug}`).toString('base64'),
          },
        } as never);
      }
    }
    await again(sure(chosen(held)));
    // Whoever made it could not have the definitions of the original.
    delete w.instance.dataWanted.definitions;
    expect(await w.drive()).toBe(S.READY);
    const [definitions] = runsOf('definitions');
    const [copied] = runsOf('copy');
    expect([definitions.state, copied.state]).toEqual(['done', 'done']);
    expect(definitions.endedAt <= copied.startedAt).toBe(true);
    expect(definitions.log).not.toMatch(/without messages|example|empty/);
    const files = w.cluster.made.find(
      (o) =>
        o.kind === 'Secret' && o.metadata.name === `flui-copy-${copied.id}`,
    );
    const { main, 'copy.py': script, ...tokens } = files.data;
    expect([main, script].every(Boolean)).toBe(true);
    const opened = Object.fromEntries(
      Object.entries(tokens).map(([name, value]) => [
        name,
        Buffer.from(value as string, 'base64').toString(),
      ]),
    );
    expect(opened).toEqual(
      engine === 'openbao'
        ? {
            'from.token': 'token of umami-a7b8c9-db',
            'to.token': `token of ${w.appOf(PART).slug}`,
          }
        : {},
    );
    expect(w.cluster.objects.has(`Secret/${files.metadata.name}`)).toBe(false);
    expect(JSON.stringify(dataOf())).not.toContain('token of');
  });
});

it('says why the messages of RabbitMQ stay behind, and takes no choice for them', async () => {
  await world('rabbitmq');
  const { choices, noted } = await foreseen();
  expect(choices.map((c) => c.component)).toEqual(['postgres']);
  expect(codedWords(noted).join('\n')).toMatch(
    new RegExp(`messages of "${PART}" cannot be copied: Reading a queue takes`),
  );
  await expect(again(sure(chosen('messages')))).rejects.toThrow(
    /cannot be copied.*Reading a queue takes/,
  );
});

it('takes no word for what a database does not hold', async () => {
  await world('nats');
  await expect(
    again(sure([{ ...POSTGRES, confirm: 'messages' }])),
  ).rejects.toThrow('"postgres" has no messages to copy');
});

it('is not offered of a version whose set up was never seen to work', async () => {
  await world('nats');
  w.recordOtherwise(({ components }) => {
    components.find((c) => c.name.endsWith(PART)).image.ref = 'nats:2.9';
  });
  expect((await foreseen()).choices.map((c) => c.component)).toEqual([
    'postgres',
  ]);
});

it('is not said of a database that has none, wherever its data comes from', async () => {
  await world('nats');
  for (const more of [{}, { from: 'backup' }]) {
    const asked = [{ ...POSTGRES, confirm: 'messages', ...more }];
    await expect(foreseen(asked as DataChoice[])).rejects.toThrow(
      'has no messages to copy',
    );
  }
});
