import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import * as https from 'node:https';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  CertificateTrust,
  InstallationAgent,
  certificateMessage,
  hostOf,
  isCertificateError,
  namesAPublicDomain,
  readCertificate,
  refusalToSignIn,
} from './certificate-trust';

const dir = mkdtempSync(path.join(tmpdir(), 'flui-certificates-'));

function certificate(name: string): { key: string; cert: string } {
  const key = path.join(dir, `${name}.key`);
  const cert = path.join(dir, `${name}.crt`);
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2']
      .concat(['-subj', '/CN=localhost', '-keyout', key, '-out', cert])
      .concat(['-addext', 'subjectAltName=DNS:localhost']),
    { stdio: 'ignore' },
  );
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

const trustIn = (name: string) =>
  new CertificateTrust(path.join(dir, `${name}.json`));

describe('which installations have to show a valid certificate', () => {
  const issued = certificate('issued');
  const impostor = certificate('impostor');
  const seen: string[] = [];
  let server: https.Server;
  let port: number;

  beforeAll(async () => {
    server = https.createServer(issued, (req, res) => {
      seen.push(String(req.headers.authorization));
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  const ask = (trust: CertificateTrust, ca?: string) =>
    new Promise<string>((resolve) => {
      https
        .get(
          {
            host: 'localhost',
            port,
            headers: { authorization: 'Bearer secret' },
            agent: new InstallationAgent(trust, ca ? { ca } : {}),
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve('answered'));
          },
        )
        .on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    });

  it('reaches a new installation whose certificate is not issued yet, and does not call it verified', async () => {
    const trust = trustIn('fresh');
    expect(await ask(trust)).toBe('answered');
    expect(trust.mustVerify('localhost')).toBe(false);
  });

  it('once a host has verified, sends nothing to whoever answers with another certificate', async () => {
    const trust = trustIn('pinned');
    expect(await ask(trust, issued.cert)).toBe('answered');
    expect(trust.mustVerify('localhost')).toBe(true);

    server.setSecureContext(impostor);
    seen.length = 0;
    const code = await ask(trust, issued.cert);
    server.setSecureContext(issued);
    expect(isCertificateError(code)).toBe(true);
    expect(seen).toEqual([]);
    expect(certificateMessage('https://localhost/x', code)).toContain(
      'Nothing was sent',
    );
  });

  it('starts over for a domain Flui is installed on again, and for no other', () => {
    const trust = trustIn('again');
    trust.verified('api.example.com');
    trust.verified('api.notexample.com');
    trust.startOver('example.com');
    expect(trust.mustVerify('api.example.com')).toBe(false);
    expect(trust.mustVerify('api.notexample.com')).toBe(true);
  });

  it('reads a certificate without sending anything', async () => {
    seen.length = 0;
    expect(await readCertificate(`https://localhost:${port}`)).toBe(
      'unverified',
    );
    expect(seen).toEqual([]);
  });
});

describe('signing in', () => {
  const look = (state: 'verified' | 'unverified' | 'unreachable') => async () =>
    state;
  const url = 'https://api.playground.example.com/api/v1';

  it('is refused at a public domain that does not verify, until the person accepts it', async () => {
    const trust = trustIn('sign-in');
    const options = { allowUnverified: false, trust, look: look('unverified') };
    expect(await refusalToSignIn(url, options)).toContain('Nothing was sent');
    expect(
      await refusalToSignIn(url, { ...options, allowUnverified: true }),
    ).toBeNull();
    expect(await refusalToSignIn(url, options)).toBeNull();
  });

  it('is refused at an address that verified before', async () => {
    const trust = trustIn('before');
    await refusalToSignIn('https://10.0.0.4', {
      allowUnverified: false,
      trust,
      look: look('verified'),
    });
    expect(
      await refusalToSignIn('https://10.0.0.4', {
        allowUnverified: false,
        trust,
        look: look('unverified'),
      }),
    ).toContain('does not verify');
  });

  it('goes on at an address no authority signs for, and over plain local http', async () => {
    const options = {
      allowUnverified: false,
      trust: trustIn('address'),
      look: look('unverified'),
    };
    for (const address of [
      'https://203.0.113.7/api/v1',
      'https://api.t1.203-0-113-7.nip.io/api/v1',
      'http://localhost:3000/api/v1',
    ]) {
      expect(await refusalToSignIn(address, options)).toBeNull();
    }
  });

  it('tells a public domain from an address', () => {
    expect(namesAPublicDomain('api.example.com')).toBe(true);
    expect(namesAPublicDomain('localhost')).toBe(false);
    expect(namesAPublicDomain('2001:db8::1')).toBe(false);
    expect(hostOf('https://API.Example.com/api')).toBe('api.example.com');
  });
});
