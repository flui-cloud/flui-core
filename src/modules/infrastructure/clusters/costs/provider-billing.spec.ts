import { costWhileStopped } from './provider-billing';

describe('what a stopped server costs', () => {
  it.each(['hetzner', 'ovh'])('promises no saving on %s', (provider) => {
    expect(costWhileStopped(provider)).toContain('saves nothing');
  });

  it('says what Scaleway still charges for', () => {
    expect(costWhileStopped('scaleway')).toContain(
      'still charges for their volumes and public addresses',
    );
  });

  it.each(['byos', 'contabo', 'aws'])('claims nothing about %s', (provider) => {
    expect(costWhileStopped(provider)).toContain('depends on who hosts it');
  });
});
