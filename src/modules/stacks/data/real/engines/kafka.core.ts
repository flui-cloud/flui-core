/* eslint-disable sonarjs/publicly-writable-directories --
   The paths are inside a container nobody else is in. */
import { DATA_COPY_IMAGE } from '../../../../../config/platform-images.config';
import type { KafkaClient } from '../../../../../kafka-client';
import { KafkaAdapter } from '../../../../database-console/engine/kafka.adapter';
import { type CopyText, piecesOf } from '../../../core/copy-text.core';
import { NothingCame, atMost } from '../../definitions/definitions.core';
import { STEP_MINUTES } from '../../step-job.core';
import { sizeLabel } from '../real-data.core';
import {
  CopyRefused,
  EngineCopy,
  EngineFacts,
  EngineSource,
  aFewAtATime,
  counted,
  saidIn,
} from './engine-copy';
import { KAFKA_SCRIPT } from './kafka-script.core';
import {
  MOST_MINUTES,
  ROOM,
  SOURCE,
  UNREACHABLE,
  byPython,
  whyStopped,
} from './python-copy.core';
import { noteOf } from '../../../core/copy-notes.core';

const PORT = 9092;
const MIB = 1024 ** 2;
/** Where the image writes unless it is told. */
const LOGS = '/tmp/kraft-combined-logs';

/** Less than half of what was measured with half a processor. */
const BYTES_PER_SECOND = 10 * MIB;
/** The same for messages that were sent one at a time. */
const MESSAGES_PER_SECOND = 3400;

/** Where Kafka Connect keeps its connectors unless it is told, and the variables that tell it. */
const CONNECT = ['connect-configs', 'connect-offsets', 'connect-status'];
const KEPT_BY_CONNECT = /(?:^|_)(?:CONFIG|OFFSET|STATUS)_STORAGE_TOPIC$/;

/** The topics in which a Kafka Connect of the stack keeps what it runs: with them, that of the copy would run it too. */
export function topicsOfConnect({
  components,
  installs,
}: EngineSource['stack']): string[] {
  const written = (text: CopyText): string =>
    piecesOf(text)
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p.put === 'slug') {
          return components.find((c) => c.applicationId === p.app)?.slug ?? '';
        }
        return p.put === 'install'
          ? (installs.find((i) => i.id === p.install)?.slug ?? '')
          : '';
      })
      .join('');
  const told = components.flatMap((c) =>
    c.variables.flatMap(({ name, text }) =>
      text && KEPT_BY_CONNECT.test(name) ? [written(text)] : [],
    ),
  );
  return [...new Set([...CONNECT, ...told])];
}

/** What the topic with the connectors of any other Kafka Connect is usually called. */
const NAMED_FOR_CONNECT = new RegExp(
  [
    String.raw`(?:^|[._-])(?:k?connect(?:ors?)?|debezium)[._-](?:.*[._-])?configs?$`,
    String.raw`^mm2-configs\..+\.internal$`,
    '^__amazon_msk_connect_configs_',
  ].join('|'),
  'i',
);
const PASSWORDS =
  'because a Kafka Connect outside of this stack keeps its connectors there, and their settings may have passwords in them';

interface Topic {
  name: string;
  messages: number;
  partitions: number;
  onArrival: boolean;
}

async function topicsOf(client: KafkaClient, left: string[]): Promise<Topic[]> {
  const { brokers } = await client.clusterInfo();
  if (brokers.length !== 1) {
    throw new CopyRefused(
      `It runs on ${brokers.length} servers. Flui copies the messages of a Kafka that runs on one.`,
    );
  }
  const all = (await client.listTopics()).filter(
    (t) => !t.internal || NAMED_FOR_CONNECT.test(t.name),
  );
  try {
    atMost('kafka', {
      topic: all.length,
      partition: all.reduce((n, t) => n + t.partitions, 0),
    });
  } catch (error) {
    if (error instanceof NothingCame) throw new CopyRefused(error.message);
    throw error;
  }
  const names = all.map((t) => t.name).filter((name) => !left.includes(name));
  return aFewAtATime(names, async (name) => {
    const { partitions, configs } = await client.describeTopic(name);
    const type = configs.find((c) => c.name === 'message.timestamp.type');
    return {
      name,
      partitions: partitions.length,
      messages: partitions.reduce(
        (n, p) => n + Number(p.high ?? 0) - Number(p.low ?? 0),
        0,
      ),
      onArrival: type?.value === 'LogAppendTime',
    };
  });
}

/** What each partition takes on the disk, as `du` lists the folders. */
async function sizesIn(
  { ask, env }: EngineSource,
  topics: Topic[],
): Promise<number> {
  const at = env.get('KAFKA_LOG_DIRS')?.split(',')[0].trim() || LOGS;
  const said = await ask([
    'sh',
    '-c',
    'cd "$1" && du -sk -- */ 2> /dev/null; exit 0',
    'sh',
    at,
  ]);
  const wanted = new Set(
    topics.flatMap((t) =>
      Array.from({ length: t.partitions }, (_, p) => `${t.name}-${p}`),
    ),
  );
  const bytes = said.split('\n').reduce((sum, line) => {
    const [, size, folder] = /^(\d+)\s+(.+)\/$/.exec(line.trim()) ?? [];
    return wanted.has(folder) ? sum + Number(size) * 1024 : sum;
  }, 0);
  if (!bytes && topics.some((t) => t.messages)) {
    throw new Error(`Nothing was found in ${at}`);
  }
  return bytes;
}

async function look(source: EngineSource): Promise<EngineFacts> {
  const connect = topicsOfConnect(source.stack);
  const found = await source.through(source.port, async (port) => {
    const client = new KafkaAdapter().connect({ host: '127.0.0.1', port });
    try {
      return await topicsOf(client, connect);
    } finally {
      await client.close();
    }
  });
  const isOther = ({ name }: Topic) => NAMED_FOR_CONNECT.test(name);
  const others = found.filter(isOther).map((t) => t.name);
  const all = found.filter((t) => !isOther(t));
  const topics = all.filter((t) => !t.onArrival);
  const arrival = all.filter((t) => t.onArrival).map((t) => t.name);
  const bytes = await sizesIn(source, topics);
  const messages = topics.reduce((n, t) => n + t.messages, 0);
  const minutes = Math.ceil(
    (bytes / BYTES_PER_SECOND + messages / MESSAGES_PER_SECOND) / 60,
  );
  if (minutes > MOST_MINUTES) {
    throw new CopyRefused(
      `It has up to ${counted(messages, 'message')}, ${sizeLabel(bytes)}. Copying them may take ${minutes} minutes, and a copy has to end within ${STEP_MINUTES}. Leave them out, or remove what is no longer needed first.`,
    );
  }
  return {
    database: counted(topics.length, 'topic'),
    own: false,
    tables: 0,
    bytes,
    major: null,
    leftOut: [],
    noted: [
      noteOf(
        'what_is_copied',
        `it has up to ${counted(messages, 'message')} in ${counted(topics.length, 'topic')}, read once while the original runs, up to the last one there is when the copy begins. They keep their order, keys, headers, partitions and times. What a transaction took back is not copied, nor what comes after one that is still open by then.`,
      ),
      noteOf(
        'work_done_again',
        'what reads them in the copy goes on from where it was in the original, so what waited there is done again: email is sent, charges are made and other services are called, wherever the copy can reach them.',
      ),
      noteOf(
        'left_out',
        'the readers of the original keep their places, and nothing is written there. Its access rules are not copied, nor the connectors that write to it: those are made again, stopped.',
      ),
      ...(arrival.length
        ? [
            noteOf(
              'messages_not_copied',
              `these topics are made without their messages, because they give each one the time it arrives and those of the original would be lost: ${arrival.join(', ')}.`,
            ),
          ]
        : []),
      ...(others.length
        ? [
            noteOf(
              'messages_not_copied',
              `these topics are made without their messages, ${PASSWORDS}: ${others.join(', ')}.`,
            ),
          ]
        : []),
      noteOf(
        'messages_not_copied',
        'a compressed topic some messages were removed from may have to be left without the others, when a reader stopped right among them. The copy says which.',
      ),
      noteOf(
        'messages_not_copied',
        'one with a single partition that keeps the last message of each key may be where a Kafka Connect keeps passwords. Flui looks at what is in it first, up to 16 MB and for a few seconds. When there is more than that, or it is compressed with zstd, which Flui cannot read, it is left without its messages, and the copy says which.',
      ),
    ],
    tells: { FLUI_LEFT: [...connect, ...others].join(' ') },
    memory: { requests: 64 * MIB, limits: 256 * MIB },
    disk: { requests: 16 * MIB, limits: 64 * MIB },
    fills: Math.ceil(bytes * 1.1) + 64 * MIB,
  };
}

const REASONS = {
  cluster:
    'It runs on more than one server. Flui copies the messages of a Kafka that runs on one.',
  removed:
    'A topic of the original was removed while its messages were copied. Ask again.',
  slow: 'The original limits how much is read from it, and gave nothing for two minutes. Raise that limit while it is copied, then ask again.',
  room: ROOM,
  topics:
    'The topics of the original could not be made in the copy, so its messages have nowhere to go. Look at how it was set up, then ask again.',
  used: 'There was something in the topics of the copy already, so nothing was put there.',
  incomplete: 'Not all the messages reached the copy. Ask again.',
  source: SOURCE,
  unreachable: UNREACHABLE,
};

/** Message by message as the original keeps them, with who reads them put at the same place. */
export const KAFKA_COPY: EngineCopy = {
  defaultPort: PORT,
  image: DATA_COPY_IMAGE,
  holds: 'messages',
  emptyBecause:
    'they are work, and a copy that has them may do again what waits in them',
  look,
  signIn: () => ({}),
  files: byPython(KAFKA_SCRIPT),
  whyNot: (log) => whyStopped(log, REASONS),
  howMuch: (log) => {
    const said = (name: string) => Number(saidIn(log, name) ?? 0);
    const named = (name: string) =>
      (saidIn(log, name) ?? '').split(' ').filter(Boolean).join(', ');
    if (!saidIn(log, 'DONE')) return '';
    return [
      `${counted(said('MESSAGES'), 'message')} in ${counted(said('TOPICS'), 'topic')}, ${sizeLabel(said('BYTES'))}, and the places of ${counted(said('GROUPS'), 'group')} of readers.`,
      said('WITHOUT') &&
        `${counted(said('WITHOUT'), 'topic')} of the original not made in the copy, so without messages.`,
      named('ARRIVAL') &&
        `Without their messages, because they give each one the time it arrives: ${named('ARRIVAL')}.`,
      named('UNCLEAR') &&
        `Without their messages, because some were removed right where they begin or where a reader stopped, and the place cannot be told: ${named('UNCLEAR')}.`,
      named('STRICT') &&
        `Without their messages, because their rules changed since and the copy does not take some of what is there: ${named('STRICT')}.`,
      named('OLD') &&
        `Without their messages, because an old version wrote some of them in a way that is not copied: ${named('OLD')}.`,
      named('CONNECT') &&
        `Without their messages, ${PASSWORDS}: ${named('CONNECT')}.`,
      named('PACKED') &&
        `Without their messages, because they are compressed with zstd or in another way Flui cannot read, and a Kafka Connect may keep passwords in topics like these: ${named('PACKED')}.`,
      named('UNSEEN') &&
        `Without their messages, because they have more than the 16 MB Flui looks at, or looking at them took more than a few seconds, and a Kafka Connect may keep passwords in topics like these: ${named('UNSEEN')}.`,
      ...(saidIn(log, 'OPEN') ?? '')
        .split(' ')
        .filter(Boolean)
        .map((t) => t.split(':'))
        .map(
          ([topic, n]) =>
            `Up to ${counted(Number(n), 'message')} at the end of "${topic}" not copied, because a transaction that began before was still open.`,
        ),
      said('SHARED') &&
        `${counted(said('SHARED'), 'group')} that share a topic begin again in the copy.`,
    ]
      .filter(Boolean)
      .join(' ');
  },
};
