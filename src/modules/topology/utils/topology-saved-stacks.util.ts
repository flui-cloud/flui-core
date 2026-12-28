import {
  TopologyAppDto,
  TopologyResponseDto,
  TopologyStackDto,
} from '../dto/topology.dto';
import { TopologyEventType, TopologyStackType } from '../enums/topology.enums';
import type { TopologyChange } from '../services/topology-events.service';
import { AppRecord, primaryOf, worstStatus } from './topology-enrich.util';

export interface SavedStackRecord {
  id: string;
  name: string;
  clusterId: string;
}

/**
 * The saved stack of an app travels under a symbol, which no answer carries:
 * a client that did not ask for stacks gets the map grouped by install, as it
 * was before they existed.
 */
const SAVED_STACK = Symbol('savedStack');

type PlacedApp = TopologyAppDto & {
  [SAVED_STACK]?: { id: string; name: string; primaryAppId: string };
};

const savedStackOf = (app: TopologyAppDto) => (app as PlacedApp)[SAVED_STACK];

/** Notes on each app the saved stack it is really in; one moved to another cluster has left it. */
export function noteSavedStacks(
  apps: TopologyAppDto[],
  records: Map<string, AppRecord>,
  saved: Map<string, SavedStackRecord>,
): void {
  // A cluster that is not answering has its last apps drawn again, notes included.
  for (const app of apps) delete (app as PlacedApp)[SAVED_STACK];
  for (const stack of saved.values()) {
    const members = apps.filter((app) => {
      const record = records.get(app.id);
      return (
        record?.stackId === stack.id &&
        !record.deletedAt &&
        app.clusterId === stack.clusterId
      );
    });
    if (members.length === 0) continue;
    const primaryAppId = primaryOf({}, members, records).id;
    for (const app of members) {
      (app as PlacedApp)[SAVED_STACK] = {
        id: stack.id,
        name: stack.name,
        primaryAppId,
      };
    }
  }
}

const inItsStack = (app: TopologyAppDto): TopologyAppDto => {
  const saved = savedStackOf(app);
  return saved ? { ...app, stackId: saved.id } : app;
};

/** The same map, already narrowed to its reader, with each saved stack as one group. */
export function withSavedStacks(t: TopologyResponseDto): TopologyResponseDto {
  const grouped = new Map<string, TopologyAppDto[]>();
  for (const app of t.apps) {
    const saved = savedStackOf(app);
    if (saved) grouped.set(saved.id, [...(grouped.get(saved.id) ?? []), app]);
  }
  if (grouped.size === 0) return t;

  const left = new Map(
    t.apps.filter((app) => !savedStackOf(app)).map((app) => [app.id, app]),
  );
  const stacks: TopologyStackDto[] = t.stacks.flatMap((stack) => {
    const appIds = stack.appIds.filter((id) => left.has(id));
    if (appIds.length === 0) return [];
    if (appIds.length === stack.appIds.length) return [stack];
    return [
      {
        ...stack,
        appIds,
        primaryAppId: appIds.includes(stack.primaryAppId)
          ? stack.primaryAppId
          : appIds[0],
        status: worstStatus(appIds.map((id) => left.get(id)!.status)),
      },
    ];
  });
  for (const [id, members] of grouped) {
    const saved = savedStackOf(members[0])!;
    const appIds = members.map((app) => app.id);
    stacks.push({
      id,
      clusterId: members[0].clusterId,
      name: saved.name,
      type: TopologyStackType.COMPOSED,
      savedStackId: id,
      primaryAppId: appIds.includes(saved.primaryAppId)
        ? saved.primaryAppId
        : appIds[0],
      appIds,
      status: worstStatus(members.map((app) => app.status)),
    });
  }
  stacks.sort(
    (a, b) =>
      a.clusterId.localeCompare(b.clusterId) || a.name.localeCompare(b.name),
  );
  return {
    ...t,
    apps: t.apps.map(inItsStack),
    stacks,
    clusters: t.clusters.map((cluster) => ({
      ...cluster,
      counts: {
        ...cluster.counts,
        stacks: stacks.filter((s) => s.clusterId === cluster.id).length,
      },
    })),
    stats: { ...t.stats, totalStacks: stacks.length },
  };
}

/** What tells one saved stack from another, by app. Read at once: the note is on the app and moves with it. */
export const savedStackKeys = (apps: TopologyAppDto[]): Map<string, string> =>
  new Map(
    apps.flatMap((app) => {
      const saved = savedStackOf(app);
      return saved ? [[app.id, `${saved.id} ${saved.name}`] as const] : [];
    }),
  );

/** The group an app is drawn in, for a map that shows saved stacks. */
export function stackChangeOf(
  app: TopologyAppDto,
  { stacks }: Pick<TopologyResponseDto, 'stacks'>,
): TopologyChange {
  const saved = savedStackOf(app);
  return {
    event: TopologyEventType.APP_STACK_CHANGED,
    data: {
      appId: app.id,
      clusterId: app.clusterId,
      stackId: saved?.id ?? app.stackId,
      stackName:
        saved?.name ??
        stacks.find((s) => s.id === app.stackId)?.name ??
        app.displayName,
      stackSaved: !!saved,
    },
  };
}

/** A map without saved stacks hears nothing about them. */
export const isForReader = (
  change: TopologyChange,
  withStacks: boolean,
): boolean =>
  withStacks || change.event !== TopologyEventType.APP_STACK_CHANGED;

/** The same for a live change: only a new app says which group it is in. */
export function changeWithSavedStacks(change: TopologyChange): TopologyChange {
  return change.event === TopologyEventType.APP_DEPLOYED && change.data.app
    ? { ...change, data: { ...change.data, app: inItsStack(change.data.app) } }
    : change;
}
