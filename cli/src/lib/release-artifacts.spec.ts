import { shortCommit, shortDigest } from './release-artifacts';

describe('what a release ran, in a row of the table', () => {
  it('shortens the commit and the digest', () => {
    const release = {
      commitSha: '0123456789abcdef',
      digest: `sha256:${'ab'.repeat(32)}`,
    };
    expect(shortCommit(release)).toBe('0123456');
    expect(shortDigest(release)).toBe('abababababab');
  });

  it('says a digest nobody could read is unknown, not missing', () => {
    expect(shortDigest({ digest: null })).toBe('unknown');
    expect(shortCommit({ commitSha: null })).toBe('-');
  });

  it('leaves the column blank with an API that does not answer it', () => {
    expect(shortDigest({})).toBe('-');
  });
});
