import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as https from 'node:https';
import { isIP } from 'node:net';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { ProfileManager } from './profile-manager';

export const CERTIFICATE_REFUSED = 'FLUI_CERTIFICATE_REFUSED';

interface KnownHosts {
  verified: string[];
  accepted: string[];
}

/** Names that carry their own address: no authority has to have signed for them. */
const ADDRESS_NAMES = /(^|\.)(nip\.io|sslip\.io|localhost|local|internal)$/;

export function namesAPublicDomain(host: string): boolean {
  return !isIP(host) && host.includes('.') && !ADDRESS_NAMES.test(host);
}

export function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/**
 * Which installations have shown a certificate that verifies.
 *
 * A new installation may answer with a self-signed certificate until its own
 * is issued, so an unknown host is not refused. Once a host has verified, it
 * always has to: from then on an invalid certificate means somebody else is
 * answering, and the key must not reach them.
 */
export class CertificateTrust {
  constructor(
    private readonly file = path.join(
      ProfileManager.BASE_DIR,
      'known-certificates.json',
    ),
  ) {}

  mustVerify(host: string): boolean {
    if (process.env.FLUI_ALLOW_UNVERIFIED_CERTIFICATE === '1') return false;
    return this.read().verified.includes(host);
  }

  accepted(host: string): boolean {
    return (
      process.env.FLUI_ALLOW_UNVERIFIED_CERTIFICATE === '1' ||
      this.read().accepted.includes(host)
    );
  }

  verified(host: string): void {
    const known = this.read();
    if (known.verified.includes(host)) return;
    this.write({
      verified: [...known.verified, host],
      accepted: known.accepted.filter((h) => h !== host),
    });
  }

  accept(host: string): void {
    const known = this.read();
    if (known.accepted.includes(host)) return;
    this.write({
      verified: known.verified.filter((h) => h !== host),
      accepted: [...known.accepted, host],
    });
  }

  /** A new installation under a name used before starts without a certificate again. */
  startOver(domain: string): void {
    const known = this.read();
    const other = (h: string) => h !== domain && !h.endsWith(`.${domain}`);
    this.write({
      verified: known.verified.filter(other),
      accepted: known.accepted.filter(other),
    });
  }

  private read(): KnownHosts {
    try {
      const saved = JSON.parse(
        readFileSync(this.file, 'utf8'),
      ) as Partial<KnownHosts>;
      return { verified: saved.verified ?? [], accepted: saved.accepted ?? [] };
    } catch {
      return { verified: [], accepted: [] };
    }
  }

  private write(known: KnownHosts): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(known, null, 2), { mode: 0o600 });
    } catch {
      // A read-only home must not stop the command the person asked for.
    }
  }
}

type Connect = (
  options: https.AgentOptions & { host?: string; servername?: string },
  callback?: (error: Error | null, socket: tls.TLSSocket) => void,
) => tls.TLSSocket;

/** Decides at each connection, so a redirect to another host is judged by its own name. */
export class InstallationAgent extends https.Agent {
  constructor(
    private readonly trust = new CertificateTrust(),
    options: https.AgentOptions = {},
  ) {
    super(options);
  }

  createConnection: Connect = (options, callback) => {
    const host = (options.servername || options.host || '').toLowerCase();
    const mustVerify = this.trust.mustVerify(host);
    const connect = (
      https.Agent.prototype as unknown as { createConnection: Connect }
    ).createConnection;
    const socket = connect.call(
      this,
      { ...options, rejectUnauthorized: mustVerify },
      callback,
    );
    socket.once('secureConnect', () => {
      if (socket.authorized && host) this.trust.verified(host);
    });
    return socket;
  };
}

const CERTIFICATE_CODES =
  /^(CERT_|ERR_TLS_CERT|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|HOSTNAME_MISMATCH)/;

export function isCertificateError(code: string | undefined): boolean {
  return !!code && CERTIFICATE_CODES.test(code);
}

export function certificateMessage(url: string, code: string): string {
  const host = hostOf(url) ?? url;
  return (
    `The certificate of ${host} no longer verifies (${code}), and it did before. ` +
    'Nothing was sent: somebody else may be answering at that address. ' +
    'If you installed Flui there again, or know why, run the command with FLUI_ALLOW_UNVERIFIED_CERTIFICATE=1.'
  );
}

export type CertificateState = 'verified' | 'unverified' | 'unreachable';

/** Looks at the certificate and says nothing to whoever answers. */
export function readCertificate(
  url: string,
  timeoutMs = 8000,
): Promise<CertificateState> {
  const { hostname, port } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    const socket = tls.connect({
      host,
      port: Number(port) || 443,
      ...(isIP(host) ? {} : { servername: host }),
      rejectUnauthorized: false,
    });
    const settle = (state: CertificateState) => {
      socket.destroy();
      resolve(state);
    };
    socket.setTimeout(timeoutMs, () => settle('unreachable'));
    socket.once('error', () => settle('unreachable'));
    socket.once('secureConnect', () =>
      settle(socket.authorized ? 'verified' : 'unverified'),
    );
  });
}

/**
 * Before credentials travel: null when they may, otherwise why not. A public
 * domain has to verify unless the person accepted it; an address that no
 * authority signs for is let through, as a new installation needs.
 */
export async function refusalToSignIn(
  url: string,
  options: {
    allowUnverified: boolean;
    trust?: CertificateTrust;
    look?: typeof readCertificate;
  },
): Promise<string | null> {
  const host = hostOf(url);
  if (!host) return null;
  const trust = options.trust ?? new CertificateTrust();
  const state = await (options.look ?? readCertificate)(url);
  if (state === 'unreachable') return null;
  if (state === 'verified') {
    trust.verified(host);
    return null;
  }
  if (options.allowUnverified) {
    trust.accept(host);
    return null;
  }
  if (trust.accepted(host)) return null;
  if (!trust.mustVerify(host) && !namesAPublicDomain(host)) return null;
  return (
    `The certificate of ${host} does not verify, so whoever answers there could read your sign-in. Nothing was sent. ` +
    'If the installation is yours and its certificate is not issued yet, add --allow-unverified-certificate.'
  );
}
