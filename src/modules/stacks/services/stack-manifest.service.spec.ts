jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import { StackImportAction } from '../dto/stack-manifest.dto';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import {
  ADMIN,
  BOB,
  PROJECT_A,
  PROJECT_B,
  codeOf,
  grant,
} from '../testing/stack-world';
import { stackImportWorld } from '../testing/stack-import-world';

const api = `kind: Application
apiVersion: flui.cloud/v1beta1
metadata:
  name: api
deploy:
  port: 3000
  services:
    - name: db
      block: postgresql
      env:
        - name: DATABASE_URL
          value: postgres://db
  env:
    LOG_LEVEL: info
    STRIPE_KEY:
      secret: true
    GREETING:
      valueFrom:
        userInput:
          label: Greeting
          default: hello
`;
const web = `kind: Application
apiVersion: flui.cloud/v1beta1
metadata:
  name: web
deploy:
  port: 8080
`;
const definition = (slug: string, version: string, spec: object) =>
  ({
    id: `def-${slug}`,
    slug,
    version,
    appType: 'standalone',
    manifest: { spec: { type: 'standalone', ...spec } },
  }) as never;

/** A stack with everything a file can say, in project A. */
async function shop(bindings: object[] = []) {
  const w = stackImportWorld(bindings);
  w.definitions.push(
    definition('search', '1.20', {
      env: [
        {
          name: 'MASTER_KEY',
          valueFrom: { userInput: { label: 'Key', sensitive: true } },
        },
        { name: 'SIZE', valueFrom: { userInput: { default: 'small' } } },
        { name: 'THEME', value: 'light', userEditable: true },
      ],
    }),
    definition('postgresql', '17', {}),
  );
  w.repository('acme/shop', 'main', {
    'api/flui.yaml': api,
    'web/flui.yaml': web,
  });
  const one = await w.fromRepository('acme/shop', 'api/flui.yaml', {
    envOverrides: { STRIPE_KEY: 'sk-live-1' },
  });
  const two = await w.fromRepository('acme/shop', 'web/flui.yaml', {
    overrides: { name: 'web-eu', exposure: 'internal' },
  });
  const search = w.install('search-0', [], {
    displayName: 'Search',
    catalogAppDefinitionId: 'def-search',
    projectId: PROJECT_A,
    status: CatalogInstallStatus.RUNNING,
    userInputs: { MASTER_KEY: 'master-1', SIZE: 'small' },
    envOverrides: { THEME: 'dark' },
  });
  w.app('search-app', { metadata: { catalogInstallId: search.id } });
  w.app('company-mail', { name: 'company-mail' });
  const { id } = await w.service.create(ADMIN, PROJECT_A, {
    name: 'Shop',
    components: [
      { applicationId: one.id, name: 'api' },
      { applicationId: `${one.id}-db-app`, name: 'api-db' },
      { applicationId: two.id, name: 'web' },
      { applicationId: 'search-app', name: 'search' },
    ],
    sharedDependencies: [
      { name: 'mail', applicationId: 'company-mail' },
      { name: 'crm', address: 'https://crm.acme.com' },
    ],
  });
  const { manifest } = await w.files.export(ADMIN, PROJECT_A, id);
  return { ...w, stackId: id, manifest };
}

const values = {
  api: { STRIPE_KEY: 'sk-test-2' },
  search: { MASTER_KEY: 'master-2', THEME: 'blue' },
};
const into = (manifest: string, more: object = {}) => ({
  manifest,
  clusterId: 'c1',
  values,
  ...more,
});
const actions = (r: { components: Array<{ name: string; action: string }> }) =>
  Object.fromEntries(r.components.map((c) => [c.name, c.action]));

describe('a stack as a file', () => {
  it('says where each application comes from, and what is left to fill in', async () => {
    const { manifest } = await shop();
    expect(manifest).toBe(`kind: Stack
apiVersion: flui.cloud/v1beta1
metadata:
  name: Shop
components:
  - name: api
    repository:
      url: https://github.com/acme/shop
      path: api/flui.yaml
      branch: main
    variables:
      - STRIPE_KEY
  - name: api-db
    partOf:
      component: api
      service: db
  - name: search
    catalog:
      slug: search
      version: '1.20'
    variables:
      - MASTER_KEY
      - THEME
  - name: web
    repository:
      url: https://github.com/acme/shop
      path: web/flui.yaml
      branch: main
      name: web-eu
    exposure: internal
sharedDependencies:
  - name: crm
    address: https://crm.acme.com
  - name: mail
    application: company-mail
`);
  });

  it('is the same file again after an import into another project', async () => {
    const w = await shop();
    const done = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(done).toMatchObject({ ok: true, planOnly: false });
    expect(actions(done)).toEqual({
      api: 'created',
      'api-db': 'included',
      search: 'created',
      web: 'created',
    });
    await w.finishInstalls();
    const again = await w.files.export(ADMIN, PROJECT_B, done.stackId!);
    expect(again.manifest).toBe(w.manifest);
    expect(again.fileName).toBe('shop.stack.yaml');
    expect(w.members(w.stackId)).toHaveLength(4);
    expect(w.members(done.stackId!)).toHaveLength(4);
  });

  it('is the same file again when a secret of a repository is still to be given', async () => {
    const w = await shop();
    const done = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { values: { search: values.search } }),
    );
    expect(done.components[0]).toMatchObject({
      action: 'created',
      missingVariables: ['STRIPE_KEY'],
    });
    await w.finishInstalls();
    const again = await w.files.export(ADMIN, PROJECT_B, done.stackId!);
    expect(again.manifest).toBe(w.manifest);
  });

  it('never holds a value of a variable, whoever set it', async () => {
    const w = await shop();
    expect(w.manifest).not.toMatch(/sk-live|master-1|dark/);
    const done = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(JSON.stringify(done)).not.toMatch(/sk-|master-|blue|dark/);
  });

  it('refuses the database of an application restored alone: the file would name all of it', async () => {
    const w = await shop();
    const search = w.installs.rows.find((i) => i.displayName === 'Search')!;
    search.restored = { job: 'r1', component: 'db' };
    await expect(w.files.export(ADMIN, PROJECT_A, w.stackId)).rejects.toThrow(
      /only the database.*Take it out of the stack/,
    );
  });

  it('says that a database restored in an older version starts in the current one', async () => {
    const w = await shop();
    const search = w.installs.rows.find((i) => i.displayName === 'Search')!;
    search.restored = { job: 'r1', imageTag: '1.12' };
    const { notes } = await w.files.export(ADMIN, PROJECT_A, w.stackId);
    expect(notes.join(' ')).toMatch(/"Search" runs 1\.12.*not in the file/);
  });

  it('refuses a stack of which the caller reads only a part', async () => {
    const w = await shop([
      grant({ project: 'shop', slugs: ['api-1-x1'] }, IAM_ROLE.VIEWER),
    ]);
    const [seen] = await w.service.list(BOB, PROJECT_A);
    expect(seen).toMatchObject({ id: w.stackId, partial: true });
    expect(await codeOf(w.files.export(BOB, PROJECT_A, w.stackId))).toBe(403);
  });

  it.each([
    [
      'comes from an image',
      (w: Awaited<ReturnType<typeof shop>>) => {
        w.apps.rows[0].sourceType = 'docker_image' as never;
      },
    ],
    [
      'lost its flui.yaml',
      (w: Awaited<ReturnType<typeof shop>>) => {
        w.github.set('acme/shop@main', []);
      },
    ],
    [
      'has more variables of its own than a file may list',
      (w: Awaited<ReturnType<typeof shop>>) => {
        w.apps.rows[0].env = Array.from({ length: 101 }, (_, i) => ({
          name: `V${i}`,
          value: 'x',
          source: 'user',
        }));
      },
    ],
    [
      'is still being installed',
      (w: Awaited<ReturnType<typeof shop>>) => {
        w.install('late', [], {
          status: CatalogInstallStatus.PENDING,
          stackId: w.stackId,
          componentName: 'late',
        });
      },
    ],
  ])('refuses a stack with an application that %s', async (_what, change) => {
    const w = await shop();
    change(w);
    expect(await codeOf(w.files.export(ADMIN, PROJECT_A, w.stackId))).toBe(
      'STACK_NOT_EXPORTABLE',
    );
  });
});

describe('importing a stack', () => {
  it('plans without changing anything', async () => {
    const w = await shop();
    const before = w.snapshot();
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(plan).toMatchObject({ planOnly: true, ok: true, stackId: null });
    expect(actions(plan)).toEqual({
      api: 'create',
      'api-db': 'included',
      search: 'create',
      web: 'create',
    });
    expect(w.snapshot()).toBe(before);
    expect(w.deployed).toEqual([]);
  });

  it('creates nothing when something is missing, and says all of it', async () => {
    const w = await shop();
    w.apps.rows.find((a) => a.id === 'company-mail')!.deletedAt = new Date();
    w.github.set('acme/shop@main', [{ path: 'api/flui.yaml', content: api }]);
    const before = w.snapshot();
    const refused = await w.files
      .import(ADMIN, PROJECT_B, into(w.manifest, { values: {} }))
      .catch((e) => e.getResponse());
    expect(refused).toMatchObject({
      statusCode: 422,
      code: 'STACK_IMPORT_BLOCKED',
    });
    expect(refused.message).toContain('web: There is no web/flui.yaml');
    expect(refused.message).toContain(
      'search: It needs a value for MASTER_KEY, THEME.',
    );
    expect(refused.message).toContain('mail: There is no application called');
    expect(w.snapshot()).toBe(before);
  });

  it.each([true, false])(
    'deploys from a repository with the answer about the server of Flui: %s',
    async (allowMasterPlacement) => {
      const w = await shop();
      await w.files.import(
        ADMIN,
        PROJECT_B,
        into(w.manifest, { allowMasterPlacement }),
      );
      expect(w.deployed.map((d) => d.allowMasterPlacement)).toEqual([
        allowMasterPlacement,
        allowMasterPlacement,
      ]);
    },
  );

  it('keeps what it made when a component fails, and makes only the rest next time', async () => {
    const w = await shop();
    w.broken.set('api', 'after');
    w.broken.set('search', 'before');
    const half = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(half.ok).toBe(false);
    expect(actions(half)).toEqual({
      api: 'failed',
      'api-db': 'failed',
      search: 'failed',
      web: 'created',
    });
    const left = w.members(half.stackId!);
    expect(left.map(([, name]) => name)).toEqual(['api', 'web']);

    w.broken.clear();
    w.deployed.length = 0;
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(actions(plan)).toEqual({
      api: 'finish',
      'api-db': 'included',
      search: 'create',
      web: 'exists',
    });
    const whole = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(whole).toMatchObject({ ok: true, stackId: half.stackId });
    expect(w.deployed).toHaveLength(1);
    await w.finishInstalls();
    expect(w.members(half.stackId!)).toHaveLength(4);
    const again = await w.files.export(ADMIN, PROJECT_B, half.stackId!);
    expect(again.manifest).toBe(w.manifest);

    w.deployed.length = 0;
    w.installed.length = 0;
    const third = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(third.ok).toBe(true);
    expect([w.deployed, w.installed]).toEqual([[], []]);
  });

  it('takes in an application already in the project instead of making a second', async () => {
    const w = await shop();
    const there = await w.fromRepository('acme/shop', 'web/flui.yaml', {
      projectId: PROJECT_B,
      overrides: { name: 'web-eu' },
    });
    const done = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(done.components.find((c) => c.name === 'web')).toMatchObject({
      action: 'exists',
      applicationId: there.id,
    });
    expect(there.stackId).toBe(done.stackId);
    expect(w.deployed.map((d) => d.overrides.name)).toEqual([undefined]);
  });

  it('does not take an application out of another stack', async () => {
    const w = await shop();
    const there = await w.fromRepository('acme/shop', 'web/flui.yaml', {
      projectId: PROJECT_B,
      overrides: { name: 'web-eu' },
    });
    await w.service.create(ADMIN, PROJECT_B, {
      name: 'Other',
      components: [{ applicationId: there.id }],
    });
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.components.find((c) => c.name === 'web')).toMatchObject({
      action: 'blocked',
      message: 'It is already in the stack "Other".',
      applicationId: null,
    });
  });

  it('asks for the rights an ordinary creation asks for, in the project it goes to', async () => {
    const w = await shop([
      grant({ project: 'shop' }),
      grant({ project: 'billing' }, IAM_ROLE.VIEWER),
    ]);
    const before = w.snapshot();
    expect(await codeOf(w.files.import(BOB, PROJECT_B, into(w.manifest)))).toBe(
      403,
    );
    expect(w.snapshot()).toBe(before);
  });

  it('does not say an application exists to who may not read it', async () => {
    const w = await shop([grant({ project: 'billing' })]);
    const plan = await w.files.import(
      BOB,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.sharedDependencies.find((d) => d.name === 'mail')).toEqual({
      name: 'mail',
      found: false,
      applicationId: null,
      message:
        'There is no application called "company-mail" here: say which one to use.',
    });
  });

  it('never takes the copy in a temporary instance for the application it copies', async () => {
    const w = await shop();
    const mail = w.apps.rows.find((a) => a.id === 'company-mail')!;
    w.apps.rows.push({
      ...mail,
      id: 'mail-copy',
      slug: 'company-mail-x1y2z3',
      stackInstanceId: 'instance-1',
    } as never);
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(
      plan.sharedDependencies.find((d) => d.name === 'mail'),
    ).toMatchObject({ found: true, applicationId: 'company-mail' });
  });

  it('does not touch an application the caller may only read', async () => {
    const w = await shop([
      grant({ project: 'shop' }),
      grant({ project: 'billing', owner: BOB.userId }),
    ]);
    const there = await w.fromRepository('acme/shop', 'web/flui.yaml', {
      projectId: PROJECT_B,
      overrides: { name: 'web-eu' },
    });
    w.access.canInProject = async () => true;
    w.access.can = async (_user, _action, app) => app.id !== there.id;
    const plan = await w.files.import(
      BOB,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(plan.components.find((c) => c.name === 'web')).toMatchObject({
      action: 'blocked',
      applicationId: null,
      message: expect.stringContaining('you are not allowed to change it'),
    });
  });

  it('asks again before each component: a right taken away halfway stops the rest', async () => {
    const w = await shop();
    let asked = 0;
    const real = w.access.assertCanCreate.bind(w.access);
    w.access.assertCanCreate = async (user, target) => {
      if (++asked > 2) throw new Error('Not allowed any more');
      return real(user, target);
    };
    const done = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(actions(done)).toEqual({
      api: 'failed',
      'api-db': 'failed',
      search: 'created',
      web: 'failed',
    });
  });

  it('refuses a second import while one runs in the project', async () => {
    const w = await shop();
    w.lock.free = false;
    expect(
      await codeOf(w.files.import(ADMIN, PROJECT_B, into(w.manifest))),
    ).toBe('STACK_IMPORT_RUNNING');
    expect(w.deployed).toEqual([]);
  });

  it('refuses a guest of a trial area', async () => {
    const w = await shop();
    w.access.isSandboxGuest = async () => true;
    expect(
      await codeOf(w.files.import(ADMIN, PROJECT_B, into(w.manifest))),
    ).toBe(403);
  });

  it.each([
    ['a component the file does not have', { cart: { A: '1' } }],
    ['a variable the file does not list', { api: { OTHER: '1' } }],
    ['a value that is not text', { api: { STRIPE_KEY: 1 } }],
  ])('refuses values for %s', async (_what, wrong) => {
    const w = await shop();
    const work = w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { values: wrong }),
    );
    expect(await codeOf(work)).toBe(400);
  });

  it('blocks a catalog version this installation does not offer', async () => {
    const w = await shop();
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest.replace("'1.20'", "'1.10'"), { planOnly: true }),
    );
    expect(plan.components.find((c) => c.name === 'search')).toMatchObject({
      action: 'blocked',
      message: expect.stringContaining('the catalog here has 1.20'),
    });
  });

  it('asks which application a dependency is when the file says to choose it', async () => {
    const w = await shop();
    const stack = w.stacks.rows.find((s) => s.id === w.stackId)!;
    stack.sharedDependencies = stack.sharedDependencies.map((d) => ({
      ...d,
      onCopy: d.applicationId
        ? SharedDependencyOnCopy.ASK
        : SharedDependencyOnCopy.SHARE,
    }));
    const mail = w.apps.rows.find((a) => a.id === 'company-mail')!;
    const id = '33333333-3333-4333-8333-333333333333';
    mail.id = id;
    stack.sharedDependencies.find((d) => d.name === 'mail')!.applicationId = id;
    const { manifest } = await w.files.export(ADMIN, PROJECT_A, w.stackId);
    expect(manifest).toContain('onCopy: ask');
    const planned = into(manifest, { planOnly: true });
    expect((await w.files.import(ADMIN, PROJECT_B, planned)).ok).toBe(false);
    const chosen = { ...planned, sharedDependencies: { mail: id } };
    expect((await w.files.import(ADMIN, PROJECT_B, chosen)).ok).toBe(true);
  });

  it('leaves a failed install as it is and goes on with the rest', async () => {
    const w = await shop();
    w.broken.set('web-eu', 'before');
    const half = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    const install = w.installs.rows.find((i) => i.stackId === half.stackId)!;
    expect(install.componentName).toBe('search');
    install.status = CatalogInstallStatus.FAILED;
    install.errorMessage = 'no space';
    w.broken.clear();
    const next = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(next.ok).toBe(false);
    expect(actions(next)).toMatchObject({
      search: StackImportAction.FAILED,
      web: 'created',
    });
    expect(w.installed).toEqual(['search']);
  });

  it.each([
    ['a guest', ADMIN, true, 403],
    ['who may not create here', BOB, false, 403],
  ])('does not even read the file of %s', async (_who, user, guest, code) => {
    const w = await shop();
    w.access.isSandboxGuest = async () => guest;
    const work = w.files.import(user, PROJECT_B, into('kind: ['));
    expect(await codeOf(work)).toBe(code);
  });

  describe('into a stack that is already there', () => {
    async function withHidden(change: (id: string) => Partial<object>) {
      const w = await shop([
        grant({ project: 'billing' }),
        grant({ project: 'shop' }),
      ]);
      const hidden = w.app('secret-app', { projectId: PROJECT_B });
      await w.service.create(ADMIN, PROJECT_B, {
        name: 'Shop',
        components: [{ applicationId: hidden.id, name: 'payroll' }],
      });
      Object.assign(w.access, change(hidden.id));
      return w;
    }
    const without =
      (id: string) => async (_user: unknown, apps: Array<{ id: string }>) =>
        apps.filter((a) => a.id !== id);

    it.each([
      ['cannot read', (id: string) => ({ filterReadable: without(id) })],
      [
        'may only read',
        (id: string) => ({
          can: async (_u: unknown, _a: string, app: { id: string }) =>
            app.id !== id,
        }),
      ],
    ])(
      'refuses whoever %s one of its applications, and names none',
      async (_what, change) => {
        const w = await withHidden(change as never);
        const before = w.snapshot();
        for (const planOnly of [true, false]) {
          const said = await w.files
            .import(BOB, PROJECT_B, into(w.manifest, { planOnly }))
            .then(JSON.stringify, (e) =>
              JSON.stringify([e.getStatus(), e.getResponse()]),
            );
          expect(said).toMatch(/^\[403/);
          expect(said).not.toMatch(/payroll|secret-app/);
        }
        expect(w.snapshot()).toBe(before);
      },
    );

    it('stops when an application nobody looked at joined it meanwhile', async () => {
      const w = await withHidden(() => ({}));
      w.waiting.meanwhile = () => {
        const { stackId } = w.apps.rows.find((a) => a.id === 'secret-app')!;
        w.app('late', { projectId: PROJECT_B, stackId, componentName: 'late' });
      };
      expect(
        await codeOf(w.files.import(BOB, PROJECT_B, into(w.manifest))),
      ).toBe('STACK_CHANGED');
      expect(w.deployed).toEqual([]);
    });

    it('does not replace a shared dependency the caller cannot see', async () => {
      const w = await withHidden(() => ({}));
      const theirs = w.app('theirs', { projectId: PROJECT_A });
      const stack = w.stacks.rows.find((s) => s.projectId === PROJECT_B)!;
      stack.sharedDependencies = [
        { name: 'crm', applicationId: theirs.id, onCopy: 'share' as never },
      ];
      w.access.filterReadable = without(theirs.id) as never;
      const plan = await w.files.import(
        BOB,
        PROJECT_B,
        into(w.manifest, { planOnly: true }),
      );
      expect(
        plan.sharedDependencies.find((d) => d.name === 'crm'),
      ).toMatchObject({
        found: false,
        applicationId: null,
      });
    });

    it('takes in a service only from who may change it', async () => {
      const w = await shop([
        grant({ project: 'billing' }),
        grant({ project: 'shop' }),
      ]);
      const there = await w.fromRepository('acme/shop', 'api/flui.yaml', {
        projectId: PROJECT_B,
      });
      const db = `${there.id}-db-app`;
      w.access.can = async (_u, _a, app) => app.id !== db;
      const plan = await w.files.import(
        BOB,
        PROJECT_B,
        into(w.manifest, { planOnly: true }),
      );
      expect(plan.components.find((c) => c.name === 'api-db')).toMatchObject({
        action: 'blocked',
        applicationId: null,
      });
    });
  });

  it('still says what is missing after the wait for a value could not be written', async () => {
    const w = await shop();
    w.broken.set('variables', 'before');
    const secretless = into(
      w.manifest.replace(
        '      - STRIPE_KEY',
        '      - EXTRA_KEY\n      - STRIPE_KEY',
      ),
    );
    const first = await w.files.import(ADMIN, PROJECT_B, secretless);
    expect(first.components[0]).toMatchObject({
      action: 'failed',
      missingVariables: ['EXTRA_KEY'],
    });
    w.broken.clear();
    const second = await w.files.import(ADMIN, PROJECT_B, secretless);
    expect(second.components[0]).toMatchObject({
      action: 'exists',
      missingVariables: ['EXTRA_KEY'],
    });
  });

  it('says that values for what is already there were not used', async () => {
    const w = await shop();
    await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    await w.finishInstalls();
    const again = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    const said = Object.fromEntries(
      again.components.map((c) => [c.name, c.message]),
    );
    expect(said.api).toBe(
      'It is already there, so the value given for STRIPE_KEY is not used. Change it on the application.',
    );
    expect(said.search).toBe(
      'It is already there, so the values given for MASTER_KEY, THEME are not used. Change them on the application.',
    );
    expect(said.web).toBeNull();
  });

  it('blocks two files of one repository that make the same application', async () => {
    const w = await shop();
    w.repository('acme/twins', 'main', {
      'a/flui.yaml': web,
      'b/flui.yaml': web.replace('8080', '9090'),
    });
    const part = (name: string, more = '') => `  - name: ${name}
    repository:
      url: https://github.com/acme/twins
      path: ${name}/flui.yaml
      branch: main
${more}`;
    const file = (more = '') => `kind: Stack
apiVersion: flui.cloud/v1beta1
metadata:
  name: Twins
components:
${part('a')}${part('b', more)}`;
    const planned = { planOnly: true, values: {} };
    const plan = await w.files.import(ADMIN, PROJECT_B, into(file(), planned));
    expect(plan.components.map((c) => [c.action, c.message])).toEqual([
      ['create', null],
      [
        'blocked',
        'It would be the same application as "a": same repository, branch and name. Give it another name with repository.name.',
      ],
    ]);
    const named = file('      name: web-b\n');
    expect(
      (await w.files.import(ADMIN, PROJECT_B, into(named, planned))).ok,
    ).toBe(true);
  });

  it('keeps its stack when something else is created under the same name meanwhile', async () => {
    const w = await shop();
    const others = ['one', 'two'].map(
      (id) => w.app(id, { projectId: PROJECT_B }).id,
    );
    const deploy = w.installer.install;
    w.lock.free = true;
    w.installer.install = async (...args) => {
      w.lock.importing = true;
      const id = await w.membership.registerCreatedTogether({
        clusterId: 'c1',
        name: 'Shop',
        otherwise: 'Shop 2',
        createdBy: null,
        applicationIds: others,
      });
      w.lock.importing = false;
      expect(w.stacks.rows.find((s) => s.id === id)!.name).toBe('Shop 2');
      return deploy(...args);
    };
    const done = await w.files.import(ADMIN, PROJECT_B, into(w.manifest));
    expect(done.ok).toBe(true);
  });

  it('does not repeat the lines of a flui.yaml that cannot be read', async () => {
    const w = await shop();
    w.github.set('acme/shop@main', [
      { path: 'api/flui.yaml', content: api },
      { path: 'web/flui.yaml', content: 'STRIPE: hunter2\n  bad: [\n' },
    ]);
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    const web = plan.components.find((c) => c.name === 'web')!;
    expect(web.action).toBe('blocked');
    expect(web.message).toMatch(/^Invalid YAML: /);
    expect(JSON.stringify(plan)).not.toContain('hunter2');
  });

  it('says in the plan that room is checked one application at a time', async () => {
    const w = await shop();
    const plan = await w.files.import(
      ADMIN,
      PROJECT_B,
      into(w.manifest, { planOnly: true }),
    );
    expect(plan.notes).toEqual([
      'Room on the cluster is checked for each application on its own, not for all of them together.',
    ]);
  });
});
