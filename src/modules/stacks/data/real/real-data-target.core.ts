import { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { CarriedKey } from '../../core/copy-keys.core';
import type { ChosenVersion } from '../../core/copy-versions.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../core/stack-snapshot.core';
import type { StackInstanceDependencyChoice } from '../../entities/stack-instance.entity';
import { fromAway } from './data-choice.core';
import { AskedKey, DataChoice } from './real-data.core';

export interface RealDataAsk {
  /** What was typed to confirm it. */
  confirm?: string;
  withoutAnonymization?: boolean;
  uncheckedBackups?: boolean;
  dataKeys?: AskedKey[];
  /** What to copy and what to start empty. One left out is left to Flui. */
  databases?: DataChoice[];
  /** The minutes the original may be stopped for, as the plan said them. */
  stopOriginal?: number;
  /** The key the request came with. */
  keyId?: string;
}

/** Where the data goes, and what will run on it. */
export interface RealDataTarget {
  snapshot: StackSnapshot;
  versions: ChosenVersion[];
  projectId: string;
  clusterId: string;
  dependencyChoices?: StackInstanceDependencyChoice[] | null;
  /** A permanent copy: the network it runs in is that of its project, and stays open. */
  permanent?: true;
  /** Of one that is there already: its keys were settled when it was made. */
  made?: {
    applications: ApplicationEntity[];
    carries: CarriedKey[];
    /** False when nothing is in it, or what was copied into it is gone already. */
    hasData: boolean;
  };
}

export const wantedIn = (
  { snapshot, clusterId }: RealDataTarget,
  { databases }: RealDataAsk,
): DataChoice[] | undefined =>
  clusterId === snapshot.source.clusterId
    ? databases
    : fromAway(snapshot, databases);

export const isFor = (asked: CarriedKey) => (k: CarriedKey) =>
  k.component === asked.component && k.variable === asked.variable;

export const madeOf = (
  { name, label }: SnapshotComponent,
  applications: ApplicationEntity[] = [],
): ApplicationEntity | undefined =>
  applications.find((a) => [name, label].includes(a.componentName));

export const imageOf = (
  component: SnapshotComponent,
  { made }: RealDataTarget,
): string | null =>
  madeOf(component, made?.applications)?.imageRef ?? component.image.ref;

export const volumesOf = (
  component: SnapshotComponent,
  { made }: RealDataTarget,
): Array<{ size?: string }> =>
  madeOf(component, made?.applications)?.volumes ??
  (component.configuration as { volumes?: Array<{ size?: string }> }).volumes;
