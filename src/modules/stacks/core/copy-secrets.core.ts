/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import { CopyText, flatten, isStrong } from './copy-text.core';

/*
 * These read text people wrote, of any length. Every repetition that something
 * has to follow has a limit, so that reading it takes a time its length says.
 */

export const URL_WITH_LOGIN =
  /([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s:/@?#'"]{0,256}):([^\s/@'"]{1,4096})@([^\s/?#'",]{1,255})/gi;
/** Not a password: a reference something else fills in. */
const REFERENCE = /^(?:\$\{?\w+(?::?-[^}]*)?\}?|\{\{.*\}\}|<[^>]*>|\*+)$/;
const KEY_BLOCK = /-----BEGIN (?:[A-Z]{1,20} ){0,4}PRIVATE KEY-----/;
const TOKEN =
  /(?<!\w)(?:gh[pousr]_[A-Za-z0-9]{20}|github_pat_\w{20}|glpat-[\w-]{16}|[sr]k_(?:live|test)_[A-Za-z0-9]{10}|whsec_[\w+/=]{16}|xox[abprs]-[\w-]{10}|AKIA[0-9A-Z]{16}|sk-[\w-]{20}|SG\.[\w-]{16,64}\.[\w-]{16}|\d{6,12}:AA[\w-]{30})/;
const JWT = /(?<![\w-])eyJ[\w-]{10,4096}\.[\w-]{10,16384}\.[\w-]/;
const BEARER = /\bBearer\s{1,8}(?=[\w.~+/-]{0,512}\d)[\w.~+/-]{16}/;
const BASIC = /\bBasic\s{1,8}([A-Za-z0-9+/]{8,512})/g;

/** `password: …`, `--token=…`, `"api_key": "…"`: what follows is one, unless it says where to read it. */
const NAMED_SECRET =
  /(password|passwd|passphrase|secret|token|pwd|(?<!by|com|sur)pass|(?:api|access|private|secret|encryption|signing|auth|account)[_-]?key)(["']?(?:\s{0,4}[:=]\s{0,4}|(?<=--[\w-]{0,40})\s{1,4}))["']?([^\s"',;}#]{1,4096})/gi;
const READ_ELSEWHERE =
  /^(?:[$%<{*]|x0own0x|(?:process|os|env|environ|system|config|deno|import|secrets?|getenv)\b[.([])/i;

/** `pass: always` is a rule and `pass: hunter22` is a password. */
const saysOtherwise = (name: string, between: string, value: string) =>
  /^pass$/i.test(name) && between.includes(':') && !/\d/.test(value);

/** A password, key or token written out in what is left of a text. */
export function hasLiteralSecret(text: CopyText): boolean {
  const flat = flatten(text);
  if ([KEY_BLOCK, TOKEN, JWT, BEARER].some((shape) => shape.test(flat))) {
    return true;
  }
  for (const [, login] of flat.matchAll(BASIC)) {
    const read = Buffer.from(login, 'base64').toString('latin1');
    if (/^[ -9;-~]*:[ -~]*$/.test(read)) return true;
  }
  for (const [, name, between, value] of flat.matchAll(NAMED_SECRET)) {
    const elsewhere = READ_ELSEWHERE.test(value) || isTrivial(value);
    if (!elsewhere && !saysOtherwise(name, between, value)) return true;
  }
  for (const [, , , password] of flat.matchAll(URL_WITH_LOGIN)) {
    if (!REFERENCE.test(password)) return true;
  }
  return false;
}

const FLAG = /^(?:true|false|none|null|yes|no|on|off|enabled|disabled)$/i;
const PATH = /^\/[\w./-]*$/;

/** `TOKEN=true` or `PASSWORD_FILE=/run/x` say nothing worth holding back. */
const isTrivial = (value: string): boolean =>
  value.length < 4 ||
  FLAG.test(value) ||
  PATH.test(value) ||
  /^\d{1,5}$/.test(value);

/** What a password is called. `12345` can be one. */
const PASSWORD =
  /(?:PASSWORDS?|PASSWDS?|PASSPHRASES?|PWD|(?<!BY|COM|SUR)PASS|^PIN)$/;
const SECRET =
  /(?:SECRETS?|TOKENS?|CREDENTIALS?|SALTS?|PEPPERS?|HTPASSWD|(?:API|ACCESS|PRIVATE|SECRET|ENCRYPTION|SIGNING|SERVICE|AUTH|MASTER|LICENSE)_?KEYS?|^(?:CREDS|SEED|MNEMONIC|DSN))$/;
const KEY = /KEYS?$/;
/** Which one it is, after what it is: `STRIPE_SECRET_KEY_LIVE`, `TOKEN_2`. */
const WHICH =
  /^(?:PROD|PRODUCTION|LIVE|TEST|TESTING|STAGING|STAGE|DEV|DEVELOPMENT|SANDBOX|OLD|NEW|CURRENT|PREVIOUS|PREV|NEXT|PRIMARY|SECONDARY|MAIN|BACKUP|BASE|VALUE|B64|BASE64|HEX|RAW|JSON|V?\d+)$/;
/** Something about a secret, and not the secret. */
const ABOUT =
  /^(?:NAME|FILE|PATH|DIR|TTL|EXPIRY|EXPIRES|EXPIRATION|EXPIRE|IN|AGE|LIFETIME|SECONDS|MINUTES|HOURS|DAYS|LENGTH|SIZE|MIN|MAX|ROUNDS|ALGORITHM|ALG|TYPE|KIND|FORMAT|ISSUER|AUDIENCE|URL|URI|ENDPOINT|HOST|PORT|ENABLED|REQUIRED|POLICY|HEADER|FIELD|PARAM|COUNT|LIMIT|PREFIX|SUFFIX|ID)$/;
const AMOUNT = /^(?:MAX|MIN|NUM|LIMIT|COUNT|TOTAL)$/;
/** Long random strings everybody may read. */
const FINGERPRINT =
  /^(?:SHA|SHA1|SHA256|COMMIT|REVISION|DIGEST|CHECKSUM|HASH|FINGERPRINT|ETAG|VERSION|BUILD|ID)$/;

const partsOf = (name: string): string[] =>
  name
    .slice(0, 256)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .split(/[^A-Z0-9]/)
    .filter(Boolean);

/** Whether the name of a variable, or a value nobody could remember, says it is a password or a key. */
export function looksHeld(name: string, value: string): boolean {
  const parts = partsOf(name);
  return (
    heldByName(parts, value) || isLogin(parts, value) || isRandom(parts, value)
  );
}

function heldByName(parts: string[], value: string): boolean {
  let last = parts.length;
  while (last > 1 && WHICH.test(parts[last - 1])) last--;
  const [said, word] = [parts.slice(0, last).join('_'), parts[last - 1]];
  if (!word) return false;
  if (PASSWORD.test(word)) {
    return value.length >= 4 && !FLAG.test(value) && !PATH.test(value);
  }
  if (SECRET.test(word) || SECRET.test(said)) {
    const amount = /^\d+$/.test(value) && parts.some((p) => AMOUNT.test(p));
    return !amount && !isTrivial(value);
  }
  const strong = isStrong(value) && !PATH.test(value);
  if (KEY.test(word)) return strong;
  // `CACHE_KEY=orders` is a name; a long value with digits in it could be a password.
  const inside = parts.some(
    (p) => PASSWORD.test(p) || SECRET.test(p) || KEY.test(p),
  );
  return inside && strong && /\d/.test(value) && !ABOUT.test(word);
}

/** `admin:hunter22`, under a name that says it is a login. */
function isLogin(parts: string[], value: string): boolean {
  return (
    /^(?:AUTH|LOGIN|USERPASS|USERS?)$/.test(parts.at(-1) ?? '') &&
    /^[^\s:/@]{1,128}:[^\s:/][^\s]{0,512}$/.test(value) &&
    !/:\d{1,5}$/.test(value)
  );
}

function isRandom(parts: string[], value: string): boolean {
  if (FINGERPRINT.test(parts.at(-1) ?? '')) return false;
  if (!/^[\w+/=.~:-]{20,512}$/.test(value)) return false;
  const [run = ''] = value
    .split(/[^A-Za-z0-9+]+/)
    .sort((x, y) => y.length - x.length);
  if (!/\d/.test(run) || !/[a-z]/i.test(run)) return false;
  const kind = (c: string) => {
    if (/\d/.test(c)) return 0;
    return /[a-z]/.test(c) ? 1 : 2;
  };
  let turns = 0;
  for (let i = 1; i < run.length; i++) {
    if (kind(run[i]) !== kind(run[i - 1])) turns++;
  }
  const mixed = /[a-z]/.test(run) && /[A-Z]/.test(run);
  // Words run together change from one kind of letter to the other less often.
  return mixed
    ? run.length >= 16 && turns / run.length >= 0.4
    : run.length >= 24 && turns / run.length >= 0.25;
}
