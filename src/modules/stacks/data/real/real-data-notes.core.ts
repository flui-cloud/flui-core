import { type CopyNote, noteOf } from '../../core/copy-notes.core';
import { otherNewSecretsOf, factsOf } from '../../core/data-keys.core';
import type {
  StackSnapshot,
  SnapshotComponent,
} from '../../core/stack-snapshot.core';
import { brokerOf, readsOriginal } from '../definitions/definitions.core';
import {
  holdsData,
  sharedBy,
  StepPlan,
  dataOf,
  occasionIn,
  workedOnBy,
} from '../instance-data.core';
import { ROOM_MINUTES } from '../step-job.core';
import { type RealDataTarget } from './real-data-target.core';
import type { LookedAt } from './real-data-look.service';
import { inMemoryOnly, whyNeverCopied } from './engines/engines.core';
import { outsideServicesIn } from './outside-services.core';
import { type ForeseenRealData, momentLabel } from './real-data.core';

const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ');
const labels = (all: SnapshotComponent[]) => quoted(all.map((c) => c.label));
const ADDS_SERVERS =
  ' This cluster adds servers by itself, so one may be added meanwhile, and it is paid for.';

/**
 * Copying again throws away every volume of the copy, whatever is chosen for
 * each, and all of it stops, so what is in memory goes too. Those said with
 * their backup are left out.
 */
export function replacedIn(
  { uncheckedBackups }: Pick<ForeseenRealData, 'uncheckedBackups'>,
  snapshot: StackSnapshot,
): CopyNote[] {
  const inMemory = inMemoryOnly(snapshot);
  const gone = snapshot.components.filter(
    (c) =>
      (holdsData(c) || inMemory.includes(c)) &&
      !uncheckedBackups.includes(c.label),
  );
  if (!gone.length) return [];
  return [
    noteOf(
      'data_replaced',
      `What is in ${labels(gone)} of this copy now is removed first, and does not come back.`,
    ),
  ];
}

/** What is copied has to say so when it is not all of one moment. */
export function momentsIn(
  { databases, keys }: Pick<ForeseenRealData, 'databases' | 'keys'>,
  { components }: StackSnapshot,
): CopyNote[] {
  const past = databases.filter((d) => d.backup);
  if (!past.length) return [];
  const noted = [
    noteOf(
      'older_tables',
      `The tables of ${quoted(past.map((d) => d.name))} are as they were then, and the code that runs on them is not. Where it needs newer ones, a step that runs on \`restored\` has to change them.`,
    ),
  ];
  const brokers = components.filter((c) => readsOriginal(brokerOf(c)));
  if (brokers.length) {
    noted.push(
      noteOf(
        'not_one_moment',
        `What is set up in ${labels(brokers)} is as it is now.`,
      ),
    );
  }
  if (new Set(databases.map((d) => d.backup?.dataAt)).size > 1) {
    const each = databases.map(({ name, backup }) => {
      const then = backup ? `was on ${momentLabel(backup.dataAt)}` : 'is now';
      return `"${name}" is as it ${then}`;
    });
    noted.push(
      noteOf(
        'not_one_moment',
        `What is copied is not all of one moment: ${each.join(', ')}. What one says of the other may not match.`,
      ),
    );
  }
  if (keys.some((k) => k.use !== 'new')) {
    noted.push(
      noteOf(
        'data_may_be_unreadable',
        'The keys of the original are those it has today. If one was changed after the backup, what was written with the one before cannot be read.',
      ),
    );
  }
  return noted;
}

/** What a person has to know of one that is copied, with its name. */
export function aboutDatabase(
  label: string,
  {
    noted = [],
    isUnchecked,
    leftOut,
    database,
  }: Pick<LookedAt, 'noted' | 'isUnchecked' | 'leftOut' | 'database'>,
  /** The copy is there already, so what is in it goes first. */
  isMade: boolean,
): CopyNote[] {
  const all = [...noted];
  if (isUnchecked) {
    const first = isMade
      ? ' Even so, what is in this copy now is removed first, and does not come back.'
      : '';
    all.push(
      noteOf(
        isMade ? 'data_replaced' : 'unchecked_backup',
        `nobody can tell whether it fits before it is loaded. If it does not, the load is stopped and this database is left without data.${first}`,
      ),
    );
  }
  const said = all.map((n) => noteOf(n.code, `"${label}": ${n.message}`));
  if (leftOut.length) {
    said.push(
      noteOf(
        'left_out',
        `"${label}": only the database "${database}" is copied. These of the same server are not: ${leftOut.join(', ')}.`,
      ),
    );
  }
  return said;
}

/** Where what is copied still says the original is. */
export function aboutLinks(
  snapshot: StackSnapshot,
  taken: SnapshotComponent[],
  isPermanent: boolean,
): CopyNote[] {
  const noted: CopyNote[] = [];
  for (const component of snapshot.components) {
    const { copied, address } = factsOf(component, snapshot) ?? {};
    const own = dataOf(component, snapshot);
    if (!own.some((c) => taken.includes(c))) continue;
    if (copied) {
      noted.push(
        noteOf('links_to_original', `"${component.label}": ${copied}`),
      );
    }
    if (address && isPermanent) {
      const settings = address.settings
        .map((s) => address.write(s, 'https://<its address>'))
        .join(' ');
      noted.push(
        noteOf(
          'signs_in_to_original',
          `"${component.label}": its data says that it answers where the original does, and whoever signs in there signs in to the original. As soon as the copy has an address, and before anybody uses it, put this in ${address.variable}, ahead of anything it holds already: ${settings}`,
        ),
      );
    }
  }
  return noted;
}

/**
 * With some of the data copied and some empty, a step is run for the one or
 * the other. Which are not run at all because of that, and why.
 */
export function skippedIn(
  snapshot: StackSnapshot,
  plans: ReadonlyMap<string, StepPlan>,
  taken: SnapshotComponent[],
): CopyNote[] {
  const isTaken = (c: SnapshotComponent) => taken.includes(c);
  return snapshot.components.flatMap((component) =>
    (plans.get(component.applicationId)?.steps ?? []).flatMap((step) => {
      const { name, on } = step;
      const occasion = occasionIn(step, component, snapshot, isTaken);
      if (on.includes(occasion)) return [];
      const data = workedOnBy(step, component, snapshot);
      const empty = data.filter((c) => c !== component && !isTaken(c));
      const what = `The step "${name}" of "${component.label}" will not run:`;
      if (occasion === 'empty' && on.includes('restored')) {
        return [
          noteOf(
            'steps_skipped',
            `${what} it is only for copied data, and ${labels(data)} starts empty.`,
          ),
        ];
      }
      if (occasion === 'restored' && on.includes('empty') && empty.length) {
        return [
          noteOf(
            'steps_skipped',
            `${what} it is only for new data, and its component also reads ${labels(data.filter(isTaken))}, which is copied. ${labels(empty)} starts without what the step would put there. Name the database it works on in the \`service\` of its \`verify\`, or add \`restored\` to its \`on\`.`,
          ),
        ];
      }
      return [];
    }),
  );
}

export function notesFor(
  target: RealDataTarget,
  foreseen: ForeseenRealData,
  dumped: boolean,
  addsServers: boolean,
): CopyNote[] {
  const { snapshot } = target;
  return [
    ...howItGoes(foreseen, dumped, addsServers),
    ...whatItReaches(target),
    ...whatIsLeft(snapshot, foreseen),
    ...aboutBrokers(snapshot, foreseen),
    ...aboutPeople(foreseen),
    ...aboutKeys(snapshot, foreseen),
  ];
}

const howItGoes = (
  { stop }: ForeseenRealData,
  dumped: boolean,
  addsServers: boolean,
): CopyNote[] => [
  stop?.possible
    ? noteOf(
        'original_untouched',
        'Nothing is written in the original. Its applications go on, unless you choose on purpose that they stop for it.',
      )
    : noteOf(
        'original_untouched',
        'Nothing is written in the original, and its applications go on.',
      ),
  ...(dumped
    ? [
        noteOf(
          'copy_may_stop',
          'A PostgreSQL or MariaDB database is read in one go, as it is at one moment. An application that has to change its tables meanwhile goes first, and the copy ends.',
        ),
      ]
    : []),
  noteOf(
    'kept_apart_until_ready',
    'Until the data is copied, prepared and checked, nothing of the copy runs but what holds data, its brokers and the steps that prepare the data, and it has no address. Nobody can release, start or open anything in it. If any of it fails, what was copied is removed.',
  ),
  noteOf(
    addsServers ? 'may_add_server' : 'needs_room',
    `Copying needs room on one of the servers. When none has it, the copy waits for up to ${ROOM_MINUTES} minutes and is then given up.${addsServers ? ADDS_SERVERS : ''}`,
  ),
];

function whatItReaches({
  snapshot,
  versions,
  permanent,
}: RealDataTarget): CopyNote[] {
  const outside = outsideServicesIn(snapshot);
  const noted = [
    ...(permanent
      ? [
          noteOf(
            'acts_outside',
            'After that nothing keeps the copy apart. Once it runs, it can send email, take payments and call any other outside service with the real data in it. Look at its settings for such services before you make it.',
          ),
          ...(outside
            ? [
                noteOf(
                  'acts_outside',
                  `By their names, these settings are for such services: ${outside}.`,
                ),
              ]
            : []),
        ]
      : [
          noteOf(
            'cut_off',
            'From then on, for as long as it exists, the copy reaches neither the internet nor what the stack shares.',
          ),
        ]),
  ];
  if (versions.some((v) => v.from === 'pull_request')) {
    noted.push(
      noteOf(
        'pull_request_code',
        'It runs a pull request. A commit pushed there later does not run on this data by itself: a person asks for it.',
      ),
    );
  }
  const shared = [...new Set(snapshot.components.flatMap(sharedBy))];
  if (shared.length) {
    const names = quoted(shared);
    noted.push(
      permanent
        ? noteOf(
            'shares_with_original',
            `The steps that prepare the data find ${names} not answering. Once the copy runs it uses ${names} together with the original.`,
          )
        : noteOf('cut_off', `Its code finds ${names} not answering.`),
    );
  }
  return noted;
}

function whatIsLeft(
  snapshot: StackSnapshot,
  { startsEmpty, databases }: ForeseenRealData,
): CopyNote[] {
  const noted: CopyNote[] = [];
  if (snapshot.installs.length && databases.length) {
    noted.push(
      noteOf(
        'accounts_of_original',
        'People sign in to what came from the catalog with the accounts and passwords of the original.',
      ),
    );
  }
  if (startsEmpty.length) {
    noted.push(
      noteOf(
        'starts_empty',
        `The data of ${quoted(startsEmpty)} is not copied, and starts empty.`,
      ),
    );
  }
  const inMemory = inMemoryOnly(snapshot);
  if (inMemory.length) {
    noted.push(
      noteOf(
        'starts_empty',
        `${labels(inMemory)} keeps its data in memory only, so in the copy it starts empty.`,
      ),
    );
  }
  return noted;
}

function aboutBrokers(
  snapshot: StackSnapshot,
  { databases }: ForeseenRealData,
): CopyNote[] {
  const noted: CopyNote[] = [];
  const brokers = snapshot.components.filter((c) => readsOriginal(brokerOf(c)));
  if (brokers.length) {
    const without = brokers.filter(
      (c) => !databases.some((d) => d.name === c.label),
    );
    const some =
      without.length < brokers.length ? ` in ${labels(without)}` : '';
    const bare = without.length
      ? `, without messages or reading positions${some}`
      : '';
    noted.push(
      noteOf(
        'broker_setup',
        `What is set up in ${labels(brokers)} comes along when you may copy data of it too${bare}.`,
      ),
    );
  }
  for (const c of brokers) {
    const why = whyNeverCopied(c);
    if (why && brokerOf(c) !== 'debezium') {
      noted.push(
        noteOf(
          'messages_not_copied',
          `The messages of "${c.label}" cannot be copied: ${why}`,
        ),
      );
    }
  }
  return noted;
}

function aboutPeople({
  databases,
  notAnonymized,
}: ForeseenRealData): CopyNote[] {
  const noted: CopyNote[] = [];
  if (databases.some((d) => d.anonymizedBy.length)) {
    noted.push(
      noteOf(
        'anonymizing_declared',
        'Flui knows that a step is declared as anonymizing and that its check passes, and nothing more of what is left in the data. The names of the roles of a PostgreSQL are never changed: they come as they are in the original.',
      ),
    );
  }
  if (notAnonymized.length) {
    noted.push(
      noteOf(
        'not_anonymized',
        `The data of ${quoted(notAnonymized)} stays as it is in the original, names and addresses of people included.`,
      ),
    );
  }
  return noted;
}

function aboutKeys(
  snapshot: StackSnapshot,
  { keys }: ForeseenRealData,
): CopyNote[] {
  const noted: CopyNote[] = [];
  for (const { component, variable, use } of keys) {
    if (use === 'new') {
      noted.push(
        noteOf(
          'data_unreadable',
          `${variable} of "${component}" is new in the copy: what the original wrote with its own can no longer be read there. Delete it in a step that runs on \`restored\`, write it again with \`reencrypt\`, or take the original along.`,
        ),
      );
    }
    if (use === 'original') {
      noted.push(
        noteOf(
          'keys_of_original',
          `The copy is given the ${variable} of "${component}" of the original: whoever reads the copy can read what it protects. It keeps it until it is removed, even when the data is taken away.`,
        ),
      );
    }
  }
  const others = otherNewSecretsOf(snapshot);
  if (others.length) {
    const named = others
      .map((o) => `${o.variable} of "${o.component}"`)
      .join(', ');
    noted.push(
      noteOf(
        'data_may_be_unreadable',
        `These are new in the copy too: ${named}. Flui does not take them for keys of the data. If the application encrypts with one of them, what the original wrote with it cannot be read there.`,
      ),
    );
  }
  return noted;
}
