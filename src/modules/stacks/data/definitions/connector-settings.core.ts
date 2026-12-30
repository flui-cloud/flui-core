/** Everything of a connector that may come along. What is not here stays behind and is named. */
const SETTINGS = new Set(
  `
  connector.class tasks.max errors.max.retries errors.tolerance errors.log.enable
  errors.log.include.messages errors.retry.timeout errors.retry.delay.max.ms
  key.converter value.converter header.converter
  key.converter.schemas.enable value.converter.schemas.enable
  topic.prefix topic.delimiter topic.naming.strategy topic.heartbeat.prefix topic.transaction
  topic.creation.groups transforms predicates
  database.port database.dbname database.sslmode database.tcpKeepAlive database.query.timeout.ms
  plugin.name slot.name slot.drop.on.stop slot.max.retries slot.retry.delay.ms
  publication.name publication.autocreate.mode replica.identity.autoset.values
  schema.include.list schema.exclude.list table.include.list table.exclude.list
  column.include.list column.exclude.list message.key.columns skip.messages.without.change
  time.precision.mode decimal.handling.mode hstore.handling.mode interval.handling.mode
  binary.handling.mode money.fraction.digits schema.name.adjustment.mode
  field.name.adjustment.mode tombstones.on.delete include.unknown.datatypes
  include.schema.changes include.schema.comments provide.transaction.metadata skipped.operations
  snapshot.mode snapshot.isolation.mode snapshot.locking.mode snapshot.query.mode
  snapshot.include.collection.list snapshot.fetch.size snapshot.max.threads snapshot.delay.ms
  snapshot.lock.timeout.ms snapshot.tables.order.by.row.count
  incremental.snapshot.chunk.size incremental.snapshot.watermarking.strategy
  signal.data.collection signal.enabled.channels signal.poll.interval.ms
  notification.enabled.channels notification.sink.topic.name
  event.processing.failure.handling.mode max.batch.size max.queue.size max.queue.size.in.bytes
  poll.interval.ms heartbeat.interval.ms status.update.interval.ms xmin.fetch.interval.ms
  lsn.flush.mode flush.lsn.source read.only retriable.restart.connector.wait.ms
  `
    .trim()
    .split(/\s+/),
);

const OF_TOPICS = new Set(
  `
  include exclude partitions replication.factor cleanup.policy compression.type retention.ms
  retention.bytes delete.retention.ms min.insync.replicas max.message.bytes segment.bytes segment.ms
  `
    .trim()
    .split(/\s+/),
);
const OF_PREDICATES = new Set(['type', 'pattern', 'name']);
/** Of the transforms that come with Kafka and Debezium. */
const OF_TRANSFORMS = new Set(
  `
  type predicate negate
  regex replacement field fields include exclude whitelist blacklist renames spec format target.type
  unix.precision delimiter offset.field partition.field static.field timestamp.field topic.field
  timestamp.format topic.format schema.name schema.version header headers operation
  replace.null.with.default
  drop.tombstones delete.handling.mode delete.tombstone.handling.mode route.by.field add.fields
  add.fields.prefix add.headers add.headers.prefix drop.fields.header.name drop.fields.from.key
  drop.fields.keep.schema.compatible
  topic.regex topic.replacement key.enforce.uniqueness key.field.name key.field.regex
  key.field.replacement schema.name.adjustment.mode logical.table.cache.size
  route.topic.regex route.topic.replacement route.tombstone.on.empty.payload
  table.field.event.id table.field.event.key table.field.event.timestamp table.field.event.payload
  table.field.event.schema.version table.fields.additional.placement
  table.fields.additional.error.on.missing table.expand.json.payload
  table.json.payload.null.behavior table.op.invalid.behavior
  `
    .trim()
    .split(/\s+/),
);

/** Settings of something a person named: `transforms.<name>.regex`. */
const NAMED: Array<[RegExp, Set<string>]> = [
  [/^topic\.creation\.[A-Za-z_-]{1,40}\.(.+)$/, OF_TOPICS],
  [/^predicates\.[A-Za-z][\w-]{0,40}\.(.+)$/, OF_PREDICATES],
  [/^transforms\.[A-Za-z][\w-]{0,40}\.(.+)$/, OF_TRANSFORMS],
];
const TYPE = /^(?:transforms|predicates)\.[^.]+\.type$/;
const KNOWN_TYPE =
  /^(?:org\.apache\.kafka\.connect|io\.debezium)\.transforms\.[\w.$]+$/;
/** What the value of a setting has to look like, where any text would let more in. */
const SHAPES: Array<[RegExp, RegExp]> = [
  [TYPE, KNOWN_TYPE],
  [
    /^(?:connector\.class|topic\.naming\.strategy|(?:key|value|header)\.converter)$/,
    /^(?:org\.apache\.kafka\.connect|io\.debezium)\.[\w.$]{1,200}$/,
  ],
  [/^database\.port$/, /^(?:\d{1,5}|\$\{env:\w+\})$/],
  [/^database\.dbname$/, /^(?:[\w$-]{1,63}|\$\{env:\w+\})$/],
];

export function isKnownSetting(key: string, value: string): boolean {
  if (SHAPES.some(([of, shape]) => of.test(key) && !shape.test(value))) {
    return false;
  }
  return (
    SETTINGS.has(key) ||
    NAMED.some(([shape, known]) => known.has(shape.exec(key)?.[1]))
  );
}

/** Words Kafka and Debezium put in the name of a setting. Anything else in one was put there by a person. */
const WORDS = new Set(
  [
    ...SETTINGS,
    ...OF_TOPICS,
    ...OF_PREDICATES,
    ...OF_TRANSFORMS,
    'basic.auth.credentials.source.user.info.schema.registry.url.bearer.token',
    'database.password.sslpassword.sslcert.sslkey.sslrootcert.sslfactory.initial.statements',
    'ssl.keystore.truststore.location.key.password.certificate.chain.endpoint.identification.algorithm',
    'sasl.jaas.config.mechanism.security.protocol.kerberos.service.client.login.callback.handler.class',
    'schema.history.internal.kafka.bootstrap.servers.producer.consumer.override.admin',
    'signal.notification.sink.file.path.statement.overrides.select.static.value.literal.condition.language',
    'column.mask.hash.truncate.with.chars.length.to.propagate.source.type.datatype',
    'custom.metric.tags.converters.unavailable.placeholder.openlineage.integration.group.id',
    'config.action.reload.exactly.once.support.transaction.boundary.offsets.storage.topic',
  ].flatMap((name) => name.split('.')),
);

const OPENS =
  /^(?:transforms|predicates|topic\.creation)\.([A-Za-z_-]{1,40})\./;

/**
 * The name of a setting as it can be said: a salt, or anything else a person
 * wrote in it, may be a secret, so it ends before the first word of theirs.
 */
export function sayable(key: string): string {
  const named = OPENS.exec(key)?.[1];
  const said: string[] = [];
  for (const word of key.split('.')) {
    if (!WORDS.has(word) && word !== named) return [...said, '…'].join('.');
    said.push(word);
  }
  return said.join('.');
}
