import {
  ServiceRef,
  serviceRefValue,
} from '../../applications/utils/manifest-env.util';
import {
  SharedDependencyOnCopy,
  StackSharedDependency,
} from '../entities/stack.entity';
import type { StackInstanceDependencyChoice } from '../entities/stack-instance.entity';
import {
  instanceDependencyRefusal,
  instanceMissingComponent,
} from '../stack-errors';
import {
  InstancePlace,
  instanceSlug,
  partOf,
} from './stack-instance-names.core';

const SECRET_SUFFIX = '-secret';

interface ReferencedApp {
  id: string;
  slug: string;
  port?: number | null;
  componentName?: string | null;
}

export interface SharedApp extends ReferencedApp {
  k8sNamespace: string;
  clusterId: string;
  stackInstanceId?: string | null;
}

/** All a name written inside an instance can mean. */
export interface InstanceSurroundings {
  instance: {
    id: string;
    code: string;
    namespace: string;
    clusterId: string;
    dependencyChoices?: StackInstanceDependencyChoice[] | null;
  };
  /** What the instance has already. */
  running: ReferencedApp[];
  /** The permanent applications the instance is a copy of. */
  source: ReferencedApp[];
  /** Databases and services a permanent application brought up for itself. */
  attached: Array<{
    applicationId: string;
    name: string;
    bbApplicationId?: string | null;
  }>;
  shared: StackSharedDependency[];
  /** Live applications the shared dependencies and the choices point at. */
  sharedApps: SharedApp[];
}

type Meaning =
  | { kind: 'component'; name: string }
  | { kind: 'shared'; dependency: StackSharedDependency };

/** What a permanent application is called inside an instance of its stack; null when it is not in it. */
export function componentFor(
  world: InstanceSurroundings,
  applicationId: string,
): string | null {
  const app = world.source.find((a) => a.id === applicationId);
  if (!app) return null;
  const service = world.attached.find((s) => s.bbApplicationId === app.id);
  const owner =
    service && world.source.find((a) => a.id === service.applicationId);
  return owner
    ? partOf(
        {
          stackInstanceId: world.instance.id,
          componentName: owner.componentName,
        },
        service.name,
      ).componentName
    : app.componentName;
}

/**
 * Names of the instance first, then what the stack says it shares, then the
 * slugs of the permanent applications: a flui.yaml written before the stack
 * existed names those, and means the copy of each.
 */
function meaningOf(
  world: InstanceSurroundings,
  ref: string,
  by: InstancePlace,
): Meaning {
  const named = world.source.find((a) => a.componentName === ref);
  if (named) return component(componentFor(world, named.id)!);
  if (
    ref === by.componentName ||
    world.running.some((a) => a.componentName === ref)
  ) {
    return component(ref);
  }
  const shared = world.shared.find((d) => d.name === ref);
  if (shared) return { kind: 'shared', dependency: shared };

  const bySlug = world.source.find((a) => a.slug === ref);
  if (bySlug) return component(componentFor(world, bySlug.id)!);
  const sharedApp = world.sharedApps.find((a) => a.slug === ref);
  const pointing =
    sharedApp && world.shared.find((d) => d.applicationId === sharedApp.id);
  if (pointing) return { kind: 'shared', dependency: pointing };
  throw instanceMissingComponent(by.componentName, ref);
}

const component = (name: string): Meaning => ({ kind: 'component', name });

/**
 * A component still to be made has its address already: its slug follows from
 * its name, so components can be made in any order and point at each other.
 */
function targetOf(world: InstanceSurroundings, name: string) {
  const { instance } = world;
  const running = world.running.find((a) => a.componentName === name);
  const original = world.source.find((a) => componentFor(world, a.id) === name);
  return {
    slug: running?.slug ?? instanceSlug(name, instance.code),
    namespace: instance.namespace,
    port: running ? running.port : original?.port,
  };
}

/** The value of a variable whose `valueFrom.service` was written in a flui.yaml. */
export function serviceValueInInstance(
  world: InstanceSurroundings,
  ref: ServiceRef,
  by: InstancePlace,
): string {
  const meaning = meaningOf(world, ref.service, by);
  return meaning.kind === 'component'
    ? serviceRefValue(targetOf(world, meaning.name), ref.key)
    : sharedValue(world, meaning.dependency, ref.key);
}

/** The Secret a `valueFrom.secretRef` reads, moved to the copy of the application it names. */
export function secretNameInInstance(
  world: InstanceSurroundings,
  secretName: string,
  by: InstancePlace,
): string {
  if (!secretName.endsWith(SECRET_SUFFIX)) return secretName;
  const ref = secretName.slice(0, -SECRET_SUFFIX.length);
  if (world.running.some((a) => a.slug === ref)) return secretName;
  const meaning = meaningOf(world, ref, by);
  if (meaning.kind === 'component') {
    return `${targetOf(world, meaning.name).slug}${SECRET_SUFFIX}`;
  }
  throw instanceDependencyRefusal(
    `"${by.componentName}" reads a secret of "${meaning.dependency.name}", which this stack shares. A temporary instance is given its address, never its passwords: set the variable for the instance instead.`,
  );
}

/** The one a shared dependency stands for in this instance; undefined while the stack still asks. */
function usedFor(
  { instance }: InstanceSurroundings,
  dependency: StackSharedDependency,
): StackInstanceDependencyChoice | undefined {
  return dependency.onCopy === SharedDependencyOnCopy.ASK
    ? instance.dependencyChoices?.find((c) => c.name === dependency.name)
    : dependency;
}

/** Everything outside the instance that the stack, or who made the instance, lets it use. */
export function sharedApplicationIds(world: InstanceSurroundings): Set<string> {
  return new Set(
    world.shared
      .map((d) => usedFor(world, d)?.applicationId)
      .filter((id): id is string => !!id),
  );
}

function sharedValue(
  world: InstanceSurroundings,
  dependency: StackSharedDependency,
  key: ServiceRef['key'],
): string {
  const { name } = dependency;
  const used = usedFor(world, dependency);
  if (!used) {
    throw instanceDependencyRefusal(
      `Say what "${name}" is for this temporary instance: the stack asks for it on every copy.`,
    );
  }
  if (!used.applicationId) return addressValue(name, used.address, key);

  const app = world.sharedApps.find((a) => a.id === used.applicationId);
  if (!app || app.stackInstanceId) {
    throw instanceDependencyRefusal(
      `"${name}", which this stack shares, no longer exists. Change the shared dependencies of the stack.`,
    );
  }
  if (app.clusterId !== world.instance.clusterId) {
    throw instanceDependencyRefusal(
      `"${name}", which this stack shares, runs on another cluster and cannot be reached from this temporary instance.`,
    );
  }
  return serviceRefValue(
    { slug: app.slug, namespace: app.k8sNamespace, port: app.port },
    key,
  );
}

const DEFAULT_PORTS: Record<string, string> = {
  'http:': '80',
  'https:': '443',
};

function addressValue(
  name: string,
  address: string | undefined,
  key: ServiceRef['key'],
): string {
  const written = address?.trim() ?? '';
  const hasScheme = written.includes('://');
  let url: URL;
  try {
    url = new URL(hasScheme ? written : `http://${written}`);
  } catch {
    throw instanceDependencyRefusal(
      `The address of "${name}", which this stack shares, cannot be read.`,
    );
  }
  if (key === 'url') return hasScheme ? written : `http://${written}`;
  if (key === 'host') return url.hostname;
  const port = url.port || (hasScheme ? DEFAULT_PORTS[url.protocol] : '');
  if (port) return port;
  throw instanceDependencyRefusal(
    `The address of "${name}", which this stack shares, does not say its port.`,
  );
}
