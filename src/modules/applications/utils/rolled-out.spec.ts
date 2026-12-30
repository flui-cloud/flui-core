jest.mock('@kubernetes/client-node', () => ({}));

import { hasNewContent } from './rolled-out';

const release = (over: Partial<Parameters<typeof hasNewContent>[0][0]>) => ({
  askedDigest: null,
  ranDigest: null,
  atRelease: true,
  ...over,
});

describe('whether a tag released before now carries something new', () => {
  it('does when the content differs from what ran', () => {
    expect(hasNewContent([release({ ranDigest: 'a' })], 'b', false)).toBe(true);
  });

  it('does not when that content ran, or was asked for and failed', () => {
    expect(hasNewContent([release({ ranDigest: 'b' })], 'b', true)).toBe(false);
    expect(
      hasNewContent(
        [release({ ranDigest: 'a' }), release({ askedDigest: 'b' })],
        'b',
        false,
      ),
    ).toBe(false);
  });

  it('is told by the newest release whose content is known, run or only asked for', () => {
    const failedThen = [
      release({ askedDigest: 'c' }),
      release({ ranDigest: 'a' }),
    ];
    expect(hasNewContent(failedThen, 'b', false)).toBe(true);
    const unknownThen = [release({}), release({ ranDigest: 'a' })];
    expect(hasNewContent(unknownThen, 'b', false)).toBe(true);
  });

  it('does not when nobody knows what ran', () => {
    expect(hasNewContent([release({})], 'b', true)).toBe(false);
  });

  it('leaves a release older than digests alone until its build reports again', () => {
    const readLater = [release({ ranDigest: 'a', atRelease: false })];
    expect(hasNewContent(readLater, 'b', false)).toBe(false);
    expect(hasNewContent(readLater, 'b', true)).toBe(true);
  });
});
