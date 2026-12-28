import { oneLine, ownPath, shownState } from './inbox.core';

describe('what an item may say', () => {
  it.each([
    ['postgres://shop:hunter2@db:5432/shop refused', 'hunter2'],
    ['DB_PASSWORD=hunter2 is not valid', 'hunter2'],
    ['{"apiKey":"hunter2"} rejected', 'hunter2'],
    ['Authorization: Bearer abcdef0123456789', 'abcdef0123456789'],
    ['key flui_3f9a0c1b2d4e5f60718293a4b5c6d7e8f9012345 refused', '3f9a0c1b'],
    [
      '-----BEGIN PRIVATE KEY-----\nMIIEvhunter2\n-----END PRIVATE KEY-----',
      'hunter2',
    ],
  ])('leaves the secret out of %s', (text, secret) => {
    expect(oneLine(text)).not.toContain(secret);
    expect(oneLine(text)).toContain('[hidden]');
  });

  it('keeps an ordinary error readable, on one line', () => {
    expect(oneLine('Not enough memory\n  on   the server')).toBe(
      'Not enough memory on the server',
    );
  });

  it.each(['pass', 'token', 'secret.', 'api_key-', '"cookie'])(
    'reads a text of nothing but "%s" without holding the API up',
    (word) => {
      const started = performance.now();
      oneLine(word.repeat(2_000));
      expect(performance.now() - started).toBeLessThan(200);
    },
  );

  it('keeps only the start of a long output, quickly', () => {
    const at = Date.now();
    const line = oneLine('a'.repeat(200_000)) ?? '';
    expect(line.length).toBeLessThanOrEqual(280);
    expect(oneLine('x '.repeat(4000))).toMatch(/…$/);
    expect(Date.now() - at).toBeLessThan(500);
  });

  it('links only to pages of this dashboard', () => {
    expect(ownPath('/apps/applications/1')).toBe('/apps/applications/1');
    for (const link of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      'javascript:alert(1)',
    ]) {
      expect(ownPath(link)).toBeNull();
    }
  });
});

describe('an item nobody answered in time', () => {
  const at = new Date('2026-12-27T10:00:00Z');
  const before = new Date('2026-12-27T09:59:00Z');
  const after = new Date('2026-12-27T10:01:00Z');

  it('shows as expired, and only if it was waiting', () => {
    expect(shownState({ state: 'waiting', openUntil: before }, at)).toBe(
      'expired',
    );
    expect(shownState({ state: 'waiting', openUntil: after }, at)).toBe(
      'waiting',
    );
    expect(shownState({ state: 'done', openUntil: before }, at)).toBe('done');
  });
});
