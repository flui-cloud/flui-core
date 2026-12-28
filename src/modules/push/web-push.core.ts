import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';

const CURVE = 'prime256v1';
const RECORD_SIZE = 4096;
const TOKEN_LIFE_S = 12 * 3600;
/** Who runs the software, as push services ask. Never the address of the installation. */
const CONTACT = 'https://flui.cloud';

export interface PushKeys {
  publicKey: string;
  privateKey: Buffer;
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** The services browsers register with. An address anywhere else is refused. */
const PUSH_SERVICES = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export function isPushService(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    PUSH_SERVICES.some((service) => service.test(url.hostname))
  );
}

/** True when the browser's keys can be used to write to it. */
export function areBrowserKeys(p256dh: string, auth: string): boolean {
  const point = Buffer.from(p256dh, 'base64url');
  if (point.length !== 65 || Buffer.from(auth, 'base64url').length !== 16) {
    return false;
  }
  try {
    const probe = createECDH(CURVE);
    probe.generateKeys();
    probe.computeSecret(point);
    return true;
  } catch {
    return false;
  }
}

/** The same platform key gives the same pair on every copy of the API and after a rebuild. */
export function pushKeysFrom(secret: Buffer): PushKeys {
  const pair = createECDH(CURVE);
  pair.setPrivateKey(secret);
  return {
    publicKey: pair.getPublicKey().toString('base64url'),
    privateKey: secret,
  };
}

const hkdf = (salt: Buffer, key: Buffer, info: Buffer, length: number) =>
  Buffer.from(hkdfSync('sha256', key, salt, info, length));

/** RFC 8291: only the browser that registered can read it, not the push service. */
export function sealFor(
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  text: string,
  fixed?: { salt: Buffer; privateKey: Buffer },
): Buffer {
  const theirs = Buffer.from(target.p256dh, 'base64url');
  const ours = createECDH(CURVE);
  if (fixed) ours.setPrivateKey(fixed.privateKey);
  else ours.generateKeys();
  const salt = fixed?.salt ?? randomBytes(16);
  const key = hkdf(
    Buffer.from(target.auth, 'base64url'),
    ours.computeSecret(theirs),
    Buffer.concat([
      Buffer.from('WebPush: info\0'),
      theirs,
      ours.getPublicKey(),
    ]),
    32,
  );
  const cipher = createCipheriv(
    'aes-128-gcm',
    hkdf(salt, key, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
    hkdf(salt, key, Buffer.from('Content-Encoding: nonce\0'), 12),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([
    salt,
    size,
    Buffer.from([ours.getPublicKey().length]),
    ours.getPublicKey(),
    cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** RFC 8292: says to the push service which installation is writing. */
export function pushAuthorization(
  endpoint: string,
  keys: PushKeys,
  now = new Date(),
): string {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = [
    part({ typ: 'JWT', alg: 'ES256' }),
    part({
      aud: new URL(endpoint).origin,
      exp: Math.floor(now.getTime() / 1000) + TOKEN_LIFE_S,
      sub: CONTACT,
    }),
  ].join('.');
  const point = Buffer.from(keys.publicKey, 'base64url');
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: keys.privateKey.toString('base64url'),
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  });
  const signature = sign('sha256', Buffer.from(claims), {
    key,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `vapid t=${claims}.${signature}, k=${keys.publicKey}`;
}

/** Two unread notices about the same thing become one, at the push service too. */
export const pushTopic = (id: string): string =>
  createHash('sha256').update(id).digest('base64url').slice(0, 32);
