import {
  challengeOf,
  cookieName,
  deviceOf,
  isDashboardOrigin,
  readCookie,
  safeReturnPath,
  sessionLife,
  tokenUse,
} from './web-session.core';

const env = (over: Record<string, string>) => over as NodeJS.ProcessEnv;

describe('who may act with the cookie', () => {
  const production = env({
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://app.example.com/',
    CORS_ORIGINS: 'https://other.example.com, https://third.example.com/path',
  });

  it.each([
    'https://app.example.com',
    'https://other.example.com',
    'https://third.example.com',
  ])('the dashboard at %s', (origin) => {
    expect(isDashboardOrigin(origin, production)).toBe(true);
  });

  it.each([
    'https://shop.example.com',
    'https://app.example.com.evil.test',
    'http://app.example.com',
    'http://localhost:4200',
    'null',
    '',
    undefined,
  ])('never %s', (origin) => {
    expect(isDashboardOrigin(origin, production)).toBe(false);
  });

  it('a page on this computer, only outside production', () => {
    expect(isDashboardOrigin('http://localhost:4200', env({}))).toBe(true);
    expect(isDashboardOrigin('http://localhost.evil.test', env({}))).toBe(
      false,
    );
  });
});

describe('where a sign-in comes back to', () => {
  it.each(['/apps/shop?tab=logs#top', '/agents/requests/1?from=agent'])(
    'the page it left: %s',
    (path) => expect(safeReturnPath(path)).toBe(path),
  );

  it.each([
    'https://evil.test',
    '//evil.test',
    '/\\evil.test',
    '/a\\..\\b',
    '/a\n/b',
    `/${'a'.repeat(3000)}`,
    42,
    undefined,
  ])('never %p', (path) => expect(safeReturnPath(path)).toBe('/'));
});

describe('when the provider is asked again', () => {
  const now = new Date('2027-01-01T12:00:00Z');
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

  it.each([
    ['fresh', 60, -5, true, 'use'],
    ['used for a while', 60, -20, true, 'renew-soon'],
    ['about to end', 0.5, -5, true, 'renew-soon'],
    ['over', -1, -20, true, 'renew-first'],
    ['long, and nothing to renew it with', 60, -20, false, 'use'],
    ['over, and nothing to renew it with', -1, -20, false, 'renew-first'],
  ])('%s', (_label, ends, renewed, renewable, expected) => {
    expect(
      tokenUse(
        { accessExpiresAt: at(ends), renewedAt: at(renewed) },
        now,
        renewable,
      ),
    ).toBe(expected);
  });
});

it('reads one cookie and is not confused by its neighbours', () => {
  expect(readCookie('a=1; xflui_web=no; flui_web=yes==', 'flui_web')).toBe(
    'yes==',
  );
  expect(readCookie('flui_web=', 'flui_web')).toBeNull();
  expect(readCookie(undefined, 'flui_web')).toBeNull();
  expect(cookieName('flui_web', true)).toBe('__Host-flui_web');
});

it('names a device in words, never the raw header', () => {
  const iphone =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
  expect(deviceOf(iphone)).toBe('Safari on iPhone');
  expect(deviceOf('<script>')).toBe('Unknown device');
});

it('keeps the default life when the setting is not a number', () => {
  const day = 86_400_000;
  expect(sessionLife(env({ FLUI_WEB_SESSION_IDLE_DAYS: 'x' }))).toEqual({
    idleMs: 7 * day,
    maxMs: 30 * day,
  });
  expect(sessionLife(env({ FLUI_WEB_SESSION_IDLE_DAYS: '1' })).idleMs).toBe(
    day,
  );
});

it('derives the challenge the way RFC 7636 does', () => {
  expect(challengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  );
});
