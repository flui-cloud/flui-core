import { ApplicationEntity } from '../../applications/entities/application.entity';
import { type Life } from './mortal-world';
import { dataWorld } from './data-world';

/** What runs of the applications of an instance, and what the cluster says of it. */
export function workloadsWorld(
  life: Life,
  own: () => ApplicationEntity[],
  cluster: ReturnType<typeof dataWorld>,
) {
  const pods = new Map<string, object[]>();
  /** What was changed of each workload, as the cluster counts it. */
  const changes = new Map<string, number>();
  const changed = (appId: string) => {
    changes.set(appId, (changes.get(appId) ?? 1) + 1);
  };
  const management = {
    stop: async (appId: string) => {
      const app = own().find((a) => a.id === appId);
      changed(appId);
      Object.assign(app, { replicas: 0, status: 'stopped' });
      if (cluster.staying.has(appId))
        pods.set(appId, cluster.staying.get(appId));
      else pods.delete(appId);
      cluster.happened.push(`stop ${app.componentName}`);
    },
    start: async (appId: string) => {
      const app = own().find((a) => a.id === appId);
      changed(appId);
      Object.assign(app, { replicas: app.replicas || 1, status: 'running' });
      cluster.happened.push(`start ${app.componentName}`);
    },
    applyReplicas: async (appId: string, replicas: number) => {
      changed(appId);
      Object.assign(
        own().find((a) => a.id === appId),
        { replicas },
      );
    },
  };
  /** What a look at the whole space finds: a copy of what runs, ready unless said otherwise. */
  const standing = new Map<
    string,
    'starting' | 'no_room' | 'stopping' | 'given_back'
  >();
  const standingSince = new Map<string, Date>();
  /** In its space, and of nothing Flui knows. */
  const strangers: object[] = [];
  const podsNow = () =>
    own()
      .filter(
        (a) =>
          a.replicas > 0 ||
          ['stopping', 'given_back'].includes(standing.get(a.id)),
      )
      .map(({ id: appId }) => ({
        metadata: {
          labels: { 'flui-app-id': appId },
          creationTimestamp: standingSince.get(appId) ?? new Date(),
          ...(standing.get(appId) === 'stopping'
            ? { deletionTimestamp: new Date() }
            : {}),
        },
        status: {
          phase: 'Running',
          conditions: [
            {
              type: 'PodScheduled',
              status: standing.get(appId) === 'no_room' ? 'False' : 'True',
            },
            { type: 'Ready', status: standing.has(appId) ? 'False' : 'True' },
          ],
        },
      }));
  const scaled: string[] = [];
  const k8s = {
    ...cluster.k8s,
    getResource: async (k: string, kind: string, name: string) => {
      const of = ['Deployment', 'StatefulSet'].includes(kind)
        ? own().find((a) => a.slug === name)
        : undefined;
      if (!of || life.silent) return cluster.k8s.getResource(k, kind, name);
      return {
        metadata: { uid: `uid-${of.id}`, generation: changes.get(of.id) ?? 1 },
      };
    },
    deletePodAsSeen: async (
      _k: string,
      _n: string,
      { name }: { name: string },
    ) => {
      if (cluster.stuck.has(name)) return false;
      for (const of of [pods, cluster.staying]) {
        for (const [appId, there] of of) {
          of.set(
            appId,
            there.filter(
              (p) =>
                (p as { metadata: { name: string } }).metadata.name !== name,
            ),
          );
        }
      }
      return cluster.k8s.deletePodAsSeen();
    },
    scaleWorkload: async (
      _k: string,
      _kind: string,
      _n: string,
      name: string,
      copies: number,
    ) => {
      scaled.push(`${name} ${copies}`);
    },
    listPodsByLabel: async (_k: string, space: string, label: string) => {
      if (life.silent) throw new Error('connect ETIMEDOUT');
      if (!label) return [...podsNow(), ...strangers];
      const [key, value] = label.split('=');
      return key === 'flui-app-id'
        ? (pods.get(value) ?? [])
        : cluster.podsOf(label, space);
    },
  };

  return {
    pods,
    changed,
    management,
    standing,
    standingSince,
    strangers,
    scaled,
    k8s,
  };
}
