import {
  CopyRefused,
  DISK_FULL,
  EngineCopy,
  EngineSource,
  counted,
  saidIn,
} from './engine-copy';
import { sizeLabel } from '../real-data.core';
import { MOST_MINUTES, ROOM, byPython, whyStopped } from './python-copy.core';
import { RECEIVE_VOLUMES, SEND_VOLUMES } from './volume-scripts.core';
import { type CopyNote, noteOf } from '../../../core/copy-notes.core';

/** Where the job that writes in the copy waits for the one beside the original. */
export const VOLUMES_PORT = 7070;

const MIB = 1024 ** 2;
/** Less than half of what was measured with half a processor on each side. */
const BYTES_PER_SECOND = 25 * MIB;
const FILES_PER_SECOND = 1000;
/** Of a database with many short values, which are read out of it one by one to be searched. */
const SEARCHED_PER_SECOND = 4 * MIB;
/** Both sides keep a line for each in memory. */
const MOST_FILES = 500_000;
/** Beside what a database of the volume takes, which is copied there first. */
const SPARE = 64 * MIB;

const LOOK = [
  'set -e',
  'export LC_ALL=C',
  'for TOOL in find stat awk; do command -v "$TOOL" > /dev/null || { echo "FLUI_COPY_MISSING=$TOOL"; exit 0; }; done',
  String.raw`for AT; do find "$AT" -xdev -type d 2>&1 > /dev/null || true; done | awk '/denied/ { n++ } END { printf "FLUI_COPY_HIDDEN=%d\n", n }'`,
  'for AT; do find "$AT" -xdev -type f -exec stat -c "%s %b" {} + 2> /dev/null || true; done | awk \'',
  '{ files++; taken = $2 * 512; bytes += (taken < $1) ? taken : $1; if ($1 > most) most = $1 }',
  String.raw`END { printf "FLUI_COPY_FILES=%d\nFLUI_COPY_BYTES=%.0f\nFLUI_COPY_MOST=%.0f\n", files, bytes, most }'`,
  // Those over 10 MB: a smaller one takes no time.
  String.raw`for AT; do find "$AT" -xdev -type f -size +20480 -exec sh -c 'for F; do if [ "$(head -c 15 "$F")" = "SQLite format 3" ]; then stat -c %s "$F"; fi; done' sh {} + 2> /dev/null || true; done | awk '{ bytes += $1 } END { printf "FLUI_COPY_SEARCHED=%.0f\n", bytes }'`,
].join('\n');

const secondsFor = (files: number, bytes: number, searched: number): number =>
  bytes / BYTES_PER_SECOND +
  files / FILES_PER_SECOND +
  searched / SEARCHED_PER_SECOND;
const minutesFor = (files: number, bytes: number, searched: number): number =>
  Math.ceil(secondsFor(files, bytes, searched) / 60);
/** Of what is read a second time. A database that changed is read and searched whole again. */
const MAY_CHANGE = 0.05;

const REASONS: Record<string, string> = {
  room: ROOM,
  disk: DISK_FULL,
  unreachable:
    'What receives the files in the copy did not start in time, most likely because no server had room for it. Ask again.',
  gone: 'What receives the files in the copy stopped before it had all of them. Ask again.',
  busy: 'A SQLite database of the original was in use all the time, so no copy of it at one moment could be made. Ask again when less is written there, have the original stopped while the last changes are copied, or start its files empty.',
  waited:
    'Its files were read, and what had to be ready before the original is stopped was not in time: something else was going on in the original, or the databases of the copy did not start. The original was not stopped. Ask again.',
  moved:
    'Its files went on changing while the original was stopped, so something else writes in them. The original runs again. Ask again without stopping it, or start its files empty.',
  lost: 'What reached the copy is not what was sent, so it was not kept. Ask again.',
};

const UNKNOWN_REASONS = {
  ...REASONS,
  moved:
    'Its files went on changing while the original was stopped, so something else writes in them. The original runs again. Ask again once nothing else does, or start its files empty.',
};

const NAMED: Record<string, string> = {
  ADDRESSES: 'the address of a part of the original',
  PASSWORDS: 'a password or another secret of the original',
};
const numberIn = (log: string, name: string): number =>
  Number(saidIn(log, name) ?? 0);

/** All that has to be known of what was copied. Without one of these it is not known what the copy holds. */
const TOLD = [
  'FILES',
  'BYTES',
  'SQLITE',
  'DAMAGED',
  'CHANGED',
  'ADDRESSES',
  'PASSWORDS',
  'SEVERAL',
  'UNVERIFIED',
  'UNSEARCHED',
  'ATTRIBUTES',
];
const isTold = (log: string): boolean =>
  saidIn(log, 'DONE') === 'yes' &&
  TOLD.every((name) => /^\d+$/.test(saidIn(log, name) ?? ''));

/** How many of its files would lead a copy to the original. Empty when none does. `pass` is before the names of what an earlier one found. */
export const leadsBack = (log: string, pass = ''): string =>
  [
    ...Object.entries(NAMED).flatMap(([name, what]) => {
      const files = numberIn(log, pass + name);
      return files
        ? [`${counted(files, 'file')} ${files === 1 ? 'has' : 'have'} ${what}`]
        : [];
    }),
    ...(numberIn(log, `${pass}UNSEARCHED`)
      ? [
          `${counted(numberIn(log, `${pass}UNSEARCHED`), 'SQLite database')} could not be searched whole for them`,
        ]
      : []),
  ].join(', and ');

export const whyNotForGood = (leads: string): string =>
  `${leads}. A permanent copy could use the data of the original with that, so its files were not kept. Start them empty, or copy them into a temporary instance, which reaches nothing of the original.`;

/** Null when it did not stop for what the first pass found. */
const whyNotStoppedFor = (log: string): string | null =>
  saidIn(log, 'REFUSED') === 'leads'
    ? `The original was not stopped. ${whyNotForGood(leadsBack(log, 'FIRST_'))}`
    : null;

async function look({ ask, folders = [] }: EngineSource) {
  const said = await ask(['sh', '-c', LOOK, 'sh', ...folders]);
  if (!saidIn(said, 'BYTES')) {
    const missing = saidIn(said, 'MISSING');
    throw new CopyRefused(
      `Its image has no ${missing ? `\`${missing}\`` : 'tools'} to say how much its files take, so Flui does not copy them.`,
    );
  }
  const hidden = numberIn(said, 'HIDDEN');
  const [files, bytes, most] = ['FILES', 'BYTES', 'MOST'].map((name) =>
    numberIn(said, name),
  );
  if (files > MOST_FILES) {
    throw new CopyRefused(
      `It has ${counted(files, 'file')}, and Flui copies at most ${MOST_FILES.toLocaleString('en-US')}.`,
    );
  }
  const searched = numberIn(said, 'SEARCHED');
  const minutes = minutesFor(files, bytes, searched);
  if (minutes > MOST_MINUTES) {
    throw new CopyRefused(
      `Copying its ${counted(files, 'file')}, ${sizeLabel(bytes)}${searched ? ` with ${sizeLabel(searched)} of SQLite databases to search` : ''}, may take ${minutes} minutes, which is too near the 30 a copy may take. Leave this data out.`,
    );
  }
  return {
    database: 'all of it',
    own: false,
    tables: 0,
    bytes,
    major: null,
    leftOut: [],
    takes: Math.ceil(bytes * 1.05),
    again: Math.ceil(
      secondsFor(
        files,
        Math.max(most, searched) + bytes * MAY_CHANGE,
        searched,
      ),
    ),
    noted: [
      noteOf(
        'not_one_moment',
        `its ${counted(files, 'file')} are copied one after the other while it goes on using them. What changes meanwhile may be in the copy or not, one that is being written may be half old and half new, and they may not match what its database says. One that is renamed or moved meanwhile may be in the copy twice, under both names.`,
      ),
      noteOf(
        'original_slowed',
        'each SQLite database among them is copied as it is at one moment, and checked. Unless it keeps a write-ahead log, it is read a little at a time: a write may have to wait for a moment, and is refused if the application does not wait at all. One that is written all the time cannot be copied.',
      ),
      noteOf(
        'passwords_may_remain',
        'they are searched, with their names, for the addresses of the other parts of the original and for their passwords: whatever is marked as secret, and what databases are signed in to with. A password in an ordinary variable is not looked for, so mark it as secret first. Nor is one looked for in what is compressed or encrypted.',
      ),
      ...(hidden
        ? [
            noteOf(
              'size_unknown',
              `the application cannot read ${counted(hidden, 'folder')} of it, so there is more than Flui could count. It is copied all the same, and may take longer and need more room than is said here.`,
            ),
          ]
        : []),
    ],
    tells: {},
    memory: { requests: SPARE, limits: 512 * MIB },
    disk: { requests: 16 * MIB, limits: most + SPARE },
  };
}

/** The volumes of an application, whatever is on them, taken while it goes on using them. */
export const VOLUME_COPY: EngineCopy = {
  defaultPort: VOLUMES_PORT,
  wholeVolumes: true,
  emptyBecause:
    'its files can only be copied while it goes on using them, so they may not match what its database says',
  holds: 'approximate',
  look,
  signIn: () => null,
  files: byPython(SEND_VOLUMES),
  whyNot: (log) => whyNotStoppedFor(log) ?? whyStopped(log, REASONS),
  howMuch: (log) => {
    if (!isTold(log)) return '';
    const [databases, damaged, several, unverified, changed, attributes] = [
      'SQLITE',
      'DAMAGED',
      'SEVERAL',
      'UNVERIFIED',
      'CHANGED',
      'ATTRIBUTES',
    ].map((name) => numberIn(log, name));
    const leads = leadsBack(log);
    return [
      `${counted(numberIn(log, 'FILES'), 'file')}, ${sizeLabel(numberIn(log, 'BYTES'))}.`,
      databases &&
        `${counted(databases, 'SQLite database')}, each as it was at one moment.`,
      damaged &&
        `${counted(damaged, 'SQLite database')} ${damaged === 1 ? 'is' : 'are'} damaged in the original, and copied like that.`,
      several &&
        `${counted(several, 'SQLite database')} ${several === 1 ? 'has' : 'have'} more than one name in the original, and it could not be told which one is in use: the last of what was written may be missing, or there only in part.`,
      unverified &&
        `${counted(unverified, 'SQLite database')} could not be checked, because ${unverified === 1 ? 'it needs' : 'they need'} functions only the application has.`,
      changed &&
        `${counted(changed, 'file')} never stopped changing, and may be half old and half new, or missing.`,
      attributes && `${counted(attributes, 'attribute')} of files left behind.`,
      leads &&
        `${leads}: from a temporary instance nothing of the original can be reached.`,
    ]
      .filter(Boolean)
      .join(' ');
  },
};

/** Of no use for files that are all read again once nobody writes there. */
const WHILE_IT_RUNS = new Set<CopyNote['code']>([
  'not_one_moment',
  'original_slowed',
]);

/** The same volumes when nobody can say what is on them. */
export const UNKNOWN_VOLUME_COPY: EngineCopy = {
  ...VOLUME_COPY,
  holds: undefined,
  onlyStopped: true,
  emptyBecause:
    'Flui does not know what its files are, so it copies them only with the original stopped',
  look: async (source) => {
    const facts = await look(source);
    return {
      ...facts,
      noted: [
        noteOf(
          'data_may_be_unreadable',
          'Flui does not know what its files are. They are copied as they are once the original is stopped, and whether the copy can use them shows only when it runs. If a sign-in is kept in them, it is the one of the original.',
        ),
        ...facts.noted.filter((n) => !WHILE_IT_RUNS.has(n.code)),
      ],
    };
  },
  whyNot: (log) => whyNotStoppedFor(log) ?? whyStopped(log, UNKNOWN_REASONS),
};

export const RECEIVES_VOLUMES = byPython(RECEIVE_VOLUMES);

export interface Needles {
  /** Of every part of the original, as another reaches it. */
  addresses: string[];
  passwords: string[];
  /** Files whose settings the application of the copy does not go by, on the volume they are on. */
  settled: string[];
}

/** What the files are searched for. It stays beside the original, and in a file: what a program is started with can be read by others. */
export const needlesFile = ({
  addresses,
  passwords,
  settled,
}: Needles): string => {
  const written = (all: string[]) =>
    [...new Set(all)].map((n) => Buffer.from(n).toString('base64'));
  return JSON.stringify({
    ADDRESSES: written(addresses),
    PASSWORDS: written(passwords),
    settled,
  });
};
