import type {
  InitOccasion,
  InitStep,
} from '../../applications/utils/application-init.util';
import { inOrder } from '../core/copy-settle.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import { CopyWork, rowOf } from '../executor/copy-components.service';
import { DataWork, digestOf } from './data-work';
import {
  dataOf,
  databaseCalled,
  occasionIn,
  reaches,
} from './instance-data.core';
import { engineOf, isStore } from './step-scripts.core';

/** Others still have steps to run on the same data, so this one would meet it half prepared. */
export function comesAfter(w: DataWork, component: SnapshotComponent): boolean {
  const { snapshot } = w.work;
  const own = databasesOf(w, component);
  // The order they are released in: what one needs is prepared before it.
  const ordered = inOrder({
    components: snapshot.components.map((source) => ({ source })),
  }).map((c) => c.source);
  const at = ordered.indexOf(component);
  const waits = toRun(w, component).length > 0;
  const stopped = rowOf(component, w.work).id in w.data.paused;
  // What it stopped for its update stays so, even what it needs to run.
  const holds = (other: SnapshotComponent) =>
    !reaches(other, component, snapshot) ||
    (!waits && stopped && !!w.data.applied[rowOf(other, w.work).id]);
  return ordered.some(
    (other, i) =>
      other !== component &&
      toRun(w, other).length > 0 &&
      (!waits || i < at) &&
      holds(other) &&
      // Whoever holds the data has to run for the steps on it to.
      databasesOf(w, other).some((d) => d !== component && own.includes(d)),
  );
}

/** The steps its next release has to wait for. */
export function toRun(w: DataWork, component: SnapshotComponent): InitStep[] {
  const app = rowOf(component, w.work);
  const digest = digestOf(w, component);
  const plan = w.data.plans[app.id];
  if (w.data.applied[app.id] === digest || plan?.digest !== digest) return [];
  return plan.steps.filter((s) => s.on.includes(occasionOf(w, component, s)));
}

/** What a step is run for. Data that was prepared once is only ever updated. */
export function occasionOf(
  { data, work }: DataWork,
  component: SnapshotComponent,
  step: InitStep,
): InitOccasion {
  const { real, started } = data;
  if (data.applied[rowOf(component, work).id]) return 'update';
  if (started !== 'restored' || !real) return started;
  return occasionIn(step, component, work.snapshot, (c) =>
    real.databases.includes(rowOf(c, work).id),
  );
}

/** The data of the instance its steps may change: what it reads, and what they name. */
export function databasesOf(
  w: DataWork,
  component: SnapshotComponent,
): SnapshotComponent[] {
  const { snapshot } = w.work;
  const called = toRun(w, component).flatMap((step) =>
    namedBy(step, component, snapshot),
  );
  return [...new Set([...dataOf(component, snapshot), ...called])];
}

export function usersOf(
  { work }: DataWork,
  databases: SnapshotComponent[],
): SnapshotComponent[] {
  return work.snapshot.components.filter((c) =>
    databases.includes(c)
      ? // A database on its own goes on serving the step.
        dataOf(c, work.snapshot).length > 1 || !isDatabase(c, work)
      : dataOf(c, work.snapshot).some((d) => databases.includes(d)),
  );
}

/** The databases a step names, whatever it does there. */
const namedBy = (
  { sql, load, verify }: InitStep,
  component: SnapshotComponent,
  snapshot: StackSnapshot,
): SnapshotComponent[] =>
  [sql?.service, load?.service, verify?.service].flatMap(
    (s) => (s && databaseCalled(s, component, snapshot)) || [],
  );

export const isDatastore = ({ work }: DataWork, component: SnapshotComponent) =>
  isStore(rowOf(component, work));

const isDatabase = (component: SnapshotComponent, work: CopyWork): boolean =>
  !!engineOf(rowOf(component, work));
