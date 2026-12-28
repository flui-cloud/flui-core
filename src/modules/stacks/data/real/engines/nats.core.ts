import { DATA_COPY_IMAGE } from '../../../../../config/platform-images.config';
import { sizeLabel } from '../real-data.core';
import {
  CopyRefused,
  EngineCopy,
  EngineFacts,
  EngineSource,
  counted,
  saidIn,
} from './engine-copy';
import { NATS_SCRIPT } from './nats-script.core';
import {
  ROOM,
  SOURCE,
  UNREACHABLE,
  byPython,
  whyStopped,
} from './python-copy.core';
import { noteOf } from '../../../core/copy-notes.core';

const PORT = 4222;
const MIB = 1024 ** 2;
/** Fourteen minutes, at the pace a copy with little memory can take it. */
const MOST_BYTES = 4 * 1024 * MIB;
const ASKED =
  'http://127.0.0.1:8222/jsz?accounts=1&streams=1&config=1&consumers=1';
export const OWN_ACCOUNT = '$G';

interface Stream {
  name: string;
  config: { storage: string; subjects?: string[] };
  state: { messages: number; bytes: number };
}
interface Told {
  disabled?: boolean;
  meta_cluster?: object;
  account_details?: Array<{ name: string; stream_detail?: Stream[] }>;
}

const NO_STREAMS =
  'It keeps no streams, so there are no messages to copy. Leave it empty.';
const CLUSTER =
  'It runs on more than one server. Flui copies the messages of a NATS that runs on one.';
const EVERYTHING =
  'One of its streams keeps everything that passes through it, so reading the messages would add them to it again. Give that stream the names it is for, or leave it empty.';

/** Where what is read passes, and the answers to what is asked. */
const ANSWERS = ['_INBOX.x', '_INBOX.x.1'];
/** Where a server is asked, and says what it was asked and did. */
const SAID = [
  '$JS.API.STREAM.>',
  '$JS.SNAPSHOT.>',
  '$JS.EVENT.ADVISORY.API',
  '$JS.EVENT.ADVISORY.STREAM.>',
  '$JS.EVENT.ADVISORY.CONSUMER.CREATED.>',
  '$JS.EVENT.ADVISORY.CONSUMER.DELETED.>',
];

/** Whether there is a name both stand for. */
function meet(subject: string, other: string): boolean {
  const [a, b] = [subject.split('.'), other.split('.')];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === '>' || b[i] === '>') return true;
    if (a[i] !== b[i] && a[i] !== '*' && b[i] !== '*') return false;
  }
  return a.length === b.length;
}
export const keepsAny =
  (names: string[]) =>
  (stream: { config: { subjects?: string[] } }): boolean =>
    !!stream.config.subjects?.some((s) => names.some((name) => meet(s, name)));

async function look({ ask }: EngineSource): Promise<EngineFacts> {
  const told = JSON.parse(await ask(['wget', '-qO-', ASKED])) as Told;
  if (told.meta_cluster) throw new CopyRefused(CLUSTER);
  const accounts = told.account_details ?? [];
  const streams =
    accounts.find((a) => a.name === OWN_ACCOUNT)?.stream_detail ?? [];
  const elsewhere = accounts
    .filter((a) => a.name !== OWN_ACCOUNT)
    .reduce((n, a) => n + (a.stream_detail?.length ?? 0), 0);
  if (!streams.length) throw new CopyRefused(NO_STREAMS);
  if (streams.some(keepsAny(ANSWERS))) throw new CopyRefused(EVERYTHING);
  const own = streams.filter(keepsAny(SAID)).map((s) => `"${s.name}"`);
  if (own.length) {
    throw new CopyRefused(
      `${own.join(', ')} ${own.length === 1 ? 'keeps' : 'keep'} what the server says of its own work, so reading the messages would add to it in the original. Leave the messages out, or keep only the names you need there, such as $JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.>.`,
    );
  }
  const kept = streams.filter((s) => s.config.storage === 'file');
  const inMemory = streams.filter((s) => !kept.includes(s)).map((s) => s.name);
  const sum = (of: 'bytes' | 'messages') =>
    kept.reduce((n, s) => n + s.state[of], 0);
  const bytes = sum('bytes');
  if (bytes > MOST_BYTES) {
    throw new CopyRefused(
      `Its messages take ${sizeLabel(bytes)}, and Flui copies at most ${sizeLabel(MOST_BYTES)} of them. Leave them out, or remove what is no longer needed first.`,
    );
  }
  return {
    database: counted(kept.length, 'stream'),
    own: false,
    tables: 0,
    bytes,
    major: null,
    leftOut: [],
    noted: [
      noteOf(
        'not_one_moment',
        `it has ${counted(sum('messages'), 'message')} in ${counted(kept.length, 'stream')}, read once while the original runs, each stream as it is when its turn comes. They keep their order, numbers, names, headers and times.`,
      ),
      noteOf(
        'work_done_again',
        'what reads them in the copy goes on from where it was in the original, so what waited there is done again: email is sent, charges are made and other services are called, wherever the copy can reach them.',
      ),
      noteOf(
        'left_out',
        'the readers of the original keep their places, and nothing is written there. Its accounts are not copied.',
      ),
      ...(inMemory.length
        ? [
            noteOf(
              'messages_not_copied',
              `these streams are made without their messages, because the original keeps them in memory only: ${inMemory.join(', ')}.`,
            ),
          ]
        : []),
      ...(elsewhere
        ? [
            noteOf(
              'left_out',
              `${counted(elsewhere, 'stream')} of other accounts are not copied, nor made.`,
            ),
          ]
        : []),
    ],
    tells: {},
    memory: { requests: 32 * MIB, limits: 128 * MIB },
    disk: { requests: 16 * MIB, limits: 64 * MIB },
    fills: Math.ceil(bytes * 1.1) + 64 * MIB,
  };
}

const SENT_ON =
  'their stream sends on whatever is added to it, so the copy would send them out again. Stop what writes there for a while, then ask again';
const FIXED =
  'because of how their stream is set up, they cannot be added to it as they were. Stop what writes there for a while, then ask again';

const REASONS = {
  jetstream: NO_STREAMS,
  everything: EVERYTHING,
  used: 'There was something in the streams of the copy already, so nothing was put there.',
  room: ROOM,
  incomplete: 'Not all the messages reached the copy. Ask again.',
  lost: 'A stream would be left without the last message of %s of its names, written again while it was read, and that is too many of them. Ask again when less is written there.',
  sent_on: `A stream would be left without the last message of %s of its names, written again while it was read, and that is too many of them: ${SENT_ON}.`,
  fixed: `A stream would be left without the last message of %s of its names, written again while it was read, and that is too many of them: ${FIXED}.`,
  source: SOURCE,
  unreachable: UNREACHABLE,
};

/** Each stream as its own server saves it, with who reads it put at the same place. */
export const NATS_COPY: EngineCopy = {
  defaultPort: PORT,
  image: DATA_COPY_IMAGE,
  holds: 'messages',
  emptyBecause:
    'they are work, and a copy that has them may do again what waits in them',
  look,
  signIn: () => ({}),
  files: byPython(NATS_SCRIPT),
  whyNot: (log) => whyStopped(log, REASONS),
  howMuch: (log) => {
    const said = (name: string) => Number(saidIn(log, name) ?? 0);
    if (!saidIn(log, 'DONE')) return '';
    const unsure = (saidIn(log, 'UNSURE') ?? '').replaceAll(' ', ', ');
    return [
      `${counted(said('MESSAGES'), 'message')} in ${counted(said('STREAMS'), 'stream')}, ${sizeLabel(said('BYTES'))}, with the places of their readers.`,
      said('MEMORY') &&
        `${counted(said('MEMORY'), 'stream')} without messages, because the original keeps them in memory only.`,
      said('WITHOUT') &&
        `${counted(said('WITHOUT'), 'stream')} of the original not made in the copy, so without messages.`,
      said('LATE') &&
        `${counted(said('LATE'), 'message')} ${said('LATE') === 1 ? 'was' : 'were'} written again while the stream was read, and came at its end with a new number and time.`,
      said('LOST') &&
        `${counted(said('LOST'), 'name')} written again meanwhile and left without a last message. Ask again when less is written there.`,
      said('SENT_ON') &&
        `${counted(said('SENT_ON'), 'name')} written again meanwhile and left without a last message: ${SENT_ON}.`,
      said('FIXED') &&
        `${counted(said('FIXED'), 'name')} written again meanwhile and left without a last message: ${FIXED}.`,
      unsure &&
        `Whether every message came cannot be told where each has its own time to go, or where too many were removed: ${unsure}.`,
    ]
      .filter(Boolean)
      .join(' ');
  },
};
