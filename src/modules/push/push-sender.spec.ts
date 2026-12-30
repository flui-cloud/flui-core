import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import { PlannedPush } from './push-message';
import { PushSender } from './push-sender';

const browser = createECDH('prime256v1');
browser.generateKeys();
const auth = Buffer.alloc(16, 9);
const target = {
  endpoint: 'https://web.push.apple.com/abc',
  p256dh: browser.getPublicKey().toString('base64url'),
  auth: auth.toString('base64url'),
};
const push: PlannedPush = {
  message: { v: 1, about: 'request', id: 'item-1' },
  ttlSeconds: 90,
  urgent: true,
  ring: 'answer' as const,
};

/** What the browser does with it. */
function opened(body: Uint8Array): string {
  const sealed = Buffer.from(body);
  const salt = sealed.subarray(0, 16);
  const theirs = sealed.subarray(21, 86);
  const info = Buffer.concat([
    Buffer.from('WebPush: info\0'),
    browser.getPublicKey(),
    theirs,
  ]);
  const key = Buffer.from(
    hkdfSync('sha256', browser.computeSecret(theirs), auth, info, 32),
  );
  const part = (name: string, length: number) =>
    Buffer.from(
      hkdfSync('sha256', key, salt, `Content-Encoding: ${name}\0`, length),
    );
  const box = createDecipheriv(
    'aes-128-gcm',
    part('aes128gcm', 16),
    part('nonce', 12),
  );
  box.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([
    box.update(sealed.subarray(86, -16)),
    box.final(),
  ]);
  return text.subarray(0, -1).toString();
}

describe('PushSender', () => {
  const sender = new PushSender({
    deriveSubkey: () => Buffer.alloc(32, 3),
  } as unknown as EncryptionService);
  const answer = jest.spyOn(globalThis, 'fetch');
  const says = (status: number) =>
    answer.mockResolvedValue(new Response(null, { status }));

  beforeEach(() => answer.mockReset());
  afterAll(() => answer.mockRestore());

  it('hands over a message only that browser can read', async () => {
    says(201);
    expect(await sender.send(target, push)).toBe('sent');
    const [url, init] = answer.mock.calls[0];
    expect(url).toBe(target.endpoint);
    expect(init).toMatchObject({
      redirect: 'manual',
      headers: { TTL: '90', Urgency: 'high' },
    });
    const body = init!.body as Uint8Array;
    expect(Buffer.from(body).toString('latin1')).not.toContain('item-1');
    expect(JSON.parse(opened(body))).toEqual(push.message);
  });

  it.each([
    [404, 'gone'],
    [410, 'gone'],
    [403, 'failed'],
    [429, 'failed'],
    [503, 'failed'],
    [302, 'failed'],
  ])('an answer of %s means %s', async (status, outcome) => {
    says(status);
    expect(await sender.send(target, push)).toBe(outcome);
  });

  it('survives a service that does not answer', async () => {
    answer.mockRejectedValue(new Error('timeout'));
    expect(await sender.send(target, push)).toBe('failed');
  });

  it('calls nobody for an address that is no push service', async () => {
    expect(
      await sender.send({ ...target, endpoint: 'https://10.0.0.1/' }, push),
    ).toBe('gone');
    expect(answer).not.toHaveBeenCalled();
  });
});
