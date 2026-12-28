import { AppUdpPort, udpPortClash } from '../../../common/net/public-udp';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { resourceName } from '../../applications/services/scheduled-job-mapping.util';
import type { StackInstanceDependencyChoice } from '../entities/stack-instance.entity';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import { ObjectName, objectKey, objectNames } from './copy-objects.core';
import { Hole, holesOf, textsIn } from './copy-text.core';
import type { CopyVariable, HeldBack } from './copy-variables.core';
import type { ChosenVersion } from './copy-versions.core';
import { dataKeysOf } from './data-keys.core';
import { instanceSlug } from './stack-instance-names.core';
import {
  CopyRefusal,
  SnapshotComponent,
  SnapshotShared,
  StackSnapshot,
  GATEWAY,
  hostOf,
  jobSetting,
  settingAt,
} from './stack-snapshot.core';

/** Where a copy goes. A permanent one may go right next to its source. */
export interface CopyDestination {
  kind: 'instance' | 'clone';
  /** Ends every name of the copy. */
  code: string;
  namespace: string;
  clusterId: string;
  projectId: string;
  dependencyChoices?: StackInstanceDependencyChoice[] | null;
  /** The copy's address for each public address of the source, once known. */
  addresses?: Record<string, string>;
}

/** What is there already, the source included when the copy goes next to it. */
export interface DestinationWorld {
  /** Slugs of applications and installs, of the whole installation. */
  slugs: ReadonlySet<string>;
  /** `objectKey` of what is in the space the copy goes to. */
  objects: ReadonlySet<string>;
  /** Public addresses of the whole installation, `host/path`. */
  addresses: ReadonlySet<string>;
  udpPorts: Array<{ slug: string; udpPorts?: AppUdpPort[] | null }>;
  /** Applications the choices for the shared dependencies point at. */
  chosen: SharedTarget[];
}

export type SharedTarget = NonNullable<SnapshotShared['application']>;

/** What a person says of a value that stays with the source. */
export type CopyAnswer =
  /** `adds`: what the commit itself declares, so the source need not know it. Never set by whoever asks. */
  | { use: 'value'; value: string; adds?: true }
  /** The very one of the source. */
  | { use: 'source' }
  /** The copy does without the variable. */
  | { use: 'nothing' };

/** By component, then by variable. */
export type CopyAnswers = Record<string, Record<string, CopyAnswer>>;

export type PlannedVariable = CopyVariable & {
  /** `pending` has no value yet; `dropped` is not in the copy. */
  state: 'ready' | 'pending' | 'dropped';
  answer?: CopyAnswer;
};

export interface PlannedComponent {
  source: SnapshotComponent;
  slug: string;
  /** Its display name. A deploy finds an application by it, so a permanent copy has its own. */
  title: string;
  version: ChosenVersion | null;
  objects: ObjectName[];
  variables: PlannedVariable[];
  jobs: Array<{ name: string; resourceName: string }>;
  /** `host` is null until the copy's address is known. */
  addresses: Array<{ from: string; host: string | null; path: string }>;
}

export interface PlannedShared {
  name: string;
  application: SharedTarget | null;
  address: string | null;
}

export interface NeededValue {
  component: string;
  variable: string;
  why: HeldBack;
}

/** An address outside the stack that nobody has said yet the copy may use. */
export interface ToConfirm {
  component: string;
  /** `variable PARTNER_URL`, `start command`: what is not a variable is answered by this. */
  field: string;
  variable: string | null;
  /**
   * The copy cannot be made without an answer. A variable is left out instead,
   * and a scheduled job is copied switched off.
   */
  required: boolean;
}

export interface CopyRemap {
  destination: CopyDestination;
  components: PlannedComponent[];
  installs: Array<{
    id: string;
    name: string;
    label: string;
    slug: string;
    title: string;
  }>;
  shared: PlannedShared[];
  /** Drawn by Flui for this copy only. */
  generated: Array<{ component: string; variable: string }>;
  /** Only a person can give these; until then the copy is without them. */
  needed: NeededValue[];
  toConfirm: ToConfirm[];
  /** Taken from the source word for word, for whoever knows better than the rules. */
  copiedAsIs: Array<{ component: string; variable: string }>;
  /** Filled in as soon as the copy has the address they hold. */
  afterAddress: Array<{ component: string; variable: string }>;
  notes: string[];
  refused: CopyRefusal[];
  /** Names already taken: another code gives others. */
  clashes: string[];
  /** A key of the source goes into the copy, which then may not reach the internet. */
  carriesSourceKeys: boolean;
}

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

function sharedFor(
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
    // What stays behind on another cluster can be stood in for, as what the stack asks about.
    const away =
      !!d.application && d.application.clusterId !== destination.clusterId;
    const asks = d.onCopy === SharedDependencyOnCopy.ASK || (away && !!choice);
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

const LONGEST_TITLE = 255;

const byName = <T extends { component: string }>(a: T, b: T) =>
  a.component.localeCompare(b.component);

/**
 * From what a stack is to what its copy will be, name by name. It decides and
 * reads nothing else: no secret goes in and none comes out.
 */
export function remapStack(
  snapshot: StackSnapshot,
  destination: CopyDestination,
  versions: ChosenVersion[],
  world: DestinationWorld,
  answers: CopyAnswers = {},
): CopyRemap {
  const { code } = destination;
  const refused: CopyRefusal[] = [...snapshot.refused];
  const notes: string[] = [];
  const sharing = sharedFor(snapshot, destination, world.chosen);
  refused.push(...sharing.refused);

  // Two applications of one repository, branch and name are one to a deploy.
  const titled = (title: string) =>
    destination.kind === 'clone'
      ? `${title.slice(0, LONGEST_TITLE - code.length - 1)}-${code}`
      : title;

  const components = snapshot.components.map((source): PlannedComponent => {
    const slug = instanceSlug(source.name, code);
    const jobs = source.jobs.map(({ name }) => ({
      name,
      resourceName: resourceName({ slug } as ApplicationEntity, name),
    }));
    const { volumes, workloadKind } = source.configuration as Pick<
      ApplicationEntity,
      'volumes' | 'workloadKind'
    >;
    return {
      source,
      slug,
      title: titled(source.title),
      version:
        versions.find((v) => v.applicationId === source.applicationId) ?? null,
      objects: objectNames(
        { slug, workloadKind, volumes, pooled: !!source.pooler },
        jobs.map((j) => j.resourceName),
      ),
      variables: [],
      jobs,
      addresses: source.addresses.map(({ host, path }) => ({
        from: host,
        host: destination.addresses?.[host.toLowerCase()] ?? null,
        path,
      })),
    };
  });
  const remap: CopyRemap = {
    destination,
    components,
    installs: snapshot.installs.map(({ id, name, label, title }) => ({
      id,
      name,
      label,
      title: titled(title),
      slug: instanceSlug(name, code),
    })),
    shared: sharing.shared,
    generated: [],
    needed: [],
    toConfirm: [],
    copiedAsIs: [],
    afterAddress: [],
    notes,
    refused,
    clashes: clashesOf(components, snapshot, destination, world),
    carriesSourceKeys: false,
  };
  planVariables(snapshot, remap, answers);
  planOutside(remap, answers);
  refuseUnresolved(snapshot, remap);
  refused.push(...portRefusals(components, destination, world));
  describe(snapshot, remap);
  for (const list of [
    remap.generated,
    remap.needed,
    remap.toConfirm,
    remap.copiedAsIs,
  ]) {
    (list as Array<{ component: string }>).sort(byName);
  }
  return remap;
}

function answerFor(
  answers: CopyAnswers,
  component: SnapshotComponent,
  variable: string,
): CopyAnswer | undefined {
  for (const name of [component.label, component.name]) {
    const own = new Map(Object.entries(answers)).get(name) ?? {};
    const answer = new Map(Object.entries(own)).get(variable);
    if (answer) return answer;
  }
  return undefined;
}

const HAS_ITS_OWN =
  'The copy has a value of its own for it, so it cannot take the one of the original. Give it a value or leave it out.';

/** Why the value of the source cannot be taken along; null when it can. */
function cannotCarry(v: CopyVariable, isDataKey: boolean): string | null {
  // Drawn anew, it could not read data that is copied.
  if (v.draws && isDataKey) return null;
  if (!v.original)
    return v.asIs && typeof v.text === 'string' ? null : HAS_ITS_OWN;
  const { why, shut } = v.original;
  if (why === 'waiting') {
    return 'It has no value in the original either. Give it one or leave it out.';
  }
  if (why === 'shared') {
    return 'It is read from a service the stack shares, whose passwords are not given to copies. Give it a value or leave it out.';
  }
  if (shut === 'elsewhere') {
    return 'The original reads it from a secret that Flui does not keep, so its value cannot be taken along. Give it a value or leave it out.';
  }
  return shut === 'sealed'
    ? 'Its value in the original can no longer be read. Give it a value or leave it out.'
    : null;
}

/** Commands and files are copied whole, so an address outside is either confirmed or in the way. */
function planOutside(remap: CopyRemap, answers: CopyAnswers): void {
  for (const { source } of remap.components) {
    const jobs = new Set(source.jobs.map((j) => jobSetting(j.name)));
    for (const field of source.outside) {
      const answer = answerFor(answers, source, field);
      if (answer?.use === 'source') continue;
      if (answer) {
        remap.refused.push({
          component: source.label,
          field,
          reason:
            'It can only be kept as it is. Change it in the original first, or in the copy afterwards.',
        });
        continue;
      }
      remap.toConfirm.push({
        component: source.label,
        field,
        variable: null,
        required: !jobs.has(field),
      });
    }
  }
}

function planVariables(
  snapshot: StackSnapshot,
  remap: CopyRemap,
  answers: CopyAnswers,
): void {
  const labelOf = (app: string) =>
    snapshot.names.apps.find((a) => a.id === app)?.label ?? 'something';
  const dataKeys = dataKeysOf(snapshot);
  const isDataKey = (app: string, { name }: CopyVariable): boolean =>
    dataKeys.some((k) => k.applicationId === app && k.variable === name);
  const states = new Map<CopyVariable, PlannedVariable>();
  const find = (app: string, name: string) => {
    const component = remap.components.find(
      (c) => c.source.applicationId === app,
    );
    const variable = component?.source.variables.find((v) => v.name === name);
    return variable && { component, variable };
  };
  const ready = (app: string, name: string): boolean => {
    const found = find(app, name);
    return (
      !!found && planned(found.component, found.variable).state === 'ready'
    );
  };

  const planned = (
    component: PlannedComponent,
    variable: CopyVariable,
  ): PlannedVariable => {
    const before = states.get(variable);
    if (before) return before;
    // Seen again on the way to itself, it has no value.
    states.set(variable, { ...variable, state: 'pending' });
    const result = decide(component, variable);
    states.set(variable, result);
    return result;
  };
  const decide = (
    component: PlannedComponent,
    v: CopyVariable,
  ): PlannedVariable => {
    const { source } = component;
    const where = { component: source.label, variable: v.name };
    const answer = answerFor(answers, source, v.name);
    if (answer?.use === 'value') {
      return { ...v, state: 'ready', answer };
    }
    if (answer?.use === 'nothing') return { ...v, state: 'dropped', answer };
    const refusal =
      answer && cannotCarry(v, isDataKey(source.applicationId, v));
    if (refusal) {
      remap.refused.push({
        component: source.label,
        field: `variable ${v.name}`,
        reason: refusal,
      });
      return { ...v, state: 'pending' };
    }
    if (v.draws && answer) {
      remap.carriesSourceKeys = true;
      return { ...v, state: 'ready', answer };
    }
    if (v.draws) {
      const of = 'of' in v.draws ? v.draws.of : null;
      if (of && !ready(source.applicationId, of)) {
        return { ...v, state: 'pending' };
      }
      remap.generated.push(where);
      return { ...v, state: 'ready' };
    }
    if (v.linked) {
      const target = find(v.linked.app, v.linked.key);
      if (target && !ready(v.linked.app, v.linked.key)) {
        return { ...v, state: 'pending' };
      }
      return { ...v, state: 'ready' };
    }
    if (v.original) {
      const { why } = v.original;
      if (answer) {
        if (why !== 'address') remap.carriesSourceKeys = true;
        return { ...v, state: 'ready', answer };
      }
      if (why === 'address') {
        remap.toConfirm.push({
          ...where,
          field: `variable ${v.name}`,
          required: false,
        });
      } else remap.needed.push({ ...where, why });
      return { ...v, state: 'pending' };
    }
    if (v.asIs && !answer) remap.copiedAsIs.push(where);
    const holes = holesOf(v.text ?? '');
    if (holes.some((h) => h.put === 'address' && !nameFor(remap, h))) {
      remap.afterAddress.push(where);
      return { ...v, state: 'pending' };
    }
    const complete = holes.every((h) =>
      h.put === 'variable' ? ready(h.app, h.variable) : !!nameFor(remap, h),
    );
    return { ...v, state: complete ? 'ready' : 'pending' };
  };

  for (const component of remap.components) {
    const { source } = component;
    component.variables = source.variables.map((v) => planned(component, v));
    const asked = Object.keys({
      ...answers[source.name],
      ...answers[source.label],
    });
    for (const name of asked) {
      if (source.variables.some((v) => v.name === name)) continue;
      if (source.outside.includes(name)) continue;
      const answer = answerFor(answers, source, name);
      if (answer.use === 'value' && answer.adds) {
        component.variables.push({
          name,
          secret: false,
          text: '',
          state: 'ready',
          answer,
        });
        continue;
      }
      remap.refused.push({
        component: source.label,
        field: `variable ${name}`,
        reason: 'The component has nothing with this name to answer for.',
      });
    }
    for (const v of component.variables) {
      if (v.linked && !find(v.linked.app, v.linked.key)) {
        const kept = remap.components.some(
          (c) => c.source.applicationId === v.linked.app,
        );
        // A block writes some of its secrets itself, without a variable.
        if (kept) continue;
        remap.refused.push(
          missing(source, `variable ${v.name}`, labelOf(v.linked.app)),
        );
      }
    }
  }
}

const missing = (
  source: SnapshotComponent,
  field: string,
  name: string,
): CopyRefusal => ({
  component: source.label,
  field,
  reason: `It uses "${name}", which cannot be copied.`,
});

/** A name or secret a component is built around has to be there, or the component would start without it. */
function refuseUnresolved(snapshot: StackSnapshot, remap: CopyRemap): void {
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
    for (const v of variables) {
      if (v.text && v.state !== 'dropped' && !v.answer) {
        uncopied(`variable ${v.name}`, holesOf(v.text));
      }
    }
    const texts = [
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
    for (const { field, text } of texts) {
      const holes = holesOf(text);
      uncopied(field, holes);
      for (const h of holes) {
        if (h.put === 'address' && !nameFor(remap, h)) {
          refuse({
            component: source.label,
            field,
            reason:
              'It holds a public address of the original stack, and the copy has none to put there yet.',
          });
        }
        if (h.put !== 'variable' || !known.has(h.app)) continue;
        const owner = remap.components.find(
          (c) => c.source.applicationId === h.app,
        );
        const read = owner.variables.find((v) => v.name === h.variable);
        if (read?.state === 'ready') continue;
        refuse({
          component: source.label,
          field,
          reason: `It holds the value of ${h.variable} of "${owner.source.label}", which the copy does not have yet. Give it one.`,
        });
      }
    }
  }
}

function clashesOf(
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

function portRefusals(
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

const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ');

/** What a person would otherwise find out later. */
function describe(snapshot: StackSnapshot, remap: CopyRemap): void {
  const { notes, components, destination } = remap;
  for (const { source } of components) {
    const { label, jobs } = source;
    if (source.highlyAvailable) {
      notes.push(
        `"${label}" is highly available in the original. The copy starts as a single database.`,
      );
    }
    if (source.scaledOnQueue) {
      notes.push(
        `"${label}" adds copies of itself as its queue grows. In the copy it runs a fixed number of them until it is connected to a queue.`,
      );
    }
    if (jobs.length) {
      notes.push(
        `The scheduled jobs of "${label}" are copied switched off: ${jobs.map((j) => j.name).join(', ')}. Turn them on one by one.`,
      );
    }
  }
  const built = components.filter(({ source }) => isBuilt(source));
  if (destination.kind === 'clone' && built.length) {
    notes.push(
      `A push does not release ${quoted(built.map((c) => c.source.label))} in the copy, even where it does in the original. Turn automatic releases on for the copy if it should follow its branch, or release it yourself under its own name: flui deploy --name "${built[0].title}".`,
    );
  }
  for (const { name } of remap.shared.filter((s) => isTogether(snapshot, s))) {
    notes.push(
      `The copy uses "${name}" together with the original: the same data, topics, queues and consumer groups. It can change that data and take messages meant for the original.`,
    );
  }
  if (components.some((c) => holdsData(c.source))) {
    notes.push(
      'Backups are not copied: the copy has no backup schedule, no backup before each release and no rule for how long backups are kept. Set them up on the copy if it needs them.',
    );
  }
  const taken = components.flatMap(({ source, variables }) =>
    variables.flatMap((v) =>
      v.answer?.use === 'source' ? [`${v.name} of "${source.label}"`] : [],
    ),
  );
  if (taken.length) {
    notes.push(
      `Taken from the original with the value it has when the copy is made, not the one it has now: ${taken.join(', ')}.`,
    );
  }
  if (remap.carriesSourceKeys && destination.kind === 'instance') {
    notes.push(
      'The copy is given keys of the original, so it can only be made with its network closed.',
    );
  }
}

const isBuilt = ({ configuration }: SnapshotComponent): boolean =>
  (configuration as { sourceType?: string }).sourceType ===
  ApplicationSourceType.GIT_BUILD;

const holdsData = ({ configuration }: SnapshotComponent): boolean =>
  !!(configuration as { volumes?: unknown[] }).volumes?.length;

/** False for one chosen in the place of what the original uses. */
function isTogether(snapshot: StackSnapshot, used: PlannedShared): boolean {
  const declared = snapshot.shared.find((d) => d.name === used.name);
  return used.application
    ? used.application.id === declared.application?.id
    : used.address === declared.address;
}
