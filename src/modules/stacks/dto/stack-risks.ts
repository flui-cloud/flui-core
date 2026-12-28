import {
  type ActionRisk,
  type RisksOf,
  note,
  risk,
} from '../../action-cycle/action-risks.core';
import { LAST_BACKUP_DAYS } from '../../backups/utils/last-backup.util';
import { asksToOpen } from '../core/instance-settings.core';
import { stopsOriginal } from '../data/real/real-data.core';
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

const open = (body: unknown): ActionRisk[] => (asksToOpen(body) ? [OPEN] : []);

const vouched = (body: unknown): ActionRisk[] =>
  vouchesForData(body)
    ? [
        risk(
          'data_not_checked',
          'You say its data is good. Flui cannot check it, and starts on it again.',
        ),
      ]
    : [];

/** The backup taken for it meanwhile, which no argument of the request says. */
const newBackup = (taken: readonly string[]): ActionRisk[] =>
  taken.some((id) => id.startsWith('new backup ')) ? [DATA_COPIED] : [];

function realData(body: unknown): ActionRisk[] {
  const { withoutAnonymization, dataKeys, uncheckedBackups } = fieldsOf(body);
  const lines = [
    isOn(withoutAnonymization)
      ? risk(
          'data_copied_as_it_is',
          "People's data is copied as it is, names and addresses included. Whoever may use the copy can read it.",
        )
      : DATA_COPIED,
  ];
  const keys = Array.isArray(dataKeys) ? (dataKeys as Fields[]) : [];
  if (keys.some((k) => k?.use === 'original')) {
    lines.push(
      risk('keys_copied', 'The keys that protect some of it are copied too.'),
    );
  }
  if (isOn(uncheckedBackups)) {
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

export const importRisks: RisksOf = () => [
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

export const instanceRisks: RisksOf = (body) => [
  ...open(body),
  note(
    'uses_room',
    'It starts without data and uses room on the cluster until it ends.',
  ),
];

export const instanceWithDataRisks: RisksOf = (body) => [
  ...realData(body),
  ...open(body),
];

export const changeInstanceRisks: RisksOf = (body, taken) => [
  ...vouched(body),
  ...newBackup(taken),
  isOn(fieldsOf(body).expiresAt)
    ? note('new_end', 'It lasts until the new date.')
    : note(
        'released_again',
        'Its components are released again, at the versions given.',
      ),
];

export const retryInstanceRisks: RisksOf = (body, taken) => {
  const backup = newBackup(taken);
  return [
    ...vouched(body),
    ...backup,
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

export const emptyInstanceRisks: RisksOf = () => [EMPTIED];

export const restoreInstanceRisks: RisksOf = () => [
  risk(
    'data_deleted',
    'Everything written in it since the data was saved is deleted.',
  ),
];

export const replaceDataRisks: RisksOf = (body) => [EMPTIED, ...realData(body)];

export const sleepRisks: RisksOf = () => [
  note('stops', 'All of it stops, until somebody visits it or wakes it.'),
];

export const wakeRisks: RisksOf = () => [
  risk(
    'may_add_a_server',
    'If there is no room, a server may be added, and paid for.',
  ),
];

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

export const instanceDefaultsRisks: RisksOf = (body) => [
  ...(asksToOpen(body)
    ? [
        risk(
          'open_to_anybody',
          'Anybody can open the next ones without signing in, when nobody says otherwise.',
        ),
      ]
    : []),
  note(
    'from_now_on',
    'For the next ones only, those of pull requests included.',
  ),
];

export const cloneRisks: RisksOf = () => [
  note(
    'uses_room',
    'New applications start and stay, without data, and use room on the cluster.',
  ),
];

export const cloneWithDataRisks: RisksOf = (body) => [
  ...realData(body),
  REACHES_OUT,
];

export const retryCloneRisks: RisksOf = (body, taken) => [
  ...vouched(body),
  ...(taken.includes('real data') ? [REACHES_OUT] : []),
  note(
    'starts_again',
    'What stopped is started again, on the data it has now.',
  ),
];

export const copyDataAgainRisks: RisksOf = (body) => [
  risk('data_deleted', 'What the copy has now is deleted.'),
  ...realData(body),
  REACHES_OUT,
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

export const previewsRisks: RisksOf = (body, taken) => {
  const said = fieldsOf(body);
  const names = [said.setUp, said.takeAway].some((list) =>
    Array.isArray(list) ? list.length > 0 : isOn(list),
  );
  const workflows = names ? [WORKFLOWS] : [];
  if (!SWITCHES.some((name) => isOn(said[name]))) {
    return [
      ...workflows,
      note(
        'turned_off',
        'Flui stops doing it by itself. The instances there are stay until they end.',
      ),
    ];
  }
  return [
    ...(isOn(said.remove)
      ? [
          risk(
            'instances_deleted',
            isOn(said.lastBackup)
              ? 'Instances of closed pull requests go once their PostgreSQL and MariaDB databases are backed up; the rest of their data goes with them.'
              : 'Instances of closed pull requests go with their data, some of them at once.',
          ),
        ]
      : []),
    ...(said.onForcePush === 'recreate'
      ? [
          risk(
            'data_deleted',
            'The data in one is deleted when the history of its pull request is rewritten.',
          ),
        ]
      : []),
    ...(taken.some((id) => id.startsWith('open previews'))
      ? [
          risk(
            'open_to_anybody',
            'Anybody who has the address of one can open it, without signing in.',
          ),
        ]
      : []),
    ...(['create', 'update', 'recreate'].some((name) => isOn(said[name]))
      ? [
          risk(
            'uses_room',
            'They use room on the cluster and the build minutes of the repositories.',
          ),
        ]
      : []),
    note(
      'in_your_name',
      'Flui does it by itself from now on, in your name, until somebody turns it off.',
    ),
    ...workflows,
  ];
};

export const askPreviewRisks: RisksOf = (_body, taken) => [
  ...newBackup(taken),
  note(
    'uses_room',
    'It is built on GitHub, then uses room on the cluster until it ends.',
  ),
];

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

export const stopForksRisks: RisksOf = () => [
  note(
    'from_now_on',
    'No new ones from now on. The instances there are stay until their end.',
  ),
];
