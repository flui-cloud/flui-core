import { askedLimits, limitWords, missingLimit } from './key-limits';

describe('the limits of a key', () => {
  it('sends only what was asked for', () => {
    expect(askedLimits({})).toEqual({});
    expect(
      askedLimits({ project: ['p1'], 'temporary-instances-only': true }),
    ).toEqual({ projectIds: ['p1'], temporaryInstancesOnly: true });
  });

  it('notices a key that came back without the limit it was asked for', () => {
    const asked = { temporaryInstancesOnly: true };
    expect(missingLimit(asked, {})).toBe('temporary instances only');
    expect(missingLimit(asked, { temporaryInstancesOnly: true })).toBeNull();
    expect(missingLimit({ projectIds: ['p1'] }, { projectIds: null })).toBe(
      'the projects you named',
    );
    expect(
      missingLimit({ projectIds: ['p1', 'p2'] }, { projectIds: ['p2', 'p1'] }),
    ).toBeNull();
    expect(missingLimit({}, {})).toBeNull();
  });

  it('says the limits in words, and nothing for a key without any', () => {
    expect(limitWords({ projectIds: null })).toBeNull();
    expect(
      limitWords({
        temporaryInstancesOnly: true,
        projectIds: ['p1'],
        applicationIds: ['a', 'b'],
      }),
    ).toBe('temporary instances, 1 project, 2 applications');
  });
});
