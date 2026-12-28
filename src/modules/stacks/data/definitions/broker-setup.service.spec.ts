jest.mock('@kubernetes/client-node', () => ({}));
let now = 0;
jest.mock('node:timers/promises', () => ({
  ...jest.requireActual('node:timers/promises'),
  setTimeout: async (ms: number) => {
    now += ms;
  },
}));

const connect = jest.fn();
jest.mock('nats', () => ({
  connect: (...with_: unknown[]) => connect(...with_),
}));

import { Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BrokerSetupService } from './broker-setup.service';
import { NothingCame } from './definitions.core';

const APP = { id: 'a', clusterId: 'c', k8sNamespace: 'n', port: 8083 };
const CONNECTOR = { name: 'orders-k3', config: { 'topic.prefix': 'shopdb' } };
const AS_ASKED = { ...CONNECTOR.config, name: CONNECTOR.name };

let server: Server;
type Answer = [number, unknown?];
let answers: Record<string, Answer | Answer[]>;
let asked: string[];

beforeAll(async () => {
  server = createServer((request, response) => {
    const what = `${request.method} ${request.url}`;
    asked.push(what);
    const answer = answers[what] ?? [404];
    // Several are given one after the other, and the last one from then on.
    const [status, body = {}] = (
      Array.isArray(answer[0])
        ? answer.length > 1
          ? answer.shift()
          : answer[0]
        : answer
    ) as Answer;
    request.resume();
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
});
afterAll(() => server.close());
beforeEach(() => {
  asked = [];
  now = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => jest.restoreAllMocks());

const service = (kafka: object = {}, messaging: object = {}) =>
  new BrokerSetupService(
    {
      open: async () => ({
        localPort: (server.address() as AddressInfo).port,
        dispose: async () => undefined,
      }),
    } as never,
    { resolve: async () => ({ target: { port: 1 } }) } as never,
    { connect: () => ({ close: async () => undefined, ...kafka }) } as never,
    {
      resolve: async () => ({
        target: { port: 1 },
        credentials: { username: 'u', password: 'p' },
        ...messaging,
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
  );

describe('a connector that is made', () => {
  const make = (post: number, more: typeof answers = {}) => {
    answers = {
      'POST /connectors': [post, { message: 'refused' }],
      'GET /connectors/orders-k3/config': [200, AS_ASKED],
      'GET /connectors/orders-k3/status': [
        200,
        { connector: { state: 'STOPPED' }, tasks: [] },
      ],
      ...more,
    };
    return service().makeConnector('kc', APP, CONNECTOR);
  };

  it.each([201, 409])(
    'is said to be there once it is, after a %s',
    async (s) => {
      expect(await make(s)).toBeNull();
      expect(asked).toEqual([
        'POST /connectors',
        'GET /connectors/orders-k3/config',
        'GET /connectors/orders-k3/status',
      ]);
    },
  );

  it('is asked for until it is there when Debezium was only busy', async () => {
    const stopped = { connector: { state: 'STOPPED' }, tasks: [] };
    expect(
      await make(409, {
        'POST /connectors': [[500], [409], [201], [409]],
        'GET /connectors/orders-k3/config': [[404], [200, AS_ASKED]],
        'GET /connectors/orders-k3/status': [[404], [200, stopped]],
      }),
    ).toBeNull();
    expect(asked.filter((a) => a.startsWith('POST'))).toHaveLength(4);
    expect(now).toBe(3000);
  });

  it('is asked for again while Debezium is starting and knows no address yet', async () => {
    const stopped = { connector: { state: 'STOPPED' }, tasks: [] };
    expect(
      await make(201, {
        'POST /connectors': [[404], [404], [201]],
        'GET /connectors/orders-k3/config': [200, AS_ASKED],
        'GET /connectors/orders-k3/status': [200, stopped],
      }),
    ).toBeNull();
    expect(asked.filter((a) => a.startsWith('POST'))).toHaveLength(3);
  });

  it('is waited for half a minute, no longer', async () => {
    await expect(
      make(409, { 'GET /connectors/orders-k3/config': [404] }),
    ).rejects.toMatchObject({ code: 'It is not there yet.' });
    expect(now).toBe(30_000);
  });

  it.each([
    ['runs', [200, { connector: { state: 'RUNNING' }, tasks: [] }]],
    ['has work', [200, { connector: { state: 'STOPPED' }, tasks: [{}] }]],
    ['says nothing', [404]],
  ])('is not said to be there when it %s', async (_, status) => {
    await expect(
      make(201, { 'GET /connectors/orders-k3/status': status as [number] }),
    ).rejects.toThrow('not stopped yet');
  });

  it('is not said to be there when one of its name is set up in another way', async () => {
    expect(
      await make(409, {
        'GET /connectors/orders-k3/config': [200, { ...AS_ASKED, more: '1' }],
      }),
    ).toContain('another way');
  });

  it('is refused by an answer that will not change', async () => {
    expect(await make(400)).toBe('Debezium did not accept it (HTTP 400).');
    expect(asked).toHaveLength(1);
  });
});

describe('an original with too much in it', () => {
  it('is left alone before its topics are described', async () => {
    const topicSpecs = jest.fn();
    const listTopics = async () => [
      { name: 'a', partitions: 5000, internal: false },
      { name: '__x', partitions: 1, internal: true },
    ];
    await expect(
      service({ listTopics, topicSpecs }).readTopics('kc', APP),
    ).rejects.toThrow(NothingCame);
    expect(topicSpecs).not.toHaveBeenCalled();
  });

  it('gives no queues', async () => {
    const queues = Array.from({ length: 1001 }, (_, i) => ({ name: `q${i}` }));
    answers = { 'GET /api/definitions': [200, { queues }] };
    await expect(service().readQueues('kc', APP)).rejects.toThrow(
      '1001 queues',
    );
  });
});

describe('the streams of an original', () => {
  const JSZ = 'GET /jsz?accounts=true&streams=true&config=true&consumers=true';
  const ORDERS = { name: 'ORDERS', subjects: ['orders.>'] };
  const AUDIT = { name: 'AUDIT', subjects: ['$JS.EVENT.ADVISORY.>'] };
  const LAST = { name: 'LAST', subjects: ['$JS.EVENT.ADVISORY.CONSUMER.*.>'] };
  const DURABLE = { durable_name: 'mailer', ack_policy: 'explicit' };
  const HEALTH = 'GET /healthz';
  const other = { name: 'other' };
  const told = {
    server_id: 'N1',
    streams: 2,
    consumers: 2,
    account_details: [
      {
        name: '$G',
        stream_detail: [
          {
            config: ORDERS,
            consumer_detail: [{ config: DURABLE }, { config: { name: 'x' } }],
          },
          { config: AUDIT },
        ],
      },
    ],
  };
  const found = [
    { stream: ORDERS, consumers: [DURABLE] },
    { stream: AUDIT, consumers: [] },
  ];
  const listed = async function* (all: object[]) {
    for (const config of all) yield { config };
  };

  beforeEach(() => {
    connect.mockReset().mockResolvedValue({
      jetstreamManager: async () => ({
        streams: { list: () => listed([ORDERS, AUDIT, LAST]) },
        consumers: {
          list: (of: string) => listed(of === 'ORDERS' ? [DURABLE] : []),
        },
      }),
      close: async () => undefined,
    });
  });

  it('are read where nothing is added to any of them', async () => {
    answers = { [HEALTH]: [200, { status: 'ok' }], [JSZ]: [200, told] };
    expect(await service().readStreams('kc', APP, [])).toEqual({
      kept: found,
      secret: 0,
      outside: 0,
      heard: [],
    });
    expect(asked).toEqual([HEALTH, JSZ]);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each<[string, Answer]>([
    ['is not there', [404]],
    ['knows only its own part', [200, { ...told, meta_cluster: {} }]],
    ['names fewer streams than it has', [200, { ...told, streams: 3 }]],
    [
      'names none of those it has',
      [200, { server_id: 'N1', streams: 3, consumers: 0 }],
    ],
    ['names fewer consumers than it has', [200, { ...told, consumers: 3 }]],
    [
      'does not say how a stream is set up',
      [
        200,
        {
          ...told,
          account_details: [{ name: '$G', stream_detail: [{}, {}] }],
        },
      ],
    ],
    ['says it keeps nothing', [200, { server_id: 'N1', disabled: true }]],
    ['is something else', [200, 'hello']],
    [
      'tells of more than one account',
      [200, { ...told, account_details: [...told.account_details, other] }],
    ],
  ])(
    'are asked of the server itself when that %s, and it is known which hears it',
    async (_what, answer) => {
      answers = { [HEALTH]: [200, { status: 'ok' }], [JSZ]: answer };
      const all = await service().readStreams('kc', APP, []);
      expect(all.kept).toEqual([...found, { stream: LAST, consumers: [] }]);
      expect(all.heard).toEqual(['AUDIT']);
    },
  );

  it('are not taken from a server that is still starting', async () => {
    answers = {
      [HEALTH]: [503, { status: 'unavailable' }],
      [JSZ]: [200, told],
    };
    await service().readStreams('kc', APP, []);
    expect(asked).toEqual([HEALTH]);
    expect(connect).toHaveBeenCalled();
  });

  it('are too many before anything is made of them', async () => {
    const many = Array.from({ length: 5000 }, () => ({ config: ORDERS }));
    answers = {
      [HEALTH]: [200, { status: 'ok' }],
      [JSZ]: [
        200,
        {
          server_id: 'N1',
          streams: 5000,
          consumers: 0,
          account_details: [{ name: '$G', stream_detail: many }],
        },
      ],
    };
    await expect(service().readStreams('kc', APP, [])).rejects.toThrow(
      NothingCame,
    );
    expect(connect).not.toHaveBeenCalled();
  });
});
