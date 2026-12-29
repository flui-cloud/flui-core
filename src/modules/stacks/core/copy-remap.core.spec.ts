jest.mock('@kubernetes/client-node', () => ({}));

import type { SnapshotRows, StackSnapshot } from './stack-snapshot.core';
import { photograph } from './stack-snapshot.core';
import {
  CopyDestination,
  DestinationWorld,
  nameFor,
  sharedServices,
  remapStack,
} from './copy-remap.core';
import { chooseVersions } from './copy-versions.core';
import { codedWords } from '../testing/copy-note-words';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const app = (id: string, more: object = {}) => ({
  id,
  name: id,
  slug: `${id}-k3x9ab`,
  componentName: id,
  clusterId: 'c1',
  k8sNamespace: 'p-shop',
  status: 'running',
  category: 'user',
  sourceType: 'docker_image',
  sourceConfig: { type: 'docker_image', imageRef: `x/${id}:1` },
  imageRef: `x/${id}:1@${DIGEST}`,
  workloadKind: 'Deployment',
  env: [],
  ...more,
});
const snap = (
  apps: Array<ReturnType<typeof app>>,
  more: Partial<Record<keyof SnapshotRows, unknown>> = {},
  open: (sealed: string) => string | null = (sealed) => sealed,
): StackSnapshot =>
  photograph(
    {
      stack: {
        id: 's',
        name: 'Shop',
        slug: 'shop',
        projectId: 'p',
        clusterId: 'c1',
        sharedDependencies: [],
        ...(more.stack as object),
      },
      instance: null,
      installs: [],
      attached: [],
      jobs: [],
      endpoints: [],
      sharedApps: [],
      ...more,
      ...(more.stack
        ? {
            stack: {
              id: 's',
              name: 'Shop',
              slug: 'shop',
              projectId: 'p',
              clusterId: 'c1',
              sharedDependencies: [],
              ...(more.stack as object),
            },
          }
        : {}),
      apps,
      revisions: apps.map((a) => ({
        applicationId: a.id,
        imageRef: a.imageRef,
      })),
    } as unknown as SnapshotRows,
    open,
  );
const photographOf = (apps: Array<ReturnType<typeof app>>) =>
  snap(apps, {}, (sealed) => (sealed === 'broken' ? null : sealed));
const to = (more: Partial<CopyDestination> = {}): CopyDestination => ({
  kind: 'instance',
  code: 'c0d3x1',
  namespace: 'i-shop-c0d3x1',
  clusterId: 'c1',
  projectId: 'p',
  ...more,
});
const empty: DestinationWorld = {
  slugs: new Set(),
  objects: new Set(),
  addresses: new Set(),
  udpPorts: [],
  chosen: [],
};
const remap = (
  snapshot: StackSnapshot,
  destination = to(),
  world: Partial<DestinationWorld> = {},
  answers = {},
) =>
  remapStack(
    snapshot,
    destination,
    chooseVersions(snapshot, []).versions,
    { ...empty, ...world },
    answers,
  );
const reasons = (r: {
  refused: Array<{ component: string; reason: string }>;
}) => r.refused.map((x) => `${x.component}: ${x.reason}`);

describe('from a stack to its copy', () => {
  it('refuses UDP ports in an instance, and in a copy where they are taken', () => {
    const snapshot = snap([
      app('game', { udpPorts: [{ name: 'g', port: 30100 }] }),
    ]);
    expect(reasons(remap(snapshot))[0]).toMatch(/^game: It answers on UDP/);
    const clone = to({ kind: 'clone', namespace: 'p-shop' });
    const holders = [
      { slug: 'game-k3x9ab', udpPorts: [{ name: 'g', port: 30100 }] },
    ];
    expect(reasons(remap(snapshot, clone, { udpPorts: holders }))[0]).toMatch(
      /30100 is already used on this cluster/,
    );
    expect(reasons(remap(snapshot, clone))).toEqual([]);
  });

  it('says what a copy does not take over', () => {
    const { noted, refused } = remap(
      snap(
        [
          app('db', { databaseHa: { cluster: 'x' } }),
          app('worker', {
            scaling: { enabled: true, queue: { account: 'AAA' } },
          }),
        ],
        {
          jobs: [
            {
              applicationId: 'db',
              name: 'a',
              enabled: true,
              command: 'x',
              resourceName: 'db-a',
            },
            {
              applicationId: 'db',
              name: 'b',
              enabled: false,
              command: 'x',
              resourceName: 'db-b',
            },
          ],
        },
      ),
    );
    expect(refused).toEqual([]);
    expect(codedWords(noted)).toEqual([
      expect.stringContaining('starts as a single database'),
      'The scheduled jobs of "db" are copied switched off: a, b. Turn them on one by one.',
      expect.stringContaining('until it is connected to a queue'),
    ]);
  });

  const repo = (id: string, more: object = {}) =>
    app(id, {
      sourceType: 'git_build',
      sourceConfig: { type: 'git_build', repositoryId: 'r', branch: 'main' },
      ...more,
    });
  const clone = to({ kind: 'clone', code: 'c1on3e', namespace: 'p-shop' });

  it('gives a permanent copy a name of its own, and says a push does not reach it', () => {
    const snapshot = snap([repo('api', { name: 'Shop API' })]);
    const permanent = remap(snapshot, clone);
    expect(permanent.components[0].title).toBe('Shop API-c1on3e');
    expect(codedWords(permanent.noted)).toEqual([
      expect.stringMatching(
        /^A push does not release "api" in the copy.*--name "Shop API-c1on3e"/,
      ),
    ]);
    const temporary = remap(snapshot);
    expect(temporary.components[0].title).toBe('Shop API');
    expect(codedWords(temporary.noted)).toEqual([]);
    const long = snap([repo('api', { name: 'n'.repeat(255) })]);
    expect(remap(long, clone).components[0].title).toHaveLength(255);
  });

  it('says that backups stay with the original', () => {
    const notes = (volumes: object[]) =>
      codedWords(remap(snap([app('db', { volumes })])).noted);
    expect(notes([{ name: 'data', mountPath: '/data' }])).toEqual([
      expect.stringMatching(
        /^Backups are not copied.*before each release.*how long/,
      ),
    ]);
    expect(notes([])).toEqual([]);
    const volumes = [{ name: 'data', mountPath: '/data' }];
    expect(
      codedWords(remap(snap([app('db', { volumes })]), clone).noted),
    ).toContainEqual(
      expect.stringMatching(
        /^Backups are not copied.*protects as a whole, the copy is backed up/,
      ),
    );
  });

  describe('with addresses outside the stack in commands and files', () => {
    const snapshot = snap(
      [
        app('api', {
          startCommand: 'node server.js --upstream https://partner.example/v1',
          configFiles: [
            { path: '/etc/a', content: 'host: queue.partner.example' },
            { path: '/etc/b', content: 'port: 80' },
          ],
        }),
      ],
      {
        jobs: [
          {
            applicationId: 'api',
            name: 'invoices',
            enabled: true,
            command: 'curl https://partner.example/send',
            resourceName: 'api-invoices',
          },
        ],
      },
    );
    const at = (field: string, required: boolean) => ({
      component: 'api',
      field,
      variable: null as string | null,
      required,
    });

    it('asks for each, and lets only a job that is off wait', () => {
      expect(remap(snapshot).toConfirm).toEqual([
        at('configuration file /etc/a', true),
        at('start command', true),
        at('scheduled job invoices', false),
      ]);
    });

    it('takes a yes, and nothing else', () => {
      const answered = remap(
        snapshot,
        to(),
        {},
        {
          api: {
            'start command': { use: 'source' },
            'configuration file /etc/a': { use: 'source' },
            'scheduled job invoices': { use: 'nothing' },
          },
        },
      );
      expect(answered.toConfirm).toEqual([]);
      expect(reasons(answered)).toEqual([
        expect.stringContaining('It can only be kept as it is'),
      ]);
    });
  });

  it.each([
    [
      'is read from elsewhere',
      { secret: true, externalSecretRef: { secretName: 'by-hand', key: 'K' } },
      'a secret that Flui does not keep',
    ],
    [
      'cannot be opened',
      { secret: true, value: 'broken' },
      'no longer be read',
    ],
    [
      'has no value',
      { secret: true, pending: true },
      'no value in the original',
    ],
    ['is made anew', { secret: true, value: 'x', generated: true }, 'its own'],
  ])('refuses to take along a variable that %s', (_, variable, reason) => {
    const snapshot = photographOf([
      app('api', { env: [{ name: 'V', value: '', ...variable }] }),
    ]);
    const answers = { api: { V: { use: 'source' } } };
    const { refused } = remap(snapshot, to(), {}, answers);
    expect(refused).toEqual([
      expect.objectContaining({ component: 'api', field: 'variable V' }),
    ]);
    expect(refused[0].reason.replace('of its own', 'its own')).toContain(
      reason,
    );
  });

  it('lists what it copies word for word, until somebody answers', () => {
    const snapshot = snap([
      app('api', { env: [{ name: 'S3_BUCKET', value: 'shop-prod-uploads' }] }),
    ]);
    const listed = (answers = {}) =>
      remap(snapshot, to(), {}, answers).copiedAsIs;
    expect(listed()).toEqual([{ component: 'api', variable: 'S3_BUCKET' }]);
    for (const answer of [
      { use: 'value', value: 'another' },
      { use: 'nothing' },
      { use: 'source' },
    ]) {
      expect(listed({ api: { S3_BUCKET: answer } })).toEqual([]);
    }
  });

  describe('with something the stack shares', () => {
    const mail = app('mail', { port: 25, componentName: null });
    const shares = (dependency: object, value = 'mail-k3x9ab-svc:25') =>
      snap([app('web', { env: [{ name: 'MAIL', value }] })], {
        stack: { sharedDependencies: [{ name: 'mail', ...dependency }] },
        sharedApps: [mail],
      });
    const target = {
      id: 'other',
      name: 'other',
      slug: 'other-q1w2e3',
      namespace: 'p-test',
      clusterId: 'c1',
      ports: [2525],
      temporary: false,
    };
    const address = (r: ReturnType<typeof remap>) =>
      nameFor(r, {
        put: 'shared',
        dependency: 'mail',
        after: '-svc',
        port: '25',
      });

    it('uses the same one, or the one chosen for it', () => {
      const same = remap(shares({ applicationId: 'mail', onCopy: 'share' }));
      expect(address(same)).toBe('mail-k3x9ab-svc.p-shop.svc.cluster.local:25');

      const asks = shares({ applicationId: 'mail', onCopy: 'ask' });
      expect(reasons(remap(asks))[0]).toMatch(/^mail: The stack asks for it/);
      const chosen = (choice: object) =>
        remap(asks, to({ dependencyChoices: [{ name: 'mail', ...choice }] }), {
          chosen: [target],
        });
      expect(address(chosen({ applicationId: 'other' }))).toBe(
        'other-q1w2e3-svc.p-test.svc.cluster.local:2525',
      );
      expect(address(chosen({ address: 'smtp://smtp.example.net:587' }))).toBe(
        'smtp.example.net:587',
      );
      expect(reasons(chosen({ applicationId: 'gone' }))[0]).toMatch(
        /does not exist any more/,
      );
    });

    it('names the services of it the copy has to reach, and no other', () => {
      const used = (dependency: object, value: string, choice?: object) => {
        const snapshot = shares(dependency, value);
        const chosen = choice && [{ name: 'mail', ...choice }];
        const r = remap(snapshot, to({ dependencyChoices: chosen }), {
          chosen: [target],
        });
        return sharedServices(snapshot, r.shared);
      };
      const same = { applicationId: 'mail', onCopy: 'share' };
      expect(used(same, 'mail-k3x9ab-pooler:25')).toEqual([
        { namespace: 'p-shop', service: 'mail-k3x9ab-pooler' },
      ]);
      expect(used(same, 'none')).toEqual([]);
      const asks = { address: 'https://smtp.example.net', onCopy: 'ask' };
      const url = 'https://smtp.example.net/send';
      expect(used(asks, url, { applicationId: 'other' })).toEqual([
        { namespace: 'p-test', service: 'other-q1w2e3-svc' },
      ]);
      expect(used(asks, url, { address: 'https://else.example' })).toEqual([]);
    });

    it('is refused where it cannot be reached, and only if it is used', () => {
      const dependency = { applicationId: 'mail', onCopy: 'share' };
      const away = to({ clusterId: 'c2' });
      expect(reasons(remap(shares(dependency), away))[0]).toMatch(
        /another cluster/,
      );
      expect(reasons(remap(shares(dependency, 'none'), away))).toEqual([]);
      const instead = (choice: object, chosen: object[] = []) =>
        remap(
          shares(dependency),
          to({
            clusterId: 'c2',
            dependencyChoices: [{ name: 'mail', ...choice }],
          }),
          { chosen: chosen as never },
        );
      expect(
        address(
          instead({ applicationId: 'other' }, [{ ...target, clusterId: 'c2' }]),
        ),
      ).toBe('other-q1w2e3-svc.p-test.svc.cluster.local:2525');
      expect(address(instead({ address: 'smtp://smtp.example.net:587' }))).toBe(
        'smtp.example.net:587',
      );
      expect(reasons(instead({ applicationId: 'other' }, [target]))[0]).toMatch(
        /another cluster/,
      );
    });

    it('needs no answer for an address the stack declares', () => {
      const r = remap(
        shares(
          { address: 'https://smtp.example.net', onCopy: 'share' },
          'https://smtp.example.net/send',
        ),
      );
      expect(r.toConfirm).toEqual([]);
      expect(r.components[0].variables[0].state).toBe('ready');
    });
  });

  it('refuses a file that needs a value the copy does not have, until it is given', () => {
    const snapshot = snap([
      app('web', {
        env: [
          { name: 'PARTNER_TOKEN', value: 'partner-key-123456', secret: true },
        ],
        configFiles: [{ path: '/etc/x', content: 'key=partner-key-123456' }],
      }),
    ]);
    expect(JSON.stringify(snapshot).includes('partner-key-1')).toBe(false);
    const [refused] = remap(snapshot).refused;
    expect(refused).toMatchObject({
      component: 'web',
      field: 'configuration file /etc/x',
    });
    const answers = { web: { PARTNER_TOKEN: { use: 'value', value: 'n' } } };
    expect(remap(snapshot, to(), {}, answers).refused).toEqual([]);
  });

  it('refuses a password written in a file or a command, and says where', () => {
    const snapshot = snap(
      [
        app('web', {
          startCommand: 'run --db postgres://u:hunter22@outside.example/x',
          companions: {
            sidecars: [
              { name: 's', env: [{ value: 'ghp_0123456789abcdefghij' }] },
            ],
          },
        }),
      ],
      {
        jobs: [
          {
            applicationId: 'web',
            name: 'sync',
            resourceName: 'x',
            enabled: true,
            command: 'curl https://u:hunter22@outside.example',
          },
        ],
      },
    );
    expect(snapshot.refused.map((r) => r.field)).toEqual([
      'start command',
      'helper container',
      'scheduled job sync',
    ]);
    expect(JSON.stringify(snapshot.refused)).not.toMatch(/hunter|ghp_/);
  });

  it('refuses a component that uses one that cannot be copied', () => {
    const r = remap(
      snap([
        app('chart', { sourceType: 'helm_chart' }),
        app('web', { env: [{ name: 'C', value: 'http://chart-k3x9ab-svc' }] }),
      ]),
    );
    expect(reasons(r)).toEqual([
      expect.stringMatching(/^chart: It was installed from a chart/),
      'web: It uses "chart", which cannot be copied.',
    ]);
  });

  it('refuses an answer for a variable there is not, whatever it is called', () => {
    const snapshot = snap([app('constructor')]);
    expect(remap(snapshot).refused).toEqual([]);
    const r = remap(
      snapshot,
      to(),
      {},
      {
        constructor: { NOPE: { use: 'nothing' } },
      },
    );
    expect(r.refused).toEqual([
      expect.objectContaining({ field: 'variable NOPE' }),
    ]);
  });

  it('copies an instance under the names it already has', () => {
    const snapshot = snap(
      [
        app('api', { slug: 'api-aaaaaa' }),
        app('api-db', { slug: 'api-db-aaaaaa' }),
      ],
      {
        instance: { id: 'i', clusterId: 'c2' },
        attached: [
          { applicationId: 'api', name: 'db', bbApplicationId: 'api-db' },
        ],
      },
    );
    expect(snapshot.source).toMatchObject({ instanceId: 'i', clusterId: 'c2' });
    expect(remap(snapshot).components.map((c) => c.slug)).toEqual([
      'api-c0d3x1',
      'api-db-c0d3x1',
    ]);
  });

  it('notices two schedules that end up with one name', () => {
    const long = 'a-component-with-a-name-as-long-as-a-name-can-get';
    const jobs = ['first', 'second'].map((name) => ({
      applicationId: 'web',
      name,
      enabled: true,
      command: 'x',
      resourceName: name,
    }));
    const r = remap(snap([app('web', { componentName: long })], { jobs }));
    expect(r.clashes).toEqual([expect.stringMatching(/^scheduled job /)]);
  });
});

describe('what the commit of a preview sets', () => {
  const shop = snap([
    app('api', { env: [{ name: 'LOG', value: 'info' }] } as never),
  ]);
  const PREVIEW_MODE = { use: 'value' as const, value: '1' };

  it('adds the variables the stack does not have', () => {
    const copy = remap(
      shop,
      to(),
      {},
      {
        api: { PREVIEW_MODE: { ...PREVIEW_MODE, adds: true } },
      },
    );
    expect(copy.refused).toEqual([]);
    expect(copy.components[0].variables).toContainEqual(
      expect.objectContaining({
        name: 'PREVIEW_MODE',
        secret: false,
        state: 'ready',
        answer: expect.objectContaining({ value: '1' }),
      }),
    );
  });

  it('is not what a person may do', () => {
    expect(
      remap(shop, to(), {}, { api: { PREVIEW_MODE } }).refused,
    ).toHaveLength(1);
  });
});
