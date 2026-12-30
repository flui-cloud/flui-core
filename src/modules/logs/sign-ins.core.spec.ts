import { signInsOf } from './sign-ins.core';

const said = (...texts: string[]) =>
  signInsOf(
    texts.map((text, i) => ({ at: `2026-12-30T10:00:0${i}.000Z`, text })),
  );

describe('signInsOf', () => {
  it('counts a connection once, however many lines it wrote', () => {
    const { refused, addresses, names } = said(
      'Invalid user admin from 198.51.100.24 port 40112',
      'Connection closed by invalid user admin 198.51.100.24 port 40112 [preauth]',
      'Connection closed by authenticating user root 203.0.113.7 port 51022 [preauth]',
      'Disconnected from authenticating user root 203.0.113.7 port 51023 [preauth]',
      'Failed password for invalid user pi from 2001:db8::1 port 7 ssh2',
    );
    expect(refused).toBe(4);
    expect(addresses[0]).toEqual({
      address: '203.0.113.7',
      times: 2,
      names: ['root'],
    });
    expect(names).toContainEqual({ name: 'pi', times: 1 });
  });

  it('tells a certificate of Flui from a key', () => {
    const { accepted, refusedThenIn } = said(
      'Accepted publickey for root from 192.0.2.1 port 1 ssh2: ED25519-CERT SHA256:x ID flui',
      'Accepted publickey for root from 192.0.2.1 port 2 ssh2: ED25519-CERT SHA256:x ID flui',
      'Accepted publickey for root from 192.0.2.9 port 3 ssh2: ED25519 SHA256:y',
    );
    expect(accepted.map((a) => [a.withCertificate, a.times])).toEqual([
      [false, 1],
      [true, 2],
    ]);
    expect(refusedThenIn).toBe(false);
  });

  it('notices an address that failed and then got in', () => {
    expect(
      said(
        'Failed password for root from 203.0.113.7 port 1 ssh2',
        'Accepted password for root from 203.0.113.7 port 2 ssh2',
      ).refusedThenIn,
    ).toBe(true);
  });

  it('survives a name made to look like something else', () => {
    const { names, accepted, addresses } = said(
      'Invalid user Accepted publickey for root from 1.1.1.1 port 1 from 203.0.113.7 port 9',
    );
    expect(accepted).toEqual([]);
    expect(names).toHaveLength(1);
    expect(addresses).toMatchObject([{ address: '203.0.113.7', times: 1 }]);
  });

  it('has nothing to say about anything else', () => {
    expect(said('Server listening on 0.0.0.0 port 22.').refused).toBe(0);
  });
});
