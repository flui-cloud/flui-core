import { createHash } from 'node:crypto';
import { loadAll } from 'js-yaml';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { claimNameForVolume } from '../../applications/services/application-manifest-generator.service';
import {
  COPY_SPACE_LABEL,
  DATA_JOB_LABEL,
} from '../../infrastructure/egress/egress-policy.core';

type Obj = {
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    uid?: string;
    ownerReferences?: Array<{ uid: string }>;
    deletionTimestamp?: string;
  };
  [key: string]: any;
};

const ruleSaid = ({ metadata }: Obj): string =>
  metadata.name === 'flui-copy'
    ? 'way out'
    : /^flui-(copy-steps|copy-poolers|copied-data)-/.test(metadata.name)
      ? 'fence'
      : 'way in';

/** As the cluster reads `key` and `key=value`. */
const carries = ({ metadata }: Obj, selector: string): boolean => {
  return selector.split(',').every((one) => {
    const [key, value] = one.split('=');
    const has = metadata.labels?.[key];
    return value === undefined ? !!has : has === value;
  });
};

/** What the job that sends the files of an original says once all of them are there. */
export const sentWith = (more: Record<string, number>): string =>
  Object.entries({
    FILES: 3,
    BYTES: 2_000_000,
    SQLITE: 1,
    DAMAGED: 0,
    CHANGED: 0,
    ADDRESSES: 0,
    PASSWORDS: 0,
    SEVERAL: 0,
    UNVERIFIED: 0,
    UNSEARCHED: 0,
    ATTRIBUTES: 0,
    ...more,
    DONE: 'yes',
  })
    .map(([name, value]) => `FLUI_COPY_${name}=${value}`)
    .join('\n');

/** What the job that copies an engine by its own tools says, whichever it is. */
const COPIED = ['DATABASE=0', 'KEYS=5', 'OBJECTS=5', 'BYTES=1000', 'DONE=yes']
  .map((l) => `FLUI_COPY_${l}`)
  .join('\n');

/** The part of a cluster and of a repository that the data of an instance needs. */
export function dataWorld(life: { silent: boolean }) {
  const objects = new Map<string, Obj>();
  const key = (kind: string, name: string) => `${kind}/${name}`;
  /** Everything that matters, in the order it happened. */
  const happened: string[] = [];
  /** How the next jobs end, by what they run or by "a save" and the like; the others end well. */
  const fails = new Map<string, { exitCode: number; reason?: string }>();
  const going = new Set<string>();
  const ended = new Map<string, { exitCode: number; reason?: string }>();
  const files: Record<string, string> = {};
  const said = {
    log: 'done',
    /** What the job that sends the files of an original says. */
    sent: sentWith({}),
    /** The pod of the one that sends the files of an original is gone, with its output. */
    noPod: false,
    /** The output of a job cannot be read. */
    noLogs: false,
    /** Its databases stop before they have closed their data. */
    notClosed: false,
    /** The kind of job that ends well without a word. */
    saysNothing: '',
    /** What keeps the next jobs from running: the limits of the instance, no server with room, or an image that is not there. */
    place: null as 'refused' | 'waiting' | 'no image' | null,
    /** Since how many minutes that image is not there. */
    failingFor: 10,
    /** A server took the pod right before it was given up. */
    placedMeanwhile: false,
    /** The cluster holds the instance to its limits: no volume more. */
    noMoreVolumes: false,
    /** Whose the space of a load turns out to be, when it is not its own. */
    spaceOf: '',
    /** The access its databases download their image with. */
    pullsWith: '',
  };
  const original = {
    /** Of the original, by id: those that do not run. */
    down: new Set<string>(),
    /** The server it runs on, once a test asks. */
    on: undefined as string | undefined,
    /** What its database answers when it is looked at. */
    says: [
      'FLUI_COPY_DATABASE=shop',
      'FLUI_COPY_TABLES=12',
      `FLUI_COPY_BYTES=${300 * 1024 ** 2}`,
      'FLUI_COPY_MAJOR=17',
    ].join('\n'),
  };
  /** What one of its own tools answers, where that is not what a script says. */
  const answers = new Map<string, unknown>();
  /** Whether a job that began waits for something, and does not end yet. */
  const waits = { job: (_job: Obj): boolean => false };
  const HOURS_AGO = new Date(Date.now() - 3 * 3_600_000);

  /** A pod that does not go keeps the whole of it, and it goes by itself after that. */
  const dropSpace = (name: string) => {
    const space = objects.get(key('Namespace', name));
    if (!space || stuck.has(name)) return;
    const inside = [...objects].filter(
      ([, o]) => o.metadata.namespace === name,
    );
    const stays = inside.filter(([, o]) => stuck.has(o.metadata.name));
    for (const [at] of inside.filter((o) => !stays.includes(o))) {
      objects.delete(at);
    }
    if (stays.length) {
      space.metadata.deletionTimestamp = new Date().toISOString();
      return;
    }
    objects.delete(key('Namespace', name));
    happened.push('drop space');
  };

  /** What is on each volume, by its name; `isWhole` once the job that filled it ended well. */
  const contents = new Map<string, { has: string; isWhole: boolean }>();
  /** What a job that reads one says instead of the usual, by its name. */
  const looks = new Map<string, string>();
  const outputs = new Map<string, string>();
  const USUAL = {
    files: '3',
    bytes: '1000',
    blocks: '4096',
    fills: '1000',
    holes: '0',
    pieces: '0',
    attributes: '0',
    free: '90000000000',
    there: '0',
  };
  const sumOf = (claim: string) =>
    createHash('sha256')
      .update(contents.get(claim)?.has ?? '')
      .digest('hex');
  const envOf = (job: Obj, name: string): string | undefined =>
    job.spec.template.spec.containers[0].env?.find(
      (e: { name: string }) => e.name === name,
    )?.value;
  /** As the scripts themselves say it, over what is on the volumes now. */
  const outputOf = (job: Obj): string => {
    const { from, to } = wholeOf(job);
    const other = looks.get(from) ?? '';
    if (other.startsWith('no=')) return `FLUI_VOLUME ${other}`;
    const kind = job.metadata.name.split('-')[1];
    if (kind === said.saysNothing) return '';
    if (kind === 'save' && said.notClosed) return 'FLUI_VOLUME no=open';
    const read = kind === 'restore' ? to : from;
    const hasSum = kind !== 'look' || envOf(job, 'FLUI_WHOLE') === 'yes';
    const says = {
      ...USUAL,
      sum: hasSum ? sumOf(read) : '-',
      ...Object.fromEntries(
        other
          .split(' ')
          .filter(Boolean)
          .map((pair) => pair.split('=')),
      ),
    };
    const wanted = envOf(job, 'FLUI_SUM');
    if (wanted && wanted !== says.sum) return 'FLUI_VOLUME no=other';
    const line = Object.entries(says).map(([k, v]) => `${k}=${v}`);
    return `FLUI_VOLUME ${line.join(' ')}`;
  };
  /** The volumes a job reads and writes whole. */
  const wholeOf = (job: Obj): { from?: string; to?: string } => {
    const { containers, volumes = [] } = job.spec.template.spec;
    const at = (path: string) => {
      const mount = containers[0].volumeMounts?.find(
        (m: { mountPath: string }) => m.mountPath === path,
      );
      return volumes.find((v: { name: string }) => v.name === mount?.name)
        ?.persistentVolumeClaim?.claimName;
    };
    return { from: at('/from'), to: at('/to') };
  };

  /** Volumes of the original, which another job puts in the copy. */
  const sends = (job: Obj): boolean =>
    job.spec.template.spec.containers[0].volumeMounts?.some(
      (m: { mountPath: string }) => m.mountPath === '/from/0',
    );

  const contentOf = (job: Obj): string => {
    const secret = objects.get(key('Secret', job.metadata.name));
    return Object.values((secret?.data ?? {}) as Record<string, string>)
      .map((v) => Buffer.from(v, 'base64').toString())
      .join('\n');
  };
  const http = (code: number) =>
    Object.assign(new Error(`HTTP ${code}`), { code });
  /** All that was ever made, whatever became of it. */
  const made: Obj[] = [];
  /** Spaces of projects nothing was released in yet. */
  const notMade = new Set<string>();
  const put = (o: Obj) => {
    if (notMade.has(o.metadata.namespace)) throw http(404);
    made.push(o);
    objects.set(key(o.kind, o.metadata.name), o);
  };

  /** The schedules that were touched, by name. */
  const suspended = new Map<string, boolean>();
  /** What does not go when it is asked to, by name. */
  const stuck = new Set<string>();
  /** What goes on running of an application that was stopped, by id. */
  const staying = new Map<string, object[]>();

  /** A job starts once what it reads is there. */
  const begun = new Set<string>();
  const begins = (o: Obj) => {
    if (begun.has(o.metadata.uid)) return;
    begun.add(o.metadata.uid);
    const kind = o.metadata.name.split('-')[1];
    const text = contentOf(o).replaceAll(/\s+/g, ' ');
    const what =
      Object.keys(files).find((f) => text.includes(files[f].trim())) ??
      (text.includes('npm run migrate') ? 'npm run migrate' : undefined);
    const { from, to } = wholeOf(o);
    if (kind === 'save' || kind === 'restore') {
      if (!objects.has(key('PersistentVolumeClaim', from))) throw http(404);
      contents.set(to, { has: contents.get(from)?.has, isWhole: false });
    }
    happened.push(`${kind} ${what ?? from ?? ''}`.trim());
  };

  const k8s = {
    mergePatchObject: async (
      _k: string,
      { metadata, spec }: { metadata: { name: string }; spec: any },
    ) => void suspended.set(metadata.name, spec.suspend),
    applyManifest: async (_k: string, yaml: string) => {
      for (const doc of loadAll(yaml) as Obj[]) {
        if (doc.kind === 'NetworkPolicy') happened.push(ruleSaid(doc));
        put(doc);
        const job = objects.get(key('Job', doc.metadata.name));
        if (doc.kind === 'Secret' && job) begins(job);
      }
    },
    createObject: async (_k: string, o: Obj) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      if (objects.has(key(o.kind, o.metadata.name))) throw http(409);
      if (o.kind === 'PersistentVolumeClaim' && said.noMoreVolumes) {
        throw http(403);
      }
      put(o);
      if (o.kind !== 'Job') return;
      Object.assign(o.metadata, { uid: `uid-${o.metadata.name}` });
      going.add(o.metadata.name);
      o.metadata.uid ??= `uid-${o.metadata.name}-${made.length}`;
    },
    getResource: async (_k: string, kind: string, name: string) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      const found = objects.get(key(kind, name));
      if (kind === 'Namespace' && found?.metadata.deletionTimestamp) {
        dropSpace(name);
      }
      return objects.get(key(kind, name)) ?? null;
    },
    listNodeAddresses: async () => ['203.0.113.8'],
    listEventsFor: async (_k: string, _n: string, name: string) => {
      const job = objects.get(key('Job', name));
      const image = job?.spec.template.spec.containers[0].image;
      return [
        {
          reason: 'Failed',
          message: `Failed to pull image "${image}": not found`,
          firstTimestamp: new Date(Date.now() - said.failingFor * 60_000),
          lastTimestamp: new Date(),
        },
      ];
    },
    ensureNamespaceExists: async (
      _k: string,
      name: string,
      labels: Record<string, string>,
    ) => {
      if (objects.has(key('Namespace', name))) return;
      const is = said.spaceOf ? { [COPY_SPACE_LABEL]: said.spaceOf } : labels;
      put({ kind: 'Namespace', metadata: { name, labels: is } } as Obj);
      happened.push('make space');
    },
    deleteNamespace: async (_k: string, name: string) => dropSpace(name),
    deleteResource: async (_k: string, kind: string, name: string) => {
      if (stuck.has(name)) return;
      const was = objects.get(key(kind, name));
      objects.delete(key(kind, name));
      if (kind === 'Job') {
        const own = objects.get(key('Secret', name));
        const [by] = own?.metadata.ownerReferences ?? [];
        if (by?.uid === was?.metadata.uid) objects.delete(key('Secret', name));
      }
      if (kind === 'PersistentVolumeClaim') {
        contents.delete(name);
        happened.push(`drop ${name}`);
      }
      if (kind === 'NetworkPolicy' && was) happened.push(`no ${ruleSaid(was)}`);
    },
    listResourcesOrThrow: async (
      _k: string,
      kind: string,
      label: string,
      space?: string,
    ) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      return [...objects.values()].filter(
        (o) =>
          o.kind === kind &&
          (!label || carries(o, label)) &&
          (!space || !o.metadata.namespace || o.metadata.namespace === space),
      );
    },
    /** What runs of the original. */
    listResourcesByLabel: async (
      _k: string,
      kind: string,
      _n: string,
      label: string,
    ) => {
      if (original.down.has(label.split('=')[1])) return [];
      if (kind === 'Service') {
        return [
          { metadata: { name: 'db-svc' }, spec: { ports: [{ port: 5432 }] } },
        ];
      }
      return [
        {
          status: { phase: 'Running' },
          spec: {
            nodeName: original.on,
            ...(said.pullsWith
              ? { imagePullSecrets: [{ name: said.pullsWith }] }
              : {}),
            containers: [
              {
                name: 'db',
                image: 'postgres:17',
                env: [{ name: 'POSTGRES_USER', value: 'shop' }],
                envFrom: [{ secretRef: { name: 'db-secret' } }],
              },
            ],
          },
        },
      ];
    },
    listNodes: async (): Promise<unknown[]> => [],
    execInPod: async (
      _k: string,
      _n: string,
      _l: string,
      _c: string,
      command: string[],
    ): Promise<string> => {
      const asked = [...answers].find(([what]) => command.includes(what));
      return asked ? JSON.stringify(asked[1]) : original.says;
    },
    getPodLogs: async (_k: string, pod: string) => {
      const job = objects.get(key('Job', pod));
      if (said.noLogs) throw new Error('connect ETIMEDOUT');
      if (job && sends(job)) return said.noPod ? '' : said.sent;
      if (/^flui-copy-/.test(pod)) {
        if (said.noPod || said.saysNothing === 'copy') return '';
        return said.log === 'done' ? COPIED : `${said.log}\n${COPIED}`;
      }
      return job && wholeOf(job).from ? (outputs.get(pod) ?? '') : said.log;
    },
    deleteJobAsSeen: async (_k: string, _n: string, m: Obj['metadata']) =>
      !stuck.has(m.name) && objects.delete(key('Job', m.name)),
    deletePodAsSeen: async () => {
      if (!said.placedMeanwhile) return true;
      said.place = null;
      return false;
    },
  };

  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
  const octokit = {
    repos: {
      getCommit: async ({ ref }: { ref: string }) => ({
        data: {
          sha: ref.padEnd(40, '0'),
          commit: { tree: { sha: 'tree' } },
        },
      }),
      getContent: async ({ path }: { path: string }) => {
        if (life.silent) throw new Error('connect ETIMEDOUT');
        if (!(path in files)) throw notFound();
        const content = Buffer.from(files[path]).toString('base64');
        return { data: { encoding: 'base64', content } };
      },
    },
    git: {
      getTree: async () => ({
        data: {
          tree: Object.keys(files).map((path) => ({ type: 'blob', path })),
        },
      }),
    },
  };

  return {
    objects,
    contents,
    looks,
    wholeOf,
    suspended,
    stuck,
    staying,
    notMade,
    made,
    happened,
    fails,
    files,
    said,
    original,
    answers,
    waits,
    sends,
    k8s,
    octokit,
    jobs: () => [...objects.values()].filter((o) => o.kind === 'Job'),
    podsOf: (selector = DATA_JOB_LABEL, space?: string) =>
      [...objects.values()]
        .filter(
          (o) =>
            o.kind === 'Job' &&
            carries(o, selector) &&
            (!space || o.metadata.namespace === space),
        )
        .filter(() => said.place !== 'refused')
        .map((o) => {
          const { name } = o.metadata;
          if (said.place === 'waiting') {
            return {
              metadata: { name, creationTimestamp: HOURS_AGO },
              spec: {},
              status: { phase: 'Pending' },
            };
          }
          if (said.place === 'no image') {
            const { image } = o.spec.template.spec.containers[0];
            const waiting = { reason: 'ImagePullBackOff' };
            return {
              metadata: { name, creationTimestamp: HOURS_AGO },
              spec: { nodeName: 'n1' },
              status: {
                phase: 'Pending',
                containerStatuses: [
                  { name: 'step', image, state: { waiting } },
                ],
              },
            };
          }
          const end = ended.get(name);
          return {
            metadata: { name, creationTimestamp: HOURS_AGO },
            spec: { nodeName: 'n1' },
            status: {
              phase: end ? (end.exitCode ? 'Failed' : 'Succeeded') : 'Running',
              containerStatuses: [
                {
                  name: 'step',
                  state: end ? { terminated: end } : { running: {} },
                },
              ],
            },
          };
        }),
    endJobs() {
      if (said.place === 'waiting' || said.place === 'no image') return;
      for (const name of going) {
        const job = objects.get(key('Job', name));
        if (!job || !begun.has(job.metadata.uid) || waits.job(job)) continue;
        going.delete(name);
        const text = contentOf(job);
        const output = wholeOf(job).from ? outputOf(job) : '';
        outputs.set(name, output);
        const how = [...fails].find(
          ([what]) => text.includes(what) || what === `a ${name.split('-')[1]}`,
        )?.[1] ?? { exitCode: output.includes(' no=') ? 3 : 0 };
        ended.set(name, how);
        const failed = how.exitCode || said.place === 'refused';
        const type = failed ? 'Failed' : 'Complete';
        const { to } = wholeOf(job);
        if (!failed && contents.has(to)) contents.get(to).isWhole = true;
        job.status = { conditions: [{ type, status: 'True' }] };
      }
    },
    volumeOf(app?: ApplicationEntity) {
      for (const volume of app?.volumes ?? []) {
        const name = claimNameForVolume(app, volume);
        if (!contents.has(name)) {
          contents.set(name, { has: 'new', isWhole: true });
        }
        if (objects.has(key('PersistentVolumeClaim', name))) continue;
        put({
          kind: 'PersistentVolumeClaim',
          metadata: { name, labels: { 'flui-app-id': app.id } },
          spec: {
            storageClassName: 'local-path',
            resources: { requests: { storage: volume.size ?? '1Gi' } },
          },
        });
      }
    },
  };
}
