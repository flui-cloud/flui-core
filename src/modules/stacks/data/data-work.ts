import type { ChosenVersion } from '../core/copy-versions.core';
import type { SnapshotComponent } from '../core/stack-snapshot.core';
import type { CopyWork } from '../executor/copy-components.service';
import type { DataHolder, DataPlace } from './data-holder';
import type { DataWanted, InstanceData } from './instance-data.core';

/** One pass over the data of an instance or of a permanent copy, by the worker that holds it. */
export interface DataWork {
  held: DataHolder;
  instance: DataPlace;
  namespace: string;
  kubeconfig: string;
  work: CopyWork;
  versions: Map<string, ChosenVersion>;
  data: InstanceData;
  wanted: DataWanted;
  /** Writes `data`, or throws when somebody else holds it now. */
  save: () => Promise<void>;
  /** The keys of the original the steps of this component may read, once. */
  originals: (component: SnapshotComponent) => Promise<Record<string, string>>;
}

export const digestOf = (w: DataWork, component: SnapshotComponent): string =>
  w.versions.get(component.applicationId).image.digest;

export const named = (names: string[]): string =>
  names.map((n) => `"${n}"`).join(', ');
