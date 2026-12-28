import {
  DataLimit,
  DataMode,
  DataReach,
  DataStoreDescriptor,
  ModeSpec,
} from './data-capabilities.types';

type Reached = Record<DataReach, ModeSpec>;

const complete = (
  method: string,
  detail: { sourceImpact?: string; requirements?: string[] } = {},
): ModeSpec => ({
  implementation: 'complete',
  limit: null,
  method,
  reason: null,
  sourceImpact: detail.sourceImpact ?? null,
  requirements: detail.requirements ?? [],
});

const partial = (
  method: string,
  reason: string,
  detail: { sourceImpact?: string; requirements?: string[] } = {},
): ModeSpec => ({
  implementation: 'partial',
  limit: 'flui',
  method,
  reason,
  sourceImpact: detail.sourceImpact ?? null,
  requirements: detail.requirements ?? [],
});

const missing = (limit: DataLimit, reason: string): ModeSpec => ({
  implementation: 'none',
  limit,
  method: null,
  reason,
  sourceImpact: null,
  requirements: [],
});

const anywhere = (spec: ModeSpec): Reached => ({
  same_cluster: spec,
  other_cluster: spec,
});

const READS_BACKUPS_ONLY =
  'None: only the backups are read, the source is not touched.';
const STOPPED_WHILE_COPIED =
  'If you ask for it, the app is stopped while its volume is copied, for 45 minutes at most, and then started again.';
const ASK_TO_STOP =
  'Ask for the app to be stopped during the copy. Otherwise Flui refuses to copy it, and for some engines lets you accept a copy that may not open.';
const ASK_TO_STOP_UNRECOGNISED =
  'Ask for the app to be stopped during the copy. Otherwise Flui, which does not recognise these files, copies them while they change.';
const ASK_TO_STOP_NEVER_SAVED =
  'Ask for the app to be stopped during the copy. Otherwise what it has not saved to disk yet is missing from the copy.';
const SOURCE_UNSEAL_KEY =
  'The unseal key of the source: without it the copied data stays locked.';
const KEEPS_RUNNING = 'The app keeps running while its volume is copied.';
const OFF_CLUSTER_BACKUP =
  'A backup in a destination the target cluster can reach.';
const CONTINUOUS_BACKUP = 'Continuous backup turned on before the moment.';
const BESIDE_AN_APP =
  'The copy is restored as a new volume of an app that already exists, and that app is then switched to it by hand. Flui does not create the new app from it.';

const NEW_AND_EMPTY = anywhere(
  complete('A new install, which starts with no data.'),
);

const EXAMPLES_IN_SQL = anywhere(
  partial(
    'Commands run in the database after the install.',
    'A catalog app can run commands after it is installed, but no step loads example data and reports whether it worked.',
  ),
);
const NO_EXAMPLES = anywhere(
  missing('flui', 'Flui has no way to load example data into it.'),
);

const NO_DEFINITIONS = anywhere(
  missing('flui', 'Flui does not copy how it is set up without its data.'),
);

/** What people set up in it, read from the running original and made again in a copy. */
const definitions = (method: string, requirements: string[] = []): Reached => ({
  same_cluster: complete(method, {
    sourceImpact: 'It keeps running, and is only asked what it is set up with.',
    requirements: ['The right to copy data of the original.', ...requirements],
  }),
  other_cluster: missing(
    'flui',
    'Flui copies it only into a copy on the same cluster.',
  ),
});

const NO_PITR_IN_ENGINE = anywhere(
  missing(
    'engine',
    'It keeps no log that could bring its data to a chosen moment.',
  ),
);
const NO_PITR_IN_IMAGE = anywhere(
  missing(
    'version',
    'The image it runs cannot ship its change log, so only scheduled dumps are possible.',
  ),
);

const NO_LIVE_CLONE = anywhere(
  missing('flui', 'Flui cannot copy it while it is running.'),
);

const volumeCopy = (
  sourceImpact: string,
  requirements: string[] = [],
): ModeSpec =>
  partial('A copy of the volume, restored into a new one.', BESIDE_AN_APP, {
    sourceImpact,
    requirements: [
      ...requirements,
      'The same engine and version on the target.',
      'For another cluster, a copy in a backup destination.',
    ],
  });

const CONTINUOUS_RESTORE: Pick<
  Record<DataMode, Reached>,
  'restore' | 'pitr'
> = {
  restore: anywhere(
    complete('A new database started from the backup.', {
      sourceImpact: READS_BACKUPS_ONLY,
      requirements: [OFF_CLUSTER_BACKUP],
    }),
  ),
  pitr: anywhere(
    complete(
      'A new database started from the last full backup, with the changes replayed up to the moment.',
      {
        sourceImpact: READS_BACKUPS_ONLY,
        requirements: [OFF_CLUSTER_BACKUP, CONTINUOUS_BACKUP],
      },
    ),
  ),
};

const DUMP_RESTORE: Reached = anywhere(
  partial(
    'A scheduled dump loaded into a new database of the same version.',
    'The new database is on its own, not inside a copy of the app.',
    {
      sourceImpact: READS_BACKUPS_ONLY,
      requirements: [OFF_CLUSTER_BACKUP],
    },
  ),
);

const streamed = (requirements: string[] = []): ModeSpec =>
  complete(
    'A dump streamed straight into the database of a copy of the stack.',
    {
      sourceImpact:
        'The source keeps running and its whole data is read once. A change to one of its tables goes first, and the copy ends.',
      requirements: [
        'Room in the volume of the copy, for the data and the log of its changes.',
        ...requirements,
      ],
    },
  );

const POSTGRES_LIVE_CLONE: Reached = {
  same_cluster: streamed(),
  other_cluster: partial(
    'Replication into a new database, which is then detached.',
    'The steps exist for moving a database, not for making an independent copy of one.',
    {
      sourceImpact:
        'An extra account and a change stream are kept on the source until the copy is detached.',
      requirements: ['Logical replication turned on in the source.'],
    },
  ),
};

const NOT_FROM_ANOTHER_CLUSTER = missing(
  'flui',
  'The source cannot be reached from another cluster. Start from a backup instead.',
);

const MARIADB_LIVE_CLONE: Reached = {
  same_cluster: streamed(['Tables stored in InnoDB, for a consistent copy.']),
  other_cluster: NOT_FROM_ANOTHER_CLUSTER,
};

/** Read and written again through the engine itself. */
const readAgain = (
  what: string,
  impact: string,
  requirements: string[] = [],
): Reached => ({
  same_cluster: complete(
    `${what} read from the running source and written straight into the one of a copy of the stack.`,
    {
      sourceImpact: `The source keeps running and nothing is written there. ${impact}`,
      requirements: ['Room in the volume of the copy.', ...requirements],
    },
  ),
  other_cluster: NOT_FROM_ANOTHER_CLUSTER,
});

const POSTGRES_COMMON = {
  empty: NEW_AND_EMPTY,
  seeded: EXAMPLES_IN_SQL,
  definitions: NO_DEFINITIONS,
  live_clone: POSTGRES_LIVE_CLONE,
  volume_copy: anywhere(volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP])),
};

const MARIADB_COMMON = {
  empty: NEW_AND_EMPTY,
  seeded: EXAMPLES_IN_SQL,
  definitions: NO_DEFINITIONS,
  live_clone: MARIADB_LIVE_CLONE,
  volume_copy: anywhere(volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP])),
};

const volumeOnly = (
  store: Pick<DataStoreDescriptor, 'key' | 'label' | 'versions'>,
  copy: ModeSpec,
  modes: Partial<DataStoreDescriptor['modes']> = {},
): DataStoreDescriptor => ({
  ...store,
  holdsData: true,
  modes: {
    empty: NEW_AND_EMPTY,
    seeded: NO_EXAMPLES,
    definitions: NO_DEFINITIONS,
    restore: anywhere(
      partial('The volume restored from its backup.', BESIDE_AN_APP, {
        sourceImpact: READS_BACKUPS_ONLY,
        requirements: [OFF_CLUSTER_BACKUP],
      }),
    ),
    pitr: NO_PITR_IN_ENGINE,
    live_clone: NO_LIVE_CLONE,
    volume_copy: anywhere(copy),
    ...modes,
  },
});

const nothingStored = (
  store: Pick<DataStoreDescriptor, 'key' | 'label' | 'versions'>,
  reason: string,
  modes: Partial<DataStoreDescriptor['modes']> = {},
): DataStoreDescriptor => {
  const none = anywhere(missing('engine', reason));
  return {
    ...store,
    holdsData: false,
    modes: {
      empty: NEW_AND_EMPTY,
      seeded: none,
      definitions: none,
      restore: none,
      pitr: none,
      live_clone: none,
      volume_copy: none,
      ...modes,
    },
  };
};

const FROM_A_BACKUP_INSTEAD = missing(
  'flui',
  'The source cannot be reached from another cluster. Start from a backup instead.',
);

const SNAPSHOT_LIVE_CLONE: Reached = {
  same_cluster: complete(
    'A snapshot taken over the network and loaded into the one of a copy of the stack.',
    {
      sourceImpact:
        'The source keeps running. It does not answer for a moment when the snapshot begins, and may need up to twice its memory until it is read.',
      requirements: [
        'Memory for twice what the source holds, within its limit.',
        'No modules, and not part of a cluster.',
      ],
    },
  ),
  other_cluster: FROM_A_BACKUP_INSTEAD,
};

const OBJECTS_LIVE_CLONE: Reached = {
  same_cluster: complete(
    'The objects copied one by one into the buckets of a copy of the stack, with an access key of its own.',
    {
      sourceImpact:
        'The source keeps running and all its objects are read once. They are not all of the same moment.',
      requirements: ['Buckets the access key made at the install can read.'],
    },
  ),
  other_cluster: FROM_A_BACKUP_INSTEAD,
};

const VOLUME_LIVE_CLONE: Reached = {
  same_cluster: complete(
    'Its files read one after the other and written on the volume of a copy of the stack, each SQLite database among them as it was at one moment. Only when somebody asks for them, because the rest is not of one moment.',
    {
      sourceImpact:
        'The source keeps running and all its files are read once. A write in a SQLite database may have to wait for a moment while that is read, and is refused if the application does not wait at all.',
      requirements: [
        'At most 500,000 files that can be read in 25 minutes: about 36 GB.',
        'Disk on the server of the source for the largest SQLite database it has.',
      ],
    },
  ),
  other_cluster: FROM_A_BACKUP_INSTEAD,
};

const messagesLiveClone = (requirements: string[]): Reached => ({
  same_cluster: complete(
    'Its messages read once and put in the one of a copy of the stack, in the same order and with their readers at the same place. Only when somebody asks for them, because the copy may do again the work that waits in them.',
    {
      sourceImpact:
        'The source keeps running. Its messages are read once, and its readers keep their places.',
      requirements,
    },
  ),
  other_cluster: FROM_A_BACKUP_INSTEAD,
});

const SECRETS_LIVE_CLONE: Reached = {
  same_cluster: complete(
    'Its secrets and access policies written one by one into the one of a copy of the stack, which has keys of its own. Only when somebody asks for them. Its keys, access tokens, sessions, ways to sign in, and what makes passwords or certificates in other systems are never copied.',
    {
      sourceImpact:
        'The source keeps running and all its secrets are read once.',
      requirements: ['At most 10,000 secrets and folders.'],
    },
  ),
  other_cluster: FROM_A_BACKUP_INSTEAD,
};

const COPIED_AT_REST = volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP]);
const SAVED_THEN_COPIED = volumeCopy(
  'It keeps running and saves its data to disk first, which needs extra memory.',
);
const COPIED_UNLESS_A_DATABASE = volumeCopy(
  'The app keeps running while its volume is copied, unless you ask for it to be stopped.',
  [
    'If Flui finds a database in the volume, it refuses to copy it until you ask for the app to be stopped.',
  ],
);

const COPIED_WITHOUT_KNOWING = volumeCopy(
  'The app keeps running while its volume is copied, unless you ask for it to be stopped.',
  [
    ASK_TO_STOP_UNRECOGNISED,
    'If the files turn out to be those of a database Flui knows, it refuses to copy them until you ask for the app to be stopped.',
  ],
);

const OTHER_COMPANION = anywhere(
  missing(
    'version',
    'The companion that takes its backups is older than its MariaDB, or does not say its version, so Flui does not vouch for them.',
  ),
);

const RABBITMQ_NODE_NAME = missing(
  'engine',
  'Its files belong to the name of the server that wrote them, so another install does not read them.',
);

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
    versions: ['11'],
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
          'At most 700 MB, 850,000 documents, counting nested ones, or 7 shards, and every index keeping whole documents.',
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
