import {
  bucketCreatedByFlui,
  bucketKeptBecause,
  isUnderPrefix,
  provisionedByFlui,
  releaseRefusal,
} from './destination-release.util';

const dest = (over: Record<string, unknown> = {}) =>
  ({
    name: 'hetzner-backups',
    bucket: 'flui-backups-abcdef123456',
    pathPrefix: 'flui/c-1',
    metadata: { autoProvisioned: true },
    ...over,
  }) as never;

describe('a destination Flui provisioned', () => {
  it('is one the quick setup saved', () => {
    expect(provisionedByFlui(dest())).toBe(true);
    expect(provisionedByFlui(dest({ metadata: {} }))).toBe(false);
    expect(provisionedByFlui(dest({ metadata: null }))).toBe(false);
  });

  it('owns its bucket when it says it created it', () => {
    expect(
      bucketCreatedByFlui(
        dest({
          metadata: { autoProvisioned: true, bucketCreatedByFlui: true },
        }),
      ),
    ).toBe(true);
    expect(
      bucketCreatedByFlui(
        dest({
          metadata: { autoProvisioned: true, bucketCreatedByFlui: false },
        }),
      ),
    ).toBe(false);
  });

  it('counts a bucket saved before the flag as Flui’s when it carries the name Flui gives', () => {
    expect(bucketCreatedByFlui(dest())).toBe(true);
    expect(bucketCreatedByFlui(dest({ bucket: 'my-company-backups' }))).toBe(
      false,
    );
    expect(bucketCreatedByFlui(dest({ metadata: {} }))).toBe(false);
  });
});

describe('when Flui refuses to delete a destination’s data', () => {
  it('refuses a destination somebody connected by hand, naming the bucket', () => {
    const refusal = releaseRefusal(dest({ metadata: {}, bucket: 'mine' }));

    expect(refusal).toContain('Flui did not provision the destination');
    expect(refusal).toContain('mine');
  });

  it('refuses a destination with no folder of its own', () => {
    expect(releaseRefusal(dest({ pathPrefix: '/' }))).toContain(
      'no folder of its own',
    );
    expect(releaseRefusal(dest({ pathPrefix: null }))).not.toBeNull();
  });

  it('accepts a provisioned destination with its folder', () => {
    expect(releaseRefusal(dest())).toBeNull();
  });
});

describe('keys under a destination folder', () => {
  it('matches the folder itself and what is inside it, never a sibling that shares the start', () => {
    expect(isUnderPrefix('flui/c-1', 'flui/c-1')).toBe(true);
    expect(isUnderPrefix('flui/c-1/db/base.tar', 'flui/c-1')).toBe(true);
    expect(isUnderPrefix('flui/c-10/db/base.tar', 'flui/c-1')).toBe(false);
    expect(isUnderPrefix('other/c-1/x', 'flui/c-1')).toBe(false);
  });
});

describe('why a bucket stays', () => {
  const facts = {
    createdByFlui: true,
    sharedWithAnotherDestination: false,
    holdsOtherData: false as boolean | null,
  };

  it('goes only when Flui created it, nobody else uses it and nothing else is in it', () => {
    expect(bucketKeptBecause(facts)).toBeNull();
  });

  it('names the first reason it stays', () => {
    expect(bucketKeptBecause({ ...facts, createdByFlui: false })).toBe(
      'not_created_by_flui',
    );
    expect(
      bucketKeptBecause({ ...facts, sharedWithAnotherDestination: true }),
    ).toBe('used_by_another_destination');
    expect(bucketKeptBecause({ ...facts, holdsOtherData: true })).toBe(
      'holds_other_data',
    );
    expect(bucketKeptBecause({ ...facts, holdsOtherData: null })).toBe(
      'unreadable',
    );
  });
});
