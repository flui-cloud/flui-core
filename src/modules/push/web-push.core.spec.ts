import { createECDH, createPublicKey, verify } from 'node:crypto';
import {
  areBrowserKeys,
  isPushService,
  pushAuthorization,
  pushKeysFrom,
  pushTopic,
  sealFor,
} from './web-push.core';

const bytes = (value: string) => Buffer.from(value, 'base64url');

describe('web push', () => {
  it('writes what RFC 8291 writes for its own example', () => {
    const sealed = sealFor(
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      'When I grow up, I want to be a watermelon',
      {
        salt: bytes('DGv6ra1nlYgDCS1FRnbzlw'),
        privateKey: bytes('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
      },
    );
    expect(sealed.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('signs with a pair that is the same wherever the platform key is', () => {
    const secret = Buffer.alloc(32, 7);
    const keys = pushKeysFrom(secret);
    expect(pushKeysFrom(Buffer.alloc(32, 7)).publicKey).toBe(keys.publicKey);
    const now = new Date('2026-12-27T10:00:00Z');
    const header = pushAuthorization(
      'https://web.push.apple.com/abc',
      keys,
      now,
    );
    const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(header)!;
    expect(key).toBe(keys.publicKey);
    const [head, claims, signature] = token.split('.');
    expect(JSON.parse(bytes(claims).toString())).toEqual({
      aud: 'https://web.push.apple.com',
      exp: now.getTime() / 1000 + 12 * 3600,
      sub: 'https://flui.cloud',
    });
    const point = bytes(keys.publicKey);
    const publicKey = createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${head}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        bytes(signature),
      ),
    ).toBe(true);
  });

  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://db5p.notify.windows.com/w/?token=abc',
  ])('writes to %s', (endpoint) => expect(isPushService(endpoint)).toBe(true));

  it.each([
    'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://fcm.googleapis.com.evil.test/x',
    'https://evilpush.apple.com.test/x',
    'https://notpush-apple.com/x',
    'https://user:pass@web.push.apple.com/x',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/x',
    'https://[::1]/x',
    'file:///etc/passwd',
    'nonsense',
  ])('never writes to %s', (endpoint) =>
    expect(isPushService(endpoint)).toBe(false),
  );

  it('takes only keys a browser can have', () => {
    const browser = createECDH('prime256v1');
    browser.generateKeys();
    const p256dh = browser.getPublicKey().toString('base64url');
    const auth = Buffer.alloc(16, 1).toString('base64url');
    expect(areBrowserKeys(p256dh, auth)).toBe(true);
    expect(areBrowserKeys(p256dh, 'short')).toBe(false);
    expect(
      areBrowserKeys(Buffer.alloc(65, 4).toString('base64url'), auth),
    ).toBe(false);
  });

  it('names the subject so that a push service accepts it', () => {
    expect(pushTopic('a')).toMatch(/^[\w-]{32}$/);
    expect(pushTopic('a')).not.toBe(pushTopic('b'));
  });
});
