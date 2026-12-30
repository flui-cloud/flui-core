import { EgressPort } from './egress-policy.core';
import {
  asRange,
  holds,
  isPrivate,
  neverListed,
  openedBy,
  ownRanges,
} from './listed-addresses.core';

const tcp = (...ports: number[]): EgressPort[] =>
  ports.map((port) => ({ port, protocol: 'TCP' as const }));
const place = {
  own: ownRanges('10.0.0.0/16'),
  servers: ['198.51.100.200', '192.0.2.9'],
  policy: null as { ports: EgressPort[] } | null,
};
const why = (address: string, ports = tcp(5432), more: object = {}) =>
  neverListed({ address: asRange(address), ports }, { ...place, ...more });

describe('what can never be on the list of an instance', () => {
  it.each([
    ['everything', '0.0.0.0/0'],
    ['half of it', '128.0.0.0/1'],
    ['this machine', '127.0.0.1'],
    ['the service of the provider', '169.254.169.254'],
    ['a range that takes that service in', '169.0.0.0/8'],
    ['the service of another provider', '168.63.129.16'],
    ['a range that takes that one in', '168.63.129.0/24'],
    ['many at once', '224.0.0.1'],
    ['a pod', '10.42.3.7'],
    ['the services', '10.43.0.1'],
    ['the network of the servers', '10.0.0.5'],
    ['a range around the cluster', '10.0.0.0/8'],
    ['a server of this cluster', '198.51.100.200'],
    ['a server of another cluster', '192.0.2.9'],
    ['a range with a server in it', '198.51.100.0/24'],
  ])('%s', (_what, address) => {
    expect(why(address)).toContain(address);
  });

  it('is said with its reason', () => {
    expect(why('192.0.2.9')).toContain('a server of this Flui installation');
    expect(why('10.42.3.7')).toContain('the network of a cluster');
  });

  it('takes the pool of the network between servers in, whichever it is', () => {
    expect(ownRanges(null, '172.30.0.0/16')).toContain('172.30.0.0/16');
    expect(ownRanges(' ', 'nothing')).not.toContain('nothing');
    expect(
      why('172.30.1.1', tcp(443), { own: ownRanges(null, '172.30.0.0/16') }),
    ).toContain('the network of a cluster');
  });

  it('is a port that the cluster does not let applications out on', () => {
    expect(why('198.51.100.7')).toBeNull();
    expect(why('198.51.100.7', tcp(25, 5432))).toContain('on port 25');
    expect(why('198.51.100.7', [{ port: 25, protocol: 'UDP' }])).toBeNull();
    const policy = { ports: tcp(443) };
    expect(why('198.51.100.7', tcp(443), { policy })).toBeNull();
    expect(why('198.51.100.7', tcp(443, 5432), { policy })).toContain(
      'An administrator can open it',
    );
    expect(
      why('198.51.100.7', [{ port: 443, protocol: 'UDP' }], { policy }),
    ).not.toBeNull();
    expect(
      why('198.51.100.7', tcp(443), { policy: { ports: [] } }),
    ).not.toBeNull();
  });
});

it('knows a private address, and a range that takes one in', () => {
  expect(
    ['10.9.0.1/32', '172.0.0.0/8', '192.168.1.0/24'].map(isPrivate),
  ).toEqual([true, true, true]);
  expect(isPrivate('198.51.100.0/24')).toBe(false);
});

it('compares ranges by what they hold', () => {
  expect(holds('0.0.0.0/0', '255.255.255.255/32')).toBe(true);
  expect(holds('198.51.100.0/25', '198.51.100.128/32')).toBe(false);
  expect(holds('198.51.100.0/25', '198.51.100.0/24')).toBe(false);
});

describe('what the list opens', () => {
  const listed = [
    { address: '198.51.100.0/24', ports: tcp(443, 5432) },
    { address: '192.0.2.10/32', ports: tcp(6379) },
  ];

  it('is each address on its ports', () => {
    expect(openedBy(listed, { closedTo: [], policy: null })).toEqual([
      { cidr: '198.51.100.0/24', except: [], ports: tcp(443, 5432) },
      { cidr: '192.0.2.10/32', except: [], ports: tcp(6379) },
    ]);
  });

  it('leaves out a server that came since, alone or inside a range', () => {
    expect(
      openedBy(listed, {
        closedTo: ['198.51.100.77/32', '192.0.2.10/32'],
        policy: null,
      }),
    ).toEqual([
      {
        cidr: '198.51.100.0/24',
        except: ['198.51.100.77/32'],
        ports: tcp(443, 5432),
      },
    ]);
  });

  it('never goes past the rule of the cluster', () => {
    expect(
      openedBy(listed, { closedTo: [], policy: { ports: tcp(443) } }),
    ).toEqual([{ cidr: '198.51.100.0/24', except: [], ports: tcp(443) }]);
  });
});
