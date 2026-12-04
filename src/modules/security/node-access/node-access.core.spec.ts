import {
  addressKey,
  isOutsideAddress,
  planSightings,
  sightingsOf,
} from './node-access.core';

const series = (metric: Record<string, string>) => ({ metric });
const login = (over: Record<string, string> = {}) =>
  series({
    cluster_id: 'c1',
    hostname: 'master-1',
    user: 'root',
    source_ip: '203.0.113.7',
    method: 'publickey',
    key_type: 'ED25519-CERT',
    ...over,
  });

describe('sightingsOf', () => {
  it('tells a certificate from a plain key and from a password', () => {
    const [cert, key, password] = sightingsOf([
      login(),
      login({ key_type: 'ED25519' }),
      login({ method: 'password', key_type: '' }),
    ]);
    expect(cert.certificate).toBe(true);
    expect(key.certificate).toBe(false);
    expect(password.certificate).toBe(false);
  });

  it('drops a series without the labels a sighting needs or with an address that is not one', () => {
    expect(
      sightingsOf([
        login({ cluster_id: '' }),
        login({ source_ip: 'not-an-address' }),
        series({ cluster_id: 'c1', hostname: 'master-1', user: 'root' }),
      ]),
    ).toEqual([]);
  });
});

describe('isOutsideAddress', () => {
  const own = new Set(['198.51.100.10', '10.0.0.2']);

  it('counts a public address that is none of the nodes', () => {
    expect(isOutsideAddress('203.0.113.7', own)).toBe(true);
    expect(isOutsideAddress('2001:db8:85a3::8a2e:370:7334', own)).toBe(true);
  });

  it('leaves out the nodes, the pod network, private and overlay addresses', () => {
    expect(isOutsideAddress('198.51.100.10', own)).toBe(false);
    expect(isOutsideAddress('10.42.0.17', own)).toBe(false);
    expect(isOutsideAddress('192.168.1.4', own)).toBe(false);
    expect(isOutsideAddress('100.64.3.1', own)).toBe(false);
    expect(isOutsideAddress('fd00::1', own)).toBe(false);
    expect(isOutsideAddress('::1', own)).toBe(false);
  });
});

describe('planSightings', () => {
  const own = new Set<string>();

  it('announces a certificate from a public address its cluster has not seen', () => {
    const plan = planSightings(sightingsOf([login()]), [], own);
    expect(plan.added).toEqual([
      {
        sighting: expect.objectContaining({ address: '203.0.113.7' }),
        known: false,
      },
    ]);
    expect(plan.announce).toEqual([addressKey('c1', '203.0.113.7')]);
  });

  it('records the pod the API signs in from as known and announces nothing', () => {
    const plan = planSightings(
      sightingsOf([login({ source_ip: '10.42.0.17' })]),
      [],
      own,
    );
    expect(plan.added[0].known).toBe(true);
    expect(plan.announce).toEqual([]);
  });

  it('records a plain key from a new address without announcing it twice: its own alert is already critical', () => {
    const plan = planSightings(
      sightingsOf([login({ key_type: 'ED25519' })]),
      [],
      own,
    );
    expect(plan.added[0].known).toBe(false);
    expect(plan.announce).toEqual([]);
  });

  it('announces an address still unknown and stays quiet on one marked known', () => {
    const plan = planSightings(
      sightingsOf([login(), login({ cluster_id: 'c2' })]),
      [
        { id: 'r1', clusterId: 'c1', address: '203.0.113.7', known: false },
        { id: 'r2', clusterId: 'c2', address: '203.0.113.7', known: true },
      ],
      own,
    );
    expect(plan.added).toEqual([]);
    expect(
      plan.seen.map((s) => s.id).sort((x, y) => x.localeCompare(y)),
    ).toEqual(['r1', 'r2']);
    expect(plan.announce).toEqual([addressKey('c1', '203.0.113.7')]);
  });

  it('keeps one row per cluster and address, whichever nodes it reached', () => {
    const plan = planSightings(
      sightingsOf([login(), login({ hostname: 'worker-1' })]),
      [],
      own,
    );
    expect(plan.added).toHaveLength(1);
    expect(plan.announce).toHaveLength(1);
  });
});
