import { createHash } from 'node:crypto';
import { SSH_MARK } from './ssh-access.scripts';

export type PasswordLogin = 'on' | 'off' | 'unknown';
export type RootLogin = 'password' | 'keys' | 'off' | 'unknown';

export const MIN_RSA_BITS = 2048;
const MAX_KEY_LENGTH = 16_384;
const MAX_COMMENT_LENGTH = 120;

const KEY_TYPES = [
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
] as const;

const TYPE_PATTERN = KEY_TYPES.map((t) =>
  t.replaceAll('.', String.raw`\.`),
).join('|');
const PUBLIC_KEY_LINE = new RegExp(
  String.raw`^(${TYPE_PATTERN})\s+([A-Za-z0-9+/]+={0,3})(?:\s+(.+))?$`,
);
const AUTHORIZED_KEY_LINE = new RegExp(
  String.raw`(?:^|[\s,])(${TYPE_PATTERN})\s+([A-Za-z0-9+/]+={0,3})(?:\s+(.*))?$`,
);

export interface PublicKey {
  type: string;
  blob: string;
  comment?: string;
  fingerprint: string;
}

export interface AuthorizedKey extends PublicKey {
  /** False when the line only lets the key run one fixed command, as cloud images do for root. */
  usable: boolean;
}

export interface LoggedInKey extends AuthorizedKey {
  /** The last time the server's SSH log shows this key logging in to the account, as an ISO date. */
  lastLogin?: string;
}

export interface SshNodeState {
  passwordLogin: PasswordLogin;
  rootLogin: RootLogin;
  fluiRule: boolean;
  readsDropIns: boolean;
  keys: LoggedInKey[];
  /** SSH answers only Flui's control and the Flui network, per the live firewall. */
  throughControl: boolean;
}

export class PublicKeyRejected extends Error {}

function withoutPadding(base64: string): string {
  let end = base64.length;
  while (end > 0 && base64[end - 1] === '=') end -= 1;
  return base64.slice(0, end);
}

export function fingerprintOf(blob: Buffer): string {
  const digest = createHash('sha256').update(blob).digest('base64');
  return `SHA256:${withoutPadding(digest)}`;
}

/** The SSH wire strings of a key blob, in order, or undefined when it is not one. */
function wireStrings(blob: Buffer, count: number): Buffer[] | undefined {
  const out: Buffer[] = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 4 > blob.length) return undefined;
    const length = blob.readUInt32BE(at);
    at += 4;
    if (at + length > blob.length) return undefined;
    out.push(blob.subarray(at, at + length));
    at += length;
  }
  return out;
}

function rsaBits(modulus: Buffer): number {
  let start = 0;
  while (start < modulus.length && modulus[start] === 0) start += 1;
  if (start === modulus.length) return 0;
  const leading = modulus[start].toString(2).length;
  return (modulus.length - start - 1) * 8 + leading;
}

/** Why a blob does not hold a key of the type it is declared as, or undefined when it does. */
function blobProblem(type: string, blob: Buffer): string | undefined {
  const parts = wireStrings(blob, type === 'ssh-rsa' ? 3 : 1);
  if (parts?.[0].toString('latin1') !== type) {
    return 'The key does not match its type: copy the whole line from the .pub file again.';
  }
  if (type === 'ssh-rsa' && rsaBits(parts[2]) < MIN_RSA_BITS) {
    return `This RSA key is shorter than ${MIN_RSA_BITS} bits: create an ed25519 key instead.`;
  }
  return undefined;
}

const decode = (base64: string): Buffer | undefined => {
  const blob = Buffer.from(base64, 'base64');
  return withoutPadding(blob.toString('base64')) === withoutPadding(base64)
    ? blob
    : undefined;
};

/**
 * A public key as a person pastes it, one line from a `.pub` file, checked down
 * to the bytes. Options are refused: the line Flui writes grants a login, and
 * nothing else.
 */
export function parsePublicKey(input: string): PublicKey {
  const text = input.trim();
  if (/PRIVATE KEY/.test(text)) {
    throw new PublicKeyRejected(
      'That is a private key, which never leaves your computer. Paste the public one: the line in the file that ends in .pub.',
    );
  }
  if (!text || text.length > MAX_KEY_LENGTH || /[\r\n]/.test(text)) {
    throw new PublicKeyRejected(
      'Paste one public key, on a single line, as it is in the .pub file.',
    );
  }
  const match = PUBLIC_KEY_LINE.exec(text);
  if (!match) {
    throw new PublicKeyRejected(
      `Flui accepts keys of type ${KEY_TYPES.slice(0, 3).join(', ')} and the ecdsa and security-key kinds, as the line starts in the .pub file.`,
    );
  }
  const [, type, base64, rawComment] = match;
  const blob = decode(base64);
  const problem = blob ? blobProblem(type, blob) : 'The key is not valid.';
  if (!blob || problem) throw new PublicKeyRejected(problem);
  const comment = rawComment
    ?.replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, MAX_COMMENT_LENGTH);
  return {
    type,
    blob: base64,
    ...(comment ? { comment } : {}),
    fingerprint: fingerprintOf(blob),
  };
}

export const keyLineOf = (key: PublicKey): string =>
  [key.type, key.blob, key.comment].filter(Boolean).join(' ');

/** A line of an authorized_keys file as sshd would read it; undefined when no key on it is valid. */
export function authorizedKeyOf(line: string): AuthorizedKey | undefined {
  const match = AUTHORIZED_KEY_LINE.exec(line.trim());
  if (!match) return undefined;
  const [whole, type, base64, comment] = match;
  const blob = decode(base64);
  if (!blob) return undefined;
  const parts = wireStrings(blob, 1);
  if (parts?.[0].toString('latin1') !== type) return undefined;
  const options = line.trim().slice(0, line.trim().length - whole.length);
  return {
    type,
    blob: base64,
    ...(comment?.trim() ? { comment: comment.trim() } : {}),
    fingerprint: fingerprintOf(blob),
    usable: !/(^|,)\s*command=/i.test(options),
  };
}

function rootLoginOf(value: string | undefined): RootLogin {
  if (value === 'yes') return 'password';
  if (value === 'prohibit-password' || value === 'without-password') {
    return 'keys';
  }
  if (value === 'no' || value === 'forced-commands-only') return 'off';
  return 'unknown';
}

/** What the read script printed, or undefined when it never reached its end. */
export function parseSshRead(output: string): SshNodeState | undefined {
  const start = output.indexOf(SSH_MARK.readStart + '\n');
  const end = output.indexOf(SSH_MARK.readEnd);
  if (start < 0 || end < start) return undefined;
  const lines = output
    .slice(start + SSH_MARK.readStart.length + 1, end)
    .split('\n');
  const state: SshNodeState = {
    passwordLogin: 'unknown',
    rootLogin: 'unknown',
    fluiRule: false,
    readsDropIns: false,
    keys: [],
    throughControl: false,
  };
  const seen = new Set<string>();
  const logins = new Map<string, number>();
  for (const line of lines) {
    const [word, ...rest] = line.split(' ');
    const value = rest.join(' ').trim();
    if (word === 'password') {
      state.passwordLogin =
        value === 'on' || value === 'off' ? value : 'unknown';
    } else if (word === 'root') {
      state.rootLogin = rootLoginOf(value || undefined);
    } else if (word === 'policy') {
      state.fluiRule = value === 'present';
    } else if (word === 'dropins') {
      state.readsDropIns = value === 'read';
    } else if (word === 'ssh') {
      state.throughControl = value === 'through-control';
    } else if (word === 'key') {
      const key = authorizedKeyOf(value);
      if (key && !seen.has(key.fingerprint)) {
        seen.add(key.fingerprint);
        state.keys.push(key);
      }
    } else if (word === 'login') {
      const [at, fingerprint] = rest;
      const seconds = Number(at);
      if (fingerprint?.startsWith('SHA256:') && Number.isSafeInteger(seconds)) {
        logins.set(
          fingerprint,
          Math.max(seconds, logins.get(fingerprint) ?? 0),
        );
      }
    }
  }
  for (const key of state.keys) {
    const at = logins.get(key.fingerprint);
    if (at) key.lastLogin = new Date(at * 1000).toISOString();
  }
  return state;
}

/** A login account name Flui is willing to put in a script. */
export function isSafeUser(user: string): boolean {
  return /^[a-z_][a-z0-9_.-]{0,31}$/i.test(user);
}

/** The sentence a person reads when a server's script stopped short, by the marker it printed. */
export function sshProblemOf(output: string, user: string): string {
  if (output.includes(SSH_MARK.notRoot)) {
    return `Flui logs in to this server as ${user}, not root, so it cannot read or change its SSH settings.`;
  }
  if (output.includes(SSH_MARK.noDropIns)) {
    return 'This server’s SSH does not read /etc/ssh/sshd_config.d, so a Flui rule there would have no effect. Set PasswordAuthentication no in /etc/ssh/sshd_config yourself.';
  }
  if (output.includes(SSH_MARK.notEffective)) {
    return 'Another setting on this server kept password login on, so Flui put everything back as it was.';
  }
  if (output.includes(SSH_MARK.noTimer)) {
    return 'This server cannot schedule the automatic undo Flui relies on, so nothing was changed.';
  }
  if (output.includes(SSH_MARK.noUser)) {
    return `The account ${user} does not exist on this server.`;
  }
  if (output.includes(SSH_MARK.keysElsewhere)) {
    return 'This server keeps SSH keys outside the account’s home in a folder that does not exist yet, so Flui did not create it.';
  }
  const invalid = output.indexOf(SSH_MARK.invalid);
  if (invalid >= 0) {
    const detail = output
      .slice(invalid + SSH_MARK.invalid.length)
      .split('\n')[0]
      .trim();
    const tail = detail ? ': ' + detail : '.';
    return `The server’s SSH rejected its configuration, so Flui put everything back as it was${tail}`;
  }
  return 'The server did not finish the change.';
}

export type SshFrom = 'flui-only' | 'everyone';

/** Who reaches a server's SSH right now, on a server the person brought, from its live firewall. */
export function sshFromOf(
  ownServers: boolean,
  throughControl: boolean | undefined,
): SshFrom | undefined {
  if (!ownServers || throughControl === undefined) return undefined;
  return throughControl ? 'flui-only' : 'everyone';
}
