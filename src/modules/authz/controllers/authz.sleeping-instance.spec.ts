jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: () => undefined }));

import { ForbiddenException } from '@nestjs/common';
import { AuthzController } from './authz.controller';

const ROUTE = '3f0c5a52-0000-4000-8000-000000000001';
const PAGE = { accept: 'text/html,*/*', 'x-forwarded-uri': '/reports?y=1' };

describe('opening an address of a temporary instance that sleeps', () => {
  const url = process.env.API_BASE_URL;
  beforeAll(() => {
    process.env.API_BASE_URL = 'https://api.example.test';
  });
  afterAll(() => {
    if (url === undefined) delete process.env.API_BASE_URL;
    else process.env.API_BASE_URL = url;
  });

  const make = (answer: string, signedIn = true, allowed = true) => {
    const visits = { visited: jest.fn(async () => answer) };
    const controller = new AuthzController(
      {} as never,
      {
        authorizeRoute: async () => {
          if (!allowed) throw new ForbiddenException('Not yours');
          return {
            appSlug: 'web',
            endpoint: { application: { id: 'a', stackInstanceId: 'i' } },
          };
        },
      } as never,
      {} as never,
      {
        userFromCookie: async () => (signedIn ? { userId: 'u1' } : null),
        cookieExpiresAt: () => null,
        endpointFqdn: async () => 'web.example.test',
        loginUrl: () => 'https://dashboard.example.test/gateway-login',
      } as never,
      visits as never,
    );
    return { controller, visits };
  };
  const res = () => {
    const r: any = { headers: {} };
    r.setHeader = (k: string, v: string) => (r.headers[k] = v);
    r.set = (all: Record<string, string>) => (Object.assign(r.headers, all), r);
    r.redirect = (code: number, to: string) =>
      Object.assign(r, { code, location: to });
    r.status = (code: number) => ((r.code = code), r);
    r.send = (body: string) => ((r.body = body), r);
    r.end = () => r;
    return r;
  };
  const open = async (
    controller: AuthzController,
    headers: Record<string, string>,
    user?: object,
  ) => {
    const r = res();
    await controller.gatewayRoute({ headers, user } as never, r, ROUTE);
    return r;
  };

  it('is never told of a visit nobody signed in for', async () => {
    const { controller, visits } = make('starting', false);
    const page = await open(controller, PAGE);
    expect(page.location).toBe('https://dashboard.example.test/gateway-login');
    await expect(
      open(controller, { accept: 'application/json' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(visits.visited).not.toHaveBeenCalled();
  });

  it('is never told of a visit by somebody who may not open it', async () => {
    const { controller, visits } = make('starting', true, false);
    await expect(open(controller, PAGE)).rejects.toMatchObject({ status: 403 });
    await expect(
      open(controller, { authorization: 'Bearer k' }, { userId: 'u2' }),
    ).rejects.toMatchObject({ status: 403 });
    const relayed = await controller.decideForRelay(
      { headers: {} } as never,
      ROUTE,
      { uri: '/', accept: 'text/html' } as never,
    );
    expect(relayed.status).toBe(403);
    expect(visits.visited).not.toHaveBeenCalled();
  });

  it('wakes it for a person, and shows a page of the platform meanwhile', async () => {
    const { controller, visits } = make('starting');
    const page = await open(controller, PAGE);
    expect(visits.visited).toHaveBeenCalledWith(
      expect.objectContaining({ stackInstanceId: 'i' }),
      { wakes: true },
    );
    expect(page.code).toBe(302);
    const to = new URL(page.location);
    expect(to.origin).toBe('https://api.example.test');
    expect(to.pathname).toContain(`/authz/gateway/${ROUTE}/waking`);
    expect(to.searchParams.get('to')).toBe('/reports?y=1');
    expect(to.searchParams.has('why')).toBe(false);
    expect(page.headers['Cache-Control']).toBe('no-store');
  });

  it('says there is no room', async () => {
    const page = await open(make('no_room').controller, PAGE);
    expect(new URL(page.location).searchParams.get('why')).toBe('room');
  });

  it('wakes it for a program with a credential, which is told to try again', async () => {
    const { controller, visits } = make('starting');
    await expect(
      open(controller, { authorization: 'Bearer k' }, { userId: 'u1' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(visits.visited).toHaveBeenCalledWith(expect.anything(), {
      wakes: true,
    });
  });

  it('does not wake it for what a page left open asks by itself', async () => {
    const { controller, visits } = make('asleep');
    await expect(
      open(controller, { accept: 'application/json', cookie: 'x' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(visits.visited).toHaveBeenCalledWith(expect.anything(), {
      wakes: false,
    });
  });

  it('tells a cluster relay the same, as something it can pass on', async () => {
    const { controller } = make('starting');
    const headers = { headers: {} } as never;
    expect(
      await controller.decideForRelay(headers, ROUTE, {
        uri: '/x',
        accept: 'text/html',
      } as never),
    ).toMatchObject({ status: 302 });
    expect(
      await controller.decideForRelay(headers, ROUTE, {
        uri: '/x',
        accept: 'application/json',
      } as never),
    ).toMatchObject({ status: 409 });
  });

  it.each([
    ['//evil.test/x'],
    ['https://evil.test/'],
    ['/"><script>alert(1)</script>'],
    ['javascript:alert(1)'],
    [['/a', '/b'] as never],
  ])('goes back to the instance and nowhere else: %s', async (to) => {
    const { controller, visits } = make('starting', false);
    const r = res();
    await controller.waking(r, ROUTE, to);
    expect(r.code).toBe(200);
    const links = [...r.body.matchAll(/(?:url=|href=")([^"]*)"/g)].map(
      ([, link]: string[]) => link,
    );
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(new URL(link.replaceAll('&amp;', '&')).host).toBe(
        'web.example.test',
      );
    }
    expect(r.body).not.toContain('<script');
    expect(r.headers['Content-Security-Policy']).toContain(
      "default-src 'none'",
    );
    expect(visits.visited).not.toHaveBeenCalled();
  });
});
