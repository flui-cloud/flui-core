import { endAfterPause, placeOf, restorableIn } from './kept-destination.util';

describe('the place of a storage', () => {
  const place = placeOf({
    endpoint: 'https://s3.example.com',
    bucket: 'shelf',
    pathPrefix: 'flui/one',
  });

  it.each([
    ['HTTPS://S3.example.com/', 'flui/one'],
    ['s3.example.com', '/flui/one/'],
    ['https://s3.example.com:443', 'flui//one'],
  ])('is the same however it is typed: %s %s', (endpoint, pathPrefix) => {
    expect(placeOf({ endpoint, bucket: 'shelf', pathPrefix })).toBe(place);
  });

  it.each([
    ['https://s3.other.com', 'shelf', 'flui/one'],
    ['https://s3.example.com:9000', 'shelf', 'flui/one'],
    ['https://s3.example.com', 'shelf2', 'flui/one'],
    ['https://s3.example.com', 'shelf', 'flui/One'],
    ['https://s3.example.com', 'shelf', undefined],
  ])('is another one for %s %s %s', (endpoint, bucket, pathPrefix) => {
    expect(placeOf({ endpoint, bucket, pathPrefix })).not.toBe(place);
  });
});

describe('the end of a backup that Flui did not look after for a while', () => {
  const day = 24 * 60 * 60 * 1000;
  const kept = new Date('2027-01-01T00:00:00Z');
  const now = new Date(kept.getTime() + 40 * day);

  it('moves by as long as it was forgotten', () => {
    const end = new Date(kept.getTime() + 5 * day).toISOString();
    expect(endAfterPause(end, kept, now)).toEqual(
      new Date(now.getTime() + 5 * day),
    );
  });

  it('stays without one', () => {
    expect(endAfterPause(null, kept, now)).toBeUndefined();
  });
});

it('counts only the backups that can be restored', () => {
  expect(
    restorableIn({
      artifacts: [],
      locations: [
        { state: 'available' },
        { state: 'verified' },
        { state: 'failed' },
      ],
      workspaceCopies: [{ status: 'done' }],
    } as never),
  ).toBe(3);
});
