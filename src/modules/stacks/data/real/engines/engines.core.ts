import {
  DescribedApp,
  datastoreOf,
} from '../../../../data-capabilities/data-capabilities.core';
import { DATASTORES } from '../../../../data-capabilities/datastore-descriptors';
import type {
  SnapshotComponent,
  StackSnapshot,
} from '../../../core/stack-snapshot.core';
import { brokerOf } from '../../definitions/definitions.core';
import { StepPlan, holdsData } from '../../instance-data.core';
import { engineOf, familyOf } from '../../step-scripts.core';
import { CheckedBy, Held, anonymizedBy } from '../real-data.core';
import { CLICKHOUSE } from './clickhouse.core';
import { byScripts } from './copy-engine.core';
import type { EngineCopy } from './engine-copy';
import { FERRETDB } from './ferretdb.core';
import { GARAGE_COPY } from './garage.core';
import { KAFKA_COPY } from './kafka.core';
import { MEILISEARCH_COPY } from './meilisearch.core';
import { NATS_COPY } from './nats.core';
import { OPENBAO_COPY } from './openbao.core';
import { OPENSEARCH } from './opensearch.core';
import { REDIS_COPY } from './redis.core';
import { UNKNOWN_VOLUME_COPY, VOLUME_COPY } from './volume.core';

const ENGINES: Readonly<Record<string, EngineCopy>> = {
  redis: REDIS_COPY,
  valkey: REDIS_COPY,
  garage: GARAGE_COPY,
  meilisearch: MEILISEARCH_COPY,
  clickhouse: byScripts(CLICKHOUSE),
  opensearch: byScripts(OPENSEARCH),
  [DATASTORES.documentdb.key]: byScripts(FERRETDB),
  kafka: KAFKA_COPY,
  nats: NATS_COPY,
  openbao: OPENBAO_COPY,
  [DATASTORES.sqlite.key]: VOLUME_COPY,
  [DATASTORES.files.key]: VOLUME_COPY,
  [DATASTORES.unrecognised.key]: UNKNOWN_VOLUME_COPY,
};

export const copiesVolumes = (app: DescribedApp): boolean =>
  !!engineCopyOf(app)?.wholeVolumes;

/** Null for one that is copied with a dump, or not at all. */
export const engineCopyOf = (app: DescribedApp): EngineCopy | null =>
  ENGINES[datastoreOf(app)?.key ?? ''] ?? ENGINES[engineOf(app) ?? ''] ?? null;

const asApp = (c: SnapshotComponent) =>
  ({
    ...(c.configuration as unknown as DescribedApp),
    imageRef: c.image.ref,
  }) satisfies DescribedApp;

/** Whether its data is copied only with the original stopped. */
export const copiedOnlyStopped = (c: SnapshotComponent): boolean =>
  !!engineCopyOf(asApp(c))?.onlyStopped;

/** The parts of the stack whose data can be copied from the original, as their descriptors have it. */
export const copiedIn = (
  snapshot: Pick<StackSnapshot, 'components'>,
): SnapshotComponent[] =>
  snapshot.components.filter((c) => {
    const app = asApp(c);
    if (!holdsData(c) || !(familyOf(engineOf(app)) || engineCopyOf(app))) {
      return false;
    }
    // Its messages or secrets go into what was set up in the copy first.
    const held = heldBy(c);
    if (held && held !== 'approximate' && !brokerOf(c)) return false;
    const { live_clone } = datastoreOf(app)?.modes ?? {};
    const { implementation } = live_clone?.same_cluster ?? {};
    return implementation === 'complete' || copiedOnlyStopped(c);
  });

/** Whether what a backup of it holds can be loaded into a copy. */
export const loadsBackups = (c: SnapshotComponent): boolean => {
  const app = asApp(c);
  return !!familyOf(engineOf(app)) && !engineCopyOf(app);
};

/** Why it starts empty unless somebody asks for its data. */
export const emptyBecause = (c: SnapshotComponent): string | undefined =>
  engineCopyOf(asApp(c))?.emptyBecause;

/** What whoever asks for its data has to say that they know is in it. */
export const heldBy = (c: SnapshotComponent): Held | undefined =>
  engineCopyOf(asApp(c))?.holds;

/** Why its data stays behind whoever asks; null for one that is copied, or that nothing is known of. */
export function whyNeverCopied(c: SnapshotComponent): string | null {
  const { live_clone } = datastoreOf(asApp(c))?.modes ?? {};
  const { implementation, reason } = live_clone?.same_cluster ?? {};
  return implementation === 'none' ? reason : null;
}

export const engineNameOf = (c: SnapshotComponent): string =>
  engineOf(asApp(c)) ??
  (copiesVolumes(asApp(c)) ? datastoreOf(asApp(c)).key : '');

/** The steps declared as anonymizing each, but for those no step can work on, whatever it names. */
export function anonymizedIn(
  snapshot: Pick<StackSnapshot, 'components'>,
  plans: ReadonlyMap<string, StepPlan>,
  taken: SnapshotComponent[] = copiedIn(snapshot),
): Map<string, CheckedBy[]> {
  const found = anonymizedBy(snapshot, plans, taken);
  for (const c of snapshot.components) {
    const engine = engineCopyOf(asApp(c));
    if (engine && !engine.takesSteps) found.delete(c.applicationId);
  }
  return found;
}

/** Those of the ones that are copied that would come out as they are in the original. */
export function uncovered(
  snapshot: Pick<StackSnapshot, 'components'>,
  plans: ReadonlyMap<string, StepPlan>,
  taken: SnapshotComponent[] = copiedIn(snapshot),
): SnapshotComponent[] {
  const covered = anonymizedIn(snapshot, plans, taken);
  return taken.filter((c) => !covered.has(c.applicationId));
}

/** Those that keep their data in memory, where there is nothing to copy. */
export const inMemoryOnly = (
  snapshot: Pick<StackSnapshot, 'components'>,
): SnapshotComponent[] =>
  snapshot.components.filter(
    (c) => datastoreOf(asApp(c))?.key === 'memory-only',
  );
