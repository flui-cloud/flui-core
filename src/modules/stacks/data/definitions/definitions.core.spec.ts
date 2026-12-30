import type { SnapshotComponent } from '../../core/stack-snapshot.core';
import { connectorFor } from './connectors.core';
import {
  NothingCame,
  atMost,
  isTellable,
  consumerFor,
  inOrderOfFilling,
  isFilledFromOutside,
  rabbitFor,
  startsWith,
  streamFor,
  topicFor,
  withoutSecrets,
} from './definitions.core';

const component = (
  engine: string | null,
  ref: string,
  volumes: object[] = [{ name: 'data' }],
): SnapshotComponent =>
  ({
    image: { ref },
    configuration: {
      volumes,
      labels: engine ? { 'flui.cloud/db-engine': engine } : {},
    },
  }) as never;
const kafka = component('kafka', 'ghcr.io/flui-cloud/kafka:4.4.0');

describe('what each component starts with', () => {
  it('promises of a connector only what is true of it', () => {
    const debezium = component(null, 'ghcr.io/x/debezium-connect:3.7.1.Final');
    Object.assign(debezium.configuration, {
      labels: { 'flui.cloud/catalog-app': 'debezium' },
    });
    expect(startsWith(debezium, null)).toMatch(
      /passwords and every setting Flui does not know stay behind/,
    );
  });

  it('says what comes along and what never does', () => {
    expect(startsWith(kafka, null)).toMatch(/^The topics.*No messages/);
    expect(
      startsWith(component('openbao', 'openbao/openbao:2.7'), 'permission'),
    ).toMatch(/keys of its own/);
  });

  it('is empty, and says so, for whoever may not copy data and for a version never proven', () => {
    expect(startsWith(kafka, 'permission')).toMatch(/^Empty: .*may copy/);
    expect(startsWith(component('kafka', 'apache/kafka:3.9.0'), null)).toMatch(
      /^Empty: Flui was not seen/,
    );
    expect(startsWith(component(null, 'ghcr.io/acme/thing:1'), null)).toMatch(
      /does not recognise/,
    );
    expect(
      startsWith(component(null, 'ghcr.io/acme/api:1', []), null),
    ).toBeNull();
  });
});

describe('a topic', () => {
  it('fits the servers there are', () => {
    expect(
      topicFor(
        {
          topic: 'orders',
          numPartitions: 3,
          replicationFactor: 3,
          configs: {
            'retention.ms': '1000',
            'min.insync.replicas': '2',
            'leader.replication.throttled.replicas': '0:1',
          },
        },
        1,
      ),
    ).toEqual({
      topic: 'orders',
      numPartitions: 3,
      replicationFactor: 1,
      configs: { 'retention.ms': '1000' },
    });
  });
});

describe('a stream', () => {
  it('keeps no position of the original', () => {
    expect(
      streamFor({
        name: 'COPY',
        first_seq: 90,
        num_replicas: 3,
        mirror: { name: 'ORDERS', opt_start_seq: 50 },
        metadata: { '_nats.ver': '2', team: 'shop' },
      }),
    ).toEqual({
      name: 'COPY',
      num_replicas: 1,
      mirror: { name: 'ORDERS' },
      metadata: { team: 'shop' },
    });
    expect(
      consumerFor({
        durable_name: 'late',
        deliver_policy: 'by_start_sequence',
        opt_start_seq: 50,
      }),
    ).toEqual({ durable_name: 'late', deliver_policy: 'all' });
  });

  it('is never filled from another server, and comes after those it is filled from', () => {
    expect(
      isFilledFromOutside({ sources: [{ name: 'A', external: { api: 'x' } }] }),
    ).toBe(true);
    expect(isFilledFromOutside({ mirror: { name: 'A', domain: 'hub' } })).toBe(
      true,
    );
    expect(isFilledFromOutside({ mirror: { name: 'A' } })).toBe(false);
    expect(
      inOrderOfFilling<Record<string, unknown>>([
        { name: 'B', mirror: { name: 'A' } },
        { name: 'A' },
      ]).map((s) => s.name),
    ).toEqual(['A', 'B']);
  });

  it('stays behind when a password is written in it', () => {
    expect(
      withoutSecrets(
        [
          { name: 'A' },
          { name: 'B', metadata: { password: 'hunter22x' } },
          { name: 'C', description: 'uses s3cretOfTheSource' },
        ],
        ['s3cretOfTheSource'],
      ),
    ).toEqual({ kept: [{ name: 'A' }], secret: 2 });
  });
});

describe('a password with quotes and backslashes', () => {
  const secret = String.raw`ab"cd\ef"gh12`;
  it.each([
    ['as it is', { note: `x ${secret}` }],
    ['as the name of something', { [secret]: 1 }],
    ['in JSON in a text', { note: JSON.stringify({ a: secret }) }],
  ])('is found %s', (_, value) => {
    expect(isTellable(value, [secret])).toBe(false);
  });

  it('is found by what it is called too', () => {
    expect(isTellable({ password: '"hunter22"x' }, [])).toBe(false);
    expect(isTellable({ note: 'password="hunter22"' }, [])).toBe(false);
    expect(isTellable({ note: 'say "hi"', name: 'orders' }, [])).toBe(true);
  });
});

describe('how much comes along', () => {
  it('has a limit for each engine, said in words', () => {
    expect(() =>
      atMost('kafka', { topic: 500, partition: 2000 }),
    ).not.toThrow();
    expect(() => atMost('kafka', { topic: 5, partition: 2001 })).toThrow(
      'The original has 2001 partitions and Flui brings along at most 2000, so it starts empty.',
    );
    expect(() => atMost('rabbitmq', { queue: 100_000 })).toThrow(NothingCame);
  });
});

describe('what RabbitMQ is set up with', () => {
  const found = {
    users: [{ name: 'flui', password_hash: 'h1' }, { name: 'worker' }],
    permissions: [{ user: 'worker', vhost: '/' }],
    topic_permissions: [{ user: 'worker' }],
    vhosts: [{ name: '/' }, { name: 'billing' }],
    queues: [
      { name: 'orders', vhost: '/', arguments: {} },
      { name: 'held', vhost: '/', arguments: { password: 'hunter22x' } },
    ],
    exchanges: [
      { name: 'events', vhost: '/', type: 'topic' },
      { name: 'far', vhost: '/', type: 'x-federation-upstream' },
    ],
    bindings: [
      {
        source: 'events',
        vhost: '/',
        destination: 'orders',
        destination_type: 'queue',
      },
      {
        source: 'events',
        vhost: '/',
        destination: 'held',
        destination_type: 'queue',
      },
      {
        source: 'far',
        vhost: '/',
        destination: 'orders',
        destination_type: 'queue',
      },
      {
        source: 'amq.topic',
        vhost: '/',
        destination: 'orders',
        destination_type: 'queue',
      },
    ],
    policies: [{ name: 'short', vhost: '/', definition: {} }],
    parameters: [
      { component: 'shovel', value: { 'src-uri': 'amqp://a:b@far' } },
      {
        component: 'vhost-limits',
        vhost: 'billing',
        value: { 'max-queues': 4 },
      },
    ],
  };

  it('takes no user, password or link, nor what would point at something left behind', () => {
    const { definitions, links, secret, counts } = rabbitFor(found, 'mine', []);
    expect(Object.keys(definitions).sort()).toEqual([
      'bindings',
      'exchanges',
      'parameters',
      'permissions',
      'policies',
      'queues',
      'vhosts',
    ]);
    expect(JSON.stringify(definitions)).not.toMatch(
      /worker|password|shovel|"held"|"far"/,
    );
    expect(counts).toMatchObject({ queues: 1, exchanges: 1, bindings: 2 });
    expect({ links, secret }).toEqual({ links: 1, secret: 1 });
    expect(definitions.permissions).toEqual([
      expect.objectContaining({ user: 'mine', vhost: 'billing' }),
    ]);
  });

  it('takes nothing of a virtual host that stays behind', () => {
    const vhost = 'held';
    const { definitions, secret, along } = rabbitFor(
      {
        vhosts: [
          { name: '/' },
          { name: vhost, description: 'password=hunter22x' },
        ],
        queues: [
          { name: 'a', vhost: '/' },
          { name: 'b', vhost },
        ],
        exchanges: [{ name: 'c', vhost }],
        bindings: [
          { source: 'c', vhost, destination: 'b', destination_type: 'queue' },
        ],
        policies: [{ name: 'd', vhost }],
        parameters: [{ component: 'vhost-limits', vhost, value: {} }],
      },
      'mine',
      [],
    );
    expect(JSON.stringify(definitions)).not.toContain('held');
    expect(definitions.queues).toHaveLength(1);
    expect({ secret, along }).toEqual({ secret: 1, along: 5 });
  });
});

describe('a connector', () => {
  const place = {
    code: 'k3x9ab',
    names: {
      apps: [
        {
          id: 'pg',
          label: 'db',
          name: 'db',
          slug: 'db-aaaaaa',
          namespace: 'p-shop',
        },
        {
          id: 'kf',
          label: 'kafka',
          name: 'kafka',
          slug: 'kafka-bbbbbb',
          namespace: 'p-shop',
        },
      ],
      installs: [],
      hosts: [],
      shared: [
        {
          id: 'sh',
          label: 'x',
          name: 'x',
          slug: 'stats-cccccc',
          namespace: 'p-x',
          dependency: 'stats',
        },
      ],
      sharedHosts: [],
    },
    secrets: [
      { app: 'pg', variable: 'P', value: 'originalpassword01' },
      { app: 'pg', variable: 'Q', value: 'originalpassword' },
    ],
    fill: (hole: { put: string; app?: string }) =>
      hole.put === 'slug'
        ? { pg: 'db-k3x9ab', kf: 'kafka-k3x9ab' }[hole.app]
        : hole.put === 'namespace'
          ? 'i-shop-k3x9ab'
          : null,
    signIn: (id: string) =>
      id === 'pg'
        ? {
            user: 'shop',
            password: 'copypassword01',
          }
        : null,
    variables: new Map([['OWN', 'value']]),
  };
  const config = {
    'connector.class': 'io.debezium.connector.postgresql.PostgresConnector',
    'database.hostname': 'db-aaaaaa-svc.p-shop.svc.cluster.local',
    'database.user': 'cdc',
    'database.password': 'originalpassword01',
    'topic.prefix': 'shopdb',
    'slot.name': 'shop_orders',
  };
  const made = (more: object) =>
    connectorFor(
      { name: 'orders', config: { ...config, ...more } },
      place as never,
    ) as Record<string, any>;

  it('reads the copy, as the copy signs in, under names of its own', () => {
    const { name, config: own, missing } = made({});
    expect(name).toBe('orders-k3x9ab');
    expect(own).toMatchObject({
      'database.hostname': 'db-k3x9ab-svc.i-shop-k3x9ab.svc.cluster.local',
      'database.user': 'shop',
      'database.password': 'copypassword01',
      'topic.prefix': 'shopdb',
      'slot.name': 'shop_orders_k3x9ab',
      'publication.name': 'dbz_publication_k3x9ab',
    });
    expect(missing).toEqual([]);
  });

  const HARMLESS = {
    'table.include.list': 'public.orders,public.order_lines',
    'publication.autocreate.mode': 'filtered',
    'heartbeat.interval.ms': '5000',
    'key.converter': 'org.apache.kafka.connect.json.JsonConverter',
    'key.converter.schemas.enable': 'false',
    'topic.creation.default.partitions': '3',
    'topic.creation.groups': 'audit',
    'topic.creation.audit.include': 'shopdb.audit.*',
    transforms: 'route,outbox',
    'transforms.route.type': 'org.apache.kafka.connect.transforms.RegexRouter',
    'transforms.route.regex': 'shopdb.public.(.*)',
    'transforms.route.replacement': 'shop.$1',
    'transforms.outbox.type': 'io.debezium.transforms.outbox.EventRouter',
    'transforms.outbox.route.topic.replacement': 'shop.${routedByValue}',
    'transforms.outbox.table.field.event.key': 'aggregate_id',
  };

  it('keeps every setting Flui knows, a name in braces that is no reference with them', () => {
    const { config: own, missing } = made(HARMLESS);
    expect(own).toMatchObject(HARMLESS);
    expect(missing).toEqual([]);
  });

  it('goes without anything Flui does not know, whatever is in it, and says which', () => {
    const unknown = {
      'database.sslpassword': 'abc',
      'value.converter.basic.auth.user.info': 'shop:hunter22',
      'producer.override.sasl.jaas.config':
        'x required username="${env:OWN}" password="reallythere";',
      'signal.kafka.bootstrap.servers':
        'kafka.prod.example.com:9092,${env:OWN}',
      'transforms.a.static.value': 'reallythere',
      'transforms.a.type': 'org.acme.Sign',
      'database.initial.statements': 'select 1',
      'made.up': 'x',
      'key.converter': 'org.acme.Converter',
      'database.port': '5432/x?user=y',
      'database.dbname': 'shop?host=db.prod.example.com&user=x',
    };
    const { config: own, missing } = made(unknown);
    for (const key of Object.keys(unknown))
      expect(own).not.toHaveProperty([key]);
    expect(missing).toEqual([
      'database.sslpassword',
      'value.converter.basic.auth.user.info',
      'producer.override.sasl.jaas.config',
      'signal.kafka.bootstrap.servers',
      'transforms.a.static.value',
      'transforms.a.type',
      'database.initial.statements',
      '…',
      'key.converter',
      'database.port',
      'database.dbname',
    ]);
  });

  it('looks at what is in a setting it knows too', () => {
    const { config: own, missing } = made({
      'table.include.list': 'originalpassword01',
      'topic.heartbeat.prefix': 'http://shop:hunter22x@db-aaaaaa-svc/',
      'schema.include.list': '${env:OWN}',
      'database.dbname': '${env:OWN}',
      'column.include.list': '${env:OWN},b',
      'schema.exclude.list': '${env:THEIRS}',
      'table.exclude.list': '${file:/run/x:key}',
    });
    expect(own['schema.include.list']).toBe('${env:OWN}');
    expect(own['database.dbname']).toBe('${env:OWN}');
    expect(missing).toEqual([
      'table.include.list',
      'topic.heartbeat.prefix',
      'column.include.list',
      'schema.exclude.list',
      'table.exclude.list',
    ]);
    expect(JSON.stringify(own)).not.toMatch(/originalpassword01|hunter22x/);
  });

  it('never says a secret that is in the name of a setting', () => {
    const { config: own, missing } = made({
      'column.mask.hash.SHA-256.with.salt.CzQMA0cB5K': 'public.orders.who',
      'column.mask.hash.v2.SHA-256.with.salt.password': 'public.orders.who',
      'snapshot.select.statement.overrides.public.orders': 'select 1',
      'transforms.hunter22.password': 'x',
      'transforms.originalpassword.regex': 'x',
    });
    expect(missing).toEqual([
      'column.mask.hash.…',
      'snapshot.select.statement.overrides.…',
      'transforms.…',
      '…',
    ]);
    expect(Object.keys(own).join()).not.toContain('salt');
  });

  it.each([
    ['another database', { 'database.hostname': 'db.example.com' }],
    ['one by its number', { 'database.hostname': '10.0.0.4' }],
    ['a shared one', { 'database.hostname': 'stats-cccccc-svc.p-x' }],
    [
      'something that is no database',
      { 'database.hostname': 'kafka-bbbbbb-svc' },
    ],
    [
      'another kind of engine',
      { 'connector.class': 'io.debezium.connector.mysql.MySqlConnector' },
    ],
    ['a class Flui does not know', { 'connector.class': 'org.acme.HttpSink' }],
    ['somewhere else', { 'topic.prefix': 'https://kafka.example.com' }],
  ])('is not made when it reads or writes %s', (_, more) => {
    expect(made(more)).toHaveProperty('refused');
  });
});
