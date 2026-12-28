import type { DataStoreDescriptor } from './data-capabilities.types';
import {
  anywhere,
  ASK_TO_STOP,
  ASK_TO_STOP_NEVER_SAVED,
  ASK_TO_STOP_UNRECOGNISED,
  BESIDE_AN_APP,
  complete,
  CONTINUOUS_RESTORE,
  COPIED_AT_REST,
  COPIED_UNLESS_A_DATABASE,
  COPIED_WITHOUT_KNOWING,
  definitions,
  DUMP_RESTORE,
  KEEPS_RUNNING,
  MARIADB_COMMON,
  messagesLiveClone,
  missing,
  NO_EXAMPLES,
  NO_PITR_IN_IMAGE,
  nothingStored,
  OBJECTS_LIVE_CLONE,
  OFF_CLUSTER_BACKUP,
  OTHER_COMPANION,
  partial,
  POSTGRES_COMMON,
  POSTGRES_LIVE_CLONE,
  RABBITMQ_NODE_NAME,
  readAgain,
  READS_BACKUPS_ONLY,
  SAVED_THEN_COPIED,
  SECRETS_LIVE_CLONE,
  SNAPSHOT_LIVE_CLONE,
  SOURCE_UNSEAL_KEY,
  STOPPED_WHILE_COPIED,
  VOLUME_LIVE_CLONE,
  volumeCopy,
  volumeOnly,
} from './datastore-modes';

/** The versions the catalog installs. A restore keeps the one of its source. A spec checks both against the catalog. */
export const RESTORES_INTO = { postgres: '17', mariadb: '12.3' } as const;

export const DATASTORES = {
  postgres: {
    key: 'postgres',
    label: 'PostgreSQL',
    versions: [RESTORES_INTO.postgres],
    holdsData: true,
    movesToFluiVersion: true,
    modes: { ...POSTGRES_COMMON, ...CONTINUOUS_RESTORE },
  },
  postgresOtherVersion: {
    key: 'postgres-other-version',
    label: 'PostgreSQL',
    versions: ['15', '16', RESTORES_INTO.postgres],
    holdsData: true,
    movesToFluiVersion: true,
    modes: { ...POSTGRES_COMMON, ...CONTINUOUS_RESTORE },
  },
  postgresHa: {
    key: 'postgres-ha',
    label: 'PostgreSQL, highly available',
    versions: [RESTORES_INTO.postgres],
    holdsData: true,
    movesToFluiVersion: true,
    modes: {
      ...POSTGRES_COMMON,
      ...CONTINUOUS_RESTORE,
      empty: anywhere(
        partial(
          'A new install of a single PostgreSQL.',
          'High availability is turned on afterwards, by hand.',
        ),
      ),
      volume_copy: anywhere(
        missing(
          'flui',
          'The volume Flui knows is the one from before high availability, which no longer receives changes.',
        ),
      ),
    },
  },
  postgresVendor: {
    key: 'postgres-vendor',
    label: 'PostgreSQL',
    versions: ['15', '16', '17'],
    holdsData: true,
    movesToFluiVersion: true,
    modes: {
      ...POSTGRES_COMMON,
      restore: DUMP_RESTORE,
      pitr: NO_PITR_IN_IMAGE,
    },
  },
  pgvector: {
    key: 'pgvector',
    label: 'PostgreSQL with pgvector',
    versions: ['17'],
    holdsData: true,
    movesToFluiVersion: true,
    modes: {
      ...POSTGRES_COMMON,
      restore: anywhere(
        complete(
          'A scheduled dump loaded into a new PostgreSQL with pgvector.',
          {
            sourceImpact: READS_BACKUPS_ONLY,
            requirements: [OFF_CLUSTER_BACKUP],
          },
        ),
      ),
      pitr: NO_PITR_IN_IMAGE,
      live_clone: {
        same_cluster: POSTGRES_LIVE_CLONE.same_cluster,
        other_cluster: partial(
          POSTGRES_LIVE_CLONE.other_cluster.method,
          'The steps exist for moving a database, not for making an independent copy of one, and they install a plain PostgreSQL without the vector extension, where the tables that use it cannot be created.',
          POSTGRES_LIVE_CLONE.other_cluster,
        ),
      },
    },
  },
  documentdb: {
    key: 'postgres-documentdb',
    label: 'PostgreSQL behind FerretDB',
    versions: ['17'],
    holdsData: true,
    movesToFluiVersion: true,
    modes: {
      ...POSTGRES_COMMON,
      seeded: NO_EXAMPLES,
      restore: anywhere(
        missing(
          'flui',
          'Flui does not load a dump of the PostgreSQL behind FerretDB into another one.',
        ),
      ),
      pitr: NO_PITR_IN_IMAGE,
      live_clone: readAgain(
        'Its documents, with their collections and indexes,',
        'Its whole data is read once, as it was at one moment, and it keeps the old versions of what changes until then. A change that has to wait for it goes first, and the copy ends.',
        ['At most 950 MB or 1.2 million documents.'],
      ),
    },
  },
  ferretdb: nothingStored(
    { key: 'ferretdb', label: 'FerretDB', versions: ['2'] },
    'It keeps its data in the PostgreSQL behind it.',
  ),
  mariadb: {
    key: 'mariadb',
    label: 'MariaDB',
    versions: [RESTORES_INTO.mariadb],
    holdsData: true,
    movesToFluiVersion: true,
    modes: { ...MARIADB_COMMON, ...CONTINUOUS_RESTORE },
  },
  mariadbOtherVersion: {
    key: 'mariadb-other-version',
    label: 'MariaDB',
    versions: ['10.11', '11'],
    holdsData: true,
    movesToFluiVersion: true,
    modes: { ...MARIADB_COMMON, ...CONTINUOUS_RESTORE },
  },
  mariadbOtherCompanion: {
    key: 'mariadb-other-companion',
    label: 'MariaDB',
    versions: ['11', RESTORES_INTO.mariadb],
    holdsData: true,
    movesToFluiVersion: true,
    modes: {
      ...MARIADB_COMMON,
      restore: OTHER_COMPANION,
      pitr: OTHER_COMPANION,
    },
  },
  mariadbVendor: {
    key: 'mariadb-vendor',
    label: 'MariaDB',
    versions: ['11', RESTORES_INTO.mariadb],
    holdsData: true,
    movesToFluiVersion: true,
    modes: {
      ...MARIADB_COMMON,
      restore: DUMP_RESTORE,
      pitr: anywhere(
        missing(
          'flui',
          'It was installed without its change log, or without the companion that ships it, so only scheduled dumps are possible.',
        ),
      ),
    },
  },
  mariadbOwn: volumeOnly(
    { key: 'mariadb-own', label: 'MariaDB or MySQL', versions: [] },
    COPIED_AT_REST,
    {
      pitr: anywhere(
        missing(
          'flui',
          'Flui backs up a MariaDB with its own tools only when it was installed from the catalog.',
        ),
      ),
    },
  ),
  redis: volumeOnly(
    { key: 'redis', label: 'Redis', versions: ['8'] },
    SAVED_THEN_COPIED,
    { live_clone: SNAPSHOT_LIVE_CLONE },
  ),
  valkey: volumeOnly(
    { key: 'valkey', label: 'Valkey', versions: ['9'] },
    SAVED_THEN_COPIED,
    { live_clone: SNAPSHOT_LIVE_CLONE },
  ),
  redisOwn: volumeOnly(
    { key: 'redis-own', label: 'Redis or Valkey', versions: [] },
    volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP_NEVER_SAVED]),
  ),
  memoryOnly: nothingStored(
    { key: 'memory-only', label: 'No stored data', versions: [] },
    'It has no volume, so nothing it holds outlives it.',
  ),
  clickhouse: volumeOnly(
    { key: 'clickhouse', label: 'ClickHouse', versions: ['26.8'] },
    volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP_UNRECOGNISED]),
    {
      live_clone: readAgain(
        'Its tables and views',
        'Each table is read once, at a moment of its own.',
        [
          'At most 9 GB before compression, or 450 tables.',
          'No table or view that reads or writes outside its server, and none of the Buffer or Set engines.',
          'Port 9000 served, as an install from the catalog does.',
        ],
      ),
    },
  ),
  opensearch: volumeOnly(
    { key: 'opensearch', label: 'OpenSearch', versions: ['3'] },
    COPIED_AT_REST,
    {
      live_clone: readAgain(
        'Its documents, with their indexes and aliases,',
        'Its documents are read once, a few thousand a second, and large ones more slowly. The source can refuse a request now and then while large ones are read.',
        [
          'At most 700 MB, 850,000 documents, counting nested ones, or 100 shards, and every index keeping whole documents.',
          'Documents that can be read in a quarter of an hour, as Flui estimates before it begins.',
        ],
      ),
    },
  ),
  meilisearch: volumeOnly(
    { key: 'meilisearch', label: 'Meilisearch', versions: ['1.59'] },
    COPIED_AT_REST,
    {
      live_clone: readAgain(
        'Its indexes, with their settings and documents,',
        'Its documents are read once, or again when an index changes meanwhile. What is written to it then may take longer.',
        [
          'At most 1.1 GB or 300,000 documents.',
          'No index with vectors made by another server.',
          'An index of more than about 30 MB left alone while it is read.',
        ],
      ),
    },
  ),
  garage: volumeOnly(
    { key: 'garage', label: 'Garage', versions: ['2.5'] },
    COPIED_AT_REST,
    { live_clone: OBJECTS_LIVE_CLONE },
  ),
  kafka: volumeOnly(
    { key: 'kafka', label: 'Kafka', versions: ['4.4'] },
    COPIED_AT_REST,
    {
      definitions: definitions(
        'Its topics made again with their partitions and settings, without messages, reading positions or access rules.',
      ),
      live_clone: messagesLiveClone([
        'A Kafka on one server.',
        'Messages that can be read in 25 minutes: about 14 GB, or 5 million sent one at a time.',
        'Topics that keep the time a message was sent, and not the time it arrived.',
      ]),
    },
  ),
  nats: volumeOnly(
    { key: 'nats', label: 'NATS', versions: ['2.15'] },
    COPIED_AT_REST,
    {
      definitions: definitions(
        'Its streams and their durable consumers made again, without messages or reading positions.',
      ),
      live_clone: messagesLiveClone([
        'A NATS on one server.',
        'At most 4 GB of messages, in streams kept on disk.',
        'No stream that keeps everything that passes through it.',
      ]),
    },
  ),
  rabbitmq: volumeOnly(
    { key: 'rabbitmq', label: 'RabbitMQ', versions: ['4.4'] },
    COPIED_AT_REST,
    {
      definitions: definitions(
        'Its queues, exchanges, bindings and policies made again, without messages, users or links to other brokers.',
      ),
      live_clone: anywhere(
        missing(
          'engine',
          'Reading a queue takes its messages from whoever works on them, and marks them as delivered once when they are given back.',
        ),
      ),
      restore: anywhere(RABBITMQ_NODE_NAME),
      volume_copy: anywhere(RABBITMQ_NODE_NAME),
    },
  ),
  openbao: volumeOnly(
    { key: 'openbao', label: 'OpenBao', versions: ['2.7'] },
    volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP, SOURCE_UNSEAL_KEY]),
    {
      seeded: anywhere(
        complete(
          'A copy gets an empty one, opened with keys of its own. A temporary instance also gets one example secret.',
        ),
      ),
      restore: anywhere(
        partial('The volume restored from its backup.', BESIDE_AN_APP, {
          sourceImpact: READS_BACKUPS_ONLY,
          requirements: [OFF_CLUSTER_BACKUP, SOURCE_UNSEAL_KEY],
        }),
      ),
      live_clone: SECRETS_LIVE_CLONE,
    },
  ),
  debezium: nothingStored(
    { key: 'debezium', label: 'Debezium', versions: ['3.7'] },
    'It keeps its positions in Kafka, and they only make sense for the source it reads.',
    {
      definitions: definitions(
        'Its PostgreSQL connectors made again, stopped and with new names, reading the database of the copy.',
        ['Its database and its Kafka in the same stack.'],
      ),
    },
  ),
  sqlite: volumeOnly(
    { key: 'sqlite', label: 'SQLite', versions: [] },
    volumeCopy(KEEPS_RUNNING),
    { live_clone: VOLUME_LIVE_CLONE },
  ),
  files: volumeOnly(
    { key: 'files', label: 'Files', versions: [] },
    COPIED_UNLESS_A_DATABASE,
    { live_clone: VOLUME_LIVE_CLONE },
  ),
  unrecognised: volumeOnly(
    { key: 'unrecognised', label: 'Unrecognised contents', versions: [] },
    COPIED_WITHOUT_KNOWING,
    {
      pitr: anywhere(
        missing(
          'flui',
          'Flui does not know what its volume holds, so it has no changes to replay up to a moment.',
        ),
      ),
      live_clone: anywhere(
        missing(
          'flui',
          'Flui does not know what its volume holds, so it cannot say that a copy taken while the app runs would open. A copy taken with the app stopped is the safe one.',
        ),
      ),
    },
  ),
} satisfies Record<string, DataStoreDescriptor>;

export type DatastoreName = keyof typeof DATASTORES;

export const ALL_DATASTORES: readonly DataStoreDescriptor[] =
  Object.values(DATASTORES);

const UNKNOWN_VERSION = anywhere(
  missing(
    'version',
    'Flui does not know whether data of this version loads into the one it installs.',
  ),
);

/** The answers for a version the descriptor does not list. */
export function modesOfUnknownVersion(
  descriptor: DataStoreDescriptor,
): DataStoreDescriptor['modes'] {
  if (!descriptor.movesToFluiVersion) return descriptor.modes;
  return {
    ...descriptor.modes,
    restore: UNKNOWN_VERSION,
    pitr: UNKNOWN_VERSION,
    live_clone: UNKNOWN_VERSION,
  };
}
