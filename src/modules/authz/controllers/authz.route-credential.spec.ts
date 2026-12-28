/* eslint-disable sonarjs/assertions-in-tests --
   Some assertions are supertest's own `.expect(status)`, which throws on a
   mismatch; the rule only recognises a global `expect()`. */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: () => undefined }));

import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { ApiKeyStrategy } from '../../auth/strategies/api-key.strategy';
import { LocalJwtStrategy } from '../../auth/strategies/local-jwt.strategy';
import { InstanceVisitsService } from '../../stacks/sleep/instance-visits.service';
import { GatewayAuthzService } from '../services/gateway-authz.service';
import { GatewaySsoService } from '../services/gateway-sso.service';
import { InternalAppAuditService } from '../services/internal-app-audit.service';
import { InternalAppAuthzService } from '../services/internal-app-authz.service';
import { AuthzController } from './authz.controller';

const ROUTE = '3f0c5a52-0000-4000-8000-000000000001';
const SECRET = 'route-credential-spec-signing-key';
const PAGE = `/authz/gateway/${ROUTE}`;

describe('which credential opens a protected route, behind the real guard', () => {
  let app: INestApplication;
  let session: string;
  const mode = process.env.AUTH_MODE;

  beforeAll(async () => {
    process.env.AUTH_MODE = 'local';
    session = new JwtService({ secret: SECRET }).sign({
      sub: 'u1',
      email: 'u1@example.test',
      isAdmin: false,
    });
    const module = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [AuthzController],
      providers: [
        JwtAuthGuard,
        LocalJwtStrategy,
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              ({ JWT_SECRET: SECRET, AUTH_MODE: 'local' })[key],
          },
        },
        {
          provide: ApiKeyStrategy,
          useValue: {
            validateWithRecord: async (key: string) => {
              if (key !== 'flui_key') throw new UnauthorizedException();
              return { user: { userId: 'key-owner' }, keyId: 'k1' };
            },
          },
        },
        {
          provide: GatewayAuthzService,
          useValue: {
            authorizeRoute: async () => ({ appSlug: 'app', endpoint: {} }),
          },
        },
        {
          provide: GatewaySsoService,
          useValue: {
            userFromCookie: async (_route: string, cookie?: string) =>
              cookie?.includes('route-cookie=ok')
                ? { userId: 'cookie-owner' }
                : null,
            cookieExpiresAt: () => null,
            issueCode: async () => ({ redirect: 'https://app.example.test' }),
            endpointFqdn: async () => 'app.example.test',
            loginUrl: () => 'https://dashboard.example.test/gateway-login',
            exchangeCode: async () => ({
              cookie: 'route-cookie=ok',
              returnUrl: 'https://app.example.test/x',
            }),
          },
        },
        { provide: InternalAppAuthzService, useValue: {} },
        { provide: InternalAppAuditService, useValue: {} },
        {
          provide: InstanceVisitsService,
          useValue: { visited: async () => 'open' },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (mode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = mode;
  });

  const open = (headers: Record<string, string>) =>
    request(app.getHttpServer()).get(PAGE).set(headers);
  const relay = (headers: Record<string, string>, body = {}) =>
    request(app.getHttpServer()).post(`${PAGE}/decide`).set(headers).send(body);

  it.each([
    ['an API key', () => 'Bearer flui_key', 'key-owner'],
    ['a Flui session token', () => `Bearer ${session}`, 'u1'],
  ])('opens with %s and keeps it from the app', async (_l, value, owner) => {
    const direct = await open({ authorization: value() }).expect(200);
    expect(direct.headers['x-auth-user']).toBe(owner);
    expect(direct.headers).not.toHaveProperty('authorization');

    const relayed = await relay({ authorization: value() }).expect(200);
    expect(relayed.body).toMatchObject({
      status: 200,
      headers: { 'X-Auth-User': owner },
    });
    expect(relayed.body.headers).not.toHaveProperty('Authorization');
  });

  it('opens with the cookie of the route, even beside a Flui session cookie', async () => {
    const res = await open({
      cookie: `flui_session=${session}; route-cookie=ok`,
    }).expect(200);
    expect(res.headers['x-auth-user']).toBe('cookie-owner');
  });

  it('does not open with the Flui session cookie alone', async () => {
    const cookie = `flui_session=${session}`;
    await open({ cookie }).expect(401);
    await open({ cookie: 'flui_session=flui_key' }).expect(401);
    await relay({ cookie }).expect(200, {
      status: 401,
      message: 'Unauthorized',
    });
  });

  it.each(['Basic YTpi', 'Bearer', 'Bearer not-a-token'])(
    'refuses "%s" whatever cookies come with it',
    async (authorization) => {
      const cookie = `flui_session=${session}; route-cookie=ok`;
      await open({ authorization, cookie }).expect(401);
      await relay({ authorization, cookie }).expect(401);
    },
  );

  it('sends a browser to sign in, also one still holding the Flui session cookie', async () => {
    for (const cookie of ['', `flui_session=${session}`]) {
      const res = await open({ accept: 'text/html', cookie }).expect(302);
      expect(res.headers.location).toBe(
        'https://dashboard.example.test/gateway-login',
      );
    }
  });

  it('turns the code into the cookie of the route', async () => {
    const res = await open({
      'x-forwarded-uri': '/.flui-sso/callback?code=abc',
    }).expect(302);
    expect(res.headers['set-cookie']).toEqual(['route-cookie=ok']);
    expect(res.headers.location).toBe('https://app.example.test/x');
  });

  it('still takes the Flui session cookie where the dashboard asks for a code', async () => {
    await request(app.getHttpServer())
      .post(`${PAGE}/sso-code`)
      .send({ returnUrl: 'https://app.example.test/x' })
      .expect(401);
    await request(app.getHttpServer())
      .post(`${PAGE}/sso-code`)
      .set({ cookie: `flui_session=${session}` })
      .send({ returnUrl: 'https://app.example.test/x' })
      .expect(200);
  });
});
