import { lostReleasesLine } from './lost-releases';

const release = (revisionNumber: number) => ({
  revisionNumber,
  imageRef: 'ghcr.io/acme/web:1',
  releasedAt: '2026-12-01T00:00:00Z',
});

describe('lostReleasesLine', () => {
  it('names the releases a deleted image takes away', () => {
    expect(lostReleasesLine([release(7)])).toBe(
      'Release #7 ran this image and can no longer be restored.',
    );
    expect(lostReleasesLine([release(7), release(5)])).toBe(
      'Releases #7, #5 ran this image and can no longer be restored.',
    );
  });
});
