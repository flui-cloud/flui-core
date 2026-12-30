jest.mock('@kubernetes/client-node', () => ({}));

import { dump } from 'js-yaml';
import { CopySurroundings, detectReferences } from './copy-detector.core';
import type { NamedApp } from './source-names.core';

const app = (over: Partial<NamedApp> & { slug: string }): NamedApp => ({
  id: `00000000-0000-4000-8000-${over.slug.length.toString().padStart(12, '0')}`,
  label: over.slug,
  name: '',
  namespace: 'p-shop',
  ...over,
});

const around = (over: Partial<CopySurroundings> = {}): CopySurroundings => ({
  source: {
    apps: [
      app({ slug: 'shop-api-k3x9ab', label: 'api', name: 'shop api' }),
      // Named by hand: ordinary words, and names of objects only with what Flui adds.
      app({ slug: 'db', label: 'db', objects: ['db', 'db-svc', 'data-db-0'] }),
      app({ slug: 'api', label: 'old api' }),
    ],
    installs: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        label: 'umami',
        slug: 'umami-a7b8c9',
      },
    ],
    hosts: [{ host: 'shop.example.com', app: 'x', label: 'api' }],
    shared: [],
    sharedHosts: [],
  },
  others: [app({ slug: 'billing-z9y8x7', namespace: 'p-billing' })],
  own: { namespace: 'i-shop-c0d3x1', slugs: ['db-c0d3x1', 'api-c0d3x1'] },
  shared: [
    {
      name: 'mail',
      slug: 'mailhog-m1n2b3',
      namespace: 'p-shop',
      ports: [1025],
    },
  ],
  sharedHosts: ['smtp.example.net'],
  servers: [
    '198.51.100.7',
    '10.0.0.2',
    '2001:db8:0:0:0:0:0:9',
    'shop-worker-1',
    'master',
  ],
  ...over,
});

const reasonsFor = (value: string, over?: Partial<CopySurroundings>) =>
  detectReferences(
    [
      {
        component: 'web',
        files: [],
        yaml: [
          dump({
            kind: 'ConfigMap',
            metadata: { name: 'api-c0d3x1-config' },
            data: { SOMETHING: value },
          }),
        ],
      },
    ],
    around(over),
  ).map((r) => {
    expect(r).toMatchObject({ component: 'web', field: 'variable SOMETHING' });
    return r.reason;
  });

const b64 = (text: string) => Buffer.from(text).toString('base64');
const HOST = 'shop-api-k3x9ab-svc.p-shop.svc.cluster.local';

describe('references to the source in what is about to run', () => {
  it.each([
    ['a host', HOST],
    ['a host with its port', `${HOST}:8080`],
    ['the short name', 'shop-api-k3x9ab-svc'],
    ['another case', 'SHOP-API-K3X9AB-SVC'],
    ['the name with what a person gave, and what Flui adds', 'db-svc:5432'],
    ['one of its volumes', 'data-db-0'],
    ['an address with a login', `postgres://u:p@${HOST}:5432/x?sslmode=off`],
    ['one of many', `a.example.org,${HOST},b.example.org`],
    ['an encoded address', encodeURIComponent(`http://${HOST}/`)],
    ['a value encoded as a whole', b64(`url: http://${HOST}`)],
    ['a value encoded twice', b64(b64(`http://${HOST}`))],
    ['an encoded value inside JSON', JSON.stringify({ a: b64(HOST) })],
    [
      'an encoded value over many lines',
      b64(HOST.repeat(4)).replace(/(.{20})/g, '$1\n'),
    ],
    [
      'an escaped address',
      String.raw`{"u":"http:\/\/shop-api\u002dk3x9ab-svc"}`,
    ],
    ['the name inside an identifier', 'cache_shop-api-k3x9ab_v1'],
    ['an install', 'umami-a7b8c9-db-secret'],
    ['the id of an install', '11111111-1111-4111-8111-111111111111'],
  ])('finds %s', (_, value) => {
    const [reason, ...more] = reasonsFor(value);
    expect(reason).toMatch(/^It points at "(api|db|umami)" of the original/);
    expect(more).toEqual([]);
  });

  it.each([
    ['its public address', 'https://shop.example.com/login', /public address/],
    ['a server by address', 'http://198.51.100.7:30080', /address of a server/],
    ['a private one', 'redis://10.0.0.2', /address of a server/],
    ['one written as a name', 'app.198-51-100-7.nip.io', /address of a server/],
    ['one of the newer kind', 'http://[2001:db8::9]/', /address of a server/],
    ['a server by name', 'ssh shop-worker-1', /address of a server/],
    [
      'another application',
      'billing-z9y8x7-svc.p-billing',
      /neither in the copy/,
    ],
    ['one nobody recorded', 'x-svc.p-other.svc', /neither in the copy/],
    ['the space of the source', 'NAMESPACE p-shop', /place the original/],
    [
      'a secret of what is shared',
      'mailhog-m1n2b3-secret',
      /more than its address/,
    ],
    [
      'another port of what is shared',
      'mailhog-m1n2b3-svc.p-shop:9',
      /more than/,
    ],
  ])('finds %s', (_, value, reason) => {
    expect(reasonsFor(value)).toEqual([expect.stringMatching(reason)]);
  });

  it.each([
    ['short names inside other words', 'rapid dbname api-gateway mongodb://'],
    ['short names on their own', 'api db /api/v1 db.sqlite api:v2 db'],
    ['a name that only starts the same', 'https://api.example.org/db/users'],
    [
      'its own services',
      'http://api-c0d3x1-svc:80 db-c0d3x1-pooler.i-shop-c0d3x1.svc',
    ],
    [
      'the address of what is shared',
      'mailhog-m1n2b3-svc.p-shop.svc.cluster.local:1025',
    ],
    ['a shared address', 'smtp.example.net:587'],
    ['a mailbox at a public address', 'MAIL_FROM=ops@shop.example.com'],
    ['a longer or shorter address', 'www.shop.example.com example.com'],
    ['longer numbers', '1198.51.100.7 198.51.100.77 v198.51.100.7.4'],
    ['its own machine', 'http://127.0.0.1:3000 0.0.0.0 localhost'],
    ['a server with an ordinary name', 'role: master'],
    ['the API of the cluster', 'https://kubernetes.default.svc'],
    ['a random secret', 'kP9vQ2mZ7xT4wB8nR5cL1jH6gF3dS0aY'],
    [
      'an ordinary sentence',
      'Welcome to the production shop, api and db included',
    ],
  ])('leaves %s alone', (_, value) => {
    expect(reasonsFor(value)).toEqual([]);
  });

  it('reads a large file next to many applications without slowing down', () => {
    const others = Array.from({ length: 300 }, (_, i) =>
      app({ slug: `shop-${i}-z9y8x7`, namespace: 'p-x' }),
    );
    for (const piece of [
      'ab ',
      'aB1',
      '1:',
      '%41',
      '1.',
      '1-',
      'ops@shop.example.com ',
      'ops@shop.example.com',
      'a.',
    ]) {
      const text = piece.repeat(300_000 / piece.length);
      const before = process.cpuUsage();
      reasonsFor(text, { others });
      const { user, system } = process.cpuUsage(before);
      expect((user + system) / 1000).toBeLessThan(6000);
    }
  });

  describe('of an application that goes by an ordinary name', () => {
    const others = [
      'redis',
      'postgres',
      'grafana',
      'loki',
      'node',
      'front',
      'vault',
      'kube-state-metrics',
    ].map((slug) => app({ slug, namespace: 'flui-system' }));

    it.each([
      'redis-7',
      'postgres-17',
      'node-20',
      'front-config.yaml',
      'vault-secret',
      'job: kube-state-metrics',
      'grafana loki redis',
      'redis.example.org',
    ])('leaves %s alone', (value) => {
      expect(reasonsFor(value, { others })).toEqual([]);
    });

    it.each([
      'redis-svc:6379',
      'redis-svc.flui-system.svc.cluster.local',
      'redis.flui-system',
      'http://loki-headless:3100',
      'postgres-pooler',
      'kube-state-metrics-svc:8080',
    ])('finds %s', (value) => {
      expect(reasonsFor(value, { others })).toEqual([
        expect.stringContaining('neither in the copy nor shared'),
      ]);
    });

    it('is named only to whoever may read it', () => {
      const [redis] = others;
      const [hidden] = reasonsFor('redis-svc', { others });
      expect(hidden).not.toContain('redis');
      expect(
        reasonsFor('redis-svc', { others: [{ ...redis, readable: true }] }),
      ).toEqual([
        'It points at "redis", which is neither in the copy nor shared by the stack.',
      ]);
    });

    it('does not weaken what is known of the source', () => {
      expect(reasonsFor('db-secret', { others })).toEqual([
        'It points at "db" of the original stack.',
      ]);
    });
  });

  it('tells a mailbox from a login on a machine', () => {
    for (const mailbox of [
      'ops@shop.example.com',
      'Shop <ops@shop.example.com>',
      'mailto:ops@shop.example.com',
    ]) {
      expect(reasonsFor(mailbox)).toEqual([]);
    }
    for (const login of [
      'ssh deploy@shop.example.com',
      'rsync -a /data deploy@shop.example.com:/data',
      'https://user@shop.example.com/x',
      'ftp://me:ops@shop.example.com',
    ]) {
      expect(reasonsFor(login)).toHaveLength(1);
    }
  });

  it('allows a short name only where the copy could reach it by that name', () => {
    expect(reasonsFor('mailhog-m1n2b3-svc:1025')).toHaveLength(1);
    expect(
      reasonsFor('mailhog-m1n2b3-svc:1025', {
        own: { namespace: 'p-shop', slugs: ['api-c0d3x1'] },
      }),
    ).toEqual([]);
  });

  it('says where in a workload, and leaves the image alone', () => {
    const container = (over: object) => ({
      name: 'web',
      image: 'registry.example.com/shop-api-k3x9ab:1',
      ...over,
    });
    const found = detectReferences(
      [
        {
          component: 'web',
          files: ['/etc/a', '/etc/b'],
          yaml: [
            dump({
              kind: 'Deployment',
              metadata: { name: 'db', annotations: { note: HOST } },
              spec: {
                template: {
                  metadata: { labels: { app: 'db' } },
                  spec: {
                    containers: [
                      container({
                        env: [
                          {
                            name: 'PW',
                            valueFrom: { secretKeyRef: { name: 'db-secret' } },
                          },
                        ],
                        args: [HOST],
                        readinessProbe: {
                          httpGet: { httpHeaders: [{ value: HOST }] },
                        },
                      }),
                      container({ name: 'proxy', command: [HOST] }),
                    ],
                    volumes: [
                      { persistentVolumeClaim: { claimName: 'data-db-0' } },
                    ],
                  },
                },
              },
            }),
            dump({
              kind: 'Secret',
              metadata: { name: 'api-c0d3x1-secret' },
              data: { 'file-1': b64(HOST), TOKEN: b64(HOST) },
            }),
          ],
        },
      ],
      around(),
    );
    expect(found.map((f) => f.field).sort()).toEqual([
      'annotation note',
      'configuration file /etc/b',
      'health check',
      'label app',
      'name',
      'start command',
      'start command of helper container proxy',
      'variable PW',
      'variable TOKEN',
      'volume',
    ]);
    expect(JSON.stringify(found).includes('k3x9ab')).toBe(false);
  });
});
