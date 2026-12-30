import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { CatalogSecretGeneratorService } from '../../catalog/services/catalog-secret-generator.service';
import { InstanceAddressProbe, meaningOf } from './instance-address.probe';

const ROUTE = 'e-1';
const PAGE = 'https://flui.example.org/gateway-login';
const SIGN_IN = `${PAGE}?route=${ROUTE}`;
const config = {
  get: (name: string) =>
    name === 'FRONTEND_URL' ? 'https://flui.example.org/' : undefined,
} as never;

it.each([
  [302, SIGN_IN, 'sign_in'],
  // Another route's sign-in, or the application's own, is not the one of this address.
  [302, `${PAGE}?route=e-2`, 'open'],
  [302, `https://elsewhere.example.org/gateway-login?route=${ROUTE}`, 'open'],
  [302, `http://flui.example.org/gateway-login?route=${ROUTE}`, 'open'],
  [302, `https://flui.example.org/x/gateway-login?route=${ROUTE}`, 'open'],
  [302, '/login', 'open'],
  [200, undefined, 'open'],
  [204, undefined, 'open'],
  [401, undefined, 'none'],
  [403, undefined, 'refused'],
  [404, undefined, 'none'],
  [503, undefined, 'none'],
])('reads %s to %s as %s', (status, location, got) => {
  expect(meaningOf({ page: PAGE, endpointId: ROUTE }, status, location)).toBe(
    got,
  );
});

describe('asking an address', () => {
  const generator = new CatalogSecretGeneratorService();
  const key = generator.rsaPrivateKey(2048, 'pkcs8');
  const cert = generator.certificate(key, 'shop.example.org', 1);
  let server: https.Server;
  let asked: string[];
  let port: number;

  class LocalProbe extends InstanceAddressProbe {
    protected readonly port = port;
  }

  beforeAll(async () => {
    asked = [];
    server = https.createServer({ key, cert }, (request, response) => {
      asked.push(`${request.headers.host}${request.url}`);
      response.writeHead(302, { location: SIGN_IN }).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    ({ port } = server.address() as AddressInfo);
  });
  afterAll(() => new Promise((done) => server.close(done)));

  const ask = (more: object = {}) =>
    new LocalProbe(config).ask({
      host: 'shop.example.org',
      path: '/web',
      server: '127.0.0.1',
      endpointId: ROUTE,
      trusted: true,
      ...more,
    });

  it('asks the server of the cluster by the name, and trusts only an authority browsers trust', async () => {
    expect(await ask()).toEqual({ got: 'sign_in', certificate: false });
    expect(asked).toEqual(['shop.example.org/web']);
  });

  it('checks only the name with an authority for trials', async () => {
    expect((await ask({ trusted: false })).certificate).toBe(true);
    const other = await ask({ trusted: false, host: 'stats.example.org' });
    expect(other.certificate).toBe(false);
  });

  it('knows nothing of what does not answer', async () => {
    const probe = new LocalProbe(config);
    Object.assign(probe, { port: 1 });
    expect(
      await probe.ask({
        host: 'shop.example.org',
        path: '/',
        server: '127.0.0.1',
        endpointId: ROUTE,
        trusted: true,
      }),
    ).toEqual({ got: 'none', certificate: false });
  });
});
