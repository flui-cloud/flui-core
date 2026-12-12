import {
  isProviderOffered,
  isUnofferedProvider,
  providerNotOfferedReason,
} from './offered-providers';

describe('the providers Flui buys machines from', () => {
  it('are hetzner, scaleway and ovh', () => {
    expect(['hetzner', 'scaleway', 'ovh'].every(isProviderOffered)).toBe(true);
    expect(isProviderOffered('contabo')).toBe(false);
    expect(isProviderOffered('byos')).toBe(false);
  });

  it('leave every other provider to the manual path, except a server already owned', () => {
    expect(isUnofferedProvider('contabo')).toBe(true);
    expect(isUnofferedProvider('digitalocean')).toBe(true);
    expect(isUnofferedProvider('byos')).toBe(false);
    expect(isUnofferedProvider('hetzner')).toBe(false);
  });

  it('name that path on every surface', () => {
    const reason = providerNotOfferedReason('contabo');
    expect(reason).toContain('Flui does not buy machines at contabo');
    expect(reason).toContain(
      '`flui cluster create <name> --provider byos --host <address>`',
    );
    expect(reason).toContain('A server you already own');
  });
});
