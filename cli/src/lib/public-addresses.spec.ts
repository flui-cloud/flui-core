import { publicAddressesOf } from './public-addresses';

describe('publicAddressesOf', () => {
  const NIP = 'demo.203-0-113-7.nip.io';

  it('shows the addresses the profile reaches the installation at', () => {
    expect(
      publicAddressesOf(
        {
          getApiUrl: () => 'https://api.example.com/api/v1',
          getDashboardUrl: () => 'https://dashboard.example.com',
        },
        NIP,
      ),
    ).toEqual({
      api: 'https://api.example.com',
      dashboard: 'https://dashboard.example.com',
    });
  });

  it('falls back to the names it was installed with when the profile knows none', () => {
    expect(
      publicAddressesOf(
        { getApiUrl: () => null, getDashboardUrl: () => null },
        NIP,
      ),
    ).toEqual({ api: `https://api.${NIP}`, dashboard: `https://app.${NIP}` });
  });
});
