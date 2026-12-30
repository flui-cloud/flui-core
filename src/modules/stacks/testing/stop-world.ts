/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container, or of the test alone. */
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { DATA_JOB_LABEL } from '../../infrastructure/egress/egress-policy.core';
import { PAUSED_LABEL } from '../../infrastructure/shared/utils/volume-pause-marks';
import type { ExecutorWorld } from './executor-world';

const KINDS = new Set(['Deployment', 'StatefulSet', 'CronJob']);
const SCHEDULED = { 'flui.cloud/resource': 'scheduled-job' };

type Obj = Record<string, any>;

/** `a=b`, `a` and `a in (b,c)`, as the cluster reads them. */
const answersTo = ({ metadata }: Obj, selector: string): boolean => {
  const all: string[] = selector.match(/[^,(]+(\([^)]*\))?/g) ?? [];
  return all.every((one) => {
    const [, key, some] = /^(\S+) in \((.*)\)$/.exec(one.trim()) ?? [];
    if (key) return some.split(',').includes(metadata.labels?.[key]);
    const [name, value] = one.trim().split('=');
    const has = metadata.labels?.[name];
    return value === undefined ? !!has : has === value;
  });
};

const merged = (into: Obj, from: Obj): Obj => {
  const all = { ...into };
  for (const [key, value] of Object.entries(from ?? {})) {
    if (value === null) delete all[key];
    else if (value !== undefined) all[key] = value;
  }
  return all;
};

/**
 * Lets the original run on the cluster of a test: its workloads and schedules
 * keep what is written on them, its programs take a while to end, and every
 * time one of them may have written is counted. The job that reads its files
 * says when it read them once, and waits to be told to read what changed.
 */
export function originalLives(w: ExecutorWorld, apps: ApplicationEntity[]) {
  const { cluster, k8s } = w;
  const { objects } = cluster;
  const programs = new Map<string, number>();
  const told = new Set<string>();
  /** How often something of the original may have written. */
  let written = 0;
  /** The same, whenever something of it was read, or began to be. */
  const readAt: number[] = [];
  const state = {
    /** It does not end when it is asked to. */
    neverEnds: false,
    /** Of what runs of each application, by its name: what else the cluster says. */
    pods: {} as Record<string, { metadata?: Obj; spec?: Obj }>,
    /** Servers that do not answer. */
    silent: [] as string[],
    /** Every change that was asked of it, in order. */
    asked: [] as string[],
  };

  const add = (app: ApplicationEntity, kind: string, name: string, spec: Obj) =>
    objects.set(`${kind}/${name}`, {
      kind,
      metadata: {
        name,
        namespace: app.k8sNamespace,
        resourceVersion: '1',
        generation: 4,
        labels: {
          app: app.slug,
          'flui-app-id': app.id,
          ...(kind === 'CronJob' ? SCHEDULED : {}),
        },
        annotations: { theirs: 'stays' },
      },
      spec,
    } as never);
  for (const app of apps) {
    const { slug, workloadKind, replicas, volumes } = app;
    add(app, workloadKind ?? 'Deployment', slug, {
      replicas: replicas ?? 1,
      selector: { matchLabels: { app: slug } },
      template: {
        spec: {
          volumes: (volumes ?? []).map(({ name }) => ({
            persistentVolumeClaim: { claimName: `${slug}-${name}` },
          })),
        },
      },
    });
    programs.set(slug, replicas ?? 1);
  }
  const api = apps.find((a) => a.componentName === 'api');
  // Far from now, or a test run just before one of them waits for it.
  const daily = (hoursFromNow: number) =>
    `0 ${(new Date().getUTCHours() + hoursFromNow) % 24} * * *`;
  add(api, 'CronJob', 'nightly', { schedule: daily(11), suspend: false });
  add(api, 'CronJob', 'by-default', { schedule: daily(12) });
  add(api, 'CronJob', 'turned-off', { schedule: daily(13), suspend: true });

  const all = () => [...objects.values()] as Obj[];
  const own = () =>
    all().filter(
      (o) => KINDS.has(o.kind) && o.metadata.annotations?.theirs === 'stays',
    );
  const isStore = (slug: string) =>
    !['api', 'umami-umami'].includes(
      apps.find((a) => a.slug === slug)?.componentName,
    );
  const scheduled = () =>
    all().filter(
      (o) =>
        o.kind === 'Job' && answersTo(o, 'flui.cloud/resource') && !o.status,
    );
  const writes = () =>
    scheduled().length > 0 ||
    [...programs].some(([slug, many]) => many > 0 && !isStore(slug));
  const waits = (job: Obj): boolean =>
    cluster.sends(job as never) &&
    JSON.stringify(job.spec.template.spec).includes('FLUI_TWICE') &&
    !told.has(job.metadata.name);

  cluster.waits.job = waits;
  const { getResource, getPodLogs, execInPod, listPodsByLabel } = k8s;
  const { mergePatchObject, listResourcesOrThrow } = k8s;
  const { endJobs } = cluster;
  const answering = () => {
    if (w.life.silent) throw new Error('connect ETIMEDOUT');
  };
  Object.assign(k8s, {
    getResource: async (k: string, kind: string, name: string) => {
      const found = own().find(
        (o) => o.kind === kind && o.metadata.name === name,
      );
      if (!found) return getResource(k, kind, name);
      answering();
      const readyReplicas = programs.get(name);
      return structuredClone({ ...found, status: { readyReplicas } });
    },
    mergePatchObject: async (k: string, change: Obj) => {
      const { kind, metadata, spec } = change;
      const found = own().find(
        (o) => o.kind === kind && o.metadata.name === metadata.name,
      );
      if (!found) return mergePatchObject(k, change as never);
      answering();
      const { resourceVersion: seen } = metadata;
      if (seen && seen !== found.metadata.resourceVersion) {
        throw Object.assign(new Error('HTTP 409'), { code: 409 });
      }
      found.metadata.resourceVersion += '1';
      found.metadata.labels = merged(found.metadata.labels, metadata.labels);
      found.metadata.annotations = merged(
        found.metadata.annotations,
        metadata.annotations,
      );
      const wanted = merged(found.spec, spec);
      if (JSON.stringify(wanted) !== JSON.stringify(found.spec)) {
        found.metadata.generation += 1;
      }
      found.spec = wanted;
      state.asked.push(`${metadata.name} ${JSON.stringify(spec)}`);
      if (spec?.replicas > 0) {
        programs.set(metadata.name, spec.replicas);
        written += 1;
      }
    },
    listResourcesOrThrow: async (
      k: string,
      kind: string,
      selector: string,
      space?: string,
    ) => {
      if (!selector?.includes(' in (')) {
        return listResourcesOrThrow(k, kind, selector, space);
      }
      answering();
      return structuredClone(
        all().filter(
          (o) =>
            o.kind === kind &&
            o.metadata.namespace === space &&
            answersTo(o, selector),
        ),
      );
    },
    listResourcesByLabelEverywhere: async (
      _k: string,
      kind: string,
      selector: string,
    ) => {
      answering();
      return structuredClone(
        own().filter((o) => o.kind === kind && answersTo(o, selector)),
      );
    },
    listNodes: async () => {
      answering();
      return ['n7', 'n8'].map((name) => ({
        metadata: { name },
        status: {
          conditions: [
            {
              type: 'Ready',
              status: state.silent.includes(name) ? 'Unknown' : 'True',
            },
          ],
        },
      }));
    },
    listPodsByLabel: async (k: string, space: string, selector: string) => {
      const isOurs = own().some((o) => answersTo(o, selector));
      if (!isOurs) return listPodsByLabel(k, space, selector);
      answering();
      const running = own().flatMap((o) =>
        o.kind !== 'CronJob' && answersTo(o, selector)
          ? Array.from({ length: programs.get(o.metadata.name) ?? 0 }, () => ({
              metadata: {
                labels: o.metadata.labels,
                ownerReferences: [{ kind: 'ReplicaSet' }],
                ...state.pods[o.metadata.name]?.metadata,
              },
              spec: { nodeName: 'n7', ...state.pods[o.metadata.name]?.spec },
              status: { phase: 'Running' },
            }))
          : [],
      );
      const jobs = scheduled()
        .filter((o) => answersTo(o, selector))
        .map(({ metadata: { labels } }) => ({
          metadata: { labels, ownerReferences: [{ kind: 'Job' }] },
          status: { phase: 'Running' },
        }));
      return [...running, ...jobs];
    },
    getPodLogs: async (k: string, pod: string) => {
      const job = objects.get(`Job/${pod}`);
      return job && waits(job) ? 'FLUI_COPY_FIRST=yes' : getPodLogs(k, pod);
    },
    execInPod: async (
      k: string,
      space: string,
      selector: string,
      container: string,
      command: string[],
    ) => {
      if (!command.includes('/tmp/again')) {
        return execInPod(k, space, selector, container, command);
      }
      answering();
      for (const job of all()) {
        if (job.kind !== 'Job' || !answersTo(job, selector)) continue;
        told.add(job.metadata.name);
        readAt.push(written);
      }
      return '';
    },
  });

  /** Some time goes by: what goes on writes, what was asked to stop does. */
  const tick = () => {
    if (writes()) written += 1;
    const jobs = all().filter((o) => o.kind === 'Job' && !o.status);
    endJobs.call(cluster);
    for (const job of jobs) {
      const isCopy =
        answersTo(job, DATA_JOB_LABEL) && job.metadata.namespace === 'p-shop';
      if (job.status && isCopy) readAt.push(written);
    }
    if (state.neverEnds) return;
    for (const { metadata, spec } of own()) {
      if (spec.replicas === 0) programs.set(metadata.name, 0);
    }
  };
  cluster.endJobs = tick;

  return {
    state,
    tick,
    /** What is written on it now, but for how often it changed. */
    now: () =>
      own().map(({ kind, metadata, spec }) => [
        kind,
        metadata.name,
        spec.replicas ?? !!spec.suspend,
        metadata.labels,
        metadata.annotations,
      ]),
    marked: () => own().filter((o) => PAUSED_LABEL in o.metadata.labels).length,
    down: () =>
      own()
        .filter((o) => PAUSED_LABEL in o.metadata.labels)
        .map((o) => o.metadata.name),
    /** Nothing of it could write from the first moment it was read again to the last. */
    isOfOneMoment: () => new Set(readAt).size === 1,
    /** A schedule of one of its applications. */
    schedule: (name: string, cron: string, more: Obj = {}) =>
      add(api, 'CronJob', name, { schedule: cron, suspend: false, ...more }),
    /** A run of a schedule begins, by the clock or by hand. */
    run: (name: string) =>
      objects.set(`Job/${name}`, {
        kind: 'Job',
        metadata: {
          name,
          namespace: 'p-shop',
          labels: { app: api.slug, 'flui-app-id': api.id, ...SCHEDULED },
          creationTimestamp: new Date(),
        },
      } as never),
    ends: (name: string) => {
      const job = objects.get(`Job/${name}`);
      job.status = { conditions: [{ type: 'Complete', status: 'True' }] };
    },
    /** What only sets how many run starts one and stops it again. */
    flickers: (slug: string) => {
      const found = own().find((o) => o.metadata.name === slug);
      found.metadata.generation += 2;
      written += 1;
    },
    /** Somebody starts one of its applications by hand, as `scaleWorkload` does. */
    start: (slug: string) => {
      const found = own().find((o) => o.metadata.name === slug);
      const { theirs } = found.metadata.annotations;
      found.metadata.annotations = { theirs };
      delete found.metadata.labels[PAUSED_LABEL];
      found.spec.replicas = 1;
      programs.set(slug, 1);
      written += 1;
    },
  };
}
