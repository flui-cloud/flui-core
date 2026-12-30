import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { InitStep } from '../../applications/utils/application-init.util';
import { holesIn } from '../core/copy-remap.core';
import { needsOf } from '../core/copy-settle.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';

export const holdsData = (c: SnapshotComponent): boolean =>
  !!(c.configuration as { volumes?: unknown[] }).volumes?.length;

/** Those of this copy with data the component reads or writes, itself included. */
export function dataOf(
  component: SnapshotComponent,
  { components }: Pick<StackSnapshot, 'components'>,
): SnapshotComponent[] {
  const needs = new Set(needsOf({ source: component }));
  return components.filter(
    (c) => holdsData(c) && (c === component || needs.has(c.applicationId)),
  );
}

/** Its own volume, one of something it reads, or a dependency the stack shares, which is real. */
export const usesData = (
  component: SnapshotComponent,
  snapshot: Pick<StackSnapshot, 'components'>,
): boolean =>
  dataOf(component, snapshot).length > 0 || sharedBy(component).length > 0;

export const sharedBy = (component: SnapshotComponent): string[] => [
  ...new Set(
    holesIn(component).flatMap((h) =>
      h.put === 'shared' ? [h.dependency] : [],
    ),
  ),
];

/** The ports the component asks of a dependency the stack shares. */
export const portsAskedOf = (
  dependency: string,
  component: SnapshotComponent,
): number[] =>
  holesIn(component).flatMap((h) =>
    h.put === 'shared' && h.dependency === dependency && h.port
      ? [Number(h.port)]
      : [],
  );

/**
 * What a step of a new copy is for, when some of its data is copied and some
 * starts empty: the database it names, and without one all that its component
 * reads.
 */
export function occasionIn(
  step: InitStep,
  component: SnapshotComponent,
  snapshot: Pick<StackSnapshot, 'components'>,
  isCopied: (c: SnapshotComponent) => boolean,
): 'empty' | 'restored' {
  const worksOn = workedOnBy(step, component, snapshot);
  return worksOn.length && !worksOn.some(isCopied) ? 'empty' : 'restored';
}

/**
 * Why a command among these steps cannot run at all: before its application
 * starts, nothing but the application itself makes the volume it would need.
 */
export function whyNoCommand(
  app: Pick<ApplicationEntity, 'workloadKind' | 'volumes'>,
  steps: readonly InitStep[],
): string | null {
  const command = steps.find((s) => s.run);
  const isOnItsOwn = app.workloadKind === 'StatefulSet' && app.volumes?.length;
  return command && isOnItsOwn
    ? `The step "${command.name}" is a command, and a command cannot be run on the volume of this component before it starts. Use \`sql\` or \`load\`.`
    : null;
}

/** The data of the stack a step is taken to work on. */
export function workedOnBy(
  { sql, load, verify }: InitStep,
  component: SnapshotComponent,
  snapshot: Pick<StackSnapshot, 'components'>,
): SnapshotComponent[] {
  const service = (sql ?? load ?? verify)?.service;
  const called = service && databaseCalled(service, component, snapshot);
  if (called && holdsData(called)) return [called];
  return sql || load ? [] : dataOf(component, snapshot);
}

/** The database a step names: a service of its component, or another part of the stack. */
export function databaseCalled(
  service: string,
  component: SnapshotComponent,
  { components }: Pick<StackSnapshot, 'components'>,
): SnapshotComponent | undefined {
  return (
    components.find(
      (c) =>
        c.attachedTo?.applicationId === component.applicationId &&
        c.attachedTo.service === service,
    ) ?? components.find((c) => c.label === service || c.name === service)
  );
}

/** Whether `from` waits, directly or not, for `to`. */
export function reaches(
  from: SnapshotComponent,
  to: SnapshotComponent,
  { components }: Pick<StackSnapshot, 'components'>,
): boolean {
  const seen = new Set<string>();
  const visit = (component: SnapshotComponent): boolean =>
    needsOf({ source: component }).some((id) => {
      if (id === to.applicationId) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const next = components.find((c) => c.applicationId === id);
      return !!next && visit(next);
    });
  return visit(from);
}
