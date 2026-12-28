import { githubFailure } from './github-failure';

const now = Date.parse('2026-01-01T10:00:00Z');
const refused = (status: number, headers: object = {}, message = 'no') =>
  Object.assign(new Error(message), { status, response: { headers } });

describe('what a refusal from GitHub means', () => {
  it.each([
    [refused(401), 'no longer accepts'],
    [refused(403), 'does not let Flui'],
    [refused(404), 'can no longer see acme/shop'],
    [refused(500, {}, 'bad gateway'), 'did not answer (bad gateway)'],
    [new Error('getaddrinfo'), 'did not answer (getaddrinfo)'],
  ])('is said in words, and asks for no wait', (err, words) => {
    const failure = githubFailure(err, 'acme/shop', now);
    expect(failure.reason).toContain(words);
    expect(failure.waitUntil).toBeNull();
  });

  it.each([
    [
      'the moment its allowance returns',
      refused(403, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(now / 1000 + 900),
      }),
      900,
    ],
    ['the seconds it asks for', refused(429, { 'retry-after': '30' }), 30],
    [
      'a minute when it names none',
      refused(403, {}, 'You have exceeded a secondary rate limit'),
      60,
    ],
    [
      'never more than two hours',
      refused(429, { 'retry-after': '999999' }),
      7200,
    ],
  ])('asks to wait for %s', (_what, err, seconds) => {
    const failure = githubFailure(err, 'acme/shop', now);
    expect(failure.waitUntil).toBe(now + seconds * 1000);
    expect(failure.reason).toContain('asked Flui to wait');
  });
});
