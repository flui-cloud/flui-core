jest.mock('@kubernetes/client-node', () => ({}));

import type { ApplicationEntity } from '../../../../applications/entities/application.entity';
import type { DataWork } from '../../data-work';
import type { DataRun } from '../../instance-data.core';
import { stepObjects } from '../../step-job.core';
import { RealCopyService } from '../real-copy.service';
import { CLICKHOUSE } from './clickhouse.core';
import { FERRETDB } from './ferretdb.core';
import { MEILISEARCH } from './meilisearch.core';
import { OPENSEARCH } from './opensearch.core';
import { engineFiles } from './copy-engine.core';

const STACK = { components: [], installs: [] };
const OLD = 'password-of-the-original';
const NEW = 'password-of-the-copy';
const MIB = 1024 ** 2;

const redis = (id: string, password: string, more: object = {}) =>
  ({
    id,
    slug: `cache-${id}`,
    componentName: 'cache',
    imageRef: 'docker.io/library/redis:8-alpine',
    k8sNamespace: 'p-shop',
    port: 6379,
    labels: { 'flui.cloud/db-engine': 'redis' },
    volumes: [{ name: 'data', mountPath: '/data', size: '2Gi' }],
    env: [{ name: 'REDIS_PASSWORD', value: password, secret: true }],
    ...more,
  }) as unknown as ApplicationEntity;

const ANSWER = [
  'FLUI_COPY_NAME=redis',
  'FLUI_COPY_VERSION=8.12.0',
  `FLUI_COPY_BYTES=${100 * MIB}`,
  'FLUI_COPY_KEYS=9',
  `FLUI_COPY_RSS=${120 * MIB}`,
  `FLUI_COPY_LIMIT=${512 * MIB}`,
].join('\n');

const server = (name: string, unschedulable = false) => ({
  metadata: { name },
  spec: { unschedulable },
  status: { conditions: [{ type: 'Ready', status: 'True' }] },
});

function world(answer = ANSWER) {
  const made: string[] = [];
  const at = {
    running: true,
    answer,
    nodes: [server('one'), server('two')],
    copyOn: undefined as string | undefined,
    asked: '',
    silent: false,
    disk: '0',
    diskOf: null as unknown[] | null,
  };
  const k8s = {
    listNodes: async () => at.nodes,
    listResourcesByLabel: async (_k: string, kind: string, space: string) => {
      if (kind === 'Service') {
        return [{ metadata: { name: 'cache-svc' }, spec: { ports: [] } }];
      }
      if (!at.running) return [];
      return [
        {
          status: { phase: 'Running' },
          spec: {
            nodeName: space === 'i-shop' ? at.copyOn : 'one',
            containers: [
              {
                name: 'cache-old',
                image: 'docker.io/library/redis:8-alpine',
                envFrom: [{ secretRef: { name: 'cache-secret' } }],
              },
            ],
          },
        },
      ];
    },
    execInPod: async (...given: unknown[]) => {
      const [, , command, , path] = given[4] as string[];
      if (command.includes('df -Pk')) {
        at.diskOf = [given[1], path];
        return at.disk;
      }
      const [, script] = /echo (\S+) \|/.exec(command);
      at.asked = Buffer.from(script, 'base64').toString();
      return at.silent ? new Promise<string>(() => undefined) : at.answer;
    },
    applyManifest: async (_k: string, yaml: string) => void made.push(yaml),
  };
  const service = new RealCopyService(
    k8s as never,
    { decrypt: (value: string) => value } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const source = redis('old', OLD);
  const copy = redis('new', NEW, { k8sNamespace: 'i-shop' });
  const component = { applicationId: 'old', name: 'cache', label: 'cache' };
  const w = {
    kubeconfig: 'k',
    namespace: 'i-shop',
    work: {
      kind: 'instance',
      rows: { applications: [copy] },
      snapshot: { components: [component] },
    },
  } as unknown as DataWork;
  const run = { id: 'r1', kind: 'copy', place: 'p-shop' } as DataRun;
  return { at, made, service, source, copy, component, w, run };
}

describe('the job that copies a datastore with tools of its own', () => {
  it('runs next to the original, and signs in to the copy with what the copy has', async () => {
    const { service, w, run, component, source } = world();
    const job = await service.jobFor(w, run, component as never, source);
    expect(job.namespace).toBe('p-shop');
    expect(job.files['to.password']).toBe(NEW);
    expect(job.env).toMatchObject({
      FLUI_DB_HOST: 'cache-svc.p-shop.svc.cluster.local',
      FLUI_TO_HOST: 'cache-new-svc.i-shop.svc.cluster.local',
      FLUI_TO_PORT: '6379',
      FLUI_LIMIT_BYTES: String(512 * MIB),
      FLUI_MOST_BYTES: String(960 * MIB),
    });
    const { job: made } = stepObjects(job);
    expect(JSON.stringify(made)).not.toContain(NEW);
    expect(JSON.stringify([made, job.files])).not.toContain(OLD);
    const [container] = (made as any).spec.template.spec.containers;
    expect(container.resources.limits.memory).toBe(String(456 * MIB));
    expect(container.resources.requests['ephemeral-storage']).toBe(
      String(132 * MIB),
    );
    expect(container.resources.limits['ephemeral-storage']).toBe(
      String(264 * MIB),
    );
    expect(job.env.FLUI_DISK_BYTES).toBe(String(264 * MIB));
    expect(container.volumeMounts).toHaveLength(1);
  });

  it.each(Object.entries({ CLICKHOUSE, FERRETDB, MEILISEARCH, OPENSEARCH }))(
    'gives %s everything it asks for: a shell ends without a word on what is not set',
    async (_name, engine) => {
      const { service, w, run, component, source } = world();
      const { env } = await service.jobFor(w, run, component as never, source);
      const texts = Object.values(engineFiles(engine)).join('\n');
      const asked = [
        ...texts.matchAll(/(?:\$\{?|environ\[')(FLUI_[A-Z_]+)/g),
      ].map((m) => m[1]);
      const given = [...Object.keys(env), 'FLUI_TO_USER', 'FLUI_TO_DB'];
      expect(asked).toContain('FLUI_TO_HOST');
      expect(asked.filter((name) => !given.includes(name))).toEqual([]);
    },
  );

  it('keeps off the server of the original when another has room, and knows where it is', async () => {
    const { service, w, run, component, source, at } = world();
    at.copyOn = 'two';
    const job = await service.jobFor(w, run, component as never, source);
    expect(job.env).toMatchObject({ FLUI_FROM_ON: 'one', FLUI_TO_ON: 'two' });
    const { spec } = (stepObjects(job).job as any).spec.template;
    const [{ preference }] =
      spec.affinity.nodeAffinity
        .preferredDuringSchedulingIgnoredDuringExecution;
    expect(preference.matchFields).toEqual([
      { key: 'metadata.name', operator: 'NotIn', values: ['one'] },
    ]);
    expect(spec.containers[0].env).toContainEqual({
      name: 'FLUI_ON',
      valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
    });
  });

  it.each([
    ['another server can take the rest', [server('one'), server('two')], 0],
    ['it is the only one', [server('one')], 3],
    ['the other takes nobody', [server('one'), server('two', true)], 3],
  ])('counts the job and the copy when %s', async (_what, nodes, count) => {
    const { service, source, at } = world();
    at.nodes = nodes;
    await service.look('k', source, 'cache', STACK);
    expect(at.asked).toContain(`FLUI_NEIGHBOURS=${count}\n`);
  });

  it('counts the copy when it runs beside the original already', async () => {
    const { service, w, run, component, source, at } = world();
    at.copyOn = 'one';
    await service.jobFor(w, run, component as never, source);
    expect(at.asked).toContain('FLUI_NEIGHBOURS=2\n');
  });

  it('waits a minute for an original that does not say what it holds', async () => {
    jest.useFakeTimers();
    try {
      const { service, source, at } = world();
      at.silent = true;
      const asked = expect(
        service.look('k', source, 'cache', STACK),
      ).rejects.toThrow(/within 60 seconds.*Ask again/);
      await jest.advanceTimersByTimeAsync(60_000);
      await asked;
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets it reach the copy on its own port', async () => {
    const { service, w, run, copy, made } = world();
    await service.open(w, run, { ...copy, port: null } as never);
    expect(made.join()).toContain('6379');
  });

  it('is refused in words for people, and never with what it printed', async () => {
    const refused = world('FLUI_COPY_REFUSED=modules');
    await expect(
      refused.service.look('k', refused.source, 'cache', STACK),
    ).rejects.toThrow(/"cache".*modules/);
    const broken = world('ERR ada@acme.com');
    const asked = broken.service.look('k', broken.source, 'cache', STACK);
    await expect(asked).rejects.toThrow('did not say what it holds');
    await expect(asked).rejects.not.toThrow('ada@acme.com');
  });

  it('is refused while the original does not run', async () => {
    const { service, source, at } = world();
    at.running = false;
    await expect(service.look('k', source, 'cache', STACK)).rejects.toThrow(
      'is not running',
    );
  });

  it('says what became of it in the words of its engine', () => {
    const { service, source } = world();
    expect(service.howMuch(source, ANSWER)).toBe('9 keys, 100 MB.');
    expect(service.whyNot(source, 'FLUI_COPY_CUT=yes', 'x')).toContain(
      'stopped answering',
    );
    expect(service.whyNot(source, 'ERR ada@acme.com', 'It ended.')).toBe(
      'It ended.',
    );
  });
});

describe('an engine that ended well', () => {
  it.each([
    ['whose output is lost', ''],
    ['without its last word', 'FLUI_COPY_KEYS=9'],
    ['whose last word is hidden', 'FLUI_COPY_KEYS=9\nFLUI_***_DONE=yes'],
  ])('is not kept %s', (_what, log) => {
    const { service, source } = world();
    const held = { kind: 'instance' } as never;
    expect(service.whyNotKept(source, log, held)).toContain(
      'it is not known what it holds',
    );
    const whole = 'FLUI_COPY_KEYS=9\nFLUI_COPY_DONE=yes';
    expect(service.whyNotKept(source, whole, held)).toBeNull();
  });
});

describe('the job that copies one by reading it', () => {
  const HOLDS = [
    'FLUI_COPY_DATABASE=default',
    'FLUI_COPY_TABLES=2',
    `FLUI_COPY_BYTES=${100 * MIB}`,
    'FLUI_COPY_MAJOR=26.8.1',
  ].join('\n');
  const store = (id: string, password: string, more: object = {}) =>
    redis(id, password, {
      labels: { 'flui.cloud/catalog-app': 'clickhouse' },
      imageRef: 'clickhouse/clickhouse-server:26.8',
      port: 8123,
      extraPorts: [{ name: 'native', port: 9000 }],
      env: [
        { name: 'CLICKHOUSE_USER', value: 'shop' },
        { name: 'CLICKHOUSE_PASSWORD', value: password, secret: true },
      ],
      ...more,
    });
  const stores = (disk: number) => {
    const made = world(HOLDS);
    made.at.disk = String(disk);
    made.at.copyOn = 'two';
    const copy = store('new', NEW, { k8sNamespace: 'i-shop' });
    made.w.work.rows.applications.splice(0, 1, copy);
    return { ...made, copy, source: store('old', OLD) };
  };

  it('goes to the port its tools answer on, and signs in as the copy does', async () => {
    const { service, w, run, component, source, copy, made } = stores(1e12);
    const job = await service.jobFor(w, run, component as never, source);
    expect(job.env).toMatchObject({
      FLUI_DB_PORT: '9000',
      FLUI_TO_PORT: '9000',
    });
    expect(job.files).toMatchObject({ 'to.user': 'shop', 'to.password': NEW });
    expect(JSON.stringify([job.files, job.env])).not.toContain(OLD);
    await service.open(w, run, copy);
    expect(made.join()).toContain('9000');
    expect(made.join()).not.toContain('8123');
  });

  it('is not made when the server of the copy has no room for it', async () => {
    const { service, w, run, component, source, at } = stores(327 * MIB);
    await expect(
      service.jobFor(w, run, component as never, source),
    ).rejects.toThrow('may take 328 MB, and 327 MB can be used');
    expect(at.diskOf).toEqual(['i-shop', '/data']);
    at.disk = String(328 * MIB);
    await expect(
      service.jobFor(w, run, component as never, source),
    ).resolves.toBeDefined();
  });

  it('says what became of it in the words of its engine', () => {
    const { service, source } = stores(0);
    expect(service.howMuch(source, HOLDS)).toBe('100 MB.');
    expect(service.whyNot(source, 'FLUI_COPY_FAILED=lost x', '')).toContain(
      'Not all of "x"',
    );
    expect(service.whyNot(source, '', 'It ended.')).toBe('It ended.');
  });

  it('never leaves a person with a number for a reason, whatever is copied', () => {
    const { service, source } = stores(0);
    for (const app of [source, redis('db', '', { imageRef: 'postgres:17' })]) {
      const why = (code: number) =>
        service.whyNot(app, '', `It ended with code ${code}.`);
      expect(why(2)).toContain('does not recognise (code 2)');
      expect(why(137)).toContain('all the memory');
    }
  });
});
