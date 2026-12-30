import {
  DescribedApp,
  datastoreOf,
  proofFor,
  versionOfImage,
} from '../../../data-capabilities/data-capabilities.core';
import { LIVE_PROOFS } from '../../../data-capabilities/live-proofs';
import type { CreateTopicSpec } from '../../../../kafka-client';
import { hasLiteralSecret } from '../../core/copy-secrets.core';
import type { SnapshotComponent } from '../../core/stack-snapshot.core';

export const BROKERS = [
  'kafka',
  'nats',
  'rabbitmq',
  'debezium',
  'openbao',
] as const;
export type Broker = (typeof BROKERS)[number];

/** Who asked for the copy, and with which key: both are looked at again before anything is read. */
export interface DefinitionsAsk {
  by: string;
  keyId?: string;
}

const appOf = (c: SnapshotComponent): DescribedApp => ({
  ...(c.configuration as unknown as DescribedApp),
  imageRef: c.image.ref,
});

/** What Flui can set up in a copy of it. Null for any version it was never seen to work with. */
export function brokerOf(component: SnapshotComponent): Broker | null {
  const app = appOf(component);
  const descriptor = datastoreOf(app);
  const broker = BROKERS.find((b) => b === descriptor?.key);
  if (!broker) return null;
  const mode = broker === 'openbao' ? 'seeded' : 'definitions';
  const version = versionOfImage(app.imageRef);
  return proofFor(LIVE_PROOFS, descriptor, version, mode, 'same_cluster')
    ? broker
    : null;
}

/** Whether anything of the original is read for it. */
export const readsOriginal = (broker: Broker | null): boolean =>
  !!broker && broker !== 'openbao';

/** Whether how it is set up is on one of these volumes: Debezium keeps its connectors in Kafka. */
export const isKeptOn = (
  component: SnapshotComponent,
  stores: readonly SnapshotComponent[],
): boolean =>
  stores.includes(component) ||
  (datastoreOf(appOf(component))?.key === 'debezium' &&
    stores.some((s) => datastoreOf(appOf(s))?.key === 'kafka'));

const COMES: Record<Broker, string> = {
  kafka:
    'The topics of the original with their partitions and settings. No messages, no reading positions, no access rules.',
  nats: 'The streams of the original and their durable consumers. No messages, no reading positions, no accounts.',
  rabbitmq:
    'The queues, exchanges, bindings and policies of the original. No messages, no users or passwords, no links to other brokers.',
  debezium:
    'The connectors of the original that read a PostgreSQL of this stack, stopped, with new names, reading the database of the copy. No reading positions; passwords and every setting Flui does not know stay behind.',
  openbao:
    'Empty, opened with keys of its own, with one example secret. No secrets, keys or access rules of the original.',
};

/** A permanent copy is not given anything somebody would have to clean up. */
const OPENED =
  'Empty, opened with keys of its own. No secrets, keys or access rules of the original.';

export type Withheld = 'permission' | 'cluster';
const WHY: Record<Withheld, string> = {
  permission:
    'how the original is set up comes along only for whoever may copy its data.',
  cluster:
    'how the original is set up comes along only on the cluster it runs on.',
};

/** What a component has in it when a copy starts. Null when it keeps nothing. */
export function startsWith(
  component: SnapshotComponent,
  withheld: Withheld | null,
  permanent = false,
): string | null {
  const broker = brokerOf(component);
  if (permanent && broker === 'openbao') return OPENED;
  if (broker && !(withheld && readsOriginal(broker))) return COMES[broker];
  if (broker) return `Empty: ${WHY[withheld]}`;
  const store = datastoreOf(appOf(component));
  if (!store) return null;
  if ((BROKERS as readonly string[]).includes(store.key)) {
    return `Empty: Flui was not seen to bring along how ${store.label} of this version is set up.`;
  }
  if (store.key === 'unrecognised') {
    return 'Empty: Flui does not recognise what it keeps.';
  }
  return store.holdsData ? 'Empty: nothing of the original is in it.' : null;
}

const plain = (text: string): string => text.replaceAll('\\', '');

/** Every text in it with what it is called, names of things too. */
function* textsOf(value: unknown, name = ''): Generator<[string, string]> {
  if (typeof value === 'string') yield [name, value];
  if (value === null || typeof value !== 'object') return;
  for (const [key, inside] of Object.entries(value)) {
    if (!Array.isArray(value)) yield ['', key];
    yield* textsOf(inside, Array.isArray(value) ? name : key);
  }
}

/** A definition nobody has to be kept from: no password is written in it, in any shape Flui knows. */
export function isTellable(value: unknown, secrets: string[]): boolean {
  if (hasLiteralSecret(JSON.stringify(value) ?? '')) return false;
  const held = secrets.map(plain);
  for (const [name, text] of textsOf(value)) {
    // A quote would end what is looked at too early.
    const bare = plain(text).replace(/["']/g, '');
    if (hasLiteralSecret(name ? `${name}: ${bare}` : bare)) return false;
    if (held.some((s) => plain(text).includes(s))) return false;
  }
  return true;
}

/** Why nothing came, in words for whoever asked. It stops nothing. */
export class NothingCame extends Error {}

/** So that a copy with little memory is not filled with what it cannot hold. */
const MOST = {
  kafka: { topic: 500, partition: 2000 },
  nats: { stream: 500, 'durable consumer': 2000 },
  rabbitmq: { queue: 1000, exchange: 1000, binding: 5000, 'virtual host': 50 },
  debezium: { connector: 20 },
};

export function atMost<B extends keyof typeof MOST>(
  broker: B,
  found: Partial<Record<keyof (typeof MOST)[B], number>>,
): void {
  for (const [what, most] of Object.entries(MOST[broker])) {
    const there = found[what as keyof (typeof MOST)[B]] ?? 0;
    if (there > most) {
      throw new NothingCame(
        `The original has ${count(there, what)} and Flui brings along at most ${most}, so it starts empty.`,
      );
    }
  }
}

export interface Kept<T> {
  kept: T[];
  /** How many were left behind because a password is written in them. */
  secret: number;
}

export function withoutSecrets<T>(all: T[], secrets: string[]): Kept<T> {
  const kept = all.filter((one) => isTellable(one, secrets));
  return { kept, secret: all.length - kept.length };
}

/** Names of servers of the original, which the copy does not have. */
const OF_SERVERS = /^(?:leader|follower)\.replication\.throttled\.replicas$/;

/** The same topic on a broker with fewer servers. */
export function topicFor(
  { topic, numPartitions, replicationFactor, configs }: CreateTopicSpec,
  servers: number,
): Required<CreateTopicSpec> {
  const copies = Math.min(replicationFactor ?? 1, Math.max(servers, 1));
  return {
    topic,
    numPartitions: numPartitions ?? 1,
    replicationFactor: copies,
    configs: Object.fromEntries(
      Object.entries(configs ?? {}).filter(
        ([name, value]) =>
          !OF_SERVERS.test(name) &&
          !(name === 'min.insync.replicas' && Number(value) > copies),
      ),
    ),
  };
}

type Loose = Record<string, unknown>;
const without = (from: Loose, ...names: string[]): Loose =>
  Object.fromEntries(Object.entries(from).filter(([k]) => !names.includes(k)));

/** What the server writes there by itself. */
const ownMetadata = (metadata: unknown): Loose =>
  metadata
    ? {
        metadata: Object.fromEntries(
          Object.entries(metadata as Loose).filter(
            ([k]) => !k.startsWith('_nats.'),
          ),
        ),
      }
    : {};

const sourcesOf = (stream: Loose): Loose[] =>
  [stream.mirror, ...((stream.sources as unknown[]) ?? [])].filter(
    Boolean,
  ) as Loose[];

/** A stream filled from another server would bring its messages along. */
export const isFilledFromOutside = (stream: Loose): boolean =>
  sourcesOf(stream).some((s) => !!s.external || !!s.domain);

const fromTheStart = (source: Loose): Loose =>
  without(source, 'opt_start_seq', 'opt_start_time');

export function streamFor(stream: Loose): Loose {
  const { mirror, sources, metadata } = stream;
  return {
    ...without(stream, 'first_seq', 'sealed', 'placement', 'metadata'),
    ...ownMetadata(metadata),
    num_replicas: 1,
    ...(mirror ? { mirror: fromTheStart(mirror as Loose) } : {}),
    ...(sources ? { sources: (sources as Loose[]).map(fromTheStart) } : {}),
  };
}

/** Streams that are filled from others come after them. */
export const inOrderOfFilling = <T extends Loose>(streams: T[]): T[] =>
  [...streams].sort((a, b) => sourcesOf(a).length - sourcesOf(b).length);

/** Where it began in the original is a position too. */
export function consumerFor(consumer: Loose): Loose {
  const at = String((consumer.deliver_policy as string) ?? '');
  return {
    ...without(
      consumer,
      'opt_start_seq',
      'opt_start_time',
      'pause_until',
      'metadata',
      'num_replicas',
    ),
    ...ownMetadata(consumer.metadata),
    ...(at.startsWith('by_start') ? { deliver_policy: 'all' } : {}),
  };
}

export interface RabbitDefinitions {
  vhosts?: Loose[];
  queues?: Loose[];
  exchanges?: Loose[];
  bindings?: Loose[];
  policies?: Loose[];
  parameters?: Loose[];
  users?: Loose[];
  permissions?: Loose[];
}

const PARTS = [
  'vhosts',
  'queues',
  'exchanges',
  'bindings',
  'policies',
] as const;
/** The other parameters are links to other brokers, with the passwords to them. */
const LIMITS = new Set(['operator_policy', 'vhost-limits']);

/** Only what is listed here is ever taken: anything a later version adds stays behind. */
export function rabbitFor(
  found: RabbitDefinitions,
  user: string,
  secrets: string[],
): {
  definitions: RabbitDefinitions;
  counts: Record<(typeof PARTS)[number], number>;
  links: number;
  secret: number;
  /** What went with a virtual host that stayed behind. */
  along: number;
} {
  let secret = 0;
  let along = 0;
  const { kept: vhosts } = withoutSecrets(found.vhosts ?? [], secrets);
  const spaces = new Set(vhosts.map((v) => v.name));
  const clean = (all: Loose[] = []) => {
    const inside = all.filter((x) => !('vhost' in x) || spaces.has(x.vhost));
    along += all.length - inside.length;
    const { kept, secret: left } = withoutSecrets(inside, secrets);
    secret += left;
    return kept;
  };
  const parts = Object.fromEntries(
    PARTS.map((part) => [part, clean(found[part])]),
  ) as Record<(typeof PARTS)[number], Loose[]>;
  parts.exchanges = parts.exchanges.filter(
    ({ type }) => type !== 'x-federation-upstream',
  );
  const names = new Set(parts.queues.map(placeOf));
  const exchanges = new Set(parts.exchanges.map(placeOf));
  const builtIn = (name: unknown) =>
    !name || String(name as string).startsWith('amq.');
  // One whose queue or exchange stayed behind would stop all the others.
  parts.bindings = parts.bindings.filter((b) => {
    const { vhost, source, destination, destination_type: to } = b;
    const has = (among: Set<string>, name: unknown) =>
      builtIn(name) || among.has(placeOf({ vhost, name }));
    return (
      has(exchanges, source) &&
      (to === 'queue'
        ? names.has(placeOf({ vhost, name: destination }))
        : has(exchanges, destination))
    );
  });
  const limits = (found.parameters ?? []).filter((p) =>
    LIMITS.has(String(p.component as string)),
  );
  return {
    definitions: {
      ...parts,
      parameters: clean(limits),
      permissions: parts.vhosts
        .filter(({ name }) => name !== '/')
        .map(({ name }) => ({
          user,
          vhost: name,
          configure: '.*',
          write: '.*',
          read: '.*',
        })),
    },
    counts: Object.fromEntries(
      PARTS.map((part) => [part, parts[part].length]),
    ) as Record<(typeof PARTS)[number], number>,
    links: (found.parameters ?? []).length - limits.length,
    secret,
    along,
  };
}

const placeOf = ({ vhost, name }: Loose): string =>
  JSON.stringify([vhost, name]);

export const count = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

export const leftForSecrets = (n: number, one: string): string[] =>
  n
    ? [
        `${count(n, one)} left behind, because a password or key is written in ${n === 1 ? 'it' : 'them'}.`,
      ]
    : [];
