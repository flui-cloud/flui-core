import {
  detectEngineFromImage,
  imageNameOf,
  DB_ENGINE_LABEL,
} from '../database-console/engine/engine-profile';
import { SHIPPER_CONTAINER } from '../backups/services/mariadb-pitr.util';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { CatalogDbEngine } from '../catalog/interfaces/catalog-manifest.interface';
import { databaseHaServes } from '../postgres-ha/postgres-ha.types';
import { COMPONENT_DATA_FACTS, componentFactsKey } from './component-facts';
import {
  DATASTORES,
  DatastoreName,
  modesOfUnknownVersion,
  RESTORES_INTO,
} from './datastore-descriptors';
import { LIVE_PROOFS } from './live-proofs';
import {
  DATA_MODES,
  DATA_REACHES,
  DATA_STATES,
  DataLimit,
  DataMode,
  DataReach,
  DataState,
  DataStoreDescriptor,
  LiveProof,
  ModeSpec,
} from './data-capabilities.types';

export type DescribedApp = Pick<
  ApplicationEntity,
  | 'id'
  | 'name'
  | 'imageRef'
  | 'labels'
  | 'volumes'
  | 'configFiles'
  | 'companions'
  | 'databaseHa'
>;

export interface DataCapability {
  mode: DataMode;
  reach: DataReach;
  state: DataState;
  limit: DataLimit | null;
  method: string | null;
  reason: string | null;
  sourceImpact: string | null;
  requirements: string[];
  proof: Pick<LiveProof, 'testedAt' | 'release' | 'note'> | null;
}

export interface ComponentDataCapabilities {
  applicationId: string;
  name: string;
  datastore: string | null;
  label: string | null;
  version: string | null;
  holdsData: boolean;
  /** Set when the answers are not about the version installed. */
  notice: string | null;
  /** Empty when the component stores nothing Flui knows of. */
  capabilities: DataCapability[];
}

export interface CombinedCapability {
  mode: DataMode;
  reach: DataReach;
  /** The weakest state among the components that hold data. */
  state: DataState;
  /** The components in that state, when it is not `supported`. */
  heldBackBy: string[];
}

export interface DataCapabilitiesOfSet {
  components: ComponentDataCapabilities[];
  together: CombinedCapability[];
}

/** The server's version: `pg17` wherever the tag says it, or the number it opens with (`17-alpine`, `v2.5.0`). */
export function versionOfImage(imageRef?: string | null): string | null {
  const ref = (imageRef ?? '').split('@')[0];
  const colon = ref.lastIndexOf(':');
  if (colon <= ref.lastIndexOf('/')) return null;
  const tag = ref.slice(colon + 1);
  return (
    /(?:^|-)pg(\d+(?:\.\d+)*)(?!\w)/.exec(tag)?.[1] ??
    /^v?(\d+(?:\.\d+)*)(?!\w)/.exec(tag)?.[1] ??
    null
  );
}

export function coversVersion(listed: string, version: string | null): boolean {
  return version === listed || !!version?.startsWith(`${listed}.`);
}

function keepsChangeLog(app: DescribedApp): boolean {
  return (app.configFiles ?? []).some((f) =>
    /^[ \t]*log_bin[ \t]*=/m.test(f.content),
  );
}

function postgresOf(app: DescribedApp): DatastoreName {
  if (databaseHaServes(app.databaseHa)) return 'postgresHa';
  switch (imageNameOf(app.imageRef)) {
    case 'flui-postgres':
      return coversVersion(RESTORES_INTO.postgres, versionOfImage(app.imageRef))
        ? 'postgres'
        : 'postgresOtherVersion';
    case 'pgvector':
      return 'pgvector';
    case 'postgres-documentdb':
      return 'documentdb';
    default:
      return 'postgresVendor';
  }
}

const majorOf = (imageRef?: string | null) =>
  versionOfImage(imageRef)?.split('.')[0];

function mariadbOf(app: DescribedApp): DatastoreName {
  const shipper = app.companions?.sidecars?.find(
    (c) => c.name === SHIPPER_CONTAINER,
  );
  if (!shipper || !keepsChangeLog(app)) return 'mariadbVendor';
  const major = Number(majorOf(shipper.image));
  // A newer companion reads an older server; an older one does not know a newer.
  // eslint-disable-next-line sonarjs/no-inverted-boolean-check -- also true of what is not a number
  if (!major || !(major >= Number(majorOf(app.imageRef)))) {
    return 'mariadbOtherCompanion';
  }
  return coversVersion(RESTORES_INTO.mariadb, versionOfImage(app.imageRef))
    ? 'mariadb'
    : 'mariadbOtherVersion';
}

const BY_ENGINE: Record<
  CatalogDbEngine,
  DatastoreName | ((app: DescribedApp) => DatastoreName)
> = {
  postgres: postgresOf,
  mariadb: mariadbOf,
  redis: 'redis',
  valkey: 'valkey',
  ferretdb: 'ferretdb',
  garage: 'garage',
  opensearch: 'opensearch',
  nats: 'nats',
  rabbitmq: 'rabbitmq',
  memcached: 'memoryOnly',
  openbao: 'openbao',
  kafka: 'kafka',
  meilisearch: 'meilisearch',
};

/** Databases whose backup and copy steps run only when the label declares them. */
const UNDECLARED: Partial<Record<CatalogDbEngine, DatastoreName>> = {
  mariadb: 'mariadbOwn',
  redis: 'redisOwn',
  valkey: 'redisOwn',
};

function factsOf(app: DescribedApp) {
  const key = componentFactsKey(app.labels);
  return key ? COMPONENT_DATA_FACTS[key] : undefined;
}

function declaredEngine(app: DescribedApp): CatalogDbEngine | null {
  const declared = app.labels?.[DB_ENGINE_LABEL];
  return declared && Object.keys(BY_ENGINE).includes(declared)
    ? (declared as CatalogDbEngine)
    : null;
}

/** Null when the application stores nothing Flui knows of. */
export function datastoreOf(app: DescribedApp): DataStoreDescriptor | null {
  const hasVolume = (app.volumes?.length ?? 0) > 0;
  const declared = declaredEngine(app);
  const engine = declared ?? detectEngineFromImage(app.imageRef);
  if (engine) {
    if (!hasVolume && engine !== 'ferretdb') return DATASTORES.memoryOnly;
    const chosen = (!declared && UNDECLARED[engine]) || BY_ENGINE[engine];
    return DATASTORES[typeof chosen === 'function' ? chosen(app) : chosen];
  }
  const store = factsOf(app)?.store;
  if (store) return DATASTORES[store];
  return hasVolume ? DATASTORES.unrecognised : null;
}

function unknownVersionNotice(
  descriptor: DataStoreDescriptor,
  version: string | null,
): string | null {
  const { versions, label } = descriptor;
  if (!versions.length || versions.some((v) => coversVersion(v, version))) {
    return null;
  }
  const known = `Flui knows ${label} ${versions.join(', ')}.`;
  return version
    ? `This is version ${version}, which these answers are not about. ${known}`
    : `Flui cannot tell which version this image runs. ${known}`;
}

export function proofFor(
  proofs: readonly LiveProof[],
  descriptor: DataStoreDescriptor,
  version: string | null,
  mode: DataMode,
  reach: DataReach,
): LiveProof | null {
  return (
    proofs.find(
      (p) =>
        p.descriptor === descriptor.key &&
        p.mode === mode &&
        p.reach === reach &&
        coversVersion(p.version, version),
    ) ?? null
  );
}

/** Code alone never makes a mode supported: that takes a recorded proof. */
export function stateOf(spec: ModeSpec, proof: LiveProof | null): DataState {
  if (spec.implementation === 'none') return 'unsupported';
  if (spec.implementation === 'partial') return 'partial';
  return proof ? 'supported' : 'unverified';
}

export function describeApp(
  app: DescribedApp,
  proofs: readonly LiveProof[] = LIVE_PROOFS,
): ComponentDataCapabilities {
  const descriptor = datastoreOf(app);
  const version = descriptor ? versionOfImage(app.imageRef) : null;
  const notice = descriptor ? unknownVersionNotice(descriptor, version) : null;
  const modes =
    descriptor && notice
      ? modesOfUnknownVersion(descriptor)
      : descriptor?.modes;
  const capabilities =
    !descriptor || !modes
      ? []
      : DATA_MODES.flatMap((mode) =>
          DATA_REACHES.map((reach): DataCapability => {
            const { implementation: _, ...spec } = modes[mode][reach];
            const found = proofFor(proofs, descriptor, version, mode, reach);
            const state = stateOf(modes[mode][reach], found);
            return {
              mode,
              reach,
              state,
              ...spec,
              proof:
                found && state === 'supported'
                  ? {
                      testedAt: found.testedAt,
                      release: found.release,
                      note: found.note,
                    }
                  : null,
            };
          }),
        );
  return {
    applicationId: app.id,
    name: app.name,
    datastore: descriptor?.key ?? null,
    label: descriptor?.label ?? null,
    version,
    holdsData: descriptor?.holdsData ?? false,
    notice,
    capabilities,
  };
}

export function describeSet(
  apps: DescribedApp[],
  proofs: readonly LiveProof[] = LIVE_PROOFS,
): DataCapabilitiesOfSet {
  const components = apps.map((app) => describeApp(app, proofs));
  const withData = components.filter((c) => c.holdsData);
  const together = DATA_MODES.flatMap((mode) =>
    DATA_REACHES.map((reach): CombinedCapability => {
      const states = withData.map((c) => ({
        id: c.applicationId,
        state: c.capabilities.find((x) => x.mode === mode && x.reach === reach)!
          .state,
      }));
      const state = states.reduce<DataState>(
        (weakest, s) =>
          DATA_STATES.indexOf(s.state) > DATA_STATES.indexOf(weakest)
            ? s.state
            : weakest,
        'supported',
      );
      return {
        mode,
        reach,
        state,
        heldBackBy:
          state === 'supported'
            ? []
            : states.filter((s) => s.state === state).map((s) => s.id),
      };
    }),
  );
  return { components, together: withData.length ? together : [] };
}
