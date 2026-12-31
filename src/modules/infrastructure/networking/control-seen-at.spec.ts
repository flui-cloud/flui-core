jest.mock('@kubernetes/client-node', () => ({}));

import { execFileSync } from 'node:child_process';
import {
  SEEN_AT_LINE,
  controlSeenAt,
  dialedAt,
  isPrivateIpv4,
  readSeenAt,
} from './control-seen-at';

const PRIVATE = { ipAddress: '192.168.1.50' };

describe('where a server without a public address sees Flui', () => {
  const said = (connection: string) =>
    execFileSync('sh', ['-c', SEEN_AT_LINE], {
      env: { SSH_CONNECTION: connection },
      encoding: 'utf8',
    });

  it('is the address its own SSH session comes from', () => {
    const out = said('10.8.0.1 50122 192.168.1.50 22');
    expect(readSeenAt(`something else\n${out}`, PRIVATE)).toBe('10.8.0.1');
  });

  it('can be the address of a VPN that numbers its machines as carriers do', () => {
    const out = said('100.101.5.9 50122 100.99.1.2 22');
    expect(readSeenAt(out, { ipAddress: '100.99.1.2' })).toBe('100.101.5.9');
    expect(readSeenAt(said('100.128.0.1 1 2 22'), PRIVATE)).toBeUndefined();
  });

  it('is left alone where the server is public, or Flui is', () => {
    const out = said('10.8.0.1 50122 192.168.1.50 22');
    expect(readSeenAt(out, { ipAddress: '203.0.113.7' })).toBeUndefined();
    expect(readSeenAt(said('203.0.113.9 1 2 22'), PRIVATE)).toBeUndefined();
    expect(readSeenAt(said(''), PRIVATE)).toBeUndefined();
    expect(readSeenAt('', PRIVATE)).toBeUndefined();
  });

  it('is read from the cluster only when it is an address', () => {
    expect(controlSeenAt({ metadata: { controlSeenAt: '10.8.0.1' } })).toBe(
      '10.8.0.1',
    );
    expect(
      controlSeenAt({ metadata: { controlSeenAt: 'x; y' } }),
    ).toBeUndefined();
    expect(controlSeenAt({ metadata: null })).toBeUndefined();
  });

  it('is where the server dials Flui, unless there are several to dial', () => {
    const one = { endpoint: '203.0.113.9:51821', publicKey: 'a' };
    const two = { endpoint: '203.0.113.10:51821', publicKey: 'b' };
    expect(dialedAt([one], '10.8.0.1')).toEqual([
      { endpoint: '10.8.0.1:51821', publicKey: 'a' },
    ]);
    expect(dialedAt([one], undefined)).toEqual([one]);
    expect(dialedAt([one, two], '10.8.0.1')).toEqual([one, two]);
  });

  it('tells private addresses from the others', () => {
    for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.9.9', '192.168.0.1'])
      expect(isPrivateIpv4(ip)).toBe(true);
    for (const ip of ['172.32.0.1', '8.8.8.8', '100.64.0.1', '', null])
      expect(isPrivateIpv4(ip)).toBe(false);
  });
});
