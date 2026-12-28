/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import type { ApplicationEnvVar } from '../../../applications/interfaces/source-config.interface';
import { ENGINE_PROFILES } from '../../../database-console/engine/engine-profile';
import { secretForms } from '../step-job.core';

/** What is shorter than this is found in anything. */
export const TELLING = 8;

/** What an engine is signed in to with, whether somebody marked it as secret or not. */
export const SIGN_IN = new Set([
  ...Object.values(ENGINE_PROFILES).flatMap((p) => p.secretPasswordKeys),
  'CLICKHOUSE_PASSWORD',
  'GARAGE_DEFAULT_SECRET_KEY',
  'MARIADB_ROOT_PASSWORD',
  'MEILI_MASTER_KEY',
  'MYSQL_ROOT_PASSWORD',
  'OPENBAO_TOKEN',
  'OPENSEARCH_INITIAL_ADMIN_PASSWORD',
  'POSTGRESQL_PASSWORD',
  'RABBITMQ_DEFAULT_PASS',
  'REDISCLI_AUTH',
]);

/** As it is written, and as whoever connects reads it. */
const readings = (password: string): string[] => {
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
};

/** `password=…`, `"password": "…"` and the same of the keys that some services call by another name. */
const NAMED_PASSWORD =
  /(?:password|passwd|pwd|client_?secret|SharedAccessKey|AccountKey|["']pass(?=["']))["']?\s*[=:]\s*(?:"((?:[^"\\]|""|\\.)+)"|'((?:[^'\\]|''|\\.)+)'|([^\s;&,"'}]+))/gi;

const SAYS_NONE =
  /^(null|none|undefined|true|false|yes|no|on|off|\d{1,3}|\$\{\w*)$/i;

/** `scheme://user:password@`, whatever is in the password, `user:password@` and `user/password@`. */
const ADDRESS =
  /^(?:(?:[a-z][\w+.:-]*:\/\/)[^:@/\s]*:|(?:jdbc:oracle:thin:)?[^:@/\s]+[:/](?!\/))(\S+)@[^@]*$/i;

/** Those that can be nothing else: the address of several servers is no URL, and neither is the one Go reads. */
const SURE_ADDRESS =
  /^(?:[a-z][\w+.-]*:\/\/[^:@/\s]*:([^@/\s]+)@[^@]*|[^:@/\s]+:(\S+)@(?:tcp|unix)\(.*)$/i;

const NEXT_ADDRESS = /(?<![\s,;])[\s,;]+(?=[a-z][\w+.-]*:\/\/)/i;

/** One that stands in something longer, as the settings of an application kept whole. */
const ADDRESS_WITHIN =
  /(?<![\w+.-])[a-z][\w+.-]*:\/\/[^:@/\s"']*:([^@/\s"']+)@/gi;

const IS_ADDRESS = /^[a-z][\w+.-]*:\/\//i;

const LONGEST_ADDRESS = 16_384;

/** Up to each `@` there is, since the password and what follows it may have one too. */
const upToEach = (found: string): string[] =>
  found
    .split('@', 5)
    .map((_, i, parts) => parts.slice(0, i + 1).join('@'))
    .concat(found);

/** As JSON writes a letter it may also write as itself. */
const asJson = (written: string): string[] => {
  try {
    return [JSON.parse(`"${written}"`) as string];
  } catch {
    return [];
  }
};

const namedIn = (value: string): string[] =>
  [...value.matchAll(NAMED_PASSWORD)].flatMap(([, double, single, bare]) => {
    const named = double ?? single ?? bare;
    if (bare && SAYS_NONE.test(bare)) return [];
    return [
      ...readings(named),
      named.replace(/(["'])\1|\\(.)/g, '$1$2'),
      ...(double ? asJson(double) : []),
    ];
  });

const inAddress = (value: string): string[] => {
  const within = IS_ADDRESS.test(value)
    ? []
    : [...value.matchAll(ADDRESS_WITHIN)].flatMap(([, one]) => readings(one));
  let isUrl = false;
  try {
    const { password, protocol } = new URL(value);
    if (password) return [...within, ...readings(password)];
    if (/^(https?|mailto):$/.test(protocol)) return within;
    // Go writes `user:password@tcp(…)`, which is one with nothing in it.
    isUrl = /^[^:]+:\/\//.test(value);
  } catch {
    // Not every way to write an address is a URL.
  }
  const sure = isUrl ? null : SURE_ADDRESS.exec(value);
  const found = ADDRESS.exec(value);
  // A password of any letters may look like an address: a short piece of it says nothing.
  const pieces = found ? upToEach(found[1]).flatMap(readings) : [];
  return [
    ...within,
    ...(sure ? readings(sure[1] ?? sure[2]) : []),
    ...pieces.filter((piece) => piece.length >= TELLING),
  ];
};

/** An address with a password in it is found by the password too. */
const passwordsIn = (value: string): string[] => {
  if (value.length > LONGEST_ADDRESS) return [value];
  const addresses = value.split(NEXT_ADDRESS).flatMap(inAddress);
  return [...new Set([value, ...namedIn(value), ...addresses])];
};

export const shortIn = (value: string): boolean =>
  passwordsIn(value).some((p) => p && p.length < TELLING);

export const needlesIn = (value: string): string[] =>
  secretForms(
    passwordsIn(value).flatMap((p) => [p, JSON.stringify(p).slice(1, -1)]),
  ).filter((form) => form.length >= TELLING && !form.startsWith('-----'));

export const isPassword = (v: ApplicationEnvVar): boolean =>
  !!v.secret || !!v.externalSecretRef || SIGN_IN.has(v.name);

/** Often marked as secret with the rest, and no secret by itself. */
const NAMES_A_PLACE =
  /(^|_|^PG)(USER|USERNAME|DB|DATABASE|DB_?NAME|DATABASE_NAME|HOST|HOSTNAME|PORT)$/i;

const NAMES_A_SECRET =
  /PASSWORD|PASSWD|SECRET|TOKEN|APIKEY|(^|_)(PASS|PWD|KEYS?)(_|$)/i;

/** A name, a server with its port, an address of the network, one of mail. */
const IS_A_PLACE =
  /^([\w.-]+(:\d{1,5})?|\[?[\da-f:.]*:[\da-f:.]*\]?|[\w.+-]+@[\w.-]+)$/i;

export const isNoSecret = (name: string, value: string | null): boolean =>
  value !== null &&
  value.length < 256 &&
  NAMES_A_PLACE.test(name) &&
  !NAMES_A_SECRET.test(name) &&
  IS_A_PLACE.test(value);

/** What anybody may have written for another reason. */
export const isWord = (value: string): boolean => /^[a-z]{8,16}$/i.test(value);

/** A permanent copy is let out once it is ready, so nothing may be in it that nobody could look for. */
export const notSearched = (hidden: string[]): string =>
  `Its files are searched for the passwords of the original before a permanent copy keeps them, and Flui cannot look for all of them: ${hidden.join('; ')}. Give those a longer value that Flui keeps, take the mark of a secret off those that are none, start the files empty, or copy them into a temporary instance, which reaches nothing of the original.`;
