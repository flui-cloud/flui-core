jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {},
  KubernetesObjectApi: { makeApiClient: () => ({}) },
  CoreV1Api: class {},
  Exec: class {},
  Metrics: class {},
  PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import { TopologyAppDto, TopologyResponseDto } from '../dto/topology.dto';
import { TopologyAppStatus, TopologyEventType } from '../enums/topology.enums';
import { assembleResponse } from '../services/topology-assembly.util';
import { applyScope, scopeChange } from '../services/topology-scope.service';
import {
  TopologyChange,
  TopologyEventsService,
} from '../services/topology-events.service';
import { AppRecord, assignStacks } from './topology-enrich.util';
import {
  changeWithSavedStacks,
  isForReader,
  noteSavedStacks,
  withSavedStacks,
} from './topology-saved-stacks.util';

const app = (id: string, clusterId = 'c1') =>
  ({
    id,
    clusterId,
    displayName: id,
    status: TopologyAppStatus.RUNNING,
    replicas: [],
  }) as TopologyAppDto;
const records = (list: Array<Partial<AppRecord> & { id: string }>) =>
  new Map(list.map((r) => [r.id, { name: r.id, slug: r.id, ...r }]));

const SAVED = new Map([['s1', { id: 's1', name: 'Shop', clusterId: 'c1' }]]);
const INSTALLS = new Map([['wiki', { id: 'wiki', displayName: 'Wiki' }]]);
const ofWiki = { metadata: { catalogInstallId: 'wiki' } };
const ROWS = records([
  { id: 'web', stackId: 's1', exposure: 'public' },
  { id: 'wiki-app', stackId: 's1', ...ofWiki },
  { id: 'solo' },
]);

function map(apps: TopologyAppDto[], saved = SAVED): TopologyResponseDto {
  const stacks = assignStacks(apps, ROWS, INSTALLS);
  noteSavedStacks(apps, ROWS, saved);
  return {
    ...assembleResponse({
      clusters: [{ id: 'c1', counts: { stacks: stacks.length } }] as never,
      servers: [],
      stacks,
      apps,
      droppedApps: 0,
    }),
    generatedAt: 'now',
  };
}
const apps = () => [app('wiki-app'), app('web'), app('solo')];
const onTheWire = (value: unknown) => JSON.parse(JSON.stringify(value));

describe('saved stacks on the map', () => {
  it('are not in the answer to who did not ask for them', () => {
    expect(onTheWire(map(apps()))).toEqual(onTheWire(map(apps(), new Map())));
    expect(map(apps()).stacks.map((s) => s.id)).toEqual([
      'app:solo',
      'app:web',
      'wiki',
    ]);
  });

  it('take the place of the installs and apps they hold', () => {
    const t = withSavedStacks(map(apps()));
    expect(t.stacks).toEqual([
      expect.objectContaining({
        id: 's1',
        savedStackId: 's1',
        name: 'Shop',
        type: 'composed',
        primaryAppId: 'web',
        appIds: ['wiki-app', 'web'],
      }),
      expect.objectContaining({ id: 'app:solo' }),
    ]);
    expect(t.apps.map((a) => a.stackId)).toEqual(['s1', 's1', 'app:solo']);
    expect(t.clusters[0].counts.stacks).toBe(2);
    expect(t.stats.totalStacks).toBe(2);
  });

  it('show only the apps their reader may see', () => {
    const t = withSavedStacks(
      applyScope(map(apps()), {
        everyCluster: true,
        clusterIds: new Set(['c1']),
        appIds: new Set(['wiki-app']),
      }),
    );
    expect(t.stacks).toMatchObject([
      { id: 's1', appIds: ['wiki-app'], primaryAppId: 'wiki-app' },
    ]);
    expect(
      withSavedStacks(
        applyScope(map(apps()), {
          everyCluster: true,
          clusterIds: new Set(['c1']),
          appIds: new Set(['solo']),
        }),
      ).stacks.map((s) => s.id),
    ).toEqual(['app:solo']);
  });

  it('let go of an app that moved to another cluster, and of all once dissolved', () => {
    const moved = withSavedStacks(map([app('web', 'c2'), app('wiki-app')]));
    expect(moved.stacks.map((s) => [s.id, s.appIds])).toEqual([
      ['s1', ['wiki-app']],
      ['app:web', ['web']],
    ]);
    const kept = apps();
    map(kept);
    expect(withSavedStacks(map(kept, new Map())).stacks).toHaveLength(3);
  });

  it('are named by a new app on the live stream, only to who asked', () => {
    const [wiki] = map(apps()).apps;
    const change = {
      event: TopologyEventType.APP_DEPLOYED,
      data: { app: wiki },
    };
    expect(onTheWire(change).data.app.stackId).toBe('wiki');
    expect(changeWithSavedStacks(change).data.app!.stackId).toBe('s1');
  });

  it('reach an open map when an app joins, leaves or its stack is renamed', async () => {
    const same = apps();
    const renamed = new Map([['s1', { ...SAVED.get('s1')!, name: 'Store' }]]);
    // The last apps of a silent cluster are the same objects, drawn again.
    const views = [
      () => map(same, new Map()),
      () => map(same),
      () => map(same),
      () => map(same, renamed),
      () => map(same, new Map()),
    ];
    const service = new TopologyEventsService({
      buildTopology: async () => views.shift()!(),
    } as never);
    const seen: TopologyChange[] = [];
    const sub = service.changes$.subscribe((c) => seen.push(c));
    const next = () =>
      (service as unknown as { refresh: () => Promise<unknown> }).refresh();
    const told = async () => {
      seen.length = 0;
      await next();
      return seen.map((c) => [
        c.event,
        c.data.appId,
        c.data.stackId,
        c.data.stackName,
      ]);
    };
    const changed = TopologyEventType.APP_STACK_CHANGED;

    expect(await told()).toEqual([]);
    expect(await told()).toEqual([
      [changed, 'wiki-app', 's1', 'Shop'],
      [changed, 'web', 's1', 'Shop'],
    ]);
    expect(await told()).toEqual([]);
    expect(await told()).toEqual([
      [changed, 'wiki-app', 's1', 'Store'],
      [changed, 'web', 's1', 'Store'],
    ]);
    expect(await told()).toEqual([
      [changed, 'wiki-app', 'wiki', 'Wiki'],
      [changed, 'web', 'app:web', 'web'],
    ]);
    sub.unsubscribe();
    service.onModuleDestroy();
  });

  it('change on the live stream only for who asked for stacks and may read the app', () => {
    const change = {
      event: TopologyEventType.APP_STACK_CHANGED,
      data: { appId: 'web', clusterId: 'c1', stackId: 's1', stackName: 'Shop' },
    } as TopologyChange;
    const scope = (id: string) => ({
      everyCluster: true,
      clusterIds: new Set(['c1']),
      appIds: new Set([id]),
    });
    expect(scopeChange(change, scope('web'))).toEqual(change);
    expect(scopeChange(change, scope('solo'))).toBeNull();
    expect(isForReader(change, true)).toBe(true);
    expect(isForReader(change, false)).toBe(false);
  });
});
