import { takeGlobalProfile } from './global-profile';

describe('takeGlobalProfile', () => {
  it('takes a profile given before the command', () => {
    expect(
      takeGlobalProfile(['--profile', 'rebuilt', 'auth', 'login']),
    ).toEqual({ argv: ['auth', 'login'], profile: 'rebuilt' });
    expect(takeGlobalProfile(['--profile=rebuilt', 'env', 'status'])).toEqual({
      argv: ['env', 'status'],
      profile: 'rebuilt',
    });
  });

  it("leaves a --profile after the command to the command's own flag", () => {
    const argv = ['env', 'rebuild', '--profile', 'rebuilt'];
    expect(takeGlobalProfile(argv)).toEqual({ argv });
  });

  it('takes nothing without a name', () => {
    expect(takeGlobalProfile(['--profile', '--help'])).toEqual({
      argv: ['--profile', '--help'],
    });
    expect(takeGlobalProfile(['--profile='])).toEqual({ argv: ['--profile='] });
  });
});
