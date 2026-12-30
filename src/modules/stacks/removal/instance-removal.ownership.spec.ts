jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { STUCK_AFTER_MS } from '../core/instance-removal.core';
import {
  CODE,
  ID,
  RemovalWorld,
  SPACE,
  removalWorld,
} from '../testing/removal-world';

const WEB = `web-${CODE}`;
const WEB_FQDN = `${WEB}.shop.example`;
const admin = { userId: 'u1', isAdmin: true } as never;

const web = (world: RemovalWorld) => world.rows.applications.rows[0];
const names = (world: RemovalWorld) => world.outside.records.map((r) => r.name);
/** As if what is left had been there for longer than Flui waits. */
const longAgo = (world: RemovalWorld) => {
  for (const remain of world.rows.instances.rows[0].remains) {
    remain.since = new Date(Date.now() - STUCK_AFTER_MS).toISOString();
  }
};

describe('an application that is not shown to be of the instance', () => {
  const untouched = async (world: RemovalWorld) => {
    const left = await world.whatIsLeft();
    expect(left).toMatchObject({
      applications: expect.arrayContaining([ID.web]),
      clients: expect.arrayContaining([ID.web]),
      images: expect.arrayContaining([ID.web]),
      credentials: expect.arrayContaining([ID.web]),
      endpoints: expect.arrayContaining([WEB_FQDN]),
      records: expect.arrayContaining([WEB]),
      keys: ['k1', 'k2'],
      grants: ['g1', 'g2'],
      runs: ['1', '2'],
      builds: ['b1 BUILDING', 'b2 BUILDING'],
    });
    expect(web(world).status).toBe('running');
  };

  it('keeps its builds, keys, sign-in and addresses too', async () => {
    const world = removalWorld();
    web(world).k8sNamespace = 'p-shop';
    expect(await world.finish(5)).toMatchObject({
      state: 'removal_blocked',
      remains: [{ kind: 'application', name: 'web', notOurs: true }],
    });
    await untouched(world);
  });

  it('is one that also answers for something outside, and is left with that address', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.push({
      id: 'e2',
      applicationId: ID.web,
      fqdn: 'other.shop.example',
      dnsRecordType: 'A',
      clusterId: ID.cluster,
      k8sNamespace: 'p-shop',
    });
    expect(await world.finish(5)).toMatchObject({
      state: 'removal_blocked',
      remains: [
        {
          kind: 'application',
          name: 'web',
          notOurs: true,
          reason: expect.stringContaining('other.shop.example'),
        },
      ],
    });
    await untouched(world);
  });
});

describe('a DNS record', () => {
  const ELSEWHERE = '198.51.100.9';

  it.each([
    ['ready', false],
    ['deleted', true],
  ])(
    'is left alone once a person pointed it elsewhere, on a cluster that is %s',
    async (status, gone) => {
      const world = removalWorld();
      Object.assign(world.rows.clusters.rows[0], {
        status,
        deletedAt: gone ? new Date() : null,
      });
      Object.assign(world.outside.records[0], { value: ELSEWHERE, labels: {} });
      expect((await world.finish()).state).toBe('removed');
      expect(names(world)).toEqual([WEB, 'auth']);
    },
  );

  it('loses only the value of the cluster where a person added theirs', async () => {
    const world = removalWorld();
    world.outside.records.push(
      world.record(WEB, { recordId: 'theirs', value: ELSEWHERE, labels: {} }),
    );
    expect((await world.finish()).state).toBe('removed');
    expect(world.outside.records.map((r) => r.recordId)).toEqual([
      'r-auth',
      'theirs',
    ]);
  });

  it('loses only that value when its address is off the books already', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    world.outside.records.push(
      world.record(WEB, { recordId: 'theirs', value: ELSEWHERE, labels: {} }),
    );
    expect((await world.finish()).state).toBe('removed');
    expect(world.outside.records.map((r) => r.recordId)).toEqual([
      'r-auth',
      'theirs',
    ]);
  });

  it('keeps its application until the provider answers, so one without a mark is still known', async () => {
    const world = removalWorld();
    for (const record of world.outside.records) delete record.labels;
    world.outside.down.add('dns');
    await world.finish(3);
    expect(web(world).status).toBe('running');

    longAgo(world);
    expect(await world.finish(1)).toMatchObject({
      state: 'removal_blocked',
      remains: [
        {
          kind: 'DNS record',
          name: WEB_FQDN,
          where: 'shop.example',
          reason: expect.stringContaining('did not confirm'),
        },
      ],
    });

    world.outside.down.clear();
    expect((await world.finish()).state).toBe('removed');
    expect(names(world)).toEqual(['auth']);
  });

  it('is known by what the removal of its application wrote down', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    for (const record of world.outside.records) delete record.labels;
    Object.assign(web(world), {
      deletedAt: new Date(),
      metadata: { dnsRecordsLeft: WEB_FQDN },
    });
    world.outside.down.add('dns');
    expect(await world.finish(4)).toMatchObject({
      state: 'removing',
      remains: [{ kind: 'DNS record', name: WEB_FQDN }],
    });
    world.outside.down.clear();
    expect((await world.finish()).state).toBe('removed');
    expect(names(world)).toEqual(['auth']);
  });

  it('is not forgotten when its zone leaves Flui, and an administrator can let it go', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    web(world).metadata = { dnsRecordsLeft: WEB_FQDN };
    world.outside.down.add('dns');
    await world.finish(2);
    world.outside.down.clear();
    world.rows.assignments.rows.length = 0;
    world.rows.zones.rows.length = 0;

    const waiting = await world.finish(4);
    expect(waiting).toMatchObject({
      state: 'removing',
      remains: [
        {
          kind: 'DNS record',
          name: WEB_FQDN,
          reason: expect.stringContaining('no longer connected'),
        },
      ],
    });
    // Nothing waits for a zone that may never come back.
    expect((await world.whatIsLeft()).applications).toEqual([ID.shared]);

    longAgo(world);
    expect((await world.finish(1)).state).toBe('removal_blocked');
    await world.service.abandon(ID.instance, admin);
    expect(await world.finish(2)).toMatchObject({
      state: 'removed',
      remains: [{ kind: 'DNS record', name: WEB_FQDN, outside: true }],
    });
    expect(names(world)).toEqual([WEB, 'auth']);
  });

  it('is looked for in a zone that does not answer only when one was known there', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    world.outside.records = [];
    world.outside.down.add('dns');
    expect(await world.finish()).toMatchObject({
      state: 'removed',
      lastError: null,
      remains: [{ kind: 'DNS zone', name: 'shop.example', outside: true }],
    });
  });
});

describe('the client an install signs its users in with', () => {
  const signedIn = () => {
    const world = removalWorld();
    Object.assign(world.rows.installs.rows[0], {
      oidcAppId: 'client-1',
      oidcProjectId: 'p',
      identityInstallId: 'idp',
    });
    world.outside.installClients.add('client-1');
    return world;
  };

  it('goes with it, and is listed while it does not', async () => {
    const world = signedIn();
    world.outside.clients.delete(ID.web);
    world.outside.down.add('identity');
    expect(await world.finish(5)).toMatchObject({
      state: 'removing',
      remains: [
        {
          kind: 'sign-in client',
          name: 'db',
          reason: expect.stringContaining('did not answer as expected'),
        },
      ],
    });
    world.outside.down.clear();
    expect((await world.finish()).state).toBe('removed');
    expect(world.outside.installClients.size).toBe(0);
    expect(world.rows.installs.rows[0].oidcAppId).toBeNull();
  });

  it('does not hold a removal whose identity service went with its cluster', async () => {
    const world = signedIn();
    world.outside.identity = 'gone';
    world.outside.down.add('identity');
    expect(await world.finish()).toMatchObject({
      state: 'removed',
      remains: [],
    });
  });

  it('is told of when that cluster was only given up for lost', async () => {
    const world = signedIn();
    world.outside.identity = 'lost';
    world.outside.down.add('identity');
    const { state, remains } = await world.finish();
    expect(state).toBe('removed');
    expect(remains.map((r) => [r.kind, r.name, r.outside])).toEqual(
      expect.arrayContaining([
        ['sign-in client', 'web', true],
        ['sign-in client', 'db', true],
      ]),
    );
  });
});

describe('what stays outside Flui', () => {
  const listed = async (world: RemovalWorld) => {
    const { state, remains } = await world.finish();
    expect(state).toBe('removed');
    expect(remains.every((r) => r.outside)).toBe(true);
    return remains.map(({ kind, name, where, reason }) => [
      kind,
      name,
      where,
      reason,
    ]);
  };

  it('has its last backup apart, with its end, and not the one that came to nothing', async () => {
    const world = removalWorld();
    const last = (state: string, metadata = {}) => ({
      id: `a${state}`,
      applicationId: ID.db,
      expiresAt: new Date('2027-01-27T10:00:00Z'),
      manifestSummary: { kind: 'last-backup' },
      metadata,
      locations: [{ state, destination: { id: 'd1', name: 'Backups EU' } }],
    });
    world.rows.artifacts.rows.push(last('available'), last('uploading'));
    expect(await listed(world)).toEqual([
      [
        'last backup',
        'db',
        'Backups EU',
        'Kept until 2027-01-27, and then deleted. Until then it can be restored into a new database, or deleted, among the backups.',
      ],
    ]);
  });

  it.each([
    ['It never became ready.', 1],
    [null, 0],
  ])('says why it went without a last backup: %s', async (without, times) => {
    const world = removalWorld();
    const [instance] = world.rows.instances.rows;
    instance.dataWanted = { lastBackup: { at: 'x', without } } as never;
    expect(await listed(world)).toEqual(
      Array(times).fill([
        'last backup',
        instance.code,
        undefined,
        `It was removed without one. ${without}`,
      ]),
    );
  });

  it('is listed by name once the instance is removed, and holds nothing back', async () => {
    const world = removalWorld();
    Object.assign(web(world), {
      buildPath: 'github-actions',
      webhookToken: 'flui_wh_x',
    });
    const built = (id: string, applicationId: string, imageRef: string) => ({
      id,
      applicationId,
      imageRef,
      status: 'COMPLETED',
      provider: 'GITHUB_ACTIONS',
      createdAt: new Date(),
    });
    world.rows.builds.rows.push(
      built('b3', ID.web, 'ghcr.io/acme/shop/web:a1'),
      built('b4', ID.web, 'ghcr.io/acme/shop/web:b2'),
      built('b5', ID.web, 'ghcr.io/acme/shop/web:shared'),
      built('b6', ID.shared, 'ghcr.io/acme/shop/web:shared'),
      built('b7', ID.web, 'registry.example.com/apps/x:a1'),
    );
    const at = (expiresAt: Date | null, state = 'available') => ({
      id: `a${Math.random()}`,
      applicationId: ID.db,
      expiresAt,
      locations: [{ state, destination: { id: 'd1', name: 'Backups EU' } }],
    });
    world.rows.artifacts.rows.push(
      at(new Date('2027-01-03T10:00:00Z')),
      at(new Date('2027-01-09T10:00:00Z')),
      at(new Date('2027-05-09T10:00:00Z'), 'expired'),
      { ...at(null), applicationId: ID.shared },
    );
    const secrets = 'WEB_K3X9Q2';
    expect(await listed(world)).toEqual([
      [
        'images',
        'ghcr.io/acme/shop/web',
        'GitHub',
        'Built for this instance: a1, b2.',
      ],
      [
        'backups',
        'db',
        'Backups EU',
        '2 copies, the last one kept until 2027-01-09.',
      ],
      [
        'build workflow',
        `.github/workflows/flui-${WEB}.yml`,
        'acme/shop',
        undefined,
      ],
      ...[
        `FLUI_WEBHOOK_TOKEN_${secrets}`,
        `FLUI_REGISTRY_USER_${secrets}`,
        `FLUI_REGISTRY_TOKEN_${secrets}`,
      ].map((name) => ['repository secret', name, 'acme/shop', undefined]),
    ]);
  });

  it('includes the copies of a zone that still answer, or that nobody could read', async () => {
    const world = removalWorld();
    world.rows.replicas.rows.push({
      id: 'r1',
      dnsZoneId: ID.zone,
      dnsProvider: 'scaleway',
      providerZoneId: 'copy',
    });
    world.outside.copies = [world.record(WEB), world.record('auth')];
    const where = 'shop.example at scaleway';
    expect(await listed(world)).toEqual([
      ['copy of a DNS record', WEB_FQDN, where, expect.any(String)],
    ]);

    const silent = removalWorld();
    silent.rows.replicas.rows.push(...world.rows.replicas.rows);
    silent.outside.down.add('copy');
    expect(await listed(silent)).toEqual([
      [
        'copy of a DNS record',
        WEB_FQDN,
        where,
        expect.stringContaining('did not answer'),
      ],
    ]);
  });

  it('is nothing for an instance that left nothing', async () => {
    expect(await listed(removalWorld())).toEqual([]);
  });

  it('includes an application deleted earlier that ran somewhere else', async () => {
    const world = removalWorld();
    world.rows.endpoints.rows.length = 0;
    Object.assign(web(world), {
      deletedAt: new Date(),
      k8sNamespace: 'p-shop',
    });
    expect((await listed(world)).map(([kind, name]) => [kind, name])).toEqual([
      ['application', 'web'],
    ]);
    expect(world.outside.things.some((t) => t.metadata.name === SPACE)).toBe(
      false,
    );
  });
});
