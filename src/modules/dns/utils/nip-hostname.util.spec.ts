import { leadsToPrivateNetwork } from './nip-hostname.util';

describe('leadsToPrivateNetwork', () => {
  it.each([
    'umami.10-77-0-50.nip.io',
    'umami.royal-gecko-72.192-168-1-50.nip.io',
    'umami.100-101-2-3.nip.io',
  ])('says so for %s', (fqdn) => {
    expect(leadsToPrivateNetwork(fqdn)).toBe(true);
  });

  it.each([
    'umami.162-55-157-62.nip.io',
    'umami.example.com',
    '10-77-0-50.example.com',
    '',
  ])('leaves %s alone', (fqdn) => {
    expect(leadsToPrivateNetwork(fqdn)).toBe(false);
  });
});
