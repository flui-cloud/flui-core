import { linksBetween, relatedTo, StackLinkSource } from './stack-links.core';

const app = (id: string, env: object[] = [], over: object = {}) => ({
  id,
  slug: id,
  clusterId: 'c1',
  k8sNamespace: 'p-shop',
  env: env as never,
  ...over,
});
const sealed = (value: string) => `sealed:${value}`;
const open = (value: string) =>
  value.startsWith('sealed:') ? value.slice(7) : null;
const between = (apps: ReturnType<typeof app>[], over: object = {}) =>
  linksBetween({ apps, installs: [], services: [], open, ...over });
const pairs = (links: ReturnType<typeof linksBetween>) =>
  links.map((l) => [l.from, l.to, l.source, l.variable]);

describe('linksBetween', () => {
  it.each([
    ['a full address', 'postgres://u:p@db-svc.p-shop.svc.cluster.local:5432/x'],
    ['a short address without a port', 'postgres://u:p@db-svc/x'],
    ['the pooler', 'postgres://u:p@db-pooler.p-shop.svc.cluster.local/x'],
    ['a bare host', 'db-svc'],
    ['one of several instances', 'db-0.db-headless.p-shop.svc.cluster.local'],
  ])('finds %s inside an encrypted variable', (_what, value) => {
    const links = between([
      app('api', [{ name: 'DB', value: sealed(value), secret: true }]),
      app('db'),
    ]);
    expect(pairs(links)).toEqual([
      ['api', 'db', StackLinkSource.VARIABLE, 'DB'],
    ]);
    expect(JSON.stringify(links)).not.toContain('u:p');
  });

  it('finds a credential read from the other application', () => {
    const links = between([
      app('api', [
        {
          name: 'DATABASE_URL',
          value: '',
          externalSecretRef: { secretName: 'db-secret', key: 'URL' },
        },
      ]),
      app('db'),
    ]);
    expect(pairs(links)).toEqual([
      ['api', 'db', StackLinkSource.VARIABLE, 'DATABASE_URL'],
    ]);
  });

  it.each([
    ['another name that ends the same', 'http://my-db-svc:80'],
    ['a public address', 'https://db.example.com'],
    ['the same name elsewhere', 'http://db-svc.p-other.svc.cluster.local'],
    ['a longer name', 'http://db-svcs:80'],
  ])('does not take %s for the application', (_what, value) => {
    expect(between([app('api', [{ name: 'A', value }]), app('db')])).toEqual(
      [],
    );
  });

  it('does not match the same address on another cluster', () => {
    const elsewhere = app('db', [], { clusterId: 'c2' });
    expect(
      between([app('api', [{ name: 'A', value: 'db-svc' }]), elsewhere]),
    ).toEqual([]);
  });

  it('goes on when a value cannot be opened, and skips one still to be given', () => {
    const links = between([
      app('api', [
        { name: 'BROKEN', value: 'garbage', secret: true },
        { name: 'LATER', value: 'db-svc', pending: true },
        { name: 'OK', value: 'db-svc' },
      ]),
      app('db'),
    ]);
    expect(links.map((l) => l.variable)).toEqual(['OK']);
  });

  it('reads attached services and what an install was given to use', () => {
    const of = (install: string) => ({
      metadata: { catalogInstallId: install },
    });
    const links = between(
      [
        app('api'),
        app('cache'),
        app('chat', [], of('i1')),
        app('pg', [], of('i2')),
        app('old'),
      ],
      {
        services: [
          {
            applicationId: 'api',
            bbApplicationId: 'cache',
            catalogInstallId: null,
          },
        ],
        installs: [
          {
            id: 'i1',
            dependencyInstallIds: ['i2'],
            dependencyChoices: [{ existingApplicationId: 'old' }],
          },
        ],
      },
    );
    expect(pairs(links)).toEqual([
      ['api', 'cache', StackLinkSource.ATTACHED_SERVICE, undefined],
      ['chat', 'pg', StackLinkSource.CATALOG_DEPENDENCY, undefined],
      ['chat', 'old', StackLinkSource.CATALOG_DEPENDENCY, undefined],
    ]);
  });

  it('never names an application it was not given', () => {
    const services = [
      {
        applicationId: 'api',
        bbApplicationId: 'hidden',
        catalogInstallId: null,
      },
    ];
    expect(between([app('api')], { services })).toEqual([]);
  });

  it('stays quick on a long value', () => {
    const value = 'a-'.repeat(100_000);
    const started = Date.now();
    between([app('api', [{ name: 'A', value }])]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('relatedTo', () => {
  const uses = (from: string, to: string) => ({
    from,
    to,
    source: StackLinkSource.VARIABLE,
  });

  it('follows what an application uses and stops at who uses it', () => {
    const links = [
      uses('web', 'api'),
      uses('api', 'db'),
      uses('db', 'backup'),
      uses('other', 'db'),
      uses('site', 'web'),
    ];
    expect([...relatedTo(['api'], links).keys()].sort()).toEqual([
      'backup',
      'db',
      'web',
    ]);
  });

  it('ends when applications use each other', () => {
    const links = [uses('a', 'b'), uses('b', 'a')];
    expect([...relatedTo(['a'], links).keys()]).toEqual(['b']);
  });
});
