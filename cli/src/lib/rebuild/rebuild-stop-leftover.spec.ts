import { leftoverAdvice } from './rebuild-stop';
import { ProfileManager } from '../profile-manager';
import type { RebuildRecord } from './rebuild-record';

const record = (keyProfile?: string): RebuildRecord => ({
  id: 'rb-1',
  startedAt: 't',
  steps: {
    ...(keyProfile ? { open: { at: 't', facts: { keyProfile } } } : {}),
    create: { at: 't', facts: { profile: 'rebuilt' } },
  },
});

describe('leftoverAdvice', () => {
  afterEach(() => jest.restoreAllMocks());

  it("names the lost installation's profile when this computer still has it", () => {
    jest.spyOn(ProfileManager, 'profileExists').mockReturnValue(true);
    jest
      .spyOn(ProfileManager, 'listProfiles')
      .mockReturnValue(['lost', 'rebuilt']);
    expect(leftoverAdvice(record('lost'))).toContain(
      'flui --profile lost env destroy',
    );
  });

  it('says it in general when the lost profile went with its computer', () => {
    jest.spyOn(ProfileManager, 'profileExists').mockReturnValue(false);
    expect(leftoverAdvice(record('lost'))).toContain('from its own profile');
    expect(leftoverAdvice(record())).toContain('from its own profile');
  });
});
