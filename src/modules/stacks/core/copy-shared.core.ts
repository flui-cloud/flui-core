import { SharedDependencyOnCopy } from '../entities/stack.entity';
import type {
  CopyDestination,
  SharedTarget,
  PlannedShared,
  CopyRemap,
} from './copy-remap.types';
import { Hole, holesOf, textsIn } from './copy-text.core';
import {
  CopyRefusal,
  SnapshotComponent,
  SnapshotShared,
  StackSnapshot,
  hostOf,
} from './stack-snapshot.core';

/** The answer to a hole that is a name; undefined for one that is a value. */
export function nameFor(
  remap: Pick<CopyRemap, 'components' | 'installs' | 'shared' | 'destination'>,
  hole: Hole,
): string | null | undefined {
  switch (hole.put) {
    case 'slug':
      return (
        remap.components.find((c) => c.source.applicationId === hole.app)
          ?.slug ?? null
      );
    case 'install':
      return remap.installs.find((i) => i.id === hole.install)?.slug ?? null;
    case 'namespace':
      return remap.destination.namespace;
    case 'address':
      return remap.destination.addresses?.[hole.host] ?? null;
    case 'shared':
      return sharedAddress(remap.shared, hole);
    default:
      return undefined;
  }
}

function sharedAddress(
  shared: PlannedShared[],
  hole: Extract<Hole, { put: 'shared' }>,
): string | null {
  const used = shared.find((s) => s.name === hole.dependency);
  if (used?.application) {
    const { slug, namespace, ports } = used.application;
    const same = !hole.port || ports.includes(Number(hole.port));
    const port = same ? hole.port : (ports[0] ?? hole.port);
    const service = `${slug}${(same && hole.after) || '-svc'}`;
    const host = `${service}.${namespace}.svc.cluster.local`;
    return port ? `${host}:${port}` : host;
  }
  if (!used?.address) return null;
  const host = hostOf(used.address);
  if (!hole.port) return host;
  const port = /:(\d{1,5})(?:\/|$)/.exec(
    used.address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''),
  )?.[1];
  return `${host}:${port ?? hole.port}`;
}

/** The services of the shared applications the copy is written with, which are all it has to reach of them. */
export function sharedServices(
  snapshot: StackSnapshot,
  shared: PlannedShared[],
): Array<{ namespace: string; service: string }> {
  const hosts = snapshot.components.flatMap(holesIn).flatMap((hole) => {
    if (hole.put !== 'shared') return [];
    const used = shared.find((s) => s.name === hole.dependency);
    const host = used?.application && sharedAddress(shared, hole);
    return host ? [host] : [];
  });
  return [...new Set(hosts.map((host) => host.split(':')[0]))].map((host) => {
    const [service, namespace] = host.split('.');
    return { namespace, service };
  });
}

/** What stays behind on another cluster can be stood in for, as what the stack asks about. */
const isAsked = (
  { onCopy, application }: SnapshotShared,
  { clusterId }: CopyDestination,
  isChosen: boolean,
): boolean =>
  onCopy === SharedDependencyOnCopy.ASK ||
  (!!application && application.clusterId !== clusterId && isChosen);

export function sharedFor(
  snapshot: StackSnapshot,
  destination: CopyDestination,
  chosen: SharedTarget[],
): { shared: PlannedShared[]; refused: CopyRefusal[] } {
  const refused: CopyRefusal[] = [];
  const used = usedShared(snapshot);
  const shared = snapshot.shared.flatMap((d): PlannedShared[] => {
    if (!used.has(d.name)) return [];
    const refuse = (reason: string): PlannedShared[] => {
      refused.push({ component: d.name, field: 'shared dependency', reason });
      return [];
    };
    const atAddress = (address: string): PlannedShared[] =>
      hostOf(address)
        ? [{ name: d.name, application: null, address }]
        : refuse('Its address cannot be read.');
    const choice = destination.dependencyChoices?.find(
      (c) => c.name === d.name,
    );
    const asks = isAsked(d, destination, !!choice);
    if (asks && !choice) {
      return refuse('The stack asks for it on every copy: say what to use.');
    }
    if (asks && !choice.applicationId) {
      if (!choice.address) return refuse('The choice made for it is empty.');
      return atAddress(choice.address);
    }
    if (!asks && !d.application) {
      return d.address
        ? atAddress(d.address)
        : refuse('It no longer exists. Change what the stack shares.');
    }
    const target = asks
      ? chosen.find((a) => a.id === choice.applicationId)
      : d.application;
    if (!target || target.temporary) {
      return refuse('What was chosen for it does not exist any more.');
    }
    if (target.clusterId !== destination.clusterId) {
      return refuse(
        'It runs on another cluster and cannot be reached from the copy. Say what to use in its place: an application on the cluster of the copy, or an address.',
      );
    }
    return [{ name: d.name, application: target, address: null }];
  });
  return { shared, refused };
}

/** Everything of the source a component is written with. */
export const holesIn = (component: SnapshotComponent): Hole[] => [
  ...textsIn(component.configuration).flatMap(({ text }) => holesOf(text)),
  ...component.jobs.flatMap((j) => holesOf(j.command)),
  ...component.addresses.flatMap((a) =>
    textsIn(a.gateway).flatMap(({ text }) => holesOf(text)),
  ),
  ...component.variables.flatMap((v) => holesOf(v.text ?? '')),
];

function usedShared(snapshot: StackSnapshot): Set<string> {
  return new Set(
    snapshot.components
      .flatMap(holesIn)
      .flatMap((h) => (h.put === 'shared' ? [h.dependency] : [])),
  );
}
