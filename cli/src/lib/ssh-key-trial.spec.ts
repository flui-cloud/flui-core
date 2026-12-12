import { SshAccessNode } from './ssh-access-view';
import { notTriedBecause, trialArgs, trialVerdict } from './ssh-key-trial';

const key = (lastLogin?: string) => ({
  type: 'ssh-ed25519',
  fingerprint: 'SHA256:abc',
  comment: 'me@laptop',
  usable: true,
  ...(lastLogin ? { lastLogin } : {}),
});

const node = (over: Partial<SshAccessNode> = {}): SshAccessNode => ({
  name: 'own-master',
  address: '203.0.113.5',
  port: 22,
  user: 'root',
  reachable: true,
  passwordLogin: 'on',
  rootLogin: 'password',
  fluiRule: false,
  personalKeys: [key()],
  sshFrom: 'everyone',
  ...over,
});

describe('trying a key from this computer', () => {
  it('refuses passwords on this side, so only the key can get in', () => {
    expect(
      trialArgs({ address: '203.0.113.5', user: 'root', port: 22 }),
    ).toEqual([
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
      '-o',
      'PreferredAuthentications=publickey',
      '-o',
      'ConnectTimeout=15',
      'root@203.0.113.5',
      'true',
    ]);
    expect(
      trialArgs({ address: 'own.example', user: 'admin', port: 2222 }, '/k'),
    ).toEqual(
      expect.arrayContaining([
        '-p',
        '2222',
        '-i',
        '/k',
        'IdentitiesOnly=yes',
        'admin@own.example',
      ]),
    );
  });

  it('skips a server it cannot prove anything on, and says why', () => {
    expect(notTriedBecause(node(), 'own')).toBeUndefined();
    expect(notTriedBecause(node({ sshFrom: 'flui-only' }), 'own')).toMatch(
      /only Flui's control: flui ssh own\/own-master/,
    );
    expect(notTriedBecause(node({ personalKeys: [] }), 'own')).toMatch(
      /add-key own/,
    );
    expect(
      notTriedBecause(
        node({ reachable: false, problem: 'unreachable' }),
        'own',
      ),
    ).toBe('unreachable');
  });

  it('is proven only when the server log shows the key after the try started', () => {
    const startedAt = Date.parse('2026-12-12T10:00:00Z');
    expect(
      trialVerdict(
        true,
        node({ personalKeys: [key('2026-12-12T10:00:30Z')] }),
        startedAt,
      ),
    ).toEqual({ outcome: 'proven', key: 'me@laptop' });
    expect(
      trialVerdict(
        true,
        node({ personalKeys: [key('2026-12-01T10:00:00Z')] }),
        startedAt,
      ),
    ).toEqual({ outcome: 'not-recorded' });
    expect(trialVerdict(false, node(), startedAt)).toEqual({
      outcome: 'refused',
      keys: ['me@laptop'],
    });
  });
});
