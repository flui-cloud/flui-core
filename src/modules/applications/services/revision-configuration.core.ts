import { releasedFiles } from '../../backups/utils/held-logs.util';
import type { ApplicationEntity } from '../entities/application.entity';
import { byCodeUnit } from '../../../common/utils/by-code-unit.util';

/**
 * What an application is configured with, in the words of whoever reads about a
 * rollback; null for what is Flui's own bookkeeping. Together with the exact
 * image it is enough to know what ran and to make it again.
 */
const CONFIGURATION = {
  sourceType: null,
  sourceConfig: 'source settings',
  env: 'variables',
  resources: 'resources',
  replicas: 'number of copies',
  configFiles: 'configuration files',
  startCommand: 'start command',
  command: 'start command',
  volumes: 'volumes',
  persistenceScope: 'volumes',
  healthProbe: 'health check',
  port: 'ports',
  portProtocol: 'ports',
  extraPorts: 'ports',
  udpPorts: 'ports',
  scaling: 'automatic scaling',
  securityContext: 'security settings',
  companions: 'helper containers',
  pooler: 'connection pooler',
  databaseHa: 'high availability',
  exposure: 'public or internal access',
  labels: 'labels',
  workloadKind: null,
  category: null,
  kind: null,
  metadata: null,
} as const satisfies Partial<Record<keyof ApplicationEntity, string | null>>;

type ConfigurationField = keyof typeof CONFIGURATION;

export const CONFIGURATION_FIELDS = Object.keys(
  CONFIGURATION,
) as ConfigurationField[];

/** What a rollback writes back; `restoreFromRevision` is the other half of this list. */
const RESTORED: readonly ConfigurationField[] = [
  'sourceConfig',
  'env',
  'resources',
  'replicas',
];

export type RevisionConfiguration = Partial<
  Pick<ApplicationEntity, ConfigurationField>
>;

export function configurationOf(app: ApplicationEntity): RevisionConfiguration {
  const configuration = Object.fromEntries(
    CONFIGURATION_FIELDS.map((field) => [field, app[field] ?? null]),
  ) as RevisionConfiguration;
  // What a backup policy lifts is the policy's, which neither a version nor a copy has.
  if (configuration.configFiles) {
    configuration.configFiles = releasedFiles(configuration.configFiles)!;
  }
  return configuration;
}

export interface RollbackScope {
  /** `exact`: the very image that ran. `tag`: whatever its tag means today. */
  image: 'exact' | 'tag';
  restores: string[];
  keeps: string[];
  /** Of what is kept, what has changed since that version; null when that version did not record it. */
  changedSince: string[] | null;
}

const wordsFor = (fields: readonly ConfigurationField[]): string[] => [
  ...new Set(fields.flatMap((field) => CONFIGURATION[field] ?? [])),
];

export function rollbackScope(
  app: ApplicationEntity,
  target: {
    imageDigest?: string | null;
    configuration: RevisionConfiguration | null;
  },
): RollbackScope {
  const kept = CONFIGURATION_FIELDS.filter((f) => !RESTORED.includes(f));
  const then = target.configuration;
  const now = configurationOf(app);
  return {
    image: target.imageDigest ? 'exact' : 'tag',
    restores: ['image', ...wordsFor(RESTORED)],
    keeps: wordsFor(kept),
    changedSince: then
      ? wordsFor(
          kept.filter(
            (field) => canonical(now[field]) !== canonical(then[field]),
          ),
        )
      : null,
  };
}

/**
 * What two applications are configured with differently, in the same words.
 * Variables are left to whoever compares their names: saying that two values
 * are the same would tell one application's to whoever sets the other's.
 */
export function settingsThatDiffer(
  a: RevisionConfiguration,
  b: RevisionConfiguration,
): string[] {
  const comparable = (of: RevisionConfiguration, field: ConfigurationField) =>
    field === 'configFiles'
      ? of.configFiles?.map((file) => file.path).sort(byCodeUnit)
      : of[field];
  return wordsFor(
    CONFIGURATION_FIELDS.filter(
      (field) =>
        !['env', 'sourceConfig', 'labels'].includes(field) &&
        canonical(comparable(a, field)) !== canonical(comparable(b, field)),
    ),
  );
}

/** Everything a release of another image leaves as it is. */
export const KEPT_BY_AN_IMAGE = wordsFor(
  CONFIGURATION_FIELDS.filter((field) => field !== 'sourceConfig'),
);

/** Key order and empty values say nothing about whether something changed. */
function canonical(value: unknown): string {
  return JSON.stringify(settled(value) ?? null);
}

function settled(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.length ? value.map((v) => settled(v) ?? null) : undefined;
  }
  const entries = Object.entries(value)
    .map(([key, v]) => [key, settled(v)] as const)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.length ? Object.fromEntries(entries) : undefined;
}
