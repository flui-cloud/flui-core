import {
  type ActionRisk,
  type RisksOf,
  note,
  risk,
} from '../../action-cycle/action-risks.core';
import {
  type StackState,
  stateFrom,
  stateIn,
} from '../../action-cycle/stack-state.core';
import { LAST_BACKUP_DAYS } from '../../backups/utils/last-backup.util';
import { asksToOpen, inWords } from '../core/instance-settings.core';
import { momentLabel, stopsOriginal } from '../data/real/real-data.core';
import { SWITCHES } from '../previews/stack-previews.core';
import { asksForInstances } from './confirmed-instances.dto';
import { allowsOpenAddresses } from './instance-limits.dto';
import { vouchesForData } from './stack-instance-request.dto';

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (body: unknown): Fields =>
  body && typeof body === 'object' ? (body as Fields) : {};

const isOn = (value: unknown): boolean => value != null && value !== false;

const OPEN = risk(
  'open_to_anybody',
  'Anybody who has its address can open it, without signing in.',
);
const REACHES_OUT = risk(
  'reaches_other_services',
  'Once it runs, it can send email, take payments and call other services.',
);
const EMPTIED = risk(
  'data_deleted',
  'Everything written in it until now is deleted.',
);
const DATA_COPIED = risk(
  'data_copied',
  'What people wrote is copied. Whoever may use the copy can read it.',
);

const EMPTY = note('starts_empty', 'Everything it keeps starts empty.');
const MAY_GROW = note(
  'may_add_a_server',
  'If there is no room, a server may be added, and paid for.',
);
const MAY_GROW_AGAIN = note(
  'may_add_a_server',
  'If it had stopped and there is no room, a server may be added, and paid for.',
);

const MOST_NAMED = 2;
const LONGEST_NAME = 40;

/** Never more than fits on a line, and always how many there are. */
function named(names: string[]): string {
  const shown = names
    .slice(0, MOST_NAMED)
    .map((n) => (n.length > LONGEST_NAME ? `${n.slice(0, LONGEST_NAME)}…` : n));
  const more = names.length - shown.length;
  return inWords(more > 0 ? [...shown, `${more} more`] : shown);
}

const shared = (
  { shares = [], carriesKeys }: StackState,
  it: 'It uses' | 'They use' = 'It uses',
): ActionRisk[] => [
  ...(shares.length
    ? [
        risk(
          'shares_with_original',
          `${it} ${named(shares)} together with the original, and can change its data.`,
        ),
      ]
    : []),
  ...(carriesKeys
    ? [risk('keys_copied', 'It is given keys or passwords of the original.')]
    : []),
];

/** What every copy may do, unless it was closed: a danger only where somebody asks for it. */
const reaches = (
  { reachesOut }: StackState,
  who: 'It' | 'They' = 'It',
  says = note,
): ActionRisk[] =>
  reachesOut
    ? [
        says(
          'reaches_the_internet',
          `${who} can reach the internet, production services with a public address included.`,
        ),
      ]
    : [];

const networkIn = (body: unknown): unknown =>
  fieldsOf(fieldsOf(body).network).mode;

const open = (body: unknown): ActionRisk[] => (asksToOpen(body) ? [OPEN] : []);

const vouched = (
  body: unknown,
  next = 'and starts on it again',
): ActionRisk[] =>
  vouchesForData(body)
    ? [
        risk(
          'data_not_checked',
          `You say its data is good. Flui cannot check it, ${next}.`,
        ),
      ]
    : [];

/** The backup taken for it meanwhile, which no argument of the request says. */
const newBackup = (taken: readonly string[]): ActionRisk[] =>
  taken.some((id) => id.startsWith('new backup ')) ? [DATA_COPIED] : [];

/** `before`: whether all that was asked for earlier starts empty, which counts when nothing is said now. */
function realData(body: unknown, before = false): ActionRisk[] {
  const { withoutAnonymization, dataKeys, uncheckedBackups, databases } =
    fieldsOf(body);
  const said = Array.isArray(databases) ? (databases as Fields[]) : [];
  const isEmpty = said.length ? said.every((d) => d?.use === 'empty') : before;
  const lines: ActionRisk[] = [];
  if (isEmpty) {
    lines.push(EMPTY);
  } else if (isOn(withoutAnonymization)) {
    lines.push(
      risk(
        'data_copied_as_it_is',
        "People's data is copied as it is, names and addresses included. Whoever may use the copy can read it.",
      ),
    );
  } else {
    lines.push(DATA_COPIED);
  }
  const keys = Array.isArray(dataKeys) ? (dataKeys as Fields[]) : [];
  if (keys.some((k) => k?.use === 'original')) {
    lines.push(
      risk('keys_copied', 'The keys that protect some of it are copied too.'),
    );
  }
  if (isOn(uncheckedBackups) && !isEmpty) {
    lines.push(
      risk(
        'backup_not_checked',
        'A backup is loaded even where nobody can tell whether it fits.',
      ),
    );
  }
  if (stopsOriginal(body)) {
    lines.push(
      risk('original_stops', 'The original stops while its data is copied.'),
    );
  }
  return lines;
}

export const groupRisks: RisksOf = () => [
  note('nothing_restarts', 'None of the applications restarts or changes.'),
];

export const renameRisks: RisksOf = () => [
  note('only_the_name', 'Only the name of the group changes.'),
];

export const componentsRisks: RisksOf = () => [
  note(
    'nothing_restarts',
    'None of the applications restarts, changes or is removed.',
  ),
];

export const importRisks: RisksOf = (body) => [
  ...(isOn(fieldsOf(body).allowMasterPlacement)
    ? [
        risk(
          'on_the_control_server',
          'Applications that keep their data on one server may run on that of the control panel.',
        ),
      ]
    : []),
  MAY_GROW,
  note(
    'uses_room',
    'The applications that are missing are created and use room on the cluster. Those already there stay as they are.',
  ),
];

export const dissolveRisks: RisksOf = (body) => [
  ...(asksForInstances(body)
    ? [
        risk(
          'instances_deleted',
          'Its temporary instances are deleted for good, with their data.',
        ),
      ]
    : []),
  note(
    'applications_stay',
    'Its own applications and their data stay as they are.',
  ),
];

export const instanceRisks: RisksOf = (body, taken) => {
  const now = stateIn(taken);
  return [
    ...(now.open || asksToOpen(body) ? [OPEN] : []),
    ...shared(now),
    ...reaches(now, 'It', networkIn(body) === 'open' ? risk : note),
    MAY_GROW,
    note(
      'uses_room',
      'It starts without data and uses room on the cluster until it ends.',
    ),
  ];
};

export const instanceWithDataRisks: RisksOf = (body) => [
  ...realData(body),
  ...open(body),
  MAY_GROW,
];

function newEnd(expiresAt: unknown, taken: readonly string[]): ActionRisk {
  const at = new Date(expiresAt as string);
  const moment = momentLabel(at.toISOString());
  const { endsAt, lastBackup } = stateIn(taken);
  if (at >= new Date(endsAt)) {
    return note('new_end', `Its end moves to ${moment}.`);
  }
  return risk(
    'data_deleted',
    lastBackup
      ? `It is deleted on ${moment}. PostgreSQL and MariaDB are backed up first where they can be; the rest of its data is lost.`
      : `It is deleted with its data on ${moment}.`,
  );
}

export const changeInstanceRisks: RisksOf = (body, taken) => {
  const { expiresAt, saveData } = fieldsOf(body);
  if (isOn(expiresAt)) return [newEnd(expiresAt, taken)];
  return [
    ...vouched(body),
    ...newBackup(taken),
    ...(isOn(saveData)
      ? [
          risk(
            'stops_while_saved',
            'It stops while its data is saved. An earlier save of it is replaced.',
          ),
        ]
      : []),
    MAY_GROW_AGAIN,
    note(
      'released_again',
      'Its components are released again, at the versions given.',
    ),
  ];
};

export const retryInstanceRisks: RisksOf = (body, taken) => {
  const backup = newBackup(taken);
  return [
    ...vouched(body),
    ...backup,
    MAY_GROW,
    ...(backup.length
      ? []
      : [
          note(
            'starts_again',
            'What stopped is started again, on the data it has now.',
          ),
        ]),
  ];
};

export const emptyInstanceRisks: RisksOf = () => [EMPTIED, MAY_GROW_AGAIN];

export const restoreInstanceRisks: RisksOf = () => [
  risk(
    'data_deleted',
    'Everything written in it since the data was saved is deleted.',
  ),
  MAY_GROW_AGAIN,
];

export const replaceDataRisks: RisksOf = (body) => [
  EMPTIED,
  ...realData(body),
  MAY_GROW_AGAIN,
];

export const sleepRisks: RisksOf = () => [
  note('stops', 'All of it stops, until somebody visits it or wakes it.'),
];

export const wakeRisks: RisksOf = () => [MAY_GROW];

export const removeInstanceRisks: RisksOf = (body) =>
  isOn(fieldsOf(body).lastBackup)
    ? [
        risk(
          'data_deleted',
          'Everything in it is deleted, once the backup is stored.',
        ),
        risk(
          'not_in_the_backup',
          'Files, volumes and databases other than PostgreSQL and MariaDB are not kept.',
        ),
        risk(
          'backup_not_kept',
          `The backup is deleted after ${LAST_BACKUP_DAYS} days. Restore it only if you trust what ran in the instance.`,
        ),
      ]
    : [risk('data_deleted', 'Everything in it is deleted, with its data.')];

export const abandonInstanceRisks: RisksOf = () => [
  risk(
    'leftovers_stay',
    'What is left keeps using the cluster until somebody removes it by hand.',
  ),
];

export const instanceLimitsRisks: RisksOf = (body) => [
  ...(allowsOpenAddresses(body)
    ? [
        risk(
          'may_be_opened_to_anybody',
          'Whoever may make an instance can open it to anybody, without a sign-in.',
        ),
      ]
    : []),
  note(
    'from_now_on',
    'For the instances asked for from now on, in every project. The hours before one falls asleep count for those there are too.',
  ),
];

/** How many of the next ones reach the internet. Nothing chosen is what Flui does: open, and closed for a pull request. */
const reachOf = (mode: unknown): number => {
  if (mode === 'open') return 2;
  return mode ? 0 : 1;
};

function nextNetwork(body: unknown, { network }: StackState): ActionRisk[] {
  const mode = networkIn(body);
  if (reachOf(mode) <= reachOf(network)) return [];
  const who = mode
    ? 'those of pull requests too'
    : 'except those of pull requests';
  return [
    risk(
      'reaches_the_internet',
      `When nobody says otherwise the next ones can reach the internet, production services included, ${who}.`,
    ),
  ];
}

export const instanceDefaultsRisks: RisksOf = (body, taken) => [
  ...(asksToOpen(body)
    ? [
        risk(
          'open_to_anybody',
          'Anybody can open the next ones without signing in, when nobody says otherwise.',
        ),
      ]
    : []),
  ...nextNetwork(body, stateIn(taken)),
  note(
    'from_now_on',
    'For the next ones only, those of pull requests included.',
  ),
];

export const cloneRisks: RisksOf = (_body, taken) => [
  ...shared(stateIn(taken)),
  MAY_GROW,
  note(
    'uses_room',
    'New applications start and stay, without data, and use room on the cluster.',
  ),
];

export const cloneWithDataRisks: RisksOf = (body, taken) => [
  ...realData(body),
  ...shared({ shares: stateIn(taken).shares }),
  REACHES_OUT,
  MAY_GROW,
];

export const retryCloneRisks: RisksOf = (body, taken) => [
  ...vouched(body),
  ...(taken.includes('real data') ? [REACHES_OUT] : []),
  MAY_GROW,
  note(
    'starts_again',
    'What stopped is started again, on the data it has now.',
  ),
];

export const copyDataAgainRisks: RisksOf = (body, taken) => [
  risk('data_deleted', 'What the copy has now is deleted.'),
  ...realData(body, stateFrom(taken)?.startsEmpty),
  REACHES_OUT,
  MAY_GROW,
];

export const giveUpCloneRisks: RisksOf = () => [
  risk(
    'data_deleted',
    'Everything made for this copy is deleted, with its data.',
  ),
];

const WORKFLOWS = note(
  'repositories_change',
  'Flui adds its workflow to the repositories you name, or takes it out.',
);

/** After how long the instances of closed pull requests go, and what becomes of their data. */
function removals({ lastBackup, removeAfterHours }: StackState): ActionRisk {
  const hours = removeAfterHours === 1 ? '1 hour' : `${removeAfterHours} hours`;
  const which = removeAfterHours
    ? `pull requests closed for ${hours}`
    : 'closed pull requests';
  return risk(
    'instances_deleted',
    lastBackup
      ? `Instances of ${which} go once PostgreSQL and MariaDB are backed up. The rest of their data goes, and some go without a backup.`
      : `Instances of ${which} go with their data, some of them at once.`,
  );
}

const readsComments = ({ open: isOpen }: StackState): ActionRisk =>
  isOpen
    ? risk(
        'addresses_in_comments',
        'Anybody who has the address can open them without signing in. Whoever can read the repository reads it in the comments.',
      )
    : note(
        'addresses_in_comments',
        'Whoever can read the repository reads the addresses in the comments. Opening one takes a sign-in.',
      );

const KEPT_DELETED = risk(
  'instances_deleted',
  'Instances past their end whose last backup has not begun are deleted now, without it.',
);
const noLastBackup = ({ losesKept }: StackState): ActionRisk =>
  note(
    'no_last_backup',
    `${losesKept ? 'The others' : 'They'} go without a last backup.`,
  );

export const previewsRisks: RisksOf = (body, taken) => {
  const said = fieldsOf(body);
  const names = [said.setUp, said.takeAway].some((list) =>
    Array.isArray(list) ? list.length > 0 : isOn(list),
  );
  const workflows = names ? [WORKFLOWS] : [];
  // Also with all the rest off: one asked for by hand goes by it.
  const rewritten =
    said.onForcePush === 'recreate'
      ? [
          risk(
            'data_deleted',
            'The data in one is deleted when the history of its pull request is rewritten.',
          ),
        ]
      : [];
  const now = stateIn(taken);
  const kept = now.losesKept ? [KEPT_DELETED] : [];
  if (!SWITCHES.some((name) => isOn(said[name]))) {
    return [
      ...kept,
      ...rewritten,
      ...workflows,
      note(
        'turned_off',
        now.losesKept
          ? 'Flui stops doing it by itself.'
          : 'Flui stops doing it by itself. The instances there are stay until they end.',
      ),
      ...(now.stopsLastBackup ? [noLastBackup(now)] : []),
    ];
  }
  const makes = isOn(said.create) || isOn(said.recreate);
  const builds = makes || isOn(said.update);
  return [
    ...kept,
    ...(isOn(said.remove) ? [removals(now)] : []),
    ...rewritten,
    ...(now.open && !isOn(said.comment)
      ? [
          risk(
            'open_to_anybody',
            'Anybody who has the address of one can open it, without signing in.',
          ),
        ]
      : []),
    ...(isOn(said.comment) ? [readsComments(now)] : []),
    ...(builds && now.forks
      ? [
          risk(
            'code_of_anybody',
            'Code of pull requests from forks runs too, on the cluster set for forks.',
          ),
        ]
      : []),
    ...shared(now, 'They use'),
    ...reaches(now, 'They'),
    ...(builds
      ? [
          note(
            'uses_room',
            'They use room on the cluster and the build minutes of the repositories.',
          ),
        ]
      : []),
    ...(makes ? [MAY_GROW] : []),
    note(
      'in_your_name',
      'Flui does it by itself from now on, in your name, until somebody turns it off.',
    ),
    ...(now.stopsLastBackup && !isOn(said.remove) ? [noLastBackup(now)] : []),
    ...(now.lastBackup && !isOn(said.remove)
      ? [
          note(
            'backed_up_first',
            'PostgreSQL and MariaDB of one are backed up before Flui removes it by itself. Some go without a backup.',
          ),
        ]
      : []),
    ...workflows,
  ];
};

export const askPreviewRisks: RisksOf = (body, taken) => {
  const now = stateIn(taken);
  return [
    ...vouched(body, 'and runs the last commit on it, migrations included'),
    ...(now.losesRewritten
      ? [
          risk(
            'data_deleted',
            'If its history was rewritten, the data in it is deleted.',
          ),
        ]
      : []),
    ...newBackup(taken),
    ...(now.forks
      ? [
          risk(
            'code_of_anybody',
            'If it comes from a fork, code of its author runs on the cluster set for forks.',
          ),
        ]
      : []),
    ...shared(now),
    ...reaches(now),
    MAY_GROW,
    note(
      'uses_room',
      'It is built on GitHub, then uses room on the cluster until it ends.',
    ),
  ];
};

export const allowForksRisks: RisksOf = () => [
  risk(
    'code_of_anybody',
    'Code of anybody who can open a pull request runs on that cluster, in your name.',
  ),
  risk(
    'reaches_the_cluster',
    'If it gets out of its container, it reaches the servers, applications and keys there.',
  ),
];

export const stopForksRisks: RisksOf = (_body, taken) => [
  note(
    'from_now_on',
    `No new ones from now on. The instances there are stay until their end${stateIn(taken).removesClosed ? ', or until their pull request is closed' : ''}.`,
  ),
];
