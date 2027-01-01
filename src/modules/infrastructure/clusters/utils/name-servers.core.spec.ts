import {
  DEFAULT_NAME_SERVERS,
  certificateNameServers,
  describeNameServers,
  nameServersEnv,
  nameServersOf,
  onItsOwnServers,
  parseNameServers,
  readyChoiceOf,
  recordedNameServers,
  sameChoice,
  slowForNewNames,
  wrongChoice,
} from './name-servers.core';

const addresses = (...servers: string[]) => ({
  source: 'addresses' as const,
  servers,
});

describe('the name servers of a cluster', () => {
  it('starts a new one with Quad9, unfiltered, and Cloudflare', () => {
    expect(DEFAULT_NAME_SERVERS).toEqual(addresses('9.9.9.10', '1.1.1.1'));
  });

  it('gives a server added to an older cluster what the others got, not the new default', () => {
    expect(nameServersEnv(nameServersOf({}))).toEqual({
      PIN_HOST_DNS: 'true',
      HOST_DNS_SERVERS: '1.1.1.1 8.8.8.8',
    });
  });

  it('gives a server added later what was chosen', () => {
    expect(
      nameServersEnv(nameServersOf({ nameServers: addresses('10.0.0.53') })),
    ).toEqual({ PIN_HOST_DNS: 'true', HOST_DNS_SERVERS: '10.0.0.53' });
    expect(
      nameServersEnv(nameServersOf({ nameServers: { source: 'provider' } })),
    ).toEqual({ PIN_HOST_DNS: 'false', HOST_DNS_SERVERS: '' });
  });

  it.each([
    ['quad9-cloudflare', addresses('9.9.9.10', '1.1.1.1')],
    ['cloudflare-google', addresses('1.1.1.1', '8.8.8.8')],
    ['provider', { source: 'provider' }],
    ['10.0.0.53, 9.9.9.10', addresses('10.0.0.53', '9.9.9.10')],
  ])('reads "%s"', (text, choice) => {
    expect(parseNameServers(text)).toEqual(choice);
  });

  it.each([
    [[], 'At least one'],
    [['9.9.9.10', '1.1.1.1', '8.8.8.8', '10.0.0.53'], 'At most 3'],
    [['9.9.9.10', '9.9.9.10'], 'written twice'],
    [['dns.example.com'], 'is not an IP address'],
    [['2620:fe::10'], 'is an IPv6 address'],
    [['127.0.0.53'], 'not the address of another machine'],
    [['169.254.169.254'], 'applications on it cannot reach it'],
    [['10.43.0.10'], "the cluster's own network"],
    [['9.9.9.10', '10.42.3.7'], 'would ask itself'],
    [['9.9.9.10; reboot'], 'is not an IP address'],
  ])('refuses %j', (servers, said) => {
    expect(wrongChoice({ source: 'addresses', servers })).toContain(said);
  });

  it('refuses a server of the cluster itself, by either of its addresses', () => {
    const own = [
      { serverName: 'm-1', ipAddress: '203.0.113.5', privateIp: '10.0.0.2' },
    ];
    expect(onItsOwnServers(addresses('9.9.9.10', '10.0.0.2'), own)).toContain(
      '10.0.0.2 is m-1',
    );
    expect(onItsOwnServers(addresses('203.0.113.5'), own)).toContain('m-1');
    expect(onItsOwnServers(addresses('10.0.0.53'), own)).toBeNull();
    expect(onItsOwnServers({ source: 'provider' }, own)).toBeNull();
  });

  it("refuses the provider's own only where applications cannot reach it", () => {
    expect(wrongChoice({ source: 'provider' }, 'google')).toContain(
      'Choose others',
    );
    expect(wrongChoice({ source: 'provider' }, 'hetzner')).toBeNull();
  });

  it('warns about certificates unless every one is a public one', () => {
    expect(slowForNewNames(addresses('9.9.9.10', '8.8.8.8'))).toBe(false);
    expect(slowForNewNames(addresses('9.9.9.10', '10.0.0.53'))).toBe(true);
    expect(slowForNewNames({ source: 'provider' })).toBe(true);
  });

  it('checks certificates through the ones chosen', () => {
    expect(certificateNameServers(addresses('9.9.9.10', '10.0.0.53'))).toBe(
      '9.9.9.10:53,10.0.0.53:53',
    );
    expect(certificateNameServers({ source: 'provider' })).toBeNull();
  });

  it('ignores what it cannot read in a record', () => {
    expect(recordedNameServers({ nameServers: 'x' })).toBeNull();
    expect(recordedNameServers({ nameServers: addresses() })).toBeNull();
    expect(recordedNameServers(null)).toBeNull();
  });

  it('says who they are and tells choices apart', () => {
    expect(describeNameServers(addresses('9.9.9.10', '10.0.0.53'))).toBe(
      '9.9.9.10 (Quad9), 10.0.0.53',
    );
    expect(readyChoiceOf(addresses('1.1.1.1', '8.8.8.8'))?.id).toBe(
      'cloudflare-google',
    );
    expect(
      sameChoice(addresses('9.9.9.10', '1.1.1.1'), addresses('1.1.1.1')),
    ).toBe(false);
    expect(sameChoice({ source: 'provider' }, { source: 'provider' })).toBe(
      true,
    );
  });
});
