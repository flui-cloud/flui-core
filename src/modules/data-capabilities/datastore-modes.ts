import {
  DataLimit,
  DataMode,
  DataReach,
  DataStoreDescriptor,
  ModeSpec,
} from './data-capabilities.types';

type Reached = Record<DataReach, ModeSpec>;

export const complete = (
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

export const partial = (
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

export const missing = (limit: DataLimit, reason: string): ModeSpec => ({
  implementation: 'none',
  limit,
  method: null,
  reason,
  sourceImpact: null,
  requirements: [],
});

export const anywhere = (spec: ModeSpec): Reached => ({
  same_cluster: spec,
  other_cluster: spec,
});

export const READS_BACKUPS_ONLY =
  'None: only the backups are read, the source is not touched.';
export const STOPPED_WHILE_COPIED =
  'If you ask for it, the app is stopped while its volume is copied, for 45 minutes at most, and then started again.';
export const ASK_TO_STOP =
  'Ask for the app to be stopped during the copy. Otherwise Flui refuses to copy it, and for some engines lets you accept a copy that may not open.';
export const ASK_TO_STOP_UNRECOGNISED =
  'Ask for the app to be stopped during the copy. Otherwise Flui, which does not recognise these files, copies them while they change.';
export const ASK_TO_STOP_NEVER_SAVED =
  'Ask for the app to be stopped during the copy. Otherwise what it has not saved to disk yet is missing from the copy.';
export const SOURCE_UNSEAL_KEY =
  'The unseal key of the source: without it the copied data stays locked.';
export const KEEPS_RUNNING =
  'The app keeps running while its volume is copied.';
export const OFF_CLUSTER_BACKUP =
  'A backup in a destination the target cluster can reach.';
const CONTINUOUS_BACKUP = 'Continuous backup turned on before the moment.';
export const BESIDE_AN_APP =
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
export const NO_EXAMPLES = anywhere(
  missing('flui', 'Flui has no way to load example data into it.'),
);

const NO_DEFINITIONS = anywhere(
  missing('flui', 'Flui does not copy how it is set up without its data.'),
);

/** What people set up in it, read from the running original and made again in a copy. */
export const definitions = (
  method: string,
  requirements: string[] = [],
): Reached => ({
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
export const NO_PITR_IN_IMAGE = anywhere(
  missing(
    'version',
    'The image it runs cannot ship its change log, so only scheduled dumps are possible.',
  ),
);

const NO_LIVE_CLONE = anywhere(
  missing('flui', 'Flui cannot copy it while it is running.'),
);

export const volumeCopy = (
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

export const CONTINUOUS_RESTORE: Pick<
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

export const DUMP_RESTORE: Reached = anywhere(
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

export const POSTGRES_LIVE_CLONE: Reached = {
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
export const readAgain = (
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

export const POSTGRES_COMMON = {
  empty: NEW_AND_EMPTY,
  seeded: EXAMPLES_IN_SQL,
  definitions: NO_DEFINITIONS,
  live_clone: POSTGRES_LIVE_CLONE,
  volume_copy: anywhere(volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP])),
};

export const MARIADB_COMMON = {
  empty: NEW_AND_EMPTY,
  seeded: EXAMPLES_IN_SQL,
  definitions: NO_DEFINITIONS,
  live_clone: MARIADB_LIVE_CLONE,
  volume_copy: anywhere(volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP])),
};

export const volumeOnly = (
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

export const nothingStored = (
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

export const SNAPSHOT_LIVE_CLONE: Reached = {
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

export const OBJECTS_LIVE_CLONE: Reached = {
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

export const VOLUME_LIVE_CLONE: Reached = {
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

export const UNKNOWN_LIVE_CLONE: Reached = {
  same_cluster: partial(
    'Its files read and written on the volume of a copy of the stack, with the app stopped while what changed last is read. Only when somebody asks for them.',
    'Flui does not know what its volume holds, so it cannot say that a copy taken while the app runs would open. It copies it only with the app stopped.',
    {
      sourceImpact:
        'The applications of its stack are stopped while the last of it is copied, for about as long as the plan says, and then start again.',
      requirements: [
        'At most 500,000 files that can be read in 25 minutes: about 36 GB.',
      ],
    },
  ),
  other_cluster: FROM_A_BACKUP_INSTEAD,
};

export const messagesLiveClone = (requirements: string[]): Reached => ({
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

export const SECRETS_LIVE_CLONE: Reached = {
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

export const COPIED_AT_REST = volumeCopy(STOPPED_WHILE_COPIED, [ASK_TO_STOP]);
export const SAVED_THEN_COPIED = volumeCopy(
  'It keeps running and saves its data to disk first, which needs extra memory.',
);
export const COPIED_UNLESS_A_DATABASE = volumeCopy(
  'The app keeps running while its volume is copied, unless you ask for it to be stopped.',
  [
    'If Flui finds a database in the volume, it refuses to copy it until you ask for the app to be stopped.',
  ],
);

export const COPIED_WITHOUT_KNOWING = volumeCopy(
  'The app keeps running while its volume is copied, unless you ask for it to be stopped.',
  [
    ASK_TO_STOP_UNRECOGNISED,
    'If the files turn out to be those of a database Flui knows, it refuses to copy them until you ask for the app to be stopped.',
  ],
);

export const OTHER_COMPANION = anywhere(
  missing(
    'version',
    'The companion that takes its backups is older than its MariaDB, or does not say its version, so Flui does not vouch for them.',
  ),
);

export const RABBITMQ_NODE_NAME = missing(
  'engine',
  'Its files belong to the name of the server that wrote them, so another install does not read them.',
);
