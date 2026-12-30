import { ApplicationEntity } from '../../applications/entities/application.entity';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import type { CopyDestination } from '../core/copy-remap.core';
import { ChosenVersion, chooseVersions } from '../core/copy-versions.core';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../core/stack-snapshot.core';
import type { StackInstanceVersion } from '../entities/stack-instance.entity';
import type { CopyRows } from './copy-rows.service';
import { CannotGoOnError } from './executor-errors';

/** A copy whose rows are recorded, brought to the versions wanted of it. */
export interface CopyWork {
  kind: CopyDestination['kind'];
  snapshot: StackSnapshot;
  versions: StackInstanceVersion[];
  rows: CopyRows;
  /** The copy's address for each public one of the source, in lower case. */
  addresses?: Record<string, string>;
  /** When this attempt began. */
  since: Date;
  dataCheckedAt?: Date | null;
  /** Nothing has worked for so long that what is still starting is taken for stuck. */
  outOfTime?: boolean;
  /** Aborted as soon as something else is wanted, for what takes long. */
  stop?: AbortSignal;
  requestedBy: string | null;
  /** Makes the place it runs in, or brings it up to date. Once in a run, right before the first release. */
  beforeRelease: () => Promise<void>;
  /** Until everything runs again, nobody gets to it from outside. */
  closeAddresses?: () => Promise<void>;
  /** Throws once something else is wanted. */
  assertCurrent: () => Promise<void>;
  /** What is done to the data around each release. Only a temporary instance has it. */
  data?: CopyData;
}

export interface CopyData {
  /** Flui stopped it for a step, and it starts again whatever it ran. */
  paused(
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity,
  ): boolean;
  /** A step changed its data for the version it is released with. */
  changed(app: ApplicationEntity): boolean;
  /**
   * It has steps to run before an update, and all it misses was stopped for
   * them: what it needs starts again only after they are over.
   */
  preparesWithout(component: SnapshotComponent, missing: string[]): boolean;
  /** All of it runs and still nobody may be let in. */
  heldBack(): boolean;
  /** All of it runs on its data: what starts by itself may too, and what nothing needs any more goes. Null once it did. */
  over(): Promise<string | null>;
  /** False while something has still to happen before its release. */
  before(
    component: SnapshotComponent,
    app: ApplicationEntity,
    latest: InfrastructureOperationEntity | null,
  ): Promise<boolean>;
  /** It runs. False while something has still to happen before others count on it. */
  running(
    component: SnapshotComponent,
    app: ApplicationEntity,
  ): Promise<boolean>;
}

export interface CopyProgress {
  total: number;
  running: number;
  /** Being released now, or started and waiting for a server with room. */
  moving: number;
  /** Everything that does not run yet, what waits for others included. */
  waitingFor: string[];
  /** Released and not running: it may recover, but not for ever. */
  unwell: string[];
}

export function versionsOf({
  snapshot,
  versions,
}: CopyWork): Map<string, ChosenVersion> {
  const chosen = chooseVersions(snapshot, versions);
  const [refused] = chosen.refused;
  if (refused) throw new CannotGoOnError(refused.reason, refused.component);
  const unbuilt = chosen.versions.find((v) => !v.image);
  if (unbuilt) {
    throw new CannotGoOnError('Its version is not built.', unbuilt.component);
  }
  return new Map(chosen.versions.map((v) => [v.applicationId, v]));
}

/** Where each of them will answer: at the root of its host, when it is there. */
export function hostsAmong(
  parts: SnapshotComponent[],
  work: CopyWork,
): Record<string, string> {
  const hosts = parts.flatMap((part) => {
    const at = addressOf(part, work);
    return at ? [[rowOf(part, work).id, at.host]] : [];
  });
  return Object.fromEntries(hosts);
}

/** The one nearest to the root of its host. Null for what has none, or none yet. */
export function addressOf(
  { addresses }: SnapshotComponent,
  work: Pick<CopyWork, 'addresses'>,
): { host: string; path: string } | null {
  const [first] = [...addresses].sort((a, b) => a.path.length - b.path.length);
  const host = first && work.addresses?.[first.host.toLowerCase()];
  return host ? { host, path: first.path } : null;
}

export function rowOf(
  { name, label }: SnapshotComponent,
  { kind, rows }: CopyWork,
): ApplicationEntity {
  const called = kind === 'instance' ? name : label;
  const row = rows.applications.find((a) => a.componentName === called);
  if (!row) {
    throw new CannotGoOnError(
      'It was removed from this copy. Make another one to have it again.',
      label,
    );
  }
  return row;
}
