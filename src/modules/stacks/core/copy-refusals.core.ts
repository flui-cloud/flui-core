import { AppUdpPort, udpPortClash } from '../../../common/net/public-udp';
import type {
  CopyDestination,
  DestinationWorld,
  PlannedComponent,
  CopyRemap,
} from './copy-remap.types';
import { nameFor } from './copy-shared.core';
import { missing } from './copy-answers.core';
import { objectKey } from './copy-objects.core';
import { type CopyText, Hole, holesOf, textsIn } from './copy-text.core';
import { instanceSlug } from './stack-instance-names.core';
import {
  CopyRefusal,
  SnapshotComponent,
  StackSnapshot,
  GATEWAY,
  jobSetting,
  settingAt,
} from './stack-snapshot.core';

/** A name or secret a component is built around has to be there, or the component would start without it. */
export function refuseUnresolved(
  snapshot: StackSnapshot,
  remap: CopyRemap,
): void {
  const known = new Set(remap.components.map((c) => c.source.applicationId));
  const seen = new Set<string>();
  for (const { source, variables } of remap.components) {
    const refuse = (refusal: CopyRefusal) => {
      const key = [refusal.component, refusal.field, refusal.reason].join('|');
      if (!seen.has(key)) remap.refused.push(refusal);
      seen.add(key);
    };
    const uncopied = (field: string, holes: Hole[]) => {
      for (const h of holes) {
        if (h.put !== 'slug' && h.put !== 'variable') continue;
        if (known.has(h.app)) continue;
        const app = snapshot.names.apps.find((a) => a.id === h.app);
        refuse(missing(source, field, app?.label ?? 'something'));
      }
    };
    const written = variables.filter(
      (v) => v.text && v.state !== 'dropped' && !v.answer,
    );
    for (const v of written) {
      uncopied(`variable ${v.name}`, holesOf(v.text));
    }
    for (const { field, text } of textsOf(source)) {
      const holes = holesOf(text);
      uncopied(field, holes);
      for (const h of holes) {
        const reason = whyNotFilled(remap, h);
        if (reason) refuse({ component: source.label, field, reason });
      }
    }
  }
}

/** All it is written with but its variables, and where each is. */
const textsOf = (
  source: SnapshotComponent,
): Array<{ field: string; text: CopyText }> => [
  ...textsIn(source.configuration).map(({ path, text }) => ({
    field: settingAt(path, source),
    text,
  })),
  ...source.jobs.map((j) => ({
    field: jobSetting(j.name),
    text: j.command,
  })),
  ...source.addresses.flatMap((a) =>
    textsIn(a.gateway).map(({ text }) => ({ field: GATEWAY, text })),
  ),
];

/** Why the copy has nothing to put there yet; null when it has, or when what it is of is not copied at all. */
function whyNotFilled(remap: CopyRemap, h: Hole): string | null {
  if (h.put === 'address' && !nameFor(remap, h)) {
    return 'It holds a public address of the original stack, and the copy has none to put there yet.';
  }
  if (h.put !== 'variable') return null;
  const owner = remap.components.find((c) => c.source.applicationId === h.app);
  if (!owner) return null;
  const read = owner.variables.find((v) => v.name === h.variable);
  if (read?.state === 'ready') return null;
  return `It holds the value of ${h.variable} of "${owner.source.label}", which the copy does not have yet. Give it one.`;
}

export function clashesOf(
  components: PlannedComponent[],
  snapshot: StackSnapshot,
  destination: CopyDestination,
  world: DestinationWorld,
): string[] {
  const clashes = new Set<string>();
  const own = new Set<string>();
  const slugs = [
    ...components.map((c) => c.slug),
    ...snapshot.installs
      .filter((i) => !components.some((c) => c.source.name === i.name))
      .map((i) => instanceSlug(i.name, destination.code)),
  ];
  for (const slug of slugs) {
    if (world.slugs.has(slug)) clashes.add(`name ${slug}`);
  }
  for (const object of components.flatMap((c) => c.objects)) {
    const key = objectKey(object);
    if (world.objects.has(key) || own.has(key)) {
      clashes.add(`${object.kind} ${object.name}`);
    }
    own.add(key);
  }
  const hosts = new Set<string>();
  for (const { host, path } of components.flatMap((c) => c.addresses)) {
    if (!host) continue;
    const key = `${host.toLowerCase()}${path}`;
    if (world.addresses.has(key) || hosts.has(key)) {
      clashes.add(`address ${host}`);
    }
    hosts.add(key);
  }
  return [...clashes];
}

export function portRefusals(
  components: PlannedComponent[],
  destination: CopyDestination,
  world: DestinationWorld,
): CopyRefusal[] {
  return components.flatMap(({ source }) => {
    const { udpPorts } = source.configuration as {
      udpPorts?: AppUdpPort[] | null;
    };
    if (!udpPorts?.length) return [];
    const refuse = (reason: string) => [
      { component: source.label, field: 'UDP ports', reason },
    ];
    if (destination.kind === 'instance') {
      return refuse(
        'It answers on UDP ports of the servers, and a temporary instance cannot have any.',
      );
    }
    const clash = udpPortClash(udpPorts, world.udpPorts);
    return clash
      ? refuse(
          `UDP port ${clash.port} is already used on this cluster. Copy the stack to another cluster.`,
        )
      : [];
  });
}
