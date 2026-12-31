import { sharedVolumeGb } from './shared-volume-size';

describe('the shared disk of a new cluster', () => {
  it('is the suggested size, or the smallest the provider makes', () => {
    expect(sharedVolumeGb(undefined)).toBe(20);
    expect(sharedVolumeGb(undefined, 10)).toBe(20);
    expect(sharedVolumeGb(undefined, 50)).toBe(50);
  });

  it('is the one asked for', () => {
    expect(sharedVolumeGb(80, 50)).toBe(80);
  });

  it('is refused before anything is made when the provider has none so small', () => {
    expect(() => sharedVolumeGb(20, 50)).toThrow('smaller than 50 GB');
  });
});
