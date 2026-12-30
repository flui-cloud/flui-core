import { createHash, randomInt } from 'node:crypto';
import { toComponentName } from './stack-components.core';

const INSTANCE_NAMESPACE_PREFIX = 'i-';
const CODE_LENGTH = 6;
/** Kubernetes adds eleven characters to a workload's name inside a label of 63. */
const SLUG_MAX = 52;
const COMPONENT_NAME_COLUMN = 100;

/**
 * Where a new application goes inside an instance. Always handed over by the
 * code that works on the instance, never read from a request body.
 */
export interface InstancePlace {
  stackInstanceId: string;
  componentName: string;
}

/** Where an install goes as a component of a permanent stack. */
export interface StackPlace {
  stackId: string;
  componentName: string;
}

/** Told apart by a digest when it has to be cut, so two long names stay two. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 6);
  return `${text.slice(0, max - 7).replace(/(?<!-)-+$/, '')}-${digest}`;
}

export function newInstanceCode(): string {
  return randomInt(36 ** CODE_LENGTH)
    .toString(36)
    .padStart(CODE_LENGTH, '0');
}

/** Outside the `p-` names, so it can never be the space of a project. */
export function instanceNamespace(stackSlug: string, code: string): string {
  return `${INSTANCE_NAMESPACE_PREFIX}${shorten(stackSlug, 50)}-${code}`;
}

export function isInstanceNamespace(namespace: string): boolean {
  return namespace.startsWith(INSTANCE_NAMESPACE_PREFIX);
}

/** The same component of the same instance always gets the same slug. */
export function instanceSlug(componentName: string, code: string): string {
  return `${shorten(componentName, SLUG_MAX - code.length - 1)}-${code}`;
}

/** What comes with a component, a database of its own or a part of an install, named after it. */
export function partOf(place: InstancePlace, part: string): InstancePlace {
  return {
    stackInstanceId: place.stackInstanceId,
    componentName: shorten(
      `${place.componentName}-${toComponentName(part)}`,
      COMPONENT_NAME_COLUMN,
    ),
  };
}

/** The place of an application or install already in an instance; undefined in a permanent space. */
export function placeOf(
  member:
    | { stackInstanceId?: string | null; componentName?: string | null }
    | null
    | undefined,
): InstancePlace | undefined {
  return member?.stackInstanceId
    ? {
        stackInstanceId: member.stackInstanceId,
        componentName: member.componentName!,
      }
    : undefined;
}

/** Whether two things live in the same space: the same instance, or both outside every one. */
export function sameSpace(
  a: { stackInstanceId?: string | null } | null | undefined,
  b: { stackInstanceId?: string | null } | null | undefined,
): boolean {
  return (a?.stackInstanceId ?? null) === (b?.stackInstanceId ?? null);
}
