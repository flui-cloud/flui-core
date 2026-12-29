jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { loadAll } from 'js-yaml';
import { resolveDeployTarget } from '../../applications/utils/deploy-identity.util';
import { objectNames } from '../core/copy-objects.core';
import type { CopyAnswers, CopyDestination } from '../core/copy-remap.core';
import {
  CopyWorld,
  SECRETS,
  STACK_ID,
  copyWorld,
  id,
  unseal,
} from '../testing/stack-copy-world';
import { noteOf, wordsOf } from '../core/copy-notes.core';
import { coded } from '../testing/copy-note-words';

const ADDRESSES = {
  'shop.example.com': 'shop-c0d3x1.preview.example.org',
  'stats.example.com': 'stats-c0d3x1.preview.example.org',
};
const ANSWERS: CopyAnswers = {
  'umami-umami': { UMAMI_ADMIN_PASSWORD: { use: 'value', value: 'a new one' } },
  api: {
    STRIPE_KEY: { use: 'value', value: 'sk_test_of_the_copy' },
    PARTNER_URL: { use: 'source' },
    GATEWAY_KEY: { use: 'nothing' },
  },
};

async function copy(
  w: CopyWorld,
  destination: CopyDestination,
  answers: CopyAnswers = ANSWERS,
) {
  const snapshot = await w.service.photograph(STACK_ID);
  const remap = await w.service.remap(snapshot, { destination, answers });
  const copied = await w.service.settle(snapshot, remap);
  const manifests = copied.components.map((c) => w.service.manifestsOf(c));
  const refused = await w.service.referencesIn(snapshot, remap, manifests);
  const of = (name: string) =>
    copied.components.find((c) => c.component.source.label === name);
  const env = (name: string) =>
    Object.fromEntries(
      of(name).application.env.map((v) => [
        v.name,
        v.pending ? null : v.secret && v.value ? unseal(v.value) : v.value,
      ]),
    );
  return { snapshot, remap, copied, manifests, refused, of, env };
}

describe('a copy of a stack', () => {
  let w: CopyWorld;
  beforeEach(() => {
    w = copyWorld();
  });

  it('keeps no secret of the source in the snapshot, in any form', async () => {
    const snapshot = await w.service.photograph(STACK_ID);
    const written = JSON.stringify(snapshot);
    for (const value of [...Object.values(SECRETS), 'not-kept', 'sealed:']) {
      const forms = [
        value,
        encodeURIComponent(value),
        Buffer.from(value).toString('base64'),
        Buffer.from(value).toString('hex'),
      ];
      expect(forms.filter((form) => written.includes(form))).toEqual([]);
    }
    expect(w.levels).toEqual(['REPEATABLE READ']);
    const sealed = w.service.seal(snapshot);
    expect(sealed.includes('shop')).toBe(false);
    expect(w.service.unseal(sealed)).toEqual(snapshot);
  });

  it('goes from the snapshot to manifests that never name the source', async () => {
    const { remap, copied, refused, env, of } = await copy(
      w,
      w.instance({ addresses: ADDRESSES }),
    );
    expect(remap.refused).toEqual([]);
    expect(remap.clashes).toEqual([]);
    expect(refused).toEqual([]);

    expect(copied.components.map((c) => c.application.slug)).toEqual([
      'api-db-c0d3x1',
      'umami-db-c0d3x1',
      'umami-umami-c0d3x1',
      'api-c0d3x1',
    ]);
    const { POSTGRES_PASSWORD: own, ...block } = env('postgres');
    expect(own).toHaveLength(32);
    expect(own).not.toBe(SECRETS.dbPassword);
    expect(block).toMatchObject({
      POSTGRES_USER: 'api-db-c0d3x1',
      FLUI_PG_STANDBY: '',
      FLUI_CONNECTION_URL: `postgresql://api-db-c0d3x1:${own}@api-db-c0d3x1-pooler.i-shop-c0d3x1.svc.cluster.local:5432/api-db-c0d3x1`,
    });
    expect(env('umami-umami')).toMatchObject({
      DATABASE_URL: `postgresql://umami:${env('umami-db').POSTGRES_PASSWORD}@umami-db-c0d3x1-svc:5432/umami`,
      UMAMI_ADMIN_PASSWORD: 'a new one',
    });
    expect(env('umami-umami').TWO_FACTOR_ENCRYPTION_KEY).toMatch(
      /^[0-9a-f]{64}$/,
    );
    const api = env('api');
    expect(api).toMatchObject({
      REPORTS_URL: `postgres://umami:${env('umami-db').POSTGRES_PASSWORD}@umami-db-c0d3x1-svc:5432/umami`,
      STRIPE_KEY: 'sk_test_of_the_copy',
      PUBLIC_URL: 'https://shop-c0d3x1.preview.example.org/',
      PARTNER_URL: 'https://partner.example.net/v1',
      MAIL_HOST: 'mailhog-m1n2b3-svc.p-shop.svc.cluster.local',
      LOG_LEVEL: 'info',
      WEBHOOK_TOKEN: null,
    });
    expect(api).not.toHaveProperty('GATEWAY_KEY');
    expect(api.SESSION_SECRET).toHaveLength(SECRETS.session.length);
    expect(api.SESSION_SECRET).not.toBe(SECRETS.session);

    const { application, jobs } = of('api');
    expect(application).toMatchObject({
      startCommand: 'node server.js --self http://api-c0d3x1-svc:8080',
      deployOnPush: false,
      replicas: 2,
      imageRef: `ghcr.io/acme/shop:4f1c2e9@${w.digest('a')}`,
      sourceConfig: { gitUrl: 'https://github.com/acme/shop.git' },
    });
    expect(application.configFiles[0].content).toBe(
      'stats: http://umami-umami-c0d3x1-svc.i-shop-c0d3x1.svc.cluster.local:3000\nmail: mailhog-m1n2b3-svc.p-shop.svc.cluster.local:1025\n',
    );
    expect(jobs).toMatchObject([
      {
        resourceName: 'api-c0d3x1-nightly',
        command: 'curl http://api-c0d3x1-svc:8080/report',
      },
    ]);
    expect(
      application.env.find((v) => v.name === 'DATABASE_URL').externalSecretRef,
    ).toEqual({
      secretName: 'api-db-c0d3x1-secret',
      key: 'FLUI_CONNECTION_URL',
    });
    expect(of('postgres').attachedTo).toEqual({
      applicationId: application.id,
      service: 'db',
    });
  });

  it('shares no name at all with the source it is made next to', async () => {
    const { copied, refused, manifests } = await copy(w, w.clone());
    expect(refused).toEqual([]);
    const names = (app: any, jobs: string[]) =>
      objectNames({ ...app, pooled: !!app.pooler }, jobs).map((o) => o.name);
    const sources = [w.api, w.db, w.umamiDb, w.umamiApp];
    const before = new Set([
      ...sources.flatMap((a) => names(a, ['shop-api-k3x9ab-nightly'])),
      ...w.tables.installs.map((i) => i.slug),
      ...sources.map((a) => a.id),
    ]);
    const documents = manifests.flatMap((m) =>
      m.yaml.flatMap((y) => loadAll(y) as any[]),
    );
    expect(documents.length).toBeGreaterThan(20);
    for (const d of documents) {
      expect(before).not.toContain(d.metadata.name);
      const selected = [
        d.spec?.selector?.matchLabels ?? d.spec?.selector ?? {},
        d.metadata.labels ?? {},
      ].flatMap((o) => Object.values(o));
      for (const value of selected) expect(before).not.toContain(value);
    }
    for (const c of copied.components) {
      const jobs = c.jobs.map((j) => j.resourceName);
      for (const name of names(c.application, jobs)) {
        expect(before).not.toContain(name);
      }
      expect(before).not.toContain(c.application.id);
    }
  });

  it('remembers that a component wants no address by itself, and never which one it had', async () => {
    const [api] = w.tables.apps;
    const spec = { auto: false, fqdn: 'shop.example.com' };
    api.metadata = { 'flui.endpoint.spec': JSON.stringify(spec) };
    const { of } = await copy(w, w.instance({ addresses: ADDRESSES }));
    expect(of('api').application.metadata).toEqual({
      'flui.endpoint.spec': '{"auto":false}',
    });
  });

  it('carries the settings of an address over in the names of the copy', async () => {
    const [endpoint] = w.tables.endpoints;
    const set = (gateway: object) =>
      (endpoint.gatewayConfig = gateway as never);
    set({ cors: { origins: ['https://shop.example.com'] } });
    const { of } = await copy(w, w.instance({ addresses: ADDRESSES }));
    expect(of('api').addresses).toMatchObject([
      {
        host: 'shop-c0d3x1.preview.example.org',
        gateway: {
          cors: { origins: ['https://shop-c0d3x1.preview.example.org'] },
        },
      },
    ]);
    const unknown = await w.service.plan({} as never, 'p', STACK_ID, {
      destination: w.instance(),
    });
    expect(unknown.refused).toEqual([
      expect.objectContaining({ component: 'api', field: 'address settings' }),
    ]);
  });

  it('runs what the original built for a part of a repository, not built again', async () => {
    const host = 'registry.example.test';
    const imageRef = `${host}/apps/${w.api.id}:4f1c2e9`;
    const ghcr = await copy(w, w.instance());
    expect(ghcr.of('api').imageCopy).toBeNull();
    Object.assign(w.api, {
      imageRef,
      imageRegistryHost: host,
      sourceConfig: { ...w.api.sourceConfig, subPath: 'apps/api' },
    });
    w.tables.revisions.find((r) => r.applicationId === w.api.id).imageRef =
      imageRef;
    const { of, refused } = await copy(w, w.instance());
    expect(refused).toEqual([]);
    const { application, imageCopy } = of('api');
    expect(application).toMatchObject({
      imageRef: `${host}/apps/${application.id}:4f1c2e9@${w.digest('a')}`,
      imageRegistryHost: host,
    });
    expect(imageCopy).toEqual({
      from: w.api.id,
      to: application.id,
      digest: w.digest('a'),
      tag: '4f1c2e9',
    });
    expect(of('umami-umami').imageCopy).toBeNull();
    const plan = await w.service.plan({} as never, 'p', STACK_ID, {
      destination: w.instance(),
      versions: [{ component: 'api', from: 'pull_request', ref: '7' }],
    });
    expect(plan.refused).toEqual([]);
  });

  it('says what a person has to give, and starts without it', async () => {
    const { remap, env } = await copy(w, w.instance(), {});
    expect(remap.needed).toEqual([
      { component: 'api', variable: 'STRIPE_KEY', why: 'secret' },
      { component: 'api', variable: 'GATEWAY_KEY', why: 'secret' },
      { component: 'api', variable: 'WEBHOOK_TOKEN', why: 'waiting' },
      {
        component: 'umami-umami',
        variable: 'UMAMI_ADMIN_PASSWORD',
        why: 'chosen',
      },
    ]);
    expect(remap.toConfirm).toEqual([
      {
        component: 'api',
        field: 'variable PARTNER_URL',
        variable: 'PARTNER_URL',
        required: false,
      },
    ]);
    expect(remap.afterAddress).toEqual([
      { component: 'api', variable: 'PUBLIC_URL' },
    ]);
    expect(env('api')).toMatchObject({
      STRIPE_KEY: null,
      PARTNER_URL: null,
      PUBLIC_URL: null,
    });
  });

  it('closes the network of a copy that is given a key of the source', async () => {
    const carried = await copy(w, w.instance(), {
      api: { STRIPE_KEY: { use: 'source' } },
    });
    expect(carried.env('api').STRIPE_KEY).toBe(SECRETS.stripe);
    expect(carried.remap.carriesSourceKeys).toBe(true);
    expect(wordsOf(carried.remap.noted)).toContain(
      'Taken from the original with the value it has when the copy is made, not the one it has now: STRIPE_KEY of "api".',
    );
    expect((await copy(w, w.instance())).remap.carriesSourceKeys).toBe(false);
  });

  it('never gives an empty value for one the source has lost', async () => {
    const answers: CopyAnswers = { api: { STRIPE_KEY: { use: 'source' } } };
    const snapshot = await w.service.photograph(STACK_ID);
    const settle = async () => {
      const remap = await w.service.remap(snapshot, {
        destination: w.instance(),
        answers,
      });
      return w.service.settle(snapshot, remap).then(
        () => null,
        (e) => e.getResponse(),
      );
    };
    w.api.env.find((v) => v.name === 'STRIPE_KEY').value = '';
    expect(await settle()).toMatchObject({
      code: 'STACK_COPY_REFUSED',
      message: expect.stringMatching(/STRIPE_KEY.*no longer has a value/),
    });
    w.api.deletedAt = new Date();
    expect((await settle()).message).toMatch(/no longer has a value/);
    w.tables.stacks[0].deletedAt = new Date();
    expect((await settle()).message).toMatch(/original no longer exists/);
  });

  it('copies scheduled jobs switched off, down to what is applied', async () => {
    for (const destination of [w.instance(), w.clone()]) {
      const { of, manifests } = await copy(w, destination);
      expect(of('api').jobs).toMatchObject([
        { name: 'nightly', enabled: false },
      ]);
      const cron = manifests
        .flatMap((m) => m.yaml.flatMap((y) => loadAll(y) as any[]))
        .filter((d) => d.kind === 'CronJob');
      expect(cron.map((d) => d.spec.suspend)).toEqual([true]);
    }
  });

  it('is not made before somebody says a command may go outside', async () => {
    w.api.startCommand =
      'node server.js --upstream https://partner.example.net';
    const attempt = (answers: CopyAnswers = {}) =>
      copy(w, w.instance(), answers);
    await expect(attempt()).rejects.toMatchObject({
      response: { message: expect.stringContaining('start command') },
    });
    const plan = await w.service.plan({} as never, 'p', STACK_ID, {
      destination: w.instance(),
    });
    expect(plan.possible).toBe(false);
    await expect(
      attempt({ api: { 'start command': { use: 'source' } } }),
    ).resolves.toBeDefined();
  });

  it('starts even when the original is stopped', async () => {
    Object.assign(w.api, { status: 'stopped', replicas: 0 });
    const { of, manifests } = await copy(w, w.clone());
    expect(of('api').application).toMatchObject({
      status: 'pending',
      replicas: 1,
    });
    const workload = manifests
      .find((m) => m.component === 'api')
      .yaml.flatMap((y) => loadAll(y) as Array<Record<string, any>>)
      .find((o) => o.kind === 'Deployment');
    expect(workload.spec.replicas).toBe(1);
  });

  it('is an application of its own to a deploy of the source', async () => {
    const { of, copied } = await copy(w, w.clone());
    const { application } = of('api');
    const identity = {
      repositoryId: id(90),
      branch: 'main',
      name: w.api.name,
      projectId: w.api.projectId,
    };
    const apps = [application, w.api];
    expect(resolveDeployTarget(apps, identity).app).toBe(w.api);
    expect(
      resolveDeployTarget(apps, { ...identity, name: application.name }).app,
    ).toBe(application);
    expect(application).toMatchObject({ deployOnPush: false });
    expect(copied.installs.map((i) => i.displayName)).toEqual([
      'Umami-c1on3e',
      'postgres-c1on3e',
    ]);
  });

  it('carries over how an install is reached and signed in to', async () => {
    Object.assign(w.tables.installs[0], {
      authMode: 'flui',
      requestedExposure: 'internal',
    });
    const { copied } = await copy(w, w.instance());
    expect(copied.installs[0]).toMatchObject({
      authMode: 'flui',
      exposure: 'internal',
    });
  });

  describe('a reference to the source that got through', () => {
    const refusedFor = async (change: (w: CopyWorld) => void) => {
      const snapshot = await w.service.photograph(STACK_ID);
      const remap = await w.service.remap(snapshot, {
        destination: w.instance(),
        answers: ANSWERS,
      });
      const copied = await w.service.settle(snapshot, remap);
      const api = copied.components.find(
        (c) => c.component.source.label === 'api',
      );
      change({ ...w, api: api.application, jobs: api.jobs } as never);
      const manifests = [w.service.manifestsOf(api)];
      const error = await w.service
        .assertClean(snapshot, remap, manifests)
        .then(
          () => null,
          (e) => e.getResponse(),
        );
      return {
        message: error?.message as string,
        code: error?.code,
        found: await w.service.referencesIn(snapshot, remap, manifests),
      };
    };
    const HOST = 'postgres-q1w2e3-r4t5y6-svc.p-shop.svc.cluster.local';
    const cases: Array<[string, string, (w: any) => void]> = [
      [
        'an encrypted variable',
        'variable SMUGGLED',
        (c) => c.api.env.push(w.secret('SMUGGLED', `tcp://u:hunter22@${HOST}`)),
      ],
      [
        'a configuration file',
        'configuration file /etc/shop/routes.yaml',
        (c) => (c.api.configFiles[0].content = `db: ${HOST}`),
      ],
      [
        'a command',
        'start command',
        (c) => (c.api.startCommand = `wait-for ${HOST}:5432`),
      ],
      [
        'a scheduled job',
        'scheduled job nightly',
        (c) => (c.jobs[0].command = `pg_dump -h ${HOST}`),
      ],
    ];
    it.each(cases)(
      'in %s is refused without its value',
      async (_, field, put) => {
        const { message, code, found } = await refusedFor(put);
        expect(code).toBe('STACK_COPY_REFUSED');
        expect(found).toEqual([
          {
            component: 'api',
            field,
            reason: 'It points at "postgres" of the original stack.',
          },
        ]);
        expect(message).toContain(field);
        for (const part of [HOST, 'postgres-q1w2e3', 'hunter22', 'p-shop']) {
          expect(message).not.toContain(part);
        }
      },
    );
    it('is not found where there is none', async () => {
      expect((await refusedFor(() => {})).found).toEqual([]);
    });
  });

  it('waits for a release to end, and refuses when it does not', async () => {
    w.api.status = 'updating' as never;
    await expect(w.service.photograph(STACK_ID)).rejects.toMatchObject({
      response: { code: 'STACK_CHANGING' },
    });
    expect(w.levels).toHaveLength(3);
    Object.assign(w.service, {
      pause: async () => {
        w.api.status = 'running' as never;
      },
    });
    await expect(w.service.photograph(STACK_ID)).resolves.toBeDefined();
  });

  it('does not take the image of a release that failed for the one that runs', async () => {
    Object.assign(w.api, {
      status: 'failed',
      imageRef: 'ghcr.io/acme/shop:never-ran',
    });
    const plan = (versions = []) =>
      w.service.plan({} as never, 'p', STACK_ID, {
        destination: w.instance(),
        versions,
      });
    expect((await plan()).refused).toEqual([
      expect.objectContaining({ component: 'api', field: 'version' }),
    ]);
    const chosen = [{ component: 'api', from: 'commit', ref: '4f1c2e9' }];
    expect((await plan(chosen as never)).refused).toEqual([]);
  });

  it('names each component it cannot copy, and why', async () => {
    w.api.sourceType = 'raw_manifest' as never;
    w.tables.revisions.find((r) => r.applicationId === w.umamiDb.id).imageRef =
      w.umamiDb.imageRef = 'docker.io/library/postgres:15';
    const plan = await w.service.plan({} as never, 'p', STACK_ID, {
      destination: w.instance(),
    });
    expect(plan.possible).toBe(false);
    expect(plan.refused).toEqual([
      {
        component: 'api',
        field: null,
        reason:
          'It was installed from YAML files, and Flui cannot change the names written inside them.',
      },
      {
        component: 'umami-db',
        field: 'version',
        reason: expect.stringContaining('does not know exactly which image'),
      },
    ]);
  });

  it('shows the plan before anything is made', async () => {
    const plan = await w.service.plan({} as never, 'p', STACK_ID, {
      destination: w.instance({ addresses: ADDRESSES }),
      versions: [{ component: 'api', from: 'branch', ref: 'feature/cart' }],
    });
    expect(plan).toMatchObject({
      possible: true,
      kind: 'instance',
      shares: [{ name: 'mail', uses: 'mailhog' }],
      refused: [],
      closedNetwork: false,
    });
    expect(plan.creates.find((c) => c.name === 'api')).toEqual({
      name: 'api',
      startsWith: null,
      slug: 'api-c0d3x1',
      title: 'Shop API',
      from: 'branch',
      version: 'feature/cart',
      toBuild: true,
      volumes: [],
      scheduledJobs: ['nightly'],
      addresses: ['shop-c0d3x1.preview.example.org'],
      opensToInternet: false,
    });
    expect(coded(plan).noted).toHaveLength(3);
    expect(plan.copiedAsIs).toEqual([
      { component: 'api', variable: 'LOG_LEVEL' },
    ]);
    expect(plan.notes).toEqual([
      expect.stringContaining('copied switched off: nightly'),
      expect.stringMatching(/"mail" together.*queues and consumer groups/),
      expect.stringContaining('Backups are not copied'),
    ]);
    expect(plan.generated).toContainEqual({
      component: 'postgres',
      variable: 'POSTGRES_PASSWORD',
    });
    const written = JSON.stringify(plan);
    for (const value of Object.values(SECRETS)) {
      expect(written).not.toContain(value);
    }
  });

  it('finds in the plan what a value given by hand would point at', async () => {
    const plan = await w.service.plan({} as never, 'p', STACK_ID, {
      destination: w.instance(),
      answers: {
        api: {
          STRIPE_KEY: { use: 'value', value: 'https://shop.example.com' },
        },
      },
    });
    expect(plan.refused).toEqual([
      {
        component: 'api',
        field: 'variable STRIPE_KEY',
        reason: 'It holds a public address of "api" of the original stack.',
      },
    ]);
  });

  it('names another application only to whoever may read it', async () => {
    const reason = async () => {
      const { refused } = await w.service.plan({} as never, 'p', STACK_ID, {
        destination: w.instance(),
        answers: {
          api: { STRIPE_KEY: { use: 'value', value: 'billing-z9y8x7-svc' } },
        },
      });
      return refused.map((r) => r.reason);
    };
    expect(await reason()).toEqual([
      expect.stringMatching(/^It points at something of this installation/),
    ]);
    w.readable.add(w.neighbour.id);
    expect(await reason()).toEqual([
      expect.stringMatching(/^It points at "billing"/),
    ]);
  });

  it('is for whoever reads the whole stack and may create where it goes', async () => {
    const plan = () =>
      w.service.plan({} as never, 'p', STACK_ID, { destination: w.clone() });
    w.view.partial = true;
    await expect(plan()).rejects.toMatchObject({ status: 403 });
    w.view.partial = false;
    w.refusals.may = new Error('no');
    await expect(plan()).rejects.toThrow('no');
    w.refusals.may = undefined;
    w.view.saved = false;
    await expect(plan()).rejects.toMatchObject({ status: 409 });
  });

  it('does not settle on a name somebody else has', async () => {
    w.tables.apps.push({
      ...w.neighbour,
      id: id(43),
      slug: 'api-c1on3e',
      k8sNamespace: 'p-shop',
    } as never);
    const snapshot = await w.service.photograph(STACK_ID);
    const remap = await w.service.remap(snapshot, { destination: w.clone() });
    expect(remap.clashes).toEqual(
      expect.arrayContaining([
        'name api-c1on3e',
        'service api-c1on3e-svc',
        'secret api-c1on3e-secret',
      ]),
    );
    await expect(w.service.settle(snapshot, remap)).rejects.toMatchObject({
      response: { code: 'STACK_COPY_REFUSED' },
    });
  });
});

describe('where a copy goes', () => {
  let w: CopyWorld;
  beforeEach(() => {
    w = copyWorld();
    w.place.addressesFor = async () => ({
      addresses: ADDRESSES,
      refused: [],
      noted: [noteOf('certificate_limits', 'a limit of the authority')],
    });
  });

  const at = async (destination: CopyDestination) => {
    const snapshot = await w.service.photograph(STACK_ID);
    return {
      snapshot,
      remap: await w.service.remapAt(
        snapshot,
        { destination, answers: ANSWERS },
        { originKey: 'pr-12', requestedBy: 'ann' },
      ),
    };
  };

  it('gives an instance its addresses before its settings are written', async () => {
    const { snapshot, remap } = await at(w.instance());
    expect(wordsOf(remap.noted)).toContain('a limit of the authority');
    const { components } = await w.service.settle(snapshot, remap);
    const api = components.find((c) => c.component.source.label === 'api');
    expect(api.application.env.find((v) => v.name === 'PUBLIC_URL').value).toBe(
      'https://shop-c0d3x1.preview.example.org/',
    );
  });

  it('refuses what the place cannot do, and asks nothing for a permanent copy', async () => {
    const refusal = { component: 'api', field: 'image', reason: 'Not there.' };
    w.place.check = async () => ({ refused: [refusal], noted: [] });
    expect((await at(w.instance())).remap.refused).toContainEqual(refusal);
    expect((await at(w.clone())).remap.refused).toEqual([]);
  });

  it('leaves an address another instance is leaving to whoever publishes it', async () => {
    const taken = (stackInstanceId: string | null) => {
      w.tables.endpoints.push({
        id: id(79),
        fqdn: ADDRESSES['shop.example.com'],
        routePath: '/',
        application: { stackInstanceId },
      } as never);
    };
    taken('before');
    expect((await at(w.instance())).remap.clashes).toEqual([]);
    taken(null);
    expect((await at(w.instance())).remap.clashes).toEqual([
      `address ${ADDRESSES['shop.example.com']}`,
    ]);
  });
});
